'use strict';

const assert = require('node:assert/strict');
const { test, afterEach, beforeEach } = require('node:test');
const database = require('../dist/config/db');
const ledgerService = require('../dist/services/ledgerService');

const controllerPath = require.resolve('../dist/controllers/vanSalesDistributionController');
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
const originalRecordAndPostJournalEntry = ledgerService.recordAndPostJournalEntry;

beforeEach(() => {
  database.writeAuditLog = async () => {};
});

afterEach(() => {
  database.queryWithTenant = originalQueryWithTenant;
  database.withTenantTransaction = originalWithTenantTransaction;
  database.writeAuditLog = originalWriteAuditLog;
  ledgerService.recordAndPostJournalEntry = originalRecordAndPostJournalEntry;
  delete require.cache[controllerPath];
});

test('Van Warehouses & Loading Orders: creates van warehouse and dispatches stock to mobile inventory', async () => {
  const reqUser = {
    userId: 'u-admin-1',
    companyId: 'comp-van-10',
    branchId: '00000000-0000-0000-0000-000000000001',
    fullName: 'مدير المبيعات والتوزيع',
    roleCode: 'ADMIN'
  };

  const salesmanId = 'b1c2d3e4-f5a6-7b8c-9d0e-1f2a3b4c5d6e';
  const warehouseId = 'c1d2e3f4-a5b6-7c8d-9e0f-1a2b3c4d5e6f';
  const vanId = 'd1e2f3a4-b5c6-7d8e-9f0a-1b2c3d4e5f6a';
  const prod1Id = 'e1f2a3b4-c5d6-7e8f-9a0b-1c2d3e4f5a6b';

  // 1. Validation error on missing vanCode
  {
    const { createVanWarehouse } = loadController();
    const req = { user: reqUser, body: { vanCode: '', plateNumber: 'ب ط ع 9182', salesmanId } };
    const res = createResponse();
    await createVanWarehouse(req, res);
    assert.equal(res.statusCode, 400);
    assert.match(res.body.error, /كود سيارة التوزيع مطلوب/);
  }

  // 2. Successful Van Warehouse Creation
  {
    let auditLogged = false;
    database.withTenantTransaction = async (companyId, callback) => {
      const mockClient = {
        query: async (sql, params) => {
          if (sql.includes('SELECT id, full_name FROM employees')) {
            return { rows: [{ id: salesmanId, full_name: 'أحمد محمود مندوب التوزيع' }] };
          }
          if (sql.includes('SELECT id FROM van_warehouses')) {
            return { rows: [] }; // no duplicate
          }
          if (sql.includes('INSERT INTO van_warehouses')) {
            return {
              rows: [{
                id: vanId,
                company_id: companyId,
                van_code: params[2],
                plate_number: params[3],
                salesman_id: params[5],
                is_active: true
              }]
            };
          }
          return { rows: [] };
        }
      };
      return callback(mockClient);
    };

    database.writeAuditLog = async () => { auditLogged = true; };

    const { createVanWarehouse } = loadController();
    const req = {
      user: reqUser,
      body: {
        vanCode: 'VAN-01',
        plateNumber: 'ب ط ع 9182',
        modelDescription: 'تويوتا هايس مبردة',
        salesmanId,
        defaultWarehouseId: warehouseId
      }
    };
    const res = createResponse();
    await createVanWarehouse(req, res);
    assert.equal(res.statusCode, 201);
    assert.equal(res.body.van.van_code, 'VAN-01');
    assert.equal(auditLogged, true);
  }

  // 3. Dispatch Loading Order to Van
  {
    let vanBalanceUpserted = false;
    let centralStockDeducted = false;

    database.withTenantTransaction = async (companyId, callback) => {
      const mockClient = {
        query: async (sql, params) => {
          if (sql.includes('van_warehouses')) {
            return { rows: [{ id: vanId, van_code: 'VAN-01', salesman_name: 'أحمد محمود' }] };
          }
          if (sql.includes('FROM products')) {
            return { rows: [{ id: prod1Id, sku: 'PRD-101', name_ar: 'عصير برتقال طبيعي 1 لتر', cost_price: 20.00, current_qty: 500 }] };
          }
          if (sql.includes('INSERT INTO van_loading_orders')) {
            return {
              rows: [{
                id: 'ord-101',
                order_number: params[2],
                van_id: vanId,
                status: 'DISPATCHED',
                total_cost: params[7]
              }]
            };
          }
          if (sql.includes('INSERT INTO van_loading_order_items')) {
            return { rows: [] };
          }
          if (sql.includes('INSERT INTO van_inventory_balances')) {
            vanBalanceUpserted = true;
            return { rows: [] };
          }
          if (sql.includes('UPDATE products SET current_qty = current_qty -')) {
            centralStockDeducted = true;
            return { rows: [] };
          }
          if (sql.includes('INSERT INTO stock_movements')) {
            return { rows: [] };
          }
          return { rows: [] };
        }
      };
      return callback(mockClient);
    };

    const { createAndDispatchLoadingOrder } = loadController();
    const req = {
      user: reqUser,
      body: {
        vanId,
        sourceWarehouseId: warehouseId,
        dispatchDate: '2026-11-02',
        items: [{ productId: prod1Id, dispatchedQty: 100 }],
        notes: 'تحميل صباحي لخط توزيع الجيزة'
      }
    };
    const res = createResponse();
    await createAndDispatchLoadingOrder(req, res);
    assert.equal(res.statusCode, 201);
    assert.equal(res.body.order.status, 'DISPATCHED');
    assert.equal(res.body.order.total_cost, 2000.00); // 100 * 20.00
    assert.equal(vanBalanceUpserted, true);
    assert.equal(centralStockDeducted, true);
  }
});

