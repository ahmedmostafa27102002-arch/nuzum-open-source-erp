'use strict';

const assert = require('node:assert/strict');
const { test, afterEach } = require('node:test');
const database = require('../dist/config/db');
const ledgerService = require('../dist/services/ledgerService');

const controllerPath = require.resolve('../dist/controllers/multiCurrencyFxEngineController');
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

test('Multi-Currency Engine: validates currency code, rates, and records exchange rate history', async () => {
  const reqUser = {
    userId: 'u-fx-1',
    companyId: 'comp-fx-10',
    branchId: 'br-cai',
    fullName: 'مدير الخزينة والعملات',
    roleCode: 'ADMIN'
  };

  // 1. Validation: Invalid currency code
  {
    const { upsertCurrencyExchangeRate } = loadController();
    const req = {
      user: reqUser,
      body: { currencyCode: '12', officialRate: 49.50 }
    };
    const res = createResponse();
    await upsertCurrencyExchangeRate(req, res);
    assert.equal(res.statusCode, 400);
    assert.match(res.body.error, /رمز العملة غير صالح/);
  }

  // 2. Validation: Zero or negative rate
  {
    const { upsertCurrencyExchangeRate } = loadController();
    const req = {
      user: reqUser,
      body: { currencyCode: 'USD', officialRate: 0 }
    };
    const res = createResponse();
    await upsertCurrencyExchangeRate(req, res);
    assert.equal(res.statusCode, 400);
    assert.match(res.body.error, /سعر الصرف الرسمي يجب أن يكون رقماً موجباً/);
  }

  // 3. Success: Valid rate upsert and history recording
  {
    let recordedHistory = null;
    let updatedCurrency = null;

    database.withTenantTransaction = async (companyId, callback) => {
      const mockClient = {
        query: async (sql, params) => {
          if (sql.includes('INSERT INTO currencies_fx')) {
            updatedCurrency = {
              currency_code: params[1],
              currency_name: params[2],
              symbol: params[3],
              current_rate: params[5],
              buy_rate: params[6],
              sell_rate: params[7]
            };
            return { rows: [updatedCurrency] };
          }
          if (sql.includes('INSERT INTO currency_exchange_rates_history')) {
            recordedHistory = {
              currency_code: params[1],
              rate_date: params[2],
              official_rate: params[3],
              buy_rate: params[4],
              sell_rate: params[5]
            };
            return { rows: [recordedHistory] };
          }
          return { rows: [] };
        }
      };
      return callback(mockClient);
    };

    database.writeAuditLog = async () => {};

    const { upsertCurrencyExchangeRate } = loadController();
    const req = {
      user: reqUser,
      body: {
        currencyCode: 'USD',
        currencyName: 'الدولار الأمريكي',
        symbol: '$',
        officialRate: 49.50,
        buyRate: 49.40,
        sellRate: 49.60,
        rateDate: '2026-11-02'
      }
    };
    const res = createResponse();
    await upsertCurrencyExchangeRate(req, res);

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.status, 'SUCCESS');
    assert.equal(updatedCurrency.currency_code, 'USD');
    assert.equal(updatedCurrency.current_rate, 49.50);
    assert.equal(recordedHistory.official_rate, 49.50);
  }
});

