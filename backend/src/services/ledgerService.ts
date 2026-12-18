import { PoolClient } from 'pg';
import { queryWithTenant } from '../config/db';
import { round2 } from './etaTaxService';
export { round2 };

export interface JournalLineInput {
  accountCode: string;
  note?: string;
  description?: string;
  debit: number;
  credit: number;
}

function isValidIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

export async function assertPeriodNotLocked(clientOrPool: any, companyId: string, targetDate?: string | Date | null) {
  const dateStr = String(targetDate instanceof Date ? targetDate.toISOString() : targetDate || new Date().toISOString()).slice(0, 10);
  if (!dateStr || dateStr.length < 10) return;
  const res = await clientOrPool.query(
    `SELECT period_key, status, lock_reason
     FROM financial_periods
     WHERE company_id = $1 AND status IN ('LOCKED', 'CLOSED')
       AND $2::date BETWEEN start_date AND end_date
     LIMIT 1`,
    [companyId, dateStr]
  );
  if (res.rows[0]) {
    const lp = res.rows[0];
    const statusLabel = lp.status === 'LOCKED' ? 'مقفلة رقابياً (LOCKED)' : 'مغلقة نهائياً (CLOSED)';
    throw new Error(
      `FINANCIAL_PERIOD_LOCKED: الفترة المالية (${lp.period_key}) ${statusLabel} لمنع أي ترحيل أو تعديل بأثر رجعي. تاريخ العملية: (${dateStr}). سبب الإقفال: ${lp.lock_reason || 'إقفال دوري معتمد'}.`
    );
  }
}

export function parseFiscalDateRange(value: any) {
  const range = String(value ?? '').trim();
  const yearMatch = range.match(/^(\d{4})$/);
  if (yearMatch) return { startDate: `${yearMatch[1]}-01-01`, endDate: `${yearMatch[1]}-12-31` };

  const rangeMatch = range.match(/^(\d{4}-\d{2}-\d{2})\s*->\s*(\d{4}-\d{2}-\d{2})$/);
  if (rangeMatch && isValidIsoDate(rangeMatch[1]) && isValidIsoDate(rangeMatch[2]) && rangeMatch[1] <= rangeMatch[2]) {
    return { startDate: rangeMatch[1], endDate: rangeMatch[2] };
  }

  throw new Error(`FISCAL_PERIOD_RANGE_INVALID: نطاق الفترة المغلقة (${range || 'فارغ'}) غير صالح؛ استخدم سنة YYYY أو نطاقاً بصيغة YYYY-MM-DD -> YYYY-MM-DD.`);
}

/**
 * خدمة الأستاذ العام والقيود المزدوجة المركزية (Central Double-Entry Ledger Service)
 * مفصولة معمارياً عن طبقة الـ Controllers لمنع الـ Controller-to-Controller Coupling
 * وتفرض توازن القيد (Debit == Credit) بالقرش وفحص وجود الحسابات وقفل الفترات المالية.
 */
