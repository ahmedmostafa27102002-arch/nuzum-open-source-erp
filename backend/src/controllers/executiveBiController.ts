// ============================================================================
// Nuzum Cloud ERP v4.0 - Executive Financial BI Cockpit & Enterprise Controller
// High-Density Executive Analytics, Liquidity, Solvency & CCC Stress Testing
// ============================================================================

import { Response } from 'express';
import { AuthRequest } from '../middleware/auth';
import { queryWithTenant, withTenantTransaction, writeAuditLog } from '../config/db';
import { round2 } from '../services/ledgerService';
import {
  calculateFinancialRatios,
  calculateWorkingCapitalCycle,
  computeCompositeHealthScore,
  evaluateCovenantAlerts,
  FinancialInputMetrics,
  FinancialRatios,
  WorkingCapitalMetrics,
  CompositeHealthResult,
  CovenantAlert
} from '../services/executiveBiService';

/**
 * استخراج القيم المحاسبية التراكمية من الحسابات أو سجل الأستاذ العام
 */
async function extractFinancialMetricsFromLedger(companyId: string): Promise<FinancialInputMetrics> {
  const accRes = await queryWithTenant(
    companyId,
    `SELECT account_code, name_ar, account_type, 
            COALESCE(current_debit, 0) AS total_debit, 
            COALESCE(current_credit, 0) AS total_credit
     FROM chart_of_accounts
     WHERE company_id = $1
     ORDER BY account_code ASC`,
    [companyId]
  );

  const accounts = accRes.rows || [];

  const getNet = (prefix: string, creditNormal: boolean = false): number => {
    let sum = 0;
    for (const a of accounts) {
      if (a.account_code.startsWith(prefix)) {
        const d = Number(a.total_debit || 0);
        const c = Number(a.total_credit || 0);
        sum += creditNormal ? (c - d) : (d - c);
      }
    }
    return Math.max(0, round2(sum));
  };

  const cash = getNet('1101');
  const bank = getNet('1102');
  const cashAndBank = round2(cash + bank);
  const receivables = getNet('1103');
  const inventory = getNet('1104');
  const notesReceivable1105 = getNet('1105');
  const whtAsset1106 = getNet('1106');
  const staffLoansAndVanShortages = getNet('1107');
  const lgLcCashCover1108 = getNet('1108');
  const recoverableInputVat1203 = getNet('1203');

  const currentAssetsCalculated = round2(
    cashAndBank + receivables + inventory + notesReceivable1105 +
    whtAsset1106 + staffLoansAndVanShortages + lgLcCashCover1108 + recoverableInputVat1203
  );
  const fixedAssetsGross = getNet('1201');
  const accumulatedDepr = getNet('1202', true);
  const fixedAssetsNet = round2(Math.max(0, fixedAssetsGross - accumulatedDepr));
  const totalAssetsCalculated = round2(currentAssetsCalculated + fixedAssetsNet);

  const payables = getNet('2101', true);
  const vatPayable = getNet('2102', true);
  const socialInsPayable = getNet('2103', true);
  const whtPayable = getNet('2104', true);
  const eosbProvision = getNet('2105', true);
  const incomeTaxPayable = getNet('2106', true);
  const pdcPayable = getNet('2109', true);

  const currentLiabilitiesCalculated = round2(payables + pdcPayable + vatPayable + whtPayable + socialInsPayable + incomeTaxPayable + eosbProvision);
  const longTermDebt = getNet('22', true);
  const totalLiabilitiesCalculated = round2(currentLiabilitiesCalculated + longTermDebt);

  const shareCapital = getNet('3101', true);
  const retainedEarnings = getNet('3102', true);
  const partnersCurrent = getNet('3103', true);
  const totalEquityCalculated = round2(shareCapital + retainedEarnings + partnersCurrent);

  const sumByType = (type: string, creditNormal: boolean): number => {
    let sum = 0;
    for (const a of accounts) {
      if (a.account_type === type) {
        const d = Number(a.total_debit || 0);
        const c = Number(a.total_credit || 0);
        sum += creditNormal ? (c - d) : (d - c);
      }
    }
    return round2(sum);
  };

  const revenueCalculated = sumByType('REVENUE', true);
  const totalExpenses = sumByType('EXPENSE', false);
  const cogsCalculated = getNet('5101');
  const deprExp = getNet('5104');
  const operatingExpensesCalculated = Math.max(0, round2(totalExpenses - cogsCalculated - deprExp));
  const netIncomeCalculated = round2(revenueCalculated - totalExpenses);

  // إذا كانت الشركة جديدة تماماً بدون قيود أو حركات مرحلة، نعيد أصفاراً نقية دون أي بيانات وهمية
  const hasData = totalAssetsCalculated > 0 || revenueCalculated > 0 || totalExpenses > 0 || totalLiabilitiesCalculated > 0;
    if (!hasData) {
    return {
      currentAssets: 0,
      currentLiabilities: 0,
      cashAndBank: 0,
      receivables: 0,
      inventory: 0,
      payables: 0,
      totalAssets: 0,
      totalLiabilities: 0,
      totalEquity: 0,
      revenue: 0,
      cogs: 0,
      operatingExpenses: 0,
      netIncome: 0,
      purchases: 0,
      depreciation: 0,
      periodDays: 365
    };
  }

  const exactTradePayables = round2(payables + pdcPayable);

  return {
    currentAssets: currentAssetsCalculated,
    currentLiabilities: currentLiabilitiesCalculated,
    cashAndBank,
    receivables,
    inventory,
    payables: exactTradePayables,
    totalAssets: totalAssetsCalculated,
    totalLiabilities: totalLiabilitiesCalculated,
    totalEquity: totalEquityCalculated > 0 ? totalEquityCalculated : round2(totalAssetsCalculated - totalLiabilitiesCalculated),
    revenue: revenueCalculated,
    cogs: cogsCalculated,
    operatingExpenses: operatingExpensesCalculated,
    netIncome: netIncomeCalculated,
    purchases: cogsCalculated,
    depreciation: deprExp,
    periodDays: 365
  };
}

