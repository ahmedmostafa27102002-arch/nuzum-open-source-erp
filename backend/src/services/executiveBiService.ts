// ============================================================================
// Nuzum Cloud ERP v4.0 - Executive Financial BI Cockpit & Enterprise Ratio Engine
// Real-Time Institutional Analytics, Liquidity, Solvency & Cash Conversion Cycle
// ============================================================================

import { round2 } from './ledgerService';

export interface FinancialInputMetrics {
  currentAssets: number;
  currentLiabilities: number;
  cashAndBank: number;
  receivables: number;
  inventory: number;
  totalAssets: number;
  totalLiabilities: number;
  totalEquity: number;
  revenue: number;
  cogs: number;
  operatingExpenses: number;
  netIncome: number;
  payables?: number;
  purchases?: number;
  depreciation?: number;
  periodDays?: number;
}

export interface FinancialRatios {
  currentRatio: number;
  quickRatio: number;
  cashRatio: number;
  debtToEquity: number;
  debtRatio: number;
  grossMarginPct: number;
  operatingMarginPct: number;
  netMarginPct: number;
  roaPct: number;
  roePct: number;
  ebitda: number;
}

export interface WorkingCapitalMetrics {
  dsoDays: number;
  dioDays: number;
  dpoDays: number;
  cashConversionCycleDays: number;
  workingCapital: number;
}

export interface CompositeHealthResult {
  score: number;
  status: 'EXCELLENT' | 'MODERATE' | 'DISTRESS' | 'NO_DATA';
  statusLabelAr: string;
  breakdown: {
    liquidityScore: number;
    quickLiquidityScore: number;
    profitabilityScore: number;
    solvencyScore: number;
    efficiencyScore: number;
  };
}

export interface CovenantAlert {
  metricKey: string;
  actualValue: number;
  thresholdValue: number;
  severity: 'INFO' | 'WARNING' | 'CRITICAL';
  titleAr: string;
  messageAr: string;
  recommendationAr: string;
}

/**
 * احتساب النسب المالية الرئيسية (Liquidity, Solvency, Profitability & Returns)
 */
export function calculateFinancialRatios(metrics: any): FinancialRatios {
  const currentAssets = Number(metrics.currentAssets || 0);
  const currentLiabilities = Number(metrics.currentLiabilities || 0);
  const cashAndBank = Number(metrics.cashAndBank || 0);
  const receivables = Number(metrics.receivables || 0);
  const totalAssets = Number(metrics.totalAssets || 0);
  const totalLiabilities = Number(metrics.totalLiabilities || 0);
  const totalEquity = Number(metrics.totalEquity || 0);
  const revenue = Number(metrics.revenue || 0);
  const cogs = Number(metrics.cogs || 0);
  const operatingExpenses = Number(metrics.operatingExpenses || 0);
  const netIncome = Number(metrics.netIncome || 0);
  const depreciation = Number(metrics.depreciation || 0);

  // 1. نسب السيولة
  const clDenominator = currentLiabilities > 0 ? currentLiabilities : 1;
  const currentRatio = round2(currentAssets / clDenominator);
  const quickRatio = round2((cashAndBank + receivables) / clDenominator);
  const cashRatio = round2(cashAndBank / clDenominator);

  // 2. نسب المديونية والهيكل التمويلي
  const debtToEquity = totalEquity > 0 ? round2(totalLiabilities / totalEquity) : round2(totalLiabilities);
  const debtRatio = totalAssets > 0 ? round2(totalLiabilities / totalAssets) : 0;

  // 3. هوامش الربحية
  const grossProfit = revenue - cogs;
  const operatingIncome = grossProfit - operatingExpenses;
  const grossMarginPct = revenue > 0 ? round2((grossProfit / revenue) * 100) : 0;
  const operatingMarginPct = revenue > 0 ? round2((operatingIncome / revenue) * 100) : 0;
  const netMarginPct = revenue > 0 ? round2((netIncome / revenue) * 100) : 0;

  // 4. معدلات العائد
  const roaPct = totalAssets > 0 ? round2((netIncome / totalAssets) * 100) : 0;
  const roePct = totalEquity > 0 ? round2((netIncome / totalEquity) * 100) : 0;

  // 5. EBITDA
  const ebitda = round2(operatingIncome + depreciation);

  return {
    currentRatio,
    quickRatio,
    cashRatio,
    debtToEquity,
    debtRatio,
    grossMarginPct,
    operatingMarginPct,
    netMarginPct,
    roaPct,
    roePct,
    ebitda
  };
}

/**
 * احتساب دورة رأس المال العامل والتحويل النقدي (DSO, DIO, DPO, CCC)
 */
