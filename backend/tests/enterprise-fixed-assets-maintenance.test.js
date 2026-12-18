'use strict';

const assert = require('node:assert/strict');
const { test, afterEach } = require('node:test');

const db = require('../dist/config/db');
const ledgerService = require('../dist/services/ledgerService');
const fixedAssetsService = require('../dist/services/enterpriseFixedAssetsService');
const controllerPath = require.resolve('../dist/controllers/enterpriseFixedAssetsController');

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
    }
  };
}

const originalWithTenantTransaction = db.withTenantTransaction;
const originalQueryWithTenant = db.queryWithTenant;
const originalRecordAndPostJournalEntry = ledgerService.recordAndPostJournalEntry;

afterEach(() => {
  db.withTenantTransaction = originalWithTenantTransaction;
  db.queryWithTenant = originalQueryWithTenant;
  ledgerService.recordAndPostJournalEntry = originalRecordAndPostJournalEntry;
  delete require.cache[controllerPath];
});

// ============================================================================
// 1. اختبارات محرك احتساب الأرباح والخسائر الرأسمالية (Capital Gains/Losses Unit Tests)
// ============================================================================

test('Fixed Assets: calculateDisposalGainOrLoss calculates capital gain correctly and balances journal', () => {
  // تكلفة الشراء: 100,000 ج.م، مجمع الإهلاك: 40,000 ج.م (القيمة الدفترية = 60,000 ج.م)
  // سعر البيع (المتحصلات): 75,000 ج.م
  // الربح الرأسمالي = 75,000 - 60,000 = +15,000 ج.م
  const res = fixedAssetsService.calculateDisposalGainOrLoss(
    100000, 40000, 75000, '1102', 'AST-CNC-01', 'ماكينة خراطة CNC'
  );

  assert.equal(res.netBookValue, 60000);
  assert.equal(res.proceeds, 75000);
  assert.equal(res.gainOrLoss, 15000);
  assert.equal(res.isGain, true);
  assert.equal(res.isLoss, false);

  // التحقق من توازن القيد المحاسبي بالمليم
  const totalDebit = res.journalLines.reduce((acc, l) => acc + l.debit, 0);
  const totalCredit = res.journalLines.reduce((acc, l) => acc + l.credit, 0);
  assert.equal(totalDebit, 115000);
  assert.equal(totalCredit, 115000);
  assert.equal(totalDebit, totalCredit);

  // التحقق من وجود الحسابات: مدين بنك 1102 (75k)، مدين مجمع 1202 (40k)، دائن أصل 1201 (100k)، دائن أرباح 4203 (15k)
  const bankLine = res.journalLines.find(l => l.accountCode === '1102');
  assert.equal(bankLine.debit, 75000);
  const accDepLine = res.journalLines.find(l => l.accountCode === '1202');
  assert.equal(accDepLine.debit, 40000);
  const assetCostLine = res.journalLines.find(l => l.accountCode === '1201');
  assert.equal(assetCostLine.credit, 100000);
  const gainLine = res.journalLines.find(l => l.accountCode === '4203');
  assert.equal(gainLine.credit, 15000);
});

test('Fixed Assets: calculateDisposalGainOrLoss calculates capital loss correctly and balances journal', () => {
  // تكلفة الشراء: 80,000 ج.م، مجمع الإهلاك: 20,000 ج.م (القيمة الدفترية = 60,000 ج.م)
  // سعر البيع (المتحصلات): 45,000 ج.م
  // الخسارة الرأسمالية = 45,000 - 60,000 = -15,000 ج.م
  const res = fixedAssetsService.calculateDisposalGainOrLoss(
    80000, 20000, 45000, '1102', 'AST-TRK-01', 'سيارة نقل جامبو'
  );

  assert.equal(res.netBookValue, 60000);
  assert.equal(res.gainOrLoss, -15000);
  assert.equal(res.isGain, false);
  assert.equal(res.isLoss, true);

  const totalDebit = res.journalLines.reduce((acc, l) => acc + l.debit, 0);
  const totalCredit = res.journalLines.reduce((acc, l) => acc + l.credit, 0);
  assert.equal(totalDebit, 80000);
  assert.equal(totalCredit, 80000);
  assert.equal(totalDebit, totalCredit);

  const lossLine = res.journalLines.find(l => l.accountCode === '5203');
  assert.equal(lossLine.debit, 15000);
});

