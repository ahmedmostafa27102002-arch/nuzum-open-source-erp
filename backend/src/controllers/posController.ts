import { createHash, randomUUID } from 'crypto';
import { Response } from 'express';
import { z } from 'zod';
import { withTenantTransaction, writeAuditLog } from '../config/db';
import { AuthRequest } from '../middleware/auth';
import { isValidUuid, requireBranchScope, resolveBranchScope } from '../middleware/rbac';
import { JournalLineInput, recordAndPostJournalEntry, round2 } from '../services/ledgerService';
import { formatZodError } from '../middleware/security';

const PosCheckoutSchema = z.object({
  branchId: z.guid(),
  shiftId: z.string().uuid().optional(),
  idempotencyKey: z.string().trim().min(16).max(128).regex(/^[A-Za-z0-9._:-]+$/),
  items: z.array(z.object({
    sku: z.string().trim().min(1).max(60).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/),
    qty: z.number().finite().positive().max(1000, 'الحد الأقصى للكمية لكل صنف في نقطة البيع هو 1000 وحدة.')
      .refine(value => Math.abs(value * 100 - Math.round(value * 100)) < 0.000001, 'الكمية تقبل منزلتين عشريتين فقط.')
  }).strict()).min(1).max(100)
}).strict();

function posCheckoutError(res: Response, error: any) {
  const message = String(error?.message || 'تعذر إتمام عملية نقطة البيع.');
  const code = message.split(':', 1)[0];
  const requestId = (res.locals as any)?.requestId || undefined;
  const statuses: Record<string, number> = {
    BRANCH_NOT_FOUND: 422,
    BRANCH_SCOPE_DENIED: 403,
    PRODUCT_NOT_FOUND: 422,
    INSUFFICIENT_STOCK: 409,
    INVALID_PRODUCT_CONFIGURATION: 422,
    POS_IDEMPOTENCY_CONFLICT: 409,
    ACCOUNT_NOT_FOUND_OR_NOT_POSTABLE: 422,
    FISCAL_PERIOD_LOCKED: 422,
    FINANCIAL_PERIOD_LOCKED: 422,
    FRACTIONAL_QUANTITY_NOT_ALLOWED: 422,
    POS_TRANSACTION_LIMIT_EXCEEDED: 422,
    POS_SHIFT_LIMIT_EXCEEDED: 422,
    NO_OPEN_SHIFT: 422,
    INVALID_SHIFT_NOT_FOUND: 422,
    INVALID_SHIFT_SCOPE: 422,
    INVALID_SHIFT_CLOSED: 422,
    INVALID_SHIFT: 422
  };
  const status = statuses[code];
  if (!status) {
    console.error('[POS_CHECKOUT_ERROR]', error);
    return res.status(500).json({
      code: 'INTERNAL_ERROR',
      field: null,
      error: 'تعذر إتمام عملية نقطة البيع بسبب خطأ داخلي.',
      message: 'تعذر إتمام عملية نقطة البيع بسبب خطأ داخلي.',
      requestId
    });
  }
  return res.status(status).json({
    code,
    field: code.includes('QUANTITY') ? 'qty' : code.includes('SHIFT') ? 'shiftId' : null,
    error: message,
    message,
    requestId
  });
}