export function calculateWorkingCapitalCycle(params: any): WorkingCapitalMetrics {
  const periodDays = Number(params.periodDays || 365);
  const receivables = Math.max(0, Number(params.receivables || 0));
  const revenue = Math.max(0, Number(params.revenue || 0));
  const inventory = Math.max(0, Number(params.inventory || 0));
  const cogs = Math.max(0, Number(params.cogs || 0));
  const payables = Math.max(0, Number(params.payables || 0));
  const purchasesOrCogs = Number(params.purchases || cogs || 0);

  // DSO: فترة تحصيل حسابات المدينين (Days Sales Outstanding)
  const dsoDays = revenue > 0 ? round2((receivables / revenue) * periodDays) : 0;

  // DIO: فترة تصريف ودوران المخزون (Days Inventory Outstanding)
  const dioDays = cogs > 0 ? round2((inventory / cogs) * periodDays) : 0;

  // DPO: فترة سداد التزامات الموردين (Days Payable Outstanding)
  const dpoDays = purchasesOrCogs > 0 ? round2((payables / purchasesOrCogs) * periodDays) : 0;

  // CCC: دورة التحويل النقدي (Cash Conversion Cycle) = DIO + DSO - DPO
  const cashConversionCycleDays = round2(dioDays + dsoDays - dpoDays);

  const currentAssets = Number(params.currentAssets || 0);
  const currentLiabilities = Number(params.currentLiabilities || 0);
  const workingCapital = round2(currentAssets - currentLiabilities);

  return {
    dsoDays,
    dioDays,
    dpoDays,
    cashConversionCycleDays,
    workingCapital
  };
}

/**
 * احتساب مؤشر السلامة المالية المؤسسية المدمج (Composite Financial Health Score: 0 - 100)
 */
export function computeCompositeHealthScore(ratios: any): CompositeHealthResult {
  const cr = Number(ratios.currentRatio || 0);
  const qr = Number(ratios.quickRatio || 0);
  const de = Number(ratios.debtToEquity || 0);
  const nm = Number(ratios.netMarginPct || 0);
  const ccc = Number(ratios.cccDays || 0);

  // 1. نسبة التداول (25 نقطة)
  let liquidityScore = 5;
  if (cr >= 2.0) liquidityScore = 25;
  else if (cr >= 1.5) liquidityScore = 20;
  else if (cr >= 1.2) liquidityScore = 15;
  else if (cr >= 1.0) liquidityScore = 10;

  // 2. السيولة السريعة (15 نقطة)
  let quickLiquidityScore = 3;
  if (qr >= 1.2) quickLiquidityScore = 15;
  else if (qr >= 1.0) quickLiquidityScore = 12;
  else if (qr >= 0.8) quickLiquidityScore = 8;

  // 3. صافي هامش الربحية (25 نقطة)
  let profitabilityScore = 0;
  if (nm >= 15) profitabilityScore = 25;
  else if (nm >= 10) profitabilityScore = 20;
  else if (nm >= 5) profitabilityScore = 15;
  else if (nm > 0) profitabilityScore = 10;

  // 4. الرافعة المالية والمديونية (20 نقطة)
  let solvencyScore = 0;
  if (de <= 1.0) solvencyScore = 20;
  else if (de <= 1.5) solvencyScore = 16;
  else if (de <= 2.0) solvencyScore = 12;
  else if (de <= 3.0) solvencyScore = 6;

  // 5. كفاءة دورة التحويل النقدي (15 نقطة)
  let efficiencyScore = 0;
  if (ccc <= 30) efficiencyScore = 15;
  else if (ccc <= 60) efficiencyScore = 12;
  else if (ccc <= 90) efficiencyScore = 9;
  else if (ccc <= 120) efficiencyScore = 5;

  const totalScore = round2(liquidityScore + quickLiquidityScore + profitabilityScore + solvencyScore + efficiencyScore);

  let status = 'DISTRESS' as 'EXCELLENT' | 'MODERATE' | 'DISTRESS';
  let statusLabelAr = 'حرج - مخاطر سيولة أو ربحية تتطلب تدخلاً عاجلاً';

  if (totalScore >= 75) {
    status = 'EXCELLENT';
    statusLabelAr = 'ممتاز ومستقر استثمارياً وتشغيلياً';
  } else if (totalScore >= 50) {
    status = 'MODERATE';
    statusLabelAr = 'مقبول ويحتاج مراقبة تشغيلية منتظمة';
  }

  return {
    score: totalScore,
    status,
    statusLabelAr,
    breakdown: {
      liquidityScore,
      quickLiquidityScore,
      profitabilityScore,
      solvencyScore,
      efficiencyScore
    }
  };
}

/**
 * تقييم المحددات الائتمانية والإنذار المبكر (Covenants & Early Warnings)
 */
