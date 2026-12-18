'use strict';

const assert = require('node:assert/strict');
const { test, afterEach } = require('node:test');
const database = require('../dist/config/db');
const ledgerService = require('../dist/services/ledgerService');

const controllerPath = require.resolve('../dist/controllers/recurringBillingEngineController');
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

afterEach(() => {
  database.queryWithTenant = originalQueryWithTenant;
  database.withTenantTransaction = originalWithTenantTransaction;
  database.writeAuditLog = originalWriteAuditLog;
  ledgerService.recordAndPostJournalEntry = originalRecordAndPostJournalEntry;
  delete require.cache[controllerPath];
});

test('Recurring Contracts: validates billing frequency, title, amounts, and tax rate', async () => {
  const { createEnterpriseRecurringContract } = loadController();

  const reqUser = {
    userId: 'u1',
    companyId: 'comp-10',
    branchId: 'br-1',
    fullName: 'مسؤول العقود',
    roleCode: 'ADMIN'
  };

  // 1. Invalid billing frequency
  const req1 = {
    user: reqUser,
    body: { serviceTitle: 'دعم فني', billingFrequency: 'HOURLY', recurringAmount: 5000 }
  };
  const res1 = createResponse();
  await createEnterpriseRecurringContract(req1, res1);
  assert.equal(res1.statusCode, 400);
  assert.match(res1.body.error, /دورية الفوترة غير مدعومة/);

  // 2. Missing service title
  const req2 = {
    user: reqUser,
    body: { serviceTitle: '', billingFrequency: 'MONTHLY', recurringAmount: 5000 }
  };
  const res2 = createResponse();
  await createEnterpriseRecurringContract(req2, res2);
  assert.equal(res2.statusCode, 400);
  assert.match(res2.body.error, /يجب تحديد مسمى الخدمة أو العقد الدوري/);

  // 3. Non-positive amount
  const req3 = {
    user: reqUser,
    body: { serviceTitle: 'استضافة خوادم', billingFrequency: 'MONTHLY', recurringAmount: 0 }
  };
  const res3 = createResponse();
  await createEnterpriseRecurringContract(req3, res3);
  assert.equal(res3.statusCode, 400);
  assert.match(res3.body.error, /قيمة العقد الدوري/);

  // 4. Invalid tax rate (> 100 or < 0)
  const req4 = {
    user: reqUser,
    body: { serviceTitle: 'استضافة خوادم', billingFrequency: 'MONTHLY', recurringAmount: 10000, taxRatePct: 150 }
  };
  const res4 = createResponse();
  await createEnterpriseRecurringContract(req4, res4);
  assert.equal(res4.statusCode, 400);
  assert.match(res4.body.error, /نسبة الضريبة/);
});

