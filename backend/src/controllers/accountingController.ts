import { Request, Response } from 'express';
import crypto from 'crypto';
import { z } from 'zod';
import { formatZodError } from '../middleware/security';
import { withTenantTransaction, queryWithTenant } from '../config/db';
import { isValidUuid, requireBranchScope, resolveBranchScope, writeAuditLog } from '../middleware/rbac';
import { buildOfficialEtaDocument, computeEtaSha256Digest } from '../services/etaTaxService';
import {
  recordAndPostJournalEntry,
  assertPeriodNotLocked,
  reverseJournalEntry,
  reconcileSubledgersWithGl,
  round2,
  JournalLineInput
} from '../services/ledgerService';
import {
  manualJournalApprovalThreshold,
  submitManualJournalApproval
} from './manualJournalApprovalController';
import { createSalesInvoice } from './salesInvoiceController';

export { recordAndPostJournalEntry, reverseJournalEntry, reconcileSubledgersWithGl, round2, JournalLineInput };

function isValidJournalEntryDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

const JournalEntrySchema = z.object({
  entryNumber: z.string().trim().min(1).max(40),
  entryDate: z.string().refine(isValidJournalEntryDate, 'تاريخ القيد غير صالح؛ استخدم YYYY-MM-DD').optional(),
  branchId: z.guid().optional(),
  description: z.string().trim().min(2, 'يرجى إدخال بيان القيد المحاسبي').max(500),
  lines: z
    .array(
      z.object({
        accountCode: z.string().trim().min(2).max(40),
        note: z.string().trim().max(500).optional(),
        description: z.string().trim().max(500).optional(),
        debit: z.number().finite().nonnegative(),
        credit: z.number().finite().nonnegative()
      })
      .refine(
        line => (line.debit > 0 || line.credit > 0) && !(line.debit > 0 && line.credit > 0),
        'يجب أن يحتوي كل سطر على مدين أو دائن فقط وبمبلغ أكبر من صفر.'
      )
    )
    .min(2, 'يجب أن يحتوي القيد المحاسبي على سطرين على الأقل')
});

/**
 * عكس قيد محاسبي مرحّل (POST /api/v1/accounting/journal-entries/:id/reverse)
 */
export const reversePostedJournalEntry = async (req: Request, res: Response) => {
  const user = req.user!;
  const tenantCompanyId = req.tenantCompanyId || user.companyId;
  const entryIdOrNumber = req.params.id || req.body.entryId || req.body.entryNumber;
  const { reason } = req.body;

  if (!entryIdOrNumber) {
    return res.status(400).json({ error: 'يرجى تحديد معرف أو رقم القيد المراد عكسه.' });
  }

  try {
    const result = await withTenantTransaction(tenantCompanyId, async (client) => {
      const rev = await reverseJournalEntry(client, {
        companyId: tenantCompanyId,
        branchId: user.branchId,
        userId: user.userId,
        originalEntryIdOrNumber: entryIdOrNumber,
        reason
      });

      await writeAuditLog(client, {
        companyId: tenantCompanyId,
        branchId: user.branchId,
        userId: user.userId,
        userName: user.fullName || user.roleCode,
        roleName: user.roleCode,
        actionType: 'REVERSE_JOURNAL_ENTRY',
        moduleName: 'المحرك المحاسبي',
        entityReference: rev.reversalJournalEntry.entryNumber,
        details: `عكس القيد المحاسبي (${rev.originalEntryNumber}) بقيد عكسي (${rev.reversalJournalEntry.entryNumber})`
      });

      return rev;
    });

    res.status(201).json({
      status: 'REVERSED',
      message: `تم عكس القيد (${result.originalEntryNumber}) وإصدار القيد العكسي المتوازن (${result.reversalJournalEntry.entryNumber}) بنجاح`,
      ...result
    });
  } catch (err: any) {
    const status = err.message?.startsWith('JOURNAL_NOT_FOUND') ? 404 : 422;
    res.status(status).json({ error: err.message, message: err.message });
  }
};

/**
 * مطابقة الأستاذ المساعد مع الأستاذ العام (GET /api/v1/accounting/reconcile-subledgers)
 */
export const getSubledgerReconciliation = async (req: Request, res: Response) => {
  const user = req.user!;
  const tenantCompanyId = req.tenantCompanyId || user.companyId;
  const allowedRoles = ['ADMIN', 'OWNER', 'CFO', 'ACCOUNTANT', 'AUDITOR', 'VIEWER'];
  if (!allowedRoles.includes(user.roleCode)) {
    return res.status(403).json({
      code: 'COMPANY_SCOPE_REQUIRED',
      error: 'تقرير المطابقة المالي يتطلب صلاحيات الإدارة، الحسابات، التدقيق أو المراجعة المالية.'
    });
  }
  try {
    const report = await reconcileSubledgersWithGl(tenantCompanyId);
    res.json(report);
  } catch (err: any) {
    res.status(500).json({ error: err.message, message: err.message });
  }
};

/**
 * استعراض دفتر اليومية العام مع سطور القيود (General Journal & Lines with Pagination)
 */
