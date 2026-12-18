'use strict';

const assert = require('node:assert/strict');
const { test, afterEach } = require('node:test');
const database = require('../dist/config/db');
const ledgerService = require('../dist/services/ledgerService');

const controllerPath = require.resolve('../dist/controllers/manufacturingEngineController');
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
    setHeader() { }
  };
}

const originalQueryWithTenant = database.queryWithTenant;
const originalWithTenantTransaction = database.withTenantTransaction;
const originalWriteAuditLog = database.writeAuditLog;
const originalRecordAndPostJournalEntry = ledgerService.recordAndPostJournalEntry;

afterEach(() => {
  database.queryWithTenant = originalQueryWithTenant;
  database.withTenantTransaction = originalWithTenantTransaction;
  database.writeAuditLog = originalWriteAuditLog;
  ledgerService.recordAndPostJournalEntry = originalRecordAndPostJournalEntry;
  delete require.cache[controllerPath];
});

test('BOM Validation: rejects missing items, circular self-references, zero qty, and invalid scrap %', async () => {
  const { upsertEnterpriseBomItem } = loadController();

  const reqUser = {
    userId: 'u1',
    companyId: 'comp-10',
    branchId: 'br-1',
    fullName: 'مدير المصنع',
    roleCode: 'ADMIN'
  };

  // 1. Missing finishedProductId or componentProductId
  const req1 = {
    user: reqUser,
    body: { finishedProductId: '', componentProductId: '' }
  };
  const res1 = createResponse();
  await upsertEnterpriseBomItem(req1, res1);
  assert.equal(res1.statusCode, 400);
  assert.match(res1.body.error, /يجب تحديد المنتج التام/);

  // 2. Circular self-reference (finishedProductId === componentProductId)
  const req2 = {
    user: reqUser,
    body: { finishedProductId: 'prod-same', componentProductId: 'prod-same', qtyPerUnit: 2 }
  };
  const res2 = createResponse();
  await upsertEnterpriseBomItem(req2, res2);
  assert.equal(res2.statusCode, 400);
  assert.match(res2.body.error, /لا يمكن أن يكون المنتج التام مكوناً لنفسه/);

  // 3. Zero or negative qty
  const req3 = {
    user: reqUser,
    body: { finishedProductId: 'prod-A', componentProductId: 'prod-B', qtyPerUnit: 0 }
  };
  const res3 = createResponse();
  await upsertEnterpriseBomItem(req3, res3);
  assert.equal(res3.statusCode, 400);
  assert.match(res3.body.error, /الكمية المطلوبة للوحدة/);

  // 4. Invalid scrap % (>= 100 or < 0)
  const req4 = {
    user: reqUser,
    body: { finishedProductId: 'prod-A', componentProductId: 'prod-B', qtyPerUnit: 1, scrapPct: 105 }
  };
  const res4 = createResponse();
  await upsertEnterpriseBomItem(req4, res4);
  assert.equal(res4.statusCode, 400);
  assert.match(res4.body.error, /نسبة الهالك المعياري/);
});

