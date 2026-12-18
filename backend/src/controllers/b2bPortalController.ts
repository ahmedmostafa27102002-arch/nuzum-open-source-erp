import { Request, Response } from 'express';
import crypto from 'crypto';
import { queryWithTenant, withTenantTransaction, writeAuditLog } from '../config/db';
import { isValidUuid, requireBranchScope, resolveBranchScope } from '../middleware/rbac';
import { round2 } from '../services/ledgerService';

function isValidIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

/**
 * 1. استعراض لوحة ومؤشرات بوابة الشريك الذاتية (B2B Partner Portal Summary)
 */
export const getPartnerPortalSummary = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;

  // يمكن تمرير معرف الشريك من الاستعلام أو هيدر البوابة
  let partnerId = (req.query.partnerId as string) || (req.headers['x-partner-id'] as string);

  try {
    if (!isValidUuid(partnerId)) {
      // إذا لم يحدد، نأخذ أول شريك مسجل في الشركة كعينة استعراض
      const firstPartnerRes = await queryWithTenant(
        companyId,
        `SELECT id FROM partners WHERE company_id = $1 ORDER BY created_at ASC LIMIT 1`,
        [companyId]
      );
      if (firstPartnerRes.rows.length === 0) {
        return res.status(404).json({ error: 'لا يوجد شركاء مسجلين لدى المنشأة.' });
      }
      partnerId = firstPartnerRes.rows[0].id;
    }

    // أ. بيانات الشريك وحسابه
    const partnerRes = await queryWithTenant(
      companyId,
      `SELECT p.*, pa.access_key, pa.portal_role, pa.portal_email, pa.is_active portal_active, pa.last_login_at
       FROM partners p
       LEFT JOIN portal_partner_accounts pa ON p.id = pa.partner_id
       WHERE p.id = $1 AND p.company_id = $2`,
      [partnerId, companyId]
    );
    if (partnerRes.rows.length === 0) {
      return res.status(404).json({ error: 'الشريك المحدد غير مسجل.' });
    }
    const partner = partnerRes.rows[0];

    // ب. أوامر الشراء المفتوحة (في حالة المورد)
    const openOrdersRes = await queryWithTenant(
      companyId,
      `SELECT po.*, b.name_ar branch_name
       FROM purchase_orders po
       LEFT JOIN branches b ON po.branch_id = b.id
       WHERE po.company_id = $1 AND po.supplier_id = $2
       ORDER BY po.order_date DESC, po.created_at DESC
       LIMIT 10`,
      [companyId, partnerId]
    );

    // ج. فواتير المورد المرفوعة عبر البوابة
    const submittedInvoicesRes = await queryWithTenant(
      companyId,
      `SELECT psi.*, po.order_number po_reference
       FROM portal_supplier_invoices psi
       LEFT JOIN purchase_orders po ON psi.purchase_order_id = po.id
       WHERE psi.company_id = $1 AND psi.partner_id = $2
       ORDER BY psi.created_at DESC
       LIMIT 15`,
      [companyId, partnerId]
    );

    // د. سندات الصرف والقبض المسجلة للشريك
    const paymentsRes = await queryWithTenant(
      companyId,
      `SELECT ppr.*
       FROM partner_payment_receipts ppr
       WHERE ppr.company_id = $1 AND ppr.partner_id = $2
       ORDER BY ppr.payment_date DESC, ppr.created_at DESC
       LIMIT 10`,
      [companyId, partnerId]
    );

    // هـ. طلبات العملاء الذاتية
    const customerOrdersRes = await queryWithTenant(
      companyId,
      `SELECT pco.*
       FROM portal_customer_orders pco
       WHERE pco.company_id = $1 AND pco.partner_id = $2
       ORDER BY pco.created_at DESC
       LIMIT 10`,
      [companyId, partnerId]
    );

    // و. آخر مصادقة رصيد إلكترونية
    const latestSoaReconRes = await queryWithTenant(
      companyId,
      `SELECT psr.*
       FROM portal_soa_reconciliations psr
       WHERE psr.company_id = $1 AND psr.partner_id = $2
       ORDER BY psr.as_of_date DESC, psr.created_at DESC
       LIMIT 1`,
      [companyId, partnerId]
    );

    // ز. احتساب الرصيد المالي الحالي
    const invSumRes = await queryWithTenant(
      companyId,
      `SELECT COALESCE(SUM(total_amount), 0.00)::numeric total_invoiced
       FROM invoices
       WHERE company_id = $1 AND partner_id = $2`,
      [companyId, partnerId]
    );
    const totalInvoiced = Number(invSumRes.rows[0].total_invoiced) || 0;

    const paySumRes = await queryWithTenant(
      companyId,
      `SELECT COALESCE(SUM(amount), 0.00)::numeric total_paid
       FROM partner_payment_receipts
       WHERE company_id = $1 AND partner_id = $2`,
      [companyId, partnerId]
    );
    const totalPaid = Number(paySumRes.rows[0].total_paid) || 0;

    const netOutstandingBalance = round2(totalInvoiced - totalPaid);

    return res.json({
      partner: {
        id: partner.id,
        code: partner.code,
        name: partner.name_ar,
        type: partner.partner_type,
        taxNumber: partner.tax_number,
        portalRole: partner.portal_role || partner.partner_type,
        portalEmail: partner.portal_email || partner.email || 'partner@portal.local',
        portalActive: Boolean(partner.portal_active),
        lastLoginAt: partner.last_login_at
      },
      financialPosition: {
        totalInvoiced,
        totalPaid,
        netOutstandingBalance,
        currency: 'EGP'
      },
      openPurchaseOrders: openOrdersRes.rows,
      submittedSupplierInvoices: submittedInvoicesRes.rows,
      paymentReceipts: paymentsRes.rows,
      customerOrders: customerOrdersRes.rows,
      latestSoaReconciliation: latestSoaReconRes.rows[0] || null
    });
  } catch (error: any) {
    console.error('getPartnerPortalSummary Error:', error);
    return res.status(500).json({ error: 'تعذر تحميل بيانات بوابة الشريك الذاتية.' });
  }
};