export const getJournalEntries = async (req: Request, res: Response) => {
  const user = req.user!;
  if (!requireBranchScope(user, res)) return;
  const tenantCompanyId = req.tenantCompanyId || user.companyId;
  const scopedBranchId = resolveBranchScope(user, req.query.branchId as string);
  const requestedEntryNumber = req.query.entryNumber;
  if (requestedEntryNumber !== undefined &&
      (typeof requestedEntryNumber !== 'string' || !requestedEntryNumber.trim() || requestedEntryNumber.trim().length > 40)) {
    return res.status(400).json({
      code: 'VALIDATION_ERROR',
      error: 'رقم القيد المطلوب غير صالح.'
    });
  }
  const limit = Math.min(200, Math.max(1, Number(req.query.limit || 50)));
  const offset = Math.max(0, Number(req.query.offset || 0));

  try {
    const params: any[] = [tenantCompanyId];
    let filterSql = `WHERE je.company_id = $1`;
    if (scopedBranchId) {
      params.push(scopedBranchId);
      filterSql += ` AND je.branch_id = $${params.length}`;
    }
    if (typeof requestedEntryNumber === 'string') {
      params.push(requestedEntryNumber.trim());
      filterSql += ` AND je.entry_number = $${params.length}`;
    }
    params.push(limit, offset);

    const jeRes = await queryWithTenant(
      tenantCompanyId,
      `SELECT
         je.id,
        je.branch_id,
        je.entry_number,
         je.entry_date,
         je.source_module,
         je.source_reference,
         je.description,
         je.total_debit,
         je.total_credit,
         je.status,
         je.created_at,
         COALESCE(
           (SELECT json_agg(
              json_build_object(
                'lineId', jel.id,
                'accountCode', coa.account_code,
                'accountName', coa.name_ar,
                'description', jel.description,
                'debit', jel.debit,
                'credit', jel.credit
              )
            )
            FROM journal_entry_lines jel
            JOIN chart_of_accounts coa ON coa.id = jel.account_id
            WHERE jel.journal_entry_id = je.id),
           '[]'::json
         ) AS lines
       FROM journal_entries je
       ${filterSql}
       ORDER BY je.entry_date DESC, je.created_at DESC
       LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );

    res.json({
      companyScope: tenantCompanyId,
      branchScope: scopedBranchId || 'ALL_BRANCHES',
      pagination: { limit, offset, count: jeRes.rows.length },
      journalEntries: jeRes.rows
    });
  } catch (err: any) {
    console.error('[GET_JOURNAL_ENTRIES_ERROR]', err);
    const msg = process.env.NODE_ENV === 'production' ? 'تعذر جلب دفتر اليومية.' : 'تعذر جلب دفتر اليومية: ' + err.message;
    res.status(500).json({ error: msg, message: msg });
  }
};

export const getInvoices = async (req: Request, res: Response) => {
  const user = req.user!;
  if (!requireBranchScope(user, res)) return;
  const tenantCompanyId = req.tenantCompanyId || user.companyId;
  const scopedBranchId = resolveBranchScope(user, req.query.branchId as string);
  const invoiceTypeFilter = req.query.invoiceType as string | undefined;
  const limit = Math.min(200, Math.max(1, Number(req.query.limit || 100)));
  const offset = Math.max(0, Number(req.query.offset || 0));

  try {
    const params: any[] = [tenantCompanyId];
    let filterSql = `WHERE i.company_id = $1`;

    if (scopedBranchId) {
      params.push(scopedBranchId);
      filterSql += ` AND i.branch_id = $${params.length}`;
    }
    if (invoiceTypeFilter && invoiceTypeFilter !== 'ALL') {
      params.push(invoiceTypeFilter);
      filterSql += ` AND i.invoice_type = $${params.length}`;
    }
    if (user.roleCode === 'SALESMAN' || user.roleCode === 'DRIVER') {
      const salesmanUserId = user.userId || (user as any).id;
      if (salesmanUserId) {
        params.push(salesmanUserId);
        filterSql += ` AND i.created_by = $${params.length}`;
      }
    }
    params.push(limit, offset);

    const invRes = await queryWithTenant(
      tenantCompanyId,
      `SELECT
         i.id,
         i.company_id,
         i.branch_id,
         i.invoice_number,
         i.invoice_type,
         i.partner_id,
         i.eta_document_type,
         i.invoice_date,
         i.total_sales_amount,
         i.discount_amount,
         i.subtotal,
         i.tax_amount,
         i.wht_rate,
         i.wht_tax_amount,
         i.total_amount,
         i.payment_status,
         CASE WHEN i.payment_status = 'PAID' THEN 0::numeric
              ELSE GREATEST(0::numeric, ROUND(i.total_amount - COALESCE((
                SELECT SUM(a.amount)
                FROM partner_payment_allocations a
                JOIN partner_payment_receipts r ON r.id = a.payment_receipt_id AND r.company_id = a.company_id
                WHERE a.company_id = i.company_id AND a.invoice_id = i.id
              ), 0), 2))
         END AS balance_due,
         i.einvoice_status,
         i.einvoice_uuid,
         i.canonical_hash,
         i.eta_response_log,
         i.delivery_policy,
         i.dispatched_qty,
         i.remaining_consignment_qty,
         i.dispatch_notes,
         i.last_truck_plate,
         i.last_driver,
         i.last_scale_ticket,
         p.name_ar AS partner_name,
         p.tax_number AS partner_tax_number,
         COALESCE(
           (SELECT json_agg(
              json_build_object(
                'lineId', il.id,
                'lineNumber', il.line_number,
                'description', il.item_description,
                'itemCode', il.eta_item_code,
                'quantity', il.quantity,
                'unitPrice', il.unit_price,
                'salesTotal', il.sales_total,
                'discountAmount', il.discount_amount,
                'netTotal', il.net_total,
                'lineTaxTotal', il.line_tax_total,
                'lineWhtTotal', il.line_wht_total,
                'lineTotal', il.line_total
              ) ORDER BY il.line_number ASC
            )
            FROM invoice_lines il
            WHERE il.invoice_id = i.id),
           '[]'::json
         ) AS lines
       FROM invoices i
       LEFT JOIN partners p ON p.id = i.partner_id AND p.company_id = i.company_id
       ${filterSql}
       ORDER BY i.invoice_date DESC, i.created_at DESC
       LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );

    const summary = invRes.rows.reduce(
      (acc, row) => {
        acc.netSubtotal = round2(acc.netSubtotal + Number(row.subtotal || 0));
        acc.totalVat = round2(acc.totalVat + Number(row.tax_amount || 0));
        acc.totalWht = round2(acc.totalWht + Number(row.wht_tax_amount || 0));
        acc.grandTotal = round2(acc.grandTotal + Number(row.total_amount || 0));
        return acc;
      },
      { netSubtotal: 0, totalVat: 0, totalWht: 0, grandTotal: 0 }
    );

    res.json({
      companyScope: tenantCompanyId,
      branchScope: scopedBranchId || 'ALL_BRANCHES',
      count: invRes.rows.length,
      pagination: { limit, offset },
      summary,
      invoices: invRes.rows
    });
  } catch (err: any) {
    const correlationId = crypto.randomUUID();
    console.error(`[GET_INVOICES_ERROR] correlationId=${correlationId}:`, err);
    res.status(500).json({
      code: 'INTERNAL_SERVER_ERROR',
      error: 'حدث خطأ داخلي أثناء استرجاع سجل الفواتير. يرجى مراجعة الدعم الفني بالمعرف المرجعي.',
      correlationId
    });
  }
};