test('BOM Operations: upsert saves component with scrap % and lists grouped by finished product', async () => {
  database.withTenantTransaction = async (companyId, callback) => {
    const mockClient = {
      query: async (sql, params) => {
        if (sql.includes('SELECT id, sku, name_ar FROM products WHERE id = $1')) {
          return { rowCount: 1, rows: [{ id: params[0], sku: 'FP-LAPTOP', name_ar: 'حاسوب محمول للأعمال' }] };
        }
        if (sql.includes('cost_price FROM products WHERE id = $1')) {
          return { rowCount: 1, rows: [{ id: params[0], sku: 'CP-RAM', name_ar: 'شريحة ذاكرة DDR5 16GB', cost_price: 1500 }] };
        }
        if (sql.includes('INSERT INTO manufacturing_bom_items')) {
          return {
            rowCount: 1,
            rows: [{
              id: 'bom-001',
              company_id: companyId,
              finished_product_id: params[1],
              component_product_id: params[2],
              qty_per_unit: params[3],
              scrap_pct: params[4],
              routing_stage: params[5],
              unit_of_measure: params[6],
              notes: params[7]
            }]
          };
        }
        return { rowCount: 0, rows: [] };
      }
    };
    return callback(mockClient);
  };
  database.writeAuditLog = async () => { };

  const { upsertEnterpriseBomItem } = loadController();

  const req = {
    user: { userId: 'u1', companyId: 'comp-10', branchId: 'br-1', fullName: 'مهندس التشغيل' },
    body: {
      finishedProductId: 'fp-1',
      componentProductId: 'cp-1',
      qtyPerUnit: 2,
      scrapPct: 5,
      routingStage: 'STAGE_1_SMT_ASSEMBLY',
      unitOfMeasure: 'PCS',
      notes: 'تركيب دقيق على خط التجميع'
    }
  };
  const res = createResponse();
  await upsertEnterpriseBomItem(req, res);

  assert.equal(res.statusCode, 201);
  assert.equal(res.body.bomItem.finishedSku, 'FP-LAPTOP');
  assert.equal(res.body.bomItem.componentSku, 'CP-RAM');
  assert.equal(Number(res.body.bomItem.qty_per_unit), 2);
  assert.equal(Number(res.body.bomItem.scrap_pct), 5);

  // Test listEnterpriseBoms groups components per finished product
  database.queryWithTenant = async () => ({
    rows: [
      {
        bomItemId: 'b1',
        finishedProductId: 'fp-1',
        finishedSku: 'FP-LAPTOP',
        finishedName: 'حاسوب محمول للأعمال',
        finishedCostPrice: 20000,
        finishedSalePrice: 28000,
        finishedStock: 15,
        componentProductId: 'cp-1',
        componentSku: 'CP-RAM',
        componentName: 'شريحة ذاكرة DDR5',
        componentUnitCost: 1500,
        componentStock: 50,
        qtyPerUnit: 2,
        scrapPct: 5,
        routingStage: 'STAGE_1',
        unitOfMeasure: 'PCS',
        notes: '',
        createdAt: '2026-11-01',
        estimatedLineCost: 3150.00 // 2 * 1.05 * 1500 = 3150
      },
      {
        bomItemId: 'b2',
        finishedProductId: 'fp-1',
        finishedSku: 'FP-LAPTOP',
        finishedName: 'حاسوب محمول للأعمال',
        finishedCostPrice: 20000,
        finishedSalePrice: 28000,
        finishedStock: 15,
        componentProductId: 'cp-2',
        componentSku: 'CP-SSD',
        componentName: 'قرص تخزين NVMe 1TB',
        componentUnitCost: 2200,
        componentStock: 30,
        qtyPerUnit: 1,
        scrapPct: 0,
        routingStage: 'STAGE_1',
        unitOfMeasure: 'PCS',
        notes: '',
        createdAt: '2026-11-01',
        estimatedLineCost: 2200.00
      }
    ]
  });

  const { listEnterpriseBoms } = loadController();
  const resList = createResponse();
  await listEnterpriseBoms({ user: req.user }, resList);

  assert.equal(resList.statusCode, 200);
  assert.equal(resList.body.boms.length, 1);
  assert.equal(resList.body.boms[0].componentsCount, 2);
  assert.equal(resList.body.boms[0].totalEstimatedMaterialCost, 5350.00); // 3150 + 2200
});

