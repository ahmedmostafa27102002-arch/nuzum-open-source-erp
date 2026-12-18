import { Response } from 'express';
import { AuthRequest } from '../middleware/auth';
import { isValidUuid, requireBranchScope, resolveBranchScope } from '../middleware/rbac';
import { queryWithTenant } from '../config/db';
import { round2 } from '../services/ledgerService';

function isValidDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

/**
 * Nuzum Cloud ERP - Core Financial Computation Engine
 */
export async function computeFinancialStatementsData(
  companyId: string,
  branchId: string | null,
  fromDate: string | null,
  toDate: string | null
) {
  const [accRes, priorPlRes, invRes, whtRes] = await Promise.all([
    branchId || fromDate || toDate
      ? queryWithTenant(
          companyId,
          `SELECT c.account_code,
                  c.name_ar,
                  c.account_type,
                  COALESCE(SUM(jl.debit), 0) AS total_debit,
                  COALESCE(SUM(jl.credit), 0) AS total_credit
           FROM chart_of_accounts c
           LEFT JOIN journal_entries je
             ON je.company_id = c.company_id
            AND je.status = 'POSTED'
            AND ($2::uuid IS NULL OR je.branch_id = $2::uuid)
            AND ($4::date IS NULL OR je.entry_date <= $4::date)
            AND (
              c.account_type NOT IN ('REVENUE', 'EXPENSE')
              OR $3::date IS NULL
              OR je.entry_date >= $3::date
            )
           LEFT JOIN journal_entry_lines jl
             ON jl.journal_entry_id = je.id AND jl.account_id = c.id
           WHERE c.company_id = $1
           GROUP BY c.id, c.account_code, c.name_ar, c.account_type
           ORDER BY c.account_code ASC`,
          [companyId, branchId, fromDate, toDate]
        )
      : queryWithTenant(
          companyId,
          `SELECT account_code, name_ar, account_type, current_debit AS total_debit, current_credit AS total_credit
           FROM chart_of_accounts
           WHERE company_id = $1
           ORDER BY account_code ASC`,
          [companyId]
        ),
    fromDate
      ? queryWithTenant(
          companyId,
          `SELECT COALESCE(SUM(
                    CASE
                      WHEN c.account_type = 'REVENUE' THEN (jl.credit - jl.debit)
                      WHEN c.account_type = 'EXPENSE' THEN (jl.debit - jl.credit) * -1
                      ELSE 0
                    END
                  ), 0) AS prior_net_profit
           FROM journal_entries je
           JOIN journal_entry_lines jl ON jl.journal_entry_id = je.id
           JOIN chart_of_accounts c ON c.id = jl.account_id AND c.company_id = je.company_id
           WHERE je.company_id = $1
             AND je.status = 'POSTED'
             AND ($2::uuid IS NULL OR je.branch_id = $2::uuid)
             AND je.entry_date < $3::date
             AND c.account_type IN ('REVENUE', 'EXPENSE')`,
          [companyId, branchId, fromDate]
        )
      : Promise.resolve({ rows: [{ prior_net_profit: 0 }] }),
    queryWithTenant(
      companyId,
      `SELECT i.invoice_number,
              i.invoice_type,
              COALESCE(p.name_ar, 'عميل مؤسسي') AS partner_name,
              i.invoice_date AS issue_date,
              i.subtotal AS net_amount,
              i.tax_amount AS vat_amount,
              0::numeric(18,2) AS table_tax_amount,
              i.wht_tax_amount AS wht_amount,
              i.total_amount,
              CASE WHEN i.payment_status = 'PAID' THEN 0::numeric
                   ELSE GREATEST(0::numeric, ROUND(i.total_amount - COALESCE((
                     SELECT SUM(a.amount)
                     FROM partner_payment_allocations a
                     JOIN partner_payment_receipts r ON r.id = a.payment_receipt_id AND r.company_id = a.company_id
                     WHERE a.company_id = i.company_id AND a.invoice_id = i.id
                   ), 0), 2))
              END AS balance_due,
              i.payment_status AS payment_type,
              i.einvoice_status AS status
       FROM invoices i
       LEFT JOIN partners p ON p.id = i.partner_id AND p.company_id = i.company_id
       WHERE i.company_id = $1 AND i.einvoice_status != 'CANCELLED'
         AND ($2::uuid IS NULL OR i.branch_id = $2::uuid)
         AND ($3::date IS NULL OR i.invoice_date >= $3::date)
         AND ($4::date IS NULL OR i.invoice_date <= $4::date)
       ORDER BY i.invoice_date DESC`,
      [companyId, branchId, fromDate, toDate]
    ),
    queryWithTenant(
      companyId,
      `SELECT wht_rate, COALESCE(SUM(gross_amount), 0) AS total_gross, COALESCE(SUM(wht_amount), 0) AS total_wht, COUNT(*) AS tx_count
       FROM withholding_tax_records
       WHERE company_id = $1
         AND $2::uuid IS NULL
         AND ($3::date IS NULL OR created_at >= $3::date)
         AND ($4::date IS NULL OR created_at < ($4::date + INTERVAL '1 day'))
       GROUP BY wht_rate
       ORDER BY wht_rate ASC`,
      [companyId, branchId, fromDate, toDate]
    ),
  ]);

  const accounts = accRes.rows;
  const invoices = invRes.rows;

  const findAccNet = (code: string, creditNormal: boolean) => {
    const acc = accounts.find((a: any) => a.account_code === code);
    if (!acc) return 0;
    const d = Number(acc.total_debit || 0);
    const c = Number(acc.total_credit || 0);
    return round2(creditNormal ? c - d : d - c);
  };

  const revenues = accounts.filter((a: any) => a.account_type === 'REVENUE');
  const expenses = accounts.filter((a: any) => a.account_type === 'EXPENSE');
  const assets = accounts.filter((a: any) => a.account_type === 'ASSET');
  const liabilities = accounts.filter((a: any) => a.account_type === 'LIABILITY');
  const equity = accounts.filter((a: any) => a.account_type === 'EQUITY');

  const sumNet = (list: any[], creditNormal: boolean) =>
    round2(
      list.reduce(
        (s, a) =>
          s + (creditNormal ? Number(a.total_credit) - Number(a.total_debit) : Number(a.total_debit) - Number(a.total_credit)),
        0
      )
    );

  const totalRevenue = sumNet(revenues, true);
  const totalExpense = sumNet(expenses, false);
  const netProfit = round2(totalRevenue - totalExpense);

  const totalAssets = sumNet(assets, false);
  const totalLiabilities = sumNet(liabilities, true);
  const priorPeriodProfit = round2(Number(priorPlRes.rows[0]?.prior_net_profit || 0));
  const baseEquity = round2(sumNet(equity, true) + priorPeriodProfit);
  const totalEquityAndLiabilities = round2(totalLiabilities + baseEquity + netProfit);

  const totalTrialDebit = round2(accounts.reduce((s: number, a: any) => s + Number(a.total_debit || 0), 0));
  const totalTrialCredit = round2(accounts.reduce((s: number, a: any) => s + Number(a.total_credit || 0), 0));

  // =========================================================================
  // 1. IAS 7 Statement of Cash Flows (Indirect Method)
  // =========================================================================
  const cashMain = findAccNet('1101', false);
  const cashBank = findAccNet('1102', false);
  const endingCashBalance = round2(cashMain + cashBank);

  const nonCashDepreciation = round2(
    Math.max(findAccNet('5104', false), Math.abs(findAccNet('1202', true)))
  );
  const arBalance = findAccNet('1103', false);
  const inventoryBalance = findAccNet('1104', false);
  const apBalance = findAccNet('2101', true);
  const taxLiabilitiesNet = round2(
    findAccNet('2102', true) + findAccNet('2103', true) + findAccNet('2104', true)
  );

  const workingCapitalAdjustment = round2(apBalance + taxLiabilitiesNet - arBalance - inventoryBalance);
  const netCashFromOperating = round2(netProfit + nonCashDepreciation + workingCapitalAdjustment);

  const fixedAssetsGross = findAccNet('1201', false);
  const netCashFromInvesting = round2(-fixedAssetsGross);

  const capitalAndRetained = round2(findAccNet('3101', true) + findAccNet('3102', true));
  const loansAndFacilities = round2(findAccNet('2201', true));
  const netCashFromFinancing = round2(capitalAndRetained + loansAndFacilities);

  const cashFlowStatement = {
    standard: 'IAS 7 (Indirect Method)',
    operatingActivities: {
      netProfit,
      nonCashDepreciation,
      workingCapitalChanges: {
        accountsReceivableEffect: round2(-arBalance),
        inventoryEffect: round2(-inventoryBalance),
        accountsPayableEffect: apBalance,
        taxPayablesEffect: taxLiabilitiesNet,
        netWorkingCapitalEffect: workingCapitalAdjustment,
      },
      netCashFromOperating,
    },
    investingActivities: {
      capitalExpendituresFixedAssets: round2(-fixedAssetsGross),
      netCashFromInvesting,
    },
    financingActivities: {
      equityAndCapitalContributions: capitalAndRetained,
      borrowingsAndFacilitiesNet: loansAndFacilities,
      netCashFromFinancing,
    },
    endingCashAndEquivalents: endingCashBalance,
    cashBreakdown: {
      treasuryCash1101: cashMain,
      bankAccounts1102: cashBank,
    },
    isReconciledWithLedgerCash: Math.abs(round2(netCashFromOperating + netCashFromInvesting + netCashFromFinancing) - endingCashBalance) < 1.0,
  };

  // =========================================================================
  // 2. Customer (AR) & Supplier (AP) Aging Schedule (0-30, 31-60, 61-90, 90+)
  // =========================================================================
  const ageAsOfMs = toDate ? new Date(`${toDate}T23:59:59.999Z`).getTime() : Date.now();
  const buildAging = (type: 'SALES' | 'PURCHASE') => {
    const buckets = {
      bucket_0_30: 0,
      bucket_31_60: 0,
      bucket_61_90: 0,
      bucket_90_plus: 0,
      totalCreditInvoices: 0,
      itemsCount: 0,
    };
    for (const inv of invoices) {
      if (inv.invoice_type !== type) continue;
      if (inv.payment_type && inv.payment_type !== 'CREDIT' && inv.payment_type !== 'PARTIAL') continue;
      const amt = round2(Number(inv.balance_due ?? inv.total_amount ?? 0));
      if (amt <= 0) continue;
      const issueMs = inv.issue_date ? new Date(inv.issue_date).getTime() : ageAsOfMs;
      const ageDays = Math.max(0, Math.floor((ageAsOfMs - issueMs) / (1000 * 60 * 60 * 24)));
      buckets.itemsCount++;
      buckets.totalCreditInvoices = round2(buckets.totalCreditInvoices + amt);
      if (ageDays <= 30) buckets.bucket_0_30 = round2(buckets.bucket_0_30 + amt);
      else if (ageDays <= 60) buckets.bucket_31_60 = round2(buckets.bucket_31_60 + amt);
      else if (ageDays <= 90) buckets.bucket_61_90 = round2(buckets.bucket_61_90 + amt);
      else buckets.bucket_90_plus = round2(buckets.bucket_90_plus + amt);
    }
    return buckets;
  };

  const agingSchedule = {
    receivablesAgingAR: {
      ...buildAging('SALES'),
      glControlAccount1103: arBalance,
    },
    payablesAgingAP: {
      ...buildAging('PURCHASE'),
      glControlAccount2101: apBalance,
    },
  };

  // =========================================================================
  // 3. Official Tax Return Summary (Egyptian Form 10 VAT & Form 41 WHT)
  // =========================================================================
  let totalSalesBase = 0;
  let totalVatCollectedOutput = 0;
  let totalPurchaseBase = 0;
  let totalVatPaidInput = 0;

  for (const inv of invoices) {
    const base = Number(inv.net_amount || 0);
    const vat = Number(inv.vat_amount || 0);
    if (inv.invoice_type === 'SALES' || inv.invoice_type === 'POS') {
      totalSalesBase = round2(totalSalesBase + base);
      totalVatCollectedOutput = round2(totalVatCollectedOutput + vat);
    } else if (inv.invoice_type === 'SALES_RETURN' || inv.invoice_type === 'CREDIT_NOTE') {
      totalSalesBase = round2(totalSalesBase - Math.abs(base));
      totalVatCollectedOutput = round2(totalVatCollectedOutput - Math.abs(vat));
    } else if (inv.invoice_type === 'PURCHASE') {
      totalPurchaseBase = round2(totalPurchaseBase + base);
      totalVatPaidInput = round2(totalVatPaidInput + vat);
    }
  }

  const netVatPayableRefundable = round2(totalVatCollectedOutput - totalVatPaidInput);

  const whtSchedule = whtRes.rows.map((r: any) => ({
    ratePercent: Number(r.wht_rate),
    totalGrossBase: Number(r.total_gross),
    totalWithheldTax: Number(r.total_wht),
    transactionCount: Number(r.tx_count),
  }));
  const totalWhtWithheld = round2(whtSchedule.reduce((s: number, r: any) => s + r.totalWithheldTax, 0));

  const taxReturnSummary = {
    form10VatReturn: {
      jurisdiction: 'Egyptian Tax Authority (ETA) Law 67/2016',
      totalSalesBase,
      totalVatCollectedOutput,
      totalPurchaseBase,
      totalVatPaidInput,
      netVatPayableRefundable,
      status: netVatPayableRefundable >= 0 ? 'PAYABLE_TO_ETA' : 'REFUNDABLE_CREDIT_CARRIED_FORWARD',
    },
    form41WithholdingTaxReturn: {
      jurisdiction: 'Egyptian Tax Authority (ETA) Income Tax Law 91/2005 Article 59',
      scheduleByRate: whtSchedule,
      totalWhtWithheld,
      quarterlyDeclarationStatus: totalWhtWithheld > 0 ? 'PENDING_QUARTERLY_FILING' : 'NIL_DECLARATION',
    },
  };

  return {
    companyId,
    filters: { branchId, fromDate, toDate },
    generatedAt: new Date().toISOString(),
    trialBalance: {
      totalDebit: totalTrialDebit,
      totalCredit: totalTrialCredit,
      isBalanced: Math.abs(totalTrialDebit - totalTrialCredit) < 0.01,
      accounts,
    },
    incomeStatement: {
      totalRevenue,
      totalExpense,
      netProfit,
      profitMarginPercent: totalRevenue > 0 ? Number(((netProfit / totalRevenue) * 100).toFixed(2)) : 0,
      revenues,
      expenses,
    },
    balanceSheet: {
      totalAssets,
      totalLiabilities,
      baseEquity,
      priorPeriodRetainedProfit: priorPeriodProfit,
      currentPeriodProfit: netProfit,
      totalEquityAndLiabilities,
      isBalanced: Math.abs(totalAssets - totalEquityAndLiabilities) < 0.01,
      assets,
      liabilities,
      equity,
    },
    cashFlowStatement,
    agingSchedule,
    taxReturnSummary,
  };
}