export const getInvoiceById = async (req: Request, res: Response) => {
  const user = req.user!;
  if (!requireBranchScope(user, res)) return;
  const tenantCompanyId = req.tenantCompanyId || user.companyId;
  const scopedBranchId = resolveBranchScope(user, req.query.branchId as string);
  const { id } = req.params;

  if (!isValidUuid(id)) {
    return res.status(400).json({ error: 'معرّف الفاتورة غير صالح (UUID required).' });
  }

  try {
    const params: any[] = [id, tenantCompanyId];
    let filterSql = `WHERE i.id = $1 AND i.company_id = $2`;
    if (scopedBranchId) {
      params.push(scopedBranchId);
      filterSql += ` AND i.branch_id = $${params.length}`;
    }
    if (user.roleCode === 'SALESMAN' || user.roleCode === 'DRIVER') {
      const salesmanUserId = user.userId || (user as any).id;
      if (salesmanUserId) {
        params.push(salesmanUserId);
        filterSql += ` AND i.created_by = $${params.length}`;
      }
    }

    const invRes = await queryWithTenant(
      tenantCompanyId,
      `SELECT
         i.id,
         i.company_id,
         i.branch_id,
         i.invoice_number,
         i.invoice_type,
         i.partner_id,
         i.eta_document_type,
         i.invoice_date,
         i.total_sales_amount,
         i.discount_amount,
         i.subtotal,
         i.tax_amount,
         i.wht_rate,
         i.wht_tax_amount,
         i.total_amount,
         i.payment_status,
         CASE WHEN i.payment_status = 'PAID' THEN 0::numeric
              ELSE GREATEST(0::numeric, ROUND(i.total_amount - COALESCE((
                SELECT SUM(a.amount)
                FROM partner_payment_allocations a
                JOIN partner_payment_receipts r ON r.id = a.payment_receipt_id AND r.company_id = a.company_id
                WHERE a.company_id = i.company_id AND a.invoice_id = i.id
              ), 0), 2))
         END AS balance_due,
         i.einvoice_status,
         i.einvoice_uuid,
         i.canonical_hash,
         i.eta_response_log,
         p.name_ar AS partner_name,
         p.tax_number AS partner_tax_number,
         COALESCE(
           (SELECT json_agg(
              json_build_object(
                'lineId', il.id,
                'productId', il.product_id,
                'lineNumber', il.line_number,
                'description', il.item_description,
                'itemCode', il.eta_item_code,
                'quantity', il.quantity,
                'unitPrice', il.unit_price,
                'salesTotal', il.sales_total,
                'discountAmount', il.discount_amount,
                'netTotal', il.net_total,
                'lineTaxTotal', il.line_tax_total,
                'lineWhtTotal', il.line_wht_total,
                'lineTotal', il.line_total
              ) ORDER BY il.line_number ASC
            )
            FROM invoice_lines il
            WHERE il.invoice_id = i.id),
           '[]'::json
         ) AS lines
       FROM invoices i
       LEFT JOIN partners p ON p.id = i.partner_id AND p.company_id = i.company_id
       ${filterSql}
       LIMIT 1`,
      params
    );

    if (invRes.rowCount === 0) {
      const requestId = req.headers['x-request-id'] || (res.locals as any)?.requestId || crypto.randomUUID();
      return res.status(404).json({
        code: 'INVOICE_NOT_FOUND',
        field: 'id',
        message: 'الفاتورة غير موجودة أو لا تنتمي لهذه المنشأة (Tenant Isolation).',
        error: 'الفاتورة غير موجودة أو لا تنتمي لهذه المنشأة (Tenant Isolation).',
        requestId
      });
    }

    res.json({ invoice: invRes.rows[0] });
  } catch (err: any) {
    console.error('[GET_INVOICE_BY_ID_ERROR]', err);
    const msg = process.env.NODE_ENV === 'production' ? 'تعذر جلب تفاصيل الفاتورة.' : 'تعذر جلب تفاصيل الفاتورة: ' + err.message;
    res.status(500).json({ error: msg });
  }
};

export const getTrialBalance = async (req: Request, res: Response) => {
  const user = req.user!;
  if (!requireBranchScope(user, res)) return;
  const tenantCompanyId = req.tenantCompanyId || user.companyId;
  const scopedBranchId = resolveBranchScope(user, req.query.branchId as string);
  try {
    const accRes = scopedBranchId
      ? await queryWithTenant(
          tenantCompanyId,
          `SELECT coa.id, coa.account_code, coa.name_ar, coa.account_type, coa.level, coa.normal_balance,
                  COALESCE(branch_totals.current_debit, 0) AS current_debit,
                  COALESCE(branch_totals.current_credit, 0) AS current_credit,
                  ROUND(COALESCE(branch_totals.current_debit, 0) - COALESCE(branch_totals.current_credit, 0), 2) AS net_balance,
                  GREATEST(0::numeric, ROUND(COALESCE(branch_totals.current_debit, 0) - COALESCE(branch_totals.current_credit, 0), 2)) AS net_debit,
                  GREATEST(0::numeric, ROUND(COALESCE(branch_totals.current_credit, 0) - COALESCE(branch_totals.current_debit, 0), 2)) AS net_credit
           FROM chart_of_accounts coa
           LEFT JOIN (
             SELECT jel.account_id, SUM(jel.debit) AS current_debit, SUM(jel.credit) AS current_credit
             FROM journal_entries je
             JOIN journal_entry_lines jel ON jel.journal_entry_id = je.id
             WHERE je.company_id = $1
               AND je.branch_id = $2
               AND je.status = 'POSTED'
             GROUP BY jel.account_id
           ) branch_totals ON branch_totals.account_id = coa.id
           WHERE coa.company_id = $1
           ORDER BY coa.account_code ASC`,
          [tenantCompanyId, scopedBranchId]
        )
      : await queryWithTenant(
          tenantCompanyId,
          `SELECT id, account_code, name_ar, account_type, level, normal_balance, current_debit, current_credit,
                  ROUND(current_debit - current_credit, 2) AS net_balance,
                  GREATEST(0::numeric, ROUND(current_debit - current_credit, 2)) AS net_debit,
                  GREATEST(0::numeric, ROUND(current_credit - current_debit, 2)) AS net_credit
           FROM chart_of_accounts
           WHERE company_id = $1
           ORDER BY account_code ASC`,
          [tenantCompanyId]
        );
    const enrichedRows = accRes.rows.map((r: any) => {
      const d = round2(Number(r.current_debit || 0));
      const c = round2(Number(r.current_credit || 0));
      const net = round2(d - c);
      return {
        ...r,
        current_debit: d,
        current_credit: c,
        net_balance: net,
        net_debit: net > 0 ? net : 0,
        net_credit: net < 0 ? Math.abs(net) : 0
      };
    });
    const totalDebit = round2(enrichedRows.reduce((s, r) => s + Number(r.current_debit), 0));
    const totalCredit = round2(enrichedRows.reduce((s, r) => s + Number(r.current_credit), 0));
    const netDebitTotal = round2(enrichedRows.reduce((s, r) => s + Number(r.net_debit), 0));
    const netCreditTotal = round2(enrichedRows.reduce((s, r) => s + Number(r.net_credit), 0));
    res.json({
      companyScope: tenantCompanyId,
      branchScope: scopedBranchId || 'ALL_BRANCHES',
      accounts: enrichedRows,
      totals: {
        totalDebit,
        totalCredit,
        netDebitTotal,
        netCreditTotal,
        difference: round2(totalDebit - totalCredit),
        netDifference: round2(netDebitTotal - netCreditTotal),
        isBalanced: Math.abs(totalDebit - totalCredit) < 0.01 && Math.abs(netDebitTotal - netCreditTotal) < 0.01
      }
    });
  } catch (err: any) {
    res.status(500).json({ error: 'تعذر جلب ميزان المراجعة', message: err.message });
  }
};

