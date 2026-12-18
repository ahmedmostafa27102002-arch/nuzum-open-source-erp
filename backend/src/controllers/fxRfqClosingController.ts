import { Request, Response } from 'express';
import { queryWithTenant, withTenantTransaction, writeAuditLog } from '../config/db';
import { recordAndPostJournalEntry, round2, JournalLineInput, parseFiscalDateRange } from '../services/ledgerService';

export const getMultiCurrencyAndRfqState = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  try {
    const [currencies, rfqs, closings] = await Promise.all([
      queryWithTenant(companyId, 'SELECT * FROM currencies_fx WHERE company_id = $1 ORDER BY currency_code ASC', [companyId]),
      queryWithTenant(companyId, 'SELECT * FROM procurement_rfqs WHERE company_id = $1 ORDER BY created_at DESC', [companyId]),
      queryWithTenant(companyId, 'SELECT * FROM fiscal_period_closings WHERE company_id = $1 ORDER BY closed_at DESC NULLS FIRST', [companyId])
    ]);
    res.json({
      companyScope: companyId,
      currencies: currencies.rows,
      rfqs: rfqs.rows,
      fiscalClosings: closings.rows
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message, message: err.message });
  }
};

export const revalueForeignCurrenciesAndPostJournal = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const { currencyCode = 'USD', currencyName = 'الدولار الأمريكي', bookRate = 48.5, newRate = 49.5, foreignBalance = 25000, totalFxGain } = req.body;

  const computedGain =
    totalFxGain !== undefined
      ? round2(totalFxGain)
      : round2((Number(newRate) - Number(bookRate)) * Number(foreignBalance));

  if (computedGain <= 0) {
    return res.status(400).json({ error: 'قيمة فروق تقييم العملة يجب أن تكون أكبر من صفر', message: 'قيمة فروق تقييم العملة يجب أن تكون أكبر من صفر' });
  }

  try {
    const result = await withTenantTransaction(companyId, async (client) => {
      await client.query(
        `INSERT INTO currencies_fx (company_id, currency_code, currency_name, book_rate, current_rate, foreign_balance, revalued, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, TRUE, NOW())
         ON CONFLICT (company_id, currency_code)
         DO UPDATE SET current_rate = EXCLUDED.current_rate, revalued = TRUE, updated_at = NOW()`,
        [companyId, currencyCode, currencyName, round2(bookRate), round2(newRate), round2(foreignBalance)]
      );

      const je = await recordAndPostJournalEntry(client, {
        companyId,
        branchId: user.branchId,
        userId: user.userId,
        entryNumber: `JE-FX-${Date.now().toString().slice(-6)}`,
        sourceModule: 'FX_REVALUATION',
        sourceReference: currencyCode,
        description: `إعادة تقييم الأرصدة الأجنبية (${currencyCode}) وإثبات أرباح فروق عملة`,
        lines: [
          { accountCode: '1102', debit: computedGain, credit: 0, note: `زيادة رصيد الحساب البنكي بالعملة الأجنبية (${currencyCode})` },
          { accountCode: '4102', debit: 0, credit: computedGain, note: `إيرادات أرباح فروق تقييم العملات الأجنبية` }
        ]
      });

      await writeAuditLog(client, {
        companyId,
        branchId: user.branchId,
        userId: user.userId,
        userName: user.fullName || 'مدير الخزينة',
        roleName: user.roleCode,
        actionType: 'FX_REVALUATION',
        moduleName: 'خزينة العملات الأجنبية FX',
        entityReference: je.entryNumber,
        details: `إعادة تقييم العملات الأجنبية (${currencyCode}) وترحيل قيد فروق عملة بقيمة ${computedGain}`
      });

      return je;
    });

    res.status(201).json({ status: 'REVALUED', totalFxGain: computedGain, journalEntry: result });
  } catch (err: any) {
    res.status(500).json({ error: err.message, message: err.message });
  }
};

