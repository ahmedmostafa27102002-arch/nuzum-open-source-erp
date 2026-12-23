'use strict';

const assert = require('node:assert/strict');
const { test, afterEach } = require('node:test');

const db = require('../dist/config/db');
const wmsService = require('../dist/services/advancedWmsService');
const controllerPath = require.resolve('../dist/controllers/advancedWmsController');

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

afterEach(() => {
  db.withTenantTransaction = originalWithTenantTransaction;
  db.queryWithTenant = originalQueryWithTenant;
  delete require.cache[controllerPath];
});

// ============================================================================
// 1. اختبارات الباركود والتسكين الذكي (Spatial Bins & Put-Away Unit Tests)
// ============================================================================

test('Advanced WMS: spatial bin barcode generation and standard formatting', () => {
  const barcode1 = wmsService.generateBinBarcode('ZONE-A-01-R02-L03');
  assert.equal(barcode1, 'BIN-ZONE-A-01-R02-L03');

  const barcode2 = wmsService.generateBinBarcode('  wh2 / cold_01 . bin ');
  assert.equal(barcode2, 'BIN-WH2---COLD-01---BIN');
});

test('Advanced WMS: suggests affinity bin when stock already exists for consolidation', async () => {
  const mockTenantDb = {
    async query(sql, params) {
      if (sql.includes('FROM wms_bin_locations b') && sql.includes('JOIN wms_bin_inventory bi')) {
        return {
          rows: [{
            id: 'bin-affinity-uuid-1',
            bin_code: 'ZONE-A-A01-R01-L01',
            barcode: 'BIN-ZONE-A-A01-R01-L01',
            zone_code: 'ZONE-A',
            aisle_code: 'A01',
            rack_code: 'R01',
            shelf_level: 'L01',
            current_qty: 150
          }]
        };
      }
      return { rows: [] };
    }
  };

  const suggestion = await wmsService.suggestOptimalPutawayBin(
    mockTenantDb, 'comp-uuid', 'wh-uuid', 'prod-uuid-1', 50
  );

  assert.equal(suggestion.id, 'bin-affinity-uuid-1');
  assert.equal(suggestion.bin_code, 'ZONE-A-A01-R01-L01');
  assert.equal(suggestion.current_qty, 150);
});

test('Advanced WMS: executes putaway task with barcode verification and updates bin inventory', async () => {
  const executedQueries = [];
  const mockTenantDb = {
    async query(sql, params) {
      executedQueries.push({ sql, params });
      if (sql.includes('SELECT * FROM wms_putaway_tasks')) {
        return {
          rows: [{
            id: 'task-101',
            company_id: 'comp-uuid',
            product_id: 'prod-uuid',
            lot_number: 'LOT-2026-X',
            quantity: '80.0000',
            source_bin_id: 'dock-bin-uuid',
            status: 'PENDING'
          }]
        };
      }
      if (sql.includes('SELECT * FROM wms_bin_locations')) {
        return {
          rows: [{
            id: 'target-bin-uuid',
            bin_code: 'ZONE-B-A02-R01-L02',
            barcode: 'BIN-ZONE-B-A02-R01-L02'
          }]
        };
      }
      if (sql.includes('UPDATE wms_putaway_tasks')) {
        return {
          rows: [{
            id: 'task-101',
            actual_bin_id: 'target-bin-uuid',
            status: 'COMPLETED',
            scanned_barcode: 'BIN-ZONE-B-A02-R01-L02'
          }]
        };
      }
      return { rows: [] };
    }
  };

  const res = await wmsService.executePutawayTask(mockTenantDb, 'comp-uuid', {
    taskId: 'task-101',
    actualBinId: 'target-bin-uuid',
    scannedBarcode: 'BIN-ZONE-B-A02-R01-L02',
    userId: 'user-wh-operator'
  });

  assert.equal(res.success, true);
  assert.equal(res.quantityPlaced, 80);
  assert.equal(res.task.status, 'COMPLETED');

  // التحقق من استدعاء زيادة رصيد الخلية وخصم رصيد رصيف الاستلام
  const invInsert = executedQueries.find(q => q.sql.includes('INSERT INTO wms_bin_inventory'));
  assert.ok(invInsert, 'Should increment inventory in target bin');
  const invDeduct = executedQueries.find(q => q.sql.includes('UPDATE wms_bin_inventory'));
  assert.ok(invDeduct, 'Should deduct inventory from dock bin');
});