export const postJournalEntry = async (req: Request, res: Response) => {
  const user = req.user!;
  const tenantCompanyId = req.tenantCompanyId || user.companyId;

  const parsed = JournalEntrySchema.safeParse(req.body || {});
  if (!parsed.success) {
    return res.status(400).json(formatZodError(parsed.error));
  }

  const { entryNumber, entryDate, description, lines } = parsed.data;
  const targetBranchId = resolveBranchScope(user, req.body.branchId) || user.branchId;
  if (!isValidUuid(targetBranchId)) {
    return res.status(403).json({
      code: 'BRANCH_SCOPE_REQUIRED',
      error: 'يجب تعيين المستخدم أو القيد على فرع معتمد قبل الترحيل.'
    });
  }

  // Architectural Guard: Prevent direct manual journal postings on Control Accounts (P0 Integrity)
  const CONTROL_ACCOUNTS = new Set(['1103', '2101', '1104']);
  const touchedControlAccounts = lines
    .map(line => String(line.accountCode || '').trim())
    .filter(code => CONTROL_ACCOUNTS.has(code));

  if (touchedControlAccounts.length > 0) {
    const isElevatedOfficer = ['OWNER', 'CFO'].includes(user.roleCode);
    const hasExplicitOverride = Boolean(req.body?.overrideControlAccountGuard || req.headers['x-override-control-guard']);

    if (!isElevatedOfficer || !hasExplicitOverride) {
      return res.status(422).json({
        code: 'CONTROL_ACCOUNT_POSTING_BLOCKED',
        error: `حسابات المراقبة (${touchedControlAccounts.join(', ')}) محصنة معمارياً ضد القيود اليدوية المباشرة لضمان التطابق التام 100% بين الأستاذ العام والأستاذ المساعد. يجب تسجيل العمليات عبر دورات المستندات الرسمية (فواتير/إيصالات/حركات مخزنية) أو معالج استيراد الأرصدة الافتتاحية.`,
        touchedControlAccounts,
        guidance: 'لإجراء تسوية استثنائية من قبل المدير المالي أو المالك، يجب إرسال overrideControlAccountGuard: true مع بيان تدقيق تفصيلي.'
      });
    }
  }

  const totalDebit = round2(lines.reduce((total, line) => total + line.debit, 0));
  if (totalDebit >= manualJournalApprovalThreshold) {
    return submitManualJournalApproval(req, res, {
      entryNumber,
      entryDate: entryDate || new Date().toISOString().slice(0, 10),
      branchId: targetBranchId,
      description,
      lines
    }, totalDebit);
  }

  try {
    const result = await withTenantTransaction(tenantCompanyId, async (client) => {
      const branchRes = await client.query(
        `SELECT id FROM branches WHERE id = $1 AND company_id = $2 LIMIT 1`,
        [targetBranchId, tenantCompanyId]
      );
      if (branchRes.rowCount === 0) {
        throw new Error('BRANCH_NOT_FOUND: الفرع غير مرتبط بالشركة الحالية.');
      }

      const requestedEntryNumber = entryNumber;
      await client.query(
        'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [`${tenantCompanyId}:${requestedEntryNumber}`]
      );
      const existingRes = await client.query(
        `SELECT id, branch_id, entry_date, source_module, description, total_debit, total_credit
         FROM journal_entries
         WHERE company_id = $1 AND entry_number = $2
         FOR UPDATE`,
        [tenantCompanyId, requestedEntryNumber]
      );
      if (existingRes.rows[0]) {
        const existing = existingRes.rows[0];
        const existingLinesRes = await client.query(
          `SELECT coa.account_code, jel.description, jel.debit, jel.credit
           FROM journal_entry_lines jel
           JOIN chart_of_accounts coa ON coa.id = jel.account_id
           WHERE jel.journal_entry_id = $1
           ORDER BY jel.id ASC`,
          [existing.id]
        );
        const existingLines = existingLinesRes.rows.map((line: any) => ({
          accountCode: String(line.account_code),
          description: String(line.description),
          debit: round2(Number(line.debit)),
          credit: round2(Number(line.credit))
        }));
        const requestedLines = lines.map((line) => ({
          accountCode: line.accountCode,
          description: line.note || line.description || description,
          debit: round2(line.debit),
          credit: round2(line.credit)
        }));
        existingLines.sort((left, right) =>
          left.accountCode.localeCompare(right.accountCode) ||
          left.description.localeCompare(right.description) ||
          left.debit - right.debit ||
          left.credit - right.credit
        );
        requestedLines.sort((left, right) =>
          left.accountCode.localeCompare(right.accountCode) ||
          left.description.localeCompare(right.description) ||
          left.debit - right.debit ||
          left.credit - right.credit
        );
        const matchingLines = existingLines.length === requestedLines.length &&
          existingLines.every((line, index) => {
            const requested = requestedLines[index];
            return line.accountCode === requested.accountCode &&
              line.description === requested.description &&
              line.debit === requested.debit &&
              line.credit === requested.credit;
          });
        const sameRequest = existing.source_module === 'MANUAL' &&
          existing.branch_id === targetBranchId &&
          String(existing.entry_date).slice(0, 10) === (entryDate || new Date().toISOString().slice(0, 10)) &&
          existing.description === description &&
          matchingLines;
        if (!sameRequest) {
          throw new Error('ENTRY_NUMBER_REUSED: رقم القيد مستخدم لبيانات مختلفة؛ لم يُنشأ قيد جديد.');
        }
        return {
          status: 'DUPLICATE',
          journalEntryId: existing.id,
          entryNumber: requestedEntryNumber,
          totalDebit: round2(Number(existing.total_debit)),
          totalCredit: round2(Number(existing.total_credit))
        };
      }

      const posted = await recordAndPostJournalEntry(client, {
        companyId: tenantCompanyId,
        branchId: targetBranchId,
        userId: user.userId,
        entryNumber: requestedEntryNumber,
        entryDate,
        sourceModule: 'MANUAL',
        description,
        lines: lines as JournalLineInput[]
      });

      await writeAuditLog(client, {
        companyId: tenantCompanyId,
        branchId: targetBranchId,
        userId: user.userId,
        userName: user.fullName || user.roleCode,
        roleName: user.roleCode,
        actionType: 'POST_JOURNAL',
        moduleName: 'المحرك المحاسبي',
        entityReference: posted.entryNumber,
        details: `ترحيل قيد يومية متوازن (${posted.entryNumber}) بقيمة ${posted.totalDebit}`
      });

      return { ...posted, status: 'POSTED' };
    });

    res.status(result.status === 'DUPLICATE' ? 200 : 201).json({ ...result, status: result.status || 'POSTED' });
  } catch (err: any) {
    const status = err.message?.startsWith('ENTRY_NUMBER_REUSED') ? 409 : 422;
    res.status(status).json({ error: err.message, message: err.message });
  }
};

export const createMultiTaxInvoiceWithJournal = createSalesInvoice;