export async function recordAndPostJournalEntry(
  client: PoolClient,
  params: {
    companyId: string;
    branchId?: string | null;
    userId: string;
    entryNumber: string;
    entryDate?: string;
    sourceModule: string;
    sourceReference?: string;
    description: string;
    lines: JournalLineInput[];
  }
) {
  if (!Array.isArray(params.lines) || params.lines.length < 2) {
    throw new Error('UNBALANCED_JOURNAL: يجب أن يحتوي القيد المحاسبي على طرفين (سطرين) على الأقل.');
  }

  const normalizedLines = params.lines.map((line) => {
    const debit = Number(line?.debit ?? 0);
    const credit = Number(line?.credit ?? 0);
    if (!line?.accountCode?.trim() || !Number.isFinite(debit) || !Number.isFinite(credit) || debit < 0 || credit < 0) {
      throw new Error('INVALID_JOURNAL_LINE: يجب تحديد حساب صالح ومبالغ مدين ودائن رقمية غير سالبة.');
    }
    const roundedDebit = round2(debit);
    const roundedCredit = round2(credit);
    if (roundedDebit > 0 && roundedCredit > 0) {
      throw new Error('INVALID_JOURNAL_LINE: لا يجوز تسجيل مدين ودائن في السطر المحاسبي نفسه.');
    }
    return { ...line, debit: roundedDebit, credit: roundedCredit };
  });

  const totalDebit = round2(normalizedLines.reduce((s, l) => s + l.debit, 0));
  const totalCredit = round2(normalizedLines.reduce((s, l) => s + l.credit, 0));

  if (!Number.isFinite(totalDebit) || !Number.isFinite(totalCredit) || Math.abs(totalDebit - totalCredit) >= 0.01 || totalDebit <= 0) {
    throw new Error(
      `UNBALANCED_JOURNAL: رفض الترحيل المحاسبي! إجمالي المدين (${totalDebit}) لا يساوي إجمالي الدائن (${totalCredit}).`
    );
  }

  // 1. Check Server-Side Financial Period Locking (v4.0 Enterprise Control)
  await assertPeriodNotLocked(client, params.companyId, params.entryDate);

  const closedRes = await client.query(
    `SELECT period_name, date_range,
            COALESCE($2::date, CURRENT_DATE)::text AS entry_date
     FROM fiscal_period_closings
     WHERE company_id = $1 AND status = 'CLOSED_LOCKED'`,
    [params.companyId, params.entryDate || null]
  );
  for (const period of closedRes.rows) {
    const entryDate = String(period.entry_date || params.entryDate || '').slice(0, 10);
    if (!isValidIsoDate(entryDate)) {
      throw new Error('FISCAL_PERIOD_DATE_INVALID: تعذر تحديد تاريخ القيد للتحقق من قفل الفترة المالية.');
    }
    const { startDate, endDate } = parseFiscalDateRange(period.date_range);
    if (entryDate >= startDate && entryDate <= endDate) {
      throw new Error(`FISCAL_PERIOD_LOCKED: لا يمكن ترحيل قيود بتاريخ (${entryDate}) لأن الفترة المالية (${period.period_name}) مغلقة.`);
    }
  }

  // -------------------------------------------------------------
  // Architectural Guard: Control Account Subledger Parity Guard (P0)
  // Protects Accounts Receivable 1103, Accounts Payable 2101, Inventory 1104
  // -------------------------------------------------------------
  const CONTROL_ACCOUNTS = ['1103', '2101', '1104'];
  const controlLines = normalizedLines.filter(l => CONTROL_ACCOUNTS.includes(l.accountCode));

  if (controlLines.length > 0) {
    const isManual = params.sourceModule === 'MANUAL';
    const isOpening = typeof params.sourceModule === 'string' && params.sourceModule.includes('OPENING');

    // 1. Direct manual journal postings on control accounts are strictly blocked (zero bypass)
    if (isManual) {
      throw new Error(
        `CONTROL_ACCOUNT_POSTING_BLOCKED: حسابات المراقبة (${controlLines.map(c => c.accountCode).join(', ')}) محصنة معمارياً ضد القيود اليدوية المباشرة لضمان التطابق التام 100% بين الأستاذ العام والأستاذ المساعد. يجب تسجيل العمليات عبر دورات المستندات الرسمية أو معالج استيراد الأرصدة الافتتاحية المعتمد.`
      );
    }

    // 2. Opening balance entries touching control accounts must have detailed subledger counterpart
    if (isOpening) {
      for (const cl of controlLines) {
        if (cl.accountCode === '1103') {
          const arSubledgerRes = await client.query(
            `SELECT COALESCE(SUM(current_balance), 0)::numeric AS total FROM partners WHERE company_id = $1 AND partner_type = 'CUSTOMER'`,
            [params.companyId]
          );
          const subledgerAr = round2(Number(arSubledgerRes.rows[0]?.total || 0));
          if (subledgerAr <= 0 && cl.debit > 0) {
            throw new Error(
              `OPENING_BALANCE_WITHOUT_SUBLEDGER: لا يمكن ترحيل رصيد افتتاحي لحساب مراقبة العملاء (1103) بمبلغ (${cl.debit}) دون وجود تفاصيل مطابقة في سجل العملاء المساعد.`
            );
          }
        } else if (cl.accountCode === '2101') {
          const apSubledgerRes = await client.query(
            `SELECT COALESCE(SUM(current_balance), 0)::numeric AS total FROM partners WHERE company_id = $1 AND partner_type = 'SUPPLIER'`,
            [params.companyId]
          );
          const subledgerAp = round2(Number(apSubledgerRes.rows[0]?.total || 0));
          if (subledgerAp <= 0 && cl.credit > 0) {
            throw new Error(
              `OPENING_BALANCE_WITHOUT_SUBLEDGER: لا يمكن ترحيل رصيد افتتاحي لحساب مراقبة الموردين (2101) بمبلغ (${cl.credit}) دون وجود تفاصيل مطابقة في سجل الموردين المساعد.`
            );
          }
        } else if (cl.accountCode === '1104') {
          const invSubledgerRes = await client.query(
            `SELECT COALESCE(ROUND(
               (SELECT COALESCE(SUM(current_qty * cost_price), 0) FROM products WHERE company_id = $1)
               +
               (SELECT COALESCE(SUM(vib.current_qty * p.cost_price), 0) 
                FROM van_inventory_balances vib 
                JOIN products p ON p.id = vib.product_id 
                WHERE vib.company_id = $1), 2), 0)::numeric AS total`,
            [params.companyId]
          );
          const subledgerInv = round2(Number(invSubledgerRes.rows[0]?.total || 0));
          if (subledgerInv <= 0 && cl.debit > 0) {
            throw new Error(
              `OPENING_BALANCE_WITHOUT_SUBLEDGER: لا يمكن ترحيل رصيد افتتاحي لمراقبة المخزون (1104) بمبلغ (${cl.debit}) دون وجود أصناف ورصيد تفصيلي في سجل المخزون المساعد.`
            );
          }
        }
      }
    }
  }

  const jeRes = await client.query(
    `INSERT INTO journal_entries
     (company_id, branch_id, entry_number, entry_date, source_module, source_reference, description, total_debit, total_credit, status, created_by)
     VALUES ($1, $2, $3, COALESCE($4::date, CURRENT_DATE), $5, $6, $7, $8, $9, 'POSTED', $10)
     RETURNING id, entry_number`,
    [
      params.companyId,
      params.branchId,
      params.entryNumber,
      params.entryDate || null,
      params.sourceModule,
      params.sourceReference || null,
      params.description,
      totalDebit,
      totalCredit,
      params.userId && typeof params.userId === 'string' && params.userId.trim() ? params.userId.trim() : null
    ]
  );

  const journalEntryId = jeRes.rows[0].id;
  let insertedLinesCount = 0;
  const nonZeroLines = normalizedLines.filter(l => l.debit > 0 || l.credit > 0);
  if (nonZeroLines.length > 0) {
    const valueClauses: string[] = [];
    const insertParams: any[] = [journalEntryId, params.companyId];
    for (const line of nonZeroLines) {
      const lineDesc = line.note || line.description || params.description;
      const baseIdx = insertParams.length + 1;
      valueClauses.push(`($1::uuid, $${baseIdx}::text, $${baseIdx + 1}::numeric, $${baseIdx + 2}::numeric, $${baseIdx + 3}::text)`);
      insertParams.push(lineDesc, line.debit, line.credit, line.accountCode);
    }

    const batchInsertLinesSql = `
      INSERT INTO journal_entry_lines (journal_entry_id, description, debit, credit, account_id)
      SELECT v.journal_entry_id, v.description, v.debit, v.credit, coa.id
      FROM (VALUES ${valueClauses.join(', ')}) AS v(journal_entry_id, description, debit, credit, account_code)
      JOIN chart_of_accounts coa ON coa.company_id = $2 AND coa.account_code = v.account_code AND coa.is_postable = TRUE
    `;
    const lineIns = await client.query(batchInsertLinesSql, insertParams);
    if (lineIns.rowCount !== nonZeroLines.length) {
      throw new Error(
        `ACCOUNT_NOT_FOUND_OR_NOT_POSTABLE: بعض الحسابات المحاسبية في القيد غير موجودة أو غير قابلة للترحيل في شجرة حسابات الشركة.`
      );
    }
    insertedLinesCount = lineIns.rowCount;
  }

  // Aggregate account deltas and sort by account_code ASC
  // Canonical lock ordering eliminates PostgreSQL transaction deadlocks and minimizes lock duration
  const accountDeltas = new Map<string, { debit: number; credit: number }>();
  for (const line of normalizedLines) {
    if (line.debit === 0 && line.credit === 0) continue;
    const cur = accountDeltas.get(line.accountCode) || { debit: 0, credit: 0 };
    cur.debit = round2(cur.debit + line.debit);
    cur.credit = round2(cur.credit + line.credit);
    accountDeltas.set(line.accountCode, cur);
  }

  const sortedAccountCodes = Array.from(accountDeltas.keys()).sort();
  const activeAccounts = sortedAccountCodes.filter(accCode => {
    const delta = accountDeltas.get(accCode)!;
    return delta.debit !== 0 || delta.credit !== 0;
  });

  if (activeAccounts.length > 0) {
    const valueClauses: string[] = [];
    const sqlParams: any[] = [params.companyId];
    for (const accCode of activeAccounts) {
      const delta = accountDeltas.get(accCode)!;
      const baseIdx = sqlParams.length + 1;
      valueClauses.push(`($${baseIdx}::text, $${baseIdx + 1}::numeric, $${baseIdx + 2}::numeric)`);
      sqlParams.push(accCode, delta.debit, delta.credit);
    }

    const batchSql = `
      UPDATE chart_of_accounts AS coa
      SET current_debit = ROUND(coa.current_debit + v.debit, 2),
          current_credit = ROUND(coa.current_credit + v.credit, 2)
      FROM (VALUES ${valueClauses.join(', ')}) AS v(account_code, debit, credit)
      WHERE coa.company_id = $1 AND coa.account_code = v.account_code AND coa.is_postable = TRUE
    `;

    const accUpd = await client.query(batchSql, sqlParams);
    if (accUpd.rowCount !== activeAccounts.length) {
      throw new Error(`ACCOUNT_UPDATE_FAILED: تعذر تحديث أرصدة بعض الحسابات المحاسبية.`);
    }
  }

  if (insertedLinesCount < 2) {
    throw new Error('UNBALANCED_JOURNAL: يجب أن يحتوي القيد على سطرين غير صفريين على الأقل.');
  }

  return { id: journalEntryId, journalEntryId, entryNumber: jeRes.rows[0].entry_number, totalDebit, totalCredit };
}

