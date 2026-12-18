import { Request, Response } from 'express';
import { queryWithTenant, withTenantTransaction, writeAuditLog } from '../config/db';
import { recordAndPostJournalEntry, round2 } from '../services/ledgerService';

export function calculateNextBillingDate(currentDateStr: string, frequency: string): string {
  const dt = new Date(currentDateStr);
  const freq = (frequency || 'MONTHLY').toUpperCase();

  switch (freq) {
    case 'WEEKLY':
      dt.setDate(dt.getDate() + 7);
      break;
    case 'QUARTERLY':
      dt.setMonth(dt.getMonth() + 3);
      break;
    case 'SEMI_ANNUAL':
      dt.setMonth(dt.getMonth() + 6);
      break;
    case 'ANNUAL':
    case 'YEARLY':
      dt.setFullYear(dt.getFullYear() + 1);
      break;
    case 'MONTHLY':
    default:
      dt.setMonth(dt.getMonth() + 1);
      break;
  }
  return dt.toISOString().slice(0, 10);
}

/**
 * استعراض العقود الدورية والاشتراكات للعملاء
 */
export const listEnterpriseRecurringContracts = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const { status, partnerId, frequency } = req.query;

  try {
    let query = `
      SELECT 
        rc.id,
        rc.company_id AS "companyId",
        rc.branch_id AS "branchId",
        rc.contract_code AS "contractCode",
        rc.customer_name AS "customerName",
        rc.partner_id AS "partnerId",
        rc.service_title AS "serviceTitle",
        COALESCE(rc.billing_frequency, rc.billing_cycle, 'MONTHLY') AS "billingFrequency",
        rc.start_date AS "startDate",
        rc.end_date AS "endDate",
        rc.next_billing_date AS "nextBillingDate",
        rc.recurring_amount AS "recurringAmount",
        rc.tax_rate_pct AS "taxRatePct",
        rc.tax_amount AS "taxAmount",
        rc.total_recurring_amount AS "totalRecurringAmount",
        rc.auto_invoice AS "autoInvoice",
        rc.auto_post_journal AS "autoPostJournal",
        rc.billed_cycles_count AS "billedCyclesCount",
        rc.total_cycles_limit AS "totalCyclesLimit",
        rc.status,
        rc.last_billing_date AS "lastBillingDate",
        rc.last_invoice_id AS "lastInvoiceId",
        rc.notes,
        rc.created_at AS "createdAt",
        p.name_ar AS "partnerName",
        p.code AS "partnerCode",
        p.tax_number AS "partnerTaxNumber",
        b.name_ar AS "branchName"
      FROM recurring_contracts rc
      LEFT JOIN partners p ON p.id = rc.partner_id
      LEFT JOIN branches b ON b.id = rc.branch_id
      WHERE rc.company_id = $1
    `;
    const params: any[] = [companyId];

    if (status) {
      params.push(status);
      query += ` AND rc.status = $${params.length}`;
    }
    if (partnerId) {
      params.push(partnerId);
      query += ` AND rc.partner_id = $${params.length}`;
    }
    if (frequency) {
      params.push(frequency);
      query += ` AND (rc.billing_frequency = $${params.length} OR rc.billing_cycle = $${params.length})`;
    }

    query += ` ORDER BY rc.next_billing_date ASC, rc.created_at DESC`;

    const resData = await queryWithTenant(companyId, query, params);
    res.json({ contracts: resData.rows });
  } catch (err: any) {
    res.status(500).json({ error: err.message, message: err.message });
  }
};

/**
 * استعراض تفاصيل عقد دوري مع بنوده وسجل فوترته التاريخي
 */