const createMultiTaxInvoiceWithJournalUnvalidated = async (req: Request, res: Response) => {
  const user = req.user!;
  const tenantCompanyId = req.tenantCompanyId || user.companyId;
  const {
    invoiceNumber,
    invoiceType = 'SALES',
    etaDocumentType = 'I',
    referenceInvoiceUuid,
    partnerId,
    branchId: requestedBranchId,
    paymentStatus = 'CREDIT',
    paymentAccountCode = '1102',
    invoiceDate,
    items = []
  } = req.body || {};

  if (!['SALES', 'PURCHASE'].includes(invoiceType)) {
    return res.status(400).json({ error: 'نوع الفاتورة يجب أن يكون SALES أو PURCHASE' });
  }
  if (invoiceType === 'PURCHASE') {
    return res.status(501).json({
      code: 'SUPPLIER_INVOICE_MATCHING_NOT_IMPLEMENTED',
      error: 'ترحيل فاتورة المورد معطل حتى ربطها بأمر شراء واستلام موثقين والتحقق من المطابقة قبل تحديث المخزون والأستاذ.'
    });
  }
  if (!['PAID', 'CREDIT'].includes(paymentStatus)) {
    return res.status(400).json({ error: 'حالة السداد المدعومة هي PAID أو CREDIT؛ السداد الجزئي غير مدعوم في هذا المسار' });
  }
  if (!partnerId) {
    return res.status(400).json({ error: 'يجب ربط الفاتورة بعميل أو مورد مسجل في الشركة' });
  }
  if (requestedBranchId && !isValidUuid(String(requestedBranchId))) {
    return res.status(400).json({ error: 'معرّف فرع الفاتورة غير صالح' });
  }
  if (!['I', 'C', 'D'].includes(etaDocumentType) || (etaDocumentType !== 'I' && !referenceInvoiceUuid)) {
    return res.status(400).json({ error: 'نوع مستند الفاتورة أو مرجع الإشعار غير صالح' });
  }
  const effectiveInvoiceDate = String(invoiceDate || new Date().toISOString().slice(0, 10));
  const parsedInvoiceDate = new Date(`${effectiveInvoiceDate}T00:00:00.000Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(effectiveInvoiceDate) || !Number.isFinite(parsedInvoiceDate.getTime()) || parsedInvoiceDate.toISOString().slice(0, 10) !== effectiveInvoiceDate) {
    return res.status(400).json({ error: 'تاريخ الفاتورة غير صالح؛ استخدم YYYY-MM-DD' });
  }
  if (!Array.isArray(items) || items.length === 0 || items.length > 500) {
    return res.status(400).json({ error: 'يجب أن تحتوي الفاتورة الضريبية على بند واحد على الأقل' });
  }
  if (paymentStatus === 'PAID' && !['1101', '1102'].includes(String(paymentAccountCode))) {
    return res.status(400).json({ error: 'حساب السداد يجب أن يكون الخزينة 1101 أو البنك 1102' });
  }

  try {
    if (!requireBranchScope(user, res)) return;
    const targetBranchId = resolveBranchScope(user, requestedBranchId ? String(requestedBranchId) : undefined) || user.branchId;
    if (!isValidUuid(targetBranchId)) {
      return res.status(403).json({
        code: 'BRANCH_SCOPE_REQUIRED',
        error: 'يجب تعيين المستخدم أو الفاتورة على فرع معتمد قبل الإصدار.'
      });
    }
    const responsePayload = await withTenantTransaction(tenantCompanyId, async (client) => {
      await assertPeriodNotLocked(client, tenantCompanyId, invoiceDate);
      const compRes = await client.query(
        `SELECT name_ar, tax_number, taxpayer_activity_code, country_code, governorate, region_city, street, building_number
         FROM companies WHERE id = $1 LIMIT 1`,
        [tenantCompanyId]
      );
      const compRow = compRes.rows[0];
      if (!compRow) throw new Error('COMPANY_NOT_FOUND: الشركة غير موجودة في قاعدة البيانات.');
      const companyTaxId = String(compRow.tax_number || '').replace(/[^0-9]/g, '');
      if (!companyTaxId) throw new Error('COMPANY_TAX_ID_REQUIRED: أضف الرقم الضريبي الحقيقي للشركة قبل إصدار الفواتير الضريبية.');

      const branchRes = await client.query(
        `SELECT eta_branch_id FROM branches WHERE id = $1 AND company_id = $2 LIMIT 1`,
        [targetBranchId, tenantCompanyId]
      );
      if (!branchRes.rows[0]) throw new Error('BRANCH_NOT_FOUND: الفرع الحالي غير مرتبط بالشركة.');
      const etaBranchId = branchRes.rows[0].eta_branch_id;

      const partnerRes = await client.query(
        `SELECT id, partner_type, name_ar, tax_number, national_id_14, eta_receiver_type,
                country_code, governorate, region_city, street, building_number
         FROM partners
         WHERE id = $1 AND company_id = $2
         FOR UPDATE`,
        [partnerId, tenantCompanyId]
      );
      const partnerRow = partnerRes.rows[0];
      const requiredPartnerType = invoiceType === 'SALES' ? 'CUSTOMER' : 'SUPPLIER';
      if (!partnerRow || partnerRow.partner_type !== requiredPartnerType) {
        throw new Error(`PARTNER_NOT_FOUND_OR_WRONG_TYPE: اختر ${invoiceType === 'SALES' ? 'عميلاً' : 'مورداً'} مسجلاً ضمن الشركة.`);
      }
      const partnerName = String(partnerRow.name_ar || '').trim();
      const partnerTaxId = String(partnerRow.tax_number || (partnerRow.eta_receiver_type === 'P' ? partnerRow.national_id_14 : '') || '').replace(/[^0-9]/g, '');
      if (!partnerName || !partnerTaxId) {
        throw new Error('PARTNER_TAX_ID_REQUIRED: أكمل الاسم والرقم التعريفي الضريبي للطرف قبل إصدار الفاتورة.');
      }

      let totalSalesAmount = 0;
      let totalDiscountAmount = 0;
      let netSubtotal = 0;
      let totalVatAndTableTax = 0;
      let totalWhtForm41 = 0;
      let totalCogs = 0;

      const invoiceNetBase = items.reduce((sum: number, item: any, index: number) => {
        const qty = Number(item?.qty ?? item?.quantity ?? 1);
        const unitPrice = Number(item?.unitPrice ?? item?.price ?? 0);
        const discRate = Number(item?.discountPct ?? 0);
        if (!Number.isFinite(qty) || !Number.isFinite(unitPrice) || !Number.isFinite(discRate) || qty <= 0 || unitPrice < 0 || discRate < 0 || discRate > 100) {
          throw new Error(`INVALID_INVOICE_LINE: كمية أو سعر أو خصم البند رقم (${index + 1}) غير صالح.`);
        }
        const lineSales = round2(qty * unitPrice);
        const lineDiscount = round2(lineSales * (discRate / 100));
        return round2(sum + round2(lineSales - lineDiscount));
      }, 0);
      const applyInvoiceWithholding = invoiceNetBase >= 300;

      const invNum = String(invoiceNumber || `INV-${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).slice(2, 8).toUpperCase()}`).trim();
      if (!invNum || invNum.length > 50) throw new Error('INVALID_INVOICE_NUMBER: رقم الفاتورة غير صالح.');
      const processedLines: any[] = [];

      for (let i = 0; i < items.length; i++) {
        const it = items[i];
        const qty = Number(it.qty ?? it.quantity ?? 1);
        const unitPrice = Number(it.unitPrice ?? it.price ?? 0);
        const discRate = Number(it.discountPct ?? 0);
        const whtRate = Number(it.whtRate ?? 0);

        if (!Number.isFinite(qty) || !Number.isFinite(unitPrice) || !Number.isFinite(discRate) || !Number.isFinite(whtRate) || qty <= 0 || unitPrice < 0 || discRate < 0 || discRate > 100 || whtRate < 0 || whtRate > 100) {
          throw new Error(`INVALID_INVOICE_LINE: كمية أو سعر أو خصم البند رقم (${i + 1}) غير صالح.`);
        }

        let prodRow: any = null;
        if (it.productId || it.sku) {
          const pRes = it.productId
            ? await client.query(
                `SELECT id, sku, name_ar, eta_code_type, eta_item_code, eta_unit_type, current_qty, cost_price
                 FROM products WHERE id = $1 AND company_id = $2 FOR UPDATE`,
                [it.productId, tenantCompanyId]
              )
            : await client.query(
                `SELECT id, sku, name_ar, eta_code_type, eta_item_code, eta_unit_type, current_qty, cost_price
                 FROM products WHERE sku = $1 AND company_id = $2 FOR UPDATE`,
                [it.sku, tenantCompanyId]
              );
          prodRow = pRes.rows[0];
          if (!prodRow) throw new Error(`PRODUCT_NOT_FOUND: الصنف (${it.productId || it.sku}) غير موجود في مستودعات هذه الشركة.`);
          if (prodRow) {
            if (invoiceType === 'SALES' && Number(prodRow.current_qty) < qty) {
              throw new Error(`INSUFFICIENT_STOCK: الرصيد المتاح للصنف (${prodRow.name_ar}) غير كافٍ (المتاح: ${prodRow.current_qty}).`);
            }
            const delta = invoiceType === 'SALES' ? -qty : qty;
            await client.query(
              `UPDATE products SET current_qty = current_qty + $1 WHERE id = $2 AND company_id = $3`,
              [delta, prodRow.id, tenantCompanyId]
            );

            await client.query(
              `INSERT INTO stock_movements (company_id, branch_id, product_id, movement_type, quantity, reference_code, created_by)
               VALUES ($1, $2, $3, $4, $5, $6, $7)`,
              [tenantCompanyId, targetBranchId, prodRow.id, invoiceType === 'SALES' ? 'OUT' : 'IN', qty, invNum, user.userId]
            );

            if (invoiceType === 'SALES') {
              const unitCost = Number(prodRow.cost_price || 0);
              totalCogs = round2(totalCogs + round2(qty * unitCost));
            }
          }
        }

        const salesTotal = round2(qty * unitPrice);
        const discountAmount = round2(salesTotal * (discRate / 100));
        const netTotal = round2(salesTotal - discountAmount);

        const defaultVatRate = Number(it.vatRate ?? 14);
        const lineTaxes =
          Array.isArray(it.taxes) && it.taxes.length > 0
            ? it.taxes
            : defaultVatRate === 19.7
            ? [
                { taxType: 'T2', subType: 'T2_TABLE', rate: 5 },
                { taxType: 'T1', subType: 'V009', rate: 14 },
                ...(whtRate > 0 && applyInvoiceWithholding
                  ? [{ taxType: 'T4', subType: 'W001', rate: whtRate }]
                  : [])
              ]
            : [
                {
                  taxType: defaultVatRate === 5 ? 'T2' : 'T1',
                  subType: defaultVatRate === 0 ? 'V001' : defaultVatRate === 5 ? 'T2_TABLE' : 'V009',
                  rate: defaultVatRate
                },
                ...(whtRate > 0 && applyInvoiceWithholding
                  ? [{ taxType: 'T4', subType: 'W001', rate: whtRate }]
                  : [])
              ];

        for (const tax of lineTaxes) {
          const taxRate = Number(tax.rate ?? 0);
          if (!['T1', 'T2', 'T4'].includes(tax.taxType) || !Number.isFinite(taxRate) || taxRate < 0 || taxRate > 100) {
            throw new Error(`INVALID_INVOICE_TAX: نوع أو نسبة الضريبة في البند رقم (${i + 1}) غير صالحة.`);
          }
        }

        let lineT2Amount = 0;
        lineTaxes
          .filter((tx: any) => tx.taxType === 'T2')
          .forEach((tx: any) => {
            lineT2Amount = round2(lineT2Amount + round2(netTotal * (Number(tx.rate || 0) / 100)));
          });

        let lineVatSum = 0;
        let lineWhtSum = 0;

        const computedTaxes = lineTaxes.map((tx: any) => {
          const rate = Number(tx.rate || 0);
          let amt = 0;
          if (tx.taxType === 'T2') {
            amt = round2(netTotal * (rate / 100));
          } else if (tx.taxType === 'T1') {
            const vatBase = round2(netTotal + lineT2Amount);
            amt = round2(vatBase * (rate / 100));
          } else if (tx.taxType === 'T4') {
            amt = round2(netTotal * (rate / 100));
          } else {
            amt = round2(netTotal * (rate / 100));
          }

          if (tx.taxType === 'T4') {
            lineWhtSum = round2(lineWhtSum + amt);
            totalWhtForm41 = round2(totalWhtForm41 + amt);
          } else {
            lineVatSum = round2(lineVatSum + amt);
            totalVatAndTableTax = round2(totalVatAndTableTax + amt);
          }

          return {
            taxType: tx.taxType,
            subType: tx.subType || (tx.taxType === 'T4' ? 'W001' : 'V009'),
            rate,
            amount: amt,
            ledgerAccountCode: tx.taxType === 'T4' ? (invoiceType === 'SALES' ? '1106' : '2104') : (invoiceType === 'SALES' ? '2102' : '1203')
          };
        });

        const lineTotal = round2(netTotal + lineVatSum - lineWhtSum);

        totalSalesAmount = round2(totalSalesAmount + salesTotal);
        totalDiscountAmount = round2(totalDiscountAmount + discountAmount);
        netSubtotal = round2(netSubtotal + netTotal);

        const etaItemCode = String(prodRow?.eta_item_code || it.itemCode || '').trim();
        const etaCodeType = String(prodRow?.eta_code_type || it.codeType || 'EGS').trim().toUpperCase();
        const etaUnitType = String(prodRow?.eta_unit_type || it.unitType || 'EA').trim().toUpperCase();
        const lineDescription = String(prodRow?.name_ar || it.name || '').trim();
        if (!etaItemCode || !lineDescription || !['EGS', 'GS1'].includes(etaCodeType) || !etaUnitType) {
          throw new Error(`ETA_ITEM_DATA_REQUIRED: يلزم وصف وكود صنف ضريبي ووحدة معتمدة للبند رقم (${i + 1}).`);
        }
        processedLines.push({
          lineNumber: i + 1,
          productId: prodRow?.id || it.productId || null,
          sku: prodRow?.sku || it.sku || etaItemCode,
          description: lineDescription,
          etaCodeType,
          etaItemCode,
          etaUnitType,
          qty,
          unitPrice,
          salesTotal,
          discountRate: discRate,
          discountAmount,
          netTotal,
          lineVatSum,
          lineWhtSum,
          lineTotal,
          computedTaxes
        });
      }

      const finalTotalAmount = round2(netSubtotal + totalVatAndTableTax - totalWhtForm41);

      const settlementAccount =
        paymentStatus === 'PAID'
          ? paymentAccountCode
          : invoiceType === 'SALES'
          ? '1103'
          : '2101';

      const journalLines: JournalLineInput[] = [];
      if (invoiceType === 'SALES') {
        journalLines.push({
          accountCode: settlementAccount,
          note: `استحقاق/تحصيل فاتورة مبيعات #${invNum} (${partnerName})`,
          debit: finalTotalAmount,
          credit: 0
        });
        if (totalWhtForm41 > 0) {
          journalLines.push({
            accountCode: '1106',
            note: `ضريبة خصم وتحصيل مستقطعة من العميل كأصل ضريبي (نموذج 41) على الفاتورة #${invNum}`,
            debit: totalWhtForm41,
            credit: 0
          });
        }
        journalLines.push({
          accountCode: '4101',
          note: `صافي إيرادات مبيعات الفاتورة #${invNum}`,
          debit: 0,
          credit: netSubtotal
        });
        if (totalVatAndTableTax > 0) {
          journalLines.push({
            accountCode: '2102',
            note: `ضريبة القيمة المضافة المستحقة (ETA T1/T2) للفاتورة #${invNum}`,
            debit: 0,
            credit: totalVatAndTableTax
          });
        }
        if (totalCogs > 0) {
          journalLines.push(
            {
              accountCode: '5101',
              note: `تكلفة البضاعة المباعة لفاتورة المبيعات #${invNum}`,
              debit: totalCogs,
              credit: 0
            },
            {
              accountCode: '1104',
              note: `تخفيض المخزون بالبضاعة المنصرفة للفاتورة #${invNum}`,
              debit: 0,
              credit: totalCogs
            }
          );
        }
      } else {
        journalLines.push({
          accountCode: '1104',
          note: `توريد مخزني بموجب فاتورة مشتريات #${invNum}`,
          debit: netSubtotal,
          credit: 0
        });
        if (totalVatAndTableTax > 0) {
          journalLines.push({
            accountCode: '1203',
            note: `ضريبة القيمة المضافة على المدخلات والمشتريات #${invNum}`,
            debit: totalVatAndTableTax,
            credit: 0
          });
        }
        journalLines.push({
          accountCode: settlementAccount,
          note: `صافي المستحق للمورد (${partnerName}) عن فاتورة #${invNum}`,
          debit: 0,
          credit: finalTotalAmount
        });
        if (totalWhtForm41 > 0) {
          journalLines.push({
            accountCode: '2104',
            note: `استقطاع ضريبة الخصم والتحصيل من المنبع (نموذج 41) لحساب مصلحة الضرائب #${invNum}`,
            debit: 0,
            credit: totalWhtForm41
          });
        }
      }

      const journalResult = await recordAndPostJournalEntry(client, {
        companyId: tenantCompanyId,
        branchId: targetBranchId,
        userId: user.userId,
        entryNumber: `JE-${invNum}`,
        entryDate: effectiveInvoiceDate,
        sourceModule: invoiceType === 'SALES' ? 'SALES_INVOICE' : 'PURCHASE_INVOICE',
        sourceReference: invNum,
        description: `قيد آلي لفاتورة ${invoiceType === 'SALES' ? 'مبيعات' : 'مشتريات'} متعددة البنود والضرائب #${invNum}`,
        lines: journalLines
      });

      if (partnerId && paymentStatus === 'CREDIT') {
        const balanceDelta = invoiceType === 'SALES' ? finalTotalAmount : -finalTotalAmount;
        const partnerUpdate = await client.query(
          `UPDATE partners SET current_balance = ROUND(current_balance + $1, 2) WHERE id = $2 AND company_id = $3`,
          [balanceDelta, partnerId, tenantCompanyId]
        );
        if (partnerUpdate.rowCount === 0) throw new Error('PARTNER_BALANCE_UPDATE_FAILED: تعذر تحديث رصيد الشريك المرتبط بالفاتورة.');
      }

      const etaDoc = invoiceType === 'SALES' ? buildOfficialEtaDocument({
        companyName: compRow.name_ar,
        companyTaxId,
        activityCode: compRow.taxpayer_activity_code,
        branchCode: etaBranchId,
        partnerName,
        partnerTaxId,
        invoiceNumber: invNum,
        documentType: etaDocumentType,
        referenceUuid: referenceInvoiceUuid,
        issuer: {
          id: companyTaxId,
          name: compRow.name_ar,
          branchId: etaBranchId,
          country: compRow.country_code || 'EG',
          governate: compRow.governorate,
          regionCity: compRow.region_city,
          street: compRow.street,
          buildingNumber: compRow.building_number
        },
        receiver: {
          type: partnerRow.eta_receiver_type || 'B',
          id: partnerTaxId,
          name: partnerName,
          country: partnerRow.country_code || 'EG',
          governate: partnerRow.governorate,
          regionCity: partnerRow.region_city,
          street: partnerRow.street,
          buildingNumber: partnerRow.building_number
        },
        lines: processedLines.map((pl) => ({
          sku: pl.sku,
          name: pl.description,
          codeType: pl.etaCodeType,
          itemCode: pl.etaItemCode,
          unitType: pl.etaUnitType,
          qty: pl.qty,
          unitPrice: pl.unitPrice,
          discountPct: pl.discountRate,
          taxes: pl.computedTaxes.map((ct: any) => ({
            taxType: ct.taxType,
            subType: ct.subType,
            rate: ct.rate
          }))
        }))
      }) : null;
      const etaDigest = etaDoc ? computeEtaSha256Digest(etaDoc) : null;

      const invRes = await client.query(
        `INSERT INTO invoices
         (company_id, branch_id, invoice_number, invoice_type, eta_document_type, reference_invoice_uuid,
          invoice_date, partner_id, total_sales_amount, discount_amount, subtotal, tax_amount, wht_tax_amount, total_amount,
          payment_status, einvoice_status, canonical_hash, journal_entry_id, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,'PENDING',$16,$17,$18)
         RETURNING id`,
        [
          tenantCompanyId,
          targetBranchId,
          invNum,
          invoiceType,
          etaDocumentType,
          referenceInvoiceUuid || null,
          effectiveInvoiceDate,
          partnerId || null,
          totalSalesAmount,
          totalDiscountAmount,
          netSubtotal,
          totalVatAndTableTax,
          totalWhtForm41,
          finalTotalAmount,
          paymentStatus,
          etaDigest?.sha256HashHex || null,
          journalResult.journalEntryId,
          user.userId
        ]
      );
      const invoiceId = invRes.rows[0].id;

      for (const pl of processedLines) {
        const lineInsert = await client.query(
          `INSERT INTO invoice_lines
           (invoice_id, product_id, line_number, item_description, eta_code_type, eta_item_code, eta_unit_type,
            quantity, unit_price, sales_total, discount_rate, discount_amount, net_total, line_tax_total, line_wht_total, line_total)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
           RETURNING id`,
          [
            invoiceId,
            pl.productId,
            pl.lineNumber,
            pl.description,
            pl.etaCodeType,
            pl.etaItemCode,
            pl.etaUnitType,
            pl.qty,
            pl.unitPrice,
            pl.salesTotal,
            pl.discountRate,
            pl.discountAmount,
            pl.netTotal,
            pl.lineVatSum,
            pl.lineWhtSum,
            pl.lineTotal
          ]
        );
        const invoiceLineId = lineInsert.rows[0].id;

        for (const tx of pl.computedTaxes) {
          await client.query(
            `INSERT INTO invoice_line_taxes
             (invoice_line_id, tax_type, sub_type, tax_rate, tax_amount, ledger_account_code)
             VALUES ($1,$2,$3,$4,$5,$6)`,
            [invoiceLineId, tx.taxType, tx.subType, tx.rate, tx.amount, tx.ledgerAccountCode]
          );
        }
      }

      await writeAuditLog(client, {
        companyId: tenantCompanyId,
        branchId: targetBranchId,
        userId: user.userId,
        userName: user.fullName || user.roleCode,
        roleName: user.roleCode,
        actionType: 'CREATE_MULTITAX_INVOICE',
        moduleName: 'المبيعات والفوترة الضريبية ETA',
        entityReference: invNum,
        details: `إصدار فاتورة متعددة الضرائب (${invNum}) بصافي ${netSubtotal} وضرائب مقربة لكل سطر ${totalVatAndTableTax} وخصم منبع ${totalWhtForm41} وتكلفة مخزون ${totalCogs} وترحيل القيد (${journalResult.entryNumber})`
      });

      return {
        invoiceId,
        invoiceNumber: invNum,
        invoiceDate: effectiveInvoiceDate,
        companyScope: tenantCompanyId,
        journalEntry: journalResult,
        totals: {
          totalSalesAmount,
          totalDiscountAmount,
          netSubtotal,
          totalVatAndTableTax,
          totalWhtForm41,
          totalCogs,
          finalTotalAmount
        },
        etaCompliance: {
          status: invoiceType === 'SALES' ? 'DRAFT_PREVIEW_ONLY' : 'SUPPLIER_DOCUMENT_REQUIRED',
          canonicalHashSha256: etaDigest?.sha256HashHex || null,
          etaDocumentPreview: etaDoc
        }
      };
    });

    res.status(201).json(responsePayload);
  } catch (err: any) {
    const isNotFound = String(err.message || '').includes('PARTNER_NOT_FOUND') || String(err.message || '').includes('NOT_FOUND');
    const requestId = (res.locals as any)?.requestId || undefined;
    res.status(isNotFound ? 404 : 422).json({
      code: isNotFound ? 'PARTNER_NOT_FOUND' : 'UNPROCESSABLE_ENTITY',
      field: isNotFound ? 'partnerId' : null,
      error: err.message,
      message: err.message,
      requestId
    });
  }
};