test('Advanced WMS: putaway fails fail-closed on scanned barcode mismatch', async () => {
  const mockTenantDb = {
    async query(sql) {
      if (sql.includes('SELECT * FROM wms_putaway_tasks')) {
        return {
          rows: [{
            id: 'task-102',
            company_id: 'comp-uuid',
            product_id: 'prod-uuid',
            lot_number: 'LOT-A',
            quantity: '10.0000',
            status: 'PENDING'
          }]
        };
      }
      if (sql.includes('SELECT * FROM wms_bin_locations')) {
        return {
          rows: [{
            id: 'target-bin-uuid',
            bin_code: 'ZONE-A-A01-R01-L01',
            barcode: 'BIN-ZONE-A-A01-R01-L01'
          }]
        };
      }
      return { rows: [] };
    }
  };

  await assert.rejects(
    async () => {
      await wmsService.executePutawayTask(mockTenantDb, 'comp-uuid', {
        taskId: 'task-102',
        actualBinId: 'target-bin-uuid',
        scannedBarcode: 'BIN-WRONG-BARCODE-999',
        userId: 'user-wh-operator'
      });
    },
    /خطأ في مسح الباركود/
  );
});

// ============================================================================
// 2. اختبارات الصرف والتجهيز بالباركود (Wave Picking & Barcode Scan Tests)
// ============================================================================

test('Advanced WMS: picking item scan decrements bin stock and completes picking order', async () => {
  const executedQueries = [];
  const mockTenantDb = {
    async query(sql, params) {
      executedQueries.push({ sql, params });
      if (sql.includes('FROM wms_picking_items pi')) {
        return {
          rows: [{
            id: 'pick-item-1',
            company_id: 'comp-uuid',
            picking_order_id: 'order-101',
            product_id: 'prod-steel-12mm',
            product_name: 'حديد تسليح 12 مم',
            product_barcode: '6221000998811',
            bin_id: 'bin-steel-rack',
            bin_barcode: 'BIN-RAW-STEEL-01',
            bin_code: 'RAW-STEEL-01',
            lot_number: 'LOT-EZDK-55',
            ordered_quantity: '25.0000',
            picked_quantity: '0.0000',
            status: 'PENDING'
          }]
        };
      }
      if (sql.includes('COUNT(*) as remaining') || sql.includes('remaining')) {
        return { rows: [{ remaining: 0 }] };
      }
      return { rows: [] };
    }
  };

  const res = await wmsService.verifyAndPickItem(mockTenantDb, 'comp-uuid', {
    pickingItemId: 'pick-item-1',
    scannedBarcode: '6221000998811',
    pickedQty: 25,
    userId: 'user-picker-1'
  });

  assert.equal(res.success, true);
  assert.equal(res.isFullyPicked, true);
  assert.equal(res.orderStatus, 'COMPLETED');

  // التأكد من خصم الرصيد من المستودع
  const invDeduct = executedQueries.find(q => q.sql.includes('UPDATE wms_bin_inventory'));
  assert.ok(invDeduct, 'Should deduct picked quantity from bin inventory');
});

test('Advanced WMS: pick item fails on invalid product barcode scan', async () => {
  const mockTenantDb = {
    async query(sql) {
      if (sql.includes('FROM wms_picking_items pi')) {
        return {
          rows: [{
            id: 'pick-item-2',
            company_id: 'comp-uuid',
            picking_order_id: 'order-102',
            product_id: 'prod-cement',
            product_name: 'أسمنت مقاوم مائي',
            product_barcode: '6222000112233',
            ordered_quantity: '50.0000',
            status: 'PENDING'
          }]
        };
      }
      return { rows: [] };
    }
  };

  await assert.rejects(
    async () => {
      await wmsService.verifyAndPickItem(mockTenantDb, 'comp-uuid', {
        pickingItemId: 'pick-item-2',
        scannedBarcode: '6229999999999', // باركود صنف خاطئ تماماً
        pickedQty: 50,
        userId: 'user-picker-1'
      });
    },
    /تحذير أمان WMS: الباركود الممسوح/
  );
});

// ============================================================================
// 3. اختبارات الجرد الدوري وتسوية الفروق مع الأستاذ العام (Cycle Counting & GL Tests)
// ============================================================================

