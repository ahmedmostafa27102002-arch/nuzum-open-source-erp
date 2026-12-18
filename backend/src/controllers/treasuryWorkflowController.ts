import { Request, Response } from 'express';
import { queryWithTenant, withTenantTransaction, writeAuditLog } from '../config/db';
import { recordAndPostJournalEntry, round2 } from '../services/ledgerService';
import { isValidUuid } from '../middleware/rbac';

export const listChequesPortfolio = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  try {
    const entries = await queryWithTenant(
      companyId,
      `SELECT id, entry_number, entry_date, source_reference AS cheque_code, description, total_debit AS amount, status
       FROM journal_entries
       WHERE company_id = $1 AND source_module = 'TREASURY_CHEQUES'
       ORDER BY entry_date DESC, created_at DESC`,
      [companyId]
    );
    res.json({
      companyScope: companyId,
      chequesCount: entries.rowCount,
      cheques: entries.rows
    });
  } catch (err: any) {
    const status = err.statusCode || (err.message?.includes('CHEQUE_ALREADY_PROCESSED') ? 409 : 500);
    res.status(status).json({ code: err.code || 'CHEQUE_ERROR', error: err.message, message: err.message });
  }
};

export const clearChequeAndPostJournal = async (req: Request, res: Response) => {
  const {
    chequeCode,
    checkNumber,
    check_number,
    chequeNumber,
    cheque_number,
    code: bodyCode,
    idempotencyKey,
    idempotency_key,
    chequeType = 'INCOMING',
    partnerName = 'شريك تجاري',
    amount = 0,
    branchId
  } = req.body;

  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const targetBranchId = branchId || user.branchId;
  const amt = round2(amount);

  if (amt <= 0) {
    return res.status(400).json({ error: 'قيمة الشيك يجب أن تكون أكبر من صفر', message: 'قيمة الشيك يجب أن تكون أكبر من صفر' });
  }

  // Resolve effective unique cheque identifier and idempotency anchor
  const rawChequeNumber = (checkNumber || check_number || chequeNumber || cheque_number || chequeCode || bodyCode)?.toString().trim();
  const rawIdempotencyKey = (idempotencyKey || idempotency_key || req.headers['x-idempotency-key'] || req.headers['idempotency-key'])?.toString().trim();

  // If both or either is present, establish deterministic uniqueness key
  const code = rawChequeNumber || (rawIdempotencyKey ? `CHQ-${rawIdempotencyKey}` : `CHQ-${Date.now().toString().slice(-5)}`);

  try {
    const result = await withTenantTransaction(companyId, async (client) => {
      const isIncoming = chequeType === 'INCOMING';

      // 1. Transactional advisory locks on cheque code and idempotency key
      await client.query(
        'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [`${companyId}:TREASURY_CHEQUE:${code}`]
      );
      if (rawIdempotencyKey && rawIdempotencyKey !== code) {
        await client.query(
          'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
          [`${companyId}:TREASURY_IDEM:${rawIdempotencyKey}`]
        );
      }

      // 2. Comprehensive check for already processed cheque or idempotency key in journal entries
      const existingJe = await client.query(
        `SELECT id, entry_number, total_debit, created_at 
         FROM journal_entries
         WHERE company_id = $1 
           AND source_module = 'TREASURY_CHEQUES'
           AND (
             source_reference = $2
             OR ($3::text IS NOT NULL AND source_reference = $3)
             OR ($4::text IS NOT NULL AND source_reference = $4)
             OR description LIKE '%' || $2 || '%'
             OR ($3::text IS NOT NULL AND description LIKE '%' || $3 || '%')
             OR ($4::text IS NOT NULL AND description LIKE '%' || $4 || '%')
           )
         LIMIT 1`,
        [companyId, code, rawChequeNumber || null, rawIdempotencyKey || null]
      );

      if (existingJe.rows.length > 0) {
        const jeFound = existingJe.rows[0];
        const err: any = new Error(`DUPLICATE_OPERATION: الشيك رقم (${rawChequeNumber || code}) تم ترحيل قيده مسبقاً برقم (${jeFound.entry_number}).`);
        err.statusCode = 409;
        err.code = 'DUPLICATE_OPERATION';
        err.duplicate = true;
        err.entryNumber = jeFound.entry_number;
        err.journalEntryId = jeFound.id;
        throw err;
      }

      const entryNumber = `JE-CHQ-${Date.now().toString().slice(-6)}`;
      const descIdem = rawIdempotencyKey ? ` [IDEM:${rawIdempotencyKey}]` : '';

      const je = await recordAndPostJournalEntry(client, {
        companyId,
        branchId: targetBranchId,
        userId: user.userId,
        entryNumber,
        sourceModule: 'TREASURY_CHEQUES',
        sourceReference: code,
        description: isIncoming
          ? `تحصيل شيك وارد بالبنك رقم (${code}) من (${partnerName})${descIdem}`
          : `صرف شيك صادر من البنك رقم (${code}) للمستفيد (${partnerName})${descIdem}`,
        lines: isIncoming
          ? [
              { accountCode: '1102', debit: amt, credit: 0, note: `إيداع وتحصيل شيك وارد (${code})` },
              { accountCode: '1103', debit: 0, credit: amt, note: `تخفيض مديونية العميل (${partnerName})` }
            ]
          : [
              { accountCode: '2101', debit: amt, credit: 0, note: `سداد مستحقات المورد (${partnerName})` },
              { accountCode: '1102', debit: 0, credit: amt, note: `خصم شيك صادر من البنك (${code})` }
            ]
      });

      // مزامنة الدفتر المساعد للشركاء مع قيد الأستاذ العام (Subledger Sync)
      const rawPartnerId = req.body?.partnerId || req.body?.partner_id;
      const cleanPartnerName = String(partnerName || '').trim();

      if (isIncoming) {
        // تخفيض ذمم العملاء (Customer Receivable Subledger)
        let resolvedCustomerId: string | null = null;
        if (rawPartnerId && isValidUuid(String(rawPartnerId))) {
          const pExists = await client.query('SELECT id FROM partners WHERE id = $1 AND company_id = $2', [rawPartnerId, companyId]);
          if (pExists.rowCount && pExists.rowCount > 0) resolvedCustomerId = String(rawPartnerId).trim();
        }
        if (!resolvedCustomerId && cleanPartnerName) {
          const pByName = await client.query(
            `SELECT id FROM partners WHERE company_id = $1 AND partner_type = 'CUSTOMER' AND LOWER(name_ar) = LOWER($2) LIMIT 1`,
            [companyId, cleanPartnerName]
          );
          if (pByName.rowCount && pByName.rowCount > 0) resolvedCustomerId = pByName.rows[0].id;
        }

        if (resolvedCustomerId) {
          await client.query(
            `UPDATE partners SET current_balance = current_balance - $1 WHERE id = $2 AND company_id = $3`,
            [amt, resolvedCustomerId, companyId]
          );
        } else if (cleanPartnerName) {
          // تسجيل العميل في دفتر الأستاذ المساعد للعملاء وقيد الشيك في حسابه
          const newCode = `CUST-${Date.now().toString().slice(-5)}`;
          await client.query(
            `INSERT INTO partners (company_id, partner_type, code, name_ar, current_balance)
             VALUES ($1, 'CUSTOMER', $2, $3, $4)
             ON CONFLICT (company_id, code) DO UPDATE SET current_balance = partners.current_balance - EXCLUDED.current_balance`,
            [companyId, newCode, cleanPartnerName, -amt]
          );
        } else {
          // خصم من العميل الافتراضي الرئيسي لمنع أي انحراف دفتري بين الأستاذ العام والمساعد
          await client.query(
            `UPDATE partners SET current_balance = current_balance - $1
             WHERE company_id = $2 AND code = 'CUST-101'`,
            [amt, companyId]
          );
        }
      } else {
        // سداد لمورد (Supplier Payable Subledger)
        let resolvedSupplierId: string | null = null;
        if (rawPartnerId && isValidUuid(String(rawPartnerId))) {
          const pExists = await client.query('SELECT id FROM partners WHERE id = $1 AND company_id = $2', [rawPartnerId, companyId]);
          if (pExists.rowCount && pExists.rowCount > 0) resolvedSupplierId = String(rawPartnerId).trim();
        }
        if (!resolvedSupplierId && cleanPartnerName) {
          const pByName = await client.query(
            `SELECT id FROM partners WHERE company_id = $1 AND partner_type = 'SUPPLIER' AND LOWER(name_ar) = LOWER($2) LIMIT 1`,
            [companyId, cleanPartnerName]
          );
          if (pByName.rowCount && pByName.rowCount > 0) resolvedSupplierId = pByName.rows[0].id;
        }

        if (resolvedSupplierId) {
          await client.query(
            `UPDATE partners SET current_balance = current_balance - $1 WHERE id = $2 AND company_id = $3`,
            [amt, resolvedSupplierId, companyId]
          );
        } else if (cleanPartnerName) {
          const newCode = `SUPP-${Date.now().toString().slice(-5)}`;
          await client.query(
            `INSERT INTO partners (company_id, partner_type, code, name_ar, current_balance)
             VALUES ($1, 'SUPPLIER', $2, $3, $4)
             ON CONFLICT (company_id, code) DO UPDATE SET current_balance = partners.current_balance - EXCLUDED.current_balance`,
            [companyId, newCode, cleanPartnerName, -amt]
          );
        } else {
          await client.query(
            `UPDATE partners SET current_balance = current_balance - $1
             WHERE company_id = $2 AND code = 'SUPP-201'`,
            [amt, companyId]
          );
        }
      }

      await writeAuditLog(client, {
        companyId,
        branchId: targetBranchId,
        userId: user.userId,
        userName: user.fullName || 'أمين الخزينة / المحاسب',
        roleName: user.roleCode,
        actionType: 'CHEQUE_CLEARED',
        moduleName: 'الخزينة والشيكات',
        entityReference: code,
        details: `تحصيل/صرف شيك بنكي (${code}) بقيمة ${amt} وتوليد القيد المتوازن (${je.entryNumber})${descIdem}`
      });

      return je;
    });

    res.status(201).json({
      message: 'تم تحصيل/صرف الشيك وترحيل القيد البنكي المتوازن بنجاح',
      entryNumber: result.entryNumber,
      amount: amt,
      journalEntry: result
    });
  } catch (err: any) {
    const isDup = err.statusCode === 409 || err.message?.includes('CHEQUE_ALREADY_PROCESSED') || err.message?.includes('DUPLICATE_OPERATION');
    const status = err.statusCode || (isDup ? 409 : 500);
    res.status(status).json({
      code: err.code || (isDup ? 'DUPLICATE_OPERATION' : 'CHEQUE_ERROR'),
      error: err.message,
      message: err.message,
      duplicate: isDup ? true : undefined,
      entryNumber: err.entryNumber,
      journalEntryId: err.journalEntryId
    });
  }
};

