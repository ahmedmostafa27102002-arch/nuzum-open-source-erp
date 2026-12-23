const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

// Mocks for database and audit log
let mockQueryRows = [];
let mockAuditLogs = [];

const dbMock = {
  queryWithTenant: async (companyId, sql, params) => {
    return { rows: mockQueryRows };
  },
  withTenantTransaction: async (companyId, callback) => {
    return await callback({
      query: async (sql, params) => ({ rows: mockQueryRows })
    });
  },
  writeAuditLog: async (companyId, userId, action, details) => {
    mockAuditLogs.push({ companyId, userId, action, details });
  }
};

const dbPath = path.resolve(__dirname, '../dist/config/db.js');
require.cache[dbPath] = {
  id: dbPath,
  filename: dbPath,
  loaded: true,
  exports: dbMock
};

const {
  calculateFinancialRatios,
  calculateWorkingCapitalCycle,
  computeCompositeHealthScore,
  evaluateCovenantAlerts
} = require('../dist/services/executiveBiService.js');

const {
  getExecutiveBiCockpit,
  getWorkingCapitalAnalytics,
  simulateFinancialScenario,
  captureBiSnapshot,
  listBiSnapshots
} = require('../dist/controllers/executiveBiController.js');

test('Executive BI: calculateFinancialRatios accurately computes liquidity, solvency & profitability', () => {
  const metrics = {
    currentAssets: 5000000,
    currentLiabilities: 2500000,
    cashAndBank: 1500000,
    receivables: 2000000,
    inventory: 1500000,
    totalAssets: 10000000,
    totalLiabilities: 4000000,
    totalEquity: 6000000,
    revenue: 12000000,
    cogs: 7200000,
    operatingExpenses: 2400000,
    netIncome: 2000000,
    depreciation: 400000
  };

  const ratios = calculateFinancialRatios(metrics);

  // Liquidity
  assert.equal(ratios.currentRatio, 2.0); // 5,000,000 / 2,500,000
  assert.equal(ratios.quickRatio, 1.4);   // (1,500,000 + 2,000,000) / 2,500,000 = 3.5M / 2.5M
  assert.equal(ratios.cashRatio, 0.6);    // 1,500,000 / 2,500,000

  // Solvency
  assert.equal(ratios.debtToEquity, 0.67); // 4M / 6M = 0.666... -> 0.67
  assert.equal(ratios.debtRatio, 0.4);     // 4M / 10M

  // Margins
  assert.equal(ratios.grossMarginPct, 40.0); // (12M - 7.2M) / 12M = 4.8M / 12M = 40%
  assert.equal(ratios.operatingMarginPct, 20.0); // (4.8M - 2.4M) / 12M = 2.4M / 12M = 20%
  assert.equal(ratios.netMarginPct, 16.67); // 2M / 12M = 16.666... -> 16.67%

  // Returns & EBITDA
  assert.equal(ratios.roaPct, 20.0); // 2M / 10M
  assert.equal(ratios.roePct, 33.33); // 2M / 6M
  assert.equal(ratios.ebitda, 2800000); // 2.4M operating income + 400k depreciation
});

test('Executive BI: calculateWorkingCapitalCycle computes DSO, DIO, DPO and CCC correctly', () => {
  const params = {
    receivables: 1000000,
    revenue: 12000000, // 32,876.71 / day -> DSO = 30.42 days
    inventory: 1200000,
    cogs: 7300000,      // 20,000 / day -> DIO = 60.00 days
    payables: 800000,
    purchases: 7300000, // DPO = 40.00 days
    currentAssets: 4000000,
    currentLiabilities: 2000000,
    periodDays: 365
  };

  const wc = calculateWorkingCapitalCycle(params);

  assert.equal(wc.dsoDays, 30.42);
  assert.equal(wc.dioDays, 60.0);
  assert.equal(wc.dpoDays, 40.0);
  // CCC = DIO + DSO - DPO = 60.0 + 30.42 - 40.0 = 50.42 days
  assert.equal(wc.cashConversionCycleDays, 50.42);
  assert.equal(wc.workingCapital, 2000000); // 4M - 2M
});

