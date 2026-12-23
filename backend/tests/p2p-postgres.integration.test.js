'use strict';

/**
 * Nuzum Cloud ERP - PostgreSQL 16 Integration Tests for Procure-to-Pay (P2P) Lifecycle
 *
 * Exercises the genuine purchasingController and partnerPaymentsController against live PostgreSQL:
 * 1. Purchase Order Creation & Maker-Checker Independent Approval
 * 2. Partial and Full Goods Receipts (GRN), Weighted-Average Valuation, Stock Movements & GRNI (2106)
 * 3. Supplier Invoice 3-Way Matching, Document Verification & AP (2101) / Input VAT (1203) Recognition
 * 4. Supplier Payment Disbursement, Multi-Line Allocation & AP Subledger Reduction
 * 5. Inventory Integrity (Zero Double-Counting of Stock Quantities and Asset Valuation)
 * 6. Security, Branch Isolation, Idempotency & Transaction Rollback Atomicity
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');

// Note: Default pg behavior returns DATE (OID 1082) as a JavaScript Date object.
// We intentionally do NOT override types.setTypeParser(1082) here, so the integration test
// verifies that purchasingController.normalizeDateOnly correctly handles default pg Date objects.

const databaseUrl = process.env.DATABASE_URL || 'postgresql://postgres:postgres@127.0.0.1:54329/nuzum_cloud_erp';
process.env.DATABASE_URL = databaseUrl;

// Ensure db config and controllers load with the integration DATABASE_URL
delete require.cache[require.resolve('../dist/config/db')];
delete require.cache[require.resolve('../dist/controllers/purchasingController')];
delete require.cache[require.resolve('../dist/controllers/partnerPaymentsController')];
delete require.cache[require.resolve('../dist/services/ledgerService')];

const { pool } = require('../dist/config/db');
const {
  createPurchaseOrder,
  decidePurchaseOrder,
  receivePurchaseOrder,
  submitSupplierInvoiceMatch,
  decideSupplierInvoiceMatch
} = require('../dist/controllers/purchasingController');
const { createPartnerPayment } = require('../dist/controllers/partnerPaymentsController');

const testCompanyId = '11111111-1111-1111-1111-111111111111';
const testBranchCairoId = '22222222-2222-2222-2222-222222222201';
const testBranchAlexId = '22222222-2222-2222-2222-222222222202';
const testSupplierId = '66666666-6666-6666-6666-666666666602';

// Seeded users:
const userMakerId = '44444444-4444-4444-4444-444444444401'; // Admin / Maker
const userCheckerId = '44444444-4444-4444-4444-444444444402'; // Accountant / Checker
const userAlexId = '44444444-4444-4444-4444-444444444403'; // Alexandria branch user
const userAuditorId = '44444444-4444-4444-4444-444444444404'; // Independent Auditor

function mockUser(overrides = {}) {
  return {
    userId: userMakerId,
    companyId: testCompanyId,
    branchId: testBranchCairoId,
    roleCode: 'ADMIN',
    fullName: 'مستخدم تجريبي للمشتريات',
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

test('P2P Integration Scenario 1: Purchase Order Creation, Maker-Checker Enforcement, and Independent Approval', async () => {
  // Query product PRD-101 in Cairo branch
  const productRow = (await queryDb(
    `SELECT id, sku, cost_price, current_qty FROM products WHERE company_id = $1 AND sku = 'PRD-101' AND branch_id = $2`,
    [testCompanyId, testBranchCairoId]
  )).rows[0];
  assert.ok(productRow, 'Product PRD-101 must exist in Cairo branch');

  const initialQty = Number(productRow.current_qty);
  const initialCost = Number(productRow.cost_price);

  const orderNumber = `PO-P2P-${Date.now().toString(36).toUpperCase()}`;
  const idempotencyKey = `idemp-po-${orderNumber}`;

  // 1. Maker creates Purchase Order for 10 units @ 20,000 unit cost (14% VAT)
  const reqCreate = {
    user: mockUser({ userId: userMakerId, roleCode: 'ADMIN' }),
    body: {
      orderNumber,
      orderDate: '2026-11-23',
      branchId: testBranchCairoId,
      supplierId: testSupplierId,
      idempotencyKey,
      lines: [
        {
          productId: productRow.id,
          quantity: 10,
          unitCost: 20000.00,
          taxRate: 14.00
        }
      ]
    }
  };
  const resCreate = mockResponse();
  await createPurchaseOrder(reqCreate, resCreate);

  assert.equal(resCreate.statusCode, 201, `Expected 201 Created but received ${resCreate.statusCode}: ${JSON.stringify(resCreate.body)}`);
  assert.equal(resCreate.body.status, 'PENDING_APPROVAL');
  assert.equal(resCreate.body.orderTotal, 228000.00); // 10 * 20,000 = 200,000 + 14% = 228,000
  const poId = resCreate.body.purchaseOrderId;
  assert.ok(poId, 'purchaseOrderId must be returned');

  // Direct database confirmation: zero mutations to stock, zero journal entries
  const poDb = (await queryDb(`SELECT status, requested_by, approved_by, order_total FROM purchase_orders WHERE id = $1`, [poId])).rows[0];
  assert.equal(poDb.status, 'PENDING_APPROVAL');
  assert.equal(poDb.requested_by, userMakerId);
  assert.equal(poDb.approved_by, null);
  assert.equal(Number(poDb.order_total), 228000.00);

  const poLineDb = (await queryDb(`SELECT ordered_quantity, received_quantity, unit_cost, tax_rate FROM purchase_order_lines WHERE purchase_order_id = $1`, [poId])).rows[0];
  assert.equal(Number(poLineDb.ordered_quantity), 10.00);
  assert.equal(Number(poLineDb.received_quantity), 0.00);

  // Confirm product quantity and valuation did not change
  const productAfterCreate = (await queryDb(`SELECT cost_price, current_qty FROM products WHERE id = $1`, [productRow.id])).rows[0];
  assert.equal(Number(productAfterCreate.current_qty), initialQty, 'Product quantity must not change upon PO creation');
  assert.equal(Number(productAfterCreate.cost_price), initialCost, 'Product cost price must not change upon PO creation');

  // Confirm zero stock movements and zero journal entries
  const stockMovementsCount = (await queryDb(`SELECT count(*) as c FROM stock_movements WHERE reference_code = $1`, [orderNumber])).rows[0].c;
  assert.equal(Number(stockMovementsCount), 0, 'Zero stock movements must be created on PO creation');

  // 2. Maker-Checker enforcement: Maker cannot approve their own order
  const reqMakerApprove = {
    user: mockUser({ userId: userMakerId, roleCode: 'ADMIN' }),
    params: { id: poId },
    body: { decision: 'APPROVE' }
  };
  const resMakerApprove = mockResponse();
  await decidePurchaseOrder(reqMakerApprove, resMakerApprove);

  assert.equal(resMakerApprove.statusCode, 403, 'Maker must be forbidden from approving own PO');
  assert.equal(resMakerApprove.body.code, 'MAKER_CANNOT_REVIEW');

  // Verify DB state remains PENDING_APPROVAL
  const poStillPending = (await queryDb(`SELECT status, approved_by FROM purchase_orders WHERE id = $1`, [poId])).rows[0];
  assert.equal(poStillPending.status, 'PENDING_APPROVAL');
  assert.equal(poStillPending.approved_by, null);

  // 3. Independent checker (User B) approves the purchase order
  const reqCheckerApprove = {
    user: mockUser({ userId: userCheckerId, roleCode: 'ACCOUNTANT' }),
    params: { id: poId },
    body: { decision: 'APPROVE' }
  };
  const resCheckerApprove = mockResponse();
  await decidePurchaseOrder(reqCheckerApprove, resCheckerApprove);
  assert.equal(resCheckerApprove.statusCode, 200, `Expected 200 but got ${resCheckerApprove.statusCode}: ${JSON.stringify(resCheckerApprove.body)}`);
  assert.equal(resCheckerApprove.body.status, 'APPROVED');

  // Verify DB state: APPROVED, approved_by set, approved_by <> requested_by
  const poApproved = (await queryDb(`SELECT status, requested_by, approved_by FROM purchase_orders WHERE id = $1`, [poId])).rows[0];
  assert.equal(poApproved.status, 'APPROVED');
  assert.equal(poApproved.approved_by, userCheckerId);
  assert.notEqual(poApproved.approved_by, poApproved.requested_by);
});

test('P2P Integration Scenario 2: Partial & Full Goods Receipt, Weighted-Average Valuation, and GRNI Journal Posting', async () => {
  const productRow = (await queryDb(
    `SELECT id, sku, cost_price, current_qty FROM products WHERE company_id = $1 AND sku = 'PRD-101' AND branch_id = $2`,
    [testCompanyId, testBranchCairoId]
  )).rows[0];

  const initialQty = Number(productRow.current_qty);
  const initialCost = Number(productRow.cost_price);
  const initialValuation = Number((initialQty * initialCost).toFixed(2));

  // 1. Create and approve a purchase order for 10 units @ 20,000
  const orderNumber = `PO-GRN-${Date.now().toString(36).toUpperCase()}`;
  const reqCreate = {
    user: mockUser({ userId: userMakerId }),
    body: {
      orderNumber,
      orderDate: '2026-11-23',
      branchId: testBranchCairoId,
      supplierId: testSupplierId,
      idempotencyKey: `idemp-po-${orderNumber}`,
      lines: [{ productId: productRow.id, quantity: 10, unitCost: 20000.00, taxRate: 14.00 }]
    }
  };
  const resCreate = mockResponse();
  await createPurchaseOrder(reqCreate, resCreate);
  const poId = resCreate.body.purchaseOrderId;

  // Approve PO with independent checker
  const resApprove = mockResponse();
  await decidePurchaseOrder({ user: mockUser({ userId: userCheckerId }), params: { id: poId }, body: { decision: 'APPROVE' } }, resApprove);
  assert.equal(resApprove.statusCode, 200);

  const poLineId = (await queryDb(`SELECT id FROM purchase_order_lines WHERE purchase_order_id = $1`, [poId])).rows[0].id;

  // 2. Partial Goods Receipt: Receive 4 units
  const grn1Key = `idemp-grn1-${orderNumber}`;
  const reqReceipt1 = {
    user: mockUser({ userId: userMakerId, roleCode: 'ADMIN' }),
    params: { id: poId },
    body: {
      idempotencyKey: grn1Key,
      lines: [{ orderLineId: poLineId, quantity: 4.00 }]
    }
  };
  const resReceipt1 = mockResponse();
  await receivePurchaseOrder(reqReceipt1, resReceipt1);

  assert.equal(resReceipt1.statusCode, 201);
  assert.equal(resReceipt1.body.status, 'PARTIALLY_RECEIVED');
  assert.equal(resReceipt1.body.receivedNet, 80000.00); // 4 * 20,000
  const grn1Number = resReceipt1.body.receiptNumber;
  const grn1Id = resReceipt1.body.receiptId;
  const grn1JeId = resReceipt1.body.journalEntry.journalEntryId;

  // Verify inventory quantity and weighted average cost recomputation after GRN-1:
  // oldQty = initialQty, oldCost = initialCost
  // addedQty = 4, addedCost = 20,000 -> addedNet = 80,000
  // expectedNewQty = initialQty + 4
  // expectedNewCost = round2((initialValuation + 80000) / expectedNewQty)
  const expectedQty1 = initialQty + 4;
  const expectedCost1 = Number(((initialValuation + 80000.00) / expectedQty1).toFixed(2));

  const productAfterGrn1 = (await queryDb(`SELECT current_qty, cost_price FROM products WHERE id = $1`, [productRow.id])).rows[0];
  assert.equal(Number(productAfterGrn1.current_qty), expectedQty1, 'Product quantity must increase by 4');
  assert.equal(Number(productAfterGrn1.cost_price), expectedCost1, 'Product cost price must match weighted-average cost');

  // Verify stock movements table
  const sm1 = (await queryDb(`SELECT movement_type, quantity, reference_code FROM stock_movements WHERE reference_code = $1`, [grn1Number])).rows[0];
  assert.ok(sm1, 'stock_movements record must be inserted');
  assert.equal(sm1.movement_type, 'IN');
  assert.equal(Number(sm1.quantity), 4.00);

  // Verify journal entry for GRN-1: Dr 1104 (Inventory), Cr 2106 (GRNI)
  const je1Lines = (await queryDb(
    `SELECT coa.account_code, l.debit, l.credit
     FROM journal_entry_lines l
     JOIN chart_of_accounts coa ON coa.id = l.account_id
     WHERE l.journal_entry_id = $1
     ORDER BY coa.account_code`,
    [grn1JeId]
  )).rows;

  const invLine1 = je1Lines.find((l) => l.account_code === '1104');
  const grniLine1 = je1Lines.find((l) => l.account_code === '2106');
  assert.ok(invLine1 && Number(invLine1.debit) > 0, 'Inventory 1104 must be debited');
  assert.ok(grniLine1 && Number(grniLine1.credit) === 80000.00, 'GRNI 2106 must be credited 80,000.00');

  const totalDebit1 = je1Lines.reduce((sum, l) => sum + Number(l.debit), 0);
  const totalCredit1 = je1Lines.reduce((sum, l) => sum + Number(l.credit), 0);
  assert.equal(Number(totalDebit1.toFixed(2)), Number(totalCredit1.toFixed(2)), 'GRN-1 Journal Entry must be balanced');

  // Verify PO status and received quantity after GRN-1
  const poAfterGrn1 = (await queryDb(`SELECT status FROM purchase_orders WHERE id = $1`, [poId])).rows[0];
  assert.equal(poAfterGrn1.status, 'PARTIALLY_RECEIVED');
  const poLineAfterGrn1 = (await queryDb(`SELECT received_quantity FROM purchase_order_lines WHERE id = $1`, [poLineId])).rows[0];
  assert.equal(Number(poLineAfterGrn1.received_quantity), 4.00);

  // 3. Second Goods Receipt: Receive remaining 6 units -> PO status transitions to RECEIVED
  const grn2Key = `idemp-grn2-${orderNumber}`;
  const reqReceipt2 = {
    user: mockUser({ userId: userMakerId, roleCode: 'ADMIN' }),
    params: { id: poId },
    body: {
      idempotencyKey: grn2Key,
      lines: [{ orderLineId: poLineId, quantity: 6.00 }]
    }
  };
  const resReceipt2 = mockResponse();
  await receivePurchaseOrder(reqReceipt2, resReceipt2);

  assert.equal(resReceipt2.statusCode, 201);
  assert.equal(resReceipt2.body.status, 'RECEIVED', 'Order status must transition to RECEIVED when all lines are received');
  assert.equal(resReceipt2.body.receivedNet, 120000.00); // 6 * 20,000
  const grn2Number = resReceipt2.body.receiptNumber;
  const grn2JeId = resReceipt2.body.journalEntry.journalEntryId;

  const expectedQty2 = expectedQty1 + 6;
  const expectedValuationBeforeGrn2 = expectedQty1 * expectedCost1;
  const expectedCost2 = Number(((expectedValuationBeforeGrn2 + 120000.00) / expectedQty2).toFixed(2));

  const productAfterGrn2 = (await queryDb(`SELECT current_qty, cost_price FROM products WHERE id = $1`, [productRow.id])).rows[0];
  assert.equal(Number(productAfterGrn2.current_qty), expectedQty2, 'Product quantity must increase by another 6');
  assert.equal(Number(productAfterGrn2.cost_price), expectedCost2, 'Product cost price must match updated weighted-average');

  // Verify stock movement for GRN-2
  const sm2 = (await queryDb(`SELECT movement_type, quantity, reference_code FROM stock_movements WHERE reference_code = $1`, [grn2Number])).rows[0];
  assert.ok(sm2);
  assert.equal(Number(sm2.quantity), 6.00);

  // Verify journal entry for GRN-2
  const je2Lines = (await queryDb(
    `SELECT coa.account_code, l.debit, l.credit
     FROM journal_entry_lines l
     JOIN chart_of_accounts coa ON coa.id = l.account_id
     WHERE l.journal_entry_id = $1`,
    [grn2JeId]
  )).rows;

  const grniLine2 = je2Lines.find((l) => l.account_code === '2106');
  assert.ok(grniLine2 && Number(grniLine2.credit) === 120000.00, 'GRNI 2106 must be credited 120,000.00');

  const totalDebit2 = je2Lines.reduce((sum, l) => sum + Number(l.debit), 0);
  const totalCredit2 = je2Lines.reduce((sum, l) => sum + Number(l.credit), 0);
  assert.equal(Number(totalDebit2.toFixed(2)), Number(totalCredit2.toFixed(2)), 'GRN-2 Journal Entry must be balanced');

  // Verify PO line received_quantity == ordered_quantity
  const poLineFinal = (await queryDb(`SELECT ordered_quantity, received_quantity FROM purchase_order_lines WHERE id = $1`, [poLineId])).rows[0];
  assert.equal(Number(poLineFinal.received_quantity), Number(poLineFinal.ordered_quantity));
});

test('P2P Integration Scenario 3: Supplier Invoice 3-Way Match Submission, Independent Verification, and AP / Input VAT Recognition', async () => {
  const productRow = (await queryDb(
    `SELECT id, sku FROM products WHERE company_id = $1 AND sku = 'PRD-101' AND branch_id = $2`,
    [testCompanyId, testBranchCairoId]
  )).rows[0];

  // Create & approve PO for 5 units @ 20,000 (14% VAT)
  const orderNumber = `PO-MATCH-${Date.now().toString(36).toUpperCase()}`;
  const resCreate = mockResponse();
  await createPurchaseOrder({
    user: mockUser({ userId: userMakerId }),
    body: {
      orderNumber,
      orderDate: '2026-11-23',
      branchId: testBranchCairoId,
      supplierId: testSupplierId,
      idempotencyKey: `idemp-po-${orderNumber}`,
      lines: [{ productId: productRow.id, quantity: 5, unitCost: 20000.00, taxRate: 14.00 }]
    }
  }, resCreate);
  const poId = resCreate.body.purchaseOrderId;

  const resApprove = mockResponse();
  await decidePurchaseOrder({ user: mockUser({ userId: userCheckerId }), params: { id: poId }, body: { decision: 'APPROVE' } }, resApprove);

  const poLineId = (await queryDb(`SELECT id FROM purchase_order_lines WHERE purchase_order_id = $1`, [poId])).rows[0].id;

  // Receive goods (5 units @ 20,000 -> subtotal = 100,000, 14% tax = 14,000, total = 114,000)
  const resReceipt = mockResponse();
  await receivePurchaseOrder({
    user: mockUser({ userId: userMakerId }),
    params: { id: poId },
    body: {
      idempotencyKey: `idemp-grn-${orderNumber}`,
      lines: [{ orderLineId: poLineId, quantity: 5.00 }]
    }
  }, resReceipt);
  assert.equal(resReceipt.statusCode, 201);
  const receiptId = resReceipt.body.receiptId;

  // Supplier partner balance before invoice match
  const supplierBefore = (await queryDb(`SELECT current_balance FROM partners WHERE id = $1`, [testSupplierId])).rows[0];
  const initialSupplierBalance = Number(supplierBefore.current_balance);

  // 1. Submit Supplier Invoice Match for the GRN
  const supplierInvoiceNumber = `SINV-${Date.now().toString(36).toUpperCase()}`;
  const documentSha256 = crypto.createHash('sha256').update(`DOC-PAYLOAD-${supplierInvoiceNumber}`).digest('hex');
  const matchIdempKey = `idemp-match-${supplierInvoiceNumber}`;

  const reqMatch = {
    user: mockUser({ userId: userCheckerId, roleCode: 'ACCOUNTANT' }),
    params: { receiptId },
    body: {
      invoiceNumber: supplierInvoiceNumber,
      invoiceDate: '2026-11-23',
      documentReference: 'TAX-INVOICE-REF-99881',
      documentSha256,
      subtotal: 100000.00,
      taxAmount: 14000.00,
      totalAmount: 114000.00,
      idempotencyKey: matchIdempKey
    }
  };
  const resMatch = mockResponse();
  await submitSupplierInvoiceMatch(reqMatch, resMatch);

  assert.equal(resMatch.statusCode, 201);
  assert.equal(resMatch.body.status, 'PENDING_VERIFICATION');
  assert.equal(resMatch.body.subtotal, 100000.00);
  assert.equal(resMatch.body.taxAmount, 14000.00);
  assert.equal(resMatch.body.totalAmount, 114000.00);
  const matchId = resMatch.body.matchId;

  // Verify DB state while pending verification: zero invoices created, zero journal entries, supplier balance unchanged
  const matchDb = (await queryDb(`SELECT status, requested_by FROM supplier_invoice_matches WHERE id = $1`, [matchId])).rows[0];
  assert.equal(matchDb.status, 'PENDING_VERIFICATION');
  assert.equal(matchDb.requested_by, userCheckerId);

  const invoicePendingCount = (await queryDb(`SELECT count(*) as c FROM invoices WHERE invoice_number = $1`, [supplierInvoiceNumber])).rows[0].c;
  assert.equal(Number(invoicePendingCount), 0, 'No invoice row should be created before match approval');

  const supplierMid = (await queryDb(`SELECT current_balance FROM partners WHERE id = $1`, [testSupplierId])).rows[0];
  assert.equal(Number(supplierMid.current_balance), initialSupplierBalance, 'Supplier balance must not change before match approval');

  // 2. Maker-checker enforcement on Match Approval:
  // - PO requester (userMakerId) cannot approve
  const reqPoMakerReview = {
    user: mockUser({ userId: userMakerId, roleCode: 'ADMIN' }),
    params: { id: matchId },
    body: { decision: 'APPROVE' }
  };
  const resPoMakerReview = mockResponse();
  await decideSupplierInvoiceMatch(reqPoMakerReview, resPoMakerReview);
  assert.equal(resPoMakerReview.statusCode, 403);
  assert.equal(resPoMakerReview.body.code, 'MAKER_CANNOT_REVIEW');

  // - Match submitter (userCheckerId) cannot approve
  const reqMatchMakerReview = {
    user: mockUser({ userId: userCheckerId, roleCode: 'ACCOUNTANT' }),
    params: { id: matchId },
    body: { decision: 'APPROVE' }
  };
  const resMatchMakerReview = mockResponse();
  await decideSupplierInvoiceMatch(reqMatchMakerReview, resMatchMakerReview);
  assert.equal(resMatchMakerReview.statusCode, 403);
  assert.equal(resMatchMakerReview.body.code, 'MAKER_CANNOT_REVIEW');

  // 3. Independent Checker (userAuditorId) approves the match
  const reqAuditorApprove = {
    user: mockUser({ userId: userAuditorId, roleCode: 'VIEWER' }),
    params: { id: matchId },
    body: { decision: 'APPROVE' }
  };
  const resAuditorApprove = mockResponse();
  await decideSupplierInvoiceMatch(reqAuditorApprove, resAuditorApprove);

  assert.equal(resAuditorApprove.statusCode, 201);
  assert.equal(resAuditorApprove.body.status, 'POSTED');
  const invoiceId = resAuditorApprove.body.invoiceId;
  const matchJeId = resAuditorApprove.body.journalEntry.journalEntryId;
  assert.ok(invoiceId, 'Invoice ID must be returned');

  // Verify created purchase invoice
  const invRow = (await queryDb(`SELECT invoice_type, payment_status, subtotal, tax_amount, total_amount FROM invoices WHERE id = $1`, [invoiceId])).rows[0];
  assert.equal(invRow.invoice_type, 'PURCHASE');
  assert.equal(invRow.payment_status, 'CREDIT');
  assert.equal(Number(invRow.subtotal), 100000.00);
  assert.equal(Number(invRow.tax_amount), 14000.00);
  assert.equal(Number(invRow.total_amount), 114000.00);

  // Verify invoice line and tax details
  const invLines = (await queryDb(`SELECT quantity, unit_price, net_total, line_tax_total FROM invoice_lines WHERE invoice_id = $1`, [invoiceId])).rows;
  assert.equal(invLines.length, 1);
  assert.equal(Number(invLines[0].quantity), 5.00);
  assert.equal(Number(invLines[0].unit_price), 20000.00);
  assert.equal(Number(invLines[0].net_total), 100000.00);
  assert.equal(Number(invLines[0].line_tax_total), 14000.00);

  const invTax = (await queryDb(`SELECT tax_rate, tax_amount, ledger_account_code FROM invoice_line_taxes WHERE invoice_line_id IN (SELECT id FROM invoice_lines WHERE invoice_id = $1)`, [invoiceId])).rows[0];
  assert.ok(invTax);
  assert.equal(Number(invTax.tax_rate), 14.00);
  assert.equal(Number(invTax.tax_amount), 14000.00);
  assert.equal(invTax.ledger_account_code, '1203', 'Input VAT must be mapped to account 1203');

  // Verify Journal Entry: Dr 2106 (GRNI clearance), Dr 1203 (Input VAT), Cr 2101 (AP)
  const matchJeLines = (await queryDb(
    `SELECT coa.account_code, l.debit, l.credit
     FROM journal_entry_lines l
     JOIN chart_of_accounts coa ON coa.id = l.account_id
     WHERE l.journal_entry_id = $1
     ORDER BY coa.account_code`,
    [matchJeId]
  )).rows;

  const vatLine = matchJeLines.find((l) => l.account_code === '1203');
  const apLine = matchJeLines.find((l) => l.account_code === '2101');
  const grniLine = matchJeLines.find((l) => l.account_code === '2106');

  assert.ok(grniLine && Number(grniLine.debit) === 100000.00, 'GRNI 2106 must be debited 100,000.00 to clear GRNI');
  assert.ok(vatLine && Number(vatLine.debit) === 14000.00, 'Recoverable Input VAT 1203 must be debited 14,000.00');
  assert.ok(apLine && Number(apLine.credit) === 114000.00, 'Accounts Payable 2101 must be credited 114,000.00');

  const totalDebitMatch = matchJeLines.reduce((sum, l) => sum + Number(l.debit), 0);
  const totalCreditMatch = matchJeLines.reduce((sum, l) => sum + Number(l.credit), 0);
  assert.equal(Number(totalDebitMatch.toFixed(2)), Number(totalCreditMatch.toFixed(2)), 'Invoice match JE must balance');

  // Verify supplier partner balance: must increase by totalAmount (114,000.00)
  const supplierAfterMatch = (await queryDb(`SELECT current_balance FROM partners WHERE id = $1`, [testSupplierId])).rows[0];
  const finalSupplierBalance = Number(supplierAfterMatch.current_balance);
  const observedBalanceDelta = Number((finalSupplierBalance - initialSupplierBalance).toFixed(2));
  assert.equal(observedBalanceDelta, 114000.00, 'Supplier current_balance must increase by invoice total (114,000.00)');
});

test('P2P Integration Scenario 4: Supplier Payment Disbursement, Allocation, and AP Clearance', async () => {
  const productRow = (await queryDb(
    `SELECT id, sku FROM products WHERE company_id = $1 AND sku = 'PRD-101' AND branch_id = $2`,
    [testCompanyId, testBranchCairoId]
  )).rows[0];

  // Complete upstream P2P flow: PO -> Approval -> Receipt -> Invoice Match -> Approval
  const orderNumber = `PO-PAY-${Date.now().toString(36).toUpperCase()}`;
  const resCreate = mockResponse();
  await createPurchaseOrder({
    user: mockUser({ userId: userMakerId }),
    body: {
      orderNumber,
      orderDate: '2026-11-23',
      branchId: testBranchCairoId,
      supplierId: testSupplierId,
      idempotencyKey: `idemp-po-${orderNumber}`,
      lines: [{ productId: productRow.id, quantity: 2, unitCost: 20000.00, taxRate: 14.00 }] // subtotal 40,000 + 14% = 45,600
    }
  }, resCreate);
  const poId = resCreate.body.purchaseOrderId;

  await decidePurchaseOrder({ user: mockUser({ userId: userCheckerId }), params: { id: poId }, body: { decision: 'APPROVE' } }, mockResponse());

  const poLineId = (await queryDb(`SELECT id FROM purchase_order_lines WHERE purchase_order_id = $1`, [poId])).rows[0].id;
  const resReceipt = mockResponse();
  await receivePurchaseOrder({
    user: mockUser({ userId: userMakerId }),
    params: { id: poId },
    body: {
      idempotencyKey: `idemp-grn-${orderNumber}`,
      lines: [{ orderLineId: poLineId, quantity: 2.00 }]
    }
  }, resReceipt);
  const receiptId = resReceipt.body.receiptId;

  const invoiceNumber = `SINV-PAY-${Date.now().toString(36).toUpperCase()}`;
  const resMatch = mockResponse();
  await submitSupplierInvoiceMatch({
    user: mockUser({ userId: userCheckerId }),
    params: { receiptId },
    body: {
      invoiceNumber,
      invoiceDate: '2026-11-23',
      documentReference: 'TAX-REF-PAY-01',
      documentSha256: crypto.createHash('sha256').update(`DOC-${invoiceNumber}`).digest('hex'),
      subtotal: 40000.00,
      taxAmount: 5600.00,
      totalAmount: 45600.00,
      idempotencyKey: `idemp-match-${invoiceNumber}`
    }
  }, resMatch);
  const matchId = resMatch.body.matchId;

  const resMatchApprove = mockResponse();
  await decideSupplierInvoiceMatch({ user: mockUser({ userId: userAuditorId }), params: { id: matchId }, body: { decision: 'APPROVE' } }, resMatchApprove);
  const purchaseInvoiceId = resMatchApprove.body.invoiceId;

  // Capture state before payment
  const supplierBeforePay = (await queryDb(`SELECT current_balance FROM partners WHERE id = $1`, [testSupplierId])).rows[0];
  const balanceBeforePay = Number(supplierBeforePay.current_balance);

  const apCoaBefore = (await queryDb(`SELECT current_debit, current_credit FROM chart_of_accounts WHERE company_id = $1 AND account_code = '2101'`, [testCompanyId])).rows[0];
  const initialApDebit = Number(apCoaBefore?.current_debit || 0);

  // 1. Partial payment: Pay 20,000.00 of 45,600.00
  const pay1Key = `idemp-supp-pay1-${purchaseInvoiceId}`;
  const reqPay1 = {
    user: mockUser({ userId: userCheckerId, roleCode: 'ACCOUNTANT' }),
    body: {
      partnerId: testSupplierId,
      branchId: testBranchCairoId,
      amount: 20000.00,
      cashAccountCode: '1102',
      paymentDate: '2026-11-23',
      idempotencyKey: pay1Key,
      referenceNumber: 'PAY-PARTIAL-20K',
      note: 'سداد دفعة أولى من فاتورة الشراء',
      allocations: [{ invoiceId: purchaseInvoiceId, amount: 20000.00 }]
    }
  };
  const resPay1 = mockResponse();
  await createPartnerPayment(reqPay1, resPay1);

  assert.equal(resPay1.statusCode, 201);
  assert.equal(resPay1.body.direction, 'SUPPLIER_PAYMENT');
  assert.equal(resPay1.body.allocationTotal, 20000.00);

  // Confirm invoice transitioned to PARTIAL
  const invMid = (await queryDb(`SELECT payment_status FROM invoices WHERE id = $1`, [purchaseInvoiceId])).rows[0];
  assert.equal(invMid.payment_status, 'PARTIAL');

  // Confirm supplier balance decreased by 20,000.00
  const supplierMidPay = (await queryDb(`SELECT current_balance FROM partners WHERE id = $1`, [testSupplierId])).rows[0];
  const midDelta = Number((Number(supplierMidPay.current_balance) - balanceBeforePay).toFixed(2));
  assert.equal(midDelta, -20000.00, 'Supplier balance must decrease by partial payment (-20,000.00)');

  // 2. Final settlement payment: Pay remaining 25,600.00
  const pay2Key = `idemp-supp-pay2-${purchaseInvoiceId}`;
  const reqPay2 = {
    user: mockUser({ userId: userCheckerId, roleCode: 'ACCOUNTANT' }),
    body: {
      partnerId: testSupplierId,
      branchId: testBranchCairoId,
      amount: 25600.00,
      cashAccountCode: '1102',
      paymentDate: '2026-11-23',
      idempotencyKey: pay2Key,
      referenceNumber: 'PAY-FINAL-25.6K',
      note: 'سداد الدفعة الختامية لفاتورة الشراء',
      allocations: [{ invoiceId: purchaseInvoiceId, amount: 25600.00 }]
    }
  };
  const resPay2 = mockResponse();
  await createPartnerPayment(reqPay2, resPay2);

  assert.equal(resPay2.statusCode, 201);
  assert.equal(resPay2.body.allocationTotal, 25600.00);
  const pay2JeId = resPay2.body.journalEntry.journalEntryId;

  // Confirm invoice transitioned to PAID
  const invFinal = (await queryDb(`SELECT payment_status FROM invoices WHERE id = $1`, [purchaseInvoiceId])).rows[0];
  assert.equal(invFinal.payment_status, 'PAID', 'Invoice must transition to PAID after full settlement');

  // Confirm total allocation sum in partner_payment_allocations
  const totalAllocated = (await queryDb(`SELECT sum(amount) as s FROM partner_payment_allocations WHERE invoice_id = $1`, [purchaseInvoiceId])).rows[0].s;
  assert.equal(Number(totalAllocated), 45600.00);

  // Confirm supplier balance decreased by total invoice amount (-45,600.00)
  const supplierFinalPay = (await queryDb(`SELECT current_balance FROM partners WHERE id = $1`, [testSupplierId])).rows[0];
  const totalDelta = Number((Number(supplierFinalPay.current_balance) - balanceBeforePay).toFixed(2));
  assert.equal(totalDelta, -45600.00, 'Supplier balance must decrease by total allocated settlement (-45,600.00)');

  // Confirm journal entry for payment: Dr 2101 (AP), Cr 1102 (Bank)
  const payJeLines = (await queryDb(
    `SELECT coa.account_code, l.debit, l.credit
     FROM journal_entry_lines l
     JOIN chart_of_accounts coa ON coa.id = l.account_id
     WHERE l.journal_entry_id = (SELECT journal_entry_id FROM partner_payment_receipts WHERE idempotency_key = $1)`,
    [pay2Key]
  )).rows;

  const apPayLine = payJeLines.find((l) => l.account_code === '2101');
  const bankPayLine = payJeLines.find((l) => l.account_code === '1102');
  assert.ok(apPayLine && Number(apPayLine.debit) === 25600.00, 'AP 2101 must be debited 25,600.00');
  assert.ok(bankPayLine && Number(bankPayLine.credit) === 25600.00, 'Bank 1102 must be credited 25,600.00');

  // Verify chart of accounts AP 2101 debit movement
  const apCoaAfter = (await queryDb(`SELECT current_debit FROM chart_of_accounts WHERE company_id = $1 AND account_code = '2101'`, [testCompanyId])).rows[0];
  const observedApDebitDelta = Number((Number(apCoaAfter.current_debit) - initialApDebit).toFixed(2));
  assert.equal(observedApDebitDelta, 45600.00, 'AP 2101 debit movement must match total allocated settlement (45,600.00)');
});

test('P2P Integration Scenario 5: Inventory Integrity (Zero Double-Counting of Stock Quantities and Valuation)', async () => {
  const productRow = (await queryDb(
    `SELECT id, sku, cost_price, current_qty FROM products WHERE company_id = $1 AND sku = 'PRD-101' AND branch_id = $2`,
    [testCompanyId, testBranchCairoId]
  )).rows[0];

  // Capture baseline
  const baselineQty = Number(productRow.current_qty);
  const baselineCost = Number(productRow.cost_price);

  // 1. Create and approve PO for 3 units @ 20,000
  const orderNumber = `PO-INTEG-${Date.now().toString(36).toUpperCase()}`;
  const resCreate = mockResponse();
  await createPurchaseOrder({
    user: mockUser({ userId: userMakerId }),
    body: {
      orderNumber,
      orderDate: '2026-11-23',
      branchId: testBranchCairoId,
      supplierId: testSupplierId,
      idempotencyKey: `idemp-po-${orderNumber}`,
      lines: [{ productId: productRow.id, quantity: 3, unitCost: 20000.00, taxRate: 14.00 }]
    }
  }, resCreate);
  const poId = resCreate.body.purchaseOrderId;
  await decidePurchaseOrder({ user: mockUser({ userId: userCheckerId }), params: { id: poId }, body: { decision: 'APPROVE' } }, mockResponse());

  // 2. Receive goods: 3 units
  const poLineId = (await queryDb(`SELECT id FROM purchase_order_lines WHERE purchase_order_id = $1`, [poId])).rows[0].id;
  const resReceipt = mockResponse();
  await receivePurchaseOrder({
    user: mockUser({ userId: userMakerId }),
    params: { id: poId },
    body: {
      idempotencyKey: `idemp-grn-${orderNumber}`,
      lines: [{ orderLineId: poLineId, quantity: 3.00 }]
    }
  }, resReceipt);
  const receiptId = resReceipt.body.receiptId;

  // Capture post-receipt state
  const productPostReceipt = (await queryDb(`SELECT current_qty, cost_price FROM products WHERE id = $1`, [productRow.id])).rows[0];
  const postReceiptQty = Number(productPostReceipt.current_qty);
  const postReceiptCost = Number(productPostReceipt.cost_price);
  assert.equal(postReceiptQty, baselineQty + 3, 'Product quantity must increase by 3 upon receipt');

  const stockMovementsCountPostReceipt = (await queryDb(`SELECT count(*) as c FROM stock_movements WHERE product_id = $1`, [productRow.id])).rows[0].c;

  // 3. Submit and approve supplier invoice match
  const invoiceNumber = `SINV-INTEG-${Date.now().toString(36).toUpperCase()}`;
  const resMatch = mockResponse();
  await submitSupplierInvoiceMatch({
    user: mockUser({ userId: userCheckerId }),
    params: { receiptId },
    body: {
      invoiceNumber,
      invoiceDate: '2026-11-23',
      documentReference: 'TAX-REF-INTEG-01',
      documentSha256: crypto.createHash('sha256').update(`DOC-${invoiceNumber}`).digest('hex'),
      subtotal: 60000.00,
      taxAmount: 8400.00,
      totalAmount: 68400.00,
      idempotencyKey: `idemp-match-${invoiceNumber}`
    }
  }, resMatch);
  const matchId = resMatch.body.matchId;

  const resMatchApprove = mockResponse();
  await decideSupplierInvoiceMatch({ user: mockUser({ userId: userAuditorId }), params: { id: matchId }, body: { decision: 'APPROVE' } }, resMatchApprove);
  const invoiceId = resMatchApprove.body.invoiceId;

  // INVENTORY CHECK 1: After invoice matching & approval, verify stock quantity and valuation are 100% UNCHANGED
  const productPostMatch = (await queryDb(`SELECT current_qty, cost_price FROM products WHERE id = $1`, [productRow.id])).rows[0];
  assert.equal(Number(productPostMatch.current_qty), postReceiptQty, 'Product quantity must NOT change during invoice matching');
  assert.equal(Number(productPostMatch.cost_price), postReceiptCost, 'Product cost price must NOT change during invoice matching');

  const stockMovementsCountPostMatch = (await queryDb(`SELECT count(*) as c FROM stock_movements WHERE product_id = $1`, [productRow.id])).rows[0].c;
  assert.equal(stockMovementsCountPostMatch, stockMovementsCountPostReceipt, 'No stock movements should be added during invoice matching');

  // Verify invoice matching journal entry does NOT touch Inventory account 1104
  const matchJeId = resMatchApprove.body.journalEntry.journalEntryId;
  const matchJe1104 = (await queryDb(
    `SELECT count(*) as c FROM journal_entry_lines l
     JOIN chart_of_accounts coa ON coa.id = l.account_id
     WHERE l.journal_entry_id = $1 AND coa.account_code = '1104'`,
    [matchJeId]
  )).rows[0].c;
  assert.equal(Number(matchJe1104), 0, 'Invoice matching JE must NEVER touch Inventory account 1104');

  // 4. Disburse full payment to supplier
  const resPay = mockResponse();
  await createPartnerPayment({
    user: mockUser({ userId: userCheckerId, roleCode: 'ACCOUNTANT' }),
    body: {
      partnerId: testSupplierId,
      branchId: testBranchCairoId,
      amount: 68400.00,
      cashAccountCode: '1102',
      paymentDate: '2026-11-23',
      idempotencyKey: `idemp-pay-${invoiceNumber}`,
      referenceNumber: 'PAY-INTEG-FULL',
      note: 'سداد كامل لفاتورة التحقق من المخزون',
      allocations: [{ invoiceId, amount: 68400.00 }]
    }
  }, resPay);
  assert.equal(resPay.statusCode, 201);

  // INVENTORY CHECK 2: After supplier payment, verify stock quantity and valuation are STILL 100% UNCHANGED
  const productPostPayment = (await queryDb(`SELECT current_qty, cost_price FROM products WHERE id = $1`, [productRow.id])).rows[0];
  assert.equal(Number(productPostPayment.current_qty), postReceiptQty, 'Product quantity must NOT change upon supplier payment');
  assert.equal(Number(productPostPayment.cost_price), postReceiptCost, 'Product cost price must NOT change upon supplier payment');

  const stockMovementsCountPostPayment = (await queryDb(`SELECT count(*) as c FROM stock_movements WHERE product_id = $1`, [productRow.id])).rows[0].c;
  assert.equal(stockMovementsCountPostPayment, stockMovementsCountPostReceipt, 'No stock movements should be added upon supplier payment');

  // Verify payment journal entry does NOT touch Inventory account 1104
  const payJeId = resPay.body.journalEntry.journalEntryId;
  const payJe1104 = (await queryDb(
    `SELECT count(*) as c FROM journal_entry_lines l
     JOIN chart_of_accounts coa ON coa.id = l.account_id
     WHERE l.journal_entry_id = $1 AND coa.account_code = '1104'`,
    [payJeId]
  )).rows[0].c;
  assert.equal(Number(payJe1104), 0, 'Supplier payment JE must NEVER touch Inventory account 1104');
});

test('P2P Integration Scenario 6: Security, Branch Isolation, Idempotency & Transaction Rollback', async () => {
  const productRow = (await queryDb(
    `SELECT id, sku, cost_price, current_qty FROM products WHERE company_id = $1 AND sku = 'PRD-101' AND branch_id = $2`,
    [testCompanyId, testBranchCairoId]
  )).rows[0];

  // 1. Branch Isolation:
  // Create an order in Cairo branch
  const orderNumber = `PO-SEC-${Date.now().toString(36).toUpperCase()}`;
  const resCreate = mockResponse();
  await createPurchaseOrder({
    user: mockUser({ userId: userMakerId }),
    body: {
      orderNumber,
      orderDate: '2026-11-23',
      branchId: testBranchCairoId,
      supplierId: testSupplierId,
      idempotencyKey: `idemp-po-${orderNumber}`,
      lines: [{ productId: productRow.id, quantity: 2, unitCost: 20000.00, taxRate: 14.00 }]
    }
  }, resCreate);
  const poId = resCreate.body.purchaseOrderId;
  await decidePurchaseOrder({ user: mockUser({ userId: userCheckerId }), params: { id: poId }, body: { decision: 'APPROVE' } }, mockResponse());

  const poLineId = (await queryDb(`SELECT id FROM purchase_order_lines WHERE purchase_order_id = $1`, [poId])).rows[0].id;

  // An Alexandria branch user attempts to receive goods against the Cairo purchase order -> must be denied
  const reqAlexReceipt = {
    user: mockUser({ userId: userAlexId, branchId: testBranchAlexId, roleCode: 'INVENTORY_MGR' }),
    params: { id: poId },
    body: {
      idempotencyKey: `idemp-grn-alex-${orderNumber}`,
      lines: [{ orderLineId: poLineId, quantity: 2.00 }]
    }
  };
  const resAlexReceipt = mockResponse();
  await receivePurchaseOrder(reqAlexReceipt, resAlexReceipt);
  assert.equal(resAlexReceipt.statusCode, 403, 'Alexandria user must not receive goods for Cairo order');
  assert.equal(resAlexReceipt.body.code, 'BRANCH_SCOPE_DENIED');

  // Receive properly with Cairo user
  const resValidReceipt = mockResponse();
  await receivePurchaseOrder({
    user: mockUser({ userId: userMakerId, branchId: testBranchCairoId }),
    params: { id: poId },
    body: {
      idempotencyKey: `idemp-grn-cai-${orderNumber}`,
      lines: [{ orderLineId: poLineId, quantity: 1.00 }]
    }
  }, resValidReceipt);
  assert.equal(resValidReceipt.statusCode, 201);
  const receiptId = resValidReceipt.body.receiptId;

  // An Alexandria branch user attempts to match invoice against the Cairo receipt -> must be denied
  const reqAlexMatch = {
    user: mockUser({ userId: userAlexId, branchId: testBranchAlexId, roleCode: 'ACCOUNTANT' }),
    params: { receiptId },
    body: {
      invoiceNumber: `SINV-ALEX-${Date.now().toString(36).toUpperCase()}`,
      invoiceDate: '2026-11-23',
      documentReference: 'TAX-ALEX-REF',
      documentSha256: crypto.createHash('sha256').update('ALEX').digest('hex'),
      subtotal: 20000.00,
      taxAmount: 2800.00,
      totalAmount: 22800.00,
      idempotencyKey: `idemp-alex-match-${Date.now()}`
    }
  };
  const resAlexMatch = mockResponse();
  await submitSupplierInvoiceMatch(reqAlexMatch, resAlexMatch);
  assert.equal(resAlexMatch.statusCode, 403, 'Alexandria user must not match invoice for Cairo receipt');
  assert.equal(resAlexMatch.body.code, 'BRANCH_SCOPE_DENIED');

  // 2. Idempotency Protection:
  // Replaying identical PO creation returns duplicate: true without creating second order
  const resDupPo = mockResponse();
  await createPurchaseOrder({
    user: mockUser({ userId: userMakerId }),
    body: {
      orderNumber,
      orderDate: '2026-11-23',
      branchId: testBranchCairoId,
      supplierId: testSupplierId,
      idempotencyKey: `idemp-po-${orderNumber}`,
      lines: [{ productId: productRow.id, quantity: 2, unitCost: 20000.00, taxRate: 14.00 }]
    }
  }, resDupPo);
  assert.equal(resDupPo.statusCode, 409);
  assert.equal(resDupPo.body.duplicate, true);

  const poCount = (await queryDb(`SELECT count(*) as c FROM purchase_orders WHERE order_number = $1`, [orderNumber])).rows[0].c;
  assert.equal(Number(poCount), 1, 'Duplicate replay must not create second PO record');

  // Reusing same order number or idempotency key with different payload returns 409
  const resConflictPo = mockResponse();
  await createPurchaseOrder({
    user: mockUser({ userId: userMakerId }),
    body: {
      orderNumber,
      orderDate: '2026-11-23',
      branchId: testBranchCairoId,
      supplierId: testSupplierId,
      idempotencyKey: `idemp-po-${orderNumber}`,
      lines: [{ productId: productRow.id, quantity: 99, unitCost: 9999.00, taxRate: 14.00 }]
    }
  }, resConflictPo);
  assert.equal(resConflictPo.statusCode, 409);
  assert.equal(resConflictPo.body.code, 'ORDER_NUMBER_REUSED');

  // Replaying identical receipt returns duplicate: true without adding extra stock
  const resDupReceipt = mockResponse();
  await receivePurchaseOrder({
    user: mockUser({ userId: userMakerId }),
    params: { id: poId },
    body: {
      idempotencyKey: `idemp-grn-cai-${orderNumber}`,
      lines: [{ orderLineId: poLineId, quantity: 1.00 }]
    }
  }, resDupReceipt);
  assert.equal(resDupReceipt.statusCode, 409);
  assert.equal(resDupReceipt.body.duplicate, true);

  // 3. Rollback Atomicity on Transaction Failure:
  // Attempt to receive quantity exceeding remaining order (e.g. 500 units when remaining is 0)
  const productBeforeFailedReceipt = (await queryDb(`SELECT current_qty, cost_price FROM products WHERE id = $1`, [productRow.id])).rows[0];
  const qtyBeforeFail = Number(productBeforeFailedReceipt.current_qty);
  const costBeforeFail = Number(productBeforeFailedReceipt.cost_price);

  const failedIdempKey = `idemp-fail-exceed-${Date.now()}`;
  const reqExceedReceipt = {
    user: mockUser({ userId: userMakerId }),
    params: { id: poId },
    body: {
      idempotencyKey: failedIdempKey,
      lines: [{ orderLineId: poLineId, quantity: 500.00 }]
    }
  };
  const resExceedReceipt = mockResponse();
  await receivePurchaseOrder(reqExceedReceipt, resExceedReceipt);
  assert.equal(resExceedReceipt.statusCode, 422);
  assert.equal(resExceedReceipt.body.code, 'RECEIPT_EXCEEDS_ORDER');

  // Verify complete rollback in PostgreSQL:
  // No receipt record created with failedIdempKey
  const failedReceiptCount = (await queryDb(`SELECT count(*) as c FROM purchase_receipts WHERE idempotency_key = $1`, [failedIdempKey])).rows[0].c;
  assert.equal(Number(failedReceiptCount), 0, 'No receipt record should be persisted after rollback');

  // No stock movements created
  const failedSmCount = (await queryDb(`SELECT count(*) as c FROM stock_movements WHERE reference_code LIKE '%${failedIdempKey}%'`)).rows[0].c;
  assert.equal(Number(failedSmCount), 0, 'No stock movements should be persisted after rollback');

  // Product quantity and cost remain strictly untouched
  const productAfterFail = (await queryDb(`SELECT current_qty, cost_price FROM products WHERE id = $1`, [productRow.id])).rows[0];
  assert.equal(Number(productAfterFail.current_qty), qtyBeforeFail, 'Product quantity must be untouched after rollback');
  assert.equal(Number(productAfterFail.cost_price), costBeforeFail, 'Product cost price must be untouched after rollback');

  // No journal entries created for the failed receipt
  const failedJeCount = (await queryDb(`SELECT count(*) as c FROM journal_entries WHERE description LIKE '%${failedIdempKey}%'`)).rows[0].c;
  assert.equal(Number(failedJeCount), 0, 'No journal entries should be persisted after rollback');

  // PO lines received_quantity remains strictly untouched
  const poLineAfterFail = (await queryDb(`SELECT received_quantity FROM purchase_order_lines WHERE id = $1`, [poLineId])).rows[0];
  assert.equal(Number(poLineAfterFail.received_quantity), 1.00);

  // PO status remains PARTIALLY_RECEIVED
  const poAfterFail = (await queryDb(`SELECT status FROM purchase_orders WHERE id = $1`, [poId])).rows[0];
  assert.equal(poAfterFail.status, 'PARTIALLY_RECEIVED', 'Purchase order status must remain PARTIALLY_RECEIVED');
});

