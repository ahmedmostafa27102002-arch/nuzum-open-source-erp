'use strict';

/**
 * First Customer Onboarding & Pilot Simulation Test Suite (Nuzum Cloud ERP v4.0)
 * 
 * Verifies the complete commercial onboarding journey for the first paying customer:
 * 1. RFC-4180 CSV parsing and official data migration templates.
 * 2. Multi-Tenant isolation and strict login disambiguation.
 * 3. Bulk import of products, business partners, and opening stock.
 * 4. Automatic generation of balanced opening balance Journal Entries (1104 Inventory vs 3101 Capital).
 * 5. Inventory movement controls with idempotency and source validation.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const database = require('../dist/config/db');
const ledgerService = require('../dist/services/ledgerService');

const migrationControllerPath = require.resolve('../dist/controllers/commandCenterMigrationController');
const authControllerPath = require.resolve('../dist/controllers/authController');
const inventoryControllerPath = require.resolve('../dist/controllers/inventoryController');

const originalQueryWithTenant = database.queryWithTenant;
const originalWithTenantTransaction = database.withTenantTransaction;
const originalRecordAndPostJournalEntry = ledgerService.recordAndPostJournalEntry;
const originalPoolConnect = database.pool.connect;

test.afterEach(() => {
  database.queryWithTenant = originalQueryWithTenant;
  database.withTenantTransaction = originalWithTenantTransaction;
  ledgerService.recordAndPostJournalEntry = originalRecordAndPostJournalEntry;
  database.pool.connect = originalPoolConnect;
  delete require.cache[migrationControllerPath];
  delete require.cache[authControllerPath];
  delete require.cache[inventoryControllerPath];
});

function createResponse() {
  return {
    statusCode: 200,
    headers: {},
    body: null,
    status(code) { this.statusCode = code; return this; },
    setHeader(k, v) { this.headers[k] = v; return this; },
    json(obj) { this.body = obj; return this; },
    send(text) { this.body = text; return this; }
  };
}

test('Pilot 1: RFC-4180 CSV Parser correctly handles headers, quotes, and commas', () => {
  const { parseCsvRows } = require(migrationControllerPath);
  const csvContent = 
`sku,barcode,nameAr,category,costPrice,sellingPrice
"PRD-001","6221001","زيت ذرة ممتاز, عبوة 1 لتر","زيوت طعام",45.50,55.00
PRD-002,6221002,"سكر أبيض ""فاخر"" 1 كجم",مواد تموينية,28.00,34.00`;

  const rows = parseCsvRows(csvContent);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].sku, 'PRD-001');
  assert.equal(rows[0].nameAr, 'زيت ذرة ممتاز, عبوة 1 لتر');
  assert.equal(rows[0].costPrice, '45.50');

  assert.equal(rows[1].sku, 'PRD-002');
  assert.equal(rows[1].nameAr, 'سكر أبيض "فاخر" 1 كجم');
  assert.equal(rows[1].sellingPrice, '34.00');
});

test('Pilot 2: getMigrationTemplate provides certified templates for PRODUCTS, PARTNERS, OPENING_STOCK', async () => {
  const { getMigrationTemplate } = require(migrationControllerPath);

  // Test PRODUCTS template JSON
  const reqProd = { params: { type: 'PRODUCTS' }, query: {} };
  const resProd = createResponse();
  await getMigrationTemplate(reqProd, resProd);
  assert.equal(resProd.statusCode, 200);
  assert.ok(resProd.body.headers.includes('sku'));
  assert.ok(resProd.body.headers.includes('costPrice'));
  assert.ok(resProd.body.sampleCsv.includes('PRD-001'));

  // Test CSV download mode
  const reqDownload = { params: { type: 'PRODUCTS' }, query: { download: 'true' } };
  const resDownload = createResponse();
  await getMigrationTemplate(reqDownload, resDownload);
  assert.equal(resDownload.statusCode, 200);
  assert.match(resDownload.headers['Content-Disposition'], /nuzum_products_import_template\.csv/);
  assert.ok(resDownload.body.includes('sku,barcode'));
});

test('Pilot 3: Multi-Tenant Login Isolation requires companyNumber and isolates duplicate usernames', async () => {
  const bcrypt = require('bcryptjs');
  const companyA = '11111111-1111-4111-8111-111111111111';
  const companyB = '22222222-2222-4222-8222-222222222222';
  const passHashA = await bcrypt.hash('PassCompanyA@123', 4);
  const passHashB = await bcrypt.hash('PassCompanyB@456', 4);

  const mockClient = {
    query: async (sql, params) => {
      if (sql === 'BEGIN' || sql === 'ROLLBACK' || sql === 'COMMIT') return { rows: [], rowCount: 0 };
      if (sql.includes('set_config')) return { rows: [], rowCount: 1 };
      if (sql.includes('resolve_login_tenant_company_id')) {
        const ref = String(params[1] || '').trim();
        if (ref === '00000001') return { rows: [{ company_id: companyA }], rowCount: 1 };
        if (ref === '00000002') return { rows: [{ company_id: companyB }], rowCount: 1 };
        return { rows: [{ company_id: null }], rowCount: 1 };
      }
      if (sql.includes('FROM users u') && sql.includes('JOIN companies c')) {
        const ref = String(params[1] || '').trim();
        if (ref === '00000001') {
          return {
            rows: [{
              id: 'u-a-1',
              company_id: companyA,
              branch_id: 'br-a-1',
              full_name: 'Admin A',
              username: 'shared_admin',
              email: 'admin@a.com',
              password_hash: passHashA,
              is_active: true,
              failed_login_attempts: 0,
              locked_until: null,
              role_code: 'OWNER',
              role_name: 'المالك',
              company_number: '00000001',
              company_name_ar: 'شركة أ',
              company_tax_number: '111111111',
              company_active: true
            }],
            rowCount: 1
          };
        }
        if (ref === '00000002') {
          return {
            rows: [{
              id: 'u-b-1',
              company_id: companyB,
              branch_id: 'br-b-1',
              full_name: 'Admin B',
              username: 'shared_admin',
              email: 'admin@b.com',
              password_hash: passHashB,
              is_active: true,
              failed_login_attempts: 0,
              locked_until: null,
              role_code: 'OWNER',
              role_name: 'المالك',
              company_number: '00000002',
              company_name_ar: 'شركة ب',
              company_tax_number: '222222222',
              company_active: true
            }],
            rowCount: 1
          };
        }
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes('FROM tenant_licenses')) return { rows: [], rowCount: 0 };
      if (sql.includes('FROM role_permissions')) return { rows: [], rowCount: 0 };
      if (sql.includes('INSERT INTO user_sessions')) return { rows: [{ id: 'sess-mock-1' }], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    },
    release: () => {}
  };

  database.pool.connect = async () => mockClient;

  delete require.cache[authControllerPath];
  const { login } = require(authControllerPath);

  // 1. Omitted, empty, null, whitespace companyNumber MUST return 400 COMPANY_IDENTIFIER_REQUIRED
  for (const badRef of [undefined, '', '   ', null]) {
    const body = { username: 'shared_admin', password: 'PassCompanyA@123' };
    if (badRef !== undefined) body.companyNumber = badRef;
    const req = { path: '/api/v1/auth/login', body, headers: {}, ip: '127.0.0.1', socket: { remoteAddress: '127.0.0.1' } };
    const res = createResponse();
    await login(req, res);
    assert.equal(res.statusCode, 400, `Expected 400 for companyNumber=${JSON.stringify(badRef)}`);
    assert.equal(res.body.code, 'COMPANY_IDENTIFIER_REQUIRED');
  }

  // 2. Same username in Company 00000001 with Company B password MUST fail with 401
  const resCross = createResponse();
  resCross.cookie = () => {};
  await login({ path: '/api/v1/auth/login', body: { companyNumber: '00000001', username: 'shared_admin', password: 'PassCompanyB@456' }, headers: {}, ip: '127.0.0.1', socket: { remoteAddress: '127.0.0.1' } }, resCross);
  assert.equal(resCross.statusCode, 401);

  // 3. Same username in Company 00000002 with Company B password resolves strictly to Company B
  const resB = createResponse();
  resB.cookie = () => {};
  await login({ path: '/api/v1/auth/login', body: { companyNumber: '00000002', username: 'shared_admin', password: 'PassCompanyB@456' }, headers: {}, ip: '127.0.0.1', socket: { remoteAddress: '127.0.0.1' } }, resB);
  assert.equal(resB.statusCode, 200);
  assert.equal(resB.body.user.companyId, companyB);
  assert.equal(resB.body.user.companyNumber, '00000002');
});

test('Pilot 4: executeDataMigrationBatch imports PRODUCTS successfully with SKU & price validations', async () => {
  const companyId = 'a0000000-0000-4000-8000-000000000001';
  const branchId = 'b0000000-0000-4000-8000-000000000001';
  const userId = 'u0000000-0000-4000-8000-000000000001';

  let insertedCount = 0;
  database.withTenantTransaction = async (cid, cb) => {
    const mockClient = {
      query: async (sql, params) => {
        if (sql.includes('SELECT id FROM branches')) {
          return { rows: [{ id: branchId }], rowCount: 1 };
        }
        if (sql.includes('INSERT INTO products')) {
          insertedCount++;
          return { rows: [{ id: 'p-' + insertedCount, is_inserted: true }], rowCount: 1 };
        }
        if (sql.includes('INSERT INTO audit_logs')) {
          return { rows: [], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }
    };
    return cb(mockClient);
  };

  delete require.cache[migrationControllerPath];
  const { executeDataMigrationBatch } = require(migrationControllerPath);

  const csvData =
`sku,nameAr,category,costPrice,sellingPrice,reorderLevel
PRD-101,زيت عباد الشمس 1 لتر,زيوت طعام,42.00,50.00,20
PRD-102,مكرونة فرن 400 جم,عجائن ومكرونة,12.50,16.00,50
PRD-103,شاي أسود ناعم 250 جم,مشروبات ساخنة,35.00,42.00,15`;

  const req = {
    user: { companyId, branchId, userId, roleCode: 'ADMIN' },
    body: {
      batchType: 'PRODUCTS',
      branchId,
      csvContent: csvData
    }
  };
  const res = createResponse();

  await executeDataMigrationBatch(req, res);
  assert.equal(res.statusCode, 201);
  assert.equal(res.body.status, 'MIGRATED_SUCCESSFULLY');
  assert.equal(res.body.insertedCount, 3);
  assert.equal(insertedCount, 3);
});

test('Pilot 5: executeDataMigrationBatch imports OPENING_STOCK and auto-posts balanced Journal Entry', async () => {
  const companyId = 'a0000000-0000-4000-8000-000000000001';
  const branchId = 'b0000000-0000-4000-8000-000000000001';
  const userId = 'u0000000-0000-4000-8000-000000000001';

  let journalPosted = false;
  let journalDebitTotal = 0;
  let journalCreditTotal = 0;

  ledgerService.recordAndPostJournalEntry = async (_client, payload) => {
    journalPosted = true;
    for (const l of payload.lines) {
      journalDebitTotal += Number(l.debit || 0);
      journalCreditTotal += Number(l.credit || 0);
    }
    return { journalEntryId: 'je-opening-001', entryNumber: payload.entryNumber };
  };

  database.withTenantTransaction = async (cid, cb) => {
    const mockClient = {
      query: async (sql, params) => {
        if (sql.includes('SELECT id FROM branches')) {
          return { rows: [{ id: branchId }], rowCount: 1 };
        }
        if (sql.includes('SELECT id, cost_price, name_ar FROM products')) {
          return { rows: [{ id: 'p-1', cost_price: 50.00, name_ar: 'منتج أ' }], rowCount: 1 };
        }
        if (sql.includes('UPDATE products SET current_qty')) {
          return { rows: [], rowCount: 1 };
        }
        if (sql.includes('INSERT INTO stock_movements')) {
          return { rows: [{ id: 'sm-1' }], rowCount: 1 };
        }
        if (sql.includes('INSERT INTO audit_logs')) {
          return { rows: [], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }
    };
    return cb(mockClient);
  };

  delete require.cache[migrationControllerPath];
  const { executeDataMigrationBatch } = require(migrationControllerPath);

  const csvData =
`sku,quantity,unitCost,referenceCode
PRD-101,100,50.00,REF-OPN-101
PRD-102,200,25.00,REF-OPN-102`;

  const req = {
    user: { companyId, branchId, userId, roleCode: 'ADMIN' },
    body: {
      batchType: 'OPENING_STOCK',
      branchId,
      csvContent: csvData
    }
  };
  const res = createResponse();

  await executeDataMigrationBatch(req, res);
  assert.equal(res.statusCode, 201);
  assert.equal(res.body.status, 'MIGRATED_SUCCESSFULLY');
  assert.equal(res.body.importedCount, 2);
  assert.equal(res.body.totalValuation, 10000);
  assert.equal(journalPosted, true);
  assert.equal(journalDebitTotal, 10000);
  assert.equal(journalCreditTotal, 10000);
});

test('Pilot 6: recordStockMovement enforces request guard, same-payload replay, and 409 on conflict', async () => {
  const companyId = 'a0000000-0000-4000-8000-000000000001';
  const branchId = 'b0000000-0000-4000-8000-000000000001';
  const userId = 'u0000000-0000-4000-8000-000000000001';

  delete require.cache[inventoryControllerPath];
  const { recordStockMovement } = require(inventoryControllerPath);

  // 1. Request Guard: Missing idempotencyKey or sourceReference -> MUST fail with 501
  const reqInvalid = {
    user: { companyId, branchId, userId, roleCode: 'INVENTORY_MANAGER' },
    body: {
      productId: 'p0000000-0000-4000-8000-000000000001',
      movementType: 'IN',
      quantity: 10
    }
  };
  const resInvalid = createResponse();
  await recordStockMovement(reqInvalid, resInvalid);
  assert.equal(resInvalid.statusCode, 501);
  assert.equal(resInvalid.body.code, 'STOCK_MOVEMENT_VALIDATION_NOT_IMPLEMENTED');

  // 2. Set up realistic transaction mock tracking stored stock movements
  const storedMovements = [];
  let journalPostingCount = 0;

  ledgerService.recordAndPostJournalEntry = async () => {
    journalPostingCount++;
    return {
      journalEntryId: 'je-stk-001',
      entryNumber: 'JE-STK-001'
    };
  };

  database.withTenantTransaction = async (cid, cb) => {
    const mockClient = {
      query: async (sql, params) => {
        if (sql.includes('SELECT pg_advisory_xact_lock')) return { rows: [], rowCount: 1 };
        if (sql.includes('SELECT id FROM branches')) return { rows: [{ id: branchId }], rowCount: 1 };
        if (sql.includes('FROM stock_movements sm') && sql.includes('sm.idempotency_key = $2')) {
          const match = storedMovements.find((m) => m.company_id === params[0] && m.idempotency_key === params[1]);
          if (match) {
            return {
              rows: [{
                ...match,
                p_id: match.product_id,
                p_sku: 'PRD-001',
                p_name_ar: 'زيت ذرة',
                p_current_qty: 150,
                p_cost_price: 40.00,
                je_id: match.journal_entry_id,
                je_entry_number: 'JE-STK-001'
              }],
              rowCount: 1
            };
          }
          return { rows: [], rowCount: 0 };
        }
        if (sql.includes('SELECT * FROM products WHERE id = $1')) {
          return {
            rows: [{ id: 'p0000000-0000-4000-8000-000000000001', current_qty: 100, cost_price: 40.00, name_ar: 'زيت ذرة', sku: 'PRD-001' }],
            rowCount: 1
          };
        }
        if (sql.includes('UPDATE products SET current_qty')) return { rows: [{ id: 'p1' }], rowCount: 1 };
        if (sql.includes('INSERT INTO stock_movements')) {
          const newRow = {
            id: 'sm-verified-001',
            company_id: params[0],
            branch_id: params[1],
            product_id: params[2],
            movement_type: params[3],
            quantity: params[4],
            reference_code: params[5],
            created_by: params[6],
            idempotency_key: params[7],
            payload_hash: params[8],
            journal_entry_id: params[9]
          };
          storedMovements.push(newRow);
          return { rows: [newRow], rowCount: 1 };
        }
        if (sql.includes('INSERT INTO audit_logs')) return { rows: [], rowCount: 1 };
        return { rows: [], rowCount: 0 };
      }
    };
    return cb(mockClient);
  };

  delete require.cache[inventoryControllerPath];
  const { recordStockMovement: recordWithMock } = require(inventoryControllerPath);

  const reqValid = {
    user: { companyId, branchId, userId, roleCode: 'INVENTORY_MANAGER' },
    body: {
      productId: 'p0000000-0000-4000-8000-000000000001',
      movementType: 'IN',
      quantity: 50,
      unitCost: 40.00,
      sourceReference: 'GRN-2026-PILOT-01',
      idempotencyKey: 'IDEMP-GRN-PILOT-01'
    }
  };

  // 3. First execution -> Must succeed with 201 Created and write movement + journal
  const resFirst = createResponse();
  await recordWithMock(reqValid, resFirst);
  assert.equal(resFirst.statusCode, 201);
  assert.equal(resFirst.body.isDuplicate, false);
  assert.equal(resFirst.body.movement.quantity, 50);
  assert.equal(storedMovements.length, 1);
  assert.equal(journalPostingCount, 1);

  // 4. Exact Replay (same idempotencyKey and same payload) -> Must return 200 without duplicate insert or journal
  const resReplay = createResponse();
  await recordWithMock(reqValid, resReplay);
  assert.equal(resReplay.statusCode, 200);
  assert.equal(resReplay.body.isDuplicate, true);
  assert.equal(storedMovements.length, 1, 'Replay must NOT insert a second stock movement row');
  assert.equal(journalPostingCount, 1, 'Replay must NOT post a second journal entry');

  // 5. Conflict: Reusing same idempotencyKey with DIFFERENT payload -> Must reject with 409 Conflict
  const reqConflicting = {
    user: { companyId, branchId, userId, roleCode: 'INVENTORY_MANAGER' },
    body: {
      productId: 'p0000000-0000-4000-8000-000000000001',
      movementType: 'IN',
      quantity: 999, // Changed quantity!
      unitCost: 40.00,
      sourceReference: 'GRN-2026-PILOT-01',
      idempotencyKey: 'IDEMP-GRN-PILOT-01'
    }
  };
  const resConflict = createResponse();
  await recordWithMock(reqConflicting, resConflict);
  assert.equal(resConflict.statusCode, 409);
  assert.equal(resConflict.body.code, 'IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_PAYLOAD');
  assert.equal(storedMovements.length, 1, 'Conflict must NOT insert any row');
});
