import { createHash } from 'crypto';
import { Request, Response } from 'express';
import { z } from 'zod';
import { formatZodError } from '../middleware/security';
import { withTenantTransaction, writeAuditLog } from '../config/db';
import { isValidUuid, requireBranchScope, resolveBranchScope } from '../middleware/rbac';
import { JournalLineInput, recordAndPostJournalEntry,
  assertPeriodNotLocked, round2 } from '../services/ledgerService';

function isValidInvoiceDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

const SalesInvoiceSchema = z.object({
  invoiceNumber: z.string().trim().min(1).max(35).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/),
  invoiceType: z.literal('SALES').optional(),
  invoiceDate: z.string().refine(isValidInvoiceDate, 'تاريخ الفاتورة غير صالح؛ استخدم YYYY-MM-DD'),
  partnerId: z.string().trim().min(1),
  branchId: z.string().optional(),
  companyId: z.string().optional(),
  company_id: z.string().optional(),
  paymentAccountCode: z.string().optional(),
  currencyCode: z.string().optional(),
  paymentStatus: z.literal('CREDIT').optional(),
  whtRate: z.number().min(0).max(100).optional(),
  wht_rate: z.number().min(0).max(100).optional(),
  items: z.array(z.object({
    productId: z.guid().optional(),
    sku: z.string().trim().min(1).max(60).optional(),
    qty: z.number().finite().positive().max(1000000)
      .refine((value) => Math.abs(value * 100 - Math.round(value * 100)) < 0.000001, 'الكمية تقبل منزلتين عشريتين فقط.')
  }).strict().refine((line) => Boolean(line.productId || line.sku), 'يجب تحديد الصنف برقم أو رمز صالح.'))
    .min(1).max(100)
}).passthrough();

function requestPayloadHash(companyId: string, branchId: string, invoice: any): string {
  const items = invoice.items as Array<{ productId?: string; sku?: string; qty: number }>;
  const stablePayload = {
    companyId: companyId.toLowerCase(),
    branchId: branchId.toLowerCase(),
    invoiceNumber: invoice.invoiceNumber,
    invoiceDate: invoice.invoiceDate,
    partnerId: invoice.partnerId.toLowerCase(),
    invoiceType: 'SALES',
    items: items.map((line) => ({
      productId: line.productId?.toLowerCase() || null,
      sku: line.sku?.trim() || null,
      qty: round2(line.qty)
    }))
  };
  return createHash('sha256').update(JSON.stringify(stablePayload), 'utf8').digest('hex');
}

function invoiceErrorResponse(res: Response, error: any) {
  const message = String(error?.message || 'تعذر ترحيل فاتورة المبيعات.');
  const code = message.split(':', 1)[0];
  const mappedStatus: Record<string, number> = {
    INVOICE_NUMBER_REUSED: 409,
    BRANCH_NOT_FOUND: 422,
    PARTNER_NOT_FOUND: 404,
    PRODUCT_NOT_FOUND: 422,
    INSUFFICIENT_STOCK: 409,
    INVALID_PRODUCT_CONFIGURATION: 422,
    ACCOUNT_NOT_FOUND_OR_NOT_POSTABLE: 422,
    FISCAL_PERIOD_LOCKED: 422,
    FINANCIAL_PERIOD_LOCKED: 422,
    IDEMPOTENCY_CONFLICT: 409
  };
  const status = mappedStatus[code];
  const requestId = (res.locals as any)?.requestId || undefined;
  if (!status) {
    console.error('[SALES_INVOICE_POSTING_ERROR]', error);
    return res.status(500).json({
      code: 'INTERNAL_ERROR',
      field: null,
      error: 'تعذر ترحيل فاتورة المبيعات بسبب خطأ داخلي.',
      message: 'تعذر ترحيل فاتورة المبيعات بسبب خطأ داخلي.',
      requestId
    });
  }
  return res.status(status).json({
    code,
    field: code === 'PARTNER_NOT_FOUND' ? 'partnerId' : null,
    error: message,
    message,
    requestId
  });
}