test('Work Orders: create validates qty, prevents duplicates, and allows cancellation of in-progress order', async () => {
  let insertedWo = null;
  database.withTenantTransaction = async (companyId, callback) => {
    const mockClient = {
      query: async (sql, params) => {
        if (sql.includes('SELECT id, sku, name_ar FROM products')) {
          return { rowCount: 1, rows: [{ id: params[0], sku: 'FP-LAPTOP', name_ar: 'حاسوب محمول' }] };
        }
        if (sql.includes('SELECT id FROM manufacturing_work_orders WHERE company_id = $1 AND work_order_number = $2')) {
          if (params[1] === 'WO-DUP-01') {
            return { rowCount: 1, rows: [{ id: 'wo-existing' }] };
          }
          return { rowCount: 0, rows: [] };
        }
        if (sql.includes('SELECT cp.name_ar, b.qty_per_unit')) {
          return { rowCount: 1, rows: [{ name_ar: 'شريحة رام', qty_per_unit: 2 }] };
        }
        if (sql.includes('INSERT INTO manufacturing_work_orders')) {
          insertedWo = {
            id: 'wo-101',
            company_id: companyId,
            work_order_number: params[2],
            finished_product_id: params[3],
            qty_planned: params[7],
            direct_labor_cost: params[8],
            overhead_cost: params[9],
            status: 'IN_PROGRESS'
          };
          return { rowCount: 1, rows: [insertedWo] };
        }
        return { rowCount: 0, rows: [] };
      }
    };
    return callback(mockClient);
  };
  database.writeAuditLog = async () => { };

  const { createEnterpriseWorkOrder } = loadController();

  const reqUser = { userId: 'u1', companyId: 'comp-10', branchId: 'br-1', fullName: 'مسؤول المصنع' };

  // 1. Reject non-positive qty
  const reqZero = { user: reqUser, body: { finishedProductId: 'fp-1', qtyPlanned: 0 } };
  const resZero = createResponse();
  await createEnterpriseWorkOrder(reqZero, resZero);
  assert.equal(resZero.statusCode, 400);
  assert.match(resZero.body.error, /الكمية المخطط إنتاجها/);

  // 2. Reject duplicate work order code
  const reqDup = { user: reqUser, body: { finishedProductId: 'fp-1', workOrderNumber: 'WO-DUP-01', qtyPlanned: 5 } };
  const resDup = createResponse();
  await createEnterpriseWorkOrder(reqDup, resDup);
  assert.equal(resDup.statusCode, 400);
  assert.match(resDup.body.error, /DUPLICATE_WORK_ORDER_CODE/);

  // 3. Create valid work order
  const reqValid = {
    user: reqUser,
    body: {
      finishedProductId: 'fp-1',
      workOrderNumber: 'WO-2026-0099',
      qtyPlanned: 10,
      directLaborCost: 4000,
      overheadCost: 2500,
      notes: 'إنتاج للدفعة الربع سنوية'
    }
  };
  const resValid = createResponse();
  await createEnterpriseWorkOrder(reqValid, resValid);
  assert.equal(resValid.statusCode, 201);
  assert.equal(resValid.body.workOrder.work_order_number, 'WO-2026-0099');
  assert.equal(resValid.body.workOrder.status, 'IN_PROGRESS');

  // 4. Cancel in-progress work order
  database.withTenantTransaction = async (companyId, callback) => {
    const mockClient = {
      query: async (sql, params) => {
        if (sql.includes('FROM manufacturing_work_orders WHERE id = $1')) {
          return { rowCount: 1, rows: [{ id: params[0], work_order_number: 'WO-2026-0099', status: 'IN_PROGRESS' }] };
        }
        if (sql.includes('UPDATE manufacturing_work_orders SET status = \'CANCELLED\'')) {
          return { rowCount: 1, rows: [] };
        }
        return { rowCount: 0, rows: [] };
      }
    };
    return callback(mockClient);
  };

  const { cancelEnterpriseWorkOrder } = loadController();
  const reqCancel = { user: reqUser, params: { id: 'wo-101' } };
  const resCancel = createResponse();
  await cancelEnterpriseWorkOrder(reqCancel, resCancel);
  assert.equal(resCancel.statusCode, 200);
  assert.match(resCancel.body.message, /تم إلغاء أمر التشغيل بنجاح/);
});

