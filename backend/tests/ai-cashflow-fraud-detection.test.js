'use strict';

const assert = require('node:assert/strict');
const { test, afterEach, beforeEach } = require('node:test');
const database = require('../dist/config/db');

const controllerPath = require.resolve('../dist/controllers/predictiveAiFraudController');
function loadController() {
  delete require.cache[controllerPath];
  return require(controllerPath);
}

function createResponse() {
  return {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
    setHeader() {}
  };
}

const originalQueryWithTenant = database.queryWithTenant;
const originalWithTenantTransaction = database.withTenantTransaction;
const originalWriteAuditLog = database.writeAuditLog;

beforeEach(() => {
  database.writeAuditLog = async () => {};
});

afterEach(() => {
  database.queryWithTenant = originalQueryWithTenant;
  database.withTenantTransaction = originalWithTenantTransaction;
  database.writeAuditLog = originalWriteAuditLog;
  delete require.cache[controllerPath];
});

test('AI Cash Flow Forecasting: calculates 30-day liquidity horizon, burn rate, and runway', async () => {
  const companyId = 'comp-ai-test-100';

  database.withTenantTransaction = async (cid, callback) => {
    const mockClient = {
      query: async (sql, params) => {
        if (sql.includes('chart_of_accounts') && sql.includes('1101')) {
          return { rows: [{ net_cash: '350000.00' }] };
        }
        if (sql.includes('FROM invoices')) {
          return {
            rows: [
              { invoice_number: 'INV-2026-101', total_amount: '120000.00', due_date: '2026-11-10' },
              { invoice_number: 'INV-2026-102', total_amount: '80000.00', due_date: '2026-11-20' }
            ]
          };
        }
        if (sql.includes('INSERT INTO ai_cashflow_forecasts')) {
          return { rows: [{ id: 'f-uuid-9901' }] };
        }
        if (sql.includes('INSERT INTO ai_cashflow_forecast_lines')) {
          return { rows: [] };
        }
        return { rows: [] };
      }
    };
    return callback(mockClient);
  };

  const { generateCashFlowForecast } = loadController();
  const req = {
    companyId,
    body: { horizonDays: 30 }
  };
  const res = createResponse();

  await generateCashFlowForecast(req, res);

  assert.equal(res.statusCode, 201);
  assert.equal(res.body.success, true);
  const f = res.body.forecast;
  assert.equal(f.id, 'f-uuid-9901');
  assert.equal(f.horizonDays, 30);
  assert.equal(f.openingCashBalance, 350000.00);
  assert.ok(f.projectedInflows > 0, 'Projected inflows must be positive');
  assert.ok(f.projectedOutflows > 0, 'Projected outflows must be positive');
  assert.ok(f.monthlyBurnRate > 0, 'Burn rate must be positive');
  assert.ok(f.runwayMonths > 0, 'Runway must be positive');
  assert.equal(f.confidenceScore, 94.50);
});