test('Preview FX Revaluation: computes accurate differences across Bank, Receivables, and Payables', async () => {
  const reqUser = {
    userId: 'u-fx-2',
    companyId: 'comp-fx-20',
    branchId: 'br-cai',
    fullName: 'مدير الحسابات',
    roleCode: 'ADMIN'
  };

  database.queryWithTenant = async (companyId, sql, params) => {
    if (sql.includes('FROM currencies_fx')) {
      return {
        rows: [{
          currency_code: 'USD',
          currency_name: 'دولار أمريكي',
          book_rate: 48.00,
          current_rate: 50.00,
          foreign_balance: 10000.00
        }]
      };
    }
    if (sql.includes('FROM invoices i') && sql.includes("i.invoice_type = 'SALES'")) {
      return {
        rows: [{
          id: 'inv-cust-1',
          invoice_number: 'INV-2026-001',
          total_amount: 5000.00,
          exchange_rate: 48.00,
          partner_id: 'part-cust-1',
          partner_name: 'شركة الأمل الدولية'
        }]
      };
    }
    if (sql.includes('FROM invoices i') && sql.includes("i.invoice_type = 'PURCHASE'")) {
      return {
        rows: [{
          id: 'inv-supp-1',
          invoice_number: 'PO-2026-001',
          total_amount: 3000.00,
          exchange_rate: 48.00,
          partner_id: 'part-supp-1',
          partner_name: 'شركة التوريدات العالمية'
        }]
      };
    }
    return { rows: [] };
  };

  const { previewEnterpriseFxRevaluation } = loadController();
  const req = {
    user: reqUser,
    query: {
      currencyCode: 'USD',
      targetScope: 'ALL',
      newRate: 50.00,
      revaluationDate: '2026-11-02'
    }
  };
  const res = createResponse();
  await previewEnterpriseFxRevaluation(req, res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.currencyCode, 'USD');
  assert.equal(res.body.oldRate, 48.00);
  assert.equal(res.body.newRate, 50.00);

  // Verification of items:
  // 1. Bank: $10,000 * (50 - 48) = +20,000 (GAIN)
  // 2. Customer: $5,000 * (50 - 48) = +10,000 (GAIN)
  // 3. Supplier: $3,000 * (50 - 48) = -6,000 (LOSS for liability)
  const items = res.body.items;
  assert.equal(items.length, 3);

  const bankItem = items.find(i => i.itemType === 'BANK_ACCOUNT');
  assert.ok(bankItem);
  assert.equal(bankItem.fxDiffAmount, 20000.00);
  assert.equal(bankItem.gainOrLoss, 'GAIN');

  const custItem = items.find(i => i.itemType === 'CUSTOMER_RECEIVABLE');
  assert.ok(custItem);
  assert.equal(custItem.fxDiffAmount, 10000.00);
  assert.equal(custItem.gainOrLoss, 'GAIN');

  const suppItem = items.find(i => i.itemType === 'SUPPLIER_PAYABLE');
  assert.ok(suppItem);
  assert.equal(suppItem.fxDiffAmount, 6000.00);
  assert.equal(suppItem.gainOrLoss, 'LOSS');

  // Totals: Gain = 20,000 + 10,000 = 30,000; Loss = 6,000; Net = 24,000 (Gain)
  assert.equal(res.body.totals.totalUnrealizedGain, 30000.00);
  assert.equal(res.body.totals.totalUnrealizedLoss, 6000.00);
  assert.equal(res.body.totals.netUnrealizedFx, 24000.00);
  assert.equal(res.body.totals.isGain, true);
});