/**
 * 2. كشف الحساب التفصيلي مع الرصيد التراكمي (Statement of Account - SOA)
 */
export const getPartnerStatementOfAccount = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;

  const partnerId = (req.query.partnerId as string) || (req.headers['x-partner-id'] as string);
  const startDate = (req.query.startDate as string) || '2026-01-01';
  const endDate = (req.query.endDate as string) || new Date().toISOString().slice(0, 10);

  if (!isValidUuid(partnerId)) {
    return res.status(400).json({ error: 'معرف الشريك غير صالح.' });
  }
  if (!isValidIsoDate(startDate) || !isValidIsoDate(endDate)) {
    return res.status(400).json({ error: 'نطاق التواريخ غير صالح (YYYY-MM-DD).' });
  }

  try {
    const partnerRes = await queryWithTenant(
      companyId,
      `SELECT id, code, name_ar, partner_type FROM partners WHERE id = $1 AND company_id = $2`,
      [partnerId, companyId]
    );
    if (partnerRes.rows.length === 0) {
      return res.status(404).json({ error: 'الشريك المحدد غير مسجل.' });
    }
    const partner = partnerRes.rows[0];
    const isCustomer = partner.partner_type === 'CUSTOMER';

    // 1. جلب الفواتير
    const invoicesRes = await queryWithTenant(
      companyId,
      `SELECT id, invoice_number doc_number, invoice_date trans_date,
              invoice_type trans_type, total_amount amount,
              'فاتورة ضريبية رسمية' trans_desc
       FROM invoices
       WHERE company_id = $1 AND partner_id = $2 AND invoice_date BETWEEN $3 AND $4
       ORDER BY invoice_date ASC, created_at ASC`,
      [companyId, partnerId, startDate, endDate]
    );

    // 2. جلب سندات القبض والصرف
    const paymentsRes = await queryWithTenant(
      companyId,
      `SELECT id, receipt_number doc_number, payment_date trans_date,
              payment_direction trans_type, amount,
              COALESCE(note, 'سند سداد / قبض مسجل') trans_desc
       FROM partner_payment_receipts
       WHERE company_id = $1 AND partner_id = $2 AND payment_date BETWEEN $3 AND $4
       ORDER BY payment_date ASC, created_at ASC`,
      [companyId, partnerId, startDate, endDate]
    );

    // 3. دمج الحركات وترتيبها زمنياً
    const allTransactions: any[] = [];

    for (const inv of invoicesRes.rows) {
      const amt = Number(inv.amount) || 0;
      allTransactions.push({
        id: inv.id,
        date: inv.trans_date,
        docNumber: inv.doc_number,
        description: `${inv.trans_desc} (${inv.doc_number})`,
        debit: isCustomer ? amt : 0.00,
        credit: isCustomer ? 0.00 : amt,
        type: 'INVOICE'
      });
    }

    for (const p of paymentsRes.rows) {
      const amt = Number(p.amount) || 0;
      allTransactions.push({
        id: p.id,
        date: p.trans_date,
        docNumber: p.doc_number,
        description: `${p.trans_desc} (${p.doc_number})`,
        debit: isCustomer ? 0.00 : amt,
        credit: isCustomer ? amt : 0.00,
        type: 'PAYMENT'
      });
    }

    allTransactions.sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime());

    // 4. احتساب الرصيد التراكمي خطوة بخطوة
    let runningBalance = 0.00;
    let totalDebit = 0.00;
    let totalCredit = 0.00;

    const statementLines = allTransactions.map(item => {
      totalDebit = round2(totalDebit + item.debit);
      totalCredit = round2(totalCredit + item.credit);
      runningBalance = round2(runningBalance + (item.debit - item.credit));
      return {
        ...item,
        runningBalance
      };
    });

    return res.json({
      partner: {
        id: partner.id,
        code: partner.code,
        name: partner.name_ar,
        partnerType: partner.partner_type
      },
      period: { startDate, endDate },
      summary: {
        totalDebit,
        totalCredit,
        closingBalance: runningBalance,
        balanceStatus: runningBalance >= 0 ? 'مدين (مستحق للمنشأة)' : 'دائن (مستحق للشريك)'
      },
      lines: statementLines
    });
  } catch (error: any) {
    console.error('getPartnerStatementOfAccount Error:', error);
    return res.status(500).json({ error: 'تعذر استخراج كشف الحساب.' });
  }
};