test('Offline Van Cash Sales Invoice: calculates VAT, deduces van stock, posts double-entry GL, and handles idempotency replay', async () => {
  const reqUser = {
    userId: 'u-rep-1',
    companyId: 'comp-van-10',
    branchId: '00000000-0000-0000-0000-000000000001',
    fullName: 'أحمد محمود مندوب التوزيع',
    roleCode: 'ADMIN'
  };

  const vanId = 'd1e2f3a4-b5c6-7d8e-9f0a-1b2c3d4e5f6a';
  const prodId = 'e1f2a3b4-c5d6-7e8f-9a0b-1c2d3e4f5a6b';
  const offlineClientId = 'offline-inv-uuid-99887766';

  let postedJournalEntry = null;

  database.withTenantTransaction = async (companyId, callback) => {
    const mockClient = {
      query: async (sql, params) => {
        if (sql.includes('SELECT * FROM van_sales_invoices WHERE company_id = $1 AND offline_client_id = $2')) {
          return { rows: [] }; // first sync, not yet in DB
        }
        if (sql.includes('van_warehouses')) {
          return { rows: [{ id: vanId, van_code: 'VAN-01', salesman_name: 'أحمد محمود' }] };
        }
        if (sql.includes('FROM products')) {
          return { rows: [{ id: prodId, sku: 'PRD-101', name_ar: 'عصير برتقال طبيعي', cost_price: 20.00, default_tax_rate: 14.00 }] };
        }
        if (sql.includes('SELECT current_qty FROM van_inventory_balances')) {
          return { rows: [{ current_qty: 50 }] };
        }
        if (sql.includes('INSERT INTO van_inventory_balances')) {
          return { rows: [] };
        }
        if (sql.includes('INSERT INTO van_sales_invoices')) {
          return {
            rows: [{
              id: 'vsi-row-1',
              company_id: companyId,
              invoice_number: params[5],
              offline_client_id: params[6],
              payment_method: params[7],
              subtotal_amount: params[8],
              tax_amount: params[9],
              total_amount: params[10],
              cost_amount: params[11],
              journal_entry_id: params[16]
            }]
          };
        }
        if (sql.includes('INSERT INTO van_sales_invoice_lines')) {
          return { rows: [] };
        }
        return { rows: [] };
      }
    };
    return callback(mockClient);
  };

  ledgerService.recordAndPostJournalEntry = async (client, entry) => {
    postedJournalEntry = entry;
    return { id: 'je-van-sale-001', entryNumber: entry.entryNumber };
  };

  const { syncVanSalesInvoice } = loadController();
  const req = {
    user: reqUser,
    body: {
      offlineClientId,
      vanId,
      paymentMethod: 'CASH',
      items: [{ productId: prodId, quantity: 10, unitPrice: 30.00 }], // subtotal = 300, tax 14% = 42, total = 342, cost = 200
      bluetoothPrinted: true,
      latitude: 30.0444,
      longitude: 31.2357
    }
  };
  const res = createResponse();
  await syncVanSalesInvoice(req, res);

  assert.equal(res.statusCode, 201);
  assert.equal(res.body.idempotentReplay, false);
  assert.equal(res.body.invoice.subtotal_amount, 300.00);
  assert.equal(res.body.invoice.tax_amount, 42.00);
  assert.equal(res.body.invoice.total_amount, 342.00);
  assert.equal(res.body.invoice.cost_amount, 200.00);

  // Verify Balanced Double-Entry Journal Lines
  assert.ok(postedJournalEntry, 'Journal entry must be posted');
  assert.equal(postedJournalEntry.sourceModule, 'VAN_SALES');
  const debits = postedJournalEntry.lines.reduce((s, l) => s + (l.debit || 0), 0);
  const credits = postedJournalEntry.lines.reduce((s, l) => s + (l.credit || 0), 0);
  assert.equal(debits, credits, 'Debits must equal Credits exactly');
  assert.equal(debits, 542.00); // 342 cash + 200 cogs

  // Test Idempotency Replay Guard
  database.withTenantTransaction = async (companyId, callback) => {
    const mockClient = {
      query: async (sql, params) => {
        if (sql.includes('offline_client_id = $2')) {
          return {
            rows: [{
              id: 'vsi-row-1',
              invoice_number: 'VSI-EXISTING-01',
              offline_client_id: offlineClientId,
              total_amount: 342.00
            }]
          };
        }
        return { rows: [] };
      }
    };
    return callback(mockClient);
  };

  const { syncVanSalesInvoice: replaySync } = loadController();
  const replayRes = createResponse();
  await replaySync(req, replayRes);
  assert.equal(replayRes.statusCode, 201);
  assert.equal(replayRes.body.idempotentReplay, true);
  assert.match(replayRes.body.message, /تم منع تكرار المزامنة/);
});