test('Batch FX Revaluation: posts balanced double-entry journal, updates book rate, and guards against replay', async () => {
  const reqUser = {
    userId: 'u-fx-3',
    companyId: 'comp-fx-30',
    branchId: 'br-cai',
    fullName: 'المدير المالي',
    roleCode: 'ADMIN'
  };

  let postedJournalEntry = null;
  let runInserted = null;
  let bookRateUpdated = false;

  database.withTenantTransaction = async (companyId, callback) => {
    const mockClient = {
      query: async (sql, params) => {
        if (sql.includes('FROM fx_revaluation_runs') && sql.includes('idempotency_key = $2')) {
          if (params[1] === 'DUPLICATE-REV-KEY') {
            return { rows: [{ id: 'run-exist', run_code: 'RUN-EXIST-01', entry_number: 'JE-EXIST' }] };
          }
          return { rows: [] };
        }
        if (sql.includes('FROM currencies_fx')) {
          return {
            rows: [{
              currency_code: 'USD',
              currency_name: 'دولار أمريكي',
              book_rate: 48.00,
              current_rate: 50.00,
              foreign_balance: 10000.00
            }]
          };
        }
        if (sql.includes('FROM invoices i') && sql.includes("i.invoice_type = 'SALES'")) {
          return {
            rows: [{
              id: 'inv-cust-1',
              invoice_number: 'INV-2026-001',
              total_amount: 5000.00,
              exchange_rate: 48.00,
              partner_id: 'part-cust-1',
              partner_name: 'شركة الأمل الدولية'
            }]
          };
        }
        if (sql.includes('FROM invoices i') && sql.includes("i.invoice_type = 'PURCHASE'")) {
          return {
            rows: [{
              id: 'inv-supp-1',
              invoice_number: 'PO-2026-001',
              total_amount: 3000.00,
              exchange_rate: 48.00,
              partner_id: 'part-supp-1',
              partner_name: 'شركة التوريدات العالمية'
            }]
          };
        }
        if (sql.includes('INSERT INTO fx_revaluation_runs')) {
          runInserted = {
            run_code: params[2],
            revaluation_date: params[3],
            currency_code: params[5],
            old_rate: params[6],
            new_rate: params[7],
            total_gain: params[9],
            total_loss: params[10],
            net_fx: params[11]
          };
          return { rows: [{ id: 'run-new-id', ...runInserted }] };
        }
        if (sql.includes('INSERT INTO fx_revaluation_run_items')) {
          return { rows: [{ id: 'item-id' }] };
        }
        if (sql.includes('UPDATE currencies_fx') && sql.includes('book_rate = $1')) {
          bookRateUpdated = true;
          return { rowCount: 1 };
        }
        return { rows: [] };
      }
    };
    return callback(mockClient);
  };

  ledgerService.recordAndPostJournalEntry = async (client, params) => {
    postedJournalEntry = params;
    return {
      id: 'je-fx-uuid-1',
      entryNumber: params.entryNumber,
      lines: params.lines
    };
  };

  database.writeAuditLog = async () => {};

  const { executeEnterpriseFxRevaluationBatch } = loadController();
  const req = {
    user: reqUser,
    body: {
      currencyCode: 'USD',
      newRate: 50.00,
      revaluationDate: '2026-11-02',
      targetScope: 'ALL',
      idempotencyKey: 'TEST-REV-KEY-001'
    }
  };
  const res = createResponse();
  await executeEnterpriseFxRevaluationBatch(req, res);

  assert.equal(res.statusCode, 201);
  assert.equal(res.body.status, 'POSTED');
  assert.equal(res.body.totalUnrealizedGain, 30000.00);
  assert.equal(res.body.totalUnrealizedLoss, 6000.00);
  assert.equal(res.body.netUnrealizedFx, 24000.00);
  assert.ok(bookRateUpdated);

  // Verify journal entry lines and double-entry balance
  assert.ok(postedJournalEntry);
  const lines = postedJournalEntry.lines;

  // Debit lines: Bank (20,000) + Receivables (10,000) + FX Loss Account 5201 (6,000) = 36,000
  // Credit lines: Payables (6,000) + FX Gain Account 4201 (30,000) = 36,000
  const totalDebit = lines.reduce((sum, l) => sum + (l.debit || 0), 0);
  const totalCredit = lines.reduce((sum, l) => sum + (l.credit || 0), 0);
  assert.equal(totalDebit, 36000.00);
  assert.equal(totalCredit, 36000.00);
  assert.equal(totalDebit, totalCredit); // Perfect Double-Entry Balance!

  // Replay check with duplicate idempotency key
  const reqDup = {
    user: reqUser,
    body: {
      currencyCode: 'USD',
      newRate: 50.00,
      idempotencyKey: 'DUPLICATE-REV-KEY'
    }
  };
  const resDup = createResponse();
  await executeEnterpriseFxRevaluationBatch(reqDup, resDup);
  assert.equal(resDup.statusCode, 201);
  assert.equal(resDup.body.status, 'ALREADY_PROCESSED');
});