export async function checkoutPOS(req: AuthRequest, res: Response) {
  const user = req.user!;
  if (!requireBranchScope(user, res)) return;
  const companyId = req.tenantCompanyId || user.companyId;
  const parsed = PosCheckoutSchema.safeParse(req.body || {});
  if (!parsed.success) {
    return res.status(400).json(formatZodError(parsed.error));
  }

  const input = parsed.data;
  try {
    let targetBranchId = resolveBranchScope(user, input.branchId) || user.branchId;
    if (!isValidUuid(targetBranchId)) {
      const branchFallback = await withTenantTransaction(companyId, async client => {
        const bRes = await client.query(`SELECT id FROM branches WHERE company_id = $1 ORDER BY created_at ASC LIMIT 1`, [companyId]);
        return bRes.rows[0]?.id || null;
      });
      if (branchFallback) {
        targetBranchId = branchFallback;
      }
    }
    if (!isValidUuid(targetBranchId)) {
      return res.status(403).json({ code: 'BRANCH_SCOPE_REQUIRED', error: 'يجب تعيين المستخدم على فرع معتمد.' });
    }
    const resolvedBranchId = String(targetBranchId);
    const normalizedItems = input.items.map(item => ({ sku: item.sku, qty: round2(item.qty) }))
      .sort((a, b) => a.sku.localeCompare(b.sku));
    if (new Set(normalizedItems.map(item => item.sku.toLowerCase())).size !== normalizedItems.length) {
      return res.status(400).json({ code: 'VALIDATION_ERROR', error: 'لا تكرر الصنف في السلة؛ اجمع كميته في سطر واحد.' });
    }
    const effectiveIdempotencyKey = input.idempotencyKey || `POS-${createHash('sha256').update(`${companyId}:${resolvedBranchId}:${JSON.stringify(normalizedItems)}:${Date.now()}`).digest('hex').slice(0, 24)}`;
    const payloadHash = createHash('sha256')
      .update(JSON.stringify({
        companyId: companyId.toLowerCase(),
        branchId: resolvedBranchId.toLowerCase(),
        items: normalizedItems
      }), 'utf8')
      .digest('hex');
    const invoiceNumber = `POS-${createHash('sha256')
      .update(`${companyId.toLowerCase()}:${effectiveIdempotencyKey}`, 'utf8')
      .digest('hex').slice(0, 28).toUpperCase()}`;

    const requestedSkus = normalizedItems.map(i => i.sku);

    const result = await withTenantTransaction(companyId, async client => {
      // -------------------------------------------------------------
      // Query 1: Single Ultra-Fast Combined Pre-flight Verification & Read
      // (Branch validity + Business Date + Financial Period Lock + Idempotency + Products)
      // -------------------------------------------------------------
      const preflight = await client.query(`
        SELECT
          b.id AS branch_id,
          CURRENT_DATE::text AS business_date,
          (
            SELECT json_agg(p)
            FROM (
              SELECT id, sku, name_ar, selling_price, cost_price, default_tax_rate,
                     eta_tax_type, eta_tax_sub_type, eta_code_type, eta_item_code,
                     eta_unit_type, current_qty
              FROM products
              WHERE sku = ANY($3::text[]) AND company_id = $2 AND branch_id = $1
            ) p
          ) AS products,
          (
            SELECT row_to_json(inv)
            FROM (
              SELECT i.id, i.invoice_type, i.invoice_number, i.invoice_date, i.subtotal, i.tax_amount,
                     i.total_amount, i.payload_hash, i.journal_entry_id,
                     je.entry_number AS journal_entry_number
              FROM invoices i
              LEFT JOIN journal_entries je ON je.id = i.journal_entry_id AND je.company_id = i.company_id
              WHERE i.company_id = $2 AND i.invoice_number = $4
            ) inv
          ) AS existing_invoice,
          (
            SELECT row_to_json(fp)
            FROM (
              SELECT period_key, status, lock_reason
              FROM financial_periods
              WHERE company_id = $2 AND status IN ('LOCKED', 'CLOSED')
                AND CURRENT_DATE BETWEEN start_date AND end_date
              LIMIT 1
            ) fp
          ) AS locked_period
        FROM branches b
        WHERE b.id = $1 AND b.company_id = $2
      `, [targetBranchId, companyId, requestedSkus, invoiceNumber]);

      if (preflight.rowCount !== 1) {
        throw new Error('BRANCH_NOT_FOUND: الفرع غير مرتبط بالشركة الحالية.');
      }
      const pRow = preflight.rows[0];

      if (pRow.locked_period) {
        const lp = pRow.locked_period;
        const statusLabel = lp.status === 'LOCKED' ? 'مقفلة رقابياً (LOCKED)' : 'مغلقة نهائياً (CLOSED)';
        throw new Error(`FINANCIAL_PERIOD_LOCKED: الفترة المالية (${lp.period_key}) ${statusLabel} لمنع أي ترحيل أو تعديل بأثر رجعي.`);
      }

      // Check Idempotency Duplicate
      if (pRow.existing_invoice) {
        const existing = pRow.existing_invoice;
        if (existing.invoice_type !== 'POS' || existing.payload_hash !== payloadHash) {
          throw new Error('POS_IDEMPOTENCY_CONFLICT: مفتاح العملية مرتبط ببيانات نقطة بيع مختلفة.');
        }
        const linesRes = await client.query(
          `SELECT il.item_description, il.quantity, il.unit_price, il.sales_total,
                  il.line_tax_total, il.line_total, p.sku
           FROM invoice_lines il
           LEFT JOIN products p ON p.id = il.product_id
           WHERE il.invoice_id = $1
           ORDER BY il.line_number`,
          [existing.id]
        );
        return {
          status: 'POSTED_INTERNAL_ONLY',
          invoiceId: existing.id,
          invoiceNumber: existing.invoice_number,
          invoiceDate: String(existing.invoice_date).slice(0, 10),
          branchId: targetBranchId,
          totals: {
            netSubtotal: Number(existing.subtotal),
            taxAmount: Number(existing.tax_amount),
            finalTotalAmount: Number(existing.total_amount)
          },
          paymentStatus: 'PAID_RECORDED_CASH',
          einvoiceStatus: 'PENDING_NOT_SUBMITTED',
          journalEntry: existing.journal_entry_id
            ? { journalEntryId: existing.journal_entry_id, entryNumber: existing.journal_entry_number }
            : null,
          lines: linesRes.rows.map((line: any) => ({
            sku: line.sku || '',
            name: line.item_description,
            quantity: Number(line.quantity),
            unitPrice: Number(line.unit_price),
            subtotal: Number(line.sales_total),
            taxAmount: Number(line.line_tax_total),
            total: Number(line.line_total)
          })),
          duplicate: true
        };
      }

      const invoiceDate = String(pRow.business_date || '');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(invoiceDate)) {
        throw new Error('POS_BUSINESS_DATE_INVALID: تعذر تحديد تاريخ العمل من قاعدة البيانات.');
      }

      const productMap = new Map<string, any>();
      for (const p of (pRow.products || [])) {
        productMap.set(p.sku, p);
      }

      const lines: Array<{
        id: string;
        lineNumber: number;
        product: any;
        qty: number;
        unitPrice: number;
        taxRate: number;
        salesTotal: number;
        lineTax: number;
        lineTotal: number;
        lineCogs: number;
      }> = [];
      let subtotal = 0;
      let taxAmount = 0;
      let totalCogs = 0;

      for (let index = 0; index < normalizedItems.length; index++) {
        const item = normalizedItems[index];
        const product = productMap.get(item.sku);
        if (!product) {
          throw new Error('PRODUCT_NOT_FOUND: الصنف غير موجود في الشركة والفرع المحددين.');
        }
        const unitPrice = Number(product.selling_price);
        const unitCost = Number(product.cost_price);
        const taxRate = Number(product.default_tax_rate);
        const availableQty = Number(product.current_qty);
        if (!Number.isFinite(unitPrice) || unitPrice <= 0 ||
          !Number.isFinite(unitCost) || unitCost < 0 ||
          !Number.isFinite(taxRate) || taxRate < 0 || taxRate > 100 ||
          !['T1', 'T2'].includes(product.eta_tax_type) ||
          !/^[A-Za-z0-9]{1,10}$/.test(product.eta_tax_sub_type || '') ||
          !product.eta_item_code || !product.eta_unit_type) {
          throw new Error(`INVALID_PRODUCT_CONFIGURATION: بيانات السعر والتكلفة والتصنيف الضريبي للصنف (${item.sku}) غير مكتملة.`);
        }

        // فحص الكسور حسب وحدة المنتج (Discrete unit validation)
        const discreteUnits = ['EA', 'PCE', 'UNIT', 'PCS', 'قطعة', 'عدد', 'حبة', 'طرد', 'كرتونة', 'BOX', 'PKG'];
        const unitType = String(product.eta_unit_type || '').trim().toUpperCase();
        if (discreteUnits.includes(unitType) && !Number.isInteger(item.qty)) {
          throw new Error(`FRACTIONAL_QUANTITY_NOT_ALLOWED: الصنف (${product.name_ar}) يباع كوحدات صحيحة (${product.eta_unit_type}) ولا يقبل كسوراً (${item.qty}).`);
        }

        if (!Number.isFinite(availableQty) || availableQty < item.qty) {
          throw new Error(`INSUFFICIENT_STOCK: الرصيد المخزني غير كافٍ للصنف (${item.sku}).`);
        }
        const salesTotal = round2(item.qty * unitPrice);
        const lineTax = round2(salesTotal * taxRate / 100);
        const lineTotal = round2(salesTotal + lineTax);
        const lineCogs = round2(item.qty * unitCost);
        subtotal = round2(subtotal + salesTotal);
        taxAmount = round2(taxAmount + lineTax);
        totalCogs = round2(totalCogs + lineCogs);
        lines.push({
          id: randomUUID(),
          lineNumber: index + 1,
          product,
          qty: item.qty,
          unitPrice,
          taxRate,
          salesTotal,
          lineTax,
          lineTotal,
          lineCogs
        });
      }

      const totalAmount = round2(subtotal + taxAmount);
      if (subtotal <= 0 || totalAmount <= 0) {
        throw new Error('INVALID_PRODUCT_CONFIGURATION: إجمالي البيع يجب أن يكون أكبر من صفر بعد التقريب.');
      }
      const MAX_POS_TRANSACTION = 500000;
      if (totalAmount > MAX_POS_TRANSACTION) {
        throw new Error(`POS_TRANSACTION_LIMIT_EXCEEDED: إجمالي عملية نقطة البيع (${totalAmount} ج.م) يتجاوز الحد الأقصى المسموح به للعملية النقدية (${MAX_POS_TRANSACTION} ج.م).`);
      }

      // التحقق من وجود وردية نقدية مفتوحة للكاشير وربط البيع النقدي بها
      let shiftRes;
      if (input.shiftId) {
        shiftRes = await client.query(
          `SELECT id, shift_number, total_cash_sales, status 
           FROM pos_shifts 
           WHERE id = $1 AND company_id = $2 AND branch_id = $3 AND cashier_id = $4 AND status = 'OPEN' 
           FOR UPDATE`,
          [input.shiftId, companyId, targetBranchId, user.userId]
        );
        if (!shiftRes.rows || shiftRes.rows.length === 0) {
          throw new Error('INVALID_SHIFT_NOT_FOUND: معرف الوردية غير موجود أو لا يخص الوردية المفتوحة الحالية.');
        }
      } else {
        shiftRes = await client.query(
          `SELECT id, shift_number, total_cash_sales, status 
           FROM pos_shifts 
           WHERE company_id = $1 AND branch_id = $2 AND cashier_id = $3 AND status = 'OPEN' 
           ORDER BY opened_at DESC LIMIT 1 FOR UPDATE`,
          [companyId, targetBranchId, user.userId]
        );
        if (!shiftRes.rows || shiftRes.rows.length === 0) {
          throw new Error('NO_OPEN_SHIFT: لا توجد وردية نقدية مفتوحة للكاشير. يجب فتح وردية قبل إجراء عمليات البيع النقدي.');
        }
      }

      const activeShiftId = shiftRes.rows[0].id;
      const currentShiftSales = Number(shiftRes.rows[0].total_cash_sales || 0);

      const MAX_POS_SHIFT_TOTAL = 1000000;
      if (round2(currentShiftSales + totalAmount) > MAX_POS_SHIFT_TOTAL) {
        throw new Error(`POS_SHIFT_LIMIT_EXCEEDED: إجمالي مبيعات الوردية (${round2(currentShiftSales + totalAmount)} ج.م) يتجاوز سقف الوردية المسموح به (${MAX_POS_SHIFT_TOTAL} ج.م). يرجى إغلاق الوردية وتوريد النقدية.`);
      }

      await client.query(
        `UPDATE pos_shifts SET total_cash_sales = total_cash_sales + $1 WHERE id = $2`,
        [totalAmount, activeShiftId]
      );

      const invoiceId = randomUUID();
      const journalEntryId = randomUUID();
      const totalJeDebit = round2(totalAmount + totalCogs);

      // Build parameterized JSONB payloads (eliminates raw SQL string interpolation / Second-Order SQLi)
      const jeLinesPayload: Array<{ description: string; debit: number; credit: number; account_code: string }> = [
        { description: `تحصيل نقدي مسجل بواسطة الكاشير - ${invoiceNumber}`, debit: totalAmount, credit: 0, account_code: '1101' },
        { description: `إيراد بيع داخلي لنقطة البيع - ${invoiceNumber}`, debit: 0, credit: subtotal, account_code: '4101' }
      ];
      if (taxAmount > 0) {
        jeLinesPayload.push({
          description: `ضريبة مسجلة داخلياً غير مرسلة - ${invoiceNumber}`,
          debit: 0,
          credit: taxAmount,
          account_code: '2102'
        });
      }
      if (totalCogs > 0) {
        jeLinesPayload.push(
          { description: `تكلفة مبيعات نقطة البيع - ${invoiceNumber}`, debit: totalCogs, credit: 0, account_code: '5101' },
          { description: `صرف مخزون نقطة البيع - ${invoiceNumber}`, debit: 0, credit: totalCogs, account_code: '1104' }
        );
      }

      // Build COA deltas
      const coaDeltas = new Map<string, { debit: number; credit: number }>();
      const addCoaDelta = (acc: string, d: number, c: number) => {
        const cur = coaDeltas.get(acc) || { debit: 0, credit: 0 };
        cur.debit = round2(cur.debit + d);
        cur.credit = round2(cur.credit + c);
        coaDeltas.set(acc, cur);
      };
      addCoaDelta('1101', totalAmount, 0);
      addCoaDelta('4101', 0, subtotal);
      if (taxAmount > 0) addCoaDelta('2102', 0, taxAmount);
      if (totalCogs > 0) {
        addCoaDelta('5101', totalCogs, 0);
        addCoaDelta('1104', 0, totalCogs);
      }
      const coaPayload = Array.from(coaDeltas.entries()).map(([account_code, d]) => ({
        account_code,
        debit: d.debit,
        credit: d.credit
      }));

      const invLinesPayload = lines.map(l => ({
        id: l.id,
        product_id: l.product.id,
        line_number: l.lineNumber,
        item_description: String(l.product.name_ar),
        eta_code_type: String(l.product.eta_code_type),
        eta_item_code: String(l.product.eta_item_code),
        eta_unit_type: String(l.product.eta_unit_type),
        quantity: l.qty,
        unit_price: l.unitPrice,
        sales_total: l.salesTotal,
        line_tax_total: l.lineTax,
        line_total: l.lineTotal
      }));

      const taxLinesPayload = lines.filter(l => l.lineTax > 0).map(l => ({
        invoice_line_id: l.id,
        tax_type: String(l.product.eta_tax_type),
        sub_type: String(l.product.eta_tax_sub_type),
        tax_rate: l.taxRate,
        tax_amount: l.lineTax
      }));

      const stockLinesPayload = lines.map(l => ({
        product_id: l.product.id,
        qty: l.qty
      }));

      // -------------------------------------------------------------
      // Query 2: Single Unified Atomic Parameterized CTE Write
      // Replaces 16 sequential roundtrips with 1 atomic database transaction execution.
      // Database row locks are acquired and released in < 5ms before commit.
      // -------------------------------------------------------------
      const cteSql = `
        WITH ins_ae AS (
          INSERT INTO accounting_entries
          (id, company_id, branch_id, entry_number, entry_date, fiscal_year, source_module, source_reference, description, total_debit, total_credit, status, created_by)
          VALUES ($1, $2, $3, $4, $5::date, EXTRACT(YEAR FROM $5::date)::int, 'POS_INTERNAL_SALE', $6, $7, $8, $8, 'POSTED', $9)
          ON CONFLICT (id) DO NOTHING
        ),
        ins_je AS (
          INSERT INTO journal_entries
          (id, company_id, branch_id, entry_number, entry_date, source_module, source_reference, description, total_debit, total_credit, status, created_by)
          VALUES ($1, $2, $3, $4, $5::date, 'POS_INTERNAL_SALE', $6, $7, $8, $8, 'POSTED', $9)
          RETURNING id
        ),
        ins_je_lines AS (
          INSERT INTO journal_entry_lines (journal_entry_id, company_id, description, debit, credit, account_id)
          SELECT $1::uuid, $2::uuid, v.description, v.debit, v.credit, coa.id
          FROM jsonb_to_recordset($18::jsonb) AS v(description text, debit numeric, credit numeric, account_code text)
          JOIN chart_of_accounts coa ON coa.company_id = $2 AND coa.account_code = v.account_code AND coa.is_postable = TRUE
          RETURNING id
        ),
        ins_inv AS (
          INSERT INTO invoices
          (id, company_id, branch_id, invoice_number, invoice_type, eta_document_type, invoice_date, total_sales_amount, discount_amount, subtotal, tax_amount, wht_rate, wht_tax_amount, total_amount, payment_status, einvoice_status, created_by, payload_hash, journal_entry_id)
          VALUES ($10, $2, $3, $6, 'POS', 'I', $5::date, $11, 0, $11, $12, 0, 0, $13, 'PAID', 'PENDING', $9, $14, $1)
          RETURNING id
        ),
        ins_lines AS (
          INSERT INTO invoice_lines
          (id, invoice_id, product_id, line_number, item_description, eta_code_type, eta_item_code, eta_unit_type, quantity, unit_price, sales_total, discount_rate, discount_amount, net_total, line_tax_total, line_wht_total, line_total)
          SELECT v.id, $10::uuid, v.product_id, v.line_number, v.item_description, v.eta_code_type, v.eta_item_code, v.eta_unit_type, v.quantity, v.unit_price, v.sales_total, 0, 0, v.sales_total, v.line_tax_total, 0, v.line_total
          FROM jsonb_to_recordset($19::jsonb) AS v(id uuid, product_id uuid, line_number int, item_description text, eta_code_type text, eta_item_code text, eta_unit_type text, quantity numeric, unit_price numeric, sales_total numeric, line_tax_total numeric, line_total numeric)
        ),
        ins_taxes AS (
          INSERT INTO invoice_line_taxes
          (invoice_line_id, tax_type, sub_type, tax_rate, tax_amount, ledger_account_code)
          SELECT v.invoice_line_id, v.tax_type, v.sub_type, v.tax_rate, v.tax_amount, '2102'
          FROM jsonb_to_recordset($20::jsonb) AS v(invoice_line_id uuid, tax_type text, sub_type text, tax_rate numeric, tax_amount numeric)
        ),
        ins_stock_mv AS (
          INSERT INTO stock_movements
          (company_id, branch_id, product_id, movement_type, quantity, reference_code, created_by)
          SELECT $2::uuid, $3::uuid, v.product_id, 'OUT', v.qty, $6, $9::uuid
          FROM jsonb_to_recordset($21::jsonb) AS v(product_id uuid, qty numeric)
        ),
        ins_audit AS (
          INSERT INTO audit_logs
          (company_id, branch_id, user_id, user_name, role_name, action_type, module_name, entity_reference, details)
          VALUES ($2, $3, $9, $15, $16, 'POST_INTERNAL_POS_SALE', 'نقاط البيع والمخزون والمحاسبة', $6, $17)
        ),
        upd_coa AS (
          UPDATE chart_of_accounts coa
          SET current_debit = ROUND(coa.current_debit + v.debit, 2),
              current_credit = ROUND(coa.current_credit + v.credit, 2)
          FROM jsonb_to_recordset($22::jsonb) AS v(account_code text, debit numeric, credit numeric)
          WHERE coa.company_id = $2 AND coa.account_code = v.account_code AND coa.is_postable = TRUE
          RETURNING coa.id
        ),
        upd_stock AS (
          UPDATE products p
          SET current_qty = p.current_qty - v.qty
          FROM jsonb_to_recordset($21::jsonb) AS v(product_id uuid, qty numeric)
          WHERE p.id = v.product_id AND p.company_id = $2 AND p.branch_id = $3 AND p.current_qty >= v.qty
          RETURNING p.id
        )
        SELECT
          (SELECT id FROM ins_inv) AS inv_id,
          (SELECT count(*)::int FROM upd_stock) AS stock_updated,
          (SELECT count(*)::int FROM ins_je_lines) AS je_lines_inserted,
          (SELECT count(*)::int FROM upd_coa) AS coa_updated;
      `;

      const auditDetails = `تسجيل بيع نقدي داخلي بقيمة ${totalAmount} وتكلفة مخزون ${totalCogs}. لم يتم إرسال فاتورة إلكترونية إلى ETA.`;

      const writeResult = await client.query(cteSql, [
        journalEntryId,
        companyId,
        targetBranchId,
        `JE-${invoiceNumber}`,
        invoiceDate,
        invoiceNumber,
        `بيع نقدي داخلي عبر نقطة البيع؛ لم يُرسل كفاتورة ضريبية رسمية (${invoiceNumber})`,
        totalJeDebit,
        user.userId,
        invoiceId,
        subtotal,
        taxAmount,
        totalAmount,
        payloadHash,
        user.fullName || 'كاشير نقطة البيع',
        user.roleCode,
        auditDetails,
        JSON.stringify(jeLinesPayload),
        JSON.stringify(invLinesPayload),
        JSON.stringify(taxLinesPayload),
        JSON.stringify(stockLinesPayload),
        JSON.stringify(coaPayload)
      ]);

      const jeLinesInserted = Number(writeResult.rows[0]?.je_lines_inserted || 0);
      const coaUpdated = Number(writeResult.rows[0]?.coa_updated || 0);
      if (jeLinesInserted !== jeLinesPayload.length || coaUpdated !== coaPayload.length) {
        throw new Error('ACCOUNT_NOT_FOUND_OR_NOT_POSTABLE: تعذر الترحيل لعدم توفر حسابات الأستاذ العام المطلوبة لنقطة البيع أو عدم قابليتها للترحيل.');
      }

      const updatedCount = Number(writeResult.rows[0]?.stock_updated || 0);
      if (updatedCount !== lines.length) {
        throw new Error(`INSUFFICIENT_STOCK: الرصيد المخزني غير كافٍ أو تم حجزه بواسطة معاملة متزامنة.`);
      }

      return {
        status: 'POSTED_INTERNAL_ONLY',
        invoiceId,
        invoiceNumber,
        invoiceDate,
        branchId: targetBranchId,
        totals: { netSubtotal: subtotal, taxAmount, finalTotalAmount: totalAmount, totalCogs },
        paymentStatus: 'PAID_RECORDED_CASH',
        einvoiceStatus: 'PENDING_NOT_SUBMITTED',
        journalEntry: {
          id: journalEntryId,
          journalEntryId,
          entryNumber: `JE-${invoiceNumber}`,
          totalDebit: totalJeDebit,
          totalCredit: totalJeDebit
        },
        lines: lines.map(line => ({
          sku: line.product.sku,
          name: line.product.name_ar,
          quantity: line.qty,
          unitPrice: line.unitPrice,
          subtotal: line.salesTotal,
          taxAmount: line.lineTax,
          total: line.lineTotal
        })),
        duplicate: false
      };
    });

    if (result.duplicate) {
      return res.status(409).json({
        code: 'DUPLICATE_OPERATION',
        message: 'تم تنفيذ هذه المعاملة مسبقاً بنفس مفتاح منع التكرار (Idempotency Key).',
        ...result
      });
    }
    return res.status(201).json(result);
  } catch (error) {
    return posCheckoutError(res, error);
  }
}