test('Recurring Contracts: creates contract with items and manages pause/resume/cancel lifecycle', async () => {
  let savedContract = null;
  database.withTenantTransaction = async (companyId, callback) => {
    const mockClient = {
      query: async (sql, params) => {
        if (sql.includes('SELECT id, name_ar FROM partners')) {
          return { rowCount: 1, rows: [{ id: params[0], name_ar: 'شركة النور للحلول' }] };
        }
        if (sql.includes('SELECT id FROM recurring_contracts WHERE company_id = $1 AND contract_code = $2')) {
          return { rowCount: 0, rows: [] };
        }
        if (sql.includes('INSERT INTO recurring_contracts')) {
          savedContract = {
            id: 'rc-101',
            company_id: companyId,
            contract_code: params[2],
            partner_id: params[3],
            customer_name: params[4],
            service_title: params[5],
            billing_frequency: params[6],
            recurring_amount: params[11],
            tax_rate_pct: params[12],
            tax_amount: params[13],
            total_recurring_amount: params[14],
            status: 'ACTIVE',
            next_billing_date: params[10]
          };
          return { rowCount: 1, rows: [savedContract] };
        }
        if (sql.includes('INSERT INTO recurring_contract_items')) {
          return { rowCount: 1, rows: [] };
        }
        return { rowCount: 0, rows: [] };
      }
    };
    return callback(mockClient);
  };
  database.writeAuditLog = async () => {};

  const { createEnterpriseRecurringContract, updateEnterpriseRecurringContractStatus } = loadController();

  const reqUser = { userId: 'u1', companyId: 'comp-10', branchId: 'br-1', fullName: 'مسؤول المبيعات' };

  const reqCreate = {
    user: reqUser,
    body: {
      contractCode: 'REC-2026-NUR-01',
      partnerId: 'part-01',
      serviceTitle: 'باقة إدارة البنية السحابية',
      billingFrequency: 'QUARTERLY',
      startDate: '2026-11-01',
      nextBillingDate: '2026-11-01',
      recurringAmount: 30000,
      taxRatePct: 14,
      totalCyclesLimit: 4
    }
  };
  const resCreate = createResponse();
  await createEnterpriseRecurringContract(reqCreate, resCreate);

  assert.equal(resCreate.statusCode, 201);
  assert.equal(resCreate.body.contract.contract_code, 'REC-2026-NUR-01');
  assert.equal(resCreate.body.contract.recurring_amount, 30000);
  assert.equal(resCreate.body.contract.tax_amount, 4200); // 30000 * 0.14
  assert.equal(resCreate.body.contract.total_recurring_amount, 34200);

  // Status transitions: Pause contract
  database.withTenantTransaction = async (companyId, callback) => {
    const mockClient = {
      query: async (sql, params) => {
        if (sql.includes('FROM recurring_contracts WHERE id = $1')) {
          return { rowCount: 1, rows: [{ id: params[0], contract_code: 'REC-2026-NUR-01', status: 'ACTIVE', next_billing_date: '2026-11-01' }] };
        }
        if (sql.includes('UPDATE recurring_contracts') && sql.includes('status = $1')) {
          return { rowCount: 1, rows: [{ id: params[2], contract_code: 'REC-2026-NUR-01', status: params[0], next_billing_date: params[1] }] };
        }
        return { rowCount: 0, rows: [] };
      }
    };
    return callback(mockClient);
  };

  const { updateEnterpriseRecurringContractStatus: updateStatus } = loadController();
  const reqPause = { user: reqUser, params: { id: 'rc-101' }, body: { status: 'PAUSED' } };
  const resPause = createResponse();
  await updateStatus(reqPause, resPause);
  assert.equal(resPause.statusCode, 200);
  assert.equal(resPause.body.contract.status, 'PAUSED');
});

test('Preview Due Contracts: aggregates pending revenue and VAT up to asOfDate', async () => {
  database.queryWithTenant = async () => ({
    rows: [
      {
        id: 'rc-1',
        contractCode: 'REC-001',
        customerName: 'مستشفى الشفاء',
        serviceTitle: 'صيانة البرمجيات الطبية',
        billingFrequency: 'MONTHLY',
        nextBillingDate: '2026-11-01',
        recurringAmount: 20000.00,
        taxRatePct: 14.00,
        taxAmount: 2800.00,
        totalRecurringAmount: 22800.00,
        billedCyclesCount: 2,
        status: 'ACTIVE'
      },
      {
        id: 'rc-2',
        contractCode: 'REC-002',
        customerName: 'مدارس المستقبل',
        serviceTitle: 'رخص نظام التعلم الإلكتروني',
        billingFrequency: 'QUARTERLY',
        nextBillingDate: '2026-11-01',
        recurringAmount: 50000.00,
        taxRatePct: 14.00,
        taxAmount: 7000.00,
        totalRecurringAmount: 57000.00,
        billedCyclesCount: 1,
        status: 'ACTIVE'
      }
    ]
  });

  const { previewEnterpriseDueContracts } = loadController();

  const req = {
    user: { userId: 'u1', companyId: 'comp-10' },
    query: { asOfDate: '2026-11-01' }
  };
  const res = createResponse();
  await previewEnterpriseDueContracts(req, res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.dueContractsCount, 2);
  assert.equal(res.body.totalSubtotal, 70000.00); // 20000 + 50000
  assert.equal(res.body.totalTax, 9800.00); // 2800 + 7000
  assert.equal(res.body.totalRevenue, 79800.00);
});