test('Benford Law Analysis: utility correctly extracts digits and audit flags abnormal distribution', async () => {
  const { extractLeadingDigit } = loadController();

  assert.equal(extractLeadingDigit(9850.50), 9);
  assert.equal(extractLeadingDigit(120.00), 1);
  assert.equal(extractLeadingDigit(0.0045), 4);
  assert.equal(extractLeadingDigit(-7800), 7);
  assert.equal(extractLeadingDigit(0), null);

  const companyId = 'comp-ai-test-100';

  database.withTenantTransaction = async (cid, callback) => {
    const mockClient = {
      query: async (sql, params) => {
        if (sql.includes('INSERT INTO ai_financial_anomalies')) {
          return {
            rows: [{
              id: 'anom-benford-01',
              rule_code: params[1],
              severity: params[2],
              risk_score: params[6],
              status: params[8]
            }]
          };
        }
        return { rows: [] };
      }
    };
    return callback(mockClient);
  };

  const { runFinancialAnomalyAudit } = loadController();
  const req = {
    companyId,
    body: {
      // Skewed amounts: mostly starting with 9
      sampleAmounts: [
        9100, 9200, 9300, 9400, 9500, 9600, 9700, 9800, 9900, 9950,
        9150, 9250, 9350, 9450, 9550, 9650, 9750, 9850, 9920, 9980
      ]
    }
  };
  const res = createResponse();

  await runFinancialAnomalyAudit(req, res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.ok(res.body.audit.benfordChiSquare > 15.51, 'Chi square should exceed threshold on skewed data');
  assert.ok(res.body.audit.anomaliesFlaggedCount >= 1, 'Should flag Benford anomaly');
  const anom = res.body.audit.anomalies.find(a => a.rule_code === 'BENFORD_DEVIATION');
  assert.ok(anom, 'Must contain BENFORD_DEVIATION');
  assert.equal(anom.severity, 'HIGH');
  assert.equal(anom.risk_score, 85);
});

test('Split Transaction Detector (Smurfing): flags multiple invoices just below approval threshold', async () => {
  const companyId = 'comp-ai-test-100';

  database.withTenantTransaction = async (cid, callback) => {
    const mockClient = {
      query: async (sql, params) => {
        if (sql.includes('INSERT INTO ai_financial_anomalies')) {
          return {
            rows: [{
              id: 'anom-split-01',
              rule_code: params[1],
              severity: params[2],
              risk_score: params[6],
              status: params[8]
            }]
          };
        }
        return { rows: [] };
      }
    };
    return callback(mockClient);
  };

  const { runFinancialAnomalyAudit } = loadController();
  const req = {
    companyId,
    body: {
      sampleAmounts: [1000, 2000, 3000, 4000, 5000], // Normal
      vendorInvoices: [
        { id: 'VINV-01', vendor: 'SUP-99', ref: 'INV-991', amount: 9850, date: '2026-11-01' },
        { id: 'VINV-02', vendor: 'SUP-99', ref: 'INV-992', amount: 9900, date: '2026-11-01' },
        { id: 'VINV-03', vendor: 'SUP-99', ref: 'INV-993', amount: 9750, date: '2026-11-02' }
      ]
    }
  };
  const res = createResponse();

  await runFinancialAnomalyAudit(req, res);

  assert.equal(res.statusCode, 200);
  const splitAnom = res.body.audit.anomalies.find(a => a.rule_code === 'SPLIT_TRANSACTION_THRESHOLD');
  assert.ok(splitAnom, 'Must flag split transaction threshold evasion');
  assert.equal(splitAnom.severity, 'CRITICAL');
  assert.equal(splitAnom.risk_score, 95);
});

test('Off-Hours High-Value Entry: flags manual entries posted at midnight or early morning', async () => {
  const companyId = 'comp-ai-test-100';

  database.withTenantTransaction = async (cid, callback) => {
    const mockClient = {
      query: async (sql, params) => {
        if (sql.includes('INSERT INTO ai_financial_anomalies')) {
          return {
            rows: [{
              id: 'anom-offhours-01',
              rule_code: params[1],
              severity: params[2],
              risk_score: params[6],
              status: params[8]
            }]
          };
        }
        return { rows: [] };
      }
    };
    return callback(mockClient);
  };

  const { runFinancialAnomalyAudit } = loadController();
  const req = {
    companyId,
    body: {
      manualEntries: [
        { id: 'JE-9901', ref: 'JE-MIDNIGHT-01', amount: 95000, hour: 3, isWeekend: false }
      ]
    }
  };
  const res = createResponse();

  await runFinancialAnomalyAudit(req, res);

  assert.equal(res.statusCode, 200);
  const offHoursAnom = res.body.audit.anomalies.find(a => a.rule_code === 'OFF_HOURS_MANUAL_ENTRY');
  assert.ok(offHoursAnom, 'Must detect off-hours manual journal entry');
  assert.equal(offHoursAnom.severity, 'HIGH');
  assert.equal(offHoursAnom.risk_score, 80);
});

test('Anomaly Investigation Lifecycle: updates status to RESOLVED_CONFIRMED_FRAUD with auditor notes', async () => {
  const companyId = 'comp-ai-test-100';
  const anomalyId = 'anom-12345';

  database.withTenantTransaction = async (cid, callback) => {
    const mockClient = {
      query: async (sql, params) => {
        if (sql.includes('UPDATE ai_financial_anomalies')) {
          return {
            rows: [{
              id: anomalyId,
              company_id: companyId,
              status: params[0],
              investigation_notes: params[1],
              resolved_at: '2026-11-02T23:00:00Z'
            }]
          };
        }
        if (sql.includes('ai_financial_anomalies') && (sql.includes('WHERE id = $1') || sql.includes('SELECT'))) {
          return {
            rows: [{ id: anomalyId, company_id: companyId, status: 'OPEN' }]
          };
        }
        return { rows: [] };
      }
    };
    return callback(mockClient);
  };

  const { updateAnomalyStatus } = loadController();
  const req = {
    companyId,
    params: { id: anomalyId },
    body: {
      status: 'RESOLVED_CONFIRMED_FRAUD',
      investigationNotes: 'تم إثبات تعمد الموظف تجزئة أوامر الشراء وإحالته للشؤون القانونية'
    }
  };
  const res = createResponse();

  await updateAnomalyStatus(req, res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.anomaly.status, 'RESOLVED_CONFIRMED_FRAUD');
  assert.equal(res.body.anomaly.investigation_notes, req.body.investigationNotes);
});

test('Executive Safety Metrics: aggregates risk posture, runway, and compliance score', async () => {
  const companyId = 'comp-ai-test-100';

  database.queryWithTenant = async (cid, sql, params) => {
    if (sql.includes('FROM ai_financial_anomalies')) {
      return {
        rows: [{
          total_anomalies: '14',
          open_anomalies: '3',
          critical_alerts: '1',
          benford_incidents: '1',
          split_incidents: '2'
        }]
      };
    }
    return { rows: [] };
  };

  const { getAiExecutiveSafetyMetrics } = loadController();
  const req = { companyId };
  const res = createResponse();

  await getAiExecutiveSafetyMetrics(req, res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  const m = res.body.metrics;
  assert.equal(m.openAnomaliesCount, 3);
  assert.equal(m.criticalAlertsCount, 1);
  assert.equal(m.totalAnomaliesLogged, 14);
  assert.ok(m.overallRiskScore >= 12 && m.overallRiskScore <= 100);
  assert.equal(m.cashRunwayMonths, 8.4);
});