test('Executive BI: computeCompositeHealthScore scores enterprise profile appropriately', () => {
  // 1. Excellent profile
  const healthy = computeCompositeHealthScore({
    currentRatio: 2.2,
    quickRatio: 1.5,
    debtToEquity: 0.8,
    netMarginPct: 18.0,
    cccDays: 45
  });
  assert.ok(healthy.score >= 80, `Expected high score, got ${healthy.score}`);
  assert.equal(healthy.status, 'EXCELLENT');

  // 2. Distressed profile
  const distressed = computeCompositeHealthScore({
    currentRatio: 0.85,
    quickRatio: 0.5,
    debtToEquity: 4.5,
    netMarginPct: -5.0,
    cccDays: 140
  });
  assert.ok(distressed.score < 50, `Expected low distress score, got ${distressed.score}`);
  assert.equal(distressed.status, 'DISTRESS');

  // 3. Moderate profile
  const moderate = computeCompositeHealthScore({
    currentRatio: 1.3,
    quickRatio: 0.9,
    debtToEquity: 1.8,
    netMarginPct: 6.0,
    cccDays: 75
  });
  assert.ok(moderate.score >= 50 && moderate.score < 75, `Expected moderate score, got ${moderate.score}`);
  assert.equal(moderate.status, 'MODERATE');
});

test('Executive BI: evaluateCovenantAlerts detects liquidity drop, high DSO and negative margin', () => {
  const ratios = {
    currentRatio: 0.95, // Breach < 1.2
    quickRatio: 0.70,   // Breach < 1.0
    cashRatio: 0.20,
    debtToEquity: 3.2,  // Breach > 2.5
    debtRatio: 0.75,
    grossMarginPct: 12.0,
    operatingMarginPct: -2.0,
    netMarginPct: -4.5, // Negative net margin
    roaPct: -2.0,
    roePct: -6.0,
    ebitda: 50000
  };

  const workingCapital = {
    dsoDays: 85, // Breach > 75 days
    dioDays: 70,
    dpoDays: 30,
    cashConversionCycleDays: 125, // Breach > 120 days
    workingCapital: -150000
  };

  const alerts = evaluateCovenantAlerts(ratios, workingCapital);

  assert.ok(alerts.length >= 5, `Expected at least 5 alerts, got ${alerts.length}`);
  const keys = alerts.map(a => a.metricKey);
  assert.ok(keys.includes('current_ratio'));
  assert.ok(keys.includes('quick_ratio'));
  assert.ok(keys.includes('dso_days'));
  assert.ok(keys.includes('debt_to_equity'));
  assert.ok(keys.includes('net_margin_pct'));
  assert.ok(keys.includes('cash_conversion_cycle_days'));
});

test('Executive BI Controller: getExecutiveBiCockpit returns HTTP 200 with full financial dashboard', async () => {
  mockQueryRows = [
    { account_code: '1101', name_ar: 'النقدية', account_type: 'ASSET', total_debit: 250000, total_credit: 0 },
    { account_code: '1103', name_ar: 'العملاء', account_type: 'ASSET', total_debit: 120000, total_credit: 0 },
    { account_code: '1104', name_ar: 'المخزون', account_type: 'ASSET', total_debit: 80000, total_credit: 0 },
    { account_code: '2101', name_ar: 'الموردون', account_type: 'LIABILITY', total_debit: 0, total_credit: 100000 },
    { account_code: '3101', name_ar: 'رأس المال', account_type: 'EQUITY', total_debit: 0, total_credit: 250000 },
    { account_code: '4101', name_ar: 'المبيعات', account_type: 'REVENUE', total_debit: 0, total_credit: 500000 },
    { account_code: '5101', name_ar: 'تكلفة المبيعات', account_type: 'EXPENSE', total_debit: 300000, total_credit: 0 },
    { account_code: '5102', name_ar: 'مصروفات التشغيل', account_type: 'EXPENSE', total_debit: 100000, total_credit: 0 }
  ];

  let responseData = null;
  let responseStatus = null;
  const res = {
    status: (code) => {
      responseStatus = code;
      return {
        json: (data) => {
          responseData = data;
          return data;
        }
      };
    }
  };

  const req = {
    user: { id: 'usr-1', companyId: 'comp-101', roleCode: 'CFO' }
  };

  await getExecutiveBiCockpit(req, res);

  assert.equal(responseStatus, 200);
  assert.ok(responseData.success);
  assert.ok(responseData.summaryCards);
  assert.ok(responseData.summaryCards.compositeScore > 0);
  assert.ok(responseData.ratios.currentRatio > 0);
  assert.ok(responseData.workingCapital.cashConversionCycleDays !== undefined);
});