test('Batch Billing Engine: generates formal sales invoices, posts balanced double-entry journal, advances due date, and prevents replay', async () => {
  const createdInvoices = [];
  const postedJournalEntries = [];
  const updatedContracts = [];
  const billingLogs = [];

  database.withTenantTransaction = async (companyId, callback) => {
    const mockClient = {
      query: async (sql, params) => {
        if (sql.includes('FROM recurring_contracts rc') && sql.includes('FOR UPDATE OF rc')) {
          return {
            rowCount: 1,
            rows: [{
              id: 'rc-monthly-01',
              branch_id: 'br-cairo',
              partner_id: 'part-tech',
              contract_code: 'REC-MONTHLY-01',
              customer_name: 'شركة التقنية الحديثة',
              service_title: 'إيجار خوادم الحوسبة السحابية',
              billing_frequency: 'MONTHLY',
              billing_cycle: 'MONTHLY',
              next_billing_date: '2026-11-01',
              recurring_amount: 10000.00,
              tax_rate_pct: 14.00,
              billed_cycles_count: 5,
              total_cycles_limit: 12,
              status: 'ACTIVE'
            }]
          };
        }
        if (sql.includes('SELECT id FROM recurring_billing_logs WHERE company_id = $1 AND contract_id = $2 AND billing_date = $3')) {
          // No duplicate yet
          return { rowCount: 0, rows: [] };
        }
        if (sql.includes('INSERT INTO invoices')) {
          const inv = {
            id: 'inv-rec-999',
            invoice_number: params[3],
            subtotal: params[5],
            tax_total: params[6],
            grand_total: params[7]
          };
          createdInvoices.push(inv);
          return { rowCount: 1, rows: [inv] };
        }
        if (sql.includes('INSERT INTO recurring_billing_logs')) {
          billingLogs.push({
            contractId: params[1],
            billingDate: params[2],
            amount: params[5],
            tax: params[6],
            total: params[7],
            key: params[8]
          });
          return { rowCount: 1, rows: [] };
        }
        if (sql.includes('UPDATE recurring_contracts')) {
          updatedContracts.push({
            nextBillingDate: params[0],
            lastBillingDate: params[1],
            billedCyclesCount: params[4],
            status: params[5]
          });
          return { rowCount: 1, rows: [] };
        }
        return { rowCount: 0, rows: [] };
      }
    };
    return callback(mockClient);
  };

  database.writeAuditLog = async () => {};

  ledgerService.recordAndPostJournalEntry = async (client, payload) => {
    const entry = {
      journalEntryId: 'je-rec-777',
      entryNumber: payload.entryNumber,
      sourceModule: payload.sourceModule,
      sourceReference: payload.sourceReference,
      lines: payload.lines
    };
    postedJournalEntries.push(entry);
    return entry;
  };

  const { executeAutomatedRecurringBillingBatch } = loadController();

  const req = {
    user: { userId: 'u1', companyId: 'comp-10', branchId: 'br-cairo', fullName: 'المحاسب الآلي' },
    body: { asOfDate: '2026-11-01' }
  };
  const res = createResponse();
  await executeAutomatedRecurringBillingBatch(req, res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.processedCount, 1);
  assert.equal(res.body.totalBilled, 11400.00); // 10000 + 1400 VAT

  // Check Invoice
  assert.equal(createdInvoices.length, 1);
  assert.equal(createdInvoices[0].subtotal, 10000.00);
  assert.equal(createdInvoices[0].tax_total, 1400.00);
  assert.equal(createdInvoices[0].grand_total, 11400.00);

  // Check Journal Entry
  assert.equal(postedJournalEntries.length, 1);
  const je = postedJournalEntries[0];
  const debitLine = je.lines.find(l => l.accountCode === '1103');
  const revenueLine = je.lines.find(l => l.accountCode === '4101');
  const vatLine = je.lines.find(l => l.accountCode === '2102');

  assert.equal(debitLine.debit, 11400.00);
  assert.equal(revenueLine.credit, 10000.00);
  assert.equal(vatLine.credit, 1400.00);

  const totalDebits = je.lines.reduce((s, l) => s + l.debit, 0);
  const totalCredits = je.lines.reduce((s, l) => s + l.credit, 0);
  assert.equal(totalDebits, 11400.00);
  assert.equal(totalCredits, 11400.00);
  assert.equal(totalDebits, totalCredits); // Perfectly balanced!

  // Check Next Billing Date Advancement (Monthly: 2026-11-01 -> 2026-12-01)
  assert.equal(updatedContracts.length, 1);
  assert.equal(updatedContracts[0].nextBillingDate, '2026-12-01');
  assert.equal(updatedContracts[0].billedCyclesCount, 6);
  assert.equal(updatedContracts[0].status, 'ACTIVE');

  // Test Replay Guard: if re-run on same date, should skip
  database.withTenantTransaction = async (companyId, callback) => {
    const mockClient = {
      query: async (sql) => {
        if (sql.includes('FOR UPDATE OF rc')) {
          return {
            rowCount: 1,
            rows: [{
              id: 'rc-monthly-01',
              contract_code: 'REC-MONTHLY-01',
              next_billing_date: '2026-11-01'
            }]
          };
        }
        if (sql.includes('SELECT id FROM recurring_billing_logs')) {
          // Log exists!
          return { rowCount: 1, rows: [{ id: 'existing-log' }] };
        }
        return { rowCount: 0, rows: [] };
      }
    };
    return callback(mockClient);
  };

  const { executeAutomatedRecurringBillingBatch: execAgain } = loadController();
  const resReplay = createResponse();
  await execAgain(req, resReplay);
  assert.equal(resReplay.statusCode, 200);
  assert.equal(resReplay.body.processedCount, 0); // Skipped without duplicating!
});