/**
 * عكس قيد محاسبي مرحّل (Immutable Audit-Safe Journal Reversal)
 * يمنع تعديل أو حذف القيود التاريخية، بل ينشئ قيداً عكسياً متوازناً ويحول حالة القيد الأصلي إلى REVERSED
 */
export async function reverseJournalEntry(
  client: PoolClient,
  params: {
    companyId: string;
    branchId?: string | null;
    userId: string;
    originalEntryIdOrNumber: string;
    reason?: string;
  }
) {
  const origRes = await client.query(
    `SELECT * FROM journal_entries
     WHERE company_id = $1 AND (id::text = $2 OR entry_number = $2)
     FOR UPDATE`,
    [params.companyId, params.originalEntryIdOrNumber]
  );

  if (origRes.rowCount === 0) {
    throw new Error(`JOURNAL_NOT_FOUND: القيد المحاسبي (${params.originalEntryIdOrNumber}) غير موجود ضمن بيانات الشركة.`);
  }

  const orig = origRes.rows[0];
  if (orig.status === 'REVERSED') {
    throw new Error(`JOURNAL_ALREADY_REVERSED: تم عكس هذا القيد (${orig.entry_number}) مسبقاً ولا يمكن عكسه مرتين.`);
  }
  if (orig.status !== 'POSTED') {
    throw new Error(`JOURNAL_NOT_POSTED: لا يمكن عكس القيد (${orig.entry_number}) لأنه ليس مرحّلاً.`);
  }

  const linesRes = await client.query(
    `SELECT jel.debit, jel.credit, jel.description, coa.account_code
     FROM journal_entry_lines jel
     JOIN chart_of_accounts coa ON coa.id = jel.account_id
     WHERE jel.journal_entry_id = $1`,
    [orig.id]
  );

  if (linesRes.rowCount === 0) {
    throw new Error(`JOURNAL_LINES_EMPTY: لا توجد سطور تفصيلية لعكس القيد (${orig.entry_number}).`);
  }

  const CONTROL_ACCOUNTS = ['1103', '2101', '1104'];
  const touchedControlAccounts = linesRes.rows
    .map((l: any) => String(l.account_code))
    .filter((code: string) => CONTROL_ACCOUNTS.includes(code));
  if (touchedControlAccounts.length > 0) {
    throw new Error(
      `CONTROL_ACCOUNT_REVERSAL_BLOCKED: لا يجوز عكس قيد مرتبط بحسابات المراقبة (${[...new Set(touchedControlAccounts)].join(', ')}) مباشرة من دفتر اليومية العام لمنع انحراف الأستاذ المساعد؛ استخدم إشعار دائن رسمي أو مستند التسوية العكسي في الوحدة المختصة.`
    );
  }

  const reversalLines: JournalLineInput[] = linesRes.rows.map((l: any) => ({
    accountCode: l.account_code,
    note: `عكس سطر قيد (${orig.entry_number}) - ${params.reason || 'تسوية عكسية معتمدة'}`,
    debit: round2(Number(l.credit || 0)),
    credit: round2(Number(l.debit || 0))
  }));

  const reversalEntryNumber = `JE-REV-${orig.entry_number}-${Date.now().toString().slice(-4)}`;
  const reversedPosted = await recordAndPostJournalEntry(client, {
    companyId: params.companyId,
    branchId: params.branchId || orig.branch_id,
    userId: params.userId,
    entryNumber: reversalEntryNumber,
    sourceModule: 'JOURNAL_REVERSAL',
    sourceReference: orig.entry_number,
    description: `قيد عكسي لإلغاء أثر القيد رقم (${orig.entry_number}) — السبب: ${params.reason || 'مراجعة محاسبية'}`,
    lines: reversalLines
  });

  await client.query(
    `UPDATE journal_entries SET status = 'REVERSED' WHERE id = $1 AND company_id = $2`,
    [orig.id, params.companyId]
  );

  return {
    originalEntryId: orig.id,
    originalEntryNumber: orig.entry_number,
    originalStatus: 'REVERSED',
    reversalJournalEntry: reversedPosted
  };
}