export const getEnterpriseRecurringContractDetails = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const { id } = req.params;

  try {
    const [contractRes, itemsRes, logsRes] = await Promise.all([
      queryWithTenant(
        companyId,
        `SELECT rc.*, p.name_ar AS partner_name, p.tax_number AS partner_tax_number
         FROM recurring_contracts rc
         LEFT JOIN partners p ON p.id = rc.partner_id
         WHERE rc.id = $1 AND rc.company_id = $2`,
        [id, companyId]
      ),
      queryWithTenant(
        companyId,
        `SELECT rci.*, pr.name_ar AS product_name, pr.sku AS product_sku
         FROM recurring_contract_items rci
         LEFT JOIN products pr ON pr.id = rci.product_id
         WHERE rci.contract_id = $1 AND rci.company_id = $2
         ORDER BY rci.created_at ASC`,
        [id, companyId]
      ),
      queryWithTenant(
        companyId,
        `SELECT rbl.*, inv.invoice_number, je.entry_number
         FROM recurring_billing_logs rbl
         LEFT JOIN invoices inv ON inv.id = rbl.invoice_id
         LEFT JOIN journal_entries je ON je.id = rbl.journal_entry_id
         WHERE rbl.contract_id = $1 AND rbl.company_id = $2
         ORDER BY rbl.billing_date DESC`,
        [id, companyId]
      )
    ]);

    if (contractRes.rowCount === 0) {
      return res.status(404).json({ error: 'العقد الدوري المطلوب غير موجود.' });
    }

    res.json({
      contract: contractRes.rows[0],
      items: itemsRes.rows,
      billingHistory: logsRes.rows
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message, message: err.message });
  }
};

/**
 * إنشاء عقد فوترة دورية جديد مع حساب الضرائب وتفصيل البنود
 */
