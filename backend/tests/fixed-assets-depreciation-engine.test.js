'use strict';

const assert = require('node:assert/strict');
const { test, beforeEach, afterEach } = require('node:test');
const database = require('../dist/config/db');
const ledgerService = require('../dist/services/ledgerService');

const controllerPath = require.resolve('../dist/controllers/fixedAssetsController');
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
const originalRecordAndPostJournalEntry = ledgerService.recordAndPostJournalEntry;

afterEach(() => {
  database.queryWithTenant = originalQueryWithTenant;
  database.withTenantTransaction = originalWithTenantTransaction;
  ledgerService.recordAndPostJournalEntry = originalRecordAndPostJournalEntry;
  delete require.cache[controllerPath];
});

test('registerFixedAsset validates required fields, costs, salvage value, and duplicate codes', async () => {
  database.queryWithTenant = async () => ({ rows: [] });
  const { registerFixedAsset } = loadController();

  const req = {
    user: { userId: '11111111-1111-4111-8111-111111111111', companyId: '22222222-2222-4222-8222-222222222222', branchId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' },
    body: { assetCode: '', assetName: '', purchaseCost: 0 }
  };
  const res = createResponse();
  await registerFixedAsset(req, res);
  assert.equal(res.statusCode, 400);
  assert.match(res.body.error, /بيانات الأصل غير مكتملة/);

  // Negative purchase cost
  req.body.assetCode = 'FA-01';
  req.body.assetName = 'ماكينة إنتاج';
  req.body.purchaseCost = -1000;
  const res2 = createResponse();
  await registerFixedAsset(req, res2);
  assert.equal(res2.statusCode, 400);
  assert.match(res2.body.error, /أكبر من صفر/);

  // Salvage value >= purchase cost
  req.body.purchaseCost = 100000;
  req.body.salvageValue = 120000;
  const res3 = createResponse();
  await registerFixedAsset(req, res3);
  assert.equal(res3.statusCode, 400);
  assert.match(res3.body.error, /القيمة التخريدية/);

  // Duplicate asset code
  database.queryWithTenant = async () => ({ rows: [{ id: 'existing-asset' }] });
  const { registerFixedAsset: registerDup } = loadController();
  req.body.salvageValue = 10000;
  const res4 = createResponse();
  await registerDup(req, res4);
  assert.equal(res4.statusCode, 400);
  assert.match(res4.body.error, /مسجل مسبقاً/);
});

test('registerFixedAsset successfully inserts active asset with net_book_value equal to cost', async () => {
  database.queryWithTenant = async () => ({ rows: [] });

  let insertedRow = null;
  database.withTenantTransaction = async (companyId, callback) => {
    const mockClient = {
      query: async (sql, params) => {
        if (sql.includes('INSERT INTO fixed_assets')) {
          insertedRow = {
            id: 'fa-uuid-1',
            company_id: companyId,
            branch_id: params[1],
            asset_code: params[2],
            asset_name: params[3],
            category: params[4],
            purchase_cost: params[7],
            salvage_value: params[8],
            depreciation_rate: params[9],
            accumulated_depreciation: '0.00',
            net_book_value: params[7],
            status: 'ACTIVE'
          };
          return { rows: [insertedRow] };
        }
        return { rows: [] };
      }
    };
    return callback(mockClient);
  };

  const { registerFixedAsset } = loadController();

  const req = {
    user: { userId: '11111111-1111-4111-8111-111111111111', companyId: '22222222-2222-4222-8222-222222222222', branchId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' },
    body: {
      assetCode: 'FA-LINE-01',
      assetName: 'خط تغليف وتعبئة آلي',
      category: 'EQUIPMENT',
      purchaseCost: 600000,
      salvageValue: 60000,
      depreciationRate: 20
    }
  };
  const res = createResponse();
  await registerFixedAsset(req, res);

  assert.equal(res.statusCode, 201);
  assert.equal(res.body.success, true);
  assert.equal(res.body.asset.asset_code, 'FA-LINE-01');
  assert.equal(res.body.asset.status, 'ACTIVE');
  assert.equal(res.body.asset.net_book_value, 600000);
});

test('previewMonthlyDepreciation calculates straight-line depreciation respecting salvage value', async () => {
  database.queryWithTenant = async (companyId, sql) => {
    if (sql.includes('SELECT r.*')) {
      return { rows: [] }; // Not run yet
    }
    if (sql.includes('SELECT \n        fa.*')) {
      return {
        rows: [
          {
            id: 'fa-1',
            asset_code: 'FA-VEH-01',
            asset_name: 'سيارة توزيع بضائع',
            category: 'VEHICLES',
            purchase_cost: '240000',
            salvage_value: '24000', // Depreciable = 216,000
            depreciation_rate: '20.00', // 20% annual = 43,200/yr = 3,600/mo
            net_book_value: '200000',
            cost_center_code: 'CC-DIST',
            cost_center_name: 'قطاع التوزيع'
          },
          {
            id: 'fa-2',
            asset_code: 'FA-SRV-01',
            asset_name: 'سيرفر بيانات رئيسي',
            category: 'IT_HARDWARE',
            purchase_cost: '120000',
            salvage_value: '0',
            depreciation_rate: '33.33', // 33.33% annual = 39,996/yr = 3,333/mo
            net_book_value: '120000',
            cost_center_code: 'CC-IT',
            cost_center_name: 'إدارة نظم المعلومات'
          }
        ]
      };
    }
    return { rows: [] };
  };

  const { previewMonthlyDepreciation } = loadController();

  const req = {
    user: { companyId: '22222222-2222-4222-8222-222222222222' },
    query: { month: '2026-10' }
  };
  const res = createResponse();
  await previewMonthlyDepreciation(req, res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.alreadyRun, false);
  assert.equal(res.body.assetsCount, 2);

  // Asset 1: (240000 - 24000) * 0.20 / 12 = 3600
  const v1 = res.body.assets.find(a => a.assetCode === 'FA-VEH-01');
  assert.equal(v1.monthlyDepreciation, 3600);
  assert.equal(v1.newNetValue, 196400);

  // Asset 2: 120000 * 0.3333 / 12 = 3333
  const v2 = res.body.assets.find(a => a.assetCode === 'FA-SRV-01');
  assert.equal(v2.monthlyDepreciation, 3333);

  // Cost Center breakdown
  assert.equal(res.body.costCenterBreakdown.length, 2);
  const total = res.body.totalDepreciation;
  assert.equal(total, 6933);
});

test('runAndPostMonthlyDepreciation posts balanced entry Debit 5103 / Credit 1202 and tracks runs', async () => {
  let capturedJournalPayload = null;
  ledgerService.recordAndPostJournalEntry = async (client, payload) => {
    capturedJournalPayload = payload;
    return { id: 'je-dep-uuid', entryNumber: payload.entryNumber };
  };

  let updatedAssets = [];
  let updatedCostCenters = [];
  let insertedRun = null;

  database.withTenantTransaction = async (companyId, callback) => {
    const mockClient = {
      query: async (sql, params) => {
        if (sql.includes('SELECT id FROM asset_depreciation_runs')) {
          return { rows: [] }; // No duplicate
        }
        if (sql.includes('SELECT \n          fa.*')) {
          return {
            rows: [
              {
                id: 'fa-1',
                asset_code: 'FA-VEH-01',
                asset_name: 'سيارة توزيع',
                purchase_cost: '240000',
                salvage_value: '24000',
                depreciation_rate: '20.00',
                net_book_value: '240000',
                cost_center_id: 'cc-dist-uuid',
                cost_center_code: 'CC-DIST'
              }
            ]
          };
        }
        if (sql.includes('UPDATE fixed_assets')) {
          updatedAssets.push(params);
          return { rows: [] };
        }
        if (sql.includes('UPDATE cost_centers')) {
          updatedCostCenters.push(params);
          return { rows: [] };
        }
        if (sql.includes('INSERT INTO asset_depreciation_runs')) {
          insertedRun = {
            id: 'run-uuid-1',
            month_label: params[2],
            journal_entry_id: params[3],
            assets_count: params[4],
            total_depreciation: params[5]
          };
          return { rows: [insertedRun] };
        }
        return { rows: [] };
      }
    };
    return callback(mockClient);
  };

  const { runAndPostMonthlyDepreciation } = loadController();

  const req = {
    user: { userId: '11111111-1111-4111-8111-111111111111', companyId: '22222222-2222-4222-8222-222222222222', branchId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' },
    body: { month: '2026-10' }
  };
  const res = createResponse();
  await runAndPostMonthlyDepreciation(req, res);

  assert.equal(res.statusCode, 201);
  assert.equal(res.body.success, true);
  assert.equal(res.body.totalDepreciation, 3600);
  assert.equal(res.body.assetsCount, 1);

  // Verify journal entry structure: Debit 5103 / Credit 1202
  assert.ok(capturedJournalPayload);
  assert.equal(capturedJournalPayload.lines.length, 2);
  const debitLine = capturedJournalPayload.lines.find(l => l.debit > 0);
  const creditLine = capturedJournalPayload.lines.find(l => l.credit > 0);
  assert.equal(debitLine.accountCode, '5103'); // مصروفات التشغيل وإهلاك الأصول الثابتة
  assert.equal(debitLine.debit, 3600);
  assert.equal(creditLine.accountCode, '1202'); // مجمع إهلاك الأصول الثابتة
  assert.equal(creditLine.credit, 3600);

  // Verify asset update
  assert.equal(updatedAssets.length, 1);
  assert.equal(updatedAssets[0][0], 3600); // actualDep
  assert.equal(updatedAssets[0][1], 236400); // newNet

  // Verify cost center update
  assert.equal(updatedCostCenters.length, 1);
  assert.equal(updatedCostCenters[0][0], 3600);
});

test('runAndPostMonthlyDepreciation rejects duplicate execution for the same month', async () => {
  database.withTenantTransaction = async (companyId, callback) => {
    const mockClient = {
      query: async (sql) => {
        if (sql.includes('SELECT id FROM asset_depreciation_runs')) {
          return { rows: [{ id: 'already-existing-run' }] }; // Duplicate!
        }
        return { rows: [] };
      }
    };
    return callback(mockClient);
  };

  const { runAndPostMonthlyDepreciation } = loadController();

  const req = {
    user: { userId: '11111111-1111-4111-8111-111111111111', companyId: '22222222-2222-4222-8222-222222222222', branchId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' },
    body: { month: '2026-10' }
  };
  const res = createResponse();
  await runAndPostMonthlyDepreciation(req, res);

  assert.ok(res.statusCode === 409 || res.statusCode === 500);
  assert.match(res.body.error, /مسبقاً ولا يمكن تكراره/);
});

test('listFixedAssets aggregates totals and calculates monthly run rate', async () => {
  database.queryWithTenant = async () => ({
    rows: [
      { id: 'fa-1', purchase_cost: '500000', salvage_value: '50000', accumulated_depreciation: '100000', net_book_value: '400000', depreciation_rate: '12.00', status: 'ACTIVE' },
      { id: 'fa-2', purchase_cost: '200000', salvage_value: '20000', accumulated_depreciation: '180000', net_book_value: '20000', depreciation_rate: '20.00', status: 'FULLY_DEPRECIATED' }
    ]
  });

  const { listFixedAssets } = loadController();

  const req = {
    user: { companyId: '22222222-2222-4222-8222-222222222222' },
    query: {}
  };
  const res = createResponse();
  await listFixedAssets(req, res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.assets.length, 2);

  const kpis = res.body.kpis;
  assert.equal(kpis.totalPurchaseCost, 700000);
  assert.equal(kpis.totalAccumulatedDepreciation, 280000);
  assert.equal(kpis.totalNetBookValue, 420000);
  assert.equal(kpis.activeAssetsCount, 1);
  assert.equal(kpis.fullyDepreciatedCount, 1);
  // Active monthly run rate: (500000 - 50000) * 0.12 / 12 = 4500
  assert.equal(kpis.monthlyRunRate, 4500);
});