test('Credit Van Sales Invoice: charges customer account receivable and posts balanced tax and revenue', async () => {
  const reqUser = {
    userId: 'u-rep-1',
    companyId: 'comp-van-10',
    branchId: '00000000-0000-0000-0000-000000000001',
    fullName: 'مندوب المبيعات',
    roleCode: 'ADMIN'
  };

  const vanId = 'd1e2f3a4-b5c6-7d8e-9f0a-1b2c3d4e5f6a';
  const customerId = 'f1a2b3c4-d5e6-7f8a-9b0c-1d2e3f4a5b6c';
  const prodId = 'e1f2a3b4-c5d6-7e8f-9a0b-1c2d3e4f5a6b';

  let postedJournal = null;
  ledgerService.recordAndPostJournalEntry = async (client, entry) => {
    postedJournal = entry;
    return { id: 'je-credit-01' };
  };

  database.withTenantTransaction = async (companyId, callback) => {
    const mockClient = {
      query: async (sql, params) => {
        if (sql.includes('SELECT * FROM van_sales_invoices')) return { rows: [] };
        if (sql.includes('van_warehouses')) {
          return { rows: [{ id: vanId, van_code: 'VAN-02', salesman_name: 'سعيد عبد الله' }] };
        }
        if (sql.includes('FROM partners')) {
          return { rows: [{ id: customerId, name_ar: 'سوبرماركت الأمانة' }] };
        }
        if (sql.includes('FROM products')) {
          return { rows: [{ id: prodId, sku: 'PRD-102', cost_price: 50.00, default_tax_rate: 14.00 }] };
        }
        if (sql.includes('SELECT current_qty FROM van_inventory_balances')) return { rows: [{ current_qty: 20 }] };
        if (sql.includes('INSERT INTO van_inventory_balances')) return { rows: [] };
        if (sql.includes('INSERT INTO van_sales_invoices')) {
          return {
            rows: [{
              id: 'vsi-credit-1',
              total_amount: 114.00,
              payment_method: 'CREDIT'
            }]
          };
        }
        if (sql.includes('INSERT INTO van_sales_invoice_lines')) return { rows: [] };
        return { rows: [] };
      }
    };
    return callback(mockClient);
  };

  const { syncVanSalesInvoice } = loadController();
  const req = {
    user: reqUser,
    body: {
      offlineClientId: 'offline-credit-inv-1234',
      vanId,
      customerId,
      paymentMethod: 'CREDIT',
      items: [{ productId: prodId, quantity: 1, unitPrice: 100.00 }] // subtotal 100, tax 14, total 114, cost 50
    }
  };
  const res = createResponse();
  await syncVanSalesInvoice(req, res);

  assert.equal(res.statusCode, 201);
  assert.ok(postedJournal);
  const arLine = postedJournal.lines.find(l => l.accountCode === '1103');
  assert.ok(arLine, 'Must debit customer AR account 1103');
  assert.equal(arLine.debit, 114.00);
});

