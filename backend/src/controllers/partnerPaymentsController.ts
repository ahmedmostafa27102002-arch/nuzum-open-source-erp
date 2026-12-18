import { Request, Response } from 'express';
import crypto from 'crypto';
import { withTenantTransaction } from '../config/db';
import { isValidUuid, requireBranchScope, resolveBranchScope, writeAuditLog, canPostCustomerReceipt, canPostSupplierPayment } from '../middleware/rbac';
import { JournalLineInput, recordAndPostJournalEntry, round2 } from '../services/ledgerService';

function isValidPaymentDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

export const createPartnerPayment = async (req: Request, res: Response) => {
  const user = req.user;
  if (!user) return res.status(401).json({ error: 'غير مصرح' });
  if (!requireBranchScope(user, res)) return;
  if (!canPostCustomerReceipt(user) && !canPostSupplierPayment(user)) {
    return res.status(403).json({
      code: 'FORBIDDEN',
      error: `منع الوصول (RBAC): دورك الحالي (${user.roleCode}) لا يملك صلاحية (post) على سندات الشركاء.`
    });
  }
  const companyId = req.tenantCompanyId || user.companyId;
  const {
    partnerId,
    branchId: requestedBranchId,
    amount: rawAmount,
    cashAccountCode,
    paymentDate: rawPaymentDate,
    referenceNumber: rawReferenceNumber,
    note: rawNote,
    idempotencyKey: rawIdempotencyKey,
    allocations: rawAllocations = [],
    applyToAccount: rawApplyToAccount,
    applyToOpenBalance: rawApplyToOpenBalance
  } = req.body || {};

  if (!isValidUuid(partnerId)) return res.status(400).json({ error: 'اختر عميلاً أو مورداً مسجلاً.' });
  if (requestedBranchId && !isValidUuid(String(requestedBranchId))) return res.status(400).json({ error: 'معرّف الفرع غير صالح.' });
  if (!['1101', '1102'].includes(String(cashAccountCode))) return res.status(400).json({ error: 'حساب التحصيل أو الصرف يجب أن يكون 1101 أو 1102.' });

  const amount = round2(Number(rawAmount));
  if (!Number.isFinite(amount) || amount <= 0 || amount > 1_000_000_000_000) {
    return res.status(400).json({ error: 'يجب إدخال مبلغ مالي صالح أكبر من صفر.' });
  }
  const paymentDate = String(rawPaymentDate || new Date().toISOString().slice(0, 10));
  if (!isValidPaymentDate(paymentDate)) return res.status(400).json({ error: 'تاريخ السند غير صالح؛ استخدم YYYY-MM-DD.' });

  const idempotencyKey = String(rawIdempotencyKey || '').trim();
  if (!idempotencyKey || idempotencyKey.length > 128) return res.status(400).json({ error: 'مفتاح منع التكرار مطلوب.' });
  const referenceNumber = String(rawReferenceNumber || '').trim().slice(0, 120);
  const note = String(rawNote || '').trim().slice(0, 500);
  if (!Array.isArray(rawAllocations) || rawAllocations.length > 100) {
    return res.status(400).json({ error: 'قائمة تخصيصات الفواتير غير صالحة.' });
  }

  const allocationMap = new Map<string, number>();
  for (const row of rawAllocations) {
    const invoiceId = String(row?.invoiceId || '');
    const allocationAmount = round2(Number(row?.amount));
    if (!isValidUuid(invoiceId) || !Number.isFinite(allocationAmount) || allocationAmount <= 0 || allocationMap.has(invoiceId)) {
      return res.status(400).json({ error: 'تأكد من صحة الفواتير والمبالغ المخصصة، ومن عدم تكرار الفاتورة.' });
    }
    allocationMap.set(invoiceId, allocationAmount);
  }
  const allocations = [...allocationMap.entries()]
    .map(([invoiceId, allocationAmount]) => ({ invoiceId, amount: allocationAmount }))
    .sort((a, b) => a.invoiceId.localeCompare(b.invoiceId));
  const allocationTotal = round2(allocations.reduce((sum, item) => sum + item.amount, 0));
  if (allocationTotal > amount) return res.status(400).json({ error: 'إجمالي تخصيص الفواتير لا يجوز أن يتجاوز مبلغ السند.' });

  const targetBranchId = resolveBranchScope(user, requestedBranchId ? String(requestedBranchId) : undefined) || user.branchId;
  if (!isValidUuid(targetBranchId)) {
    return res.status(403).json({
      code: 'BRANCH_SCOPE_REQUIRED',
      error: 'يجب تعيين المستخدم أو سند الدفع على فرع معتمد.'
    });
  }
  const payloadHash = crypto.createHash('sha256').update(JSON.stringify({
    partnerId,
    branchId: targetBranchId,
    amount,
    cashAccountCode: String(cashAccountCode),
    paymentDate,
    referenceNumber,
    note,
    allocations
  })).digest('hex');

  try {
    const result = await withTenantTransaction(companyId, async (client) => {
      const branchRes = await client.query(
        `SELECT id FROM branches WHERE id = $1 AND company_id = $2 LIMIT 1`,
        [targetBranchId, companyId]
      );
      if (branchRes.rowCount === 0) {
        throw new Error('BRANCH_NOT_FOUND: الفرع غير مرتبط بالشركة الحالية.');
      }

      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`${companyId}:${idempotencyKey}`]);
      const existingRes = await client.query(
        `SELECT r.id, r.receipt_number, r.amount, r.payload_hash, je.entry_number
         FROM partner_payment_receipts r
         JOIN journal_entries je ON je.id = r.journal_entry_id AND je.company_id = r.company_id
         WHERE r.company_id = $1 AND r.idempotency_key = $2
         LIMIT 1`,
        [companyId, idempotencyKey]
      );
      if (existingRes.rows[0]) {
        if (existingRes.rows[0].payload_hash !== payloadHash) {
          throw new Error('IDEMPOTENCY_KEY_REUSED: مفتاح السند مستخدم سابقاً لبيانات مختلفة.');
        }
        return {
          status: 'DUPLICATE',
          receiptId: existingRes.rows[0].id,
          receiptNumber: existingRes.rows[0].receipt_number,
          amount: Number(existingRes.rows[0].amount),
          journalEntry: { entryNumber: existingRes.rows[0].entry_number }
        };
      }

      const partnerRes = await client.query(
        `SELECT id, partner_type, name_ar, current_balance
         FROM partners
         WHERE id = $1 AND company_id = $2
         FOR UPDATE`,
        [partnerId, companyId]
      );
      const partner = partnerRes.rows[0];
      if (!partner || !['CUSTOMER', 'SUPPLIER'].includes(partner.partner_type)) {
        throw new Error('PARTNER_NOT_FOUND: الطرف التجاري غير موجود في الشركة الحالية.');
      }
      const isCustomer = partner.partner_type === 'CUSTOMER';
      if (isCustomer) {
        if (!canPostCustomerReceipt(user)) {
          throw new Error('RBAC_FORBIDDEN: منع الوصول (RBAC): تسجيل سندات قبض العملاء يتطلب صلاحية ترحيل في المبيعات أو المحاسبة أو الخزينة.');
        }
      } else {
        if (!canPostSupplierPayment(user)) {
          throw new Error('RBAC_FORBIDDEN: منع الوصول (RBAC): صرف وسداد دفعات الموردين يتطلب صلاحية ترحيل في المحاسبة أو الخزينة (صلاحية المبيعات وحدها لا تتيح صرف مبالغ للموردين).');
        }
      }
      const invoiceType = isCustomer ? 'SALES' : 'PURCHASE';
      const direction = isCustomer ? 'CUSTOMER_RECEIPT' : 'SUPPLIER_PAYMENT';
      const receiptNumber = `${isCustomer ? 'RCPT' : 'PAY'}-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;

      for (const allocation of allocations) {
        const invoiceRes = await client.query(
          `SELECT id, invoice_number, invoice_type, payment_status, total_amount
           FROM invoices
           WHERE id = $1 AND company_id = $2 AND partner_id = $3 AND branch_id = $4
           FOR UPDATE`,
          [allocation.invoiceId, companyId, partnerId, targetBranchId]
        );
        const invoice = invoiceRes.rows[0];
        if (!invoice || invoice.invoice_type !== invoiceType) {
          throw new Error(`INVOICE_NOT_FOUND: فاتورة التخصيص (${allocation.invoiceId}) غير مرتبطة بالطرف أو نوعها غير صحيح.`);
        }
        if (invoice.payment_status === 'PAID') {
          throw new Error(`INVOICE_ALREADY_PAID: الفاتورة (${invoice.invoice_number}) مسددة بالكامل.`);
        }

        const paidRes = await client.query(
          `SELECT COALESCE(SUM(a.amount), 0) AS amount_paid
           FROM partner_payment_allocations a
           JOIN partner_payment_receipts r ON r.id = a.payment_receipt_id AND r.company_id = a.company_id
           WHERE a.company_id = $1 AND a.invoice_id = $2`,
          [companyId, invoice.id]
        );
        const alreadyAllocated = round2(Number(paidRes.rows[0]?.amount_paid || 0));
        const balanceDue = round2(Number(invoice.total_amount) - alreadyAllocated);
        if (allocation.amount > balanceDue + 0.009) {
          throw new Error(`ALLOCATION_EXCEEDS_BALANCE: المبلغ المخصص للفاتورة (${invoice.invoice_number}) يتجاوز رصيدها المتبقي (${balanceDue}).`);
        }
      }

      const applyToAccount = Boolean(rawApplyToAccount || rawApplyToOpenBalance);
      const partnerCurrentBal = Math.max(0, round2(Number(partner.current_balance || 0)));
      const unappliedAmount = round2(amount - allocationTotal);
      // If applyToAccount is requested and allocations is empty/partial, reduce open balance
      const remainingOpenBalance = Math.max(0, round2(partnerCurrentBal - allocationTotal));
      const onAccountReduction = applyToAccount ? Math.min(unappliedAmount, remainingOpenBalance) : 0;
      const totalBalanceReduction = round2(allocationTotal + onAccountReduction);
      const advancePortion = round2(amount - totalBalanceReduction);

      const journalLines: JournalLineInput[] = isCustomer
        ? [
          { accountCode: String(cashAccountCode), note: `تحصيل سند (${receiptNumber}) من العميل ${partner.name_ar}`, debit: amount, credit: 0 },
          ...(totalBalanceReduction > 0 ? [{ accountCode: '1103', note: `تخفيض ذمم العميل ${partner.name_ar} بسند (${receiptNumber})`, debit: 0, credit: totalBalanceReduction }] : []),
          ...(advancePortion > 0 ? [{ accountCode: '2205', note: `دفعة مقدمة من العميل ${partner.name_ar} على الحساب (${receiptNumber})`, debit: 0, credit: advancePortion }] : [])
        ]
        : [
          ...(totalBalanceReduction > 0 ? [{ accountCode: '2101', note: `تخفيض ذمم المورد ${partner.name_ar} بسند (${receiptNumber})`, debit: totalBalanceReduction, credit: 0 }] : []),
          ...(advancePortion > 0 ? [{ accountCode: '1205', note: `دفعة مقدمة للمورد ${partner.name_ar} على الحساب (${receiptNumber})`, debit: advancePortion, credit: 0 }] : []),
          { accountCode: String(cashAccountCode), note: `سداد سند (${receiptNumber}) للمورد ${partner.name_ar}`, debit: 0, credit: amount }
        ];

      const journalEntry = await recordAndPostJournalEntry(client, {
        companyId,
        branchId: targetBranchId,
        userId: user.userId,
        entryNumber: `JE-${receiptNumber}`,
        entryDate: paymentDate,
        sourceModule: direction,
        sourceReference: receiptNumber,
        description: `${isCustomer ? 'تحصيل' : 'سداد'} ${amount} ${isCustomer ? 'من العميل' : 'للمورد'} ${partner.name_ar}${note ? ` — ${note}` : ''}`,
        lines: journalLines
      });

      const receiptRes = await client.query(
        `INSERT INTO partner_payment_receipts
         (company_id, branch_id, partner_id, payment_direction, receipt_number, payment_date, amount,
          cash_account_code, reference_number, note, idempotency_key, payload_hash, journal_entry_id, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
         RETURNING id`,
        [companyId, targetBranchId, partnerId, direction, receiptNumber, paymentDate, amount,
          String(cashAccountCode), referenceNumber || null, note || null, idempotencyKey, payloadHash,
          journalEntry.journalEntryId, user.userId]
      );
      const receiptId = receiptRes.rows[0].id;

      for (const allocation of allocations) {
        await client.query(
          `INSERT INTO partner_payment_allocations (company_id, payment_receipt_id, invoice_id, amount)
           VALUES ($1,$2,$3,$4)`,
          [companyId, receiptId, allocation.invoiceId, allocation.amount]
        );
        const paidRes = await client.query(
          `SELECT COALESCE(SUM(a.amount), 0) AS amount_paid
           FROM partner_payment_allocations a
           JOIN partner_payment_receipts r ON r.id = a.payment_receipt_id AND r.company_id = a.company_id
           WHERE a.company_id = $1 AND a.invoice_id = $2`,
          [companyId, allocation.invoiceId]
        );
        const invoiceRes = await client.query(
          `SELECT total_amount FROM invoices WHERE id = $1 AND company_id = $2 AND branch_id = $3`,
          [allocation.invoiceId, companyId, targetBranchId]
        );
        const isSettled = Number(paidRes.rows[0]?.amount_paid || 0) >= Number(invoiceRes.rows[0]?.total_amount || 0) - 0.009;
        await client.query(
          `UPDATE invoices SET payment_status = $1 WHERE id = $2 AND company_id = $3 AND branch_id = $4`,
          [isSettled ? 'PAID' : 'PARTIAL', allocation.invoiceId, companyId, targetBranchId]
        );
      }

      // In Nuzum ERP, partners.current_balance represents outstanding balance on account
      // (Accounts Receivable for customers, Accounts Payable for suppliers).
      // Both allocated invoices and open account payments reduce the outstanding balance.
      const balanceDelta = -totalBalanceReduction;
      await client.query(
        `UPDATE partners SET current_balance = ROUND(current_balance + $1, 2) WHERE id = $2 AND company_id = $3`,
        [balanceDelta, partnerId, companyId]
      );
      await writeAuditLog(client, {
        companyId,
        branchId: targetBranchId,
        userId: user.userId,
        userName: user.fullName || user.roleCode,
        roleName: user.roleCode,
        actionType: isCustomer ? 'POST_CUSTOMER_RECEIPT' : 'POST_SUPPLIER_PAYMENT',
        moduleName: 'العملاء والموردون والسندات',
        entityReference: receiptNumber,
        details: `${isCustomer ? 'تحصيل' : 'سداد'} سند ${receiptNumber} بقيمة ${amount} وترحيل القيد ${journalEntry.entryNumber} وتخفيض الذمم ${totalBalanceReduction} وتخصيص ${allocations.length} فاتورة وإثبات ${advancePortion} كدفعة مقدمة`
      });

      return {
        status: 'POSTED', receiptId, receiptNumber, direction, amount, partnerId,
        allocations, allocationTotal, unappliedAmount, journalEntry
      };
    });

    res.status(result.status === 'DUPLICATE' ? 200 : 201).json(result);
  } catch (err: any) {
    let status = 422;
    if (String(err.message || '').startsWith('IDEMPOTENCY_KEY_REUSED')) {
      status = 409;
    } else if (err.status === 403 || String(err.message || '').startsWith('RBAC_FORBIDDEN')) {
      status = 403;
    } else if (String(err.message || '').includes('PARTNER_NOT_FOUND')) {
      status = 404;
    }
    const requestId = (res.locals as any)?.requestId || undefined;
    res.status(status).json({
      code: status === 404 ? 'PARTNER_NOT_FOUND' : status === 403 ? 'FORBIDDEN' : status === 409 ? 'IDEMPOTENCY_KEY_REUSED' : 'UNPROCESSABLE_ENTITY',
      field: status === 404 ? 'partnerId' : null,
      error: err.message,
      message: err.message,
      requestId
    });
  }
};