test('Executive BI Controller: getWorkingCapitalAnalytics returns HTTP 200 with CCC insights', async () => {
  mockQueryRows = [];

  let responseData = null;
  let responseStatus = null;
  const res = {
    status: (code) => {
      responseStatus = code;
      return {
        json: (data) => {
          responseData = data;
          return data;
        }
      };
    }
  };

  const req = {
    user: { id: 'usr-1', companyId: 'comp-101' }
  };

  await getWorkingCapitalAnalytics(req, res);

  assert.equal(responseStatus, 200);
  assert.ok(responseData.success);
  assert.ok(responseData.workingCapitalMetrics);
  assert.ok(responseData.insights && responseData.insights.length >= 4);
});

test('Executive BI Controller: simulateFinancialScenario performs stress test and calculates variance', async () => {
  mockQueryRows = [
    { account_code: '1101', name_ar: 'النقدية', account_type: 'ASSET', total_debit: 250000, total_credit: 0 },
    { account_code: '1103', name_ar: 'العملاء', account_type: 'ASSET', total_debit: 120000, total_credit: 0 },
    { account_code: '1104', name_ar: 'المخزون', account_type: 'ASSET', total_debit: 80000, total_credit: 0 },
    { account_code: '2101', name_ar: 'الموردون', account_type: 'LIABILITY', total_debit: 0, total_credit: 100000 },
    { account_code: '3101', name_ar: 'رأس المال', account_type: 'EQUITY', total_debit: 0, total_credit: 250000 },
    { account_code: '4101', name_ar: 'المبيعات', account_type: 'REVENUE', total_debit: 0, total_credit: 500000 },
    { account_code: '5101', name_ar: 'تكلفة المبيعات', account_type: 'EXPENSE', total_debit: 300000, total_credit: 0 },
    { account_code: '5102', name_ar: 'مصروفات التشغيل', account_type: 'EXPENSE', total_debit: 100000, total_credit: 0 }
  ];

  let responseData = null;
  let responseStatus = null;
  const res = {
    status: (code) => {
      responseStatus = code;
      return {
        json: (data) => {
          responseData = data;
          return data;
        }
      };
    }
  };

  const req = {
    user: { id: 'usr-1', companyId: 'comp-101', roleCode: 'CFO' },
    body: {
      revenueDeltaPct: -15, // 15% revenue drop
      cogsDeltaPct: 10,     // 10% cost increase
      dsoDeltaDays: 20      // 20 days slower collections
    }
  };

  await simulateFinancialScenario(req, res);

  assert.equal(responseStatus, 200);
  assert.ok(responseData.success);
  assert.ok(responseData.baseline);
  assert.ok(responseData.simulated);
  assert.ok(responseData.variance);
  // Revenue drop and cost increase should reduce net income
  assert.ok(responseData.simulated.netIncome < responseData.baseline.netIncome);
  assert.ok(responseData.variance.netIncomeDiff < 0);
});

test('Executive BI Controller: captureBiSnapshot persists record and returns HTTP 201', async () => {
  mockQueryRows = [];
  mockAuditLogs = [];

  let responseData = null;
  let responseStatus = null;
  const res = {
    status: (code) => {
      responseStatus = code;
      return {
        json: (data) => {
          responseData = data;
          return data;
        }
      };
    }
  };

  const req = {
    user: { id: 'usr-1', companyId: 'comp-101' },
    body: {
      periodType: 'MONTHLY',
      notes: 'إقفال شهري تنفيذي للربع المالي'
    }
  };

  await captureBiSnapshot(req, res);

  assert.equal(responseStatus, 201);
  assert.ok(responseData.success);
  assert.ok(responseData.snapshotId.startsWith('SNAP-'));
  assert.ok(responseData.score > 0);
  assert.equal(mockAuditLogs.length, 1);
  assert.equal(mockAuditLogs[0].action, 'CAPTURE_FINANCIAL_SNAPSHOT');
});