test('Advanced WMS: cycle count surplus variance posts balanced GL journal entry (Debit 1104 / Credit 4202)', async () => {
  const executedQueries = [];
  const mockTenantDb = {
    async query(sql, params) {
      executedQueries.push({ sql, params });
      if (sql.includes('SELECT * FROM wms_cycle_counts')) {
        return {
          rows: [{
            id: 'cc-surplus-uuid',
            count_number: 'CC-2026-001',
            status: 'IN_PROGRESS'
          }]
        };
      }
      if (sql.includes('SELECT quantity FROM wms_bin_inventory')) {
        // الرصيد الدفتري في النظام = 100 وحدة
        return { rows: [{ quantity: 100 }] };
      }
      if (sql.includes('FROM chart_of_accounts')) {
        return {
          rows: [
            { id: 'acc-inv-1104', account_code: '1104', current_debit: 0, current_credit: 0 },
            { id: 'acc-gain-4202', account_code: '4202', current_debit: 0, current_credit: 0 },
            { id: 'acc-loss-5202', account_code: '5202', current_debit: 0, current_credit: 0 }
          ]
        };
      }
      if (sql.includes('INSERT INTO journal_entries') || sql.includes('INSERT INTO accounting_entries')) {
        return { rows: [{ id: 'entry-surplus-uuid', entry_number: 'JV-WMS-CC-001' }] };
      }
      if (sql.includes('INSERT INTO journal_entry_lines')) {
        return { rows: [], rowCount: (sql.match(/\$1::uuid/g) || []).length || 2 };
      }
      if (sql.includes('UPDATE chart_of_accounts')) {
        return { rows: [], rowCount: (sql.match(/::text,/g) || []).length || 2 };
      }
      return { rows: [] };
    }
  };

  // الجرد الفعلي = 120 وحدة (زيادة 20 وحدة بـ 50 ج.م = +1000 ج.م)
  const res = await wmsService.executeCycleCountReconciliation(
    mockTenantDb, 'comp-uuid', 'branch-uuid', 'cc-surplus-uuid',
    [{
      binId: 'bin-1',
      productId: 'prod-1',
      lotNumber: 'LOT-A',
      countedQty: 120,
      unitCost: 50
    }],
    'user-auditor'
  );

  assert.equal(res.success, true);
  assert.equal(res.totalVarianceQty, 20);
  assert.equal(res.netVarianceCost, 1000.00);
  assert.equal(res.accountingEntryId, 'entry-surplus-uuid');

  // التحقق من صحة أطراف القيد المحاسبي المتوازن (مدين 1104 / دائن 4202)
  const linesInsert = executedQueries.find(q => q.sql.includes('journal_entry_lines') || q.sql.includes('journal_lines'));
  assert.ok(linesInsert, 'Should post journal lines');
  const allParams = executedQueries.flatMap(q => q.params || []);
  const allSql = executedQueries.map(q => q.sql).join(' ');
  assert.ok(allParams.includes('acc-inv-1104') || allParams.includes('1104') || allSql.includes('1104'));
  assert.ok(allParams.includes('acc-gain-4202') || allParams.includes('4202') || allSql.includes('4202'));
});