export const createEnterpriseRecurringContract = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const {
    contractCode,
    partnerId,
    customerName,
    serviceTitle,
    billingFrequency = 'MONTHLY',
    startDate = new Date().toISOString().slice(0, 10),
    endDate,
    nextBillingDate,
    recurringAmount = 0,
    taxRatePct = 14,
    autoInvoice = true,
    autoPostJournal = true,
    totalCyclesLimit,
    items = [],
    notes = ''
  } = req.body;

  const validFrequencies = ['WEEKLY', 'MONTHLY', 'QUARTERLY', 'SEMI_ANNUAL', 'ANNUAL', 'YEARLY'];
  const cleanFreq = String(billingFrequency || 'MONTHLY').toUpperCase();
  if (!validFrequencies.includes(cleanFreq)) {
    return res.status(400).json({
      error: `دورية الفوترة غير مدعومة. الخيارات المتاحة: ${validFrequencies.join(', ')}`
    });
  }

  if (!serviceTitle || !serviceTitle.trim()) {
    return res.status(400).json({ error: 'يجب تحديد مسمى الخدمة أو العقد الدوري (serviceTitle).' });
  }

  const baseAmount = round2(Number(recurringAmount));
  if (baseAmount <= 0 && (!Array.isArray(items) || items.length === 0)) {
    return res.status(400).json({ error: 'قيمة العقد الدوري (recurringAmount) يجب أن تكون أكبر من صفر.' });
  }

  const taxPct = round2(Number(taxRatePct !== undefined ? taxRatePct : 14));
  if (taxPct < 0 || taxPct > 100) {
    return res.status(400).json({ error: 'نسبة الضريبة يجب أن تكون بين 0% و 100%.' });
  }

  try {
    const contract = await withTenantTransaction(companyId, async (client) => {
      let resolvedPartnerName = customerName || 'عميل عقد دوري';
      let targetPartnerId = partnerId || null;

      if (targetPartnerId) {
        const partRes = await client.query(
          `SELECT id, name_ar FROM partners WHERE id = $1 AND company_id = $2`,
          [targetPartnerId, companyId]
        );
        if (partRes.rowCount && partRes.rowCount > 0) {
          resolvedPartnerName = partRes.rows[0].name_ar;
        }
      }

      const finalCode =
        contractCode && contractCode.trim()
          ? contractCode.trim()
          : `REC-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${Math.floor(1000 + Math.random() * 9000)}`;

      // التحقق من عدم تكرار كود العقد
      const dup = await client.query(
        `SELECT id FROM recurring_contracts WHERE company_id = $1 AND contract_code = $2`,
        [companyId, finalCode]
      );
      if (dup.rowCount && dup.rowCount > 0) {
        throw new Error(`DUPLICATE_CONTRACT_CODE: كود العقد الدوري (${finalCode}) مسجل مسبقاً.`);
      }

      // حساب الإجماليات والضرائب
      let subtotal = baseAmount;
      const parsedItems: any[] = [];

      if (Array.isArray(items) && items.length > 0) {
        subtotal = 0;
        for (const it of items) {
          const qty = round2(Number(it.quantity || 1));
          const price = round2(Number(it.unitPrice || 0));
          const itemTaxPct = round2(Number(it.taxRatePct !== undefined ? it.taxRatePct : taxPct));
          const lineTot = round2(qty * price);
          subtotal = round2(subtotal + lineTot);
          parsedItems.push({
            productId: it.productId || null,
            description: it.description || serviceTitle,
            quantity: qty,
            unitPrice: price,
            taxRatePct: itemTaxPct,
            lineTotal: lineTot
          });
        }
      }

      const taxAmount = round2(subtotal * (taxPct / 100));
      const totalAmount = round2(subtotal + taxAmount);
      const initialNextDue = nextBillingDate || startDate;

      const ins = await client.query(
        `INSERT INTO recurring_contracts
         (company_id, branch_id, contract_code, partner_id, customer_name, service_title,
          billing_frequency, billing_cycle, start_date, end_date, next_billing_date,
          recurring_amount, tax_rate_pct, tax_amount, total_recurring_amount,
          auto_invoice, auto_post_journal, total_cycles_limit, status, notes, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, 'ACTIVE', $19, $20)
         RETURNING *`,
        [
          companyId,
          user.branchId,
          finalCode,
          targetPartnerId,
          resolvedPartnerName,
          serviceTitle.trim(),
          cleanFreq,
          cleanFreq,
          startDate,
          endDate || null,
          initialNextDue,
          subtotal,
          taxPct,
          taxAmount,
          totalAmount,
          Boolean(autoInvoice),
          Boolean(autoPostJournal),
          totalCyclesLimit ? Number(totalCyclesLimit) : null,
          notes,
          user.userId
        ]
      );

      const createdContract = ins.rows[0];

      // إدراج البنود التفصيلية إن وجدت
      for (const it of parsedItems) {
        await client.query(
          `INSERT INTO recurring_contract_items
           (company_id, contract_id, product_id, description, quantity, unit_price, tax_rate_pct, line_total)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [companyId, createdContract.id, it.productId, it.description, it.quantity, it.unitPrice, it.taxRatePct, it.lineTotal]
        );
      }

      await writeAuditLog(client, {
        companyId,
        branchId: user.branchId,
        userId: user.userId,
        userName: user.fullName || 'مسؤول العقود',
        roleName: user.roleCode,
        actionType: 'CREATE_RECURRING_CONTRACT',
        moduleName: 'العقود والفوترة الدورية',
        entityReference: finalCode,
        details: `إنشاء عقد دوري (${finalCode} - ${resolvedPartnerName}) بقيمة ${totalAmount} ودورية (${cleanFreq})`
      });

      return {
        ...createdContract,
        items: parsedItems
      };
    });

    res.status(201).json({
      message: 'تم تسجيل العقد الدوري وتفعيل الفوترة التلقائية بنجاح',
      contract
    });
  } catch (err: any) {
    res.status(400).json({ error: err.message, message: err.message });
  }
};

/**
 * تحديث حالة العقد الدوري (تجميد مؤقت PAUSED، استئناف ACTIVE، إلغاء CANCELLED)
 */
export const updateEnterpriseRecurringContractStatus = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const { id } = req.params;
  const { status, nextBillingDate } = req.body;

  const validStatuses = ['ACTIVE', 'PAUSED', 'CANCELLED', 'EXPIRED'];
  const cleanStatus = String(status || '').toUpperCase();
  if (!validStatuses.includes(cleanStatus)) {
    return res.status(400).json({
      error: `الحالة المطلوبة غير صالحة. الحالات المعتمدة: ${validStatuses.join(', ')}`
    });
  }

  try {
    const updated = await withTenantTransaction(companyId, async (client) => {
      const cur = await client.query(
        `SELECT id, contract_code, status, next_billing_date FROM recurring_contracts WHERE id = $1 AND company_id = $2 FOR UPDATE`,
        [id, companyId]
      );
      if (cur.rowCount === 0) {
        throw new Error('CONTRACT_NOT_FOUND: العقد الدوري غير موجود.');
      }

      const newNextDate = nextBillingDate || cur.rows[0].next_billing_date;

      const upd = await client.query(
        `UPDATE recurring_contracts 
         SET status = $1, next_billing_date = $2 
         WHERE id = $3 AND company_id = $4 
         RETURNING *`,
        [cleanStatus, newNextDate, id, companyId]
      );

      await writeAuditLog(client, {
        companyId,
        branchId: user.branchId,
        userId: user.userId,
        userName: user.fullName || 'مسؤول العقود',
        roleName: user.roleCode,
        actionType: 'UPDATE_CONTRACT_STATUS',
        moduleName: 'العقود والفوترة الدورية',
        entityReference: cur.rows[0].contract_code,
        details: `تحديث حالة العقد (${cur.rows[0].contract_code}) من ${cur.rows[0].status} إلى ${cleanStatus}`
      });

      return upd.rows[0];
    });

    res.json({ message: 'تم تحديث حالة العقد الدوري بنجاح', contract: updated });
  } catch (err: any) {
    res.status(400).json({ error: err.message, message: err.message });
  }
};

/**
 * معاينة العقود الدورية المستحقة للفوترة (Preview Due Contracts)
 */
export const previewEnterpriseDueContracts = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const asOfDate = String(req.query.asOfDate || new Date().toISOString().slice(0, 10));

  try {
    const dueRes = await queryWithTenant(
      companyId,
      `SELECT 
        rc.id,
        rc.contract_code AS "contractCode",
        rc.customer_name AS "customerName",
        rc.partner_id AS "partnerId",
        rc.service_title AS "serviceTitle",
        COALESCE(rc.billing_frequency, rc.billing_cycle, 'MONTHLY') AS "billingFrequency",
        rc.next_billing_date AS "nextBillingDate",
        rc.recurring_amount AS "recurringAmount",
        rc.tax_rate_pct AS "taxRatePct",
        rc.tax_amount AS "taxAmount",
        rc.total_recurring_amount AS "totalRecurringAmount",
        rc.billed_cycles_count AS "billedCyclesCount",
        rc.status,
        p.tax_number AS "partnerTaxNumber"
       FROM recurring_contracts rc
       LEFT JOIN partners p ON p.id = rc.partner_id
       WHERE rc.company_id = $1 
         AND rc.status = 'ACTIVE' 
         AND rc.next_billing_date <= $2
       ORDER BY rc.next_billing_date ASC`,
      [companyId, asOfDate]
    );

    const dueList = dueRes.rows;
    const totalSubtotal = round2(dueList.reduce((s: number, c: any) => s + Number(c.recurringAmount || 0), 0));
    const totalTax = round2(dueList.reduce((s: number, c: any) => s + Number(c.taxAmount || 0), 0));
    const totalRevenue = round2(totalSubtotal + totalTax);

    res.json({
      asOfDate,
      dueContractsCount: dueList.length,
      totalSubtotal,
      totalTax,
      totalRevenue,
      dueContracts: dueList
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message, message: err.message });
  }
};

/**
 * المحرك المحاسبي التلقائي: تشغيل دفعة الفوترة الدورية (Batch Recurring Billing Engine Run)
 * Parity مع Onyx IX:
 * 1. حماية عدم التكرار Idempotency على مستوى دورة الفوترة والتاريخ.
 * 2. توليد فاتورة مبيعات معتمدة لكل عقد مستحق.
 * 3. قيد يومية متوازن بالقرش (مدين: العملاء 1103 = دائن: إيرادات مبيعات/عقود 4101 + ضريبة مستحقة 2102).
 * 4. تقدم تاريخ الاستحقاق القادم تلقائياً بحسب دورة العقد (أسبوع، شهر، ربع سنوي، سنوي).
 * 5. فحص انتهاء مدة العقد أو سقف الدورات وتحويله إلى EXPIRED تلقائياً.
 */
export const executeAutomatedRecurringBillingBatch = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const asOfDate = String(req.body.asOfDate || new Date().toISOString().slice(0, 10));

  try {
    const result = await withTenantTransaction(companyId, async (client) => {
      const dueRes = await client.query(
        `SELECT rc.*, p.id AS p_id, p.name_ar AS p_name
         FROM recurring_contracts rc
         LEFT JOIN partners p ON p.id = rc.partner_id
         WHERE rc.company_id = $1 
           AND rc.status = 'ACTIVE' 
           AND rc.next_billing_date <= $2
         FOR UPDATE OF rc`,
        [companyId, asOfDate]
      );

      const contractsToBill = dueRes.rows;
      if (contractsToBill.length === 0) {
        return {
          processedCount: 0,
          totalBilled: 0,
          invoices: [],
          message: 'لا توجد عقود دورية مستحقة للفوترة حتى تاريخ ' + asOfDate
        };
      }

      const generatedInvoices: any[] = [];
      let totalBatchAmount = 0;

      for (const contract of contractsToBill) {
        const billingDateStr = contract.next_billing_date instanceof Date
          ? contract.next_billing_date.toISOString().slice(0, 10)
          : String(contract.next_billing_date).slice(0, 10);

        const idempotencyKey = `INV-REC-${contract.contract_code}-${billingDateStr}`;

        // فحص منع التكرار للدورة الحالية
        const logDup = await client.query(
          `SELECT id FROM recurring_billing_logs WHERE company_id = $1 AND contract_id = $2 AND billing_date = $3`,
          [companyId, contract.id, billingDateStr]
        );
        if (logDup.rowCount && logDup.rowCount > 0) {
          continue; // تم فوترته مسبقاً لهذه الدورة
        }

        const subtotal = round2(Number(contract.recurring_amount || 0));
        const taxRate = round2(Number(contract.tax_rate_pct !== undefined ? contract.tax_rate_pct : 14));
        const taxAmt = round2(subtotal * (taxRate / 100));
        const grandTotal = round2(subtotal + taxAmt);

        const invoiceNumber = `INV-${Date.now().toString().slice(-6)}-${Math.floor(100 + Math.random() * 899)}`;

        // 1. إدراج فاتورة المبيعات الرسمية
        const invRes = await client.query(
          `INSERT INTO invoices
           (company_id, branch_id, invoice_type, partner_id, invoice_number, invoice_date,
            total_sales_amount, subtotal, tax_amount, total_amount, payment_status, created_by)
           VALUES ($1, $2, 'SALES', $3, $4, $5, $6, $6, $7, $8, 'CREDIT', $9)
           RETURNING id, invoice_number`,
          [
            companyId,
            contract.branch_id || user.branchId,
            contract.partner_id || null,
            invoiceNumber,
            billingDateStr,
            subtotal,
            taxAmt,
            grandTotal,
            user.userId
          ]
        );
        const inv = invRes.rows[0];

        // 2. ترحيل قيد اليومية المتوازن بالقرش
        const jeNumber = `JE-REC-${invoiceNumber.slice(-6)}`;
        const je = await recordAndPostJournalEntry(client, {
          companyId,
          branchId: contract.branch_id || user.branchId,
          userId: user.userId,
          entryNumber: jeNumber,
          sourceModule: 'RECURRING_BILLING',
          sourceReference: contract.contract_code,
          description: `إثبات استحقاق الفاتورة الدورية (${invoiceNumber}) للعقد (${contract.contract_code} - ${contract.customer_name})`,
          lines: [
            {
              accountCode: '1103',
              debit: grandTotal,
              credit: 0,
              note: `استحقاق العميل (${contract.customer_name}) عن العقد (${contract.contract_code})`
            },
            {
              accountCode: '4101',
              debit: 0,
              credit: subtotal,
              note: `إيرادات خدمات واشتراكات دورية (${contract.service_title})`
            },
            ...(taxAmt > 0
              ? [
                  {
                    accountCode: '2102',
                    debit: 0,
                    credit: taxAmt,
                    note: `ضريبة القيمة المضافة ${taxRate}% على الفاتورة (${invoiceNumber})`
                  }
                ]
              : [])
          ]
        });

        // 3. توثيق سجل دورة الفوترة
        await client.query(
          `INSERT INTO recurring_billing_logs
           (company_id, contract_id, billing_date, invoice_id, journal_entry_id, amount, tax_amount, total_amount, idempotency_key)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [companyId, contract.id, billingDateStr, inv.id, je.journalEntryId, subtotal, taxAmt, grandTotal, idempotencyKey]
        );

        // 4. احتساب تاريخ الدورة القادمة
        const freq = contract.billing_frequency || contract.billing_cycle || 'MONTHLY';
        const nextDue = calculateNextBillingDate(billingDateStr, freq);
        const newCyclesCount = Number(contract.billed_cycles_count || 0) + 1;

        // فحص اكتمال أو انتهاء العقد
        let newStatus = 'ACTIVE';
        if (contract.total_cycles_limit && newCyclesCount >= Number(contract.total_cycles_limit)) {
          newStatus = 'EXPIRED';
        } else if (contract.end_date) {
          const endDt = contract.end_date instanceof Date ? contract.end_date.toISOString().slice(0, 10) : String(contract.end_date).slice(0, 10);
          if (nextDue > endDt) {
            newStatus = 'EXPIRED';
          }
        }

        // 5. تحديث العقد الدوري
        await client.query(
          `UPDATE recurring_contracts
           SET next_billing_date = $1,
               last_billing_date = $2,
               last_invoice_id = $3,
               last_journal_entry_id = $4,
               billed_cycles_count = $5,
               status = $6
           WHERE id = $7 AND company_id = $8`,
          [nextDue, billingDateStr, inv.id, je.journalEntryId, newCyclesCount, newStatus, contract.id, companyId]
        );

        totalBatchAmount = round2(totalBatchAmount + grandTotal);
        generatedInvoices.push({
          contractCode: contract.contract_code,
          customerName: contract.customer_name,
          invoiceNumber: inv.invoice_number,
          journalEntryNumber: je.entryNumber,
          subtotal,
          taxAmount: taxAmt,
          grandTotal,
          previousBillingDate: billingDateStr,
          nextBillingDate: nextDue,
          contractStatus: newStatus
        });
      }

      await writeAuditLog(client, {
        companyId,
        branchId: user.branchId,
        userId: user.userId,
        userName: user.fullName || 'محرك الفوترة الدورية',
        roleName: user.roleCode,
        actionType: 'BATCH_RECURRING_BILLING',
        moduleName: 'العقود والفوترة الدورية',
        entityReference: `BATCH-${asOfDate}`,
        details: `تشغيل دفعة فوترة دورية لعدد (${generatedInvoices.length}) عقود بإجمالي إيراد ${totalBatchAmount}`
      });

      return {
        processedCount: generatedInvoices.length,
        totalBilled: totalBatchAmount,
        invoices: generatedInvoices
      };
    });

    res.status(200).json({
      message: `تم تشغيل دورة الفوترة بنجاح وإصدار ${result.processedCount} فواتير وترحيل قيودها للأستاذ العام`,
      ...result
    });
  } catch (err: any) {
    res.status(400).json({ error: err.message, message: err.message });
  }
};

