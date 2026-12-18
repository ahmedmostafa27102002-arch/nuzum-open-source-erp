'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { afterEach, test } = require('node:test');
const database = require('../dist/config/db');
const ledgerService = require('../dist/services/ledgerService');
const {
  createSalesOrPurchaseInvoice,
  getJournalEntries,
  getTrialBalance,
  getSubledgerReconciliation,
  postBalancedJournalEntry
} = require('../dist/controllers/accountingController');
const accountingControllerPath = require.resolve('../dist/controllers/accountingController');
const originalAccountingControllerModule = require.cache[accountingControllerPath];
const salesInvoiceControllerPath = require.resolve('../dist/controllers/salesInvoiceController');
const originalSalesInvoiceControllerModule = require.cache[salesInvoiceControllerPath];
const purchasingControllerPath = require.resolve('../dist/controllers/purchasingController');
const partnerPaymentsControllerPath = require.resolve('../dist/controllers/partnerPaymentsController');
const originalPartnerPaymentsControllerModule = require.cache[partnerPaymentsControllerPath];
const { createPartnerPayment } = require('../dist/controllers/partnerPaymentsController');
const originalRecordAndPostJournalEntry = ledgerService.recordAndPostJournalEntry;
const manualJournalApprovalControllerPath = require.resolve('../dist/controllers/manualJournalApprovalController');
const originalManualJournalApprovalControllerModule = require.cache[manualJournalApprovalControllerPath];
const {
  amortizeAccrualOrDeferralSchedule,
  approveThreeWayMatchAndPayVendor,
  postEosbGratuityProvision
} = require('../dist/controllers/accrualsEosbThreeWayController');
const { runMonthlyPayroll } = require('../dist/controllers/posHrController');
const posControllerPath = require.resolve('../dist/controllers/posController');
const { syncOfflinePwaBatch } = require('../dist/controllers/saasPortalController');
const { closeFiscalPeriodAndTransferProfit } = require('../dist/controllers/fxRfqClosingController');
const { createBranch } = require('../dist/controllers/companyBranchController');
const { updateRolePermissions } = require('../dist/middleware/rbac');
const {
  createEmployee,
  createPartner,
  createAccountInChart,
  createCompanyUser,
  listCompanyUsers
} = require('../dist/controllers/masterDataController');
const { issueSalesReturnCreditNote } = require('../dist/controllers/einvoiceAiController');
const inventoryControllerPath = require.resolve('../dist/controllers/inventoryController');
const masterDataControllerPath = require.resolve('../dist/controllers/masterDataController');
const originalMasterDataControllerModule = require.cache[masterDataControllerPath];

const originalQueryWithTenant = database.queryWithTenant;
const originalWithTenantTransaction = database.withTenantTransaction;

afterEach(() => {
  database.queryWithTenant = originalQueryWithTenant;
  database.withTenantTransaction = originalWithTenantTransaction;
  ledgerService.recordAndPostJournalEntry = originalRecordAndPostJournalEntry;
  require.cache[accountingControllerPath] = originalAccountingControllerModule;
  require.cache[salesInvoiceControllerPath] = originalSalesInvoiceControllerModule;
  delete require.cache[inventoryControllerPath];
  delete require.cache[purchasingControllerPath];
  delete require.cache[posControllerPath];
  delete require.cache[partnerPaymentsControllerPath];
});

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

test('branchless non-admin cannot receive the company-wide trial balance', async () => {
  let queryCalled = false;
  database.queryWithTenant = async () => {
    queryCalled = true;
    return { rows: [], rowCount: 0 };
  };

  const req = {
    user: { userId: 'user-1', companyId: 'company-1', branchId: null, roleCode: 'ACCOUNTANT', permissions: {} },
    query: {}
  };
  const res = createResponse();

  await getTrialBalance(req, res);

  assert.equal(res.statusCode, 403);
  assert.equal(res.body.code, 'BRANCH_SCOPE_REQUIRED');
  assert.equal(queryCalled, false);
});

test('branch-scoped non-admin cannot receive company-wide subledger reconciliation', async () => {
  let queryCalled = false;
  database.queryWithTenant = async () => {
    queryCalled = true;
    return { rows: [], rowCount: 0 };
  };

  const req = {
    user: {
      userId: 'user-1',
      companyId: 'company-1',
      branchId: '11111111-1111-4111-8111-111111111111',
      roleCode: 'ACCOUNTANT',
      permissions: {}
    }
  };
  const res = createResponse();

  await getSubledgerReconciliation(req, res);

  assert.equal(res.statusCode, 403);
  assert.equal(res.body.code, 'COMPANY_SCOPE_REQUIRED');
  assert.equal(queryCalled, false);
});

test('sales return cannot post unverified invoice lines or change stock before validation exists', async () => {
  let transactionCalled = false;
  database.withTenantTransaction = async () => {
    transactionCalled = true;
    throw new Error('sales return should not start a transaction');
  };

  const req = {
    user: { userId: 'user-1', companyId: 'company-1', branchId: null, roleCode: 'ACCOUNTANT', permissions: {} },
    body: { originalInvoiceId: 'INV-1', returnItems: [{ qty: 1, unitPrice: 10 }] }
  };
  const res = createResponse();

  await issueSalesReturnCreditNote(req, res);

  assert.equal([400, 403, 501].includes(res.statusCode), true);
  assert.equal(transactionCalled, false);
});

test('POS checkout rejects client-controlled pricing and payment claims before transaction', async () => {
  let transactionCalled = false;
  database.withTenantTransaction = async () => {
    transactionCalled = true;
    throw new Error('invalid POS input should not start a transaction');
  };
  delete require.cache[posControllerPath];
  const { checkoutPOS } = require(posControllerPath);
  const req = {
    user: {
      userId: 'user-1',
      companyId: 'company-1',
      branchId: '11111111-1111-4111-8111-111111111111',
      roleCode: 'ACCOUNTANT',
      permissions: {}
    },
    body: {
      branchId: '11111111-1111-4111-8111-111111111111',
      idempotencyKey: 'pos-test-key-0001',
      items: [{ sku: 'SKU-1', qty: 1, unitPrice: 0.01 }],
      vatRate: 0
    }
  };
  const res = createResponse();

  await checkoutPOS(req, res);

  assert.equal(res.statusCode, 400);
  assert.equal(res.body.code, 'VALIDATION_ERROR');
  req.body = {
    branchId: '11111111-1111-4111-8111-111111111111',
    idempotencyKey: 'pos-test-key-0001',
    items: [{ sku: 'SKU-1', qty: 0.125 }]
  };
  const fractionalQtyRes = createResponse();
  await checkoutPOS(req, fractionalQtyRes);
  assert.equal(fractionalQtyRes.statusCode, 400);
  assert.equal(fractionalQtyRes.body.code, 'VALIDATION_ERROR');
  assert.equal(transactionCalled, false);
});

test('POS checkout uses locked server pricing and posts cash, tax, cost, and stock consistently', async () => {
  const statements = [];
  let invoiceParams;
  let invoiceLineParams;
  let stockMovementParams;
  let journalParams;
  ledgerService.recordAndPostJournalEntry = async (_client, params) => {
    journalParams = params;
    return { journalEntryId: 'journal-pos-1', entryNumber: params.entryNumber };
  };
  database.withTenantTransaction = async (_companyId, callback) => callback({
    async query(sql, params = []) {
      statements.push(sql);
      if (sql.includes('FROM branches WHERE id')) return { rows: [{ id: params[0] }], rowCount: 1 };
      if (sql.includes('CURRENT_DATE::text')) return { rows: [{ business_date: '2026-10-22' }], rowCount: 1 };
      if (sql.includes('FROM invoices i') && sql.includes('FOR UPDATE OF i')) return { rows: [], rowCount: 0 };
      if (sql.includes('FROM products') && sql.includes('FOR UPDATE')) {
        return {
          rows: [{
            id: '33333333-3333-4333-8333-333333333333',
            sku: 'SKU-1',
            name_ar: 'صنف POS',
            selling_price: '100.00',
            cost_price: '60.00',
            default_tax_rate: '14.00',
            eta_tax_type: 'T1',
            eta_tax_sub_type: 'V001',
            eta_code_type: 'EGS',
            eta_item_code: 'EG-TEST-1',
            eta_unit_type: 'EA',
            current_qty: '5.00'
          }],
          rowCount: 1
        };
      }
      if (sql.includes('INSERT INTO invoices')) {
        invoiceParams = params;
        return { rows: [{ id: 'invoice-pos-1' }], rowCount: 1 };
      }
      if (sql.includes('INSERT INTO invoice_lines')) {
        invoiceLineParams = params;
        return { rows: [{ id: 'invoice-pos-line-1' }], rowCount: 1 };
      }
      if (sql.includes('UPDATE products SET current_qty')) return { rows: [], rowCount: 1 };
      if (sql.includes('INSERT INTO stock_movements')) {
        stockMovementParams = params;
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 1 };
    }
  });
  delete require.cache[posControllerPath];
  const { checkoutPOS } = require(posControllerPath);
  const req = {
    user: {
      userId: 'cashier-1',
      companyId: 'company-1',
      branchId: '11111111-1111-4111-8111-111111111111',
      roleCode: 'ACCOUNTANT',
      fullName: 'كاشير اختبار',
      permissions: {}
    },
    body: {
      branchId: '11111111-1111-4111-8111-111111111111',
      idempotencyKey: 'pos-test-key-0002',
      items: [{ sku: 'SKU-1', qty: 2 }]
    }
  };
  const res = createResponse();

  await checkoutPOS(req, res);

  assert.equal(res.statusCode, 201);
  assert.equal(res.body.status, 'POSTED_INTERNAL_ONLY');
  assert.equal(res.body.paymentStatus, 'PAID_RECORDED_CASH');
  assert.equal(res.body.einvoiceStatus, 'PENDING_NOT_SUBMITTED');
  assert.deepEqual(res.body.totals, { netSubtotal: 200, taxAmount: 28, finalTotalAmount: 228, totalCogs: 120 });
  assert.equal(invoiceParams[2], res.body.invoiceNumber);
  assert.equal(invoiceParams[3], '2026-10-22');
  assert.equal(invoiceParams[4], 200);
  assert.equal(invoiceParams[5], 28);
  assert.equal(invoiceParams[6], 228);
  assert.equal(invoiceLineParams[8], 100);
  assert.equal(journalParams.lines.find(line => line.accountCode === '1101').debit, 228);
  assert.equal(journalParams.lines.find(line => line.accountCode === '4101').credit, 200);
  assert.equal(journalParams.lines.find(line => line.accountCode === '2102').credit, 28);
  assert.equal(journalParams.lines.find(line => line.accountCode === '5101').debit, 120);
  assert.equal(journalParams.lines.find(line => line.accountCode === '1104').credit, 120);
  assert.equal(journalParams.lines.reduce((sum, line) => sum + line.debit, 0),
    journalParams.lines.reduce((sum, line) => sum + line.credit, 0));
  assert.equal(stockMovementParams[3], 2);
  assert.equal(statements.some(sql => sql.includes("'SUBMITTED'") || sql.includes('QR-')), false);
});

test('POS retries return the original receipt without repeating inventory or ledger posting', async () => {
  let savedInvoice;
  let savedLines = [];
  let stockMovementCount = 0;
  let journalPostCount = 0;
  ledgerService.recordAndPostJournalEntry = async (_client, params) => {
    journalPostCount += 1;
    return { journalEntryId: 'journal-pos-repeat', entryNumber: params.entryNumber };
  };
  database.withTenantTransaction = async (_companyId, callback) => callback({
    async query(sql, params = []) {
      if (sql.includes('FROM branches WHERE id')) return { rows: [{ id: params[0] }], rowCount: 1 };
      if (sql.includes('CURRENT_DATE::text')) return { rows: [{ business_date: '2026-10-22' }], rowCount: 1 };
      if (sql.includes('FROM invoices i') && sql.includes('FOR UPDATE OF i')) {
        return { rows: savedInvoice ? [savedInvoice] : [], rowCount: savedInvoice ? 1 : 0 };
      }
      if (sql.includes('FROM invoice_lines il')) return { rows: savedLines, rowCount: savedLines.length };
      if (sql.includes('FROM products') && sql.includes('FOR UPDATE')) {
        return {
          rows: [{
            id: '33333333-3333-4333-8333-333333333333',
            sku: 'SKU-1',
            name_ar: 'صنف POS',
            selling_price: '100.00',
            cost_price: '60.00',
            default_tax_rate: '14.00',
            eta_tax_type: 'T1',
            eta_tax_sub_type: 'V001',
            eta_code_type: 'EGS',
            eta_item_code: 'EG-TEST-1',
            eta_unit_type: 'EA',
            current_qty: '5.00'
          }],
          rowCount: 1
        };
      }
      if (sql.includes('INSERT INTO invoices')) {
        savedInvoice = {
          id: 'invoice-pos-repeat',
          invoice_type: 'POS',
          invoice_number: params[2],
          invoice_date: params[3],
          subtotal: params[4],
          tax_amount: params[5],
          total_amount: params[6],
          payload_hash: params[8],
          journal_entry_id: 'journal-pos-repeat',
          journal_entry_number: `JE-${params[2]}`
        };
        return { rows: [{ id: savedInvoice.id }], rowCount: 1 };
      }
      if (sql.includes('INSERT INTO invoice_lines')) {
        savedLines = [{
          item_description: params[3],
          quantity: params[7],
          unit_price: params[8],
          sales_total: params[9],
          line_tax_total: params[10],
          line_total: params[11],
          sku: 'SKU-1'
        }];
        return { rows: [{ id: 'invoice-pos-line-repeat' }], rowCount: 1 };
      }
      if (sql.includes('INSERT INTO stock_movements')) {
        stockMovementCount += 1;
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 1 };
    }
  });
  delete require.cache[posControllerPath];
  const { checkoutPOS } = require(posControllerPath);
  const req = {
    user: {
      userId: 'cashier-1',
      companyId: 'company-1',
      branchId: '11111111-1111-4111-8111-111111111111',
      roleCode: 'ACCOUNTANT',
      permissions: {}
    },
    body: {
      branchId: '11111111-1111-4111-8111-111111111111',
      idempotencyKey: 'pos-repeat-key-001',
      items: [{ sku: 'SKU-1', qty: 1 }]
    }
  };
  const firstRes = createResponse();
  const retryRes = createResponse();
  const changedPayloadRes = createResponse();

  await checkoutPOS(req, firstRes);
  await checkoutPOS(req, retryRes);
  req.body.items[0].qty = 2;
  await checkoutPOS(req, changedPayloadRes);

  assert.equal(firstRes.statusCode, 201);
  assert.equal(retryRes.statusCode, 409);
  assert.equal(retryRes.body.duplicate, true);
  assert.equal(retryRes.body.invoiceNumber, firstRes.body.invoiceNumber);
  assert.equal(changedPayloadRes.statusCode, 409);
  assert.equal(changedPayloadRes.body.code, 'POS_IDEMPOTENCY_CONFLICT');
  assert.equal(stockMovementCount, 1);
  assert.equal(journalPostCount, 1);
});

test('monthly payroll cannot post company-wide employee totals without approved payroll records', async () => {
  let transactionCalled = false;
  database.withTenantTransaction = async () => {
    transactionCalled = true;
    throw new Error('payroll should not start a transaction');
  };

  const req = {
    user: { userId: 'user-1', companyId: 'company-1', branchId: null, roleCode: 'HR_MANAGER', permissions: {} },
    body: { monthLabel: '2026-10' }
  };
  const res = createResponse();

  await runMonthlyPayroll(req, res);

  assert.equal(res.statusCode, 501);
  assert.equal(res.body.code, 'PAYROLL_VALIDATION_NOT_IMPLEMENTED');
  assert.equal(transactionCalled, false);
});