test('Fixed Assets: scrapping with zero proceeds produces pure capital loss of entire remaining book value', () => {
  // تكهين أصل متهالك بالكامل دون أي عائد بيعي (Proceeds = 0)
  // تكلفة الشراء: 50,000 ج.م، مجمع الإهلاك: 35,000 ج.م (القيمة الدفترية = 15,000 ج.م)
  const res = fixedAssetsService.calculateDisposalGainOrLoss(
    50000, 35000, 0, '1102', 'AST-OLD-01', 'معدة قديمة للتكهين'
  );

  assert.equal(res.netBookValue, 15000);
  assert.equal(res.proceeds, 0);
  assert.equal(res.gainOrLoss, -15000);
  assert.equal(res.isLoss, true);

  const totalDebit = res.journalLines.reduce((acc, l) => acc + l.debit, 0);
  const totalCredit = res.journalLines.reduce((acc, l) => acc + l.credit, 0);
  assert.equal(totalDebit, 50000);
  assert.equal(totalCredit, 50000);
});

// ============================================================================
// 2. اختبارات معالجة قيود الصيانة (Maintenance Journal Lines Tests)
// ============================================================================

test('Fixed Assets: buildMaintenanceJournalLines generates correct entries for EXPENSED vs CAPITALIZED', () => {
  // 1. صيانة دورية تشغيلية (EXPENSED): مدين 5105 / دائن 1102
  const expLines = fixedAssetsService.buildMaintenanceJournalLines(
    'EXPENSED', 6500, 'AST-GEN-01', 'مولد كهرباء', '1102'
  );
  assert.equal(expLines.length, 2);
  assert.equal(expLines[0].accountCode, '5105');
  assert.equal(expLines[0].debit, 6500);
  assert.equal(expLines[1].accountCode, '1102');
  assert.equal(expLines[1].credit, 6500);

  // 2. عمرة وصيانة رأسمالية (CAPITALIZED): مدين 1201 / دائن 1102
  const capLines = fixedAssetsService.buildMaintenanceJournalLines(
    'CAPITALIZED', 45000, 'AST-LINE-01', 'خط إنتاج', '1102'
  );
  assert.equal(capLines.length, 2);
  assert.equal(capLines[0].accountCode, '1201');
  assert.equal(capLines[0].debit, 45000);
  assert.equal(capLines[1].accountCode, '1102');
  assert.equal(capLines[1].credit, 45000);
});

// ============================================================================
// 3. اختبارات Controller Endpoints للبيع والنقل والصيانة
// ============================================================================

test('Fixed Assets Controller: disposeOrScrapFixedAsset updates asset status and posts balanced journal', async () => {
  ledgerService.recordAndPostJournalEntry = async (_client, params) => {
    return { id: 'je-uuid-disp-1', entryNumber: params.entryNumber };
  };

  const executedQueries = [];
  db.withTenantTransaction = async (companyId, fn) => {
    const mockDb = {
      async query(sql, params) {
        executedQueries.push({ sql, params });
        if (sql.includes('SELECT * FROM fixed_assets WHERE id = $1')) {
          return {
            rows: [{
              id: 'asset-uuid-1',
              company_id: companyId,
              branch_id: 'branch-1',
              asset_code: 'AST-CAR-01',
              asset_name: 'سيارة إدارة',
              purchase_cost: '120000.00',
              accumulated_depreciation: '50000.00',
              status: 'ACTIVE'
            }]
          };
        }
        if (sql.includes('UPDATE fixed_assets')) {
          return {
            rows: [{
              id: 'asset-uuid-1',
              asset_name: 'سيارة إدارة',
              status: 'DISPOSED',
              disposal_proceeds: '80000.00',
              net_book_value: '0.00'
            }]
          };
        }
        if (sql.includes('INSERT INTO audit_logs')) {
          return { rows: [] };
        }
        return { rows: [] };
      }
    };
    return fn(mockDb);
  };

  const controller = loadController();
  const req = {
    user: { companyId: 'comp-1', branchId: 'branch-1', userId: 'user-1' },
    params: { id: 'asset-uuid-1' },
    body: {
      disposalDate: '2026-11-03',
      disposalType: 'SOLD',
      proceeds: 80000,
      paymentAccountCode: '1102'
    }
  };
  const res = createResponse();

  await controller.disposeOrScrapFixedAsset(req, res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.data.asset.status, 'DISPOSED');
  assert.equal(res.body.data.calculation.isGain, true);
  assert.equal(res.body.data.calculation.gainOrLoss, 10000); // 80k - (120k - 50k) = +10k
});