/**
 * 3. رفع وتقديم فاتورة مورد إلكترونية عبر البوابة (Submit Supplier Portal Invoice)
 */
export const submitSupplierInvoice = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;

  const {
    partnerId,
    supplierInvoiceNumber,
    invoiceDate = new Date().toISOString().slice(0, 10),
    dueDate,
    subtotalAmount,
    taxAmount = 0.00,
    totalAmount,
    purchaseOrderId,
    attachmentDocRef,
    notes
  } = req.body || {};

  if (!isValidUuid(partnerId)) {
    return res.status(400).json({ error: 'معرف المورد غير صالح.' });
  }
  if (!supplierInvoiceNumber || typeof supplierInvoiceNumber !== 'string' || !supplierInvoiceNumber.trim()) {
    return res.status(400).json({ error: 'رقم فاتورة المورد مطلوب.' });
  }
  if (!isValidIsoDate(invoiceDate)) {
    return res.status(400).json({ error: 'تاريخ الفاتورة غير صالح.' });
  }

  const subtotal = round2(Number(subtotalAmount));
  const tax = round2(Number(taxAmount));
  const total = round2(Number(totalAmount));

  if (subtotal <= 0 || isNaN(subtotal) || total <= 0 || isNaN(total)) {
    return res.status(400).json({ error: 'المبالغ المالية للفاتورة غير صالحة.' });
  }

  const calculatedTotal = round2(subtotal + tax);
  if (Math.abs(calculatedTotal - total) > 0.05) {
    return res.status(400).json({
      error: `إجمالي الفاتورة (${total}) لا يتطابق مع المجموع قبل الضريبة والضريبة (${calculatedTotal}).`
    });
  }

  try {
    const result = await withTenantTransaction(companyId, async (client) => {
      // التحقق من المورد
      const partRes = await client.query(
        `SELECT id, name_ar, partner_type FROM partners WHERE id = $1 AND company_id = $2`,
        [partnerId, companyId]
      );
      if (partRes.rows.length === 0) {
        throw new Error('المورد المحدد غير مسجل.');
      }

      // فحص عدم تكرار الفاتورة
      const dupRes = await client.query(
        `SELECT id FROM portal_supplier_invoices 
         WHERE company_id = $1 AND partner_id = $2 AND supplier_invoice_number = $3`,
        [companyId, partnerId, supplierInvoiceNumber.trim()]
      );
      if (dupRes.rows.length > 0) {
        const err: any = new Error(`فاتورة المورد برقم (${supplierInvoiceNumber.trim()}) مسجلة مسبقاً.`);
        err.statusCode = 409;
        throw err;
      }

      // التحقق من أمر الشراء إذا حُدد
      let poId = null;
      if (isValidUuid(purchaseOrderId)) {
        const poRes = await client.query(
          `SELECT id, order_number, order_total FROM purchase_orders WHERE id = $1 AND company_id = $2`,
          [purchaseOrderId, companyId]
        );
        if (poRes.rows.length > 0) {
          poId = poRes.rows[0].id;
        }
      }

      const insertRes = await client.query(
        `INSERT INTO portal_supplier_invoices 
          (company_id, partner_id, purchase_order_id, supplier_invoice_number, invoice_date, due_date,
           subtotal_amount, tax_amount, total_amount, currency_code, status, attachment_doc_ref, notes)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'EGP', 'SUBMITTED', $10, $11)
         RETURNING *`,
        [
          companyId,
          partnerId,
          poId,
          supplierInvoiceNumber.trim(),
          invoiceDate,
          dueDate && isValidIsoDate(dueDate) ? dueDate : null,
          subtotal,
          tax,
          total,
          attachmentDocRef ? attachmentDocRef.trim() : null,
          notes ? notes.trim() : `فاتورة مرفوعة عبر بوابة الخدمة الذاتية`
        ]
      );

      await writeAuditLog(client, {
        companyId,
        userId: user.userId,
        actionType: 'PORTAL_SUPPLIER_INVOICE_SUBMITTED',
        details: { partnerId, supplierInvoiceNumber: supplierInvoiceNumber.trim(), total }
      });

      return insertRes.rows[0];
    });

    return res.status(201).json({
      message: 'تم رفع فاتورة المورد إلكترونياً بنجاح وجارٍ مراجعتها من قسم الحسابات.',
      invoice: result
    });
  } catch (error: any) {
    console.error('submitSupplierInvoice Error:', error);
    const code = error.statusCode || 400;
    return res.status(code).json({ error: error.message || 'تعذر تسجيل فاتورة المورد.' });
  }
};