export async function openPosShift(req: AuthRequest, res: Response) {
  const user = req.user!;
  if (!requireBranchScope(user, res)) return;
  const companyId = req.tenantCompanyId || user.companyId;
  const { branchId, openingBalance = 0, notes } = req.body || {};
  const targetBranchId = resolveBranchScope(user, branchId) || user.branchId;

  if (!isValidUuid(targetBranchId)) {
    return res.status(400).json({ error: 'فرع الوردية غير صالح.' });
  }

  try {
    const shift = await withTenantTransaction(companyId, async client => {
      const activeRes = await client.query(
        `SELECT id, shift_number FROM pos_shifts WHERE company_id = $1 AND branch_id = $2 AND cashier_id = $3 AND status = 'OPEN' LIMIT 1`,
        [companyId, targetBranchId, user.userId]
      );
      if (activeRes.rowCount && activeRes.rowCount > 0) {
        throw new Error(`SHIFT_ALREADY_OPEN: توجد وردية مفتوحة بالفعل للكاشير (${activeRes.rows[0].shift_number}). يرجى إغلاقها أولاً.`);
      }
      const shiftNum = `SHIFT-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${randomUUID().slice(0, 4).toUpperCase()}`;
      const insertRes = await client.query(
        `INSERT INTO pos_shifts (company_id, branch_id, cashier_id, shift_number, status, opened_at, opening_balance, total_cash_sales, notes)
         VALUES ($1, $2, $3, $4, 'OPEN', NOW(), $5, 0.00, $6)
         RETURNING *`,
        [companyId, targetBranchId, user.userId, shiftNum, Number(openingBalance) || 0, notes ? String(notes).trim() : null]
      );
      return insertRes.rows[0];
    });

    res.status(201).json({
      success: true,
      message: 'تم فتح وردية الكاشير بنجاح.',
      shift
    });
  } catch (err: any) {
    res.status(400).json({ code: 'SHIFT_ERROR', error: err.message, message: err.message });
  }
}