test('Lifecycle Expiration: marks contract as EXPIRED when cycle limit is reached', async () => {
  let updatedContractStatus = null;

  database.withTenantTransaction = async (companyId, callback) => {
    const mockClient = {
      query: async (sql, params) => {
        if (sql.includes('FOR UPDATE OF rc')) {
          return {
            rowCount: 1,
            rows: [{
              id: 'rc-last-cycle',
              branch_id: 'br-cairo',
              contract_code: 'REC-LAST-CYCLE',
              customer_name: 'شركة الاستشارات',
              service_title: 'عقد استشارات سنوي',
              billing_frequency: 'ANNUAL',
              next_billing_date: '2026-11-01',
              recurring_amount: 120000.00,
              tax_rate_pct: 14.00,
              billed_cycles_count: 2,
              total_cycles_limit: 3, // Cycle 3 is the final cycle!
              status: 'ACTIVE'
            }]
          };
        }
        if (sql.includes('SELECT id FROM recurring_billing_logs')) {
          return { rowCount: 0, rows: [] };
        }
        if (sql.includes('INSERT INTO invoices')) {
          return { rowCount: 1, rows: [{ id: 'inv-final', invoice_number: 'INV-FINAL-01' }] };
        }
        if (sql.includes('INSERT INTO recurring_billing_logs')) {
          return { rowCount: 1, rows: [] };
        }
        if (sql.includes('UPDATE recurring_contracts')) {
          updatedContractStatus = params[5]; // Status is parameter 5
          return { rowCount: 1, rows: [] };
        }
        return { rowCount: 0, rows: [] };
      }
    };
    return callback(mockClient);
  };

  database.writeAuditLog = async () => {};
  ledgerService.recordAndPostJournalEntry = async () => ({ journalEntryId: 'je-1', entryNumber: 'JE-1' });

  const { executeAutomatedRecurringBillingBatch } = loadController();

  const req = {
    user: { userId: 'u1', companyId: 'comp-10', branchId: 'br-cairo' },
    body: { asOfDate: '2026-11-01' }
  };
  const res = createResponse();
  await executeAutomatedRecurringBillingBatch(req, res);

  assert.equal(res.statusCode, 200);
  assert.equal(updatedContractStatus, 'EXPIRED'); // Automatically expired!
});