export const postBalancedJournalEntry = postJournalEntry;
export const createSalesOrPurchaseInvoice = createMultiTaxInvoiceWithJournal;

export const getChartOfAccounts = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  try {
    const result = await queryWithTenant(
      companyId,
      `SELECT id, account_code, name_ar, account_type, level, normal_balance,
              is_postable, current_debit, current_credit,
              ROUND(current_debit - current_credit, 2) AS net_balance
       FROM chart_of_accounts
       WHERE company_id = $1
       ORDER BY account_code ASC`,
      [companyId]
    );
    res.json({ accounts: result.rows, total: result.rowCount });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
};


export const listFinancialPeriods = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  try {
    const result = await queryWithTenant(
      companyId,
      `SELECT fp.id, fp.period_key, fp.period_year, fp.period_month,
              fp.start_date, fp.end_date, fp.status, fp.locked_at,
              fp.lock_reason, u.full_name AS locked_by_name
       FROM financial_periods fp
       LEFT JOIN users u ON u.id = fp.locked_by
       WHERE fp.company_id = $1
       ORDER BY fp.period_year ASC, fp.period_month ASC`,
      [companyId]
    );
    res.json({
      companyScope: companyId,
      periods: result.rows
    });
  } catch (err: any) {
    res.status(500).json({ error: 'تعذر جلب الفترات المالية: ' + err.message });
  }
};