test('Fixed Assets Controller: transferFixedAsset logs transfer and updates asset location', async () => {
  db.withTenantTransaction = async (companyId, fn) => {
    const mockDb = {
      async query(sql) {
        if (sql.includes('SELECT * FROM fixed_assets')) {
          return {
            rows: [{
              id: 'asset-uuid-2',
              asset_name: 'معدة حفر هيدروليكية',
              branch_id: 'branch-cairo',
              cost_center_id: 'cc-cairo',
              custodian_employee_id: 'emp-1',
              status: 'ACTIVE'
            }]
          };
        }
        if (sql.includes('INSERT INTO asset_transfers')) {
          return {
            rows: [{
              id: 'trf-1',
              transfer_number: 'TRF-99001',
              from_branch_id: 'branch-cairo',
              to_branch_id: 'branch-alex'
            }]
          };
        }
        if (sql.includes('UPDATE fixed_assets')) {
          return {
            rows: [{
              id: 'asset-uuid-2',
              asset_name: 'معدة حفر هيدروليكية',
              branch_id: 'branch-alex'
            }]
          };
        }
        return { rows: [] };
      }
    };
    return fn(mockDb);
  };

  const controller = loadController();
  const req = {
    user: { companyId: 'comp-1', branchId: 'branch-1', userId: 'user-1' },
    params: { id: 'asset-uuid-2' },
    body: {
      toBranchId: 'branch-alex',
      toCostCenterId: 'cc-alex',
      toCustodianId: 'emp-2',
      reason: 'نقل لمشروع الإسكندرية الجديد'
    }
  };
  const res = createResponse();

  await controller.transferFixedAsset(req, res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.data.transfer.transfer_number, 'TRF-99001');
});

test('Fixed Assets Controller: completeMaintenanceOrderAndPostCost capitalizes overhaul cost into asset value', async () => {
  ledgerService.recordAndPostJournalEntry = async (_client, params) => {
    return { id: 'je-uuid-mnt-1', entryNumber: params.entryNumber };
  };

  const executedQueries = [];
  db.withTenantTransaction = async (companyId, fn) => {
    const mockDb = {
      async query(sql, params) {
        executedQueries.push({ sql, params });
        if (sql.includes('FROM asset_maintenance_orders mo')) {
          return {
            rows: [{
              id: 'm-ord-1',
              company_id: companyId,
              branch_id: 'branch-1',
              asset_id: 'asset-1',
              order_number: 'MNT-001',
              cost_treatment: 'CAPITALIZED',
              maintenance_cost: '30000.00',
              status: 'SCHEDULED',
              asset_code: 'AST-PLANT-01',
              asset_name: 'خط تعبئة آلي',
              purchase_cost: '200000.00',
              net_book_value: '120000.00'
            }]
          };
        }
        if (sql.includes('UPDATE fixed_assets')) {
          return { rows: [] };
        }
        if (sql.includes('UPDATE asset_maintenance_orders')) {
          return {
            rows: [{
              id: 'm-ord-1',
              status: 'COMPLETED',
              maintenance_cost: '30000.00'
            }]
          };
        }
        return { rows: [] };
      }
    };
    return fn(mockDb);
  };

  const controller = loadController();
  const req = {
    user: { companyId: 'comp-1', branchId: 'branch-1', userId: 'user-1' },
    params: { id: 'm-ord-1' },
    body: { actualCost: 30000, creditAccountCode: '1102' }
  };
  const res = createResponse();

  await controller.completeMaintenanceOrderAndPostCost(req, res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.data.isCapitalized, true);

  // التأكد من استدعاء زيادة القيمة الرأسمالية والدفترية للأصل
  const assetUpd = executedQueries.find(q => q.sql.includes('UPDATE fixed_assets') && q.sql.includes('purchase_cost'));
  assert.ok(assetUpd, 'Should increment purchase cost and net book value on capitalized maintenance');
});

test('Fixed Assets Controller: getAssetLifecycleHistory aggregates asset info, maintenance, and transfers', async () => {
  db.queryWithTenant = async (companyId, sql) => {
    if (sql.includes('FROM fixed_assets fa')) {
      return {
        rows: [{
          id: 'asset-hist-1',
          asset_code: 'AST-CRANE-01',
          asset_name: 'ونش برجي 50 طن',
          status: 'ACTIVE'
        }]
      };
    }
    if (sql.includes('FROM asset_maintenance_orders mo')) {
      return {
        rows: [{ id: 'm-1', order_number: 'MNT-101', title: 'صيانة دورية هيدروليك', status: 'COMPLETED' }]
      };
    }
    if (sql.includes('FROM asset_transfers t')) {
      return {
        rows: [{ id: 't-1', transfer_number: 'TRF-201', reason: 'نقل لموقع العاصمة' }]
      };
    }
    return { rows: [] };
  };

  const controller = loadController();
  const req = {
    user: { companyId: 'comp-1', branchId: 'branch-1', userId: 'user-1' },
    params: { id: 'asset-hist-1' }
  };
  const res = createResponse();

  await controller.getAssetLifecycleHistory(req, res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.data.asset.asset_code, 'AST-CRANE-01');
  assert.equal(res.body.data.maintenanceOrders.length, 1);
  assert.equal(res.body.data.transfers.length, 1);
});