function parseReportParams(req: AuthRequest, res: Response) {
  const user = req.user!;
  if (!requireBranchScope(user, res)) return null;
  const companyId = user.companyId;
  const rawBranch = req.query.branchId ? String(req.query.branchId) : undefined;
  const fromDate = req.query.fromDate ? String(req.query.fromDate) : null;
  const toDate = req.query.toDate ? String(req.query.toDate) : null;
  if (rawBranch && rawBranch !== 'ALL' && !isValidUuid(rawBranch)) {
    res.status(400).json({ error: 'معرّف الفرع غير صالح.' });
    return null;
  }
  if ((fromDate && !isValidDate(fromDate)) || (toDate && !isValidDate(toDate))) {
    res.status(400).json({ error: 'نطاق التاريخ غير صالح؛ استخدم YYYY-MM-DD.' });
    return null;
  }
  if (fromDate && toDate && fromDate > toDate) {
    res.status(400).json({ error: 'تاريخ بداية التقرير يجب ألا يتجاوز تاريخ نهايته.' });
    return null;
  }
  const branchId = resolveBranchScope(user, rawBranch);
  return { companyId, branchId, fromDate, toDate };
}

/**
 * 1. حزمة القوائم المالية التنفيذية الكاملة (All-In-One Financial Statements)
 */