/**
 * لوحة القيادة التنفيذية والمؤشرات المالية الكلية (Executive Cockpit)
 * GET /api/v1/bi/executive-cockpit
 */
export async function getExecutiveBiCockpit(req: AuthRequest, res: Response) {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;

  if (!['ADMIN', 'OWNER', 'CFO', 'AUDITOR'].includes(user.roleCode)) {
    return res.status(403).json({
      code: 'FORBIDDEN_EXECUTIVE_ONLY',
      error: `منع الوصول (RBAC / Segregation of Duties): لوحة المؤشرات المالية التنفيذية الاستراتيجية (Executive BI Cockpit) مخصصة للإدارة العليا والمدير المالي (CFO) فقط. دورك الحالي (${user.roleCode}) غير مصرح له بالاطلاع على المؤشرات الاستراتيجية للشركة.`
    });
  }

  try {
    const metrics = await extractFinancialMetricsFromLedger(companyId);
    const ratios = calculateFinancialRatios(metrics);
    const workingCapital = calculateWorkingCapitalCycle({
      receivables: metrics.receivables,
      revenue: metrics.revenue,
      inventory: metrics.inventory,
      cogs: metrics.cogs,
      payables: metrics.payables ?? round2(metrics.currentLiabilities * 0.6),
      currentAssets: metrics.currentAssets,
      currentLiabilities: metrics.currentLiabilities,
      periodDays: 365
    });

    const hasAnyActivity = metrics.totalAssets > 0 || metrics.revenue > 0 || metrics.totalLiabilities > 0 || metrics.operatingExpenses > 0 || metrics.cogs > 0;

    const health: CompositeHealthResult = !hasAnyActivity
      ? {
          score: 0,
          status: 'NO_DATA',
          statusLabelAr: 'لا توجد بيانات مالية مسجلة بعد — بانتظار ترحيل أولى العمليات',
          breakdown: {
            liquidityScore: 0,
            quickLiquidityScore: 0,
            profitabilityScore: 0,
            solvencyScore: 0,
            efficiencyScore: 0
          }
        }
      : computeCompositeHealthScore({
          currentRatio: ratios.currentRatio,
          quickRatio: ratios.quickRatio,
          debtToEquity: ratios.debtToEquity,
          netMarginPct: ratios.netMarginPct,
          cccDays: workingCapital.cashConversionCycleDays
        });

    // استعلام القواعد المخصصة إن وجدت
    let customRules: any[] = [];
    try {
      const crRes = await queryWithTenant(
        companyId,
        `SELECT * FROM bi_covenant_rules WHERE tenant_id = $1 AND is_active = true`,
        [companyId]
      );
      customRules = crRes.rows || [];
    } catch (_e) {
      customRules = [];
    }

    const alerts = !hasAnyActivity ? [] : evaluateCovenantAlerts(ratios, workingCapital, customRules);

    // استعلام آخر اللقطات المحفوظة
    let snapshots: any[] = [];
    try {
      const snapRes = await queryWithTenant(
        companyId,
        `SELECT snapshot_date, composite_health_score, current_ratio, quick_ratio, net_margin_pct, cash_conversion_cycle_days, health_status
         FROM bi_financial_snapshots
         WHERE tenant_id = $1
         ORDER BY snapshot_date DESC
         LIMIT 6`,
        [companyId]
      );
      snapshots = snapRes.rows || [];
    } catch (_e) {
      snapshots = [];
    }

    return res.status(200).json({
      success: true,
      timestamp: new Date().toISOString(),
      companyId,
      metrics,
      ratios,
      workingCapital,
      health,
      alerts,
      snapshots,
      summaryCards: {
        compositeScore: health.score,
        healthStatus: health.status,
        healthLabelAr: health.statusLabelAr,
        currentRatio: ratios.currentRatio,
        quickRatio: ratios.quickRatio,
        netMarginPct: ratios.netMarginPct,
        cashConversionCycleDays: workingCapital.cashConversionCycleDays,
        workingCapital: workingCapital.workingCapital,
        cashAndBank: metrics.cashAndBank,
        revenue: metrics.revenue,
        ebitda: ratios.ebitda
      }
    });
  } catch (error: any) {
    console.error('[EXECUTIVE_BI_COCKPIT_ERROR]', error);
    return res.status(500).json({
      error: 'فشل استخراج تحليلات ذكاء الأعمال المالي التنفيذي.',
      ...(process.env.NODE_ENV === 'production' ? {} : { details: error.message })
    });
  }
}