export function evaluateCovenantAlerts(
  ratios: any,
  workingCapital: any,
  customRules: any = []
): CovenantAlert[] {
  const alerts: CovenantAlert[] = [];

  // فحص نسبة التداول (Current Ratio < 1.2)
  if (ratios.currentRatio < 1.2) {
    alerts.push({
      metricKey: 'current_ratio',
      actualValue: ratios.currentRatio,
      thresholdValue: 1.2,
      severity: ratios.currentRatio < 1.0 ? 'CRITICAL' : 'WARNING',
      titleAr: 'انخفاض نسبة التداول الحالية',
      messageAr: `نسبة التداول الحالية (${ratios.currentRatio}) أقل من الحد الآمن الموصى به (1.20)، مما قد يعيق سداد الالتزامات قصيرة الأجل.`,
      recommendationAr: 'إعادة جدولة الالتزامات قصيرة الأجل أو تعزيز التحصيل النقدي وضخ سيولة عاملة.'
    });
  }

  // فحص السيولة السريعة (Quick Ratio < 1.0)
  if (ratios.quickRatio < 1.0) {
    alerts.push({
      metricKey: 'quick_ratio',
      actualValue: ratios.quickRatio,
      thresholdValue: 1.0,
      severity: ratios.quickRatio < 0.8 ? 'CRITICAL' : 'WARNING',
      titleAr: 'تراجع مؤشر السيولة السريعة',
      messageAr: `مؤشر السيولة السريعة (${ratios.quickRatio}) يقل عن 1.00، مما يشير إلى الاعتماد الكبير على تصريف المخزون لتغطية الالتزامات الفورية.`,
      recommendationAr: 'تسريع دورة تحصيل الذمم المدينة والحد من تجميد السيولة في المخزون الراكد.'
    });
  }

  // فحص فترة تحصيل المدينين (DSO > 75 days)
  if (workingCapital.dsoDays > 75) {
    alerts.push({
      metricKey: 'dso_days',
      actualValue: workingCapital.dsoDays,
      thresholdValue: 75,
      severity: workingCapital.dsoDays > 90 ? 'CRITICAL' : 'WARNING',
      titleAr: 'طول فترة تحصيل الذمم المدينة (DSO)',
      messageAr: `متوسط فترة تحصيل مبيعات الآجل بلغ (${workingCapital.dsoDays}) يوماً، وهو أعلى من الحدود الائتمانية القياسية (75 يوماً).`,
      recommendationAr: 'تطبيق سياسات ائتمانية أكثر صرامة، وتقديم حوافز للخصم النقدي المبكر للعملاء.'
    });
  }

  // فحص المديونية إلى حقوق الملكية (Debt-to-Equity > 2.5)
  if (ratios.debtToEquity > 2.5) {
    alerts.push({
      metricKey: 'debt_to_equity',
      actualValue: ratios.debtToEquity,
      thresholdValue: 2.5,
      severity: 'WARNING',
      titleAr: 'ارتفاع نسبة الرافعة المالية والمديونية',
      messageAr: `نسبة المديونية إلى حقوق الملكية بلغت (${ratios.debtToEquity})، متجاوزة الحد الآمن (2.50).`,
      recommendationAr: 'الحد من الاقتراض التمويلي الجديد والاعتماد على الأرباح المحتجزة لتمويل التوسع.'
    });
  }

  // فحص دورة التحويل النقدي (CCC > 120 days)
  if (workingCapital.cashConversionCycleDays > 120) {
    alerts.push({
      metricKey: 'cash_conversion_cycle_days',
      actualValue: workingCapital.cashConversionCycleDays,
      thresholdValue: 120,
      severity: 'WARNING',
      titleAr: 'تباطؤ دورة التحويل النقدي (CCC)',
      messageAr: `دورة التحويل النقدي تستغرق (${workingCapital.cashConversionCycleDays}) يوماً لإعادة تحويل الإنفاق إلى نقدية سائلة.`,
      recommendationAr: 'التفاوض على فترات سداد أطول مع الموردين (DPO) وتسريع دوران المخزون (DIO).'
    });
  }

  // فحص الهامش الصافي السلبي (Net Margin < 0)
  if (ratios.netMarginPct < 0) {
    alerts.push({
      metricKey: 'net_margin_pct',
      actualValue: ratios.netMarginPct,
      thresholdValue: 0,
      severity: 'CRITICAL',
      titleAr: 'تسجيل صافي خسائر تشغيلية',
      messageAr: `هامش صافي الربح سالب (${ratios.netMarginPct}%)، مما يستنزف السيولة النقدية وحقوق الملكية.`,
      recommendationAr: 'مراجعة تسعير المنتجات، وضبط المصاريف الإدارية والعمومية غير الضرورية فوراً.'
    });
  }

  // فحص القواعد المخصصة إن وجدت
  for (const rule of customRules) {
    if (!rule.is_active) continue;
    const key = rule.metric_key;
    let actual = undefined;

    if (key in ratios) {
      actual = (ratios as any)[key];
    } else if (key in workingCapital) {
      actual = (workingCapital as any)[key];
    }

    if (actual !== undefined) {
      const target = Number(rule.target_value);
      let isBreached = false;
      if (rule.comparator === '<' && actual >= target) isBreached = true;
      if (rule.comparator === '<=' && actual > target) isBreached = true;
      if (rule.comparator === '>' && actual <= target) isBreached = true;
      if (rule.comparator === '>=' && actual < target) isBreached = true;

      if (isBreached) {
        alerts.push({
          metricKey: key,
          actualValue: actual,
          thresholdValue: target,
          severity: rule.severity || 'WARNING',
          titleAr: rule.title_ar || `تجاوز محدد: ${key}`,
          messageAr: `القيمة الحالية (${actual}) تجاوزت المحدد المستهدف (${target})`,
          recommendationAr: 'مراجعة الإدارة المالية والتدقيق الداخلي.'
        });
      }
    }
  }

  return alerts;
}