export const createSalesInvoice = async (req: Request, res: Response) => {
  const user = req.user!;
  if (!requireBranchScope(user, res)) return;
  const companyId = req.tenantCompanyId || user.companyId;

  if (req.body?.invoiceType === 'PURCHASE') {
    return res.status(501).json({
      code: 'SUPPLIER_INVOICE_MATCHING_NOT_IMPLEMENTED',
      error: 'فاتورة المورد تتطلب أمر شراء واستلامًا موثقين ومطابقة ثلاثية؛ لا تُرحّل عبر مسار المبيعات.'
    });
  }
  if (req.body?.paymentStatus && req.body.paymentStatus !== 'CREDIT') {
    return res.status(400).json({
      code: 'PAYMENT_MUST_USE_RECEIPT',
      error: 'الفاتورة تُرحّل على الذمم؛ سجّل التحصيل بسند قبض موثق ومخصص للفاتورة.'
    });
  }

  const parsed = SalesInvoiceSchema.safeParse(req.body || {});
  if (!parsed.success) {
    return res.status(400).json(formatZodError(parsed.error));
  }

  const invoice = parsed.data;
  let targetBranchId = resolveBranchScope(user, invoice.branchId) || user.branchId;
  let payloadHash = '';
  const entryNumber = `JE-${invoice.invoiceNumber}`;

  try {
    const result = await withTenantTransaction(companyId, async (client) => {
      await assertPeriodNotLocked(client, companyId, invoice.invoiceDate);
      if (!isValidUuid(targetBranchId)) {
        const bRes = await client.query(
          `SELECT id FROM branches WHERE company_id = $1 AND is_active = TRUE AND (code = $2 OR is_main_branch = TRUE) ORDER BY is_main_branch DESC LIMIT 1`,
          [companyId, invoice.branchId || '']
        );
        if (bRes.rows[0]) {
          targetBranchId = bRes.rows[0].id;
        } else {
          throw new Error('BRANCH_NOT_FOUND: الفرع غير مرتبط بالشركة الحالية.');
        }
      } else {
        const branchRes = await client.query(
          `SELECT id FROM branches WHERE id = $1 AND company_id = $2`,
          [targetBranchId, companyId]
        );
        if (branchRes.rowCount !== 1) throw new Error('BRANCH_NOT_FOUND: الفرع غير مرتبط بالشركة الحالية.');
      }
      payloadHash = requestPayloadHash(companyId, String(targetBranchId), invoice);

      await client.query(
        'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [`${companyId}:SALES_INVOICE:${invoice.invoiceNumber}`]
      );
      const existingRes = await client.query(
        `SELECT i.id, i.invoice_number, i.invoice_date, i.partner_id, i.branch_id, i.subtotal,
                i.tax_amount, i.total_amount, i.payload_hash, i.journal_entry_id,
                je.entry_number AS journal_entry_number
         FROM invoices i
         LEFT JOIN journal_entries je ON je.id = i.journal_entry_id AND je.company_id = i.company_id
         WHERE i.company_id = $1 AND i.invoice_number = $2
         FOR UPDATE OF i`,
        [companyId, invoice.invoiceNumber]
      );
      if (existingRes.rows[0]) {
        const existing = existingRes.rows[0];
        if (!existing.payload_hash || existing.payload_hash !== payloadHash) {
          throw new Error('INVOICE_NUMBER_REUSED: رقم الفاتورة مرتبط ببيانات أخرى أو بفاتورة قديمة لا تحمل بصمة إعادة المحاولة.');
        }
        return {
          status: 'DUPLICATE',
          invoiceId: existing.id,
          invoiceNumber: existing.invoice_number,
          invoiceDate: existing.invoice_date,
          partnerId: existing.partner_id,
          branchId: existing.branch_id,
          totals: {
            netSubtotal: Number(existing.subtotal),
            totalVatAndTableTax: Number(existing.tax_amount),
            totalWhtForm41: 0,
            finalTotalAmount: Number(existing.total_amount)
          },
          journalEntry: existing.journal_entry_id
            ? { journalEntryId: existing.journal_entry_id, entryNumber: existing.journal_entry_number }
            : null
        };
      }

      const partnerRes = isValidUuid(invoice.partnerId)
        ? await client.query(
            `SELECT id, partner_type, name_ar FROM partners WHERE id = $1 AND company_id = $2`,
            [invoice.partnerId, companyId]
          )
        : await client.query(
            `SELECT id, partner_type, name_ar FROM partners WHERE (code = $1 OR id::text = $1) AND company_id = $2`,
            [invoice.partnerId, companyId]
          );
      const partner = partnerRes.rows[0];
      if (!partner || partner.partner_type !== 'CUSTOMER') {
        throw new Error('PARTNER_NOT_FOUND: العميل غير موجود أو ليس عميلاً ضمن الشركة الحالية.');
      }

      const whtRate = round2(Number(invoice.whtRate ?? invoice.wht_rate ?? 0));
      const lines = [];
      const cumulativeQtyByProduct = new Map<string, number>();
      let subtotal = 0;
      let taxTotal = 0;
      let whtTaxAmount = 0;
      let totalCogs = 0;

      // Batch-load all requested products in 1 query (eliminates N+1 per-line SELECTs)
      const requestedUuidIds: string[] = [];
      const requestedTextKeys: string[] = [];
      for (const requestedLine of invoice.items) {
        if (requestedLine.productId && isValidUuid(requestedLine.productId)) {
          requestedUuidIds.push(requestedLine.productId);
        } else if (requestedLine.productId) {
          requestedTextKeys.push(requestedLine.productId);
        }
        if (requestedLine.sku) {
          requestedTextKeys.push(requestedLine.sku);
        }
      }

      const batchProductsRes = await client.query(
        `SELECT id, sku, name_ar, selling_price, cost_price, default_tax_rate,
                eta_tax_type, eta_tax_sub_type, eta_code_type, eta_item_code,
                eta_unit_type, current_qty, branch_id
         FROM products
         WHERE company_id = $1
           AND (branch_id = $2 OR branch_id IS NULL)
           AND (
             (cardinality($3::uuid[]) > 0 AND id = ANY($3::uuid[]))
             OR (cardinality($4::text[]) > 0 AND (sku = ANY($4::text[]) OR id::text = ANY($4::text[])))
           )`,
        [companyId, targetBranchId, requestedUuidIds, requestedTextKeys]
      );
      const productsById = new Map<string, any>();
      const productsBySku = new Map<string, any>();
      for (const p of batchProductsRes.rows) {
        productsById.set(String(p.id), p);
        if (p.sku) productsBySku.set(String(p.sku), p);
      }

      for (const requestedLine of invoice.items) {
        const product = requestedLine.productId
          ? productsById.get(String(requestedLine.productId))
          : productsBySku.get(String(requestedLine.sku || ''));
        if (!product || (requestedLine.sku && product.sku !== requestedLine.sku)) {
          throw new Error('PRODUCT_NOT_FOUND: الصنف غير موجود في الشركة والفرع المحددين.');
        }
        const unitPrice = Number(product.selling_price);
        const unitCost = Number(product.cost_price);
        const taxRate = Number(product.default_tax_rate);
        if (!Number.isFinite(unitPrice) || unitPrice <= 0 ||
            !Number.isFinite(unitCost) || unitCost < 0 ||
            !Number.isFinite(taxRate) || taxRate < 0 || taxRate > 100 ||
            !['T1', 'T2'].includes(product.eta_tax_type) ||
            !/^[A-Za-z0-9]{1,10}$/.test(product.eta_tax_sub_type || '') ||
            !product.eta_item_code || !product.eta_unit_type) {
          throw new Error('INVALID_PRODUCT_CONFIGURATION: تحقق من سعر البيع والتكلفة وتصنيف الضريبة وبيانات الصنف قبل الفوترة.');
        }
        const availableQty = Number(product.current_qty);
        const totalRequestedForProduct = round2((cumulativeQtyByProduct.get(product.id) || 0) + requestedLine.qty);
        if (!Number.isFinite(availableQty) || availableQty < totalRequestedForProduct) {
          throw new Error(`INSUFFICIENT_STOCK: الكمية المتاحة من الصنف (${product.sku}) لا تكفي.`);
        }
        cumulativeQtyByProduct.set(product.id, totalRequestedForProduct);

        const salesTotal = round2(requestedLine.qty * unitPrice);
        const lineTax = round2(salesTotal * taxRate / 100);
        const lineWht = whtRate > 0 ? round2(salesTotal * (whtRate / 100)) : 0;
        const lineTotal = round2(salesTotal + lineTax - lineWht);
        const lineCogs = round2(requestedLine.qty * unitCost);
        subtotal = round2(subtotal + salesTotal);
        taxTotal = round2(taxTotal + lineTax);
        whtTaxAmount = round2(whtTaxAmount + lineWht);
        totalCogs = round2(totalCogs + lineCogs);
        lines.push({
          product,
          qty: requestedLine.qty,
          unitPrice,
          taxRate,
          salesTotal,
          lineTax,
          lineWht,
          lineTotal,
          lineCogs
        });
      }

      const totalAmount = round2(subtotal + taxTotal - whtTaxAmount);
      if (subtotal <= 0 || totalAmount <= 0) {
        throw new Error('INVALID_PRODUCT_CONFIGURATION: إجمالي الفاتورة يجب أن يكون أكبر من صفر بعد التقريب المالي.');
      }
      const invoiceRes = await client.query(
        `INSERT INTO invoices
         (company_id, branch_id, invoice_number, invoice_type, eta_document_type, partner_id, invoice_date,
          total_sales_amount, discount_amount, subtotal, tax_amount, total_amount, wht_rate, wht_tax_amount,
          payment_status, einvoice_status, created_by, payload_hash)
         VALUES ($1,$2,$3,'SALES','I',$4,$5,$6,0,$6,$7,$8,$11,$12,'CREDIT','PENDING',$9,$10)
         RETURNING id`,
        [companyId, targetBranchId, invoice.invoiceNumber, partner.id, invoice.invoiceDate,
          subtotal, taxTotal, totalAmount, user.userId, payloadHash, whtRate, whtTaxAmount]
      );
      const invoiceId = invoiceRes.rows[0].id;

      const journalLines: JournalLineInput[] = [
        { accountCode: '1103', note: `ذمم العميل ${partner.name_ar} (صافي الفاتورة) - فاتورة ${invoice.invoiceNumber}`, debit: totalAmount, credit: 0 },
        ...(whtTaxAmount > 0 ? [{ accountCode: '1106', note: `ضريبة خصم محتجزة لدى الغير (نموذج 41) - فاتورة ${invoice.invoiceNumber}`, debit: whtTaxAmount, credit: 0 }] : []),
        { accountCode: '4101', note: `إيراد مبيعات - فاتورة ${invoice.invoiceNumber}`, debit: 0, credit: subtotal }
      ];
      if (taxTotal > 0) {
        journalLines.push({
          accountCode: '2102',
          note: `ضريبة مخرجات - فاتورة ${invoice.invoiceNumber}`,
          debit: 0,
          credit: taxTotal
        });
      }
      if (totalCogs > 0) {
        journalLines.push(
          { accountCode: '5101', note: `تكلفة مبيعات - فاتورة ${invoice.invoiceNumber}`, debit: totalCogs, credit: 0 },
          { accountCode: '1104', note: `مخزون مباع - فاتورة ${invoice.invoiceNumber}`, debit: 0, credit: totalCogs }
        );
      }

      for (let index = 0; index < lines.length; index++) {
        const line = lines[index];
        const lineWht = line.lineWht;
        const lineNetTotal = line.lineTotal;
        const lineRes = await client.query(
          `INSERT INTO invoice_lines
           (invoice_id, product_id, line_number, item_description, eta_code_type, eta_item_code, eta_unit_type,
            quantity, unit_price, sales_total, discount_rate, discount_amount, net_total, line_tax_total,
            line_wht_total, line_total)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,0,0,$10,$11,$12,$13)
           RETURNING id`,
          [invoiceId, line.product.id, index + 1, line.product.name_ar, line.product.eta_code_type,
            line.product.eta_item_code, line.product.eta_unit_type, line.qty, line.unitPrice,
            line.salesTotal, line.lineTax, lineWht, lineNetTotal]
        );
        if (line.lineTax > 0) {
          await client.query(
            `INSERT INTO invoice_line_taxes
             (invoice_line_id, tax_type, sub_type, tax_rate, tax_amount, ledger_account_code)
             VALUES ($1,$2,$3,$4,$5,'2102')`,
            [lineRes.rows[0].id, line.product.eta_tax_type, line.product.eta_tax_sub_type, line.taxRate, line.lineTax]
          );
        }
        if (lineWht > 0) {
          await client.query(
            `INSERT INTO invoice_line_taxes
             (invoice_line_id, tax_type, sub_type, tax_rate, tax_amount, ledger_account_code)
             VALUES ($1,'T4','W001',$2,$3,'1106')`,
            [lineRes.rows[0].id, whtRate, lineWht]
          );
        }
        await client.query(
          `INSERT INTO stock_movements
           (company_id, branch_id, product_id, movement_type, quantity, reference_code, created_by)
           VALUES ($1,$2,$3,'OUT',$4,$5,$6)`,
          [companyId, targetBranchId, line.product.id, line.qty, invoice.invoiceNumber, user.userId]
        );
      }

      const journalEntry = await recordAndPostJournalEntry(client, {
        companyId,
        branchId: targetBranchId,
        userId: user.userId,
        entryNumber,
        entryDate: invoice.invoiceDate,
        sourceModule: 'SALES_INVOICE',
        sourceReference: invoice.invoiceNumber,
        description: `فاتورة مبيعات داخلية رقم ${invoice.invoiceNumber} للعميل ${partner.name_ar}`,
        lines: journalLines
      });
      await client.query(
        `UPDATE invoices SET journal_entry_id = $1 WHERE id = $2 AND company_id = $3`,
        [journalEntry.journalEntryId, invoiceId, companyId]
      );

      // Tail atomic updates: executes immediately before commit so lock duration is < 10ms
      for (const line of lines) {
        const stockUpdate = await client.query(
          `UPDATE products
           SET current_qty = current_qty - $1
           WHERE id = $2 AND company_id = $3 AND (branch_id = $4 OR branch_id IS NULL) AND current_qty >= $1`,
          [line.qty, line.product.id, companyId, targetBranchId]
        );
        if (stockUpdate.rowCount !== 1) {
          throw new Error(`INSUFFICIENT_STOCK: الرصيد المخزني للصنف (${line.product.sku}) غير كافٍ أو تم حجزه بواسطة معاملة متزامنة.`);
        }
      }
      await client.query(
        `UPDATE partners SET current_balance = ROUND(current_balance + $1, 2)
         WHERE id = $2 AND company_id = $3`,
        [totalAmount, partner.id, companyId]
      );
      await writeAuditLog(client, {
        companyId,
        branchId: targetBranchId,
        userId: user.userId,
        userName: user.fullName || user.roleCode,
        roleName: user.roleCode,
        actionType: 'POST_INTERNAL_SALES_INVOICE',
        moduleName: 'المبيعات والمخزون والمحاسبة',
        entityReference: invoice.invoiceNumber,
        details: `ترحيل فاتورة مبيعات داخلية بقيمة ${totalAmount}، قيد ${journalEntry.entryNumber}؛ الفاتورة الإلكترونية لم تُرسل إلى الجهة الضريبية.`
      });

      return {
        status: 'POSTED_INTERNAL_ONLY',
        invoiceId,
        invoiceNumber: invoice.invoiceNumber,
        invoiceDate: invoice.invoiceDate,
        partnerId: partner.id,
        branchId: targetBranchId,
        totals: {
          netSubtotal: subtotal,
          totalVatAndTableTax: taxTotal,
          totalWhtForm41: whtTaxAmount,
          finalTotalAmount: totalAmount,
          totalCogs
        },
        paymentStatus: 'CREDIT',
        einvoiceStatus: 'PENDING_NOT_SUBMITTED',
        journalEntry
      };
    });

    return res.status(result.status === 'DUPLICATE' ? 200 : 201).json(result);
  } catch (error) {
    return invoiceErrorResponse(res, error);
  }
};