/**
 * 4. مراجعة واعتماد فاتورة المورد من المحاسب (Review & Approve Supplier Invoice)
 */
export const reviewAndApproveSupplierInvoice = async (req: Request, res: Response) => {
  const user = req.user!;
  if (!requireBranchScope(user, res)) return;
  const companyId = req.tenantCompanyId || user.companyId;

  const { id } = req.params;
  const { decision, reviewNotes } = req.body || {};

  if (!isValidUuid(id)) {
    return res.status(400).json({ error: 'معرف فاتورة المورد غير صالح.' });
  }
  if (!['APPROVED_FOR_PAYMENT', 'REJECTED'].includes(decision)) {
    return res.status(400).json({ error: 'القرار يجب أن يكون APPROVED_FOR_PAYMENT أو REJECTED.' });
  }

  try {
    const result = await withTenantTransaction(companyId, async (client) => {
      const invRes = await client.query(
        `SELECT psi.*, p.name_ar supplier_name 
         FROM portal_supplier_invoices psi
         JOIN partners p ON psi.partner_id = p.id
         WHERE psi.id = $1 AND psi.company_id = $2`,
        [id, companyId]
      );
      if (invRes.rows.length === 0) {
        throw new Error('فاتورة المورد غير موجودة.');
      }
      const inv = invRes.rows[0];

      const updateRes = await client.query(
        `UPDATE portal_supplier_invoices 
         SET status = $1, review_notes = $2, reviewed_by = $3, reviewed_at = NOW()
         WHERE id = $4 AND company_id = $5
         RETURNING *`,
        [
          decision,
          reviewNotes ? reviewNotes.trim() : (decision === 'APPROVED_FOR_PAYMENT' ? 'معتمدة للصرف والمطابقة' : 'مرفوضة لعدم اكتمال المستندات'),
          user.userId,
          id,
          companyId
        ]
      );

      await writeAuditLog(client, {
        companyId,
        userId: user.userId,
        actionType: 'PORTAL_SUPPLIER_INVOICE_REVIEWED',
        details: { invoiceId: id, decision, supplier: inv.supplier_name, total: inv.total_amount }
      });

      return updateRes.rows[0];
    });

    return res.status(200).json({
      message: result.status === 'APPROVED_FOR_PAYMENT'
        ? 'تم اعتماد فاتورة المورد بنجاح وجاهزة للتسوية والصرف.'
        : 'تم رفض فاتورة المورد وإشعار الشريك.',
      invoice: result
    });
  } catch (error: any) {
    console.error('reviewAndApproveSupplierInvoice Error:', error);
    return res.status(400).json({ error: error.message || 'تعذر مراجعة فاتورة المورد.' });
  }
};

/**
 * 5. مصادقة الرصيد الإلكترونية وتسجيل الفروقات (Submit Balance Confirmation / Dispute)
 */