export async function getExecutiveFinancialStatements(req: AuthRequest, res: Response) {
  const params = parseReportParams(req, res);
  if (!params) return;

  try {
    const data = await computeFinancialStatementsData(params.companyId, params.branchId, params.fromDate, params.toDate);
    return res.json(data);
  } catch (err: any) {
    console.error('[EXECUTIVE_STATEMENTS_REPORT_ERROR]', err);
    const msg = process.env.NODE_ENV === 'production' ? 'تعذر استخراج حزمة القوائم المالية التنفيذية.' : err.message;
    return res.status(500).json({ error: msg, message: msg });
  }
}

/**
 * 2. قائمة الدخل (Income Statement / P&L)
 */
export async function getIncomeStatementReport(req: AuthRequest, res: Response) {
  const params = parseReportParams(req, res);
  if (!params) return;

  try {
    const data = await computeFinancialStatementsData(params.companyId, params.branchId, params.fromDate, params.toDate);
    return res.json({
      companyId: params.companyId,
      filters: data.filters,
      generatedAt: data.generatedAt,
      ...data.incomeStatement
    });
  } catch (err: any) {
    console.error('[EXECUTIVE_STATEMENTS_REPORT_ERROR]', err);
    const msg = process.env.NODE_ENV === 'production' ? 'تعذر استخراج حزمة القوائم المالية التنفيذية.' : err.message;
    return res.status(500).json({ error: msg, message: msg });
  }
}