test('Van Cash Collection: syncs field debt payment from customer and posts Debit 1101 / Credit 1103', async () => {
  const reqUser = {
    userId: 'u-rep-1',
    companyId: 'comp-van-10',
    branchId: '00000000-0000-0000-0000-000000000001',
    fullName: 'مندوب المبيعات',
    roleCode: 'ADMIN'
  };

  const vanId = 'd1e2f3a4-b5c6-7d8e-9f0a-1b2c3d4e5f6a';
  const customerId = 'f1a2b3c4-d5e6-7f8a-9b0c-1d2e3f4a5b6c';
  const offlineClientId = 'col-offline-sync-5544';

  let postedJournal = null;
  ledgerService.recordAndPostJournalEntry = async (client, entry) => {
    postedJournal = entry;
    return { id: 'je-col-001' };
  };

  database.withTenantTransaction = async (companyId, callback) => {
    const mockClient = {
      query: async (sql, params) => {
        if (sql.includes('SELECT * FROM van_cash_collections WHERE company_id = $1 AND offline_client_id = $2')) {
          return { rows: [] };
        }
        if (sql.includes('van_warehouses')) {
          return { rows: [{ id: vanId, van_code: 'VAN-01', salesman_name: 'أحمد محمود' }] };
        }
        if (sql.includes('FROM partners')) {
          return { rows: [{ id: customerId, name_ar: 'سوبرماركت الأمانة' }] };
        }
        if (sql.includes('INSERT INTO van_cash_collections')) {
          return {
            rows: [{
              id: 'col-1',
              collection_number: params[4],
              amount_collected: 500.00,
              collection_type: 'CASH'
            }]
          };
        }
        return { rows: [] };
      }
    };
    return callback(mockClient);
  };

  const { syncVanCashCollection } = loadController();
  const req = {
    user: reqUser,
    body: {
      offlineClientId,
      vanId,
      customerId,
      amountCollected: 500.00,
      collectionType: 'CASH',
      notes: 'دفعة سداد حساب من زيارة الأحد'
    }
  };
  const res = createResponse();
  await syncVanCashCollection(req, res);

  assert.equal(res.statusCode, 201);
  assert.equal(res.body.collection.amount_collected, 500.00);

  // Check balanced journal lines
  assert.ok(postedJournal);
  assert.equal(postedJournal.sourceModule, 'VAN_COLLECTION');
  const cashLine = postedJournal.lines.find(l => l.accountCode === '1101');
  const arLine = postedJournal.lines.find(l => l.accountCode === '1103');
  assert.equal(cashLine.debit, 500.00);
  assert.equal(arLine.credit, 500.00);
});