/**
 * فوترة فورية لعقد دوري محدد (Single Contract Ad-Hoc Billing)
 */
export const billSingleEnterpriseRecurringContract = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const { contractId, contractCode } = req.body;

  try {
    const result = await withTenantTransaction(companyId, async (client) => {
      let contractRes = null;
      if (contractId) {
        contractRes = await client.query(
          `SELECT * FROM recurring_contracts WHERE id = $1 AND company_id = $2 FOR UPDATE`,
          [contractId, companyId]
        );
      } else if (contractCode) {
        contractRes = await client.query(
          `SELECT * FROM recurring_contracts WHERE contract_code = $1 AND company_id = $2 FOR UPDATE`,
          [contractCode, companyId]
        );
      }

      if (!contractRes || contractRes.rowCount === 0) {
        throw new Error('CONTRACT_NOT_FOUND: العقد الدوري المطلوب غير موجود.');
      }

      const contract = contractRes.rows[0];
      const billingDateStr = new Date().toISOString().slice(0, 10);
      const subtotal = round2(Number(contract.recurring_amount || 0));
      const taxRate = round2(Number(contract.tax_rate_pct !== undefined ? contract.tax_rate_pct : 14));
      const taxAmt = round2(subtotal * (taxRate / 100));
      const grandTotal = round2(subtotal + taxAmt);

      const invoiceNumber = `INV-${Date.now().toString().slice(-6)}-${Math.floor(100 + Math.random() * 899)}`;

      const invRes = await client.query(
        `INSERT INTO invoices
         (company_id, branch_id, invoice_type, partner_id, invoice_number, invoice_date,
          total_sales_amount, subtotal, tax_amount, total_amount, payment_status, created_by)
         VALUES ($1, $2, 'SALES', $3, $4, $5, $6, $6, $7, $8, 'CREDIT', $9)
         RETURNING id, invoice_number`,
        [
          companyId,
          contract.branch_id || user.branchId,
          contract.partner_id || null,
          invoiceNumber,
          billingDateStr,
          subtotal,
          taxAmt,
          grandTotal,
          user.userId
        ]
      );
      const inv = invRes.rows[0];

      const jeNumber = `JE-REC-${invoiceNumber.slice(-6)}`;
      const je = await recordAndPostJournalEntry(client, {
        companyId,
        branchId: contract.branch_id || user.branchId,
        userId: user.userId,
        entryNumber: jeNumber,
        sourceModule: 'RECURRING_BILLING',
        sourceReference: contract.contract_code,
        description: `إثبات استحقاق الفاتورة الدورية (${invoiceNumber}) للعقد (${contract.contract_code})`,
        lines: [
          { accountCode: '1103', debit: grandTotal, credit: 0, note: `استحقاق العميل (${contract.customer_name})` },
          { accountCode: '4101', debit: 0, credit: subtotal, note: `إيرادات خدمات واشتراكات (${contract.service_title})` },
          ...(taxAmt > 0 ? [{ accountCode: '2102', debit: 0, credit: taxAmt, note: `ضريبة القيمة المضافة 14%` }] : [])
        ]
      });

      const freq = contract.billing_frequency || contract.billing_cycle || 'MONTHLY';
      const nextDue = calculateNextBillingDate(billingDateStr, freq);
      const newCyclesCount = Number(contract.billed_cycles_count || 0) + 1;

      await client.query(
        `UPDATE recurring_contracts
         SET next_billing_date = $1,
             last_billing_date = $2,
             last_invoice_id = $3,
             last_journal_entry_id = $4,
             billed_cycles_count = $5
         WHERE id = $6 AND company_id = $7`,
        [nextDue, billingDateStr, inv.id, je.journalEntryId, newCyclesCount, contract.id, companyId]
      );

      await client.query(
        `INSERT INTO recurring_billing_logs
         (company_id, contract_id, billing_date, invoice_id, journal_entry_id, amount, tax_amount, total_amount, idempotency_key)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [companyId, contract.id, billingDateStr, inv.id, je.journalEntryId, subtotal, taxAmt, grandTotal, `MANUAL-${invoiceNumber}`]
      );

      return {
        contractCode: contract.contract_code,
        customerName: contract.customer_name,
        invoiceNumber: inv.invoice_number,
        journalEntryNumber: je.entryNumber,
        grandTotal,
        nextBillingDate: nextDue
      };
    });

    res.status(201).json({
      message: 'تم إصدار الفاتورة الدورية وترحيل القيد المحاسبي بنجاح',
      ...result
    });
  } catch (err: any) {
    res.status(400).json({ error: err.message, message: err.message });
  }
};