export async function closePosShift(req: AuthRequest, res: Response) {
  const user = req.user!;
  if (!requireBranchScope(user, res)) return;
  const companyId = req.tenantCompanyId || user.companyId;
  const { shiftId, closingBalance, notes } = req.body || {};

  try {
    const closed = await withTenantTransaction(companyId, async client => {
      const whereClause = shiftId && isValidUuid(shiftId)
        ? `id = $1 AND company_id = $2 AND cashier_id = $3`
        : `company_id = $1 AND cashier_id = $2 AND status = 'OPEN'`;
      const params = shiftId && isValidUuid(shiftId) ? [shiftId, companyId, user.userId] : [companyId, user.userId];

      const sRes = await client.query(`SELECT id, status, total_cash_sales, opening_balance FROM pos_shifts WHERE ${whereClause} ORDER BY opened_at DESC LIMIT 1 FOR UPDATE`, params);
      if (!sRes.rows[0]) throw new Error('NO_OPEN_SHIFT: لا توجد وردية مفتوحة لإغلاقها.');
      const s = sRes.rows[0];
      if (s.status === 'CLOSED') throw new Error('SHIFT_ALREADY_CLOSED: الوردية مغلقة مسبقاً.');

      const upd = await client.query(
        `UPDATE pos_shifts 
         SET status = 'CLOSED', closed_at = NOW(), closing_balance = COALESCE($1, opening_balance + total_cash_sales), notes = COALESCE($2, notes)
         WHERE id = $3
         RETURNING *`,
        [closingBalance != null ? Number(closingBalance) : null, notes ? String(notes).trim() : null, s.id]
      );
      return upd.rows[0];
    });

    res.json({
      success: true,
      message: 'تم إغلاق الوردية وتوريد النقدية بنجاح.',
      shift: closed
    });
  } catch (err: any) {
    res.status(400).json({ code: 'SHIFT_ERROR', error: err.message, message: err.message });
  }
}

export async function getCurrentPosShift(req: AuthRequest, res: Response) {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  try {
    const sRes = await withTenantTransaction(companyId, async client => {
      return client.query(
        `SELECT id, shift_number, status, opened_at, opening_balance, total_cash_sales, branch_id
         FROM pos_shifts
         WHERE company_id = $1 AND cashier_id = $2 AND status = 'OPEN'
         ORDER BY opened_at DESC LIMIT 1`,
        [companyId, user.userId]
      );
    });
    res.json({
      hasOpenShift: (sRes.rowCount ?? 0) > 0,
      shift: sRes.rows[0] || null
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message, message: err.message });
  }
}