test('Backflushing Safety: execution rejects with INSUFFICIENT_RAW_MATERIAL when stock is below requirement', async () => {
  database.withTenantTransaction = async (companyId, callback) => {
    const mockClient = {
      query: async (sql, params) => {
        if (sql.includes('FROM manufacturing_work_orders WHERE id = $1')) {
          return {
            rowCount: 1,
            rows: [{
              id: 'wo-101',
              work_order_number: 'WO-2026-001',
              finished_product_id: 'fp-1',
              qty_planned: 10,
              status: 'IN_PROGRESS'
            }]
          };
        }
        if (sql.includes('SELECT component_product_id AS "componentProductId"')) {
          return {
            rowCount: 1,
            rows: [{ componentProductId: 'cp-raw-alu', qtyPerUnit: 5, scrapPct: 10 }]
          };
        }
        if (sql.includes('FROM products WHERE id = $1')) {
          // Required: 10 units * 5 qtyPerUnit * 1.10 scrap = 55 units
          // Available in stock: only 20 units!
          return {
            rowCount: 1,
            rows: [{ id: 'cp-raw-alu', sku: 'RAW-ALU', name_ar: 'قضبان ألومنيوم صناعي', current_qty: 20, cost_price: 300 }]
          };
        }
        return { rowCount: 0, rows: [] };
      }
    };
    return callback(mockClient);
  };

  const { executeWorkOrderBackflushAndCosting } = loadController();

  const req = {
    user: { userId: 'u1', companyId: 'comp-10', branchId: 'br-1' },
    body: {
      workOrderId: 'wo-101',
      qtyProduced: 10
    }
  };
  const res = createResponse();
  await executeWorkOrderBackflushAndCosting(req, res);

  assert.equal(res.statusCode, 400);
  assert.match(res.body.error, /INSUFFICIENT_RAW_MATERIAL/);
  assert.match(res.body.error, /قضبان ألومنيوم صناعي/);
  assert.match(res.body.error, /المطلوب شامل الهالك: 55/);
});