export const lockFinancialPeriod = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const { periodKey, reason } = req.body || {};
  if (!periodKey || !/^\d{4}-\d{2}$/.test(String(periodKey))) {
    return res.status(400).json({ code: 'INVALID_PERIOD_KEY', error: 'صيغة الفترة المالية غير صالحة؛ استخدم YYYY-MM (مثال: 2026-10)' });
  }
  try {
    const updated = await withTenantTransaction(companyId, async client => {
      const res = await client.query(
        `UPDATE financial_periods
         SET status = 'LOCKED', locked_at = NOW(), locked_by = $1,
             lock_reason = $2, updated_at = NOW()
         WHERE company_id = $3 AND period_key = $4
         RETURNING id, period_key, status, locked_at, lock_reason`,
        [user.userId, reason || 'إقفال شهري رقابي معتمد يمنع أي تعديل أو ترحيل بأثر رجعي', companyId, periodKey]
      );
      if (res.rowCount === 0) {
        const [yStr, mStr] = periodKey.split('-');
        const y = parseInt(yStr, 10);
        const m = parseInt(mStr, 10);
        const sDate = `${periodKey}-01`;
        const ins = await client.query(
          `INSERT INTO financial_periods (company_id, period_year, period_month, period_key, start_date, end_date, status, locked_at, locked_by, lock_reason)
           VALUES ($1, $2, $3, $4, $5::date, ($5::date + INTERVAL '1 month - 1 day')::date, 'LOCKED', NOW(), $6, $7)
           RETURNING id, period_key, status, locked_at, lock_reason`,
          [companyId, y, m, periodKey, sDate, user.userId, reason || 'إقفال شهري رقابي معتمد']
        );
        return ins.rows[0];
      }
      return res.rows[0];
    });

    await writeAuditLog(companyId, {
      companyId,
      userId: typeof user.userId === 'string' ? user.userId : undefined,
      userName: user.fullName || user.roleCode,
      roleName: user.roleCode,
      actionType: 'LOCK_FINANCIAL_PERIOD',
      moduleName: 'المحاسبة والإقفالات',
      entityReference: periodKey,
      details: `إقفال الفترة المالية (${periodKey}) ومنع الترحيل الرجعي نهائياً.`
    });

    res.json({
      success: true,
      message: `تم بنجاح إقفال الفترة المالية (${periodKey}) سيرفر-سايد وتفعيل قفل الرقابة ومنع أي ترحيل بأثر رجعي.`,
      period: updated
    });
  } catch (err: any) {
    res.status(500).json({ error: 'تعذر إقفال الفترة المالية: ' + err.message });
  }
};