export const submitPartnerBalanceConfirmation = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;

  const {
    partnerId,
    asOfDate = new Date().toISOString().slice(0, 10),
    partnerClaimedBalance,
    confirmedByName,
    disputeReason
  } = req.body || {};

  if (!isValidUuid(partnerId)) {
    return res.status(400).json({ error: 'معرف الشريك غير صالح.' });
  }
  if (!isValidIsoDate(asOfDate)) {
    return res.status(400).json({ error: 'تاريخ المصادقة غير صالح.' });
  }
  if (!confirmedByName || typeof confirmedByName !== 'string' || !confirmedByName.trim()) {
    return res.status(400).json({ error: 'اسم المفوض الموقع على المصادقة مطلوب.' });
  }
  const claimedBal = round2(Number(partnerClaimedBalance));
  if (isNaN(claimedBal)) {
    return res.status(400).json({ error: 'رصيد الشريك المصرح به غير صالح.' });
  }

  try {
    const result = await withTenantTransaction(companyId, async (client) => {
      // أ. احتساب الرصيد الدفتري الحالي في النظام
      const invRes = await client.query(
        `SELECT COALESCE(SUM(total_amount), 0.00)::numeric total_invoiced
         FROM invoices
         WHERE company_id = $1 AND partner_id = $2 AND invoice_date <= $3`,
        [companyId, partnerId, asOfDate]
      );
      const totalInvoiced = Number(invRes.rows[0].total_invoiced) || 0;

      const payRes = await client.query(
        `SELECT COALESCE(SUM(amount), 0.00)::numeric total_paid
         FROM partner_payment_receipts
         WHERE company_id = $1 AND partner_id = $2 AND payment_date <= $3`,
        [companyId, partnerId, asOfDate]
      );
      const totalPaid = Number(payRes.rows[0].total_paid) || 0;

      const systemBalance = round2(totalInvoiced - totalPaid);
      const varianceAmount = round2(claimedBal - systemBalance);

      let reconStatus = 'CONFIRMED';
      if (Math.abs(varianceAmount) >= 0.01) {
        reconStatus = 'DISPUTED';
        if (!disputeReason || !disputeReason.trim()) {
          throw new Error('يوجد فارق بين الرصيد الدفتري ورصيد الشريك، يرجى تزويد سبب النزاع والفروقات.');
        }
      }

      // إنشاء تجزئة توقيع رقمي للمصادقة
      const signatureHash = crypto
        .createHash('sha256')
        .update(`${companyId}:${partnerId}:${asOfDate}:${systemBalance}:${claimedBal}:${confirmedByName.trim()}`)
        .digest('hex');

      const insertRes = await client.query(
        `INSERT INTO portal_soa_reconciliations 
          (company_id, partner_id, as_of_date, system_balance, partner_claimed_balance,
           variance_amount, status, dispute_reason, confirmed_by_name, signature_hash)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         RETURNING *`,
        [
          companyId,
          partnerId,
          asOfDate,
          systemBalance,
          claimedBal,
          varianceAmount,
          reconStatus,
          disputeReason ? disputeReason.trim() : null,
          confirmedByName.trim(),
          signatureHash
        ]
      );

      await writeAuditLog(client, {
        companyId,
        userId: user.userId,
        actionType: 'PORTAL_SOA_RECONCILED',
        details: { partnerId, asOfDate, systemBalance, claimedBal, varianceAmount, reconStatus }
      });

      return insertRes.rows[0];
    });

    return res.status(201).json({
      message: result.status === 'CONFIRMED'
        ? 'تم توثيق مصادقة الرصيد الإلكترونية وتطابق الحسابات بنسبة 100% بنجاح.'
        : 'تم تسجيل نزاع الرصيد وجارٍ مراجعة الفروقات مع الحسابات العامة.',
      reconciliation: result
    });
  } catch (error: any) {
    console.error('submitPartnerBalanceConfirmation Error:', error);
    return res.status(400).json({ error: error.message || 'تعذر تسجيل مصادقة الرصيد.' });
  }
};

/**
 * 6. تقديم طلب بضاعة أو استفسار عرض أسعار من العميل (Customer Portal Order / RFQ)
 */
export const submitCustomerOrderRequest = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;

  const {
    partnerId,
    requestType = 'ORDER',
    items = [],
    deliveryAddress,
    notes
  } = req.body || {};

  if (!isValidUuid(partnerId)) {
    return res.status(400).json({ error: 'معرف العميل غير صالح.' });
  }
  if (!['ORDER', 'RFQ_INQUIRY'].includes(requestType)) {
    return res.status(400).json({ error: 'نوع الطلب غير مدعوم.' });
  }
  if (!Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: 'يجب اختيار صنف واحد على الأقل في الطلب.' });
  }

  try {
    const result = await withTenantTransaction(companyId, async (client) => {
      let estimatedTotal = 0.00;
      for (const item of items) {
        const qty = Number(item.quantity) || 1;
        const price = Number(item.unitPrice) || 0;
        estimatedTotal = round2(estimatedTotal + (qty * price));
      }

      const orderRequestNumber = `POR-${Date.now().toString().slice(-6)}-${Math.floor(Math.random() * 900 + 100)}`;

      const insertRes = await client.query(
        `INSERT INTO portal_customer_orders 
          (company_id, partner_id, order_request_number, request_type, items_payload, estimated_total, status, delivery_address, notes)
         VALUES ($1, $2, $3, $4, $5, $6, 'PENDING', $7, $8)
         RETURNING *`,
        [
          companyId,
          partnerId,
          orderRequestNumber,
          requestType,
          JSON.stringify(items),
          estimatedTotal,
          deliveryAddress ? deliveryAddress.trim() : null,
          notes ? notes.trim() : null
        ]
      );

      await writeAuditLog(client, {
        companyId,
        userId: user.userId,
        actionType: 'PORTAL_CUSTOMER_ORDER_PLACED',
        details: { partnerId, orderRequestNumber, estimatedTotal, requestType }
      });

      return insertRes.rows[0];
    });

    return res.status(201).json({
      message: 'تم إرسال طلبكم بنجاح وسيتواصل معكم فريق المبيعات فوراً.',
      order: result
    });
  } catch (error: any) {
    console.error('submitCustomerOrderRequest Error:', error);
    return res.status(400).json({ error: error.message || 'تعذر تقديم طلب العميل.' });
  }
};

/**
 * 7. إصدار وتفعيل مفتاح دخول البوابة لشريك مسجل (Provision Partner Portal Access)
 */