test('Full Backflush Execution: updates stock movements, posts balanced journal entry, and prevents duplicate replay', async () => {
  const stockMovements = [];
  const productStockUpdates = [];
  let postedJournalEntry = null;

  database.withTenantTransaction = async (companyId, callback) => {
    const mockClient = {
      query: async (sql, params) => {
        if (sql.includes('FROM manufacturing_work_orders WHERE id = $1')) {
          return {
            rowCount: 1,
            rows: [{
              id: 'wo-101',
              work_order_number: 'WO-2026-PROD-01',
              finished_product_id: 'fp-1',
              cost_center_id: 'cc-factory',
              qty_planned: 4,
              direct_labor_cost: 2000.00,
              overhead_cost: 1000.00,
              status: 'IN_PROGRESS'
            }]
          };
        }
        if (sql.includes('SELECT component_product_id AS "componentProductId"')) {
          return {
            rowCount: 1,
            rows: [{ componentProductId: 'cp-metal', qtyPerUnit: 2, scrapPct: 0 }]
          };
        }
        if (sql.includes('FROM products WHERE id = $1')) {
          // Available stock: 100 units at 500 EGP
          return {
            rowCount: 1,
            rows: [{ id: 'cp-metal', sku: 'CP-METAL', name_ar: 'هيكل معدني', current_qty: 100, cost_price: 500 }]
          };
        }
        if (sql.includes('UPDATE products') && sql.includes('current_qty = current_qty - $1')) {
          productStockUpdates.push({ type: 'DEDUCT', qty: params[0], productId: params[1] });
          return { rowCount: 1, rows: [] };
        }
        if (sql.includes('INSERT INTO stock_movements')) {
          const mvtType = sql.includes("'OUT'") ? 'OUT' : 'IN';
          stockMovements.push({
            movementType: mvtType,
            quantity: params[3],
            ref: params[4]
          });
          return { rowCount: 1, rows: [] };
        }
        if (sql.includes('UPDATE products') && sql.includes('current_qty = current_qty + $1')) {
          productStockUpdates.push({ type: 'ADD_FINISHED', qty: params[0], productId: params[2] });
          return { rowCount: 1, rows: [{ id: params[2] }] };
        }
        if (sql.includes('INSERT INTO manufacturing_work_orders') || sql.includes('ON CONFLICT (company_id, work_order_number)')) {
          return { rowCount: 1, rows: [] };
        }
        if (sql.includes('UPDATE cost_centers SET actual_spent = actual_spent + $1')) {
          return { rowCount: 1, rows: [] };
        }
        return { rowCount: 0, rows: [] };
      }
    };
    return callback(mockClient);
  };

  database.writeAuditLog = async () => { };

  ledgerService.recordAndPostJournalEntry = async (client, payload) => {
    postedJournalEntry = {
      journalEntryId: 'je-mfg-888',
      entryNumber: payload.entryNumber,
      sourceModule: payload.sourceModule,
      lines: payload.lines
    };
    return postedJournalEntry;
  };

  const { executeWorkOrderBackflushAndCosting } = loadController();

  // Scenario: 4 good units + 1 scrap unit.
  // Total units = 5.
  // Each unit needs 2 of CP-METAL = 10 units consumed.
  // Raw materials cost = 10 * 500 = 5000 EGP.
  // Direct labor = 2000 EGP.
  // Overhead = 1000 EGP.
  // Total manufacturing cost = 5000 + 2000 + 1000 = 8000 EGP.
  // Unit cost = 8000 / 5 = 1600 EGP per unit.
  // Good production cost = 4 * 1600 = 6400 EGP.
  // Scrap loss cost = 1 * 1600 = 1600 EGP.
  const req = {
    user: { userId: 'u1', companyId: 'comp-10', branchId: 'br-1' },
    body: {
      workOrderId: 'wo-101',
      qtyProduced: 4,
      scrapQty: 1,
      directLaborCost: 2000,
      overheadCost: 1000
    }
  };
  const res = createResponse();
  await executeWorkOrderBackflushAndCosting(req, res);

  assert.equal(res.statusCode, 201);
  assert.equal(res.body.goodQty, 4);
  assert.equal(res.body.scrapQty, 1);
  assert.equal(res.body.unitCost, 1600.00);
  assert.equal(res.body.totalCost, 8000.00);

  // Check inventory stock movements
  assert.equal(stockMovements.length, 2);
  const outMvt = stockMovements.find(m => m.movementType === 'OUT');
  assert.ok(outMvt);
  assert.equal(outMvt.quantity, 10); // 5 total units * 2 per unit
  assert.equal(outMvt.ref, 'WO-2026-PROD-01-BF');

  const inMvt = stockMovements.find(m => m.movementType === 'IN');
  assert.ok(inMvt);
  assert.equal(inMvt.quantity, 4); // 4 good finished units
  assert.equal(inMvt.ref, 'WO-2026-PROD-01');

  // Verify Balanced Double-Entry Accounting Lines
  assert.ok(postedJournalEntry);
  const lines = postedJournalEntry.lines;

  const debitFinishedGoods = lines.find(l => l.accountCode === '1104' && l.debit > 0);
  const debitScrap = lines.find(l => l.accountCode === '5103' && l.debit > 0);
  const creditMaterials = lines.find(l => l.accountCode === '1104' && l.credit > 0);
  const creditLabor = lines.find(l => l.accountCode === '5102' && l.credit > 0);
  const creditOverhead = lines.find(l => l.accountCode === '5103' && l.credit > 0);

  assert.equal(debitFinishedGoods.debit, 6400.00);
  assert.equal(debitScrap.debit, 1600.00);
  assert.equal(creditMaterials.credit, 5000.00);
  assert.equal(creditLabor.credit, 2000.00);
  assert.equal(creditOverhead.credit, 1000.00);

  const totalDebits = lines.reduce((s, l) => s + l.debit, 0);
  const totalCredits = lines.reduce((s, l) => s + l.credit, 0);
  assert.equal(totalDebits, 8000.00);
  assert.equal(totalCredits, 8000.00);
  assert.equal(totalDebits, totalCredits); // Perfectly balanced!

  // Re-execution check: ALREADY_COMPLETED protection
  database.withTenantTransaction = async (companyId, callback) => {
    const mockClient = {
      query: async () => ({
        rowCount: 1,
        rows: [{ id: 'wo-101', status: 'COMPLETED' }]
      })
    };
    return callback(mockClient);
  };

  const { executeWorkOrderBackflushAndCosting: execAgain } = loadController();
  const resReplay = createResponse();
  await execAgain(req, resReplay);
  assert.equal(resReplay.statusCode, 400);
  assert.match(resReplay.body.error, /ALREADY_COMPLETED/);
});
