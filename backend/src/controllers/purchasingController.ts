import { createHash } from 'crypto';
import { Request, Response } from 'express';
import { AuthRequest } from '../middleware/auth';
import { z } from 'zod';
import { queryWithTenant, withTenantTransaction, writeAuditLog } from '../config/db';
import { isValidUuid, requireBranchScope, resolveBranchScope } from '../middleware/rbac';
import { JournalLineInput, recordAndPostJournalEntry, round2 } from '../services/ledgerService';
import { formatZodError } from '../middleware/security';

function isValidDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

export function normalizeDateOnly(value: any): string {
  if (!value) return '';
  if (value instanceof Date) {
    if (!Number.isFinite(value.getTime())) return '';
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}`;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    const match = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (match) {
      return `${match[1]}-${match[2]}-${match[3]}`;
    }
  }
  return '';
}

const OrderSchema = z.object({
  orderNumber: z.string().trim().min(1).max(40).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/),
  orderDate: z.string().refine(isValidDate, 'تاريخ أمر الشراء غير صالح؛ استخدم YYYY-MM-DD'),
  branchId: z.guid(),
  supplierId: z.guid(),
  idempotencyKey: z.string().trim().min(1).max(128),
  companyId: z.guid().optional(),
  company_id: z.guid().optional(),
  lines: z.array(z.object({
    productId: z.guid(),
    quantity: z.number().finite().positive().max(1000000)
      .refine(value => Math.abs(value * 100 - Math.round(value * 100)) < 0.000001, 'الكمية تقبل منزلتين عشريتين فقط.'),
    unitCost: z.number().finite().positive().max(1000000000),
    taxRate: z.number().finite().min(0).max(100)
  }).strict()).min(1).max(100)
}).strict();

const ReceiptSchema = z.object({
  idempotencyKey: z.string().trim().min(1).max(128),
  companyId: z.guid().optional(),
  company_id: z.guid().optional(),
  lines: z.array(z.object({
    orderLineId: z.guid(),
    quantity: z.number().finite().positive().max(1000000)
      .refine(value => Math.abs(value * 100 - Math.round(value * 100)) < 0.000001, 'الكمية تقبل منزلتين عشريتين فقط.')
  }).strict()).min(1).max(100)
}).strict();

const SupplierInvoiceSchema = z.object({
  invoiceNumber: z.string().trim().min(1).max(35).regex(/^[A-Za-z0-9][A-Za-z0-9._/-]*$/),
  invoiceDate: z.string().refine(isValidDate, 'تاريخ الفاتورة غير صالح؛ استخدم YYYY-MM-DD'),
  idempotencyKey: z.string().trim().min(1).max(128),
  documentReference: z.string().trim().min(3).max(250),
  documentSha256: z.string().trim().regex(/^[a-fA-F0-9]{64}$/, 'بصمة المستند يجب أن تكون SHA-256 من 64 خانة.'),
  subtotal: z.number().finite().nonnegative().max(1000000000000),
  taxAmount: z.number().finite().nonnegative().max(1000000000000),
  totalAmount: z.number().finite().positive().max(1000000000000),
  companyId: z.guid().optional(),
  company_id: z.guid().optional()
}).strict();

const DecisionSchema = z.object({
  decision: z.enum(['APPROVE', 'REJECT']),
  reason: z.string().trim().min(5).max(500).optional(),
  notes: z.string().trim().optional(),
  note: z.string().trim().optional(),
  companyId: z.guid().optional(),
  company_id: z.guid().optional()
}).passthrough().refine(value => value.decision !== 'REJECT' || Boolean(value.reason || value.notes || value.note), {
  message: 'سبب الرفض مطلوب بطول 5 إلى 500 حرف.'
});

function canonicalOrder(payload: any, branchId: string) {
  return {
    orderNumber: payload.orderNumber || payload.order_number,
    orderDate: normalizeDateOnly(payload.orderDate || payload.order_date),
    branchId: (branchId || payload.branchId || payload.branch_id || '').toLowerCase(),
    supplierId: (payload.supplierId || payload.supplier_id || '').toLowerCase(),
    lines: (payload.lines || []).map((line: any) => ({
      productId: (line.productId || line.product_id || '').toLowerCase(),
      quantity: round2(Number(line.quantity ?? line.ordered_quantity)),
      unitCost: round2(Number(line.unitCost ?? line.unit_cost)),
      taxRate: round2(Number(line.taxRate ?? line.tax_rate))
    })).sort((a: any, b: any) => a.productId.localeCompare(b.productId))
  };
}

function hashPayload(value: any): string {
  return createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex');
}

function respondError(res: Response, error: any) {
  const message = String((error as any)?.message || 'تعذر معالجة عملية المشتريات.');
  const code = message.split(':', 1)[0];
  const statuses: Record<string, number> = {
    ORDER_NOT_FOUND: 404,
    RECEIPT_NOT_FOUND: 404,
    MATCH_NOT_FOUND: 404,
    MAKER_CANNOT_REVIEW: 403,
    BRANCH_SCOPE_DENIED: 403,
    ORDER_NUMBER_REUSED: 409,
    IDEMPOTENCY_KEY_REUSED: 409,
    ORDER_ALREADY_DECIDED: 409,
    ORDER_NOT_APPROVED: 409,
    ORDER_ALREADY_INVOICED: 409,
    SUPPLIER_INVOICE_NUMBER_REUSED: 409,
    RECEIPT_ALREADY_INVOICED: 409,
    BRANCH_NOT_FOUND: 422,
    SUPPLIER_NOT_FOUND: 422,
    PRODUCT_NOT_FOUND: 422,
    ORDER_LINE_INVALID: 422,
    RECEIPT_EXCEEDS_ORDER: 422,
    INVOICE_DOES_NOT_MATCH: 422,
    ORDER_PAYLOAD_MISMATCH: 422,
    ACCOUNT_NOT_FOUND_OR_NOT_POSTABLE: 422,
    FISCAL_PERIOD_LOCKED: 422,
    VALIDATION_ERROR: 400
  };
  const status = statuses[code];
  if (!status) {
    console.error('[PURCHASING_WORKFLOW_ERROR]', error);
    return res.status(500).json({ code: 'INTERNAL_ERROR', error: 'تعذر معالجة عملية المشتريات بسبب خطأ داخلي.' });
  }
  return res.status(status).json({ code, error: message, message });
}

export async function listPurchaseOrders(req: Request, res: Response) {
  const user = req.user!;
  if (!requireBranchScope(user, res)) return;
  const companyId = req.tenantCompanyId || user.companyId;
  const branchId = resolveBranchScope(user, req.query.branchId as string);
  const params: any[] = [companyId];
  let branchFilter = '';
  if (branchId) {
    params.push(branchId);
    branchFilter = `AND po.branch_id = $${params.length}`;
  }
  try {
    const [result, receiptsResult] = await Promise.all([queryWithTenant(companyId,
      `SELECT po.id, po.branch_id, po.order_number, po.order_date, po.status,
              po.requested_by, requester.full_name AS requested_by_name,
              po.approved_by, approver.full_name AS approved_by_name,
              po.created_at, p.id AS supplier_id, p.name_ar AS supplier_name,
              COALESCE(json_agg(json_build_object(
                'id', pol.id, 'productId', pol.product_id, 'sku', pr.sku,
                'productName', pr.name_ar, 'orderedQuantity', pol.ordered_quantity,
                'receivedQuantity', pol.received_quantity, 'unitCost', pol.unit_cost,
                'taxRate', pol.tax_rate
              ) ORDER BY pol.line_number) FILTER (WHERE pol.id IS NOT NULL), '[]'::json) AS lines
       FROM purchase_orders po
       JOIN partners p ON p.id = po.supplier_id AND p.company_id = po.company_id
       JOIN users requester ON requester.id = po.requested_by AND requester.company_id = po.company_id
       LEFT JOIN users approver ON approver.id = po.approved_by AND approver.company_id = po.company_id
       LEFT JOIN purchase_order_lines pol ON pol.purchase_order_id = po.id AND pol.company_id = po.company_id
       LEFT JOIN products pr ON pr.id = pol.product_id AND pr.company_id = pol.company_id
       WHERE po.company_id = $1 ${branchFilter}
       GROUP BY po.id, p.id, requester.full_name, approver.full_name
       ORDER BY po.created_at DESC LIMIT 100`,
      params
    ), queryWithTenant(companyId,
      `SELECT r.id, r.purchase_order_id, r.receipt_number, r.created_at,
              m.id AS match_id, m.status AS match_status, m.invoice_number,
              COALESCE(ROUND(SUM(prl.net_amount), 2), 0) AS subtotal,
              COALESCE(ROUND(SUM(ROUND(prl.net_amount * pol.tax_rate / 100, 2)), 2), 0) AS tax_amount,
              COALESCE(ROUND(SUM(prl.net_amount + ROUND(prl.net_amount * pol.tax_rate / 100, 2)), 2), 0) AS total_amount
       FROM purchase_receipts r
       JOIN purchase_orders po ON po.id = r.purchase_order_id AND po.company_id = r.company_id
       LEFT JOIN purchase_receipt_lines prl ON prl.receipt_id = r.id AND prl.company_id = r.company_id
       LEFT JOIN purchase_order_lines pol ON pol.id = prl.purchase_order_line_id AND pol.company_id = prl.company_id
       LEFT JOIN LATERAL (
         SELECT recent_match.id, recent_match.status, recent_match.invoice_number
         FROM supplier_invoice_matches recent_match
         WHERE recent_match.receipt_id = r.id AND recent_match.company_id = r.company_id
         ORDER BY recent_match.created_at DESC LIMIT 1
       ) m ON TRUE
       WHERE r.company_id = $1 ${branchFilter}
       GROUP BY r.id, m.id, m.status, m.invoice_number ORDER BY r.created_at`,
      params
    )]);
    const receiptsByOrder = new Map<string, any[]>();
    for (const receipt of receiptsResult.rows) {
      const receipts = receiptsByOrder.get(receipt.purchase_order_id) || [];
      receipts.push(receipt);
      receiptsByOrder.set(receipt.purchase_order_id, receipts);
    }
    return res.json({
      purchaseOrders: result.rows.map((order: any) => ({ ...order, receipts: receiptsByOrder.get(order.id) || [] }))
    });
  } catch (error) {
    return respondError(res, error);
  }
}

export async function createPurchaseOrder(req: Request, res: Response) {
  const user = req.user!;
  if (!requireBranchScope(user, res)) return;
  const parsed = OrderSchema.safeParse(req.body || {});
  if (!parsed.success) {
    return res.status(400).json(formatZodError(parsed.error));
  }
  const payload = parsed.data;
  const companyId = req.tenantCompanyId || user.companyId;
  const branchId = resolveBranchScope(user, payload.branchId) || user.branchId;
  if (!isValidUuid(branchId)) return res.status(403).json({ code: 'BRANCH_SCOPE_REQUIRED', error: 'يجب تحديد فرع معتمد لأمر الشراء.' });
  const resolvedBranchId = String(branchId);
  if (new Set(payload.lines.map(line => line.productId.toLowerCase())).size !== payload.lines.length) {
    return res.status(400).json({ code: 'VALIDATION_ERROR', error: 'لا تكرر الصنف في أمر الشراء؛ اجمع كميته في سطر واحد.' });
  }
  const canonical = canonicalOrder(payload, resolvedBranchId);
  const payloadHash = hashPayload({ ...canonical, companyId: companyId.toLowerCase() });
  const canonicalLines = canonical.lines as Array<{ quantity: number; unitCost: number; taxRate: number }>;
  const orderTotal = round2(canonicalLines.reduce((sum, line) => {
    const net = round2(line.quantity * line.unitCost);
    return sum + net + round2(net * line.taxRate / 100);
  }, 0));
  try {
    const result = await withTenantTransaction(companyId, async client => {
      const branch = await client.query('SELECT id FROM branches WHERE id = $1 AND company_id = $2', [branchId, companyId]);
      if (branch.rowCount !== 1) throw new Error('BRANCH_NOT_FOUND: الفرع غير مرتبط بالشركة الحالية.');
      const supplier = await client.query(
        `SELECT id FROM partners WHERE id = $1 AND company_id = $2 AND partner_type = 'SUPPLIER' FOR UPDATE`,
        [payload.supplierId, companyId]
      );
      if (supplier.rowCount !== 1) throw new Error('SUPPLIER_NOT_FOUND: المورد غير موجود ضمن الشركة الحالية.');
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`${companyId}:PURCHASE_ORDER:${payload.orderNumber}`]);
      const existing = await client.query(
        `SELECT id, branch_id, status, payload_hash FROM purchase_orders
         WHERE company_id = $1 AND (order_number = $2 OR idempotency_key = $3)
         FOR UPDATE`,
        [companyId, payload.orderNumber, payload.idempotencyKey]
      );
      if (existing.rows[0]) {
        const order = existing.rows[0];
        if (user.roleCode !== 'ADMIN' && user.roleCode !== 'OWNER' && order.branch_id !== branchId) throw new Error('BRANCH_SCOPE_DENIED: أمر الشراء خارج نطاق فرعك.');
        if (order.payload_hash !== payloadHash) throw new Error('ORDER_NUMBER_REUSED: رقم الأمر أو مفتاح الإعادة مرتبط ببيانات مختلفة.');
        return { status: order.status, purchaseOrderId: order.id, duplicate: true };
      }
      for (const line of canonical.lines) {
        const product = await client.query(
          `SELECT id FROM products WHERE id = $1 AND company_id = $2 AND branch_id = $3 FOR UPDATE`,
          [line.productId, companyId, branchId]
        );
        if (product.rowCount !== 1) throw new Error('PRODUCT_NOT_FOUND: يجب أن يكون كل صنف مسجلاً في فرع أمر الشراء.');
      }
      const inserted = await client.query(
        `INSERT INTO purchase_orders
         (company_id, branch_id, supplier_id, order_number, order_date, status, request_payload,
          payload_hash, idempotency_key, order_total, requested_by)
         VALUES ($1,$2,$3,$4,$5,'PENDING_APPROVAL',$6::jsonb,$7,$8,$9,$10)
         RETURNING id`,
        [companyId, branchId, payload.supplierId, payload.orderNumber, payload.orderDate,
          JSON.stringify(canonical), payloadHash, payload.idempotencyKey, orderTotal, user.userId]
      );
      const purchaseOrderId = inserted.rows[0].id;
      for (let index = 0; index < canonical.lines.length; index++) {
        const line = canonical.lines[index];
        await client.query(
          `INSERT INTO purchase_order_lines
           (company_id, purchase_order_id, product_id, line_number, ordered_quantity, unit_cost, tax_rate)
           VALUES ($1,$2,$3,$4,$5,$6,$7)`,
          [companyId, purchaseOrderId, line.productId, index + 1, line.quantity, line.unitCost, line.taxRate]
        );
      }
      await writeAuditLog(client, {
        companyId, branchId, userId: user.userId, userName: user.fullName || user.roleCode, roleName: user.roleCode,
        actionType: 'CREATE_PURCHASE_ORDER', moduleName: 'المشتريات والمخزون',
        entityReference: payload.orderNumber,
        details: `إنشاء أمر شراء للمورد بقيمة تقديرية ${orderTotal}؛ بانتظار اعتماد مستخدم مستقل ولم يُنشئ حركة مخزون أو قيدًا.`
      });
      return { status: 'PENDING_APPROVAL', purchaseOrderId, orderTotal, duplicate: false };
    });
    return res.status(result.duplicate ? 409 : 201).json(
      result.duplicate ? { code: 'DUPLICATE_OPERATION', message: 'تم إرسال هذا الأمر مسبقاً بنفس مفتاح منع التكرار.', ...result } : result
    );
  } catch (error) {
    return respondError(res, error);
  }
}

export async function decidePurchaseOrder(req: Request, res: Response) {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const orderId = req.params.id;
  const decision = DecisionSchema.safeParse(req.body || {});
  if (!decision.success) {
    return res.status(400).json(formatZodError(decision.error));
  }
  if (!isValidUuid(orderId)) {
    return res.status(400).json({ code: 'VALIDATION_ERROR', error: 'معرّف أمر الشراء غير صالح.' });
  }
  try {
    const result = await withTenantTransaction(companyId, async client => {
      const locked = await client.query(
        `SELECT * FROM purchase_orders WHERE id = $1 AND company_id = $2 FOR UPDATE`,
        [orderId, companyId]
      );
      const order = locked.rows[0];
      if (!order) throw new Error('ORDER_NOT_FOUND: أمر الشراء غير موجود.');
      if (user.roleCode !== 'ADMIN' && user.roleCode !== 'OWNER' && order.branch_id !== user.branchId) throw new Error('BRANCH_SCOPE_DENIED: أمر الشراء خارج نطاق فرعك.');
      if (order.requested_by === user.userId) throw new Error('MAKER_CANNOT_REVIEW: لا يمكن لمنشئ أمر الشراء اعتماده أو رفضه.');
      if (order.status !== 'PENDING_APPROVAL') {
        if (decision.data.decision === 'APPROVE' && order.status === 'APPROVED') return { status: 'APPROVED', duplicate: true };
        throw new Error('ORDER_ALREADY_DECIDED: سبق اتخاذ قرار بشأن أمر الشراء.');
      }
      if (decision.data.decision === 'REJECT') {
        await client.query(
          `UPDATE purchase_orders SET status = 'REJECTED', reviewed_by = $1, reviewed_at = NOW(), review_note = $2
           WHERE id = $3 AND company_id = $4 AND status = 'PENDING_APPROVAL'`,
          [user.userId, decision.data.reason, orderId, companyId]
        );
        await writeAuditLog(client, {
          companyId, branchId: order.branch_id, userId: user.userId, userName: user.fullName || user.roleCode,
          roleName: user.roleCode, actionType: 'REJECT_PURCHASE_ORDER', moduleName: 'المشتريات والمخزون',
          entityReference: order.order_number, details: `رفض أمر الشراء؛ السبب: ${decision.data.reason}`
        });
        return { status: 'REJECTED', duplicate: false };
      }
      const canonical = canonicalOrder(order.request_payload, order.branch_id);
      if (hashPayload({ ...canonical, companyId: companyId.toLowerCase() }) !== order.payload_hash) {
        throw new Error('ORDER_PAYLOAD_MISMATCH: بصمة أمر الشراء لا تطابق البيانات المعتمدة.');
      }
      const currentLines = await client.query(
        `SELECT product_id, ordered_quantity, unit_cost, tax_rate
         FROM purchase_order_lines WHERE purchase_order_id = $1 AND company_id = $2 ORDER BY product_id`,
        [orderId, companyId]
      );
      const currentPayload = canonicalOrder({
        orderNumber: order.order_number,
        orderDate: order.order_date,
        branchId: order.branch_id,
        supplierId: order.supplier_id,
        lines: currentLines.rows
      }, order.branch_id);
      if (hashPayload({ ...currentPayload, companyId: companyId.toLowerCase() }) !== order.payload_hash) {
        throw new Error('ORDER_PAYLOAD_MISMATCH: سطور أمر الشراء لا تطابق الطلب المعروض للموافقة.');
      }
      await client.query(
        `UPDATE purchase_orders SET status = 'APPROVED', approved_by = $1, reviewed_at = NOW()
         WHERE id = $2 AND company_id = $3 AND status = 'PENDING_APPROVAL'`,
        [user.userId, orderId, companyId]
      );
      await writeAuditLog(client, {
        companyId, branchId: order.branch_id, userId: user.userId, userName: user.fullName || user.roleCode,
        roleName: user.roleCode, actionType: 'APPROVE_PURCHASE_ORDER', moduleName: 'المشتريات والمخزون',
        entityReference: order.order_number, details: 'اعتماد مستقل لأمر الشراء؛ يمكن الآن تسجيل الاستلام حسب الكميات المعتمدة.'
      });
      return { status: 'APPROVED', duplicate: false };
    });
    return res.status(200).json(result);
  } catch (error) {
    return respondError(res, error);
  }
}

export async function receivePurchaseOrder(req: Request, res: Response) {
  const user = req.user!;
  if (!requireBranchScope(user, res)) return;
  const parsed = ReceiptSchema.safeParse(req.body || {});
  if (!parsed.success) {
    return res.status(400).json(formatZodError(parsed.error));
  }
  const orderId = req.params.id;
  if (!isValidUuid(orderId)) return res.status(400).json({ code: 'VALIDATION_ERROR', error: 'معرّف أمر الشراء غير صالح.' });
  const companyId = req.tenantCompanyId || user.companyId;
  const normalizedLines = parsed.data.lines.map(line => ({
    orderLineId: line.orderLineId.toLowerCase(), quantity: round2(line.quantity)
  })).sort((a, b) => a.orderLineId.localeCompare(b.orderLineId));
  if (new Set(normalizedLines.map(line => line.orderLineId)).size !== normalizedLines.length) {
    return res.status(400).json({ code: 'VALIDATION_ERROR', error: 'لا تكرر سطر الصنف في إذن الاستلام.' });
  }
  const payloadHash = hashPayload({ orderId: orderId.toLowerCase(), lines: normalizedLines });
  try {
    const result = await withTenantTransaction(companyId, async client => {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`${companyId}:PURCHASE_RECEIPT:${parsed.data.idempotencyKey}`]);
      const existing = await client.query(
        `SELECT r.id, r.branch_id, r.purchase_order_id, r.payload_hash, r.receipt_number,
                r.journal_entry_id, je.entry_number, po.status AS order_status
         FROM purchase_receipts r
         JOIN purchase_orders po ON po.id = r.purchase_order_id AND po.company_id = r.company_id
         LEFT JOIN journal_entries je ON je.id = r.journal_entry_id AND je.company_id = r.company_id
         WHERE r.company_id = $1 AND r.idempotency_key = $2 FOR UPDATE OF r`,
        [companyId, parsed.data.idempotencyKey]
      );
      if (existing.rows[0]) {
        if (existing.rows[0].purchase_order_id !== orderId || existing.rows[0].payload_hash !== payloadHash) {
          throw new Error('IDEMPOTENCY_KEY_REUSED: مفتاح الاستلام مستخدم لبيانات مختلفة.');
        }
        if (user.roleCode !== 'ADMIN' && user.roleCode !== 'OWNER' && existing.rows[0].branch_id !== user.branchId) throw new Error('BRANCH_SCOPE_DENIED: إذن الاستلام خارج نطاق فرعك.');
        return {
          receiptId: existing.rows[0].id,
          receiptNumber: existing.rows[0].receipt_number,
          status: existing.rows[0].order_status,
          journalEntry: existing.rows[0].journal_entry_id
            ? { journalEntryId: existing.rows[0].journal_entry_id, entryNumber: existing.rows[0].entry_number }
            : null,
          duplicate: true
        };
      }
      const lockedOrder = await client.query(
        `SELECT id, branch_id, order_number, status, requested_by
         FROM purchase_orders WHERE id = $1 AND company_id = $2 FOR UPDATE`,
        [orderId, companyId]
      );
      const order = lockedOrder.rows[0];
      if (!order) throw new Error('ORDER_NOT_FOUND: أمر الشراء غير موجود.');
      if (user.roleCode !== 'ADMIN' && user.roleCode !== 'OWNER' && order.branch_id !== user.branchId) throw new Error('BRANCH_SCOPE_DENIED: أمر الشراء خارج نطاق فرعك.');
      if (order.status !== 'APPROVED' && order.status !== 'PARTIALLY_RECEIVED') throw new Error('ORDER_NOT_APPROVED: لا يمكن استلام أمر لم يعتمد أو أُغلق.');
      const receiptNumber = `GRN-${Date.now().toString(36).toUpperCase()}-${createHash('sha1').update(parsed.data.idempotencyKey).digest('hex').slice(0, 8).toUpperCase()}`;
      const receipt = await client.query(
        `INSERT INTO purchase_receipts
         (company_id, branch_id, purchase_order_id, receipt_number, idempotency_key, payload_hash, received_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
        [companyId, order.branch_id, orderId, receiptNumber, parsed.data.idempotencyKey, payloadHash, user.userId]
      );
      const receiptId = receipt.rows[0].id;
      const journalLines: JournalLineInput[] = [];
      let receivedNet = 0;
      for (const line of normalizedLines) {
        const orderLineResult = await client.query(
          `SELECT pol.id, pol.product_id, pol.ordered_quantity, pol.received_quantity, pol.unit_cost,
                  p.sku, p.name_ar, p.current_qty, p.cost_price
           FROM purchase_order_lines pol
           JOIN products p ON p.id = pol.product_id AND p.company_id = pol.company_id AND p.branch_id = $3
           WHERE pol.id = $1 AND pol.purchase_order_id = $2 AND pol.company_id = $4
           FOR UPDATE OF pol, p`,
          [line.orderLineId, orderId, order.branch_id, companyId]
        );
        const row = orderLineResult.rows[0];
        if (!row) throw new Error('ORDER_LINE_INVALID: سطر الاستلام لا يتبع أمر الشراء أو الفرع.');
        const remaining = round2(Number(row.ordered_quantity) - Number(row.received_quantity));
        if (line.quantity > remaining + 0.009) throw new Error('RECEIPT_EXCEEDS_ORDER: كمية الاستلام تتجاوز المتبقي في أمر الشراء.');
        const oldQty = Number(row.current_qty);
        const oldCost = Number(row.cost_price);
        if (!Number.isFinite(oldQty) || oldQty < 0 || !Number.isFinite(oldCost) || oldCost < 0) {
          throw new Error('PRODUCT_NOT_FOUND: رصيد أو تكلفة الصنف غير صالحين.');
        }
        const netValue = round2(line.quantity * Number(row.unit_cost));
        const oldValue = round2(oldQty * oldCost);
        const newQty = round2(oldQty + line.quantity);
        const newCost = round2((oldValue + netValue) / newQty);
        const newValue = round2(newQty * newCost);
        const inventoryDelta = round2(newValue - oldValue);
        const variance = round2(netValue - inventoryDelta);
        if (inventoryDelta <= 0) throw new Error('PRODUCT_NOT_FOUND: تعذر احتساب قيمة استلام المخزون.');
        await client.query(
          `UPDATE products SET current_qty = $1, cost_price = $2
           WHERE id = $3 AND company_id = $4 AND branch_id = $5`,
          [newQty, newCost, row.product_id, companyId, order.branch_id]
        );
        await client.query(
          `UPDATE purchase_order_lines SET received_quantity = received_quantity + $1
           WHERE id = $2 AND company_id = $3`,
          [line.quantity, line.orderLineId, companyId]
        );
        await client.query(
          `INSERT INTO purchase_receipt_lines
           (company_id, receipt_id, purchase_order_line_id, product_id, quantity, unit_cost, net_amount, inventory_value)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
          [companyId, receiptId, line.orderLineId, row.product_id, line.quantity, row.unit_cost, netValue, inventoryDelta]
        );
        await client.query(
          `INSERT INTO stock_movements
           (company_id, branch_id, product_id, movement_type, quantity, reference_code, created_by)
           VALUES ($1,$2,$3,'IN',$4,$5,$6)`,
          [companyId, order.branch_id, row.product_id, line.quantity, receiptNumber, user.userId]
        );
        journalLines.push(
          { accountCode: '1104', debit: inventoryDelta, credit: 0, note: `مخزون مستلم (${row.sku}) - ${receiptNumber}` },
          ...(variance > 0 ? [{ accountCode: '5101', debit: variance, credit: 0, note: `فرق تكلفة شراء (${row.sku}) - ${receiptNumber}` }] : []),
          ...(variance < 0 ? [{ accountCode: '5101', debit: 0, credit: Math.abs(variance), note: `فرق تكلفة شراء (${row.sku}) - ${receiptNumber}` }] : []),
          { accountCode: '2108', debit: 0, credit: netValue, note: `بضاعة مستلمة غير مفوترة (GRNI) - ${receiptNumber}` }
        );
        receivedNet = round2(receivedNet + netValue);
      }
      const allLines = await client.query(
        `SELECT COUNT(*) AS line_count,
                COUNT(*) FILTER (WHERE received_quantity >= ordered_quantity) AS complete_count
         FROM purchase_order_lines WHERE purchase_order_id = $1 AND company_id = $2`,
        [orderId, companyId]
      );
      const nextStatus = Number(allLines.rows[0].complete_count) === Number(allLines.rows[0].line_count)
        ? 'RECEIVED' : 'PARTIALLY_RECEIVED';
      await client.query(`UPDATE purchase_orders SET status = $1 WHERE id = $2 AND company_id = $3`, [nextStatus, orderId, companyId]);
      const journalEntry = await recordAndPostJournalEntry(client, {
        companyId, branchId: order.branch_id, userId: user.userId, entryNumber: `JE-${receiptNumber}`,
        sourceModule: 'PURCHASE_RECEIPT', sourceReference: receiptNumber,
        description: `إذن استلام مشتريات ${order.order_number}، بضاعة مستلمة غير مفوترة`,
        lines: journalLines
      });
      await client.query(
        `UPDATE purchase_receipts SET journal_entry_id = $1 WHERE id = $2 AND company_id = $3`,
        [journalEntry.journalEntryId, receiptId, companyId]
      );
      await writeAuditLog(client, {
        companyId, branchId: order.branch_id, userId: user.userId, userName: user.fullName || user.roleCode,
        roleName: user.roleCode, actionType: 'RECEIVE_PURCHASE_ORDER', moduleName: 'المشتريات والمخزون',
        entityReference: receiptNumber,
        details: `استلام جزئي/كامل لأمر ${order.order_number} بقيمة صافية ${receivedNet}؛ تحديث المخزون وترحيل GRNI على 2106 بالقيد ${journalEntry.entryNumber}.`
      });
      return { receiptId, receiptNumber, purchaseOrderId: orderId, status: nextStatus, receivedNet, journalEntry, duplicate: false };
    });
    return res.status(result.duplicate ? 409 : 201).json(
      result.duplicate ? { code: 'DUPLICATE_OPERATION', message: 'تم استلام هذا الإيصال أو ترحيله مسبقاً بنفس مفتاح منع التكرار.', ...result } : result
    );
  } catch (error) {
    return respondError(res, error);
  }
}

export async function submitSupplierInvoiceMatch(req: Request, res: Response) {
  const user = req.user!;
  if (!requireBranchScope(user, res)) return;
  const parsed = SupplierInvoiceSchema.safeParse(req.body || {});
  if (!parsed.success) {
    return res.status(400).json(formatZodError(parsed.error));
  }
  const receiptId = req.params.receiptId;
  if (!isValidUuid(receiptId)) return res.status(400).json({ code: 'VALIDATION_ERROR', error: 'معرّف إذن الاستلام غير صالح.' });
  const input = parsed.data;
  const companyId = req.tenantCompanyId || user.companyId;
  const normalized = {
    receiptId: receiptId.toLowerCase(), invoiceNumber: input.invoiceNumber, invoiceDate: input.invoiceDate,
    documentReference: input.documentReference, documentSha256: input.documentSha256.toLowerCase(),
    subtotal: round2(input.subtotal), taxAmount: round2(input.taxAmount), totalAmount: round2(input.totalAmount)
  };
  if (Math.abs(round2(normalized.subtotal + normalized.taxAmount) - normalized.totalAmount) >= 0.01) {
    return res.status(400).json({ code: 'VALIDATION_ERROR', error: 'إجمالي فاتورة المورد لا يساوي الصافي مضافًا إليه الضريبة.' });
  }
  const payloadHash = hashPayload({ ...normalized, companyId: companyId.toLowerCase() });
  try {
    const result = await withTenantTransaction(companyId, async client => {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`${companyId}:SUPPLIER_INVOICE:${input.invoiceNumber}`]);
      const existing = await client.query(
        `SELECT id, branch_id, status, payload_hash, invoice_number, idempotency_key
         FROM supplier_invoice_matches
         WHERE company_id = $1 AND (invoice_number = $2 OR idempotency_key = $3)
         FOR UPDATE`,
        [companyId, input.invoiceNumber, input.idempotencyKey]
      );
      const sameRequest = existing.rows.find((row: any) => row.idempotency_key === input.idempotencyKey);
      if (sameRequest) {
        if (user.roleCode !== 'ADMIN' && user.roleCode !== 'OWNER' && sameRequest.branch_id !== user.branchId) throw new Error('BRANCH_SCOPE_DENIED: فاتورة المورد خارج نطاق فرعك.');
        if (sameRequest.payload_hash !== payloadHash) throw new Error('SUPPLIER_INVOICE_NUMBER_REUSED: مفتاح الإعادة مستخدم لبيانات مختلفة.');
        return { matchId: sameRequest.id, status: sameRequest.status, duplicate: true };
      }
      const sameInvoice = existing.rows.find((row: any) => row.invoice_number === input.invoiceNumber && row.status !== 'REJECTED');
      if (sameInvoice) {
        if (user.roleCode !== 'ADMIN' && user.roleCode !== 'OWNER' && sameInvoice.branch_id !== user.branchId) throw new Error('BRANCH_SCOPE_DENIED: فاتورة المورد خارج نطاق فرعك.');
        if (sameInvoice.payload_hash !== payloadHash) throw new Error('SUPPLIER_INVOICE_NUMBER_REUSED: رقم الفاتورة مستخدم لبيانات مختلفة.');
        return { matchId: sameInvoice.id, status: sameInvoice.status, duplicate: true };
      }
      const receiptResult = await client.query(
        `SELECT r.id, r.branch_id, r.purchase_order_id, r.receipt_number, po.supplier_id,
                po.order_number, po.requested_by AS order_requester, po.approved_by AS order_approver,
                po.status AS order_status
         FROM purchase_receipts r
         JOIN purchase_orders po ON po.id = r.purchase_order_id AND po.company_id = r.company_id
         WHERE r.id = $1 AND r.company_id = $2
         FOR UPDATE OF r, po`,
        [receiptId, companyId]
      );
      const receipt = receiptResult.rows[0];
      if (!receipt) throw new Error('RECEIPT_NOT_FOUND: إذن الاستلام غير موجود.');
      if (user.roleCode !== 'ADMIN' && user.roleCode !== 'OWNER' && receipt.branch_id !== user.branchId) throw new Error('BRANCH_SCOPE_DENIED: إذن الاستلام خارج نطاق فرعك.');
      if (receipt.order_status === 'CANCELLED' || receipt.order_status === 'REJECTED') throw new Error('ORDER_NOT_APPROVED: أمر الشراء غير صالح للمطابقة.');
      const receiptInvoice = await client.query(
        `SELECT id FROM supplier_invoice_matches
         WHERE company_id = $1 AND receipt_id = $2 AND status <> 'REJECTED'`,
        [companyId, receiptId]
      );
      if (receiptInvoice.rowCount) throw new Error('RECEIPT_ALREADY_INVOICED: لكل إذن استلام فاتورة مورد واحدة؛ استخدم إذن استلام مستقلًا للفواتير الجزئية.');
      const receiptLines = await client.query(
        `SELECT prl.product_id, prl.quantity, prl.unit_cost, prl.net_amount,
                pol.tax_rate, p.sku, p.name_ar, p.eta_code_type, p.eta_item_code, p.eta_unit_type
         FROM purchase_receipt_lines prl
         JOIN purchase_order_lines pol ON pol.id = prl.purchase_order_line_id AND pol.company_id = prl.company_id
         JOIN products p ON p.id = prl.product_id AND p.company_id = prl.company_id
         WHERE prl.receipt_id = $1 AND prl.company_id = $2
         ORDER BY pol.line_number`,
        [receiptId, companyId]
      );
      let subtotal = 0;
      let taxAmount = 0;
      for (const line of receiptLines.rows) {
        subtotal = round2(subtotal + Number(line.net_amount));
        taxAmount = round2(taxAmount + round2(Number(line.net_amount) * Number(line.tax_rate) / 100));
      }
      const totalAmount = round2(subtotal + taxAmount);
      if (Math.abs(subtotal - normalized.subtotal) >= 0.01 ||
          Math.abs(taxAmount - normalized.taxAmount) >= 0.01 ||
          Math.abs(totalAmount - normalized.totalAmount) >= 0.01) {
        throw new Error('INVOICE_DOES_NOT_MATCH: إجمالي مستند المورد لا يطابق كميات الاستلام وأسعار وضريبة أمر الشراء المعتمد.');
      }
      const inserted = await client.query(
        `INSERT INTO supplier_invoice_matches
         (company_id, branch_id, purchase_order_id, receipt_id, supplier_id, invoice_number, invoice_date,
          document_reference, document_sha256, subtotal, tax_amount, total_amount, payload_hash,
          idempotency_key, requested_by, status)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,'PENDING_VERIFICATION')
         RETURNING id`,
        [companyId, receipt.branch_id, receipt.purchase_order_id, receiptId, receipt.supplier_id,
          input.invoiceNumber, input.invoiceDate, input.documentReference, normalized.documentSha256,
          subtotal, taxAmount, totalAmount, payloadHash, input.idempotencyKey, user.userId]
      );
      await writeAuditLog(client, {
        companyId, branchId: receipt.branch_id, userId: user.userId, userName: user.fullName || user.roleCode,
        roleName: user.roleCode, actionType: 'SUBMIT_SUPPLIER_INVOICE_MATCH', moduleName: 'المشتريات والمخزون',
        entityReference: input.invoiceNumber,
        details: `تقديم فاتورة مورد للمراجعة المستقلة؛ مرجع المستند ${input.documentReference} وبصمة SHA-256 مسجلة. لم يُرحّل حساب المورد بعد.`
      });
      return { matchId: inserted.rows[0].id, status: 'PENDING_VERIFICATION', subtotal, taxAmount, totalAmount, duplicate: false };
    });
    return res.status(result.duplicate ? 409 : 201).json(
      result.duplicate ? { code: 'DUPLICATE_OPERATION', message: 'تم إرسال هذا الأمر مسبقاً بنفس مفتاح منع التكرار.', ...result } : result
    );
  } catch (error) {
    return respondError(res, error);
  }
}

export async function decideSupplierInvoiceMatch(req: Request, res: Response) {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const matchId = req.params.id;
  const decision = DecisionSchema.safeParse(req.body || {});
  if (!decision.success) {
    return res.status(400).json(formatZodError(decision.error));
  }
  if (!isValidUuid(matchId)) {
    return res.status(400).json({ code: 'VALIDATION_ERROR', error: 'معرّف المطابقة غير صالح.' });
  }
  try {
    const result = await withTenantTransaction(companyId, async client => {
      const matchResult = await client.query(
        `SELECT m.*, po.order_number, po.requested_by AS order_requester, po.approved_by AS order_approver,
                je.entry_number AS journal_entry_number,
                p.name_ar AS supplier_name, r.receipt_number
         FROM supplier_invoice_matches m
         JOIN purchase_orders po ON po.id = m.purchase_order_id AND po.company_id = m.company_id
         JOIN partners p ON p.id = m.supplier_id AND p.company_id = m.company_id
         JOIN purchase_receipts r ON r.id = m.receipt_id AND r.company_id = m.company_id
         LEFT JOIN journal_entries je ON je.id = m.journal_entry_id AND je.company_id = m.company_id
         WHERE m.id = $1 AND m.company_id = $2 FOR UPDATE OF m, po, r`,
        [matchId, companyId]
      );
      const match = matchResult.rows[0];
      if (!match) throw new Error('MATCH_NOT_FOUND: طلب مطابقة فاتورة المورد غير موجود.');
      if (user.roleCode !== 'ADMIN' && user.roleCode !== 'OWNER' && match.branch_id !== user.branchId) throw new Error('BRANCH_SCOPE_DENIED: الفاتورة خارج نطاق فرعك.');
      if (match.requested_by === user.userId || match.order_requester === user.userId) {
        throw new Error('MAKER_CANNOT_REVIEW: يجب أن يكون مراجع الفاتورة مستقلاً عن مقدمها ومنشئ أمر الشراء.');
      }
      if (match.status === 'POSTED' && decision.data.decision === 'APPROVE') {
        return {
          status: 'POSTED',
          invoiceId: match.invoice_id,
          journalEntry: { journalEntryId: match.journal_entry_id, entryNumber: match.journal_entry_number },
          duplicate: true
        };
      }
      if (match.status !== 'PENDING_VERIFICATION') throw new Error('ORDER_ALREADY_DECIDED: سبق اتخاذ قرار بشأن فاتورة المورد.');
      if (decision.data.decision === 'REJECT') {
        await client.query(
          `UPDATE supplier_invoice_matches SET status = 'REJECTED', reviewed_by = $1, reviewed_at = NOW(), review_note = $2
           WHERE id = $3 AND company_id = $4`,
          [user.userId, decision.data.reason, matchId, companyId]
        );
        await writeAuditLog(client, {
          companyId, branchId: match.branch_id, userId: user.userId, userName: user.fullName || user.roleCode,
          roleName: user.roleCode, actionType: 'REJECT_SUPPLIER_INVOICE', moduleName: 'المشتريات والمخزون',
          entityReference: match.invoice_number, details: `رفض فاتورة المورد؛ السبب: ${decision.data.reason}`
        });
        return { status: 'REJECTED', duplicate: false };
      }

      // Approval records the independent reviewer’s attestation that the external source document was checked.
      const linesResult = await client.query(
        `SELECT prl.product_id, prl.quantity, prl.unit_cost, prl.net_amount,
                pol.tax_rate, p.sku, p.name_ar, p.eta_code_type, p.eta_item_code, p.eta_unit_type
         FROM purchase_receipt_lines prl
         JOIN purchase_order_lines pol ON pol.id = prl.purchase_order_line_id AND pol.company_id = prl.company_id
         JOIN products p ON p.id = prl.product_id AND p.company_id = prl.company_id
         WHERE prl.receipt_id = $1 AND prl.company_id = $2
         ORDER BY pol.line_number`,
        [match.receipt_id, companyId]
      );
      let subtotal = 0;
      let taxAmount = 0;
      for (const line of linesResult.rows) {
        subtotal = round2(subtotal + Number(line.net_amount));
        taxAmount = round2(taxAmount + round2(Number(line.net_amount) * Number(line.tax_rate) / 100));
      }
      const totalAmount = round2(subtotal + taxAmount);
      if (Math.abs(subtotal - Number(match.subtotal)) >= 0.01 ||
          Math.abs(taxAmount - Number(match.tax_amount)) >= 0.01 ||
          Math.abs(totalAmount - Number(match.total_amount)) >= 0.01) {
        throw new Error('INVOICE_DOES_NOT_MATCH: تغيرت بيانات المطابقة عن إجمالي الاستلام المعتمد.');
      }
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`${companyId}:SUPPLIER_INVOICE:${match.invoice_number}`]);
      const existingInvoice = await client.query(
        `SELECT id FROM invoices WHERE company_id = $1 AND invoice_number = $2 FOR UPDATE`,
        [companyId, match.invoice_number]
      );
      if (existingInvoice.rowCount) throw new Error('SUPPLIER_INVOICE_NUMBER_REUSED: رقم الفاتورة مستخدم بالفعل في سجل الشركة.');
      const invoice = await client.query(
        `INSERT INTO invoices
         (company_id, branch_id, invoice_number, invoice_type, eta_document_type, partner_id, invoice_date,
          total_sales_amount, subtotal, tax_amount, total_amount, payment_status, einvoice_status, created_by)
         VALUES ($1,$2,$3,'PURCHASE','I',$4,$5,$6,$6,$7,$8,'CREDIT','PENDING',$9)
         RETURNING id`,
        [companyId, match.branch_id, match.invoice_number, match.supplier_id, match.invoice_date,
          subtotal, taxAmount, totalAmount, match.requested_by]
      );
      const invoiceId = invoice.rows[0].id;
      const journalLines: JournalLineInput[] = [
        { accountCode: '2108', debit: subtotal, credit: 0, note: `إقفال GRNI لأمر ${match.order_number} - ${match.receipt_number}` },
        ...(taxAmount > 0 ? [{ accountCode: '1203', debit: taxAmount, credit: 0, note: `ضريبة القيمة المضافة للمشتريات القابلة للخصم - مستند المورد ${match.invoice_number}` }] : []),
        { accountCode: '2101', debit: 0, credit: totalAmount, note: `ذمم المورد ${match.supplier_name} - فاتورة ${match.invoice_number}` }
      ];
      for (let index = 0; index < linesResult.rows.length; index++) {
        const line = linesResult.rows[index];
        const lineTax = round2(Number(line.net_amount) * Number(line.tax_rate) / 100);
        const invoiceLine = await client.query(
          `INSERT INTO invoice_lines
           (invoice_id, product_id, line_number, item_description, eta_code_type, eta_item_code, eta_unit_type,
            quantity, unit_price, sales_total, discount_rate, discount_amount, net_total, line_tax_total,
            line_wht_total, line_total)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,0,0,$10,$11,0,$12) RETURNING id`,
          [invoiceId, line.product_id, index + 1, line.name_ar, line.eta_code_type, line.eta_item_code,
            line.eta_unit_type, line.quantity, line.unit_cost, line.net_amount, lineTax, round2(Number(line.net_amount) + lineTax)]
        );
        if (lineTax > 0) {
          await client.query(
            `INSERT INTO invoice_line_taxes (invoice_line_id, tax_type, sub_type, tax_rate, tax_amount, ledger_account_code)
             SELECT $1, p.eta_tax_type, p.eta_tax_sub_type, $2, $3, '1203'
             FROM products p WHERE p.id = $4 AND p.company_id = $5`,
            [invoiceLine.rows[0].id, line.tax_rate, lineTax, line.product_id, companyId]
          );
        }
      }
      const journalEntry = await recordAndPostJournalEntry(client, {
        companyId, branchId: match.branch_id, userId: user.userId,
        entryNumber: `JE-${match.invoice_number}`, entryDate: normalizeDateOnly(match.invoice_date),
        sourceModule: 'SUPPLIER_INVOICE', sourceReference: match.invoice_number,
        description: `مطابقة فاتورة المورد ${match.invoice_number} لأمر ${match.order_number} وإذن ${match.receipt_number}`,
        lines: journalLines
      });
      await client.query(`UPDATE invoices SET journal_entry_id = $1, payload_hash = $2 WHERE id = $3 AND company_id = $4`,
        [journalEntry.journalEntryId, match.payload_hash, invoiceId, companyId]);
      await client.query(
        `UPDATE partners SET current_balance = ROUND(current_balance + $1, 2) WHERE id = $2 AND company_id = $3`,
        [totalAmount, match.supplier_id, companyId]
      );
      await client.query(
        `UPDATE supplier_invoice_matches
         SET status = 'POSTED', invoice_id = $1, journal_entry_id = $2, reviewed_by = $3, reviewed_at = NOW()
         WHERE id = $4 AND company_id = $5 AND status = 'PENDING_VERIFICATION'`,
        [invoiceId, journalEntry.journalEntryId, user.userId, matchId, companyId]
      );
      await writeAuditLog(client, {
        companyId, branchId: match.branch_id, userId: user.userId, userName: user.fullName || user.roleCode,
        roleName: user.roleCode, actionType: 'APPROVE_AND_POST_SUPPLIER_INVOICE', moduleName: 'المشتريات والمخزون والمحاسبة',
        entityReference: match.invoice_number,
        details: `تحقق مستقل من مرجع المستند ${match.document_reference} وبصمته، ومطابقة أمر الشراء والاستلام؛ ترحيل صافي ${subtotal} وضريبة ${taxAmount} وإجمالي ذمم ${totalAmount} بالقيد ${journalEntry.entryNumber}. لا يثبت هذا قبولًا إلكترونيًا من مصلحة الضرائب.`
      });
      return { status: 'POSTED', invoiceId, journalEntry, subtotal, taxAmount, totalAmount, duplicate: false };
    });
    return res.status(result.duplicate ? 409 : 201).json(
      result.duplicate ? { code: 'DUPLICATE_OPERATION', message: 'تم استلام هذا الإيصال أو ترحيله مسبقاً بنفس مفتاح منع التكرار.', ...result } : result
    );
  } catch (error) {
    return respondError(res, error);
  }
}

export async function listPurchaseReceipts(req: AuthRequest, res: Response) {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  try {
    const receipts = await queryWithTenant(
      companyId,
      `SELECT pr.*, po.order_number, p.name_ar as supplier_name
       FROM purchase_receipts pr
       JOIN purchase_orders po ON po.id = pr.purchase_order_id
       LEFT JOIN partners p ON p.id = po.supplier_id
       WHERE pr.company_id = $1
       ORDER BY pr.created_at DESC`,
      [companyId]
    );
    return res.json({ receipts: receipts.rows, total: receipts.rowCount });
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
}