export const provisionPartnerPortalAccess = async (req: Request, res: Response) => {
  const user = req.user!;
  if (!requireBranchScope(user, res)) return;
  const companyId = req.tenantCompanyId || user.companyId;

  const { partnerId, portalEmail, portalRole = 'SUPPLIER' } = req.body || {};

  if (!isValidUuid(partnerId)) {
    return res.status(400).json({ error: 'معرف الشريك غير صالح.' });
  }
  if (!portalEmail || !portalEmail.includes('@')) {
    return res.status(400).json({ error: 'البريد الإلكتروني لدخول البوابة مطلوب.' });
  }

  const accessKey = `nzm_b2b_${crypto.randomBytes(16).toString('hex')}`;

  try {
    const result = await withTenantTransaction(companyId, async (client) => {
      const partRes = await client.query(
        `SELECT id, name_ar FROM partners WHERE id = $1 AND company_id = $2`,
        [partnerId, companyId]
      );
      if (partRes.rows.length === 0) throw new Error('الشريك المحدد غير موجود.');

      const upsertRes = await client.query(
        `INSERT INTO portal_partner_accounts 
          (company_id, partner_id, portal_role, access_key, portal_email, is_active, last_login_at)
         VALUES ($1, $2, $3, $4, $5, TRUE, NOW())
         ON CONFLICT (company_id, partner_id)
         DO UPDATE SET 
           portal_role = EXCLUDED.portal_role,
           access_key = EXCLUDED.access_key,
           portal_email = EXCLUDED.portal_email,
           is_active = TRUE,
           last_login_at = NOW()
         RETURNING *`,
        [companyId, partnerId, portalRole, accessKey, portalEmail.trim()]
      );

      await writeAuditLog(client, {
        companyId,
        userId: user.userId,
        actionType: 'PORTAL_ACCESS_PROVISIONED',
        details: { partnerId, portalRole, portalEmail: portalEmail.trim() }
      });

      return upsertRes.rows[0];
    });

    return res.status(201).json({
      message: 'تم تفعيل حساب وبوابة الخدمة الذاتية للشريك بنجاح.',
      account: result
    });
  } catch (error: any) {
    console.error('provisionPartnerPortalAccess Error:', error);
    return res.status(400).json({ error: error.message || 'تعذر تفعيل حساب البوابة للشريك.' });
  }
};

/**
 * 8. البوابة الاستعراضية العامة للموردين والشركاء (Public B2B Partner Portal Preview & API)
 * تخدم طلبات GET /api/v1/b2b-portal/summary سواء بصيغة JSON مهيكلة أو صفحة ويب متجاوبة
 */