export const awardRfqAndGeneratePurchase = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const { rfqCode, title = 'مناقصة توريد مستلزمات وأجهزة', vendorName = 'مورد معتمد', productSku = 'PRD-101', qty = 1, totalAmount } = req.body;
  const netAmt = round2(totalAmount ?? 50000);

  if (netAmt <= 0) {
    return res.status(400).json({ error: 'قيمة ترسية المناقصة يجب أن تكون أكبر من صفر' });
  }

  const vatAmt = round2(netAmt * 0.14);
  const grandTotal = round2(netAmt + vatAmt);

  try {
    const result = await withTenantTransaction(companyId, async (client) => {
      const code = rfqCode || `RFQ-${Date.now().toString().slice(-5)}`;
      await client.query(
        `INSERT INTO procurement_rfqs
         (company_id, branch_id, rfq_code, title, product_sku, qty, best_vendor, best_price, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'AWARDED_PO_ISSUED')
         ON CONFLICT (company_id, rfq_code)
         DO UPDATE SET status = 'AWARDED_PO_ISSUED', best_vendor = EXCLUDED.best_vendor, best_price = EXCLUDED.best_price`,
        [companyId, user.branchId, code, title, productSku, Number(qty || 1), vendorName, netAmt]
      );

      const je = await recordAndPostJournalEntry(client, {
        companyId,
        branchId: user.branchId,
        userId: user.userId,
        entryNumber: `JE-RFQ-${Date.now().toString().slice(-6)}`,
        sourceModule: 'PROCUREMENT_RFQ',
        sourceReference: code,
        description: `ترسية مناقصة مشتريات (${code}) على المورد (${vendorName}) وتوليد أمر توريد مخزني`,
        lines: [
          { accountCode: '1104', debit: netAmt, credit: 0, note: `إضافة مخزون بموجب ترسية المناقصة (${code})` },
          { accountCode: '1203', debit: vatAmt, credit: 0, note: `ضريبة القيمة المضافة على مدخلات المناقصة (${code})` },
          { accountCode: '2101', debit: 0, credit: grandTotal, note: `إثبات استحقاق المورد (${vendorName})` }
        ]
      });

      await writeAuditLog(client, {
        companyId,
        branchId: user.branchId,
        userId: user.userId,
        userName: user.fullName || 'مدير المشتريات',
        roleName: user.roleCode,
        actionType: 'RFQ_AWARDED',
        moduleName: 'المشتريات والمناقصات RFQ',
        entityReference: code,
        details: `ترسية المناقصة (${code}) على المورد (${vendorName}) بقيمة صافية ${netAmt} وترحيل القيد (${je.entryNumber})`
      });

      return { rfqCode: code, journalEntry: je };
    });

    res.status(201).json({ status: 'AWARDED_AND_ORDERED', ...result });
  } catch (err: any) {
    res.status(500).json({ error: err.message, message: err.message });
  }
};

/**
 * إقفال السنة / الفترة المالية الشامل (Full Compound Income Summary Closing Entry into 3102 Retained Earnings)
 * يقفل كافة حسابات الإيرادات (4xxx) والمصروفات (5xxx) فردياً ويرحل صافي الربح/الخسارة إلى الأرباح المبقاة (3102)
 */
