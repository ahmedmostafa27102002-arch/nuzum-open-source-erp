'use strict';

/**
 * Targeted PostgreSQL 16 Integration Regression Test:
 * Verifies listPurchaseOrders (/api/v1/purchasing/orders) query execution and
 * ensures receipts grouping with LATERAL supplier_invoice_matches does not throw
 * SQL 42803 (ungrouped column error on m.status or m.invoice_number).
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const databaseUrl = process.env.DATABASE_URL || 'postgresql://postgres:postgres@127.0.0.1:54329/nuzum_cloud_erp';
process.env.DATABASE_URL = databaseUrl;

delete require.cache[require.resolve('../dist/config/db')];
delete require.cache[require.resolve('../dist/controllers/purchasingController')];

const { pool } = require('../dist/config/db');
const {
  createPurchaseOrder,
  decidePurchaseOrder,
  receivePurchaseOrder,
  submitSupplierInvoiceMatch,
  listPurchaseOrders
} = require('../dist/controllers/purchasingController');

const testCompanyId = '11111111-1111-1111-1111-111111111111';
const testBranchCairoId = '22222222-2222-2222-2222-222222222201';
const userMakerId = '44444444-4444-4444-4444-444444444401';
const userCheckerId = '44444444-4444-4444-4444-444444444402';

function mockUser(overrides = {}) {
  return {
    userId: userMakerId,
    companyId: testCompanyId,
    branchId: testBranchCairoId,
    roleCode: 'ADMIN',
    fullName: 'مدير النظام التجريبي',
    permissions: {},
    ...overrides
  };
}

function mockResponse() {
  return {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(data) {
      this.body = data;
      return this;
    }
  };
}

async function queryDb(sql, params = []) {
  const client = await pool.connect();
  try {
    await client.query(`SELECT set_config('app.current_company_id', $1, false)`, [testCompanyId]);
    return await client.query(sql, params);
  } finally {
    client.release();
  }
}

test.after(async () => {
  await pool.end();
});

test('Purchasing Orders Hydration: listPurchaseOrders executes without SQL 42803 grouping error and returns attached receipts', async () => {
  // 1. Get Cairo supplier and product
  const supplierRow = (await queryDb(
    `SELECT id FROM partners WHERE company_id = $1 AND partner_type = 'SUPPLIER' LIMIT 1`,
    [testCompanyId]
  )).rows[0];
  assert.ok(supplierRow, 'Supplier must exist in seed data');

  const productRow = (await queryDb(
    `SELECT id, sku FROM products WHERE company_id = $1 AND branch_id = $2 AND sku = 'PRD-101'`,
    [testCompanyId, testBranchCairoId]
  )).rows[0];
  assert.ok(productRow, 'Product PRD-101 must exist');

  const orderNumber = `PO-REG-${Date.now().toString(36).toUpperCase()}`;
  const idempotencyKey = `idemp-${orderNumber}`;

  // 2. Create Purchase Order
  const reqCreate = {
    user: mockUser({ userId: userMakerId }),
    body: {
      orderNumber,
      orderDate: '2026-10-24',
      branchId: testBranchCairoId,
      supplierId: supplierRow.id,
      idempotencyKey,
      lines: [
        {
          productId: productRow.id,
          quantity: 2,
          unitCost: 1500,
          taxRate: 14
        }
      ]
    }
  };
  const resCreate = mockResponse();
  await createPurchaseOrder(reqCreate, resCreate);
  assert.equal(resCreate.statusCode, 201);
  const poId = resCreate.body.purchaseOrderId;

  // 3. Approve Purchase Order (Maker-Checker with distinct user)
  const reqApprove = {
    user: mockUser({ userId: userCheckerId }),
    params: { id: poId },
    body: { decision: 'APPROVE' }
  };
  const resApprove = mockResponse();
  await decidePurchaseOrder(reqApprove, resApprove);
  assert.equal(resApprove.statusCode, 200);

  // 4. Receive Purchase Order (Creates purchase_receipts + lines)
  const poLineRow = (await queryDb(
    `SELECT id FROM purchase_order_lines WHERE purchase_order_id = $1`,
    [poId]
  )).rows[0];

  const reqReceive = {
    user: mockUser({ userId: userMakerId }),
    params: { id: poId },
    body: {
      idempotencyKey: `idemp-rec-${orderNumber}`,
      lines: [{ orderLineId: poLineRow.id, quantity: 1 }]
    }
  };
  const resReceive = mockResponse();
  await receivePurchaseOrder(reqReceive, resReceive);
  assert.equal(resReceive.statusCode, 201);
  const receiptId = resReceive.body.receiptId;

  // 5. Submit Supplier Invoice Match (Creates supplier_invoice_matches linked to receipt)
  const reqMatch = {
    user: mockUser({ userId: userMakerId }),
    params: { receiptId },
    body: {
      invoiceNumber: `INV-${orderNumber}`,
      invoiceDate: '2026-10-24',
      idempotencyKey: `idemp-match-${orderNumber}`,
      documentReference: 'ARCHIVE-REF-12345',
      documentSha256: 'a'.repeat(64),
      subtotal: 1500,
      taxAmount: 210,
      totalAmount: 1710
    }
  };
  const resMatch = mockResponse();
  await submitSupplierInvoiceMatch(reqMatch, resMatch);
  assert.equal(resMatch.statusCode, 201);

  // 6. Call listPurchaseOrders across company
  const reqListAll = {
    user: mockUser({ roleCode: 'ADMIN' }),
    query: {}
  };
  const resListAll = mockResponse();
  await listPurchaseOrders(reqListAll, resListAll);
  assert.equal(resListAll.statusCode, 200, `listPurchaseOrders failed: ${JSON.stringify(resListAll.body)}`);
  assert.ok(Array.isArray(resListAll.body?.purchaseOrders), 'Expected purchaseOrders array');

  // Find our created PO
  const targetPo = resListAll.body.purchaseOrders.find(o => o.id === poId);
  assert.ok(targetPo, 'Created purchase order must appear in list');
  assert.equal(targetPo.status, 'PARTIALLY_RECEIVED');
  assert.ok(Array.isArray(targetPo.receipts), 'Order must have receipts array');
  assert.equal(targetPo.receipts.length, 1, 'Order must have exactly 1 receipt');

  const receiptItem = targetPo.receipts[0];
  assert.equal(receiptItem.id, receiptId);
  assert.equal(Number(receiptItem.subtotal), 1500);
  assert.equal(Number(receiptItem.tax_amount), 210);
  assert.equal(Number(receiptItem.total_amount), 1710);
  assert.equal(receiptItem.match_status, 'PENDING_VERIFICATION');
  assert.equal(receiptItem.invoice_number, `INV-${orderNumber}`);

  // 7. Call listPurchaseOrders with branch filter
  const reqListBranch = {
    user: mockUser({ roleCode: 'ADMIN' }),
    query: { branchId: testBranchCairoId }
  };
  const resListBranch = mockResponse();
  await listPurchaseOrders(reqListBranch, resListBranch);
  assert.equal(resListBranch.statusCode, 200);
  const targetPoBranch = resListBranch.body.purchaseOrders.find(o => o.id === poId);
  assert.ok(targetPoBranch, 'Branch-scoped query must find order');
});