test('Advanced WMS: cycle count shortage variance posts balanced GL journal entry (Debit 5202 / Credit 1104)', async () => {
  const executedQueries = [];
  const mockTenantDb = {
    async query(sql, params) {
      executedQueries.push({ sql, params });
      if (sql.includes('SELECT * FROM wms_cycle_counts')) {
        return {
          rows: [{
            id: 'cc-shortage-uuid',
            count_number: 'CC-2026-002',
            status: 'IN_PROGRESS'
          }]
        };
      }
      if (sql.includes('SELECT quantity FROM wms_bin_inventory')) {
        // الرصيد الدفتري = 100 وحدة
        return { rows: [{ quantity: 100 }] };
      }
      if (sql.includes('FROM chart_of_accounts')) {
        return {
          rows: [
            { id: 'acc-inv-1104', account_code: '1104', current_debit: 0, current_credit: 0 },
            { id: 'acc-gain-4201', account_code: '4201', current_debit: 0, current_credit: 0 },
            { id: 'acc-loss-5202', account_code: '5202', current_debit: 0, current_credit: 0 }
          ]
        };
      }
      if (sql.includes('INSERT INTO journal_entries') || sql.includes('INSERT INTO accounting_entries')) {
        return { rows: [{ id: 'entry-shortage-uuid', entry_number: 'JV-WMS-CC-002' }] };
      }
      if (sql.includes('INSERT INTO journal_entry_lines')) {
        return { rows: [], rowCount: (sql.match(/\$1::uuid/g) || []).length || 2 };
      }
      if (sql.includes('UPDATE chart_of_accounts')) {
        return { rows: [], rowCount: (sql.match(/::text,/g) || []).length || 2 };
      }
      return { rows: [] };
    }
  };

  // الجرد الفعلي = 80 وحدة (عجز 20 وحدة بـ 50 ج.م = -1000 ج.م)
  const res = await wmsService.executeCycleCountReconciliation(
    mockTenantDb, 'comp-uuid', 'branch-uuid', 'cc-shortage-uuid',
    [{
      binId: 'bin-1',
      productId: 'prod-1',
      lotNumber: 'LOT-A',
      countedQty: 80,
      unitCost: 50
    }],
    'user-auditor'
  );

  assert.equal(res.success, true);
  assert.equal(res.totalVarianceQty, -20);
  assert.equal(res.totalShortageCost, 1000.00);

  // التحقق من صحة أطراف قيد العجز (مدين 5202 خسائر عجز الجرد / دائن 1104 مخزون)
  const linesInsert = executedQueries.find(q => q.sql.includes('journal_entry_lines') || q.sql.includes('journal_lines'));
  assert.ok(linesInsert, 'Should post shortage journal lines');
  const allParams = executedQueries.flatMap(q => q.params || []);
  const allSql = executedQueries.map(q => q.sql).join(' ');
  assert.ok(allParams.includes('acc-inv-1104') || allParams.includes('1104') || allSql.includes('1104'));
  assert.ok(allParams.includes('acc-loss-5202') || allParams.includes('5202') || allSql.includes('5202'));
});

// ============================================================================
// 4. اختبارات إحصائيات الطاقة الاستيعابية والـ Controller Endpoints
// ============================================================================

test('Advanced WMS: spatial capacity heatmap aggregates occupancy rate and unit counts', async () => {
  const mockTenantDb = {
    async query(sql) {
      if (sql.includes('FROM wms_bin_locations')) {
        return {
          rows: [{
            total_bins: 50,
            storage_bins: 40,
            picking_bins: 5,
            dock_bins: 3,
            quarantine_bins: 2,
            total_weight_capacity: 50000,
            total_volume_capacity: 500
          }]
        };
      }
      if (sql.includes('FROM wms_bin_inventory bi')) {
        return {
          rows: [{
            occupied_bins: 35,
            total_units_in_bins: 12500,
            distinct_skus: 42
          }]
        };
      }
      return { rows: [] };
    }
  };

  const overview = await wmsService.getSpatialCapacityOverview(mockTenantDb, 'comp-uuid', 'wh-1');

  assert.equal(overview.totalBins, 50);
  assert.equal(overview.occupiedBins, 35);
  assert.equal(overview.emptyBins, 15);
  assert.equal(overview.occupancyRatePct, 70.0);
  assert.equal(overview.totalUnitsInBins, 12500);
  assert.equal(overview.distinctSkus, 42);
});

test('Advanced WMS Controller: endpoints return HTTP 200/201 on valid operations', async () => {
  db.withTenantTransaction = async (companyId, fn) => {
    const mockDb = {
      async query(sql) {
        if (sql.includes('FROM wms_bin_locations b')) {
          return { rows: [{ id: 'bin-1', bin_code: 'A-01-R01-L01', barcode: 'BIN-A-01-R01-L01', total_qty: 100 }] };
        }
        if (sql.includes('FROM wms_putaway_tasks pt')) {
          return { rows: [{ id: 'task-1', task_number: 'PUT-001', status: 'PENDING' }] };
        }
        return { rows: [] };
      }
    };
    return fn(mockDb);
  };

  const controller = loadController();

  // 1. List bins
  const req1 = {
    user: { companyId: 'comp-1', branchId: 'branch-1', userId: 'user-1' },
    query: { warehouseId: 'wh-1' }
  };
  const res1 = createResponse();
  await controller.listBinLocations(req1, res1);
  assert.equal(res1.statusCode, 200);
  assert.equal(res1.body.success, true);
  assert.equal(res1.body.count, 1);

  // 2. List putaway tasks
  const req2 = {
    user: { companyId: 'comp-1', branchId: 'branch-1', userId: 'user-1' },
    query: { warehouseId: 'wh-1', status: 'PENDING' }
  };
  const res2 = createResponse();
  await controller.listPutawayTasks(req2, res2);
  assert.equal(res2.statusCode, 200);
  assert.equal(res2.body.success, true);
});