export const closeFiscalPeriodAndTransferProfit = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  if (user.roleCode !== 'ADMIN' && user.roleCode !== 'OWNER') {
    return res.status(403).json({
      code: 'COMPANY_SCOPE_APPROVAL_REQUIRED',
      error: 'إقفال الفترة عملية على مستوى الشركة وتتطلب اعتماد مدير الشركة.'
    });
  }
  const currentYear = new Date().getUTCFullYear();
  const periodName = String(req.body?.periodName || `FY-${currentYear}`).trim();
  const dateRange = String(req.body?.dateRange || String(currentYear));
  let periodBounds;
  try {
    periodBounds = parseFiscalDateRange(dateRange);
  } catch (err) {
    return res.status(400).json({ error: (err as Error).message, message: (err as Error).message });
  }
  if (!periodName || periodName.length > 100) {
    return res.status(400).json({ error: 'اسم الفترة المالية غير صالح', message: 'اسم الفترة المالية غير صالح' });
  }

  try {
    const result = await withTenantTransaction(companyId, async (client) => {
      // Serialize close operations, and prevent journal writes crossing the closing boundary.
      await client.query('LOCK TABLE fiscal_period_closings IN SHARE ROW EXCLUSIVE MODE');
      await client.query('LOCK TABLE journal_entries IN SHARE MODE');

      const existingClosings = await client.query(
        `SELECT period_name, date_range
         FROM fiscal_period_closings
         WHERE company_id = $1 AND status = 'CLOSED_LOCKED'`,
        [companyId]
      );
      for (const closing of existingClosings.rows) {
        const existingBounds = parseFiscalDateRange(closing.date_range);
        if (periodBounds.startDate <= existingBounds.endDate && periodBounds.endDate >= existingBounds.startDate) {
          throw new Error(`FISCAL_PERIOD_ALREADY_CLOSED: الفترة (${closing.period_name}) تتداخل مع الفترة المطلوب إقفالها.`);
        }
      }

      const revExpAccounts = await client.query(
        `SELECT coa.account_code, coa.name_ar, coa.account_type,
                COALESCE(period_totals.period_debit, 0) AS period_debit,
                COALESCE(period_totals.period_credit, 0) AS period_credit
         FROM chart_of_accounts coa
         LEFT JOIN (
           SELECT jel.account_id,
                  ROUND(SUM(jel.debit), 2) AS period_debit,
                  ROUND(SUM(jel.credit), 2) AS period_credit
           FROM journal_entry_lines jel
           JOIN journal_entries je ON je.id = jel.journal_entry_id
           WHERE je.company_id = $1
             AND je.status = 'POSTED'
             AND je.entry_date BETWEEN $2::date AND $3::date
           GROUP BY jel.account_id
         ) period_totals ON period_totals.account_id = coa.id
         WHERE coa.company_id = $1
           AND coa.account_type IN ('REVENUE', 'EXPENSE')
           AND coa.is_postable = TRUE
         ORDER BY coa.account_code ASC`,
        [companyId, periodBounds.startDate, periodBounds.endDate]
      );

      const closingLines: JournalLineInput[] = [];
      let totalRevenueClosed = 0;
      let totalExpenseClosed = 0;

      for (const acc of revExpAccounts.rows) {
        if (acc.account_type === 'REVENUE') {
          const netCredit = round2(Number(acc.period_credit || 0) - Number(acc.period_debit || 0));
          if (netCredit > 0) {
            closingLines.push({
              accountCode: acc.account_code,
              note: `إقفال حساب الإيراد (${acc.name_ar}) لنهاية الفترة (${periodName})`,
              debit: netCredit,
              credit: 0
            });
            totalRevenueClosed = round2(totalRevenueClosed + netCredit);
          } else if (netCredit < 0) {
            const absDebitRev = Math.abs(netCredit);
            closingLines.push({
              accountCode: acc.account_code,
              note: `إقفال رصيد عكسي لحساب الإيراد (${acc.name_ar}) لنهاية الفترة (${periodName})`,
              debit: 0,
              credit: absDebitRev
            });
            totalRevenueClosed = round2(totalRevenueClosed - absDebitRev);
          }
        } else if (acc.account_type === 'EXPENSE') {
          const netDebit = round2(Number(acc.period_debit || 0) - Number(acc.period_credit || 0));
          if (netDebit > 0) {
            closingLines.push({
              accountCode: acc.account_code,
              note: `إقفال حساب المصروف (${acc.name_ar}) لنهاية الفترة (${periodName})`,
              debit: 0,
              credit: netDebit
            });
            totalExpenseClosed = round2(totalExpenseClosed + netDebit);
          } else if (netDebit < 0) {
            const absCreditExp = Math.abs(netDebit);
            closingLines.push({
              accountCode: acc.account_code,
              note: `إقفال رصيد عكسي لحساب المصروف (${acc.name_ar}) لنهاية الفترة (${periodName})`,
              debit: absCreditExp,
              credit: 0
            });
            totalExpenseClosed = round2(totalExpenseClosed - absCreditExp);
          }
        }
      }

      let netProfitAmt = round2(totalRevenueClosed - totalExpenseClosed);
      let je: any = null;

      if (closingLines.length > 0) {
        if (Math.abs(netProfitAmt) >= 0.01) {
          if (netProfitAmt > 0) {
            closingLines.push({
              accountCode: '3102',
              note: `ترحيل صافي ربح الفترة (${periodName}) إلى الأرباح المبقاة والاحتياطيات`,
              debit: 0,
              credit: netProfitAmt
            });
          } else {
            closingLines.push({
              accountCode: '3102',
              note: `ترحيل صافي خسارة الفترة (${periodName}) إلى الأرباح المبقاة والاحتياطيات`,
              debit: Math.abs(netProfitAmt),
              credit: 0
            });
          }
        }

      }

      if (closingLines.length > 0) {
        je = await recordAndPostJournalEntry(client, {
          companyId,
          branchId: null,
          userId: user.userId,
          entryNumber: `JE-CLS-${Date.now().toString().slice(-6)}`,
          entryDate: periodBounds.endDate,
          sourceModule: 'FISCAL_CLOSING',
          sourceReference: periodName,
          description: `قيد الإقفال الختامي الشامل للإيرادات والمصروفات (${periodName}) وترحيل الصافي إلى الأرباح المبقاة (3102)`,
          lines: closingLines
        });
      }

      const clsRes = await client.query(
        `INSERT INTO fiscal_period_closings (company_id, period_name, date_range, profit_transferred, status, closed_by, closed_at)
         VALUES ($1, $2, $3, $4, 'CLOSED_LOCKED', $5, NOW())
         RETURNING *`,
        [companyId, periodName, dateRange, netProfitAmt, user.fullName || user.roleCode]
      );

      await writeAuditLog(client, {
        companyId,
        branchId: null,
        userId: user.userId,
        userName: user.fullName || 'رئيس الحسابات',
        roleName: user.roleCode,
        actionType: 'CLOSE_FISCAL_PERIOD',
        moduleName: 'إقفال الفترات المحاسبية',
        entityReference: periodName,
        details: `إقفال شامل للفترة المالية (${periodName}): إجمالي إيرادات مقفلة (${totalRevenueClosed}) ومصروفات مقفلة (${totalExpenseClosed}) وصافي مرحل لـ 3102 (${netProfitAmt})`
      });

      return {
        closingRecord: clsRes.rows[0],
        periodName,
        dateRange,
        retainedEarningsAccountCode: '3102',
        totalRevenueClosed,
        totalExpenseClosed,
        netProfitTransferred: netProfitAmt,
        journalEntry: je
      };
    });

    res.json({ status: 'CLOSED', ...result });
  } catch (err: any) {
    res.status(500).json({ error: err.message, message: err.message });
  }
};

export const revalueForeignCurrencies = revalueForeignCurrenciesAndPostJournal;
export const awardProcurementRfq = awardRfqAndGeneratePurchase;
export const closeFiscalPeriod = closeFiscalPeriodAndTransferProfit;