test('employee creation rejects invalid compensation data before starting a transaction', async () => {
  let transactionCalled = false;
  database.withTenantTransaction = async () => {
    transactionCalled = true;
    throw new Error('invalid employee data should not start a transaction');
  };

  const cases = [
    { fullName: '   ', baseSalary: 1000, allowances: 0, socialInsuranceDeduction: 0 },
    { fullName: 'Employee', baseSalary: 0, allowances: 0, socialInsuranceDeduction: 0 },
    { fullName: 'Employee', baseSalary: 1000, allowances: -1, socialInsuranceDeduction: 0 },
    { fullName: 'Employee', baseSalary: 1000, allowances: 0, socialInsuranceDeduction: 1001 }
  ];

  for (const body of cases) {
    const res = createResponse();
    await createEmployee({
      user: { userId: 'user-1', companyId: 'company-1', branchId: null, roleCode: 'HR_MANAGER', fullName: 'HR', permissions: {} },
      body
    }, res);
    assert.equal(res.statusCode, 400);
  }
  assert.equal(transactionCalled, false);
});

test('partner creation rejects missing official address and unjournaled opening balances', async () => {
  let transactionCalled = false;
  database.withTenantTransaction = async () => {
    transactionCalled = true;
    throw new Error('invalid partner data should not start a transaction');
  };

  const baseBody = {
    partnerType: 'CUSTOMER',
    nameAr: 'عميل اختباري',
    governorate: 'القاهرة',
    regionCity: 'مدينة نصر',
    street: 'شارع الاختبار',
    buildingNumber: '10'
  };
  const invalidBodies = [
    { ...baseBody, street: '' },
    { ...baseBody, openingBalance: 100 }
  ];

  for (const body of invalidBodies) {
    const res = createResponse();
    await createPartner({
      user: { userId: 'user-1', companyId: 'company-1', branchId: null, roleCode: 'ADMIN' },
      body
    }, res);
    assert.equal(res.statusCode, 400);
  }
  assert.equal(transactionCalled, false);
});

test('account creation rejects unsupported account types before starting a transaction', async () => {
  let transactionCalled = false;
  database.withTenantTransaction = async () => {
    transactionCalled = true;
    throw new Error('invalid account type should not start a transaction');
  };

  const res = createResponse();
  await createAccountInChart({
    user: { userId: 'user-1', companyId: 'company-1', branchId: null, roleCode: 'ADMIN' },
    body: { accountCode: '1109', nameAr: 'حساب اختباري', accountType: 'UNSUPPORTED' }
  }, res);

  assert.equal(res.statusCode, 400);
  assert.equal(transactionCalled, false);
});

test('branch-scoped users cannot close company-wide fiscal periods', async () => {
  const res = createResponse();

  await closeFiscalPeriodAndTransferProfit({
    user: {
      userId: 'user-1',
      companyId: 'company-1',
      branchId: '11111111-1111-4111-8111-111111111111',
      roleCode: 'ACCOUNTANT',
      permissions: { fx_rfq_closing: ['approve'] }
    },
    body: { periodName: 'FY-2026', dateRange: '2026' }
  }, res);

  assert.equal(res.statusCode, 403);
  assert.equal(res.body.code, 'COMPANY_SCOPE_APPROVAL_REQUIRED');
});

test('company user creation rejects invalid branch assignment and privilege escalation before transaction', async () => {
  let transactionCalled = false;
  database.withTenantTransaction = async () => {
    transactionCalled = true;
    throw new Error('invalid user should not start a transaction');
  };
  const user = {
    userId: 'user-1',
    companyId: 'company-1',
    branchId: '11111111-1111-4111-8111-111111111111',
    roleCode: 'ACCOUNTANT'
  };
  const cases = [
    { roleCode: 'ADMIN', branchId: user.branchId },
    { roleCode: 'ACCOUNTANT', branchId: 'not-a-uuid' },
    { roleCode: 'ACCOUNTANT', branchId: '22222222-2222-4222-8222-222222222222' }
  ];

  for (const body of cases) {
    const res = createResponse();
    await createCompanyUser({
      user,
      body: { fullName: 'New User', email: 'new.user@example.com', password: 'secure-pass-1', ...body }
    }, res);
    assert.ok([400, 403].includes(res.statusCode));
  }
  assert.equal(transactionCalled, false);
});

test('branch-scoped users directory query is constrained to the assigned branch', async () => {
  let actualQuery = '';
  let actualParams;
  database.queryWithTenant = async (_companyId, query, params) => {
    actualQuery = query;
    actualParams = params;
    return { rows: [{ id: 'user-2', branch_id: '11111111-1111-4111-8111-111111111111' }], rowCount: 1 };
  };
  delete require.cache[masterDataControllerPath];
  const { listCompanyUsers: listCompanyUsersWithMockedDatabase } = require('../dist/controllers/masterDataController');
  try {
    const res = createResponse();

    await listCompanyUsersWithMockedDatabase({
      user: {
        userId: 'user-1',
        companyId: 'company-1',
        branchId: '11111111-1111-4111-8111-111111111111',
        roleCode: 'ACCOUNTANT'
      }
    }, res);

    assert.match(actualQuery, /u\.branch_id = \$2/);
    assert.deepEqual(actualParams, ['company-1', '11111111-1111-4111-8111-111111111111']);
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  } finally {
    require.cache[masterDataControllerPath] = originalMasterDataControllerModule;
  }
});

test('branch creation requires real code, name, and city before transaction', async () => {
  let transactionCalled = false;
  database.withTenantTransaction = async () => {
    transactionCalled = true;
    throw new Error('invalid branch should not start a transaction');
  };
  const res = createResponse();

  await createBranch({
    user: { userId: 'user-1', companyId: 'company-1', branchId: null, roleCode: 'ADMIN' },
    body: { code: ' ', nameAr: 'فرع اختبار', city: 'القاهرة' }
  }, res);

  assert.equal(res.statusCode, 400);
  assert.equal(transactionCalled, false);
});

test('branch-scoped users cannot create company-wide branches', async () => {
  let transactionCalled = false;
  database.withTenantTransaction = async () => {
    transactionCalled = true;
    throw new Error('branch user should not create a company branch');
  };
  const res = createResponse();

  await createBranch({
    user: {
      userId: 'user-1',
      companyId: 'company-1',
      branchId: '11111111-1111-4111-8111-111111111111',
      roleCode: 'ACCOUNTANT'
    },
    body: { code: 'BR-NEW', nameAr: 'فرع جديد', city: 'القاهرة' }
  }, res);

  assert.equal(res.statusCode, 403);
  assert.equal(transactionCalled, false);
});

test('role permission updates reject non-admins, admin-role edits, and non-boolean values', async () => {
  let transactionCalled = false;
  database.withTenantTransaction = async () => {
    transactionCalled = true;
    throw new Error('invalid permission update should not start a transaction');
  };
  const cases = [
    {
      user: { userId: 'user-1', companyId: 'company-1', roleCode: 'ACCOUNTANT' },
      body: { roleCode: 'VIEWER', moduleKey: 'accounting', canView: false }
    },
    {
      user: { userId: 'user-1', companyId: 'company-1', roleCode: 'ADMIN' },
      body: { roleCode: 'ADMIN', moduleKey: 'accounting', canView: false }
    },
    {
      user: { userId: 'user-1', companyId: 'company-1', roleCode: 'ADMIN' },
      body: { roleCode: 'VIEWER', moduleKey: 'accounting', canView: 'false' }
    }
  ];

  for (const { user, body } of cases) {
    const res = createResponse();
    await updateRolePermissions({ user, body }, res);
    assert.ok([400, 403].includes(res.statusCode));
  }
  assert.equal(transactionCalled, false);
});

test('duplicate partner and account codes are conflicts and do not overwrite existing records', async () => {
  database.withTenantTransaction = async () => {
    const error = new Error('duplicate key');
    error.code = '23505';
    throw error;
  };
  delete require.cache[masterDataControllerPath];
  const { createPartner: createPartnerWithMockedDatabase, createAccountInChart: createAccountWithMockedDatabase } =
    require('../dist/controllers/masterDataController');
  const user = { userId: 'user-1', companyId: 'company-1', branchId: null, roleCode: 'ADMIN' };
  const reqForPartner = {
    user,
    body: {
      partnerType: 'CUSTOMER',
      nameAr: 'عميل اختباري',
      code: 'CUST-EXISTING',
      governorate: 'القاهرة',
      regionCity: 'مدينة نصر',
      street: 'شارع الاختبار',
      buildingNumber: '10'
    }
  };
  const partnerRes = createResponse();
  try {
    await createPartnerWithMockedDatabase(reqForPartner, partnerRes);
    assert.equal(partnerRes.statusCode, 409, JSON.stringify(partnerRes.body));

    const accountRes = createResponse();
    await createAccountWithMockedDatabase({
      user,
      body: { accountCode: '1109', nameAr: 'حساب اختباري', accountType: 'ASSET' }
    }, accountRes);
    assert.equal(accountRes.statusCode, 409);
  } finally {
    require.cache[masterDataControllerPath] = originalMasterDataControllerModule;
  }
});

test('employee creation cannot assign a branch outside the user scope', async () => {
  let transactionCalled = false;
  database.withTenantTransaction = async () => {
    transactionCalled = true;
    throw new Error('out-of-scope employee branch should not start a transaction');
  };

  const res = createResponse();
  await createEmployee({
    user: {
      userId: 'user-1',
      companyId: 'company-1',
      branchId: '11111111-1111-4111-8111-111111111111',
      roleCode: 'HR_MANAGER',
      permissions: {}
    },
    body: {
      fullName: 'Employee',
      baseSalary: 1000,
      allowances: 0,
      socialInsuranceDeduction: 0,
      branchId: '22222222-2222-4222-8222-222222222222'
    }
  }, res);

  assert.equal(res.statusCode, 403);
  assert.equal(transactionCalled, false);
});

test('inventory movement history is filtered to the assigned branch', async () => {
  const calls = [];
  database.queryWithTenant = async (_companyId, sql, params) => {
    calls.push({ sql, params });
    return { rows: [], rowCount: 0 };
  };
  delete require.cache[inventoryControllerPath];
  const { listProductsAndAlerts } = require(inventoryControllerPath);

  const req = {
    user: {
      userId: 'user-1',
      companyId: 'company-1',
      branchId: '11111111-1111-4111-8111-111111111111',
      roleCode: 'ACCOUNTANT',
      permissions: {}
    },
    query: {}
  };
  const res = createResponse();

  await listProductsAndAlerts(req, res);

  assert.equal(res.statusCode, 200);
  assert.equal(calls.length, 2);
  assert.match(calls[1].sql, /sm\.branch_id = \$2/);
  assert.deepEqual(calls[1].params, ['company-1', req.user.branchId]);
  assert.equal(res.body.branchScope, req.user.branchId);
});

test('manual stock movements cannot update quantity or ledger without source and replay controls', async () => {
  let transactionCalled = false;
  database.withTenantTransaction = async () => {
    transactionCalled = true;
    throw new Error('manual stock movement should not start a transaction');
  };

  delete require.cache[inventoryControllerPath];
  const { recordStockMovement } = require(inventoryControllerPath);
  const req = {
    user: { userId: 'user-1', companyId: 'company-1', branchId: '11111111-1111-4111-8111-111111111111', roleCode: 'INVENTORY', permissions: {} },
    body: { sku: 'SKU-1', movementType: 'IN', quantity: 100, postLedgerAdjustment: false }
  };
  const res = createResponse();

  await recordStockMovement(req, res);

  assert.equal(res.statusCode, 501);
  assert.equal(res.body.code, 'STOCK_MOVEMENT_VALIDATION_NOT_IMPLEMENTED');
  assert.equal(transactionCalled, false);
});

test('three-way match cannot post or pay without verified source documents', async () => {
  let transactionCalled = false;
  database.withTenantTransaction = async () => {
    transactionCalled = true;
    throw new Error('three-way match should not start a transaction');
  };

  const res = createResponse();

  await approveThreeWayMatchAndPayVendor({ body: { invoiceAmount: 85000 } }, res);

  assert.equal(res.statusCode, 501);
  assert.equal(res.body.code, 'THREE_WAY_MATCH_NOT_IMPLEMENTED');
  assert.equal(transactionCalled, false);
});

test('supplier invoices cannot update inventory or the ledger before matching is implemented', async () => {
  let transactionCalled = false;
  database.withTenantTransaction = async () => {
    transactionCalled = true;
    throw new Error('supplier invoice should not start a transaction');
  };

  const req = {
    user: {
      userId: 'user-1',
      companyId: 'company-1',
      branchId: '11111111-1111-4111-8111-111111111111',
      roleCode: 'ACCOUNTANT',
      permissions: {}
    },
    body: { invoiceType: 'PURCHASE' }
  };
  const res = createResponse();

  await createSalesOrPurchaseInvoice(req, res);

  assert.equal(res.statusCode, 501);
  assert.equal(res.body.code, 'SUPPLIER_INVOICE_MATCHING_NOT_IMPLEMENTED');
  assert.equal(transactionCalled, false);
});

test('purchase orders require a checker before any stock or ledger posting', async () => {
  const purchaseOrderInsert = [];
  const statements = [];
  let journalPostCount = 0;
  ledgerService.recordAndPostJournalEntry = async () => {
    journalPostCount += 1;
    throw new Error('purchase order creation must not post a journal');
  };
  database.withTenantTransaction = async (_companyId, callback) => callback({
    async query(sql, params = []) {
      statements.push(sql);
      if (sql.includes('FROM branches WHERE')) return { rows: [{ id: params[0] }], rowCount: 1 };
      if (sql.includes('FROM partners')) return { rows: [{ id: params[0] }], rowCount: 1 };
      if (sql.includes('FROM purchase_orders')) return { rows: [], rowCount: 0 };
      if (sql.includes('FROM products')) return { rows: [{ id: params[0] }], rowCount: 1 };
      if (sql.includes('INSERT INTO purchase_orders')) {
        purchaseOrderInsert.push(params);
        return { rows: [{ id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }], rowCount: 1 };
      }
      return { rows: [], rowCount: 1 };
    }
  });
  delete require.cache[purchasingControllerPath];
  const { createPurchaseOrder } = require(purchasingControllerPath);
  const req = {
    user: {
      userId: 'user-maker',
      companyId: 'company-1',
      branchId: '11111111-1111-4111-8111-111111111111',
      roleCode: 'ACCOUNTANT',
      fullName: 'منشئ الطلب',
      permissions: {}
    },
    body: {
      orderNumber: 'PO-TEST-001',
      orderDate: '2026-10-21',
      branchId: '11111111-1111-4111-8111-111111111111',
      supplierId: '22222222-2222-4222-8222-222222222222',
      idempotencyKey: 'po-test-key-001',
      lines: [{
        productId: '33333333-3333-4333-8333-333333333333',
        quantity: 2,
        unitCost: 100,
        taxRate: 14
      }]
    }
  };
  const res = createResponse();

  await createPurchaseOrder(req, res);

  assert.equal(res.statusCode, 202);
  assert.equal(res.body.status, 'PENDING_APPROVAL');
  assert.equal(res.body.orderTotal, 228);
  assert.equal(purchaseOrderInsert.length, 1);
  assert.equal(purchaseOrderInsert[0][8], 228);
  assert.equal(statements.some(sql => sql.includes('stock_movements')), false);
  assert.equal(journalPostCount, 0);
});