export const getPublicDemoPartnerPortalSummary = async (req: Request, res: Response) => {
  const isHtml = req.headers.accept?.includes('text/html') || req.query.format === 'html';

  const demoData = {
    status: 'ACTIVE',
    portal: 'نُـظُـم ERP — بوابة الشركاء والموردين B2B Self-Service Portal',
    portalUrl: 'https://nuzum-erp.me/api/v1/b2b-portal/summary',
    partner: {
      id: 'PTR-DS-2026-01',
      nameAr: 'شركة النيل للتجارة والتوريدات الهندسية ش.م.م',
      nameEn: 'Nile Engineering & Trading Supplies LLC',
      taxNumber: '310492881',
      commercialReg: '109482-القاهرة',
      category: 'مورد معتمد (Approved Grade-A Supplier)',
      portalRole: 'SUPPLIER_ADMIN',
      contactPerson: 'م. أحمد الشريف',
      email: 'vendor.portal@nuzum-erp.com',
      phone: '+20 100 123 4567'
    },
    financialMetrics: {
      currentBalance: 485000.00,
      currency: 'EGP',
      creditLimit: 1500000.00,
      availableCredit: 1015000.00,
      overdueAmount: 0.00,
      approvedInvoicesTotal: 920000.00,
      pendingChecksTotal: 305000.00,
      lastPaymentDate: '2026-10-25'
    },
    statementOfAccount: [
      { date: '2026-10-15', docType: 'فاتورة توريد', ref: 'PINV-2026-881', desc: 'توريد توربينات ومحابس ضغط عالي', debit: 350000.00, credit: 0.00, balance: 350000.00 },
      { date: '2026-10-25', docType: 'سند صرف بنكي', ref: 'PAY-2026-402', desc: 'سداد دفعة نقدية عبر تحويل CIB', debit: 0.00, credit: 200000.00, balance: 150000.00 },
      { date: '2026-11-01', docType: 'فاتورة توريد', ref: 'PINV-2026-904', desc: 'توريد كابلات ضغط عالي وأجهزة PLC', debit: 335000.00, credit: 0.00, balance: 485000.00 }
    ],
    pendingChecksPdc: [
      { checkNumber: 'CHQ-2026-501', bank: 'البنك التجاري الدولي CIB', dueDate: '2026-11-20', amount: 85000.00, status: 'برسم التحصيل' },
      { checkNumber: 'CHQ-2026-502', bank: 'مصرف الراجحي', dueDate: '2026-12-15', amount: 220000.00, status: 'برسم التحصيل' }
    ],
    approvedInvoices: [
      { invoiceNumber: 'BILL-2026-4412', date: '2026-11-01', amount: 335000.00, vat: 46900.00, wht: 3350.00, netPayable: 378550.00, status: 'معتمدة للصرف' }
    ],
    activePurchaseOrders: [
      { poNumber: 'PO-2026-108', orderDate: '2026-10-28', deliveryDate: '2026-11-15', totalAmount: 450000.00, deliveredAmount: 335000.00, fulfillmentRate: '74.4%' }
    ],
    security: {
      tenantIsolation: 'ENFORCED (PostgreSQL Row-Level Security)',
      encryption: 'TLS 1.3 / AES-256 GCM',
      timestamp: new Date().toISOString()
    }
  };

  if (!isHtml) {
    return res.status(200).json(demoData);
  }

  // Render a responsive visual HTML dashboard for browser visits
  const html = `<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>بوابة الشركاء والموردين B2B | نُـظُـم ERP</title>
  <script src="https://cdn.tailwindcss.com"></script>
  <link href="https://fonts.googleapis.com/css2?family=Cairo:wght@400;600;700;800;900&display=swap" rel="stylesheet">
  <style>body { font-family: 'Cairo', sans-serif; }</style>
</head>
<body class="bg-slate-950 text-slate-100 min-h-screen p-4 md:p-8">
  <div class="max-w-6xl mx-auto space-y-6">
    <!-- Top Header -->
    <header class="flex flex-col md:flex-row justify-between items-start md:items-center bg-slate-900 border border-slate-800 rounded-3xl p-6 shadow-2xl gap-4">
      <div>
        <div class="flex items-center gap-3">
          <div class="w-10 h-10 rounded-2xl bg-indigo-600 flex items-center justify-center text-xl shadow-lg shadow-indigo-500/30">🤝</div>
          <div>
            <h1 class="text-xl md:text-2xl font-black text-white">بوابة الشركاء والخدمة الذاتية (B2B Partner Portal)</h1>
            <p class="text-xs text-slate-400">نُـظُـم Cloud ERP v4.0 • مسار الربط الآمن للشركاء والموردين</p>
          </div>
        </div>
      </div>
      <div class="flex items-center gap-3">
        <a href="/" class="px-4 py-2 bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-bold rounded-xl border border-slate-700 transition">العودة للمنظومة</a>
        <a href="/website.html" class="px-4 py-2 bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-bold rounded-xl transition shadow-lg shadow-indigo-600/30">الموقع التعريفي</a>
      </div>
    </header>

    <!-- Partner Info Card -->
    <div class="grid grid-cols-1 md:grid-cols-4 gap-4">
      <div class="bg-slate-900/90 border border-slate-800 rounded-2xl p-5">
        <span class="text-slate-400 text-xs font-bold block mb-1">اسم الشريك / المورد</span>
        <span class="text-base font-black text-white">${demoData.partner.nameAr}</span>
        <span class="text-[11px] text-emerald-400 block mt-1">✓ ${demoData.partner.category}</span>
      </div>
      <div class="bg-slate-900/90 border border-slate-800 rounded-2xl p-5">
        <span class="text-slate-400 text-xs font-bold block mb-1">الرصيد القائم المستحق</span>
        <span class="text-2xl font-black text-emerald-400">${Number(demoData.financialMetrics.currentBalance).toLocaleString()} <span class="text-xs text-slate-300">ج.م</span></span>
        <span class="text-[11px] text-slate-400 block mt-1">سقف الائتمان: ${Number(demoData.financialMetrics.creditLimit).toLocaleString()} ج.م</span>
      </div>
      <div class="bg-slate-900/90 border border-slate-800 rounded-2xl p-5">
        <span class="text-slate-400 text-xs font-bold block mb-1">شيكات آجلة برسم التحصيل (PDC)</span>
        <span class="text-2xl font-black text-amber-400">${Number(demoData.financialMetrics.pendingChecksTotal).toLocaleString()} <span class="text-xs text-slate-300">ج.م</span></span>
        <span class="text-[11px] text-slate-400 block mt-1">عدد 2 شيك تحت التحصيل</span>
      </div>
      <div class="bg-slate-900/90 border border-slate-800 rounded-2xl p-5">
        <span class="text-slate-400 text-xs font-bold block mb-1">الرقم الضريبي والسجل</span>
        <span class="font-mono font-bold text-white block text-sm">${demoData.partner.taxNumber}</span>
        <span class="text-[11px] text-slate-400 block mt-1">سجل: ${demoData.partner.commercialReg}</span>
      </div>
    </div>

    <!-- Statement of Account (كشف الحساب) -->
    <div class="bg-slate-900 border border-slate-800 rounded-3xl p-6 shadow-xl space-y-4">
      <div class="flex justify-between items-center border-b border-slate-800 pb-4">
        <div>
          <h2 class="text-lg font-black text-white">📋 كشف الحساب التراكمي (Statement of Account)</h2>
          <p class="text-xs text-slate-400">آخر الحركات المالية المعتمدة والمطابقة مع الأستاذ العام</p>
        </div>
        <button onclick="window.print()" class="px-3 py-1.5 bg-slate-800 hover:bg-slate-700 text-slate-200 rounded-xl text-xs font-bold border border-slate-700">🖨️ طباعة كشف الحساب</button>
      </div>
      <div class="overflow-x-auto">
        <table class="w-full text-right text-xs">
          <thead class="bg-slate-800/60 text-slate-400 font-bold">
            <tr>
              <th class="p-3">التاريخ</th>
              <th class="p-3">نوع المستند</th>
              <th class="p-3">رقم المرجع</th>
              <th class="p-3">البيان والشرح</th>
              <th class="p-3">مدين (لنا)</th>
              <th class="p-3">دائن (سداد)</th>
              <th class="p-3">الرصيد التراكمي</th>
            </tr>
          </thead>
          <tbody class="divide-y divide-slate-800">
            ${demoData.statementOfAccount.map(row => `
              <tr class="hover:bg-slate-800/40 transition">
                <td class="p-3 font-mono">${row.date}</td>
                <td class="p-3"><span class="px-2 py-0.5 rounded bg-indigo-500/10 text-indigo-300 border border-indigo-500/20">${row.docType}</span></td>
                <td class="p-3 font-mono font-bold text-white">${row.ref}</td>
                <td class="p-3 text-slate-300">${row.desc}</td>
                <td class="p-3 font-bold ${row.debit > 0 ? 'text-emerald-400 font-mono' : 'text-slate-500'}">${row.debit > 0 ? Number(row.debit).toLocaleString() : '-'}</td>
                <td class="p-3 font-bold ${row.credit > 0 ? 'text-rose-400 font-mono' : 'text-slate-500'}">${row.credit > 0 ? Number(row.credit).toLocaleString() : '-'}</td>
                <td class="p-3 font-black font-mono text-white">${Number(row.balance).toLocaleString()} ج.م</td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      </div>
    </div>

    <!-- Active Checks and Invoices -->
    <div class="grid grid-cols-1 md:grid-cols-2 gap-6">
      <!-- PDC Checks -->
      <div class="bg-slate-900 border border-slate-800 rounded-3xl p-6 shadow-xl space-y-3">
        <h3 class="text-base font-black text-amber-300">💳 محفظة الشيكات الآجلة (PDC Under Collection)</h3>
        <div class="space-y-2">
          ${demoData.pendingChecksPdc.map(chk => `
            <div class="p-3 rounded-2xl bg-slate-950/60 border border-slate-800 flex justify-between items-center text-xs">
              <div>
                <span class="font-bold text-white block">${chk.checkNumber} • ${chk.bank}</span>
                <span class="text-slate-400 text-[11px]">تاريخ الاستحقاق: ${chk.dueDate}</span>
              </div>
              <div class="text-left">
                <span class="font-black text-amber-400 font-mono block">${Number(chk.amount).toLocaleString()} ج.م</span>
                <span class="px-2 py-0.5 rounded bg-amber-500/10 text-amber-300 text-[10px]">${chk.status}</span>
              </div>
            </div>
          `).join('')}
        </div>
      </div>

      <!-- Approved Invoices -->
      <div class="bg-slate-900 border border-slate-800 rounded-3xl p-6 shadow-xl space-y-3">
        <h3 class="text-base font-black text-emerald-300">📑 الفواتير المعتمدة للصرف (Approved Invoices)</h3>
        <div class="space-y-2">
          ${demoData.approvedInvoices.map(inv => `
            <div class="p-3 rounded-2xl bg-slate-950/60 border border-slate-800 flex justify-between items-center text-xs">
              <div>
                <span class="font-bold text-white block">${inv.invoiceNumber}</span>
                <span class="text-slate-400 text-[11px]">تاريخ الاستحقاق: ${inv.date} (ق.م: ${inv.vat} ج.م)</span>
              </div>
              <div class="text-left">
                <span class="font-black text-emerald-400 font-mono block">${Number(inv.netPayable).toLocaleString()} ج.م</span>
                <span class="px-2 py-0.5 rounded bg-emerald-500/10 text-emerald-300 text-[10px]">${inv.status}</span>
              </div>
            </div>
          `).join('')}
        </div>
      </div>
    </div>

    <!-- Footer Note -->
    <footer class="text-center text-xs text-slate-500 py-4 border-t border-slate-900">
      جميع البيانات محمية بمعايير عزل المستأجرين (RLS) ومطابقة للمعايير المحاسبية الدولية IFRS • نُـظُـم ERP 2026
    </footer>
  </div>
</body>
</html>`;

  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  return res.status(200).send(html);
};


