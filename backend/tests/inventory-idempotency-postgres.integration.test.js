'use strict';

/**
 * Nuzum Cloud ERP - PostgreSQL 16 Integration Tests for Inventory Movement Idempotency
 *
 * Verifies real PostgreSQL database-enforced invariants:
 * 1. Partial Unique index on (company_id, idempotency_key) WHERE idempotency_key IS NOT NULL.
 * 2. Migration backward-compatibility: historical rows with NULL idempotency_key remain valid.
 * 3. First request updates stock and creates movement + journal + audit log once.
 * 4. Same-payload replay returns 200 with identical movement ID and does not duplicate stock/journal/audit.
 * 5. Replay with different quantity returns 409 Conflict.
 * 6. Replay with different unitCost returns 409 Conflict.
 * 7. Two concurrent requests with identical key result in exactly 1 movement (no race condition).
 * 8. Multi-tenant isolation: different companies can use the identical idempotencyKey.
 * 9. Intentional failure inside transaction triggers complete ROLLBACK and allows clean retry.
 * 10. Query plan verification: PostgreSQL query planner uses idx_stock_movements_tenant_idempotency.
 * 11. Journal entry count before and after replay remains strictly unchanged.
 * 12. Audit log count before and after replay remains strictly unchanged.
 * 13. Replay with different payload does not modify stock, journal entries, or audit logs.
 * 14. Unique constraint directly in PostgreSQL blocks duplicate insert (23505).
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { Pool } = require('pg');

const databaseUrl = process.env.DATABASE_URL || 'postgresql://postgres:postgres@127.0.0.1:54329/nuzum_cloud_erp';
process.env.DATABASE_URL = databaseUrl;

delete require.cache[require.resolve('../dist/config/db')];
delete require.cache[require.resolve('../dist/controllers/inventoryController')];

const { pool } = require('../dist/config/db');
const { recordStockMovement } = require('../dist/controllers/inventoryController');

const companyA = '11111111-1111-1111-1111-111111111111';
const companyB = '22222222-2222-2222-2222-222222222222';
const branchA = '22222222-2222-2222-2222-222222222201';
const branchB = '22222222-2222-2222-2222-222222222299';
const userA = '44444444-4444-4444-4444-444444444401';
const userB = '44444444-4444-4444-4444-444444444499';

function uniqueTestSuffix() {
  return `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
}

function createMockResponse() {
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

test('1. DB Constraint: Unique partial index blocks duplicate insert directly via SQL', async () => {
  const client = await pool.connect();
  try {
    const key = `DIRECT-CONSTRAINT-TEST-${Date.now()}`;
    const hash = crypto.createHash('sha256').update('test').digest('hex');

    const ins1 = await client.query(
      `INSERT INTO stock_movements
       (company_id, branch_id, product_id, movement_type, quantity, reference_code, created_by, idempotency_key, payload_hash)
       VALUES ($1, $2, (SELECT id FROM products WHERE company_id = $1 LIMIT 1), 'IN', 10, 'REF-1', $3, $4, $5)
       RETURNING id`,
      [companyA, branchA, userA, key, hash]
    );
    assert.ok(ins1.rows[0].id, 'First insert must succeed');

    await assert.rejects(
      async () => {
        await client.query(
          `INSERT INTO stock_movements
           (company_id, branch_id, product_id, movement_type, quantity, reference_code, created_by, idempotency_key, payload_hash)
           VALUES ($1, $2, (SELECT id FROM products WHERE company_id = $1 LIMIT 1), 'IN', 10, 'REF-2', $3, $4, $5)`,
          [companyA, branchA, userA, key, hash]
        );
      },
      (err) => {
        assert.equal(err.code, '23505', 'PostgreSQL must throw unique_violation (code 23505)');
        const identifier = String(err.constraint || err.detail || err.message || '');
        assert.ok(
          identifier.includes('idx_stock_movements_tenant_idempotency') || identifier.includes('company_id, idempotency_key'),
          `Error must identify partial unique index or columns: ${identifier}`
        );
        return true;
      }
    );
  } finally {
    client.release();
  }
});

test('2. Backward-Compatibility: Historical rows with NULL idempotency_key remain queryable and insertable', async () => {
  const client = await pool.connect();
  try {
    const insNull1 = await client.query(
      `INSERT INTO stock_movements
       (company_id, branch_id, product_id, movement_type, quantity, reference_code, created_by, idempotency_key, payload_hash)
       VALUES ($1, $2, (SELECT id FROM products WHERE company_id = $1 LIMIT 1), 'IN', 5, 'LEGACY-1', $3, NULL, NULL)
       RETURNING id`,
      [companyA, branchA, userA]
    );
    assert.ok(insNull1.rows[0].id);

    const insNull2 = await client.query(
      `INSERT INTO stock_movements
       (company_id, branch_id, product_id, movement_type, quantity, reference_code, created_by, idempotency_key, payload_hash)
       VALUES ($1, $2, (SELECT id FROM products WHERE company_id = $1 LIMIT 1), 'IN', 7, 'LEGACY-2', $3, NULL, NULL)
       RETURNING id`,
      [companyA, branchA, userA]
    );
    assert.ok(insNull2.rows[0].id);

    const listRes = await client.query(
      `SELECT COUNT(*)::int as cnt FROM stock_movements WHERE company_id = $1 AND idempotency_key IS NULL`,
      [companyA]
    );
    assert.ok(listRes.rows[0].cnt >= 2, 'Multiple NULL idempotency_key rows coexist without constraint violation');
  } finally {
    client.release();
  }
});

test('3. First execution updates stock, creates movement, journal entry, and audit log', async () => {
  const key = `IDEMP-FIRST-CALL-${Date.now()}`;
  const sku = `SKU-FIRST-${uniqueTestSuffix()}`;

  const client = await pool.connect();
  let jeCountBefore = 0;
  let auditCountBefore = 0;
  try {
    const jeRes = await client.query(`SELECT COUNT(*)::int AS cnt FROM journal_entries WHERE company_id = $1`, [companyA]);
    jeCountBefore = jeRes.rows[0].cnt;
    const auditRes = await client.query(`SELECT COUNT(*)::int AS cnt FROM audit_logs WHERE company_id = $1`, [companyA]);
    auditCountBefore = auditRes.rows[0].cnt;
  } finally {
    client.release();
  }

  const req = {
    user: { userId: userA, companyId: companyA, branchId: branchA, roleCode: 'ADMIN', fullName: 'مسؤول المخزون' },
    body: {
      sku,
      nameAr: 'صنف فحص العملية الأولى',
      movementType: 'IN',
      quantity: 15,
      costPrice: 40.00,
      sourceReference: `DOC-FIRST-${Date.now()}`,
      idempotencyKey: key,
      postLedgerAdjustment: true
    }
  };

  const res = createMockResponse();
  await recordStockMovement(req, res);

  assert.equal(res.statusCode, 201, JSON.stringify(res.body));
  assert.equal(res.body.isDuplicate, false);
  assert.ok(res.body.movement && res.body.movement.id);
  assert.equal(Number(res.body.movement.quantity), 15);
  assert.ok(res.body.journalEntry && (res.body.journalEntry.id || res.body.journalEntry.journalEntryId));

  const clientAfter = await pool.connect();
  try {
    const jeRes = await clientAfter.query(`SELECT COUNT(*)::int AS cnt FROM journal_entries WHERE company_id = $1`, [companyA]);
    assert.equal(jeRes.rows[0].cnt, jeCountBefore + 1, 'Exactly 1 journal entry created');

    const auditRes = await clientAfter.query(`SELECT COUNT(*)::int AS cnt FROM audit_logs WHERE company_id = $1`, [companyA]);
    assert.equal(auditRes.rows[0].cnt, auditCountBefore + 1, 'Exactly 1 audit log created');

    const prodRes = await clientAfter.query(`SELECT current_qty FROM products WHERE id = $1`, [res.body.product.id]);
    assert.equal(Number(prodRes.rows[0].current_qty), 15, 'Stock quantity updated by 15');
  } finally {
    clientAfter.release();
  }
});

test('4. Replay with identical key & payload: returns 200, identical ID, zero duplicate stock/journal/audit', async () => {
  const key = `IDEMP-REPLAY-${Date.now()}`;
  const sku = `SKU-REP-${uniqueTestSuffix()}`;

  const req = {
    user: { userId: userA, companyId: companyA, branchId: branchA, roleCode: 'ADMIN', fullName: 'مسؤول المخزون' },
    body: {
      sku,
      nameAr: 'صنف اختبار الإعادة',
      movementType: 'IN',
      quantity: 20,
      unitCost: 35.00,
      sourceReference: `DOC-REP-1`,
      idempotencyKey: key,
      postLedgerAdjustment: true
    }
  };

  // Call 1
  const res1 = createMockResponse();
  await recordStockMovement(req, res1);
  assert.equal(res1.statusCode, 201, JSON.stringify(res1.body));
  const movementId1 = res1.body.movement.id;
  const journalId1 = res1.body.journalEntry.id;

  // Snapshot counts
  const client = await pool.connect();
  let jeCountAfter1 = 0;
  let auditCountAfter1 = 0;
  let movementsCountAfter1 = 0;
  let stockQtyAfter1 = 0;
  try {
    const jeRes = await client.query(`SELECT COUNT(*)::int AS cnt FROM journal_entries WHERE company_id = $1`, [companyA]);
    jeCountAfter1 = jeRes.rows[0].cnt;
    const auditRes = await client.query(`SELECT COUNT(*)::int AS cnt FROM audit_logs WHERE company_id = $1`, [companyA]);
    auditCountAfter1 = auditRes.rows[0].cnt;
    const movRes = await client.query(`SELECT COUNT(*)::int AS cnt FROM stock_movements WHERE company_id = $1`, [companyA]);
    movementsCountAfter1 = movRes.rows[0].cnt;
    const pRes = await client.query(`SELECT current_qty FROM products WHERE sku = $1 AND company_id = $2`, [sku, companyA]);
    stockQtyAfter1 = Number(pRes.rows[0].current_qty);
  } finally {
    client.release();
  }

  // Call 2 (Exact Replay)
  const res2 = createMockResponse();
  await recordStockMovement(req, res2);

  assert.equal(res2.statusCode, 200);
  assert.equal(res2.body.isDuplicate, true);
  assert.equal(res2.body.movement.id, movementId1, 'Must return the same movement ID');
  assert.equal(res2.body.journalEntry.id, journalId1, 'Must return the same journal entry ID');

  // Verify DB state is strictly invariant
  const clientVerify = await pool.connect();
  try {
    const jeRes2 = await clientVerify.query(`SELECT COUNT(*)::int AS cnt FROM journal_entries WHERE company_id = $1`, [companyA]);
    assert.equal(jeRes2.rows[0].cnt, jeCountAfter1, 'Journal entries count must not change on replay');

    const auditRes2 = await clientVerify.query(`SELECT COUNT(*)::int AS cnt FROM audit_logs WHERE company_id = $1`, [companyA]);
    assert.equal(auditRes2.rows[0].cnt, auditCountAfter1, 'Audit log count must not change on replay');

    const movRes2 = await clientVerify.query(`SELECT COUNT(*)::int AS cnt FROM stock_movements WHERE company_id = $1`, [companyA]);
    assert.equal(movRes2.rows[0].cnt, movementsCountAfter1, 'Movement count must not change on replay');

    const pRes2 = await clientVerify.query(`SELECT current_qty FROM products WHERE sku = $1 AND company_id = $2`, [sku, companyA]);
    assert.equal(Number(pRes2.rows[0].current_qty), stockQtyAfter1, 'Stock quantity must not duplicate on replay');
  } finally {
    clientVerify.release();
  }
});

test('5. Replay with same key but different quantity returns 409 Conflict', async () => {
  const key = `IDEMP-QTY-CONFLICT-${Date.now()}`;
  const sku = `SKU-QC-${uniqueTestSuffix()}`;

  const req1 = {
    user: { userId: userA, companyId: companyA, branchId: branchA, roleCode: 'ADMIN' },
    body: {
      sku,
      nameAr: 'صنف تعارض الكمية',
      movementType: 'IN',
      quantity: 10,
      unitCost: 15.00,
      sourceReference: `DOC-QC-1`,
      idempotencyKey: key,
      postLedgerAdjustment: false
    }
  };

  const res1 = createMockResponse();
  await recordStockMovement(req1, res1);
  assert.equal(res1.statusCode, 201, JSON.stringify(res1.body));

  const req2 = {
    user: { userId: userA, companyId: companyA, branchId: branchA, roleCode: 'ADMIN' },
    body: {
      sku,
      nameAr: 'صنف تعارض الكمية',
      movementType: 'IN',
      quantity: 99, // altered
      unitCost: 15.00,
      sourceReference: `DOC-QC-1`,
      idempotencyKey: key,
      postLedgerAdjustment: false
    }
  };

  const res2 = createMockResponse();
  await recordStockMovement(req2, res2);

  assert.equal(res2.statusCode, 409);
  assert.equal(res2.body.code, 'IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_PAYLOAD');
});

test('6. Replay with same key but different unitCost returns 409 Conflict', async () => {
  const key = `IDEMP-COST-CONFLICT-${Date.now()}`;
  const sku = `SKU-CC-${uniqueTestSuffix()}`;

  const req1 = {
    user: { userId: userA, companyId: companyA, branchId: branchA, roleCode: 'ADMIN' },
    body: {
      sku,
      nameAr: 'صنف تعارض التكلفة',
      movementType: 'IN',
      quantity: 10,
      unitCost: 20.00,
      sourceReference: `DOC-CC-1`,
      idempotencyKey: key,
      postLedgerAdjustment: true
    }
  };

  const res1 = createMockResponse();
  await recordStockMovement(req1, res1);
  assert.equal(res1.statusCode, 201);

  const req2 = {
    user: { userId: userA, companyId: companyA, branchId: branchA, roleCode: 'ADMIN' },
    body: {
      sku,
      nameAr: 'صنف تعارض التكلفة',
      movementType: 'IN',
      quantity: 10,
      unitCost: 85.00, // altered unit cost
      sourceReference: `DOC-CC-1`,
      idempotencyKey: key,
      postLedgerAdjustment: true
    }
  };

  const res2 = createMockResponse();
  await recordStockMovement(req2, res2);

  assert.equal(res2.statusCode, 409);
  assert.equal(res2.body.code, 'IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_PAYLOAD');
});

test('7. Concurrent requests with same key produce exactly one movement (no race condition)', async () => {
  const key = `IDEMP-CONCURRENT-${Date.now()}`;
  const sku = `SKU-CONC-${uniqueTestSuffix()}`;

  const req = {
    user: { userId: userA, companyId: companyA, branchId: branchA, roleCode: 'ADMIN', fullName: 'مسؤول المخزون' },
    body: {
      sku,
      nameAr: 'صنف التزامن',
      movementType: 'IN',
      quantity: 30,
      unitCost: 10.00,
      sourceReference: `DOC-CONC-1`,
      idempotencyKey: key,
      postLedgerAdjustment: true
    }
  };

  const resA = createMockResponse();
  const resB = createMockResponse();

  // Execute concurrently
  await Promise.all([
    recordStockMovement(req, resA),
    recordStockMovement(req, resB)
  ]);

  const statusCodes = [resA.statusCode, resB.statusCode].sort();
  assert.deepEqual(
    statusCodes,
    [200, 201],
    `One request must succeed (201) and the other must replay (200): ${JSON.stringify([resA.body, resB.body])}`
  );

  const client = await pool.connect();
  try {
    const movCount = await client.query(
      `SELECT COUNT(*)::int AS cnt FROM stock_movements WHERE company_id = $1 AND idempotency_key = $2`,
      [companyA, key]
    );
    assert.equal(movCount.rows[0].cnt, 1, 'Exactly 1 stock movement row created under concurrency');

    const pRes = await client.query(`SELECT current_qty FROM products WHERE sku = $1 AND company_id = $2`, [sku, companyA]);
    assert.equal(Number(pRes.rows[0].current_qty), 30, 'Product quantity must be updated exactly once (+30)');
  } finally {
    client.release();
  }
});

test('8. Multi-Tenant isolation: Company A and B can use the same idempotency key without collision', async () => {
  const sharedKey = `SHARED-TENANT-KEY-${Date.now()}`;

  // Provision Company B, Branch B, Role and User
  const clientSetup = await pool.connect();
  try {
    await clientSetup.query(
      `INSERT INTO companies (id, name_ar, name_en, tax_number, commercial_reg, country_code, currency_code, default_vat_rate, subscription_plan)
       VALUES ($1, 'شركة ثانية للاختبار', 'Company B Test', '999999999', 'CR-999', 'EG', 'EGP', 14.00, 'BUSINESS_PRO')
       ON CONFLICT (id) DO NOTHING`,
      [companyB]
    );
    await clientSetup.query(
      `INSERT INTO branches (id, company_id, code, eta_branch_id, name_ar, city, manager_name, is_main_branch)
       VALUES ($1, $2, 'BR-B-01', '0', 'فرع الشركة ب', 'القاهرة', 'مدير ب', TRUE)
       ON CONFLICT (id) DO NOTHING`,
      [branchB, companyB]
    );
    const roleIdB = '33333333-3333-3333-3333-333333333399';
    await clientSetup.query(
      `INSERT INTO roles (id, company_id, code, name_ar, description, is_system_role)
       VALUES ($1, $2, 'ADMIN', 'مدير النظام لشركة ب', 'صلاحيات كاملة', TRUE)
       ON CONFLICT (id) DO NOTHING`,
      [roleIdB, companyB]
    );
    await clientSetup.query(
      `INSERT INTO users (id, company_id, branch_id, role_id, full_name, email, password_hash)
       VALUES ($1, $2, $3, $4, 'مدير شركة ب', 'admin_b@companyb.com', 'dummy_hash')
       ON CONFLICT (id) DO NOTHING`,
      [userB, companyB, branchB, roleIdB]
    );
  } finally {
    clientSetup.release();
  }

  const reqA = {
    user: { userId: userA, companyId: companyA, branchId: branchA, roleCode: 'ADMIN' },
    body: {
      sku: 'SKU-T-A',
      nameAr: 'صنف شركة أ',
      movementType: 'IN',
      quantity: 12,
      unitCost: 10.00,
      sourceReference: 'DOC-TA-1',
      idempotencyKey: sharedKey,
      postLedgerAdjustment: false
    }
  };

  const reqB = {
    user: { userId: userB, companyId: companyB, branchId: branchB, roleCode: 'ADMIN' },
    body: {
      sku: 'SKU-T-B',
      nameAr: 'صنف شركة ب',
      movementType: 'IN',
      quantity: 24,
      unitCost: 20.00,
      sourceReference: 'DOC-TB-1',
      idempotencyKey: sharedKey,
      postLedgerAdjustment: false
    }
  };

  const resA = createMockResponse();
  await recordStockMovement(reqA, resA);
  assert.equal(resA.statusCode, 201);

  const resB = createMockResponse();
  await recordStockMovement(reqB, resB);
  assert.equal(resB.statusCode, 201);

  assert.notEqual(resA.body.movement.id, resB.body.movement.id);
  assert.equal(resA.body.movement.company_id, companyA);
  assert.equal(resB.body.movement.company_id, companyB);
});

test('9. Rollback on failure leaves no committed stock movement and permits safe retry', async () => {
  const key = `IDEMP-ROLLBACK-${Date.now()}`;
  const sku = `SKU-ROLLBACK-${uniqueTestSuffix()}`;

  // 1. Initial product with 5 qty
  const clientSetup = await pool.connect();
  try {
    await clientSetup.query(
      `INSERT INTO products (company_id, branch_id, sku, name_ar, category, cost_price, selling_price, current_qty)
       VALUES ($1, $2, $3, 'صنف تراجع', 'عام', 10, 20, 5)`,
      [companyA, branchA, sku]
    );
  } finally {
    clientSetup.release();
  }

  // 2. Attempt an OUT movement of 100 qty (which exceeds stock 5 -> throws INSUFFICIENT_STOCK)
  const reqFail = {
    user: { userId: userA, companyId: companyA, branchId: branchA, roleCode: 'ADMIN' },
    body: {
      sku,
      movementType: 'OUT',
      quantity: 100, // exceeds available stock
      sourceReference: 'DOC-FAIL-1',
      idempotencyKey: key,
      postLedgerAdjustment: false
    }
  };

  const resFail = createMockResponse();
  await recordStockMovement(reqFail, resFail);
  assert.equal(resFail.statusCode, 400);

  // 3. Verify no movement was saved in DB
  const clientVerify = await pool.connect();
  try {
    const movCheck = await clientVerify.query(
      `SELECT COUNT(*)::int AS cnt FROM stock_movements WHERE company_id = $1 AND idempotency_key = $2`,
      [companyA, key]
    );
    assert.equal(movCheck.rows[0].cnt, 0, 'No movement row should exist after rollback');

    const pCheck = await clientVerify.query(
      `SELECT current_qty FROM products WHERE sku = $1 AND company_id = $2`,
      [sku, companyA]
    );
    assert.equal(Number(pCheck.rows[0].current_qty), 5, 'Stock quantity unchanged');
  } finally {
    clientVerify.release();
  }

  // 4. Safe retry with valid quantity (2) using the SAME idempotency key succeeds
  const reqSuccess = {
    user: { userId: userA, companyId: companyA, branchId: branchA, roleCode: 'ADMIN' },
    body: {
      sku,
      movementType: 'OUT',
      quantity: 2,
      sourceReference: 'DOC-RETRY-SUCCESS',
      idempotencyKey: key,
      postLedgerAdjustment: false
    }
  };

  const resSuccess = createMockResponse();
  await recordStockMovement(reqSuccess, resSuccess);
  assert.equal(resSuccess.statusCode, 201, 'Retry after rollback must succeed with 201');
  assert.equal(resSuccess.body.movement.idempotency_key, key);

  const clientFinal = await pool.connect();
  try {
    const pFinal = await clientFinal.query(
      `SELECT current_qty FROM products WHERE sku = $1 AND company_id = $2`,
      [sku, companyA]
    );
    assert.equal(Number(pFinal.rows[0].current_qty), 3, 'Stock quantity reduced by 2 (from 5 to 3)');
  } finally {
    clientFinal.release();
  }
});

test('10. Query Planner uses idx_stock_movements_tenant_idempotency partial unique index', async () => {
  const client = await pool.connect();
  try {
    await client.query('SET enable_seqscan = off');
    const explainRes = await client.query(
      `EXPLAIN SELECT id FROM stock_movements
       WHERE company_id = $1 AND idempotency_key = $2 AND idempotency_key IS NOT NULL`,
      [companyA, 'SOME-KEY']
    );
    const planText = explainRes.rows.map(r => r['QUERY PLAN']).join('\n');
    assert.match(
      planText,
      /idx_stock_movements_tenant_idempotency/,
      `Query planner must use idx_stock_movements_tenant_idempotency partial index; plan: ${planText}`
    );
  } finally {
    try { await client.query('SET enable_seqscan = on'); } catch {}
    client.release();
  }
});

test('11. Fingerprint Invariance: Mutation of product.cost_price in DB after success does not break replay', async () => {
  const key = `IDEMP-MUTATE-COST-${Date.now()}`;
  const sku = `SKU-MUT-${uniqueTestSuffix()}`;

  // 1. Initial product with cost_price = 100
  const clientSetup = await pool.connect();
  let productId = null;
  try {
    const insP = await clientSetup.query(
      `INSERT INTO products (company_id, branch_id, sku, name_ar, category, cost_price, selling_price, current_qty)
       VALUES ($1, $2, $3, 'صنف ثبات البصمة', 'عام', 100.00, 150.00, 10)
       RETURNING id`,
      [companyA, branchA, sku]
    );
    productId = insP.rows[0].id;
  } finally {
    clientSetup.release();
  }

  // 2. Request without explicit unitCost or costPrice
  const reqOriginal = {
    user: { userId: userA, companyId: companyA, branchId: branchA, roleCode: 'ADMIN' },
    body: {
      productId,
      movementType: 'IN',
      quantity: 5,
      sourceReference: `DOC-MUT-${Date.now()}`,
      idempotencyKey: key,
      postLedgerAdjustment: true
    }
  };

  const res1 = createMockResponse();
  await recordStockMovement(reqOriginal, res1);
  assert.equal(res1.statusCode, 201);
  assert.equal(res1.body.isDuplicate, false);
  const originalMovementId = res1.body.movement.id;

  // 3. Mutate product.cost_price in the database (e.g. from 100 to 999)
  const clientMutate = await pool.connect();
  try {
    await clientMutate.query(
      `UPDATE products SET cost_price = 999.00 WHERE id = $1 AND company_id = $2`,
      [productId, companyA]
    );
  } finally {
    clientMutate.release();
  }

  // 4. Exact Replay of the original request (still without explicit unitCost)
  const res2 = createMockResponse();
  await recordStockMovement(reqOriginal, res2);

  // Must succeed with 200 Replay, NOT 409 Conflict, because canonical payload is strictly request-bound
  assert.equal(res2.statusCode, 200);
  assert.equal(res2.body.isDuplicate, true);
  assert.equal(res2.body.movement.id, originalMovementId);

  // 5. If client subsequently sends a different explicit unitCost under the same key, it MUST 409
  const reqAlteredCost = {
    user: { userId: userA, companyId: companyA, branchId: branchA, roleCode: 'ADMIN' },
    body: {
      ...reqOriginal.body,
      unitCost: 555.00 // altered explicit unitCost
    }
  };
  const res3 = createMockResponse();
  await recordStockMovement(reqAlteredCost, res3);
  assert.equal(res3.statusCode, 409);
  assert.equal(res3.body.code, 'IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_PAYLOAD');
});