/**
 * تحليلات دورة رأس المال العامل والتحويل النقدي (DSO, DIO, DPO, CCC)
 * GET /api/v1/bi/working-capital
 */
export async function getWorkingCapitalAnalytics(req: AuthRequest, res: Response) {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;

  try {
    const metrics = await extractFinancialMetricsFromLedger(companyId);
    const exactPayables = metrics.payables ?? round2(metrics.currentLiabilities * 0.65);
    const wc = calculateWorkingCapitalCycle({
      receivables: metrics.receivables,
      revenue: metrics.revenue,
      inventory: metrics.inventory,
      cogs: metrics.cogs,
      payables: exactPayables,
      currentAssets: metrics.currentAssets,
      currentLiabilities: metrics.currentLiabilities,
      periodDays: 365
    });

    const hasAnyActivity = metrics.totalAssets > 0 || metrics.revenue > 0 || metrics.totalLiabilities > 0 || metrics.operatingExpenses > 0 || metrics.cogs > 0;
    const insights = !hasAnyActivity
      ? [
          {
            metric: 'DSO',
            value: 0,
            benchmark: '45 - 60 يوماً',
            status: 'NO_DATA',
            recommendation: 'لا توجد مبيعات آجلة مسجلة بعد لاحتساب فترة التحصيل'
          },
          {
            metric: 'DIO',
            value: 0,
            benchmark: '30 - 45 يوماً',
            status: 'NO_DATA',
            recommendation: 'لا توجد تكلفة مبيعات مسجلة بعد لاحتساب دوران المخزون'
          },
          {
            metric: 'DPO',
            value: 0,
            benchmark: '60 - 90 يوماً',
            status: 'NO_DATA',
            recommendation: 'لا توجد مشتريات آجلة مسجلة بعد لاحتساب فترة سداد الموردين'
          },
          {
            metric: 'CCC',
            value: 0,
            benchmark: '< 60 يوماً',
            status: 'NO_DATA',
            recommendation: 'دورة التحويل النقدي ستبدأ فور تسجيل حركات التوريد والبيع'
          }
        ]
      : [
          {
            metric: 'DSO',
            value: wc.dsoDays,
            benchmark: '45 - 60 يوماً',
            status: wc.dsoDays <= 60 ? 'HEALTHY' : 'NEEDS_ATTENTION',
            recommendation: wc.dsoDays <= 60 ? 'معدل تحصيل ممتاز للمبيعات الآجلة' : 'تسريع تحصيل فواتير العملاء وربطها بالتذكير الآلي'
          },
          {
            metric: 'DIO',
            value: wc.dioDays,
            benchmark: '30 - 45 يوماً',
            status: wc.dioDays <= 45 ? 'HEALTHY' : 'NEEDS_ATTENTION',
            recommendation: wc.dioDays <= 45 ? 'دوران مخزون كفؤ' : 'مراجعة الأصناف بطيئة الحركة وتخفيض فترات الشراء'
          },
          {
            metric: 'DPO',
            value: wc.dpoDays,
            benchmark: '60 - 90 يوماً',
            status: wc.dpoDays >= 45 ? 'HEALTHY' : 'NEEDS_ATTENTION',
            recommendation: 'الحفاظ على فترات تسهيلات الموردين دون الإخلال بشروط التعاقد'
          },
          {
            metric: 'CCC',
            value: wc.cashConversionCycleDays,
            benchmark: '< 60 يوماً',
            status: wc.cashConversionCycleDays <= 60 ? 'OPTIMAL' : 'HIGH',
            recommendation: wc.cashConversionCycleDays <= 60 ? 'دورة نقدية سريعة تدعم التوسع الذاتي' : 'السيولة تظل محتجزة لفترة طويلة في العمليات التشغيلية'
          }
        ];

    return res.status(200).json({
      success: true,
      workingCapitalMetrics: wc,
      breakdown: {
        receivables: metrics.receivables,
        inventory: metrics.inventory,
        payables: exactPayables,
        revenue: metrics.revenue,
        cogs: metrics.cogs
      },
      insights
    });
  } catch (error: any) {
    console.error('[WORKING_CAPITAL_ANALYTICS_ERROR]', error);
    return res.status(500).json({
      error: 'فشل استخراج تحليلات رأس المال العامل.',
      ...(process.env.NODE_ENV === 'production' ? {} : { details: error.message })
    });
  }
}

