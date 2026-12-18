'use strict';

/**
 * Nuzum Cloud ERP - PostgreSQL 16 Integration Tests for Partner Payments Controller
 *
 * Exercises the genuine partnerPaymentsController against live PostgreSQL:
 * - Row-level locking (FOR UPDATE)
 * - Tenant isolation (RLS / set_config('app.current_company_id'))
 * - Double-entry ledger integration (recordAndPostJournalEntry)
 * - Chart of accounts debit/credit updates
 * - Foreign keys & unique constraints
 * - Transaction atomicity (COMMIT vs ROLLBACK)
 * - State confirmation via direct SQL queries
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');
const { Pool } = require('pg');

const databaseUrl = process.env.DATABASE_URL || 'postgresql://postgres:postgres@127.0.0.1:54329/nuzum_cloud_erp';
process.env.DATABASE_URL = databaseUrl;

// Ensure db config and controller load with the integration DATABASE_URL
delete require.cache[require.resolve('../dist/config/db')];
delete require.cache[require.resolve('../dist/controllers/partnerPaymentsController')];
delete require.cache[require.resolve('../dist/services/ledgerService')];

const { pool } = require('../dist/config/db');
const { createPartnerPayment } = require('../dist/controllers/partnerPaymentsController');

const testCompanyId = '11111111-1111-1111-1111-111111111111';
const testBranchId = '22222222-2222-2222-2222-222222222201';
const testUserId = '44444444-4444-4444-4444-444444444401';
const testCustomerId = '66666666-6666-6666-6666-666666666601';
const testSupplierId = '66666666-6666-6666-6666-666666666602';

function mockUser() {
  return {
    userId: testUserId,
    companyId: testCompanyId,
    branchId: testBranchId,
    roleCode: 'ACCOUNTANT',
    fullName: 'محاسب تجريبي للاختبار',
    permissions: {}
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

test('PostgreSQL Integration: Customer receipt with partial invoice allocation and remaining balance tracking', async () => {
  const invoiceId = crypto.randomUUID();
  const invoiceNumber = `INV-INT-PART-${Date.now().toString(36).toUpperCase()}`;

  // 1. Create a fresh SALES invoice in PostgreSQL
  await queryDb(
    `INSERT INTO invoices
     (id, company_id, branch_id, partner_id, invoice_number, invoice_type, eta_document_type,
      invoice_date, total_sales_amount, subtotal, tax_amount, total_amount, payment_status, einvoice_status)
     VALUES ($1, $2, $3, $4, $5, 'SALES', 'I', '2026-10-23', 1000.00, 1000.00, 0.00, 1000.00, 'CREDIT', 'VALID')`,
    [invoiceId, testCompanyId, testBranchId, testCustomerId, invoiceNumber]
  );

  const req = {
    user: mockUser(),
    body: {
      partnerId: testCustomerId,
      branchId: testBranchId,
      amount: 400.00,
      cashAccountCode: '1101',
      paymentDate: '2026-10-23',
      idempotencyKey: `idemp-part-${invoiceId}`,
      referenceNumber: 'REF-PARTIAL-400',
      note: 'دفعة جزئية تجريبية',
      allocations: [{ invoiceId, amount: 400.00 }]
    }
  };
  const res = mockResponse();

  await createPartnerPayment(req, res);

  assert.equal(res.statusCode, 201, `Expected 201 Created but received ${res.statusCode}: ${JSON.stringify(res.body)}`);
  assert.equal(res.body.status, 'POSTED');
  assert.equal(res.body.allocationTotal, 400.00);
  assert.equal(res.body.unappliedAmount, 0.00);

  // 2. Direct database confirmation
  const invoiceRow = (await queryDb(`SELECT payment_status, total_amount FROM invoices WHERE id = $1`, [invoiceId])).rows[0];
  assert.equal(invoiceRow.payment_status, 'PARTIAL', 'Invoice payment_status must transition to PARTIAL');

  const receiptRow = (await queryDb(`SELECT * FROM partner_payment_receipts WHERE idempotency_key = $1`, [req.body.idempotencyKey])).rows[0];
  assert.ok(receiptRow, 'partner_payment_receipts must contain the payment record');
  assert.equal(Number(receiptRow.amount), 400.00);
  assert.equal(receiptRow.payment_direction, 'CUSTOMER_RECEIPT');

  const allocRow = (await queryDb(`SELECT * FROM partner_payment_allocations WHERE payment_receipt_id = $1`, [receiptRow.id])).rows[0];
  assert.ok(allocRow, 'partner_payment_allocations must record the allocation');
  assert.equal(Number(allocRow.amount), 400.00);

  const remainingBalanceRes = await queryDb(
    `SELECT i.total_amount - COALESCE(SUM(a.amount), 0) AS remaining_balance
     FROM invoices i
     LEFT JOIN partner_payment_allocations a ON a.invoice_id = i.id
     WHERE i.id = $1
     GROUP BY i.id, i.total_amount`,
    [invoiceId]
  );
  assert.equal(Number(remainingBalanceRes.rows[0].remaining_balance), 600.00, 'Remaining invoice balance must equal 600.00');

  const jeLines = (await queryDb(
    `SELECT coa.account_code, l.debit, l.credit
     FROM journal_entry_lines l
     JOIN chart_of_accounts coa ON coa.id = l.account_id
     WHERE l.journal_entry_id = $1
     ORDER BY coa.account_code`,
    [receiptRow.journal_entry_id]
  )).rows;

  const cashLine = jeLines.find((l) => l.account_code === '1101');
  const arLine = jeLines.find((l) => l.account_code === '1103');
  assert.ok(cashLine && Number(cashLine.debit) === 400.00 && Number(cashLine.credit) === 0.00, 'Cash account 1101 must be debited 400');
  assert.ok(arLine && Number(arLine.debit) === 0.00 && Number(arLine.credit) === 400.00, 'AR account 1103 must be credited 400');
});

test('PostgreSQL Integration: Full invoice settlement and correct PARTIAL versus PAID transitions', async () => {
  const invoiceId = crypto.randomUUID();
  const invoiceNumber = `INV-INT-FULL-${Date.now().toString(36).toUpperCase()}`;

  await queryDb(
    `INSERT INTO invoices
     (id, company_id, branch_id, partner_id, invoice_number, invoice_type, eta_document_type,
      invoice_date, total_sales_amount, subtotal, tax_amount, total_amount, payment_status, einvoice_status)
     VALUES ($1, $2, $3, $4, $5, 'SALES', 'I', '2026-10-23', 500.00, 500.00, 0.00, 500.00, 'CREDIT', 'VALID')`,
    [invoiceId, testCompanyId, testBranchId, testCustomerId, invoiceNumber]
  );

  // Step 1: Pay 200.00 -> status should become PARTIAL
  const req1 = {
    user: mockUser(),
    body: {
      partnerId: testCustomerId,
      branchId: testBranchId,
      amount: 200.00,
      cashAccountCode: '1101',
      paymentDate: '2026-10-23',
      idempotencyKey: `idemp-full-step1-${invoiceId}`,
      allocations: [{ invoiceId, amount: 200.00 }]
    }
  };
  const res1 = mockResponse();
  await createPartnerPayment(req1, res1);
  assert.equal(res1.statusCode, 201);

  const midInvoice = (await queryDb(`SELECT payment_status FROM invoices WHERE id = $1`, [invoiceId])).rows[0];
  assert.equal(midInvoice.payment_status, 'PARTIAL');

  // Step 2: Pay remaining 300.00 -> status should transition to PAID
  const req2 = {
    user: mockUser(),
    body: {
      partnerId: testCustomerId,
      branchId: testBranchId,
      amount: 300.00,
      cashAccountCode: '1102',
      paymentDate: '2026-10-23',
      idempotencyKey: `idemp-full-step2-${invoiceId}`,
      allocations: [{ invoiceId, amount: 300.00 }]
    }
  };
  const res2 = mockResponse();
  await createPartnerPayment(req2, res2);
  assert.equal(res2.statusCode, 201);

  const finalInvoice = (await queryDb(`SELECT payment_status FROM invoices WHERE id = $1`, [invoiceId])).rows[0];
  assert.equal(finalInvoice.payment_status, 'PAID', 'Invoice payment_status must become PAID when settled in full');

  // Step 3: Attempting a further payment allocation on this settled invoice must be rejected
  const req3 = {
    user: mockUser(),
    body: {
      partnerId: testCustomerId,
      branchId: testBranchId,
      amount: 50.00,
      cashAccountCode: '1101',
      paymentDate: '2026-10-23',
      idempotencyKey: `idemp-full-step3-${invoiceId}`,
      allocations: [{ invoiceId, amount: 50.00 }]
    }
  };
  const res3 = mockResponse();
  await createPartnerPayment(req3, res3);
  assert.equal(res3.statusCode, 422);
  assert.match(res3.body.error, /INVOICE_ALREADY_PAID/);
});

test('PostgreSQL Integration: Unallocated customer receipt correctly posted to advance liability account 2205', async () => {
  const coaBefore = (await queryDb(`SELECT current_credit FROM chart_of_accounts WHERE company_id = $1 AND account_code = '2205'`, [testCompanyId])).rows[0];
  const initialAdvanceCredit = Number(coaBefore?.current_credit || 0);

  const idempotencyKey = `idemp-adv-cust-${Date.now()}`;
  const req = {
    user: mockUser(),
    body: {
      partnerId: testCustomerId,
      branchId: testBranchId,
      amount: 1500.00,
      cashAccountCode: '1101',
      paymentDate: '2026-10-23',
      idempotencyKey,
      referenceNumber: 'CUST-ADV-1500',
      note: 'دفعة مقدمة غير مخصصة على الحساب',
      allocations: []
    }
  };
  const res = mockResponse();
  await createPartnerPayment(req, res);

  assert.equal(res.statusCode, 201);
  assert.equal(res.body.allocationTotal, 0);
  assert.equal(res.body.unappliedAmount, 1500.00);

  // DB verification:
  const receipt = (await queryDb(`SELECT id, journal_entry_id FROM partner_payment_receipts WHERE idempotency_key = $1`, [idempotencyKey])).rows[0];
  assert.ok(receipt);

  const allocCount = (await queryDb(`SELECT count(*) as c FROM partner_payment_allocations WHERE payment_receipt_id = $1`, [receipt.id])).rows[0].c;
  assert.equal(Number(allocCount), 0, 'No allocations should exist for unallocated advance');

  const jeLines = (await queryDb(
    `SELECT coa.account_code, l.debit, l.credit
     FROM journal_entry_lines l
     JOIN chart_of_accounts coa ON coa.id = l.account_id
     WHERE l.journal_entry_id = $1`,
    [receipt.journal_entry_id]
  )).rows;

  const cashLine = jeLines.find((l) => l.account_code === '1101');
  const advLine = jeLines.find((l) => l.account_code === '2205');
  const arLine = jeLines.find((l) => l.account_code === '1103');

  assert.ok(cashLine && Number(cashLine.debit) === 1500.00, 'Cash 1101 debited by 1500');
  assert.ok(advLine && Number(advLine.credit) === 1500.00, 'Advance liability 2205 credited by 1500');
  assert.equal(arLine, undefined, 'No AR 1103 credit line should exist for advance receipt');

  const coaAfter = (await queryDb(`SELECT current_credit FROM chart_of_accounts WHERE company_id = $1 AND account_code = '2205'`, [testCompanyId])).rows[0];
  assert.equal(Number(coaAfter.current_credit), Number((initialAdvanceCredit + 1500.00).toFixed(2)), 'Chart of accounts 2205 credit balance must increase by 1500.00');
});

test('PostgreSQL Integration: Supplier payment and prepayment treatment using account 1205', async () => {
  const purInvoiceId = crypto.randomUUID();
  const invoiceNumber = `PUR-INT-${Date.now().toString(36).toUpperCase()}`;

  await queryDb(
    `INSERT INTO invoices
     (id, company_id, branch_id, partner_id, invoice_number, invoice_type, eta_document_type,
      invoice_date, total_sales_amount, subtotal, tax_amount, total_amount, payment_status, einvoice_status)
     VALUES ($1, $2, $3, $4, $5, 'PURCHASE', 'I', '2026-10-23', 800.00, 800.00, 0.00, 800.00, 'CREDIT', 'VALID')`,
    [purInvoiceId, testCompanyId, testBranchId, testSupplierId, invoiceNumber]
  );

  const supplierBefore = (await queryDb(`SELECT current_balance FROM partners WHERE id = $1`, [testSupplierId])).rows[0];
  const initialSupplierBalance = Number(supplierBefore.current_balance);

  const apCoaBefore = (await queryDb(`SELECT current_debit, current_credit FROM chart_of_accounts WHERE company_id = $1 AND account_code = '2101'`, [testCompanyId])).rows[0];
  const initialApDebit = Number(apCoaBefore?.current_debit || 0);
  const initialApCredit = Number(apCoaBefore?.current_credit || 0);

  const coaBefore = (await queryDb(`SELECT current_debit FROM chart_of_accounts WHERE company_id = $1 AND account_code = '1205'`, [testCompanyId])).rows[0];
  const initialPrepayDebit = Number(coaBefore?.current_debit || 0);

  const idempotencyKey = `idemp-supp-pay-${purInvoiceId}`;
  const req = {
    user: mockUser(),
    body: {
      partnerId: testSupplierId,
      branchId: testBranchId,
      amount: 1200.00,
      cashAccountCode: '1102',
      paymentDate: '2026-10-23',
      idempotencyKey,
      referenceNumber: 'SUPP-CHK-1200',
      note: 'سداد فاتورة مورد مع دفعة مقدمة',
      allocations: [{ invoiceId: purInvoiceId, amount: 800.00 }]
    }
  };
  const res = mockResponse();
  await createPartnerPayment(req, res);

  assert.equal(res.statusCode, 201);
  assert.equal(res.body.direction, 'SUPPLIER_PAYMENT');
  assert.equal(res.body.allocationTotal, 800.00);
  assert.equal(res.body.unappliedAmount, 400.00);

  // DB verification:
  const invRow = (await queryDb(`SELECT payment_status FROM invoices WHERE id = $1`, [purInvoiceId])).rows[0];
  assert.equal(invRow.payment_status, 'PAID');

  // Supplier partner balance verification:
  const supplierAfter = (await queryDb(`SELECT current_balance FROM partners WHERE id = $1`, [testSupplierId])).rows[0];
  const finalSupplierBalance = Number(supplierAfter.current_balance);
  const observedSupplierBalanceDelta = Number((finalSupplierBalance - initialSupplierBalance).toFixed(2));
  assert.equal(observedSupplierBalanceDelta, -800.00, 'Supplier current_balance must decrease by exactly the allocated amount (-800.00)');

  const receipt = (await queryDb(`SELECT id, journal_entry_id FROM partner_payment_receipts WHERE idempotency_key = $1`, [idempotencyKey])).rows[0];
  assert.ok(receipt);

  const jeLines = (await queryDb(
    `SELECT coa.account_code, l.debit, l.credit
     FROM journal_entry_lines l
     JOIN chart_of_accounts coa ON coa.id = l.account_id
     WHERE l.journal_entry_id = $1`,
    [receipt.journal_entry_id]
  )).rows;

  const apLine = jeLines.find((l) => l.account_code === '2101');
  const advAssetLine = jeLines.find((l) => l.account_code === '1205');
  const bankLine = jeLines.find((l) => l.account_code === '1102');

  assert.ok(apLine && Number(apLine.debit) === 800.00, 'Accounts payable 2101 debited 800');
  assert.ok(advAssetLine && Number(advAssetLine.debit) === 400.00, 'Supplier advance asset 1205 debited 400');
  assert.ok(bankLine && Number(bankLine.credit) === 1200.00, 'Bank account 1102 credited 1200');

  // Verify chart of accounts AP 2101 movement is consistent with allocated payment:
  const apCoaAfter = (await queryDb(`SELECT current_debit, current_credit FROM chart_of_accounts WHERE company_id = $1 AND account_code = '2101'`, [testCompanyId])).rows[0];
  const observedApDebitDelta = Number((Number(apCoaAfter.current_debit) - initialApDebit).toFixed(2));
  assert.equal(observedApDebitDelta, 800.00, 'AP account 2101 debit movement must equal allocated amount (800.00)');
  assert.equal(Number(apCoaAfter.current_credit), initialApCredit, 'AP account 2101 credit must remain unchanged');

  // Verify consistency between AP 2101 GL net credit movement and supplier subledger balance delta:
  const apGlNetMovement = Number(((Number(apCoaAfter.current_credit) - initialApCredit) - (Number(apCoaAfter.current_debit) - initialApDebit)).toFixed(2));
  assert.equal(apGlNetMovement, observedSupplierBalanceDelta, 'AP 2101 net credit change (-800.00) must match supplier subledger balance change (-800.00)');

  // Verify unallocated prepayment (400.00) is debited to 1205 and did not reduce AP:
  const coaAfter = (await queryDb(`SELECT current_debit FROM chart_of_accounts WHERE company_id = $1 AND account_code = '1205'`, [testCompanyId])).rows[0];
  assert.equal(Number(coaAfter.current_debit), Number((initialPrepayDebit + 400.00).toFixed(2)), 'Chart of accounts 1205 debit balance must increase by 400.00');
});

test('PostgreSQL Integration: Idempotency replays identical request and rejects conflicting key reuse', async () => {
  const idempotencyKey = `idemp-replay-live-${Date.now()}`;
  const validPayload = {
    partnerId: testCustomerId,
    branchId: testBranchId,
    amount: 350.00,
    cashAccountCode: '1101',
    paymentDate: '2026-10-23',
    referenceNumber: 'REF-IDEMP-TEST',
    note: 'اختبار التكرار',
    idempotencyKey,
    allocations: []
  };

  // Initial post:
  const res1 = mockResponse();
  await createPartnerPayment({ user: mockUser(), body: { ...validPayload } }, res1);
  assert.equal(res1.statusCode, 201);
  const receiptId = res1.body.receiptId;

  const countBefore = (await queryDb(`SELECT count(*) as c FROM partner_payment_receipts WHERE idempotency_key = $1`, [idempotencyKey])).rows[0].c;
  assert.equal(Number(countBefore), 1);

  // Exact identical replay:
  const res2 = mockResponse();
  await createPartnerPayment({ user: mockUser(), body: { ...validPayload } }, res2);
  assert.equal(res2.statusCode, 200);
  assert.equal(res2.body.status, 'DUPLICATE');
  assert.equal(res2.body.receiptId, receiptId);

  const countAfter = (await queryDb(`SELECT count(*) as c FROM partner_payment_receipts WHERE idempotency_key = $1`, [idempotencyKey])).rows[0].c;
  assert.equal(Number(countAfter), 1, 'Replay must not create duplicate receipt records');

  // Conflicting replay with different amount:
  const res3 = mockResponse();
  await createPartnerPayment(
    { user: mockUser(), body: { ...validPayload, amount: 999.00 } },
    res3
  );
  assert.equal(res3.statusCode, 409);
  assert.match(res3.body.error, /IDEMPOTENCY_KEY_REUSED/);
});

test('PostgreSQL Integration: Allocation exceeding remaining invoice balance is rejected with 422 and leaves state unchanged', async () => {
  const invoiceId = crypto.randomUUID();
  const invoiceNumber = `INV-INT-EXCEED-${Date.now().toString(36).toUpperCase()}`;

  await queryDb(
    `INSERT INTO invoices
     (id, company_id, branch_id, partner_id, invoice_number, invoice_type, eta_document_type,
      invoice_date, total_sales_amount, subtotal, tax_amount, total_amount, payment_status, einvoice_status)
     VALUES ($1, $2, $3, $4, $5, 'SALES', 'I', '2026-10-23', 300.00, 300.00, 0.00, 300.00, 'CREDIT', 'VALID')`,
    [invoiceId, testCompanyId, testBranchId, testCustomerId, invoiceNumber]
  );

  const partnerBefore = (await queryDb(`SELECT current_balance FROM partners WHERE id = $1`, [testCustomerId])).rows[0];

  const idempotencyKey = `idemp-exceed-${invoiceId}`;
  const req = {
    user: mockUser(),
    body: {
      partnerId: testCustomerId,
      branchId: testBranchId,
      amount: 500.00,
      cashAccountCode: '1101',
      paymentDate: '2026-10-23',
      idempotencyKey,
      allocations: [{ invoiceId, amount: 450.00 }] // 450 > 300
    }
  };
  const res = mockResponse();
  await createPartnerPayment(req, res);

  assert.equal(res.statusCode, 422);
  assert.match(res.body.error, /ALLOCATION_EXCEEDS_BALANCE/);

  // DB verification: zero state changes
  const invRow = (await queryDb(`SELECT payment_status FROM invoices WHERE id = $1`, [invoiceId])).rows[0];
  assert.equal(invRow.payment_status, 'CREDIT');

  const rcptCount = (await queryDb(`SELECT count(*) as c FROM partner_payment_receipts WHERE idempotency_key = $1`, [idempotencyKey])).rows[0].c;
  assert.equal(Number(rcptCount), 0);

  const partnerAfter = (await queryDb(`SELECT current_balance FROM partners WHERE id = $1`, [testCustomerId])).rows[0];
  assert.equal(partnerAfter.current_balance, partnerBefore.current_balance);
});

test('PostgreSQL Integration: Database or journal-posting failure aborts transaction and leaves no partial state', async () => {
  // Lock the 2025 fiscal period in the database to trigger an authentic journal-posting failure
  const periodId = crypto.randomUUID();
  await queryDb(
    `INSERT INTO fiscal_period_closings
     (id, company_id, period_name, date_range, status, closed_at, closed_by)
     VALUES ($1, $2, 'LOCKED-TEST-2025', '2025-01-01 -> 2025-12-31', 'CLOSED_LOCKED', NOW(), $3)
     ON CONFLICT DO NOTHING`,
    [periodId, testCompanyId, testUserId]
  );

  const invoiceId = crypto.randomUUID();
  const invoiceNumber = `INV-INT-FAIL-${Date.now().toString(36).toUpperCase()}`;
  await queryDb(
    `INSERT INTO invoices
     (id, company_id, branch_id, partner_id, invoice_number, invoice_type, eta_document_type,
      invoice_date, total_sales_amount, subtotal, tax_amount, total_amount, payment_status, einvoice_status)
     VALUES ($1, $2, $3, $4, $5, 'SALES', 'I', '2025-06-15', 700.00, 700.00, 0.00, 700.00, 'CREDIT', 'VALID')`,
    [invoiceId, testCompanyId, testBranchId, testCustomerId, invoiceNumber]
  );

  const partnerBefore = (await queryDb(`SELECT current_balance FROM partners WHERE id = $1`, [testCustomerId])).rows[0];

  const idempotencyKey = `idemp-locked-fail-${invoiceId}`;
  const req = {
    user: mockUser(),
    body: {
      partnerId: testCustomerId,
      branchId: testBranchId,
      amount: 700.00,
      cashAccountCode: '1101',
      paymentDate: '2025-06-15', // Falls into the CLOSED_LOCKED period
      idempotencyKey,
      allocations: [{ invoiceId, amount: 700.00 }]
    }
  };
  const res = mockResponse();
  await createPartnerPayment(req, res);

  assert.equal(res.statusCode, 422);
  assert.match(res.body.error, /FISCAL_PERIOD_LOCKED/);

  // DB verification: Ensure complete rollback across all tables
  const rcptCount = (await queryDb(`SELECT count(*) as c FROM partner_payment_receipts WHERE idempotency_key = $1`, [idempotencyKey])).rows[0].c;
  assert.equal(Number(rcptCount), 0, 'No receipt should be persisted after rollback');

  const allocCount = (await queryDb(`SELECT count(*) as c FROM partner_payment_allocations WHERE invoice_id = $1`, [invoiceId])).rows[0].c;
  assert.equal(Number(allocCount), 0, 'No allocation should be persisted after rollback');

  const jeCount = (await queryDb(`SELECT count(*) as c FROM journal_entries WHERE company_id = $1 AND source_reference LIKE '%${idempotencyKey}%'`, [testCompanyId])).rows[0].c;
  assert.equal(Number(jeCount), 0, 'No journal entry should be persisted after rollback');

  const invAfter = (await queryDb(`SELECT payment_status FROM invoices WHERE id = $1`, [invoiceId])).rows[0];
  assert.equal(invAfter.payment_status, 'CREDIT', 'Invoice payment_status must remain CREDIT');

  const partnerAfter = (await queryDb(`SELECT current_balance FROM partners WHERE id = $1`, [testCustomerId])).rows[0];
  assert.equal(partnerAfter.current_balance, partnerBefore.current_balance, 'Partner balance must remain untouched');
});