test('purchase order maker cannot approve their own request', async () => {
  const statements = [];
  database.withTenantTransaction = async (_companyId, callback) => callback({
    async query(sql) {
      statements.push(sql);
      return {
        rows: [{
          id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          branch_id: '11111111-1111-4111-8111-111111111111',
          requested_by: 'user-maker',
          status: 'PENDING_APPROVAL'
        }],
        rowCount: 1
      };
    }
  });
  delete require.cache[purchasingControllerPath];
  const { decidePurchaseOrder } = require(purchasingControllerPath);
  const req = {
    user: {
      userId: 'user-maker',
      companyId: 'company-1',
      branchId: '11111111-1111-4111-8111-111111111111',
      roleCode: 'ACCOUNTANT',
      permissions: {}
    },
    params: { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
    body: { decision: 'APPROVE' }
  };
  const res = createResponse();

  await decidePurchaseOrder(req, res);

  assert.equal(res.statusCode, 403);
  assert.equal(res.body.code, 'MAKER_CANNOT_REVIEW');
  assert.equal(statements.some(sql => sql.includes('UPDATE purchase_orders')), false);
});

test('purchase order approval normalizes JavaScript Date objects from PostgreSQL and produces matching payload hash', async () => {
  const canonical = {
    orderNumber: 'PO-TEST-DATE-001',
    orderDate: '2026-10-23',
    branchId: '11111111-1111-4111-8111-111111111111',
    supplierId: '22222222-2222-4222-8222-222222222222',
    lines: [{
      productId: '33333333-3333-4333-8333-333333333333',
      quantity: 2,
      unitCost: 100,
      taxRate: 14
    }]
  };
  const payloadHash = crypto.createHash('sha256').update(JSON.stringify({ ...canonical, companyId: 'company-1' }), 'utf8').digest('hex');
  const statements = [];

  database.withTenantTransaction = async (_companyId, callback) => callback({
    async query(sql) {
      statements.push(sql);
      if (sql.includes('FROM purchase_orders WHERE id = $1')) {
        return {
          rows: [{
            id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
            company_id: 'company-1',
            branch_id: '11111111-1111-4111-8111-111111111111',
            supplier_id: '22222222-2222-4222-8222-222222222222',
            order_number: 'PO-TEST-DATE-001',
            order_date: new Date(2026, 9, 23), // JavaScript Date instance returned by pg
            status: 'PENDING_APPROVAL',
            requested_by: 'user-maker',
            payload_hash: payloadHash,
            request_payload: canonical
          }],
          rowCount: 1
        };
      }
      if (sql.includes('FROM purchase_order_lines WHERE purchase_order_id = $1')) {
        return {
          rows: [{
            product_id: '33333333-3333-4333-8333-333333333333',
            ordered_quantity: 2,
            unitCost: 100,
            unit_cost: 100,
            taxRate: 14,
            tax_rate: 14
          }],
          rowCount: 1
        };
      }
      return { rows: [], rowCount: 1 };
    }
  });

  delete require.cache[purchasingControllerPath];
  const { decidePurchaseOrder } = require(purchasingControllerPath);
  const req = {
    user: {
      userId: 'user-checker',
      companyId: 'company-1',
      branchId: '11111111-1111-4111-8111-111111111111',
      roleCode: 'ACCOUNTANT',
      permissions: {}
    },
    params: { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
    body: { decision: 'APPROVE' }
  };
  const res = createResponse();

  await decidePurchaseOrder(req, res);

  assert.equal(res.statusCode, 200, `Expected 200 APPROVED but got ${res.statusCode}: ${JSON.stringify(res.body)}`);
  assert.equal(res.body.status, 'APPROVED');
  assert.ok(statements.some(sql => sql.includes("UPDATE purchase_orders SET status = 'APPROVED'")));
});

test('approved purchase receipt updates weighted-average stock and posts GRNI atomically', async () => {
  const productUpdate = [];
  let journalParams;
  ledgerService.recordAndPostJournalEntry = async (_client, params) => {
    journalParams = params;
    return { journalEntryId: 'journal-grn-1', entryNumber: params.entryNumber };
  };
  database.withTenantTransaction = async (_companyId, callback) => callback({
    async query(sql, params = []) {
      if (sql.includes('FROM purchase_receipts') && sql.includes('idempotency_key')) return { rows: [], rowCount: 0 };
      if (sql.includes('FROM purchase_orders WHERE id')) {
        return {
          rows: [{
            id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
            branch_id: '11111111-1111-4111-8111-111111111111',
            order_number: 'PO-TEST-002',
            status: 'APPROVED'
          }],
          rowCount: 1
        };
      }
      if (sql.includes('INSERT INTO purchase_receipts')) return { rows: [{ id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }], rowCount: 1 };
      if (sql.includes('SELECT pol.id, pol.product_id')) {
        return {
          rows: [{
            id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
            product_id: '33333333-3333-4333-8333-333333333333',
            ordered_quantity: '2.00',
            received_quantity: '0.00',
            unit_cost: '102.00',
            sku: 'SKU-1',
            name_ar: 'صنف اختبار',
            current_qty: '1.00',
            cost_price: '100.00'
          }],
          rowCount: 1
        };
      }
      if (sql.includes('UPDATE products SET current_qty')) productUpdate.push(params);
      if (sql.includes('COUNT(*) AS line_count')) return { rows: [{ line_count: '1', complete_count: '0' }], rowCount: 1 };
      return { rows: [], rowCount: 1 };
    }
  });
  delete require.cache[purchasingControllerPath];
  const { receivePurchaseOrder } = require(purchasingControllerPath);
  const req = {
    user: {
      userId: 'user-receiver',
      companyId: 'company-1',
      branchId: '11111111-1111-4111-8111-111111111111',
      roleCode: 'INVENTORY_MGR',
      permissions: {}
    },
    params: { id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' },
    body: {
      idempotencyKey: 'receipt-test-key-001',
      lines: [{ orderLineId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', quantity: 1 }]
    }
  };
  const res = createResponse();

  await receivePurchaseOrder(req, res);

  assert.equal(res.statusCode, 201);
  assert.equal(res.body.status, 'PARTIALLY_RECEIVED');
  assert.equal(productUpdate.length, 1);
  assert.equal(productUpdate[0][0], 2);
  assert.equal(productUpdate[0][1], 101);
  assert.equal(journalParams.lines.find(line => line.accountCode === '1104').debit, 102);
  assert.equal(journalParams.lines.find(line => line.accountCode === '2108').credit, 102);
  assert.equal(journalParams.lines.reduce((sum, line) => sum + line.debit, 0),
    journalParams.lines.reduce((sum, line) => sum + line.credit, 0));
});

test('receivePurchaseOrder rejects over-receipt with 422 RECEIPT_EXCEEDS_ORDER when order is receivable', async () => {
  database.withTenantTransaction = async (_companyId, callback) => callback({
    async query(sql) {
      if (sql.includes('FROM purchase_receipts') && sql.includes('idempotency_key')) return { rows: [], rowCount: 0 };
      if (sql.includes('FROM purchase_orders WHERE id')) {
        return {
          rows: [{
            id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
            branch_id: '11111111-1111-4111-8111-111111111111',
            order_number: 'PO-TEST-002',
            status: 'PARTIALLY_RECEIVED'
          }],
          rowCount: 1
        };
      }
      if (sql.includes('INSERT INTO purchase_receipts')) return { rows: [{ id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }], rowCount: 1 };
      if (sql.includes('SELECT pol.id, pol.product_id')) {
        return {
          rows: [{
            id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
            product_id: '33333333-3333-4333-8333-333333333333',
            ordered_quantity: '2.00',
            received_quantity: '1.00',
            unit_cost: '100.00',
            sku: 'SKU-001',
            name_ar: 'منتج',
            current_qty: '10',
            cost_price: '100'
          }],
          rowCount: 1
        };
      }
      return { rows: [], rowCount: 1 };
    }
  });

  const { receivePurchaseOrder } = require(purchasingControllerPath);
  const req = {
    user: {
      userId: 'user-maker',
      companyId: 'company-1',
      branchId: '11111111-1111-4111-8111-111111111111',
      roleCode: 'ADMIN',
      permissions: {}
    },
    params: { id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' },
    body: {
      idempotencyKey: 'idemp-fail-exceed',
      lines: [{ orderLineId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', quantity: 500 }]
    }
  };
  const res = createResponse();
  await receivePurchaseOrder(req, res);

  assert.equal(res.statusCode, 422);
  assert.equal(res.body.code, 'RECEIPT_EXCEEDS_ORDER');
});

test('supplier invoice match rejects totals that differ from the approved receipt and order', async () => {
  const statements = [];
  database.withTenantTransaction = async (_companyId, callback) => callback({
    async query(sql) {
      statements.push(sql);
      if (sql.includes('FROM supplier_invoice_matches') && sql.includes('invoice_number =')) return { rows: [], rowCount: 0 };
      if (sql.includes('FROM purchase_receipts r')) {
        return {
          rows: [{
            id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
            branch_id: '11111111-1111-4111-8111-111111111111',
            purchase_order_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
            receipt_number: 'GRN-TEST-001',
            supplier_id: '22222222-2222-4222-8222-222222222222',
            order_number: 'PO-TEST-001',
            order_requester: 'other-maker',
            order_approver: 'user-checker',
            order_status: 'RECEIVED'
          }],
          rowCount: 1
        };
      }
      if (sql.includes('FROM supplier_invoice_matches') && sql.includes('receipt_id')) return { rows: [], rowCount: 0 };
      if (sql.includes('FROM purchase_receipt_lines')) {
        return { rows: [{ net_amount: '200.00', tax_rate: '14.00' }], rowCount: 1 };
      }
      return { rows: [], rowCount: 1 };
    }
  });
  delete require.cache[purchasingControllerPath];
  const { submitSupplierInvoiceMatch } = require(purchasingControllerPath);
  const req = {
    user: {
      userId: 'user-invoice-maker',
      companyId: 'company-1',
      branchId: '11111111-1111-4111-8111-111111111111',
      roleCode: 'ACCOUNTANT',
      permissions: {}
    },
    params: { receiptId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
    body: {
      invoiceNumber: 'SUP-INV-001',
      invoiceDate: '2026-10-21',
      idempotencyKey: 'supplier-invoice-test-key',
      documentReference: 'DMS-ARCHIVE-0001',
      documentSha256: 'a'.repeat(64),
      subtotal: 199,
      taxAmount: 27.86,
      totalAmount: 226.86
    }
  };
  const res = createResponse();

  await submitSupplierInvoiceMatch(req, res);

  assert.equal(res.statusCode, 422);
  assert.equal(res.body.code, 'INVOICE_DOES_NOT_MATCH');
  assert.equal(statements.some(sql => sql.includes('INSERT INTO supplier_invoice_matches')), false);
});

test('independent supplier invoice approval reclassifies GRNI to payable without duplicating inventory', async () => {
  const statements = [];
  let journalParams;
  ledgerService.recordAndPostJournalEntry = async (_client, params) => {
    journalParams = params;
    return { journalEntryId: 'journal-supplier-invoice-1', entryNumber: params.entryNumber };
  };
  database.withTenantTransaction = async (_companyId, callback) => callback({
    async query(sql) {
      statements.push(sql);
      if (sql.includes('FROM supplier_invoice_matches m')) {
        return {
          rows: [{
            id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
            branch_id: '11111111-1111-4111-8111-111111111111',
            requested_by: 'user-invoice-maker',
            order_requester: 'user-po-maker',
            order_number: 'PO-TEST-003',
            receipt_number: 'GRN-TEST-003',
            supplier_id: '22222222-2222-4222-8222-222222222222',
            supplier_name: 'مورد اختبار',
            invoice_number: 'SUP-INV-003',
            invoice_date: '2026-10-21',
            document_reference: 'DMS-003',
            payload_hash: 'b'.repeat(64),
            status: 'PENDING_VERIFICATION',
            receipt_id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
            subtotal: '200.00',
            tax_amount: '28.00',
            total_amount: '228.00'
          }],
          rowCount: 1
        };
      }
      if (sql.includes('FROM purchase_receipt_lines')) {
        return {
          rows: [{
            product_id: '33333333-3333-4333-8333-333333333333',
            quantity: '2.00',
            unit_cost: '100.00',
            net_amount: '200.00',
            tax_rate: '14.00',
            sku: 'SKU-1',
            name_ar: 'صنف اختبار',
            eta_code_type: 'EGS',
            eta_item_code: 'EG-TEST-1',
            eta_unit_type: 'EA'
          }],
          rowCount: 1
        };
      }
      if (sql.includes('FROM invoices WHERE company_id')) return { rows: [], rowCount: 0 };
      if (sql.includes('INSERT INTO invoices')) return { rows: [{ id: 'invoice-purchase-1' }], rowCount: 1 };
      if (sql.includes('INSERT INTO invoice_lines')) return { rows: [{ id: 'invoice-line-purchase-1' }], rowCount: 1 };
      return { rows: [], rowCount: 1 };
    }
  });
  delete require.cache[purchasingControllerPath];
  const { decideSupplierInvoiceMatch } = require(purchasingControllerPath);
  const req = {
    user: {
      userId: 'user-checker',
      companyId: 'company-1',
      branchId: '11111111-1111-4111-8111-111111111111',
      roleCode: 'ACCOUNTANT',
      fullName: 'مراجع مستقل',
      permissions: {}
    },
    params: { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
    body: { decision: 'APPROVE' }
  };
  const res = createResponse();

  await decideSupplierInvoiceMatch(req, res);

  assert.equal(res.statusCode, 201);
  assert.equal(res.body.status, 'POSTED');
  assert.equal(res.body.subtotal, 200);
  assert.equal(res.body.taxAmount, 28);
  assert.equal(res.body.totalAmount, 228);
  assert.equal(journalParams.lines.find(line => line.accountCode === '2108').debit, 200);
  assert.equal(journalParams.lines.find(line => line.accountCode === '1203' || line.accountCode === '2102').debit, 28);
  assert.equal(journalParams.lines.find(line => line.accountCode === '2101').credit, 228);
  assert.equal(journalParams.lines.some(line => line.accountCode === '1104'), false);
  assert.equal(statements.some(sql => sql.includes('UPDATE products')), false);
  assert.equal(statements.some(sql => sql.includes("SET status = 'POSTED'")), true);
});

test('sales invoices reject client-controlled prices and payment claims', async () => {
  let transactionCalled = false;
  database.withTenantTransaction = async () => {
    transactionCalled = true;
    throw new Error('sales invoice should not start a transaction');
  };

  const req = {
    user: { userId: 'user-1', companyId: 'company-1', branchId: '11111111-1111-4111-8111-111111111111', roleCode: 'ACCOUNTANT', permissions: {} },
    body: {
      invoiceType: 'SALES',
      paymentStatus: 'PAID',
      invoiceNumber: 'INV-CLIENT-PRICE',
      invoiceDate: '2026-10-18',
      partnerId: '22222222-2222-4222-8222-222222222222',
      items: [{ sku: 'SKU-1', qty: 1 }]
    }
  };
  const res = createResponse();

  await createSalesOrPurchaseInvoice(req, res);

  assert.equal(res.statusCode, 400);
  assert.equal(res.body.code, 'PAYMENT_MUST_USE_RECEIPT');
  assert.equal(transactionCalled, false);

  req.body.paymentStatus = 'CREDIT';
  req.body.items[0].unitPrice = 0.01;
  const pricingRes = createResponse();
  await createSalesOrPurchaseInvoice(req, pricingRes);
  assert.equal(pricingRes.statusCode, 400);
  assert.equal(pricingRes.body.code, 'VALIDATION_ERROR');
  assert.equal(transactionCalled, false);
});

test('sales invoice prices and taxes come from locked product records and retries do not post twice', async () => {
  let postCount = 0;
  let invoicePayloadHash;
  let existingInvoice = null;
  let productReadCount = 0;
  const capturedSql = [];
  ledgerService.recordAndPostJournalEntry = async (_client, params) => {
    postCount += 1;
    assert.equal(params.lines.find(line => line.accountCode === '4101').credit, 200);
    assert.equal(params.lines.find(line => line.accountCode === '2102').credit, 28);
    assert.equal(params.lines.find(line => line.accountCode === '1104').credit, 80);
    assert.equal(params.lines.some(line => line.accountCode === '1201'), false);
    return { journalEntryId: 'journal-1', entryNumber: params.entryNumber };
  };
  database.withTenantTransaction = async (_companyId, callback) => callback({
    async query(sql, params = []) {
      capturedSql.push({ sql, params });
      if (sql.includes('FROM branches WHERE')) return { rows: [{ id: params[0] }], rowCount: 1 };
      if (sql.includes('FROM invoices i') && sql.includes('FOR UPDATE OF i')) {
        return { rows: existingInvoice ? [existingInvoice] : [], rowCount: existingInvoice ? 1 : 0 };
      }
      if (sql.includes('FROM partners')) return { rows: [{ id: params[0], partner_type: 'CUSTOMER', name_ar: 'عميل اختبار' }], rowCount: 1 };
      if (sql.includes('FROM products')) {
        productReadCount += 1;
        return {
          rows: [{
            id: '33333333-3333-4333-8333-333333333333',
            sku: 'SKU-1',
            name_ar: 'صنف اختبار',
            selling_price: '100.00',
            cost_price: '40.00',
            default_tax_rate: '14.00',
            eta_tax_type: 'T1',
            eta_tax_sub_type: 'V009',
            eta_code_type: 'EGS',
            eta_item_code: 'EG-TEST-1',
            eta_unit_type: 'EA',
            current_qty: '10.00'
          }],
          rowCount: 1
        };
      }
      if (sql.includes('INSERT INTO invoices')) {
        invoicePayloadHash = params[9];
        return { rows: [{ id: 'invoice-1' }], rowCount: 1 };
      }
      if (sql.includes('INSERT INTO invoice_lines')) {
        assert.equal(params[8], 100);
        assert.equal(params[9], 200);
        assert.equal(params[10], 28);
        return { rows: [{ id: 'invoice-line-1' }], rowCount: 1 };
      }
      if (sql.includes('UPDATE products')) return { rows: [], rowCount: 1 };
      if (sql.includes('UPDATE invoices SET journal_entry_id')) return { rows: [], rowCount: 1 };
      return { rows: [], rowCount: 1 };
    }
  });
  delete require.cache[salesInvoiceControllerPath];
  delete require.cache[accountingControllerPath];
  const { createSalesOrPurchaseInvoice: createInvoiceWithMockedDatabase } = require(accountingControllerPath);

  const req = {
    user: {
      userId: 'user-1',
      companyId: 'company-1',
      branchId: '11111111-1111-4111-8111-111111111111',
      roleCode: 'ACCOUNTANT',
      fullName: 'المحاسب',
      permissions: {}
    },
    body: {
      invoiceType: 'SALES',
      invoiceNumber: 'INV-SERVER-PRICE',
      invoiceDate: '2026-10-18',
      partnerId: '22222222-2222-4222-8222-222222222222',
      items: [{ sku: 'SKU-1', qty: 2 }]
    }
  };
  const firstRes = createResponse();
  await createInvoiceWithMockedDatabase(req, firstRes);
  assert.equal(firstRes.statusCode, 201);
  assert.equal(firstRes.body.status, 'POSTED_INTERNAL_ONLY');
  assert.equal(firstRes.body.totals.netSubtotal, 200);
  assert.equal(firstRes.body.totals.totalVatAndTableTax, 28);
  assert.equal(firstRes.body.totals.finalTotalAmount, 228);
  assert.equal(firstRes.body.einvoiceStatus, 'PENDING_NOT_SUBMITTED');
  assert.ok(invoicePayloadHash);

  existingInvoice = {
    id: 'invoice-1',
    invoice_number: 'INV-SERVER-PRICE',
    invoice_date: '2026-10-18',
    partner_id: req.body.partnerId,
    branch_id: req.user.branchId,
    subtotal: '200.00',
    tax_amount: '28.00',
    total_amount: '228.00',
    payload_hash: invoicePayloadHash,
    journal_entry_id: 'journal-1',
    journal_entry_number: 'JE-INV-SERVER-PRICE'
  };
  const duplicateRes = createResponse();
  await createInvoiceWithMockedDatabase(req, duplicateRes);
  assert.equal(duplicateRes.statusCode, 200);
  assert.equal(duplicateRes.body.status, 'DUPLICATE');
  assert.equal(postCount, 1);
  assert.equal(productReadCount, 1);
  assert.equal(capturedSql.filter(call => call.sql.includes('INSERT INTO invoices')).length, 1);
});

test('unverified accrual and EOSB postings remain disabled without database transactions', async () => {
  let transactionCalled = false;
  database.withTenantTransaction = async () => {
    transactionCalled = true;
    throw new Error('unverified financial posting should not start a transaction');
  };

  const cases = [
    [amortizeAccrualOrDeferralSchedule, 'ACCRUAL_AMORTIZATION_NOT_IMPLEMENTED'],
    [postEosbGratuityProvision, 'EOSB_PROVISION_NOT_IMPLEMENTED']
  ];

  for (const [handler, code] of cases) {
    const res = createResponse();

    await handler({ body: {} }, res);

    assert.equal(res.statusCode, 501);
    assert.equal(res.body.code, code);
  }
  assert.equal(transactionCalled, false);
});

test('manual journal posting rejects invalid dates, branches, and debit-credit lines before transaction', async () => {
  let transactionCalled = false;
  database.withTenantTransaction = async () => {
    transactionCalled = true;
    throw new Error('invalid journal entry should not start a transaction');
  };

  const validBranchId = '11111111-1111-4111-8111-111111111111';
  const validRequest = {
    user: { userId: 'user-1', companyId: 'company-1', branchId: validBranchId, roleCode: 'ADMIN' },
    body: {
      entryNumber: 'JE-TEST-1',
      entryDate: '2026-10-19',
      branchId: validBranchId,
      description: 'اختبار قيد يدوي',
      lines: [
        { accountCode: '1001', debit: 100, credit: 0 },
        { accountCode: '2001', debit: 0, credit: 100 }
      ]
    }
  };
  const invalidRequests = [
    { ...validRequest, body: { ...validRequest.body, entryDate: '2026-02-30' } },
    { ...validRequest, body: { ...validRequest.body, branchId: 'BR-CAI' } },
    { ...validRequest, body: { ...validRequest.body, entryNumber: undefined } },
    { ...validRequest, body: { ...validRequest.body, entryNumber: 'J'.repeat(41) } },
    {
      ...validRequest,
      body: {
        ...validRequest.body,
        lines: [
          { accountCode: '1001', debit: 100, credit: 100 },
          { accountCode: '2001', debit: 0, credit: 100 }
        ]
      }
    }
  ];

  for (const req of invalidRequests) {
    const res = createResponse();
    await postBalancedJournalEntry(req, res);
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.code, 'VALIDATION_ERROR');
  }
  assert.equal(transactionCalled, false);
});

test('high-value manual journal entries are persisted as approval requests and never posted directly', async () => {
  const branchId = '11111111-1111-4111-8111-111111111111';
  const queryCalls = [];
  database.withTenantTransaction = async (_companyId, callback) => callback({
    query: async (sql) => {
      queryCalls.push(sql);
      if (sql.includes('FROM branches')) return { rows: [{ id: branchId }], rowCount: 1 };
      if (sql.includes('pg_advisory_xact_lock')) return { rows: [], rowCount: 1 };
      if (sql.includes('FROM manual_journal_approval_requests')) return { rows: [], rowCount: 0 };
      if (sql.includes('FROM journal_entries')) return { rows: [], rowCount: 0 };
      if (sql.includes('INSERT INTO manual_journal_approval_requests')) {
        return { rows: [{ id: 'approval-1' }], rowCount: 1 };
      }
      if (sql.includes('INSERT INTO audit_logs')) return { rows: [], rowCount: 1 };
      throw new Error(`Unexpected approval request query: ${sql}`);
    }
  });
  delete require.cache[manualJournalApprovalControllerPath];
  delete require.cache[accountingControllerPath];
  const { postBalancedJournalEntry: postHighValueJournalEntry } = require(accountingControllerPath);

  try {
    for (const roleCode of ['ACCOUNTANT', 'ADMIN']) {
      const res = createResponse();
      await postHighValueJournalEntry({
        user: { userId: `user-${roleCode}`, companyId: 'company-1', branchId, roleCode },
        body: {
          entryNumber: `JE-TEST-HIGH-${roleCode}`,
          entryDate: '2026-10-19',
          branchId,
          description: 'قيد يتطلب اعتمادًا',
          lines: [
            { accountCode: '1001', debit: 50000, credit: 0 },
            { accountCode: '2001', debit: 0, credit: 50000 }
          ]
        }
      }, res);

      assert.equal(res.statusCode, 202, JSON.stringify(res.body));
      assert.equal(res.body.status, 'PENDING_APPROVAL');
      assert.equal(res.body.entryNumber, `JE-TEST-HIGH-${roleCode}`);
    }
  } finally {
    require.cache[accountingControllerPath] = originalAccountingControllerModule;
    require.cache[manualJournalApprovalControllerPath] = originalManualJournalApprovalControllerModule;
  }
  assert.equal(queryCalls.some((sql) => sql.includes('INSERT INTO journal_entries')), false);
  assert.equal(queryCalls.filter((sql) => sql.includes('INSERT INTO manual_journal_approval_requests')).length, 2);
});

test('high-value journal approval requests are idempotent and reject changed payloads', async () => {
  const branchId = '11111111-1111-4111-8111-111111111111';
  const queryCalls = [];
  let savedPayloadHash;
  database.withTenantTransaction = async (_companyId, callback) => callback({
    query: async (sql, params = []) => {
      queryCalls.push(sql);
      if (sql.includes('FROM branches')) return { rows: [{ id: branchId }], rowCount: 1 };
      if (sql.includes('pg_advisory_xact_lock')) return { rows: [], rowCount: 1 };
      if (sql.includes('FROM manual_journal_approval_requests')) {
        return savedPayloadHash
          ? { rows: [{ id: 'approval-1', payload_hash: savedPayloadHash, status: 'PENDING', journal_entry_id: null }], rowCount: 1 }
          : { rows: [], rowCount: 0 };
      }
      if (sql.includes('FROM journal_entries')) return { rows: [], rowCount: 0 };
      if (sql.includes('INSERT INTO manual_journal_approval_requests')) {
        savedPayloadHash = params[6];
        return { rows: [{ id: 'approval-1' }], rowCount: 1 };
      }
      if (sql.includes('INSERT INTO audit_logs')) return { rows: [], rowCount: 1 };
      throw new Error(`Unexpected idempotency query: ${sql}`);
    }
  });
  delete require.cache[manualJournalApprovalControllerPath];
  delete require.cache[accountingControllerPath];
  const { postBalancedJournalEntry: postHighValueJournalEntry } = require(accountingControllerPath);
  const request = (amount) => ({
    user: { userId: 'maker-1', companyId: 'company-1', branchId, roleCode: 'ACCOUNTANT' },
    body: {
      entryNumber: 'JE-MC-RETRY',
      entryDate: '2026-10-19',
      branchId,
      description: 'قيد اعتماد ثابت',
      lines: [
        { accountCode: '1001', debit: amount, credit: 0 },
        { accountCode: '2001', debit: 0, credit: amount }
      ]
    }
  });
  try {
    const firstResponse = createResponse();
    await postHighValueJournalEntry(request(50000), firstResponse);
    const retryResponse = createResponse();
    await postHighValueJournalEntry(request(50000), retryResponse);
    const changedResponse = createResponse();
    await postHighValueJournalEntry(request(60000), changedResponse);

    assert.equal(firstResponse.statusCode, 202, JSON.stringify(firstResponse.body));
    assert.equal(retryResponse.statusCode, 200, JSON.stringify(retryResponse.body));
    assert.equal(retryResponse.body.duplicate, true);
    assert.equal(changedResponse.statusCode, 409);
    assert.equal(changedResponse.body.code, 'ENTRY_NUMBER_REUSED');
  } finally {
    require.cache[accountingControllerPath] = originalAccountingControllerModule;
    require.cache[manualJournalApprovalControllerPath] = originalManualJournalApprovalControllerModule;
  }
  assert.equal(queryCalls.filter((sql) => sql.includes('INSERT INTO manual_journal_approval_requests')).length, 1);
  assert.equal(queryCalls.some((sql) => sql.includes('INSERT INTO journal_entries')), false);
});

test('a journal approval requester cannot approve their own request', async () => {
  let posted = false;
  database.withTenantTransaction = async (_companyId, callback) => callback({
    query: async (sql) => {
      if (sql.includes('FROM manual_journal_approval_requests')) {
        return {
          rows: [{
            id: 'approval-1',
            company_id: 'company-1',
            branch_id: '11111111-1111-4111-8111-111111111111',
            entry_number: 'JE-SELF-APPROVE',
            requested_by: 'maker-1',
            status: 'PENDING'
          }],
          rowCount: 1
        };
      }
      if (sql.includes('INSERT INTO journal_entries')) posted = true;
      throw new Error(`Unexpected self-approval query: ${sql}`);
    }
  });
  delete require.cache[manualJournalApprovalControllerPath];
  const { approveManualJournalApproval: approveRequest } = require(manualJournalApprovalControllerPath);

  const res = createResponse();
  try {
    await approveRequest({
      user: {
        userId: 'maker-1',
        companyId: 'company-1',
        branchId: '11111111-1111-4111-8111-111111111111',
        roleCode: 'ACCOUNTANT'
      },
      params: { id: '11111111-1111-4111-8111-111111111111' }
    }, res);
  } finally {
    require.cache[manualJournalApprovalControllerPath] = originalManualJournalApprovalControllerModule;
  }

  assert.equal(res.statusCode, 403, JSON.stringify(res.body));
  assert.equal(res.body.code, 'MAKER_CANNOT_REVIEW');
  assert.equal(posted, false);
});

test('a branch-scoped approver cannot review another branch journal request', async () => {
  let journalPosted = false;
  database.withTenantTransaction = async (_companyId, callback) => callback({
    query: async (sql) => {
      if (sql.includes('FROM manual_journal_approval_requests')) {
        return {
          rows: [{
            id: 'approval-1',
            company_id: 'company-1',
            branch_id: '22222222-2222-4222-8222-222222222222',
            entry_number: 'JE-OTHER-BRANCH',
            requested_by: 'maker-1',
            status: 'PENDING'
          }],
          rowCount: 1
        };
      }
      if (sql.includes('INSERT INTO journal_entries')) journalPosted = true;
      throw new Error(`Unexpected cross-branch approval query: ${sql}`);
    }
  });
  delete require.cache[manualJournalApprovalControllerPath];
  const { approveManualJournalApproval: approveRequest } = require(manualJournalApprovalControllerPath);
  const res = createResponse();

  try {
    await approveRequest({
      user: {
        userId: 'checker-1',
        companyId: 'company-1',
        branchId: '11111111-1111-4111-8111-111111111111',
        roleCode: 'ACCOUNTANT'
      },
      params: { id: '11111111-1111-4111-8111-111111111111' }
    }, res);
  } finally {
    require.cache[manualJournalApprovalControllerPath] = originalManualJournalApprovalControllerModule;
  }

  assert.equal(res.statusCode, 403);
  assert.equal(res.body.code, 'APPROVAL_BRANCH_SCOPE_DENIED');
  assert.equal(journalPosted, false);
});

test('retrying an identical manual journal entry is idempotent', async () => {
  const branchId = '11111111-1111-4111-8111-111111111111';
  const queryCalls = [];
  database.withTenantTransaction = async (_companyId, callback) => callback({
    query: async (sql) => {
      queryCalls.push(sql);
      if (sql.includes('FROM branches')) return { rows: [{ id: branchId }], rowCount: 1 };
      if (sql.includes('pg_advisory_xact_lock')) return { rows: [], rowCount: 1 };
      if (sql.includes('FROM journal_entries')) {
        return {
          rows: [{
            id: 'journal-1',
            branch_id: branchId,
            entry_date: '2026-10-19',
            source_module: 'MANUAL',
            description: 'قيد متوازن',
            total_debit: '100',
            total_credit: '100'
          }],
          rowCount: 1
        };
      }
      if (sql.includes('FROM journal_entry_lines')) {
        return {
          rows: [
            { account_code: '2001', description: 'قيد متوازن', debit: '0', credit: '100' },
            { account_code: '1001', description: 'قيد متوازن', debit: '100', credit: '0' }
          ],
          rowCount: 2
        };
      }
      throw new Error(`Unexpected query during journal retry: ${sql}`);
    }
  });

  delete require.cache[accountingControllerPath];
  const { postBalancedJournalEntry: postRetriedJournalEntry } = require(accountingControllerPath);
  const res = createResponse();
  const reusedNumberRes = createResponse();
  try {
    await postRetriedJournalEntry({
      user: { userId: 'user-1', companyId: 'company-1', branchId, roleCode: 'ADMIN' },
      body: {
        entryNumber: 'JE-RETRY-1',
        entryDate: '2026-10-19',
        branchId,
        description: 'قيد متوازن',
        lines: [
          { accountCode: '1001', debit: 100, credit: 0 },
          { accountCode: '2001', debit: 0, credit: 100 }
        ]
      }
    }, res);
    await postRetriedJournalEntry({
      user: { userId: 'user-1', companyId: 'company-1', branchId, roleCode: 'ADMIN' },
      body: {
        entryNumber: 'JE-RETRY-1',
        entryDate: '2026-10-19',
        branchId,
        description: 'بيانات مختلفة',
        lines: [
          { accountCode: '1001', debit: 100, credit: 0 },
          { accountCode: '2001', debit: 0, credit: 100 }
        ]
      }
    }, reusedNumberRes);
  } finally {
    require.cache[accountingControllerPath] = originalAccountingControllerModule;
  }

  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(res.body.status, 'DUPLICATE');
  assert.equal(res.body.journalEntryId, 'journal-1');
  assert.equal(reusedNumberRes.statusCode, 409);
  assert.equal(queryCalls.some((sql) => sql.includes('INSERT INTO journal_entries')), false);
});

test('journal lookup by entry number is parameterized and remains company and branch scoped', async () => {
  const originalQuery = database.queryWithTenant;
  let capturedQuery;
  database.queryWithTenant = async (companyId, sql, params) => {
    capturedQuery = { companyId, sql, params };
    return { rows: [], rowCount: 0 };
  };
  delete require.cache[accountingControllerPath];
  const { getJournalEntries: getScopedJournalEntries } = require(accountingControllerPath);
  const branchId = '11111111-1111-4111-8111-111111111111';
  const res = createResponse();

  try {
    await getScopedJournalEntries({
      user: { userId: 'user-1', companyId: 'company-1', branchId, roleCode: 'ACCOUNTANT' },
      query: { entryNumber: "JE-1' OR TRUE --", limit: '1' }
    }, res);
  } finally {
    database.queryWithTenant = originalQuery;
    require.cache[accountingControllerPath] = originalAccountingControllerModule;
  }

  assert.equal(res.statusCode, 200);
  assert.equal(capturedQuery.companyId, 'company-1');
  assert.match(capturedQuery.sql, /je\.branch_id,/);
  assert.match(capturedQuery.sql, /je\.company_id = \$1/);
  assert.match(capturedQuery.sql, /je\.branch_id = \$2/);
  assert.match(capturedQuery.sql, /je\.entry_number = \$3/);
  assert.deepEqual(capturedQuery.params, ['company-1', branchId, "JE-1' OR TRUE --", 1, 0]);
});

test('offline transaction payloads cannot change inventory or post journal entries', async () => {
  let transactionCalled = false;
  database.withTenantTransaction = async () => {
    transactionCalled = true;
    throw new Error('unverified offline sync should not start a transaction');
  };

  const res = createResponse();

  await syncOfflinePwaBatch({
    user: { userId: 'user-1', companyId: 'company-1', branchId: '11111111-1111-4111-8111-111111111111' },
    body: {
      deviceId: 'unverified-device',
      transactions: [{ type: 'EXPENSE', netAmount: 2500, vatRate: 14, qty: 100 }]
    }
  }, res);

  assert.equal(res.statusCode, 501);
  assert.equal(res.body.code, 'OFFLINE_SYNC_NOT_IMPLEMENTED');
  assert.equal(transactionCalled, false);
});

test('migration apply fails instead of reporting success when the built migrator is missing', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nuzum-migration-runner-'));
  const scriptsDir = path.join(tempRoot, 'scripts');
  const databaseDir = path.join(tempRoot, 'database');
  fs.mkdirSync(scriptsDir);
  fs.mkdirSync(databaseDir);
  fs.copyFileSync(path.resolve(__dirname, '../../scripts/run_migrations.js'), path.join(scriptsDir, 'run_migrations.js'));
  fs.writeFileSync(path.join(databaseDir, 'migrations.json'), JSON.stringify({ migrations: ['schema.sql'] }));
  fs.writeFileSync(path.join(databaseDir, 'schema.sql'), '-- isolated migration runner test\n');

  try {
    const result = spawnSync(process.execPath, [path.join(scriptsDir, 'run_migrations.js'), '--apply'], {
      encoding: 'utf8'
    });

    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Built backend migrator not found/);
    assert.doesNotMatch(result.stdout, /Successfully applied|ready for execution/);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

function loadPartnerPaymentsController() {
  delete require.cache[partnerPaymentsControllerPath];
  return require(partnerPaymentsControllerPath).createPartnerPayment;
}

test('customer receipt with partial invoice allocation updates remaining balance and sets PARTIAL status', async () => {
  let capturedJournalParams = null;
  const invoiceUpdates = [];
  const partnerBalanceUpdates = [];
  const allocatedMap = new Map();

  ledgerService.recordAndPostJournalEntry = async (_client, params) => {
    capturedJournalParams = params;
    return { journalEntryId: 'journal-rcpt-1', entryNumber: params.entryNumber };
  };

  database.withTenantTransaction = async (_companyId, callback) => callback({
    async query(sql, params = []) {
      if (sql.includes('FROM branches WHERE id')) {
        return { rows: [{ id: params[0] }], rowCount: 1 };
      }
      if (sql.includes('pg_advisory_xact_lock')) {
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes('FROM partner_payment_receipts r') && sql.includes('idempotency_key')) {
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes('FROM partners') && sql.includes('FOR UPDATE')) {
        return { rows: [{ id: params[0], partner_type: 'CUSTOMER', name_ar: 'شركة الأفق للتجارة' }], rowCount: 1 };
      }
      if (sql.includes('FROM invoices') && sql.includes('FOR UPDATE')) {
        return {
          rows: [{
            id: params[0],
            invoice_number: 'INV-2026-001',
            invoice_type: 'SALES',
            payment_status: 'CREDIT',
            total_amount: '500.00'
          }],
          rowCount: 1
        };
      }
      if (sql.includes('INSERT INTO partner_payment_receipts')) {
        return { rows: [{ id: 'rcpt-uuid-001' }], rowCount: 1 };
      }
      if (sql.includes('INSERT INTO partner_payment_allocations')) {
        allocatedMap.set(params[2], (allocatedMap.get(params[2]) || 0) + Number(params[3]));
        return { rows: [{ id: 'alloc-uuid-001' }], rowCount: 1 };
      }
      if (sql.includes('FROM partner_payment_allocations a')) {
        const paid = allocatedMap.get(params[1]) || 0;
        return { rows: [{ amount_paid: String(paid) }], rowCount: 1 };
      }
      if (sql.includes('SELECT total_amount FROM invoices')) {
        return { rows: [{ total_amount: '500.00' }], rowCount: 1 };
      }
      if (sql.includes('UPDATE invoices SET payment_status')) {
        invoiceUpdates.push({ status: params[0], invoiceId: params[1] });
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes('UPDATE partners SET current_balance')) {
        partnerBalanceUpdates.push(params[0]);
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes('INSERT INTO audit_logs')) {
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 1 };
    }
  });

  const createPartnerPayment = loadPartnerPaymentsController();

  const req = {
    user: {
      userId: 'user-accountant',
      companyId: 'company-1',
      branchId: '11111111-1111-4111-8111-111111111111',
      roleCode: 'ACCOUNTANT',
      permissions: {}
    },
    body: {
      partnerId: '22222222-2222-4222-8222-222222222222',
      amount: 300,
      cashAccountCode: '1101',
      paymentDate: '2026-10-23',
      idempotencyKey: 'rcpt-partial-001',
      referenceNumber: 'REF-001',
      allocations: [{ invoiceId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', amount: 200 }]
    }
  };
  const res = createResponse();

  await createPartnerPayment(req, res);

  assert.equal(res.statusCode, 201);
  assert.equal(res.body.status, 'POSTED');
  assert.equal(res.body.direction, 'CUSTOMER_RECEIPT');
  assert.equal(res.body.amount, 300);
  assert.equal(res.body.allocationTotal, 200);
  assert.equal(res.body.unappliedAmount, 100);
  assert.equal(invoiceUpdates.length, 1);
  assert.equal(invoiceUpdates[0].status, 'PARTIAL');
  assert.equal(invoiceUpdates[0].invoiceId, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
  assert.equal(partnerBalanceUpdates.length, 1);
  assert.equal(partnerBalanceUpdates[0], -200);

  // Journal verification
  assert.equal(capturedJournalParams.lines.find(l => l.accountCode === '1101').debit, 300);
  assert.equal(capturedJournalParams.lines.find(l => l.accountCode === '1103').credit, 200);
  assert.equal(capturedJournalParams.lines.find(l => l.accountCode === '2205').credit, 100);
});

test('full invoice settlement correctly updates payment_status to PAID versus PARTIAL', async () => {
  let capturedJournalParams = null;
  const invoiceUpdates = [];
  const partnerBalanceUpdates = [];
  const allocatedMap = new Map();
  allocatedMap.set('11111111-aaaa-4aaa-8aaa-111111111111', 150);
  allocatedMap.set('22222222-bbbb-4bbb-8bbb-222222222222', 0);

  ledgerService.recordAndPostJournalEntry = async (_client, params) => {
    capturedJournalParams = params;
    return { journalEntryId: 'journal-rcpt-settle-1', entryNumber: params.entryNumber };
  };

  database.withTenantTransaction = async (_companyId, callback) => callback({
    async query(sql, params = []) {
      if (sql.includes('FROM branches WHERE id')) return { rows: [{ id: params[0] }], rowCount: 1 };
      if (sql.includes('pg_advisory_xact_lock')) return { rows: [], rowCount: 1 };
      if (sql.includes('FROM partner_payment_receipts r') && sql.includes('idempotency_key')) return { rows: [], rowCount: 0 };
      if (sql.includes('FROM partners') && sql.includes('FOR UPDATE')) {
        return { rows: [{ id: params[0], partner_type: 'CUSTOMER', name_ar: 'مؤسسة الرياض التجارية' }], rowCount: 1 };
      }
      if (sql.includes('FROM invoices') && sql.includes('FOR UPDATE')) {
        const invId = params[0];
        const isInv1 = invId === '11111111-aaaa-4aaa-8aaa-111111111111';
        return {
          rows: [{
            id: invId,
            invoice_number: isInv1 ? 'INV-001' : 'INV-002',
            invoice_type: 'SALES',
            payment_status: isInv1 ? 'PARTIAL' : 'CREDIT',
            total_amount: isInv1 ? '400.00' : '600.00'
          }],
          rowCount: 1
        };
      }
      if (sql.includes('INSERT INTO partner_payment_receipts')) return { rows: [{ id: 'rcpt-uuid-002' }], rowCount: 1 };
      if (sql.includes('INSERT INTO partner_payment_allocations')) {
        allocatedMap.set(params[2], (allocatedMap.get(params[2]) || 0) + Number(params[3]));
        return { rows: [{ id: 'alloc-uuid-002' }], rowCount: 1 };
      }
      if (sql.includes('FROM partner_payment_allocations a')) {
        const paid = allocatedMap.get(params[1]) || 0;
        return { rows: [{ amount_paid: String(paid) }], rowCount: 1 };
      }
      if (sql.includes('SELECT total_amount FROM invoices')) {
        const invId = params[0];
        return { rows: [{ total_amount: invId === '11111111-aaaa-4aaa-8aaa-111111111111' ? '400.00' : '600.00' }], rowCount: 1 };
      }
      if (sql.includes('UPDATE invoices SET payment_status')) {
        invoiceUpdates.push({ status: params[0], invoiceId: params[1] });
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes('UPDATE partners SET current_balance')) {
        partnerBalanceUpdates.push(params[0]);
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 1 };
    }
  });

  const createPartnerPayment = loadPartnerPaymentsController();

  const req = {
    user: {
      userId: 'user-accountant',
      companyId: 'company-1',
      branchId: '11111111-1111-4111-8111-111111111111',
      roleCode: 'ACCOUNTANT',
      permissions: {}
    },
    body: {
      partnerId: '22222222-2222-4222-8222-222222222222',
      amount: 550,
      cashAccountCode: '1102',
      paymentDate: '2026-10-23',
      idempotencyKey: 'rcpt-multi-settle-001',
      allocations: [
        { invoiceId: '11111111-aaaa-4aaa-8aaa-111111111111', amount: 250 },
        { invoiceId: '22222222-bbbb-4bbb-8bbb-222222222222', amount: 300 }
      ]
    }
  };
  const res = createResponse();

  await createPartnerPayment(req, res);

  assert.equal(res.statusCode, 201);
  assert.equal(res.body.allocationTotal, 550);
  assert.equal(res.body.unappliedAmount, 0);

  const inv1Update = invoiceUpdates.find(u => u.invoiceId === '11111111-aaaa-4aaa-8aaa-111111111111');
  const inv2Update = invoiceUpdates.find(u => u.invoiceId === '22222222-bbbb-4bbb-8bbb-222222222222');
  assert.equal(inv1Update.status, 'PAID');
  assert.equal(inv2Update.status, 'PARTIAL');
  assert.equal(partnerBalanceUpdates[0], -550);

  assert.equal(capturedJournalParams.lines.find(l => l.accountCode === '1102').debit, 550);
  assert.equal(capturedJournalParams.lines.find(l => l.accountCode === '1103').credit, 550);
  assert.equal(capturedJournalParams.lines.some(l => l.accountCode === '2205'), false);
});

test('unallocated customer receipt correctly posts entire amount to advance liability account 2205', async () => {
  let capturedJournalParams = null;
  const partnerBalanceUpdates = [];

  ledgerService.recordAndPostJournalEntry = async (_client, params) => {
    capturedJournalParams = params;
    return { journalEntryId: 'journal-advance-1', entryNumber: params.entryNumber };
  };

  database.withTenantTransaction = async (_companyId, callback) => callback({
    async query(sql, params = []) {
      if (sql.includes('FROM branches WHERE id')) return { rows: [{ id: params[0] }], rowCount: 1 };
      if (sql.includes('pg_advisory_xact_lock')) return { rows: [], rowCount: 1 };
      if (sql.includes('FROM partner_payment_receipts r') && sql.includes('idempotency_key')) return { rows: [], rowCount: 0 };
      if (sql.includes('FROM partners') && sql.includes('FOR UPDATE')) {
        return { rows: [{ id: params[0], partner_type: 'CUSTOMER', name_ar: 'عميل دفعات مقدمة' }], rowCount: 1 };
      }
      if (sql.includes('INSERT INTO partner_payment_receipts')) return { rows: [{ id: 'rcpt-uuid-003' }], rowCount: 1 };
      if (sql.includes('UPDATE partners SET current_balance')) {
        partnerBalanceUpdates.push(params[0]);
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 1 };
    }
  });

  const createPartnerPayment = loadPartnerPaymentsController();

  const req = {
    user: {
      userId: 'user-accountant',
      companyId: 'company-1',
      branchId: '11111111-1111-4111-8111-111111111111',
      roleCode: 'ACCOUNTANT',
      permissions: {}
    },
    body: {
      partnerId: '22222222-2222-4222-8222-222222222222',
      amount: 1000,
      cashAccountCode: '1101',
      paymentDate: '2026-10-23',
      idempotencyKey: 'rcpt-advance-only-001',
      allocations: []
    }
  };
  const res = createResponse();

  await createPartnerPayment(req, res);

  assert.equal(res.statusCode, 201);
  assert.equal(res.body.allocationTotal, 0);
  assert.equal(res.body.unappliedAmount, 1000);
  assert.equal(Math.abs(partnerBalanceUpdates[0]), 0);

  assert.equal(capturedJournalParams.lines.find(l => l.accountCode === '1101').debit, 1000);
  assert.equal(capturedJournalParams.lines.find(l => l.accountCode === '2205').credit, 1000);
  assert.equal(capturedJournalParams.lines.some(l => l.accountCode === '1103'), false);
});

test('supplier payment and prepayment treatment allocates AP and debits advance account 1205', async () => {
  let capturedJournalParams = null;
  const invoiceUpdates = [];
  const partnerBalanceUpdates = [];
  const allocatedMap = new Map();

  ledgerService.recordAndPostJournalEntry = async (_client, params) => {
    capturedJournalParams = params;
    return { journalEntryId: 'journal-supplier-pay-1', entryNumber: params.entryNumber };
  };

  database.withTenantTransaction = async (_companyId, callback) => callback({
    async query(sql, params = []) {
      if (sql.includes('FROM branches WHERE id')) return { rows: [{ id: params[0] }], rowCount: 1 };
      if (sql.includes('pg_advisory_xact_lock')) return { rows: [], rowCount: 1 };
      if (sql.includes('FROM partner_payment_receipts r') && sql.includes('idempotency_key')) return { rows: [], rowCount: 0 };
      if (sql.includes('FROM partners') && sql.includes('FOR UPDATE')) {
        return { rows: [{ id: params[0], partner_type: 'SUPPLIER', name_ar: 'شركة التوريدات الصناعية' }], rowCount: 1 };
      }
      if (sql.includes('FROM invoices') && sql.includes('FOR UPDATE')) {
        return {
          rows: [{
            id: params[0],
            invoice_number: 'PINV-2026-001',
            invoice_type: 'PURCHASE',
            payment_status: 'CREDIT',
            total_amount: '1000.00'
          }],
          rowCount: 1
        };
      }
      if (sql.includes('INSERT INTO partner_payment_receipts')) return { rows: [{ id: 'pay-uuid-001' }], rowCount: 1 };
      if (sql.includes('INSERT INTO partner_payment_allocations')) {
        allocatedMap.set(params[2], (allocatedMap.get(params[2]) || 0) + Number(params[3]));
        return { rows: [{ id: 'alloc-uuid-supp-1' }], rowCount: 1 };
      }
      if (sql.includes('FROM partner_payment_allocations a')) {
        const paid = allocatedMap.get(params[1]) || 0;
        return { rows: [{ amount_paid: String(paid) }], rowCount: 1 };
      }
      if (sql.includes('SELECT total_amount FROM invoices')) {
        return { rows: [{ total_amount: '1000.00' }], rowCount: 1 };
      }
      if (sql.includes('UPDATE invoices SET payment_status')) {
        invoiceUpdates.push({ status: params[0], invoiceId: params[1] });
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes('UPDATE partners SET current_balance')) {
        partnerBalanceUpdates.push(params[0]);
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 1 };
    }
  });

  const createPartnerPayment = loadPartnerPaymentsController();

  const req = {
    user: {
      userId: 'user-accountant',
      companyId: 'company-1',
      branchId: '11111111-1111-4111-8111-111111111111',
      roleCode: 'ACCOUNTANT',
      permissions: {}
    },
    body: {
      partnerId: '33333333-3333-4333-8333-333333333333',
      amount: 1500,
      cashAccountCode: '1102',
      paymentDate: '2026-10-23',
      idempotencyKey: 'pay-supp-prepay-001',
      referenceNumber: 'CHK-99182',
      allocations: [{ invoiceId: '44444444-4444-4444-8444-444444444444', amount: 1000 }]
    }
  };
  const res = createResponse();

  await createPartnerPayment(req, res);

  assert.equal(res.statusCode, 201);
  assert.equal(res.body.direction, 'SUPPLIER_PAYMENT');
  assert.equal(res.body.allocationTotal, 1000);
  assert.equal(res.body.unappliedAmount, 500);
  assert.equal(invoiceUpdates[0].status, 'PAID');
  assert.equal(partnerBalanceUpdates[0], -1000);

  assert.equal(capturedJournalParams.lines.find(l => l.accountCode === '2101').debit, 1000);
  assert.equal(capturedJournalParams.lines.find(l => l.accountCode === '1205').debit, 500);
  assert.equal(capturedJournalParams.lines.find(l => l.accountCode === '1102').credit, 1500);
});

test('paying a supplier invoice decreases outstanding supplier balance by the allocated amount', async () => {
  let capturedJournalParams = null;
  const partnerBalanceUpdates = [];
  const allocatedMap = new Map();

  ledgerService.recordAndPostJournalEntry = async (_client, params) => {
    capturedJournalParams = params;
    return { journalEntryId: 'je-supp-alloc-1', entryNumber: params.entryNumber };
  };

  database.withTenantTransaction = async (_companyId, callback) => callback({
    async query(sql, params = []) {
      if (sql.includes('FROM branches WHERE id')) return { rows: [{ id: params[0] }], rowCount: 1 };
      if (sql.includes('pg_advisory_xact_lock')) return { rows: [], rowCount: 1 };
      if (sql.includes('FROM partner_payment_receipts r') && sql.includes('idempotency_key')) return { rows: [], rowCount: 0 };
      if (sql.includes('FROM partners') && sql.includes('FOR UPDATE')) {
        return { rows: [{ id: params[0], partner_type: 'SUPPLIER', name_ar: 'شركة النيل للكيماويات', current_balance: '1200.00' }], rowCount: 1 };
      }
      if (sql.includes('FROM invoices') && sql.includes('FOR UPDATE')) {
        return {
          rows: [{
            id: params[0],
            invoice_number: 'PINV-2026-101',
            invoice_type: 'PURCHASE',
            payment_status: 'CREDIT',
            total_amount: '1200.00'
          }],
          rowCount: 1
        };
      }
      if (sql.includes('INSERT INTO partner_payment_receipts')) return { rows: [{ id: 'pay-uuid-test1' }], rowCount: 1 };
      if (sql.includes('INSERT INTO partner_payment_allocations')) {
        allocatedMap.set(params[2], (allocatedMap.get(params[2]) || 0) + Number(params[3]));
        return { rows: [{ id: 'alloc-uuid-1' }], rowCount: 1 };
      }
      if (sql.includes('FROM partner_payment_allocations a')) {
        const paid = allocatedMap.get(params[1]) || 0;
        return { rows: [{ amount_paid: String(paid) }], rowCount: 1 };
      }
      if (sql.includes('SELECT total_amount FROM invoices')) {
        return { rows: [{ total_amount: '1200.00' }], rowCount: 1 };
      }
      if (sql.includes('UPDATE invoices SET payment_status')) {
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes('UPDATE partners SET current_balance')) {
        partnerBalanceUpdates.push(params[0]);
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 1 };
    }
  });

  const createPartnerPayment = loadPartnerPaymentsController();
  const req = {
    user: {
      userId: 'user-accountant',
      companyId: 'company-1',
      branchId: '11111111-1111-4111-8111-111111111111',
      roleCode: 'ACCOUNTANT',
      permissions: {}
    },
    body: {
      partnerId: '33333333-3333-4333-8333-333333333333',
      amount: 1200,
      cashAccountCode: '1102',
      paymentDate: '2026-10-23',
      idempotencyKey: 'pay-supp-balance-decrease-001',
      allocations: [{ invoiceId: '55555555-5555-4555-8555-555555555555', amount: 1200 }]
    }
  };
  const res = createResponse();

  await createPartnerPayment(req, res);

  assert.equal(res.statusCode, 201);
  assert.equal(res.body.allocationTotal, 1200);
  assert.equal(partnerBalanceUpdates[0], -1200, 'Supplier balance delta must be negative to reduce outstanding AP');
  assert.equal(capturedJournalParams.lines.find(l => l.accountCode === '2101').debit, 1200);
  assert.equal(capturedJournalParams.lines.find(l => l.accountCode === '1102').credit, 1200);
});

test('unallocated supplier prepayment posted to account 1205 does not incorrectly reduce the outstanding AP balance', async () => {
  let capturedJournalParams = null;
  const partnerBalanceUpdates = [];

  ledgerService.recordAndPostJournalEntry = async (_client, params) => {
    capturedJournalParams = params;
    return { journalEntryId: 'je-supp-adv-1', entryNumber: params.entryNumber };
  };

  database.withTenantTransaction = async (_companyId, callback) => callback({
    async query(sql, params = []) {
      if (sql.includes('FROM branches WHERE id')) return { rows: [{ id: params[0] }], rowCount: 1 };
      if (sql.includes('pg_advisory_xact_lock')) return { rows: [], rowCount: 1 };
      if (sql.includes('FROM partner_payment_receipts r') && sql.includes('idempotency_key')) return { rows: [], rowCount: 0 };
      if (sql.includes('FROM partners') && sql.includes('FOR UPDATE')) {
        return { rows: [{ id: params[0], partner_type: 'SUPPLIER', name_ar: 'مورد سلف مقدمة', current_balance: '2500.00' }], rowCount: 1 };
      }
      if (sql.includes('INSERT INTO partner_payment_receipts')) return { rows: [{ id: 'pay-uuid-test2' }], rowCount: 1 };
      if (sql.includes('UPDATE partners SET current_balance')) {
        partnerBalanceUpdates.push(params[0]);
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 1 };
    }
  });

  const createPartnerPayment = loadPartnerPaymentsController();
  const req = {
    user: {
      userId: 'user-accountant',
      companyId: 'company-1',
      branchId: '11111111-1111-4111-8111-111111111111',
      roleCode: 'ACCOUNTANT',
      permissions: {}
    },
    body: {
      partnerId: '33333333-3333-4333-8333-333333333333',
      amount: 800,
      cashAccountCode: '1101',
      paymentDate: '2026-10-23',
      idempotencyKey: 'pay-supp-pure-advance-001',
      allocations: []
    }
  };
  const res = createResponse();

  await createPartnerPayment(req, res);

  assert.equal(res.statusCode, 201);
  assert.equal(res.body.allocationTotal, 0);
  assert.equal(res.body.unappliedAmount, 800);
  assert.equal(Math.abs(partnerBalanceUpdates[0]), 0, 'Unallocated advance must not change outstanding AP balance');
  assert.equal(capturedJournalParams.lines.find(l => l.accountCode === '1205').debit, 800, 'Supplier advance asset 1205 must be debited');
  assert.equal(capturedJournalParams.lines.some(l => l.accountCode === '2101'), false, 'Account 2101 must not be affected by unallocated advance');
});

test('partial supplier payment leaves the correct remaining balance', async () => {
  let capturedJournalParams = null;
  const invoiceUpdates = [];
  const partnerBalanceUpdates = [];
  const allocatedMap = new Map();

  ledgerService.recordAndPostJournalEntry = async (_client, params) => {
    capturedJournalParams = params;
    return { journalEntryId: 'je-supp-partial-1', entryNumber: params.entryNumber };
  };

  database.withTenantTransaction = async (_companyId, callback) => callback({
    async query(sql, params = []) {
      if (sql.includes('FROM branches WHERE id')) return { rows: [{ id: params[0] }], rowCount: 1 };
      if (sql.includes('pg_advisory_xact_lock')) return { rows: [], rowCount: 1 };
      if (sql.includes('FROM partner_payment_receipts r') && sql.includes('idempotency_key')) return { rows: [], rowCount: 0 };
      if (sql.includes('FROM partners') && sql.includes('FOR UPDATE')) {
        return { rows: [{ id: params[0], partner_type: 'SUPPLIER', name_ar: 'شركة المعدات الدقيقة', current_balance: '1000.00' }], rowCount: 1 };
      }
      if (sql.includes('FROM invoices') && sql.includes('FOR UPDATE')) {
        return {
          rows: [{
            id: params[0],
            invoice_number: 'PINV-2026-PART',
            invoice_type: 'PURCHASE',
            payment_status: 'CREDIT',
            total_amount: '1000.00'
          }],
          rowCount: 1
        };
      }
      if (sql.includes('INSERT INTO partner_payment_receipts')) return { rows: [{ id: 'pay-uuid-test3' }], rowCount: 1 };
      if (sql.includes('INSERT INTO partner_payment_allocations')) {
        allocatedMap.set(params[2], (allocatedMap.get(params[2]) || 0) + Number(params[3]));
        return { rows: [{ id: 'alloc-uuid-part-1' }], rowCount: 1 };
      }
      if (sql.includes('FROM partner_payment_allocations a')) {
        const paid = allocatedMap.get(params[1]) || 0;
        return { rows: [{ amount_paid: String(paid) }], rowCount: 1 };
      }
      if (sql.includes('SELECT total_amount FROM invoices')) {
        return { rows: [{ total_amount: '1000.00' }], rowCount: 1 };
      }
      if (sql.includes('UPDATE invoices SET payment_status')) {
        invoiceUpdates.push({ status: params[0], invoiceId: params[1] });
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes('UPDATE partners SET current_balance')) {
        partnerBalanceUpdates.push(params[0]);
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 1 };
    }
  });

  const createPartnerPayment = loadPartnerPaymentsController();
  const initialSupplierBalance = 1000.00;
  const req = {
    user: {
      userId: 'user-accountant',
      companyId: 'company-1',
      branchId: '11111111-1111-4111-8111-111111111111',
      roleCode: 'ACCOUNTANT',
      permissions: {}
    },
    body: {
      partnerId: '33333333-3333-4333-8333-333333333333',
      amount: 400,
      cashAccountCode: '1101',
      paymentDate: '2026-10-23',
      idempotencyKey: 'pay-supp-part-balance-001',
      allocations: [{ invoiceId: '66666666-6666-4666-8666-666666666666', amount: 400 }]
    }
  };
  const res = createResponse();

  await createPartnerPayment(req, res);

  assert.equal(res.statusCode, 201);
  assert.equal(res.body.allocationTotal, 400);
  assert.equal(invoiceUpdates[0].status, 'PARTIAL');
  assert.equal(partnerBalanceUpdates[0], -400, 'Partial payment must reduce supplier balance by allocated amount');

  const simulatedRemainingBalance = initialSupplierBalance + partnerBalanceUpdates[0];
  assert.equal(simulatedRemainingBalance, 600.00, 'Remaining supplier balance must be exactly 600.00 after partial 400.00 payment');
  assert.equal(capturedJournalParams.lines.find(l => l.accountCode === '2101').debit, 400);
});

test('a fully settled invoice leaves the expected outstanding supplier balance', async () => {
  let capturedJournalParams = null;
  const invoiceUpdates = [];
  const partnerBalanceUpdates = [];
  const allocatedMap = new Map();
  allocatedMap.set('77777777-7777-4777-8777-777777777777', 400);

  ledgerService.recordAndPostJournalEntry = async (_client, params) => {
    capturedJournalParams = params;
    return { journalEntryId: 'je-supp-settle-1', entryNumber: params.entryNumber };
  };

  database.withTenantTransaction = async (_companyId, callback) => callback({
    async query(sql, params = []) {
      if (sql.includes('FROM branches WHERE id')) return { rows: [{ id: params[0] }], rowCount: 1 };
      if (sql.includes('pg_advisory_xact_lock')) return { rows: [], rowCount: 1 };
      if (sql.includes('FROM partner_payment_receipts r') && sql.includes('idempotency_key')) return { rows: [], rowCount: 0 };
      if (sql.includes('FROM partners') && sql.includes('FOR UPDATE')) {
        return { rows: [{ id: params[0], partner_type: 'SUPPLIER', name_ar: 'مورد التسوية النهائية', current_balance: '600.00' }], rowCount: 1 };
      }
      if (sql.includes('FROM invoices') && sql.includes('FOR UPDATE')) {
        return {
          rows: [{
            id: params[0],
            invoice_number: 'PINV-2026-SETTLE',
            invoice_type: 'PURCHASE',
            payment_status: 'PARTIAL',
            total_amount: '1000.00'
          }],
          rowCount: 1
        };
      }
      if (sql.includes('INSERT INTO partner_payment_receipts')) return { rows: [{ id: 'pay-uuid-test4' }], rowCount: 1 };
      if (sql.includes('INSERT INTO partner_payment_allocations')) {
        allocatedMap.set(params[2], (allocatedMap.get(params[2]) || 0) + Number(params[3]));
        return { rows: [{ id: 'alloc-uuid-settle-1' }], rowCount: 1 };
      }
      if (sql.includes('FROM partner_payment_allocations a')) {
        const paid = allocatedMap.get(params[1]) || 0;
        return { rows: [{ amount_paid: String(paid) }], rowCount: 1 };
      }
      if (sql.includes('SELECT total_amount FROM invoices')) {
        return { rows: [{ total_amount: '1000.00' }], rowCount: 1 };
      }
      if (sql.includes('UPDATE invoices SET payment_status')) {
        invoiceUpdates.push({ status: params[0], invoiceId: params[1] });
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes('UPDATE partners SET current_balance')) {
        partnerBalanceUpdates.push(params[0]);
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 1 };
    }
  });

  const createPartnerPayment = loadPartnerPaymentsController();
  const priorSupplierBalance = 600.00;
  const req = {
    user: {
      userId: 'user-accountant',
      companyId: 'company-1',
      branchId: '11111111-1111-4111-8111-111111111111',
      roleCode: 'ACCOUNTANT',
      permissions: {}
    },
    body: {
      partnerId: '33333333-3333-4333-8333-333333333333',
      amount: 600,
      cashAccountCode: '1102',
      paymentDate: '2026-10-23',
      idempotencyKey: 'pay-supp-settle-balance-001',
      allocations: [{ invoiceId: '77777777-7777-4777-8777-777777777777', amount: 600 }]
    }
  };
  const res = createResponse();

  await createPartnerPayment(req, res);

  assert.equal(res.statusCode, 201);
  assert.equal(res.body.allocationTotal, 600);
  assert.equal(invoiceUpdates[0].status, 'PAID', 'Invoice must transition to PAID upon complete settlement');
  assert.equal(partnerBalanceUpdates[0], -600, 'Final settlement must reduce supplier balance by remaining 600.00');

  const simulatedFinalBalance = priorSupplierBalance + partnerBalanceUpdates[0];
  assert.equal(simulatedFinalBalance, 0.00, 'Supplier balance must be fully settled at 0.00');
  assert.equal(capturedJournalParams.lines.find(l => l.accountCode === '2101').debit, 600);
  assert.equal(capturedJournalParams.lines.find(l => l.accountCode === '1102').credit, 600);
});

test('partner payment idempotency replays identical request and rejects conflicting key reuse', async () => {
  let journalPostCount = 0;
  ledgerService.recordAndPostJournalEntry = async () => {
    journalPostCount += 1;
    return { journalEntryId: 'je-replay-1', entryNumber: 'JE-REPLAY-1' };
  };

  const branchId = '11111111-1111-4111-8111-111111111111';
  const partnerId = '22222222-2222-4222-8222-222222222222';
  const idempotencyKey = 'idemp-replay-key-001';

  const validPayload = {
    partnerId,
    branchId,
    amount: 300,
    cashAccountCode: '1101',
    paymentDate: '2026-10-23',
    referenceNumber: 'REF-IDEMP',
    note: 'سداد تجريبي',
    allocations: []
  };
  const matchingPayloadHash = crypto.createHash('sha256').update(JSON.stringify(validPayload)).digest('hex');

  let existingReceiptRecord = {
    id: 'rcpt-existing-uuid-1',
    receipt_number: 'RCPT-PREV-001',
    amount: '300.00',
    payload_hash: matchingPayloadHash,
    entry_number: 'JE-RCPT-PREV-001'
  };

  database.withTenantTransaction = async (_companyId, callback) => callback({
    async query(sql, params = []) {
      if (sql.includes('FROM branches WHERE id')) return { rows: [{ id: params[0] }], rowCount: 1 };
      if (sql.includes('pg_advisory_xact_lock')) return { rows: [], rowCount: 1 };
      if (sql.includes('FROM partner_payment_receipts r') && sql.includes('idempotency_key')) {
        return { rows: existingReceiptRecord ? [existingReceiptRecord] : [], rowCount: existingReceiptRecord ? 1 : 0 };
      }
      return { rows: [], rowCount: 1 };
    }
  });

  const createPartnerPayment = loadPartnerPaymentsController();

  const req = {
    user: {
      userId: 'user-accountant',
      companyId: 'company-1',
      branchId,
      roleCode: 'ACCOUNTANT',
      permissions: {}
    },
    body: {
      partnerId,
      amount: 300,
      cashAccountCode: '1101',
      paymentDate: '2026-10-23',
      idempotencyKey,
      referenceNumber: 'REF-IDEMP',
      note: 'سداد تجريبي',
      allocations: []
    }
  };
  const replayRes = createResponse();

  // Part A: Identical Replay returns 200 DUPLICATE without duplicate posting
  await createPartnerPayment(req, replayRes);

  assert.equal(replayRes.statusCode, 200);
  assert.equal(replayRes.body.status, 'DUPLICATE');
  assert.equal(replayRes.body.receiptId, 'rcpt-existing-uuid-1');
  assert.equal(replayRes.body.receiptNumber, 'RCPT-PREV-001');
  assert.equal(replayRes.body.amount, 300);
  assert.equal(replayRes.body.journalEntry.entryNumber, 'JE-RCPT-PREV-001');
  assert.equal(journalPostCount, 0);

  // Part B: Conflicting Replay with different payload under same key returns 409
  existingReceiptRecord = {
    id: 'rcpt-existing-uuid-1',
    receipt_number: 'RCPT-PREV-001',
    amount: '300.00',
    payload_hash: 'different-hash-from-different-payload',
    entry_number: 'JE-RCPT-PREV-001'
  };
  const conflictRes = createResponse();
  await createPartnerPayment(req, conflictRes);

  assert.equal(conflictRes.statusCode, 409);
  assert.match(conflictRes.body.error, /IDEMPOTENCY_KEY_REUSED/);
  assert.equal(journalPostCount, 0);
});

test('payment allocation exceeding remaining invoice balance is rejected with 422', async () => {
  let journalPostCount = 0;
  ledgerService.recordAndPostJournalEntry = async () => {
    journalPostCount += 1;
    return { journalEntryId: 'je-1', entryNumber: 'JE-1' };
  };

  database.withTenantTransaction = async (_companyId, callback) => callback({
    async query(sql, params = []) {
      if (sql.includes('FROM branches WHERE id')) return { rows: [{ id: params[0] }], rowCount: 1 };
      if (sql.includes('pg_advisory_xact_lock')) return { rows: [], rowCount: 1 };
      if (sql.includes('FROM partner_payment_receipts r') && sql.includes('idempotency_key')) return { rows: [], rowCount: 0 };
      if (sql.includes('FROM partners') && sql.includes('FOR UPDATE')) {
        return { rows: [{ id: params[0], partner_type: 'CUSTOMER', name_ar: 'عميل اختبار الرصيد' }], rowCount: 1 };
      }
      if (sql.includes('FROM invoices') && sql.includes('FOR UPDATE')) {
        return {
          rows: [{
            id: params[0],
            invoice_number: 'INV-OVER-001',
            invoice_type: 'SALES',
            payment_status: 'PARTIAL',
            total_amount: '500.00'
          }],
          rowCount: 1
        };
      }
      if (sql.includes('FROM partner_payment_allocations a')) {
        return { rows: [{ amount_paid: '350.00' }], rowCount: 1 };
      }
      return { rows: [], rowCount: 1 };
    }
  });

  const createPartnerPayment = loadPartnerPaymentsController();

  const req = {
    user: {
      userId: 'user-accountant',
      companyId: 'company-1',
      branchId: '11111111-1111-4111-8111-111111111111',
      roleCode: 'ACCOUNTANT',
      permissions: {}
    },
    body: {
      partnerId: '22222222-2222-4222-8222-222222222222',
      amount: 200,
      cashAccountCode: '1101',
      paymentDate: '2026-10-23',
      idempotencyKey: 'rcpt-over-alloc-001',
      allocations: [{ invoiceId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', amount: 200 }]
    }
  };
  const res = createResponse();

  await createPartnerPayment(req, res);

  assert.equal(res.statusCode, 422);
  assert.match(res.body.error, /ALLOCATION_EXCEEDS_BALANCE/);
  assert.match(res.body.error, /150/);
  assert.equal(journalPostCount, 0);
});

test('database or journal-posting failure aborts transaction and leaves no partial state', async () => {
  ledgerService.recordAndPostJournalEntry = async () => {
    throw new Error('UNBALANCED_JOURNAL: إجمالي المدين لا يساوي إجمالي الدائن.');
  };

  database.withTenantTransaction = async (_companyId, callback) => callback({
    async query(sql, params = []) {
      if (sql.includes('FROM branches WHERE id')) return { rows: [{ id: params[0] }], rowCount: 1 };
      if (sql.includes('pg_advisory_xact_lock')) return { rows: [], rowCount: 1 };
      if (sql.includes('FROM partner_payment_receipts r') && sql.includes('idempotency_key')) return { rows: [], rowCount: 0 };
      if (sql.includes('FROM partners') && sql.includes('FOR UPDATE')) {
        return { rows: [{ id: params[0], partner_type: 'CUSTOMER', name_ar: 'عميل اختبار التراجع' }], rowCount: 1 };
      }
      if (sql.includes('FROM invoices') && sql.includes('FOR UPDATE')) {
        return {
          rows: [{
            id: params[0],
            invoice_number: 'INV-FAIL-001',
            invoice_type: 'SALES',
            payment_status: 'CREDIT',
            total_amount: '500.00'
          }],
          rowCount: 1
        };
      }
      if (sql.includes('FROM partner_payment_allocations a')) {
        return { rows: [{ amount_paid: '0.00' }], rowCount: 1 };
      }
      return { rows: [], rowCount: 1 };
    }
  });

  const createPartnerPayment = loadPartnerPaymentsController();

  const req = {
    user: {
      userId: 'user-accountant',
      companyId: 'company-1',
      branchId: '11111111-1111-4111-8111-111111111111',
      roleCode: 'ACCOUNTANT',
      permissions: {}
    },
    body: {
      partnerId: '22222222-2222-4222-8222-222222222222',
      amount: 200,
      cashAccountCode: '1101',
      paymentDate: '2026-10-23',
      idempotencyKey: 'rcpt-fail-tx-001',
      allocations: [{ invoiceId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', amount: 200 }]
    }
  };
  const res = createResponse();

  await createPartnerPayment(req, res);

  assert.equal(res.statusCode, 422);
  assert.match(res.body.error, /UNBALANCED_JOURNAL/);
  assert.equal(res.body.status, undefined);
  assert.equal(res.body.receiptId, undefined);
});

test('partner payment rejects invalid allocation totals, invalid cash accounts, and dates before starting transaction', async () => {
  let transactionCalled = false;
  database.withTenantTransaction = async () => {
    transactionCalled = true;
    throw new Error('should not start transaction for invalid inputs');
  };

  const createPartnerPayment = loadPartnerPaymentsController();

  const baseReq = {
    user: {
      userId: 'user-accountant',
      companyId: 'company-1',
      branchId: '11111111-1111-4111-8111-111111111111',
      roleCode: 'ACCOUNTANT',
      permissions: {}
    },
    body: {
      partnerId: '22222222-2222-4222-8222-222222222222',
      amount: 100,
      cashAccountCode: '1101',
      paymentDate: '2026-10-23',
      idempotencyKey: 'rcpt-val-001',
      allocations: [{ invoiceId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', amount: 150 }]
    }
  };

  // Case 1: Allocations exceed payment amount
  const res1 = createResponse();
  await createPartnerPayment(baseReq, res1);
  assert.equal(res1.statusCode, 400);
  assert.match(res1.body.error, /إجمالي تخصيص الفواتير لا يجوز أن يتجاوز مبلغ السند/);
  assert.equal(transactionCalled, false);

  // Case 2: Invalid cash account
  baseReq.body.allocations = [];
  baseReq.body.cashAccountCode = '9999';
  const res2 = createResponse();
  await createPartnerPayment(baseReq, res2);
  assert.equal(res2.statusCode, 400);
  assert.match(res2.body.error, /1101 أو 1102/);
  assert.equal(transactionCalled, false);

  // Case 3: Invalid payment date
  baseReq.body.cashAccountCode = '1101';
  baseReq.body.paymentDate = 'invalid-date';
  const res3 = createResponse();
  await createPartnerPayment(baseReq, res3);
  assert.equal(res3.statusCode, 400);
  assert.match(res3.body.error, /تاريخ السند غير صالح/);
  assert.equal(transactionCalled, false);
});

test('partner payment authorization: sales-only user cannot execute supplier disbursement (rejected with 403 before journal/receipt creation)', async () => {
  let journalPosted = false;
  let receiptCreated = false;
  let allocationCreated = false;
  let partnerBalanceUpdated = false;

  ledgerService.recordAndPostJournalEntry = async () => {
    journalPosted = true;
    return { journalEntryId: 'je-unauth-1', entryNumber: 'JE-UNAUTH-1' };
  };

  database.withTenantTransaction = async (_companyId, callback) => callback({
    async query(sql, params = []) {
      if (sql.includes('FROM branches WHERE id')) return { rows: [{ id: params[0] }], rowCount: 1 };
      if (sql.includes('pg_advisory_xact_lock')) return { rows: [], rowCount: 1 };
      if (sql.includes('FROM partner_payment_receipts r') && sql.includes('idempotency_key')) return { rows: [], rowCount: 0 };
      if (sql.includes('FROM partners') && sql.includes('FOR UPDATE')) {
        return { rows: [{ id: params[0], partner_type: 'SUPPLIER', name_ar: 'شركة المورد المعتمد' }], rowCount: 1 };
      }
      if (sql.includes('INSERT INTO partner_payment_receipts')) {
        receiptCreated = true;
        return { rows: [{ id: 'rcpt-unauth-1' }], rowCount: 1 };
      }
      if (sql.includes('INSERT INTO partner_payment_allocations')) {
        allocationCreated = true;
        return { rows: [{ id: 'alloc-unauth-1' }], rowCount: 1 };
      }
      if (sql.includes('UPDATE partners SET current_balance')) {
        partnerBalanceUpdated = true;
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 1 };
    }
  });

  const createPartnerPayment = loadPartnerPaymentsController();

  // User has sales:post permission alone; has NO accounting or treasury post permission
  const req = {
    user: {
      userId: 'user-sales-only-001',
      companyId: 'company-1',
      branchId: '11111111-1111-4111-8111-111111111111',
      roleCode: 'VIEWER',
      permissions: {
        sales: ['view', 'create', 'post']
      }
    },
    body: {
      partnerId: '33333333-3333-4333-8333-333333333333',
      amount: 500,
      cashAccountCode: '1101',
      paymentDate: '2026-10-23',
      idempotencyKey: 'sales-disburse-attempt-001',
      allocations: []
    }
  };
  const res = createResponse();

  await createPartnerPayment(req, res);

  assert.equal(res.statusCode, 403);
  assert.match(res.body.error, /صرف وسداد دفعات الموردين|المحاسبة|الخزينة/);
  assert.equal(journalPosted, false, 'Journal entry must not be posted for unauthorized supplier payment');
  assert.equal(receiptCreated, false, 'Receipt must not be created for unauthorized supplier payment');
  assert.equal(allocationCreated, false, 'Allocations must not be created for unauthorized supplier payment');
  assert.equal(partnerBalanceUpdated, false, 'Partner balance must not be updated for unauthorized supplier payment');
});

test('partner payment authorization: properly authorized finance/treasury users can execute supplier payments', async () => {
  let capturedJournalParams = null;

  ledgerService.recordAndPostJournalEntry = async (_client, params) => {
    capturedJournalParams = params;
    return { journalEntryId: 'je-sup-ok-1', entryNumber: params.entryNumber };
  };

  database.withTenantTransaction = async (_companyId, callback) => callback({
    async query(sql, params = []) {
      if (sql.includes('FROM branches WHERE id')) return { rows: [{ id: params[0] }], rowCount: 1 };
      if (sql.includes('pg_advisory_xact_lock')) return { rows: [], rowCount: 1 };
      if (sql.includes('FROM partner_payment_receipts r') && sql.includes('idempotency_key')) return { rows: [], rowCount: 0 };
      if (sql.includes('FROM partners') && sql.includes('FOR UPDATE')) {
        return { rows: [{ id: params[0], partner_type: 'SUPPLIER', name_ar: 'المورد التقني المعتمد' }], rowCount: 1 };
      }
      if (sql.includes('INSERT INTO partner_payment_receipts')) return { rows: [{ id: 'rcpt-sup-1' }], rowCount: 1 };
      if (sql.includes('UPDATE partners SET current_balance')) return { rows: [], rowCount: 1 };
      if (sql.includes('INSERT INTO audit_logs')) return { rows: [], rowCount: 1 };
      return { rows: [], rowCount: 1 };
    }
  });

  const createPartnerPayment = loadPartnerPaymentsController();

  // 1. Finance user with accounting:post permission
  const financeReq = {
    user: {
      userId: 'user-finance-ap-001',
      companyId: 'company-1',
      branchId: '11111111-1111-4111-8111-111111111111',
      roleCode: 'ACCOUNTANT',
      permissions: { accounting: ['post'] }
    },
    body: {
      partnerId: '33333333-3333-4333-8333-333333333333',
      amount: 400,
      cashAccountCode: '1102',
      paymentDate: '2026-10-23',
      idempotencyKey: 'sup-pay-finance-001',
      allocations: []
    }
  };
  const financeRes = createResponse();
  await createPartnerPayment(financeReq, financeRes);
  assert.equal(financeRes.statusCode, 201);
  assert.equal(financeRes.body.status, 'POSTED');
  assert.equal(financeRes.body.direction, 'SUPPLIER_PAYMENT');
  assert.equal(capturedJournalParams.lines.find(l => l.accountCode === '1205').debit, 400);

  // 2. Treasury user with treasury:post permission
  const treasuryReq = {
    user: {
      userId: 'user-treasury-001',
      companyId: 'company-1',
      branchId: '11111111-1111-4111-8111-111111111111',
      roleCode: 'ACCOUNTANT',
      permissions: { treasury: ['post'] }
    },
    body: {
      partnerId: '33333333-3333-4333-8333-333333333333',
      amount: 250,
      cashAccountCode: '1101',
      paymentDate: '2026-10-23',
      idempotencyKey: 'sup-pay-treasury-001',
      allocations: []
    }
  };
  const treasuryRes = createResponse();
  await createPartnerPayment(treasuryReq, treasuryRes);
  assert.equal(treasuryRes.statusCode, 201);
  assert.equal(treasuryRes.body.status, 'POSTED');
  assert.equal(treasuryRes.body.direction, 'SUPPLIER_PAYMENT');
});

test('partner payment authorization: legitimate customer receipts remain authorized for sales, accounting, and treasury', async () => {
  ledgerService.recordAndPostJournalEntry = async (_client, params) => {
    return { journalEntryId: 'je-cust-ok-1', entryNumber: params.entryNumber };
  };

  database.withTenantTransaction = async (_companyId, callback) => callback({
    async query(sql, params = []) {
      if (sql.includes('FROM branches WHERE id')) return { rows: [{ id: params[0] }], rowCount: 1 };
      if (sql.includes('pg_advisory_xact_lock')) return { rows: [], rowCount: 1 };
      if (sql.includes('FROM partner_payment_receipts r') && sql.includes('idempotency_key')) return { rows: [], rowCount: 0 };
      if (sql.includes('FROM partners') && sql.includes('FOR UPDATE')) {
        return { rows: [{ id: params[0], partner_type: 'CUSTOMER', name_ar: 'العميل التجاري المعتمد' }], rowCount: 1 };
      }
      if (sql.includes('INSERT INTO partner_payment_receipts')) return { rows: [{ id: 'rcpt-cust-1' }], rowCount: 1 };
      if (sql.includes('UPDATE partners SET current_balance')) return { rows: [], rowCount: 1 };
      if (sql.includes('INSERT INTO audit_logs')) return { rows: [], rowCount: 1 };
      return { rows: [], rowCount: 1 };
    }
  });

  const createPartnerPayment = loadPartnerPaymentsController();

  const testCases = [
    { label: 'sales:post', perms: { sales: ['post'] }, key: 'cust-rcpt-sales-001' },
    { label: 'accounting:post', perms: { accounting: ['post'] }, key: 'cust-rcpt-acct-001' },
    { label: 'treasury:post', perms: { treasury: ['post'] }, key: 'cust-rcpt-trsy-001' }
  ];

  for (const tc of testCases) {
    const req = {
      user: {
        userId: `user-${tc.label}`,
        companyId: 'company-1',
        branchId: '11111111-1111-4111-8111-111111111111',
        roleCode: 'VIEWER',
        permissions: tc.perms
      },
      body: {
        partnerId: '22222222-2222-4222-8222-222222222222',
        amount: 150,
        cashAccountCode: '1101',
        paymentDate: '2026-10-23',
        idempotencyKey: tc.key,
        allocations: []
      }
    };
    const res = createResponse();
    await createPartnerPayment(req, res);
    assert.equal(res.statusCode, 201, `Failed for ${tc.label}: ${JSON.stringify(res.body)}`);
    assert.equal(res.body.status, 'POSTED');
    assert.equal(res.body.direction, 'CUSTOMER_RECEIPT');
  }
});

test('partner payment authorization: unauthorized users without post permission are rejected with 403 before DB mutations', async () => {
  let transactionCalled = false;
  database.withTenantTransaction = async () => {
    transactionCalled = true;
    throw new Error('Transaction must not be called for unauthorized users');
  };

  const createPartnerPayment = loadPartnerPaymentsController();

  const unauthorizedUsers = [
    { label: 'view-only sales', user: { userId: 'u-1', companyId: 'company-1', branchId: '11111111-1111-4111-8111-111111111111', roleCode: 'VIEWER', permissions: { sales: ['view'] } } },
    { label: 'inventory manager', user: { userId: 'u-2', companyId: 'company-1', branchId: '11111111-1111-4111-8111-111111111111', roleCode: 'INVENTORY_MGR', permissions: { inventory: ['view', 'edit'] } } },
    { label: 'viewer with no permissions', user: { userId: 'u-3', companyId: 'company-1', branchId: '11111111-1111-4111-8111-111111111111', roleCode: 'VIEWER', permissions: {} } }
  ];

  for (const tc of unauthorizedUsers) {
    const req = {
      user: tc.user,
      body: {
        partnerId: '22222222-2222-4222-8222-222222222222',
        amount: 100,
        cashAccountCode: '1101',
        paymentDate: '2026-10-23',
        idempotencyKey: `unauth-${tc.label}-001`,
        allocations: []
      }
    };
    const res = createResponse();
    await createPartnerPayment(req, res);
    assert.equal(res.statusCode, 403, `Failed to reject ${tc.label}`);
    assert.match(res.body.error, /صلاحية|RBAC/);
    assert.equal(transactionCalled, false, `Transaction was called for ${tc.label}`);
  }
});

test('requirePartnerPaymentPermission middleware enforces route-level access and branch isolation', async () => {
  const { requirePartnerPaymentPermission } = require('../dist/middleware/rbac');

  const createMiddlewareReq = (user, body = {}) => ({
    user,
    body,
    query: {}
  });

  // 1. Unauthenticated request -> 401
  const unauthRes = createResponse();
  let calledNext = false;
  requirePartnerPaymentPermission(createMiddlewareReq(null), unauthRes, () => { calledNext = true; });
  assert.equal(unauthRes.statusCode, 401);
  assert.equal(calledNext, false);

  // 2. Branch isolation mismatch -> 403
  const branchMismatchRes = createResponse();
  calledNext = false;
  requirePartnerPaymentPermission(
    createMiddlewareReq(
      { userId: 'u-1', companyId: 'c-1', branchId: '11111111-1111-4111-8111-111111111111', roleCode: 'ACCOUNTANT', permissions: { accounting: ['post'] } },
      { branchId: '22222222-2222-4222-8222-222222222222' }
    ),
    branchMismatchRes,
    () => { calledNext = true; }
  );
  assert.equal(branchMismatchRes.statusCode, 403);
  assert.match(branchMismatchRes.body.error, /Branch Isolation/);
  assert.equal(calledNext, false);

  // 3. User with no post permission on sales/accounting/treasury -> 403
  const noPermRes = createResponse();
  calledNext = false;
  requirePartnerPaymentPermission(
    createMiddlewareReq({ userId: 'u-1', companyId: 'c-1', branchId: '11111111-1111-4111-8111-111111111111', roleCode: 'INVENTORY_MGR', permissions: { inventory: ['edit'] } }),
    noPermRes,
    () => { calledNext = true; }
  );
  assert.equal(noPermRes.statusCode, 403);
  assert.match(noPermRes.body.error, /RBAC/);
  assert.equal(calledNext, false);

  // 4. Sales user with sales:post -> next()
  calledNext = false;
  requirePartnerPaymentPermission(
    createMiddlewareReq({ userId: 'u-1', companyId: 'c-1', branchId: '11111111-1111-4111-8111-111111111111', roleCode: 'VIEWER', permissions: { sales: ['post'] } }),
    createResponse(),
    () => { calledNext = true; }
  );
  assert.equal(calledNext, true);

  // 5. Finance user with accounting:post -> next()
  calledNext = false;
  requirePartnerPaymentPermission(
    createMiddlewareReq({ userId: 'u-1', companyId: 'c-1', branchId: '11111111-1111-4111-8111-111111111111', roleCode: 'ACCOUNTANT', permissions: { accounting: ['post'] } }),
    createResponse(),
    () => { calledNext = true; }
  );
  assert.equal(calledNext, true);

  // 6. Treasury user with treasury:post -> next()
  calledNext = false;
  requirePartnerPaymentPermission(
    createMiddlewareReq({ userId: 'u-1', companyId: 'c-1', branchId: '11111111-1111-4111-8111-111111111111', roleCode: 'ACCOUNTANT', permissions: { treasury: ['post'] } }),
    createResponse(),
    () => { calledNext = true; }
  );
  assert.equal(calledNext, true);

  // 7. ADMIN -> next()
  calledNext = false;
  requirePartnerPaymentPermission(
    createMiddlewareReq({ userId: 'u-admin', companyId: 'c-1', branchId: null, roleCode: 'ADMIN', permissions: {} }),
    createResponse(),
    () => { calledNext = true; }
  );
  assert.equal(calledNext, true);
});

test('purchasing workflow multi-tenant security: scopeByCompany blocks spoofed companyId and controller enforces server-derived company', async () => {
  const { scopeByCompany } = require('../dist/middleware/rbac');

  const realCompanyId = '11111111-1111-1111-1111-111111111111';
  const attackerCompanyId = '99999999-9999-9999-9999-999999999999';
  const branchId = '22222222-2222-2222-2222-222222222201';
  const supplierId = '33333333-3333-3333-3333-333333333333';
  const productId = '44444444-4444-4444-4444-444444444444';

  let capturedCompanyIdInDb = null;
  database.withTenantTransaction = async (scopedCompanyId, callback) => {
    capturedCompanyIdInDb = scopedCompanyId;
    return callback({
      async query(sql, params = []) {
        if (sql.includes('FROM branches WHERE')) return { rows: [{ id: branchId }], rowCount: 1 };
        if (sql.includes('FROM partners')) return { rows: [{ id: supplierId }], rowCount: 1 };
        if (sql.includes('FROM products')) return { rows: [{ id: productId }], rowCount: 1 };
        if (sql.includes('FROM purchase_orders')) return { rows: [], rowCount: 0 };
        if (sql.includes('INSERT INTO purchase_orders')) {
          assert.equal(params[0], realCompanyId, 'Inserted company_id must match authenticated user, not client input');
          return { rows: [{ id: 'po-sec-id' }], rowCount: 1 };
        }
        return { rows: [], rowCount: 1 };
      }
    });
  };

  delete require.cache[purchasingControllerPath];
  const { createPurchaseOrder } = require(purchasingControllerPath);

  // 1. scopeByCompany blocks spoofed body companyId
  const spoofedReq1 = {
    user: { userId: 'u-1', companyId: realCompanyId, branchId, roleCode: 'ADMIN' },
    body: { companyId: attackerCompanyId },
    query: {}
  };
  const spoofedRes1 = createResponse();
  let calledNext1 = false;
  scopeByCompany(spoofedReq1, spoofedRes1, () => { calledNext1 = true; });
  assert.equal(calledNext1, false);
  assert.equal(spoofedRes1.statusCode, 403);
  assert.equal(spoofedRes1.body.code, 'CROSS_TENANT_ACCESS_DENIED');

  // 2. scopeByCompany blocks spoofed body company_id (snake_case)
  const spoofedReq2 = {
    user: { userId: 'u-1', companyId: realCompanyId, branchId, roleCode: 'ADMIN' },
    body: { company_id: attackerCompanyId },
    query: {}
  };
  const spoofedRes2 = createResponse();
  let calledNext2 = false;
  scopeByCompany(spoofedReq2, spoofedRes2, () => { calledNext2 = true; });
  assert.equal(calledNext2, false);
  assert.equal(spoofedRes2.statusCode, 403);
  assert.equal(spoofedRes2.body.code, 'CROSS_TENANT_ACCESS_DENIED');

  // 3. scopeByCompany blocks spoofed query companyId
  const spoofedReq3 = {
    user: { userId: 'u-1', companyId: realCompanyId, branchId, roleCode: 'ADMIN' },
    body: {},
    query: { companyId: attackerCompanyId }
  };
  const spoofedRes3 = createResponse();
  let calledNext3 = false;
  scopeByCompany(spoofedReq3, spoofedRes3, () => { calledNext3 = true; });
  assert.equal(calledNext3, false);
  assert.equal(spoofedRes3.statusCode, 403);
  assert.equal(spoofedRes3.body.code, 'CROSS_TENANT_ACCESS_DENIED');

  // 4. Valid request passes scopeByCompany and sets server-derived tenant properties
  const validReq = {
    user: { userId: 'u-1', companyId: realCompanyId, branchId, roleCode: 'ADMIN' },
    body: {
      orderNumber: 'PO-SEC-001',
      orderDate: '2026-10-24',
      branchId,
      supplierId,
      idempotencyKey: 'idemp-sec-001',
      lines: [{ productId, quantity: 1, unitCost: 100, taxRate: 14 }]
    },
    query: {}
  };
  const validRes = createResponse();
  let calledNext4 = false;
  scopeByCompany(validReq, validRes, () => { calledNext4 = true; });
  assert.equal(calledNext4, true);
  assert.equal(validReq.tenantCompanyId, realCompanyId);
  assert.equal(validReq.body.companyId, realCompanyId);
  assert.equal(validReq.body.company_id, realCompanyId);

  // 5. OrderSchema.strict() rejects unrecognized extraneous client keys
  const extraKeyReq = {
    user: { userId: 'u-1', companyId: realCompanyId, branchId, roleCode: 'ADMIN' },
    tenantCompanyId: realCompanyId,
    body: {
      orderNumber: 'PO-SEC-002',
      orderDate: '2026-10-24',
      branchId,
      supplierId,
      idempotencyKey: 'idemp-sec-002',
      lines: [{ productId, quantity: 1, unitCost: 100, taxRate: 14 }],
      malicious_admin_override: true,
      status: 'APPROVED'
    }
  };
  const extraKeyRes = createResponse();
  await createPurchaseOrder(extraKeyReq, extraKeyRes);
  assert.equal(extraKeyRes.statusCode, 400);
  assert.equal(extraKeyRes.body.code, 'VALIDATION_ERROR');
  assert.ok(extraKeyRes.body.error.includes('malicious_admin_override'));

  // 6. createPurchaseOrder uses server tenant company (realCompanyId), NOT client input
  const legitimateRes = createResponse();
  await createPurchaseOrder(validReq, legitimateRes);
  assert.equal(legitimateRes.statusCode, 202);
  assert.equal(capturedCompanyIdInDb, realCompanyId);
});