/**
 * محاكي السيناريوهات المالية الحساسة (What-If Financial Stress Testing Simulation)
 * POST /api/v1/bi/simulate-scenario
 */
export async function simulateFinancialScenario(req: AuthRequest, res: Response) {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;

  const {
    revenueDeltaPct = 0,     // مثلاً: -15% انخفاض مبيعات
    cogsDeltaPct = 0,        // مثلاً: +10% ارتفاع تكلفة الخامات
    opexDeltaPct = 0,        // مثلاً: +5% زيادة مصاريف تشغيلية
    dsoDeltaDays = 0,        // مثلاً: +20 يوماً تأخر تحصيل
    inventoryDeltaPct = 0    // مثلاً: +15% زيادة مخزون
  } = req.body || {};

  try {
    const baseMetrics = await extractFinancialMetricsFromLedger(companyId);
    const baseRatios = calculateFinancialRatios(baseMetrics);
    const basePayables = baseMetrics.payables ?? round2(baseMetrics.currentLiabilities * 0.6);
    const baseWc = calculateWorkingCapitalCycle({
      receivables: baseMetrics.receivables,
      revenue: baseMetrics.revenue,
      inventory: baseMetrics.inventory,
      cogs: baseMetrics.cogs,
      payables: basePayables,
      currentAssets: baseMetrics.currentAssets,
      currentLiabilities: baseMetrics.currentLiabilities
    });
    const baseHealth = computeCompositeHealthScore({
      currentRatio: baseRatios.currentRatio,
      quickRatio: baseRatios.quickRatio,
      debtToEquity: baseRatios.debtToEquity,
      netMarginPct: baseRatios.netMarginPct,
      cccDays: baseWc.cashConversionCycleDays
    });

    // تطبيق السيناريو الافتراضي المحاكي
    const simRevenue = round2(baseMetrics.revenue * (1 + Number(revenueDeltaPct) / 100));
    const simCogs = round2(baseMetrics.cogs * (1 + Number(cogsDeltaPct) / 100));
    const simOpex = round2(baseMetrics.operatingExpenses * (1 + Number(opexDeltaPct) / 100));
    const simGrossProfit = round2(simRevenue - simCogs);
    const simNetIncome = round2(simGrossProfit - simOpex - (baseMetrics.depreciation || 0));

    const simInventory = round2(baseMetrics.inventory * (1 + Number(inventoryDeltaPct) / 100));
    const simReceivables = round2(baseMetrics.receivables + ((simRevenue / 365) * Number(dsoDeltaDays)));
    const simCurrentAssets = round2(baseMetrics.cashAndBank + simReceivables + simInventory);

    const simMetrics: FinancialInputMetrics = {
      ...baseMetrics,
      revenue: simRevenue,
      cogs: simCogs,
      operatingExpenses: simOpex,
      netIncome: simNetIncome,
      inventory: simInventory,
      receivables: simReceivables,
      currentAssets: simCurrentAssets
    };

    const simRatios = calculateFinancialRatios(simMetrics);
    const simWc = calculateWorkingCapitalCycle({
      receivables: simReceivables,
      revenue: simRevenue,
      inventory: simInventory,
      cogs: simCogs,
      payables: basePayables,
      currentAssets: simCurrentAssets,
      currentLiabilities: baseMetrics.currentLiabilities
    });
    const simHealth = computeCompositeHealthScore({
      currentRatio: simRatios.currentRatio,
      quickRatio: simRatios.quickRatio,
      debtToEquity: simRatios.debtToEquity,
      netMarginPct: simRatios.netMarginPct,
      cccDays: simWc.cashConversionCycleDays
    });

    return res.status(200).json({
      success: true,
      scenarioApplied: {
        revenueDeltaPct,
        cogsDeltaPct,
        opexDeltaPct,
        dsoDeltaDays,
        inventoryDeltaPct
      },
      baseline: {
        ratios: baseRatios,
        workingCapital: baseWc,
        health: baseHealth,
        netIncome: baseMetrics.netIncome
      },
      simulated: {
        ratios: simRatios,
        workingCapital: simWc,
        health: simHealth,
        netIncome: simNetIncome
      },
      variance: {
        netIncomeDiff: round2(simNetIncome - baseMetrics.netIncome),
        scoreDiff: round2(simHealth.score - baseHealth.score),
        cccDiffDays: round2(simWc.cashConversionCycleDays - baseWc.cashConversionCycleDays),
        currentRatioDiff: round2(simRatios.currentRatio - baseRatios.currentRatio)
      }
    });
  } catch (error: any) {
    console.error('[SIMULATE_SCENARIO_ERROR]', error);
    return res.status(500).json({
      error: 'فشل تنفيذ محاكاة السيناريو المالي الحساس.',
      ...(process.env.NODE_ENV === 'production' ? {} : { details: error.message })
    });
  }
}