export const unlockFinancialPeriod = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  if (user.roleCode !== 'ADMIN' && user.roleCode !== 'OWNER' && user.roleCode !== 'CFO') {
    return res.status(403).json({ error: 'إعادة فتح فترة مالية مقفلة يتطلب صلاحية المدير المالي (CFO)، مدير النظام، أو المالك حصراً.' });
  }
  const { periodKey, reason } = req.body || {};
  if (!periodKey || !reason) {
    return res.status(400).json({ error: 'يلزم تحديد الفترة المالية وسبب إعادة الفتح الرقابي المعتمد.' });
  }
  try {
    const updated = await withTenantTransaction(companyId, async client => {
      const res = await client.query(
        `UPDATE financial_periods
         SET status = 'OPEN', locked_at = NULL, locked_by = NULL,
             lock_reason = NULL, updated_at = NOW()
         WHERE company_id = $1 AND period_key = $2
         RETURNING id, period_key, status`,
        [companyId, periodKey]
      );
      if (res.rowCount === 0) throw new Error('الفترة المالية غير موجودة.');
      return res.rows[0];
    });

    await writeAuditLog(companyId, {
      companyId,
      userId: typeof user.userId === 'string' ? user.userId : undefined,
      userName: user.fullName || user.roleCode,
      roleName: user.roleCode,
      actionType: 'UNLOCK_FINANCIAL_PERIOD',
      moduleName: 'المحاسبة والإقفالات',
      entityReference: periodKey,
      details: `إعادة فتح طارئة للفترة المالية (${periodKey}). السبب: ${reason}`
    });

    res.json({
      success: true,
      message: `تمت إعادة فتح الفترة المالية (${periodKey}) رقابياً.`,
      period: updated
    });
  } catch (err: any) {
    res.status(500).json({ error: 'تعذر فتح الفترة المالية: ' + err.message });
  }
};