test('Batch FX Revaluation: handles depreciating currency (Net Loss) with balanced double-entry accounting', async () => {
  const reqUser = {
    userId: 'u-fx-4',
    companyId: 'comp-fx-40',
    branchId: 'br-cai',
    fullName: 'المدير المالي',
    roleCode: 'ADMIN'
  };

  let postedJournalEntry = null;

  database.withTenantTransaction = async (companyId, callback) => {
    const mockClient = {
      query: async (sql) => {
        if (sql.includes('FROM fx_revaluation_runs') && sql.includes('idempotency_key = $2')) {
          return { rows: [] };
        }
        if (sql.includes('FROM currencies_fx')) {
          // Current rate 50, now drops to 47
          return {
            rows: [{
              currency_code: 'USD',
              currency_name: 'دولار أمريكي',
              book_rate: 50.00,
              current_rate: 47.00,
              foreign_balance: 10000.00
            }]
          };
        }
        if (sql.includes('FROM invoices i') && sql.includes("i.invoice_type = 'SALES'")) {
          return {
            rows: [{
              id: 'inv-cust-1',
              invoice_number: 'INV-2026-002',
              total_amount: 2000.00,
              exchange_rate: 50.00,
              partner_id: 'part-cust-2',
              partner_name: 'عميل بالدولار'
            }]
          };
        }
        if (sql.includes('FROM invoices i') && sql.includes("i.invoice_type = 'PURCHASE'")) {
          return {
            rows: [{
              id: 'inv-supp-1',
              invoice_number: 'PO-2026-002',
              total_amount: 4000.00,
              exchange_rate: 50.00,
              partner_id: 'part-supp-2',
              partner_name: 'مورد بالدولار'
            }]
          };
        }
        if (sql.includes('INSERT INTO fx_revaluation_runs')) {
          return { rows: [{ id: 'run-loss-id' }] };
        }
        if (sql.includes('INSERT INTO fx_revaluation_run_items') || sql.includes('UPDATE currencies_fx')) {
          return { rows: [{ id: 'item-id' }] };
        }
        return { rows: [] };
      }
    };
    return callback(mockClient);
  };

  ledgerService.recordAndPostJournalEntry = async (client, params) => {
    postedJournalEntry = params;
    return {
      id: 'je-fx-loss-1',
      entryNumber: params.entryNumber,
      lines: params.lines
    };
  };

  database.writeAuditLog = async () => {};

  const { executeEnterpriseFxRevaluationBatch } = loadController();
  const req = {
    user: reqUser,
    body: {
      currencyCode: 'USD',
      newRate: 47.00,
      revaluationDate: '2026-11-02',
      targetScope: 'ALL'
    }
  };
  const res = createResponse();
  await executeEnterpriseFxRevaluationBatch(req, res);

  assert.equal(res.statusCode, 201);
  assert.equal(res.body.status, 'POSTED');
  // Calculations:
  // Bank: 10,000 * (47 - 50) = -30,000 Loss
  // Customer: 2,000 * (47 - 50) = -6,000 Loss
  // Supplier: 4,000 * (47 - 50) = +12,000 Gain (liability decreased!)
  // Total Loss = 36,000, Total Gain = 12,000, Net = -24,000 (Loss)
  assert.equal(res.body.totalUnrealizedLoss, 36000.00);
  assert.equal(res.body.totalUnrealizedGain, 12000.00);
  assert.equal(res.body.netUnrealizedFx, -24000.00);

  // Verify journal double-entry balance:
  // Debits: FX Loss 5201 (36,000) + Payables 2101 (12,000) = 48,000
  // Credits: Bank 1102 (30,000) + Receivables 1103 (6,000) + FX Gain 4201 (12,000) = 48,000
  assert.ok(postedJournalEntry);
  const lines = postedJournalEntry.lines;
  const totalDebit = lines.reduce((sum, l) => sum + (l.debit || 0), 0);
  const totalCredit = lines.reduce((sum, l) => sum + (l.credit || 0), 0);
  assert.equal(totalDebit, 48000.00);
  assert.equal(totalCredit, 48000.00);
  assert.equal(totalDebit, totalCredit);
});