export const approveManagementRequest = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const { requestId, requestType = 'EXPENSE_APPROVAL', amount = 0 } = req.body;

  try {
    await withTenantTransaction(companyId, async (client) => {
      await writeAuditLog(client, {
        companyId,
        branchId: user.branchId,
        userId: user.userId,
        userName: user.fullName || 'مدير الاعتمادات',
        roleName: user.roleCode,
        actionType: 'WORKFLOW_APPROVED',
        moduleName: 'دورة الاعتمادات الإدارية (Maker-Checker)',
        entityReference: requestId || 'WF-REQ',
        details: `اعتماد طلب إداري (${requestType}) بقيمة ${amount}`
      });
    });
    res.json({ status: 'APPROVED', requestId, approvedBy: user.fullName || user.roleCode });
  } catch (err: any) {
    const status = err.statusCode || (err.message?.includes('CHEQUE_ALREADY_PROCESSED') ? 409 : 500);
    res.status(status).json({ code: err.code || 'CHEQUE_ERROR', error: err.message, message: err.message });
  }
};

export const exportCompanySnapshot = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  try {
    const [company, branches, accounts, products] = await Promise.all([
      queryWithTenant(companyId, 'SELECT * FROM companies WHERE id = $1', [companyId]),
      queryWithTenant(companyId, 'SELECT * FROM branches WHERE company_id = $1', [companyId]),
      queryWithTenant(companyId, 'SELECT * FROM chart_of_accounts WHERE company_id = $1 ORDER BY account_code ASC', [companyId]),
      queryWithTenant(companyId, 'SELECT * FROM products WHERE company_id = $1 ORDER BY sku ASC', [companyId])
    ]);
    res.json({
      exportedAt: new Date().toISOString(),
      company: company.rows[0],
      branches: branches.rows,
      accounts: accounts.rows,
      products: products.rows
    });
  } catch (err: any) {
    const status = err.statusCode || (err.message?.includes('CHEQUE_ALREADY_PROCESSED') ? 409 : 500);
    res.status(status).json({ code: err.code || 'CHEQUE_ERROR', error: err.message, message: err.message });
  }
};