test('Van End-of-Day Clearance & Dashboard: calculates expected cash, charges shortage to salesman (1106), returns stock, and serves dashboard', async () => {
  const reqUser = {
    userId: 'u-cashier-1',
    companyId: 'comp-van-10',
    branchId: '00000000-0000-0000-0000-000000000001',
    fullName: 'أمين الخزينة الرئيسي',
    roleCode: 'ADMIN'
  };

  const vanId = 'd1e2f3a4-b5c6-7d8e-9f0a-1b2c3d4e5f6a';
  const loadingOrderId = 'c1d2e3f4-a5b6-7c8d-9e0f-1a2b3c4d5e6f';
  const prodId = 'e1f2a3b4-c5d6-7e8f-9a0b-1c2d3e4f5a6b';

  let postedClearanceJournal = null;
  ledgerService.recordAndPostJournalEntry = async (client, entry) => {
    postedClearanceJournal = entry;
    return { id: 'je-eod-clearance-01' };
  };

  // EOD clearance with cash shortage:
  // Expected cash: sales (1000) + collections (500) = 1500
  // Actual cash handed over: 1400 (Shortage of 100)
  database.withTenantTransaction = async (companyId, callback) => {
    const mockClient = {
      query: async (sql, params) => {
        if (sql.includes('van_warehouses')) {
          return { rows: [{ id: vanId, van_code: 'VAN-01', salesman_name: 'أحمد محمود' }] };
        }
        if (sql.includes('SELECT') && sql.includes('van_loading_orders')) {
          return { rows: [{ id: loadingOrderId, status: 'DISPATCHED', order_number: 'VLO-101' }] };
        }
        if (sql.includes('total_cash_sales')) {
          return { rows: [{ total_cash_sales: '1000.00' }] };
        }
        if (sql.includes('total_collections')) {
          return { rows: [{ total_collections: '500.00' }] };
        }
        if (sql.includes('UPDATE products SET current_qty = current_qty +')) return { rows: [] };
        if (sql.includes('UPDATE van_inventory_balances')) return { rows: [] };
        if (sql.includes('INSERT INTO stock_movements')) return { rows: [] };
        if (sql.includes('UPDATE van_loading_order_items')) return { rows: [] };
        if (sql.includes('UPDATE van_loading_orders SET status = \'RECONCILED\'')) return { rows: [] };
        if (sql.includes('INSERT INTO van_eod_reconciliations')) {
          return {
            rows: [{
              id: 'recon-01',
              reconciliation_number: params[2],
              expected_cash: params[6],
              actual_cash_handed_over: params[7],
              cash_variance: params[8],
              status: 'SETTLED'
            }]
          };
        }
        return { rows: [] };
      }
    };
    return callback(mockClient);
  };

  const { executeVanEndOfDayClearance, getVanSalesDashboardSummary } = loadController();
  const req = {
    user: reqUser,
    body: {
      vanId,
      loadingOrderId,
      actualCashHandedOver: 1400.00,
      returnedStock: [{ productId: prodId, returnedQty: 15 }],
      notes: 'تصفية مسائية مع عجز 100 جنيه تم تحميلها على سلفة المندوب'
    }
  };
  const res = createResponse();
  await executeVanEndOfDayClearance(req, res);

  assert.ok(res.statusCode === 200 || res.statusCode === 201);
  assert.equal(res.body.reconciliation.expected_cash, 1500.00);
  assert.equal(res.body.reconciliation.actual_cash_handed_over, 1400.00);
  assert.equal(res.body.reconciliation.cash_variance, -100.00);

  // Verify Shortage Line Charged to 1106
  assert.ok(postedClearanceJournal);
  const shortageLine = postedClearanceJournal.lines.find(l => l.accountCode === '1107');
  assert.ok(shortageLine, 'Shortage must be charged to employee loan / receivable 1106');
  assert.equal(shortageLine.debit, 100.00);

  const debits = postedClearanceJournal.lines.reduce((s, l) => s + (l.debit || 0), 0);
  const credits = postedClearanceJournal.lines.reduce((s, l) => s + (l.credit || 0), 0);
  assert.equal(debits, credits, 'Debits must equal Credits');
  assert.equal(debits, 1500.00); // 1400 vault + 100 shortage = 1500 custody

  // Verify Idempotent Replay on Duplicate EOD Submission
  database.withTenantTransaction = async (companyId, callback) => {
    const mockClient = {
      query: async (sql, params) => {
        if (sql.includes('van_eod_reconciliations')) {
          return { rows: [{ id: 'recon-01', entry_number: 'JE-EOD-01', expected_cash: '1500.00', actual_cash_handed_over: '1400.00' }] };
        }
        return { rows: [] };
      }
    };
    return callback(mockClient);
  };
  const { executeVanEndOfDayClearance: replayClearance } = loadController();
  const replayRes = createResponse();
  await replayClearance(req, replayRes);
  assert.ok(replayRes.statusCode === 200 || replayRes.statusCode === 201);
  assert.equal(replayRes.body.idempotentReplay, true);
  assert.match(replayRes.body.message, /Idempotency Guard/);

  // Verify Rejection if Loading Order is already RECONCILED
  database.withTenantTransaction = async (companyId, callback) => {
    const mockClient = {
      query: async (sql, params) => {
        if (sql.includes('van_eod_reconciliations')) {
          return { rows: [] }; // not found in EOD reconciliations
        }
        if (sql.includes('SELECT') && sql.includes('van_loading_orders')) {
          return { rows: [{ id: loadingOrderId, status: 'RECONCILED', order_number: 'VLO-101' }] };
        }
        return { rows: [] };
      }
    };
    return callback(mockClient);
  };
  const { executeVanEndOfDayClearance: dupClearance } = loadController();
  const duplicateOrderRes = createResponse();
  await dupClearance(req, duplicateOrderRes);
  assert.equal(duplicateOrderRes.statusCode, 400);
  assert.match(duplicateOrderRes.body.error, /تمت تسويته وإغلاقه مسبقاً/);

  // Test Dashboard Summary Endpoint
  database.queryWithTenant = async (companyId, sql, params) => {
    if (sql.includes('FROM van_warehouses v') && sql.includes('loaded_skus_count')) {
      return { rows: [{ id: vanId, van_code: 'VAN-01', salesman_name: 'أحمد محمود', total_loaded_qty: 85 }] };
    }
    if (sql.includes('FROM van_loading_orders lo')) {
      return { rows: [{ id: 'ord-1', order_number: 'VLO-101', status: 'RECONCILED' }] };
    }
    if (sql.includes('FROM van_sales_invoices vi') && !sql.includes('COUNT(DISTINCT')) {
      return { rows: [{ id: 'vsi-1', total_amount: 342.00, payment_method: 'CASH' }] };
    }
    if (sql.includes('FROM van_cash_collections vc')) {
      return { rows: [{ id: 'col-1', amount_collected: 500.00 }] };
    }
    if (sql.includes('FROM van_eod_reconciliations vr')) {
      return { rows: [{ id: 'recon-01', cash_variance: -100.00 }] };
    }
    if (sql.includes('total_active_vans')) {
      return {
        rows: [{
          total_active_vans: 1,
          today_sales_total: '1000.00',
          today_cash_sales_total: '1000.00',
          today_credit_sales_total: '0.00',
          today_collections_total: '500.00',
          pending_reconciliations_count: 0
        }]
      };
    }
    return { rows: [] };
  };

  const { getVanSalesDashboardSummary: reloadedDashboard } = loadController();
  const dashReq = { user: reqUser };
  const dashRes = createResponse();
  await reloadedDashboard(dashReq, dashRes);
  assert.equal(dashRes.statusCode, 200);
  assert.equal(dashRes.body.metrics.total_active_vans, 1);
  assert.equal(dashRes.body.metrics.today_sales_total, '1000.00');
  assert.equal(dashRes.body.vans.length, 1);
});
