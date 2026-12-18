'use strict';

const assert = require('node:assert/strict');
const { test, beforeEach, afterEach } = require('node:test');
const database = require('../dist/config/db');
const ledgerService = require('../dist/services/ledgerService');

const controllerPath = require.resolve('../dist/controllers/commercialChecksController');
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
const originalRecordAndPostJournalEntry = ledgerService.recordAndPostJournalEntry;

afterEach(() => {
  database.queryWithTenant = originalQueryWithTenant;
  database.withTenantTransaction = originalWithTenantTransaction;
  ledgerService.recordAndPostJournalEntry = originalRecordAndPostJournalEntry;
  delete require.cache[controllerPath];
});

test('createPdcCheque rejects missing required fields and duplicate checks', async () => {
  database.queryWithTenant = async () => ({ rows: [] });
  const { createPdcCheque } = loadController();

  const req = {
    user: { userId: '11111111-1111-4111-8111-111111111111', companyId: '22222222-2222-4222-8222-222222222222', branchId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' },
    body: { checkNumber: '', bankName: '', amount: 0 }
  };
  const res = createResponse();
  await createPdcCheque(req, res);
  assert.equal(res.statusCode, 400);
  assert.match(res.body.error, /بيانات الشيك غير مكتملة/);

  // Negative amount
  req.body.checkNumber = 'CHQ-1001';
  req.body.bankName = 'CIB';
  req.body.amount = -500;
  req.body.dueDate = '2026-11-20';
  const res2 = createResponse();
  await createPdcCheque(req, res2);
  assert.equal(res2.statusCode, 400);
  assert.match(res2.body.error, /أكبر من صفر/);

  // Duplicate check - mock returns existing row
  database.queryWithTenant = async () => ({ rows: [{ id: 'existing-uuid' }] });
  const { createPdcCheque: createDupCheck } = loadController();
  req.body.amount = 50000;
  const res3 = createResponse();
  await createDupCheck(req, res3);
  assert.equal(res3.statusCode, 400);
  assert.match(res3.body.error, /مسجل مسبقاً/);
});

test('createPdcCheque creates Receivable check and posts Debit 1105 / Credit 1103', async () => {
  database.queryWithTenant = async () => ({ rows: [] }); // No duplicate

  let capturedJournalPayload = null;
  ledgerService.recordAndPostJournalEntry = async (client, payload) => {
    capturedJournalPayload = payload;
    return { id: 'je-init-uuid', entryNumber: payload.entryNumber };
  };

  database.withTenantTransaction = async (companyId, callback) => {
    const mockClient = {
      query: async (sql, params) => {
        if (sql.includes('SELECT name_ar FROM partners')) {
          return { rows: [{ name_ar: 'شركة الأفق للاستيراد' }] };
        }
        if (sql.includes('INSERT INTO commercial_checks')) {
          return {
            rows: [{
              id: 'check-rec-uuid',
              company_id: companyId,
              check_direction: params[2],
              check_number: params[3],
              bank_name: params[4],
              amount: params[7],
              status: 'UNDER_COLLECTION',
              journal_entry_id: params[10]
            }]
          };
        }
        return { rows: [] };
      }
    };
    return callback(mockClient);
  };

  const { createPdcCheque } = loadController();

  const req = {
    user: { userId: '11111111-1111-4111-8111-111111111111', companyId: '22222222-2222-4222-8222-222222222222', branchId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' },
    body: {
      checkDirection: 'RECEIVABLE',
      checkNumber: 'CHQ-REC-5001',
      bankName: 'بنك مصر',
      partnerId: 'pppppppp-pppp-4ppp-8ppp-pppppppppppp',
      amount: 150000,
      dueDate: '2026-12-01'
    }
  };
  const res = createResponse();
  await createPdcCheque(req, res);

  assert.equal(res.statusCode, 201);
  assert.equal(res.body.success, true);
  assert.equal(res.body.check.check_number, 'CHQ-REC-5001');

  // Verify balanced double-entry
  assert.ok(capturedJournalPayload);
  assert.equal(capturedJournalPayload.lines.length, 2);
  const debitLine = capturedJournalPayload.lines.find(l => l.debit > 0);
  const creditLine = capturedJournalPayload.lines.find(l => l.credit > 0);
  assert.equal(debitLine.accountCode, '1105'); // أوراق القبض
  assert.equal(debitLine.debit, 150000);
  assert.equal(creditLine.accountCode, '1103'); // العملاء
  assert.equal(creditLine.credit, 150000);
});

test('createPdcCheque creates Payable check and posts Debit 2101 / Credit 2105', async () => {
  database.queryWithTenant = async () => ({ rows: [] });

  let capturedJournalPayload = null;
  ledgerService.recordAndPostJournalEntry = async (client, payload) => {
    capturedJournalPayload = payload;
    return { id: 'je-init-pay-uuid', entryNumber: payload.entryNumber };
  };

  database.withTenantTransaction = async (companyId, callback) => {
    const mockClient = {
      query: async (sql, params) => {
        if (sql.includes('SELECT name_ar FROM partners')) {
          return { rows: [{ name_ar: 'المصرية للأجهزة والمعدات' }] };
        }
        if (sql.includes('INSERT INTO commercial_checks')) {
          return {
            rows: [{
              id: 'check-pay-uuid',
              check_direction: 'PAYABLE',
              check_number: params[3],
              amount: params[7],
              status: 'UNDER_COLLECTION'
            }]
          };
        }
        return { rows: [] };
      }
    };
    return callback(mockClient);
  };

  const { createPdcCheque } = loadController();

  const req = {
    user: { userId: '11111111-1111-4111-8111-111111111111', companyId: '22222222-2222-4222-8222-222222222222', branchId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' },
    body: {
      checkDirection: 'PAYABLE',
      checkNumber: 'CHQ-PAY-9002',
      bankName: 'البنك الأهلي المصري',
      drawerName: 'المصرية للأجهزة',
      amount: 75000,
      dueDate: '2026-11-30'
    }
  };
  const res = createResponse();
  await createPdcCheque(req, res);

  assert.equal(res.statusCode, 201);
  assert.ok(capturedJournalPayload);
  const debitLine = capturedJournalPayload.lines.find(l => l.debit > 0);
  const creditLine = capturedJournalPayload.lines.find(l => l.credit > 0);
  assert.equal(debitLine.accountCode, '2101'); // الموردون
  assert.equal(debitLine.debit, 75000);
  assert.equal(creditLine.accountCode, '2109'); // أوراق الدفع
  assert.equal(creditLine.credit, 75000);
});

test('collectOrClearPdcCheque clears Receivable check into bank: Debit 1102 / Credit 1105', async () => {
  let capturedJournalPayload = null;
  ledgerService.recordAndPostJournalEntry = async (client, payload) => {
    capturedJournalPayload = payload;
    return { id: 'je-clr-uuid', entryNumber: payload.entryNumber };
  };

  database.withTenantTransaction = async (companyId, callback) => {
    const mockClient = {
      query: async (sql, params) => {
        if (sql.includes('SELECT cc.*')) {
          return {
            rows: [{
              id: params[1],
              check_direction: 'RECEIVABLE',
              check_number: 'CHQ-REC-5001',
              bank_name: 'بنك مصر',
              amount: 150000,
              status: 'UNDER_COLLECTION'
            }]
          };
        }
        if (sql.includes('UPDATE commercial_checks')) {
          return {
            rows: [{
              id: params[5],
              status: 'COLLECTED',
              collection_date: params[0],
              clearing_journal_entry_id: params[1]
            }]
          };
        }
        return { rows: [] };
      }
    };
    return callback(mockClient);
  };

  const { collectOrClearPdcCheque } = loadController();

  const req = {
    user: { userId: '11111111-1111-4111-8111-111111111111', companyId: '22222222-2222-4222-8222-222222222222', branchId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' },
    params: { id: 'check-rec-uuid' },
    body: { clearingDate: '2026-11-10', bankAccountCode: '1102' }
  };
  const res = createResponse();
  await collectOrClearPdcCheque(req, res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.check.status, 'COLLECTED');

  // Verify journal lines
  assert.ok(capturedJournalPayload);
  const debitLine = capturedJournalPayload.lines.find(l => l.debit > 0);
  const creditLine = capturedJournalPayload.lines.find(l => l.credit > 0);
  assert.equal(debitLine.accountCode, '1102'); // البنك التجاري
  assert.equal(debitLine.debit, 150000);
  assert.equal(creditLine.accountCode, '1105'); // أوراق القبض (إقفال)
  assert.equal(creditLine.credit, 150000);
});

test('bouncePdcCheque handles bounced check, reverses receivables, and records bank rejection fee', async () => {
  let capturedJournalPayload = null;
  ledgerService.recordAndPostJournalEntry = async (client, payload) => {
    capturedJournalPayload = payload;
    return { id: 'je-bnc-uuid', entryNumber: payload.entryNumber };
  };

  database.withTenantTransaction = async (companyId, callback) => {
    const mockClient = {
      query: async (sql, params) => {
        if (sql.includes('SELECT cc.*')) {
          return {
            rows: [{
              id: params[1],
              check_direction: 'RECEIVABLE',
              check_number: 'CHQ-REC-5001',
              bank_name: 'بنك مصر',
              amount: 150000,
              status: 'UNDER_COLLECTION',
              partner_name: 'شركة الأفق'
            }]
          };
        }
        if (sql.includes('UPDATE commercial_checks')) {
          return {
            rows: [{
              id: params[5],
              status: 'BOUNCED',
              rejection_reason: params[1],
              bounce_fee: params[2],
              bounce_journal_entry_id: params[0]
            }]
          };
        }
        return { rows: [] };
      }
    };
    return callback(mockClient);
  };

  const { bouncePdcCheque } = loadController();

  const req = {
    user: { userId: '11111111-1111-4111-8111-111111111111', companyId: '22222222-2222-4222-8222-222222222222', branchId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' },
    params: { id: 'check-rec-uuid' },
    body: { rejectionReason: 'عدم كفاية الرصيد', bounceFee: 150 }
  };
  const res = createResponse();
  await bouncePdcCheque(req, res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.check.status, 'BOUNCED');
  assert.equal(res.body.check.rejection_reason, 'عدم كفاية الرصيد');

  // Verify journal entry lines and balanced total
  assert.ok(capturedJournalPayload);
  const totalDebit = capturedJournalPayload.lines.reduce((s, l) => s + (l.debit || 0), 0);
  const totalCredit = capturedJournalPayload.lines.reduce((s, l) => s + (l.credit || 0), 0);
  assert.equal(totalDebit, 150150);
  assert.equal(totalCredit, 150150);

  // Check debt re-establishment on Customer (1103)
  const custDebit = capturedJournalPayload.lines.find(l => l.accountCode === '1103');
  assert.ok(custDebit);
  assert.equal(custDebit.debit, 150000);

  // Check bank fee on (5103)
  const feeDebit = capturedJournalPayload.lines.find(l => l.accountCode === '5103');
  assert.ok(feeDebit);
  assert.equal(feeDebit.debit, 150);
});

test('listPdcCheques returns checks and accurately calculates portfolio KPIs', async () => {
  const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const pastDate = '2026-01-01';

  database.queryWithTenant = async () => ({
    rows: [
      { id: 'c1', check_direction: 'RECEIVABLE', amount: '100000', status: 'UNDER_COLLECTION', due_date: tomorrow },
      { id: 'c2', check_direction: 'RECEIVABLE', amount: '50000', status: 'COLLECTED', due_date: pastDate },
      { id: 'c3', check_direction: 'RECEIVABLE', amount: '20000', status: 'BOUNCED', due_date: pastDate },
      { id: 'c4', check_direction: 'PAYABLE', amount: '80000', status: 'UNDER_COLLECTION', due_date: pastDate },
      { id: 'c5', check_direction: 'PAYABLE', amount: '40000', status: 'COLLECTED', due_date: pastDate }
    ]
  });

  const { listPdcCheques } = loadController();

  const req = {
    user: { companyId: '22222222-2222-4222-8222-222222222222' },
    query: {}
  };
  const res = createResponse();
  await listPdcCheques(req, res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.checks.length, 5);

  const kpis = res.body.kpis;
  assert.equal(kpis.receivableTotal, 170000);
  assert.equal(kpis.payableTotal, 120000);
  assert.equal(kpis.receivableUnderCollection, 100000);
  assert.equal(kpis.receivableCollected, 50000);
  assert.equal(kpis.payablePending, 80000);
  assert.equal(kpis.payableCleared, 40000);
  assert.equal(kpis.bouncedCount, 1);
  assert.equal(kpis.bouncedTotal, 20000);
  assert.equal(kpis.dueThisWeekCount, 1); // c1 due tomorrow
  assert.equal(kpis.overdueCount, 1);     // c4 overdue
});