/**
 * 3. الميزانية العمومية / قائمة المركز المالي (Balance Sheet / Statement of Financial Position)
 */
export async function getBalanceSheetReport(req: AuthRequest, res: Response) {
  const params = parseReportParams(req, res);
  if (!params) return;

  try {
    const data = await computeFinancialStatementsData(params.companyId, params.branchId, params.fromDate, params.toDate);
    return res.json({
      companyId: params.companyId,
      filters: data.filters,
      generatedAt: data.generatedAt,
      ...data.balanceSheet
    });
  } catch (err: any) {
    console.error('[EXECUTIVE_STATEMENTS_REPORT_ERROR]', err);
    const msg = process.env.NODE_ENV === 'production' ? 'تعذر استخراج حزمة القوائم المالية التنفيذية.' : err.message;
    return res.status(500).json({ error: msg, message: msg });
  }
}

/**
 * 4. ميزان المراجعة (Trial Balance)
 */
export async function getTrialBalanceReport(req: AuthRequest, res: Response) {
  const params = parseReportParams(req, res);
  if (!params) return;

  try {
    const data = await computeFinancialStatementsData(params.companyId, params.branchId, params.fromDate, params.toDate);
    return res.json({
      companyId: params.companyId,
      filters: data.filters,
      generatedAt: data.generatedAt,
      ...data.trialBalance
    });
  } catch (err: any) {
    console.error('[EXECUTIVE_STATEMENTS_REPORT_ERROR]', err);
    const msg = process.env.NODE_ENV === 'production' ? 'تعذر استخراج حزمة القوائم المالية التنفيذية.' : err.message;
    return res.status(500).json({ error: msg, message: msg });
  }
}