/**
 * مطابقة الأستاذ المساعد مع حسابات المراقبة في الأستاذ العام (Sub-Ledger to GL Control Reconciliation)
 */
export async function reconcileSubledgersWithGl(companyId: string) {
  const [coaRes, jeLinesRes, partnersRes, inventoryRes] = await Promise.all([
    queryWithTenant(
      companyId,
      `SELECT account_code, name_ar, current_debit, current_credit,
              ROUND(current_debit - current_credit, 2) AS net_debit_balance,
              ROUND(current_credit - current_debit, 2) AS net_credit_balance
       FROM chart_of_accounts
       WHERE company_id = $1`,
      [companyId]
    ),
    queryWithTenant(
      companyId,
      `SELECT COALESCE(ROUND(SUM(jel.debit), 2), 0) AS lines_debit,
              COALESCE(ROUND(SUM(jel.credit), 2), 0) AS lines_credit
       FROM journal_entry_lines jel
       JOIN journal_entries je ON je.id = jel.journal_entry_id
       WHERE je.company_id = $1 AND je.status = 'POSTED'`,
      [companyId]
    ),
    queryWithTenant(
      companyId,
      `SELECT partner_type, COALESCE(ROUND(SUM(current_balance), 2), 0) AS total_partner_balance
       FROM partners
       WHERE company_id = $1
       GROUP BY partner_type`,
      [companyId]
    ),
    queryWithTenant(
      companyId,
      `SELECT COALESCE(ROUND(
         (SELECT COALESCE(SUM(current_qty * cost_price), 0) FROM products WHERE company_id = $1)
         +
         (SELECT COALESCE(SUM(vib.current_qty * p.cost_price), 0) 
          FROM van_inventory_balances vib 
          JOIN products p ON p.id = vib.product_id 
          WHERE vib.company_id = $1), 2), 0) AS total_inventory_valuation`,
      [companyId]
    )
  ]);

  const coaTotalDebit = round2(coaRes.rows.reduce((s: number, r: any) => s + Number(r.current_debit || 0), 0));
  const coaTotalCredit = round2(coaRes.rows.reduce((s: number, r: any) => s + Number(r.current_credit || 0), 0));
  const linesDebit = round2(jeLinesRes.rows[0]?.lines_debit || 0);
  const linesCredit = round2(jeLinesRes.rows[0]?.lines_credit || 0);

  const findAcc = (code: string) => coaRes.rows.find((r: any) => r.account_code === code);
  const arGlBalance = round2(findAcc('1103')?.net_debit_balance || 0);
  const apGlBalance = round2(findAcc('2101')?.net_credit_balance || 0);
  const invGlBalance = round2(findAcc('1104')?.net_debit_balance || 0);

  const custSubledger = round2(
    partnersRes.rows.find((r: any) => r.partner_type === 'CUSTOMER')?.total_partner_balance || 0
  );
  const suppSubledger = round2(
    partnersRes.rows.find((r: any) => r.partner_type === 'SUPPLIER')?.total_partner_balance || 0
  );
  const invSubledger = round2(inventoryRes.rows[0]?.total_inventory_valuation || 0);

  return {
    companyScope: companyId,
    checkedAt: new Date().toISOString(),
    generalLedgerIntegrity: {
      coaTotalDebit,
      coaTotalCredit,
      journalLinesTotalDebit: linesDebit,
      journalLinesTotalCredit: linesCredit,
      isTrialBalanceEqual: Math.abs(coaTotalDebit - coaTotalCredit) < 0.01,
      isCoaMatchingJournalLines:
        Math.abs(coaTotalDebit - linesDebit) < 0.01 && Math.abs(coaTotalCredit - linesCredit) < 0.01
    },
    subledgerControlChecks: {
      accountsReceivable1103: {
        glBalance: arGlBalance,
        subledgerCustomersTotal: custSubledger,
        variance: round2(arGlBalance - custSubledger)
      },
      accountsPayable2101: {
        glBalance: apGlBalance,
        subledgerSuppliersTotal: suppSubledger,
        variance: round2(apGlBalance - suppSubledger)
      },
      inventoryValuation1104: {
        glBalance: invGlBalance,
        subledgerProductsValuation: invSubledger,
        variance: round2(invGlBalance - invSubledger)
      }
    }
  };
}