test('Realized FX Settlement: calculates and posts realized gain/loss upon invoice settlement at different rates', async () => {
  const reqUser = {
    userId: 'u-fx-5',
    companyId: 'comp-fx-50',
    branchId: 'br-cai',
    fullName: 'أمين الخزينة',
    roleCode: 'ADMIN'
  };

  // Case A: Customer receipt at higher rate (Realized Gain)
  // Customer owes $1,000 invoiced @ 48.00 (48,000 EGP). Customer pays @ 50.00 (50,000 EGP).
  // Realized Gain = 2,000 EGP.
  {
    let postedJournal = null;
    database.withTenantTransaction = async (companyId, callback) => {
      const mockClient = {
        query: async (sql, params) => {
          if (sql.includes('FROM partners')) {
            return { rows: [{ id: params[0], partner_type: 'CUSTOMER', name_ar: 'الشركة المتحدة للتصدير' }] };
          }
          if (sql.includes('INSERT INTO fx_realized_gain_loss_logs')) {
            return { rows: [{ id: 'log-1', realized_diff: 2000.00, gain_or_loss: 'GAIN' }] };
          }
          return { rows: [] };
        }
      };
      return callback(mockClient);
    };

    ledgerService.recordAndPostJournalEntry = async (client, params) => {
      postedJournal = params;
      return { id: 'je-rlz-1', ...params };
    };

    const { recordAndPostRealizedFxSettlement } = loadController();
    const req = {
      user: reqUser,
      body: {
        partnerId: 'a1b2c3d4-e5f6-7a8b-9c0d-1e2f3a4b5c6d',
        foreignAmount: 1000.00,
        invoiceRate: 48.00,
        settlementRate: 50.00,
        currencyCode: 'USD',
        cashAccountCode: '1102'
      }
    };
    const res = createResponse();
    await recordAndPostRealizedFxSettlement(req, res);

    assert.equal(res.statusCode, 201);
    assert.equal(res.body.isGain, true);
    assert.equal(res.body.realizedDiff, 2000.00);

    // Verify journal balance:
    // Debit Bank 1102: 50,000
    // Credit Customer 1103: 48,000
    // Credit FX Gain 4201: 2,000
    assert.ok(postedJournal);
    const sumDebit = postedJournal.lines.reduce((s, l) => s + (l.debit || 0), 0);
    const sumCredit = postedJournal.lines.reduce((s, l) => s + (l.credit || 0), 0);
    assert.equal(sumDebit, 50000.00);
    assert.equal(sumCredit, 50000.00);
  }

  // Case B: Supplier payment at higher rate (Realized Loss)
  // Supplier is owed $1,000 invoiced @ 48.00 (48,000 EGP). We pay @ 50.00 (50,000 EGP).
  // Realized Loss = 2,000 EGP.
  {
    let postedJournal = null;
    database.withTenantTransaction = async (companyId, callback) => {
      const mockClient = {
        query: async (sql, params) => {
          if (sql.includes('FROM partners')) {
            return { rows: [{ id: params[0], partner_type: 'SUPPLIER', name_ar: 'المورد التقني العالمي' }] };
          }
          if (sql.includes('INSERT INTO fx_realized_gain_loss_logs')) {
            return { rows: [{ id: 'log-2', realized_diff: 2000.00, gain_or_loss: 'LOSS' }] };
          }
          return { rows: [] };
        }
      };
      return callback(mockClient);
    };

    ledgerService.recordAndPostJournalEntry = async (client, params) => {
      postedJournal = params;
      return { id: 'je-rlz-2', ...params };
    };

    const { recordAndPostRealizedFxSettlement } = loadController();
    const req = {
      user: reqUser,
      body: {
        partnerId: 'b2c3d4e5-f6a7-8b9c-0d1e-2f3a4b5c6d7e',
        foreignAmount: 1000.00,
        invoiceRate: 48.00,
        settlementRate: 50.00,
        currencyCode: 'USD',
        cashAccountCode: '1102'
      }
    };
    const res = createResponse();
    await recordAndPostRealizedFxSettlement(req, res);

    assert.equal(res.statusCode, 201);
    assert.equal(res.body.isGain, false);
    assert.equal(res.body.realizedDiff, 2000.00);

    // Verify journal balance:
    // Debit Supplier 2101: 48,000
    // Debit FX Loss 5201: 2,000
    // Credit Bank 1102: 50,000
    assert.ok(postedJournal);
    const sumDebit = postedJournal.lines.reduce((s, l) => s + (l.debit || 0), 0);
    const sumCredit = postedJournal.lines.reduce((s, l) => s + (l.credit || 0), 0);
    assert.equal(sumDebit, 50000.00);
    assert.equal(sumCredit, 50000.00);
  }
});