/**
 * حفظ لقطة مالية دورية (Capture Financial Snapshot)
 * POST /api/v1/bi/snapshots
 */
export async function captureBiSnapshot(req: AuthRequest, res: Response) {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const { periodType = 'MONTHLY', notes = '' } = req.body || {};

  try {
    const metrics = await extractFinancialMetricsFromLedger(companyId);
    const ratios = calculateFinancialRatios(metrics);
    const wc = calculateWorkingCapitalCycle({
      receivables: metrics.receivables,
      revenue: metrics.revenue,
      inventory: metrics.inventory,
      cogs: metrics.cogs,
      payables: metrics.payables ?? round2(metrics.currentLiabilities * 0.6),
      currentAssets: metrics.currentAssets,
      currentLiabilities: metrics.currentLiabilities
    });
    const health = computeCompositeHealthScore({
      currentRatio: ratios.currentRatio,
      quickRatio: ratios.quickRatio,
      debtToEquity: ratios.debtToEquity,
      netMarginPct: ratios.netMarginPct,
      cccDays: wc.cashConversionCycleDays
    });

    const snapshotId = `SNAP-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
    const snapshotDate = new Date().toISOString().slice(0, 10);

    await queryWithTenant(
      companyId,
      `INSERT INTO bi_financial_snapshots (
        id, tenant_id, snapshot_date, period_type,
        current_ratio, quick_ratio, cash_ratio,
        debt_to_equity, debt_ratio,
        gross_margin_pct, operating_margin_pct, net_margin_pct,
        roa_pct, roe_pct,
        dso_days, dio_days, dpo_days, cash_conversion_cycle_days,
        composite_health_score, health_status, raw_metrics_json, notes
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22)`,
      [
        snapshotId, companyId, snapshotDate, periodType,
        ratios.currentRatio, ratios.quickRatio, ratios.cashRatio,
        ratios.debtToEquity, ratios.debtRatio,
        ratios.grossMarginPct, ratios.operatingMarginPct, ratios.netMarginPct,
        ratios.roaPct, ratios.roePct,
        wc.dsoDays, wc.dioDays, wc.dpoDays, wc.cashConversionCycleDays,
        health.score, health.status, JSON.stringify(metrics), notes
      ]
    );

    await writeAuditLog(
      companyId,
      user.userId,
      'CAPTURE_FINANCIAL_SNAPSHOT',
      `تم توثيق لقطة مالية تنفيذية (${snapshotId}) بمؤشر سلامة ${health.score}%`
    );

    return res.status(201).json({
      success: true,
      snapshotId,
      snapshotDate,
      score: health.score,
      status: health.status
    });
  } catch (error: any) {
    return res.status(500).json({
      error: 'فشل حفظ اللقطة المالية.',
      details: error.message
    });
  }
}

/**
 * استعراض اللقطات المالية التاريخية (Historical BI Snapshots)
 * GET /api/v1/bi/snapshots
 */
export async function listBiSnapshots(req: AuthRequest, res: Response) {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;

  try {
    const snapRes = await queryWithTenant(
      companyId,
      `SELECT * FROM bi_financial_snapshots
       WHERE tenant_id = $1
       ORDER BY snapshot_date DESC
       LIMIT 24`,
      [companyId]
    );

    return res.status(200).json({
      success: true,
      snapshots: snapRes.rows || []
    });
  } catch (error: any) {
    return res.status(500).json({
      error: 'فشل استرجاع اللقطات المالية.',
      details: error.message
    });
  }
}

/**
 * استعراض المحددات الائتمانية والإنذارات المبكرة النشطة (Covenants & Active Alerts)
 * GET /api/v1/bi/covenants
 */
export async function listCovenantsAndAlerts(req: AuthRequest, res: Response) {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;

  try {
    const [covenantsRes, alertsRes] = await Promise.all([
      queryWithTenant(companyId, `SELECT * FROM bi_covenant_rules WHERE tenant_id = $1 ORDER BY created_at DESC`, [companyId]).catch(() => ({ rows: [] })),
      queryWithTenant(companyId, `SELECT * FROM bi_early_warning_alerts WHERE tenant_id = $1 AND is_resolved = false ORDER BY created_at DESC`, [companyId]).catch(() => ({ rows: [] }))
    ]);

    return res.status(200).json({
      success: true,
      covenants: covenantsRes.rows || [],
      activeAlerts: alertsRes.rows || []
    });
  } catch (error: any) {
    return res.status(500).json({
      error: 'فشل استرجاع المحددات والتنبيهات الرقابية.',
      details: error.message
    });
  }
}

/**
 * معالجة وإغلاق تنبيه رقابي (Resolve Alert)
 * POST /api/v1/bi/alerts/:id/resolve
 */
export async function resolveAlert(req: AuthRequest, res: Response) {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const alertId = req.params.id;

  try {
    await queryWithTenant(
      companyId,
      `UPDATE bi_early_warning_alerts
       SET is_resolved = true, resolved_at = CURRENT_TIMESTAMP, resolved_by = $1
       WHERE id = $2 AND tenant_id = $3`,
      [user.userId, alertId, companyId]
    );

    await writeAuditLog(
      companyId,
      user.userId,
      'RESOLVE_BI_ALERT',
      `تم إغلاق التنبيه الرقابي المالي (${alertId})`
    );

    return res.status(200).json({
      success: true,
      message: 'تمت معالجة وإغلاق التنبيه الرقابي بنجاح.'
    });
  } catch (error: any) {
    return res.status(500).json({
      error: 'فشل إغلاق التنبيه الرقابي.',
      details: error.message
    });
  }
}
