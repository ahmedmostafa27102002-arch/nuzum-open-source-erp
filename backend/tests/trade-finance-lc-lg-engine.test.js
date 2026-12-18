'use strict';

const assert = require('node:assert/strict');
const { test, afterEach } = require('node:test');

const db = require('../dist/config/db');
const ledgerService = require('../dist/services/ledgerService');
const tradeFinanceService = require('../dist/services/tradeFinanceService');
const controllerPath = require.resolve('../dist/controllers/tradeFinanceController');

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
    }
  };
}

const originalWithTenantTransaction = db.withTenantTransaction;
const originalQueryWithTenant = db.queryWithTenant;
const originalRecordAndPostJournalEntry = ledgerService.recordAndPostJournalEntry;

afterEach(() => {
  db.withTenantTransaction = originalWithTenantTransaction;
  db.queryWithTenant = originalQueryWithTenant;
  ledgerService.recordAndPostJournalEntry = originalRecordAndPostJournalEntry;
  delete require.cache[controllerPath];
});

// ============================================================================
// 1. اختبارات المحرك الحسابي لخطابات الضمان (Bank Guarantees Unit Tests)
// ============================================================================

test('Trade Finance: calculateBankGuaranteeMargin computes margin and total deduction accurately', () => {
  // خطاب ضمان بقيمة 500,000 ج.م بغطاء 15% وعمولة بنكية 3,500 ج.م
  // الغطاء النقدي = 500,000 * 0.15 = 75,000 ج.م
  // إجمالي المخصوم من الحساب الجاري = 75,000 + 3,500 = 78,500 ج.م
  const res = tradeFinanceService.calculateBankGuaranteeMargin(500000, 15, 3500);

  assert.equal(res.lgAmount, 500000);
  assert.equal(res.cashMarginPct, 15);
  assert.equal(res.cashMarginAmount, 75000);
  assert.equal(res.bankCommission, 3500);
  assert.equal(res.totalBankDeduction, 78500);
});

test('Trade Finance: buildBankGuaranteeIssuanceJournal balances perfectly (Debit 1108, Debit 5106, Credit 1102)', () => {
  const lines = tradeFinanceService.buildBankGuaranteeIssuanceJournal(
    'LG-2026-001', 'هيئة الطرق والكباري', 75000, 3500, '1102'
  );

  assert.equal(lines.length, 3);
  const totalDebit = lines.reduce((acc, l) => acc + l.debit, 0);
  const totalCredit = lines.reduce((acc, l) => acc + l.credit, 0);

  assert.equal(totalDebit, 78500);
  assert.equal(totalCredit, 78500);
  assert.equal(totalDebit, totalCredit);

  const marginLine = lines.find(l => l.accountCode === '1108');
  assert.equal(marginLine.debit, 75000);
  const commLine = lines.find(l => l.accountCode === '5106');
  assert.equal(commLine.debit, 3500);
  const bankLine = lines.find(l => l.accountCode === '1102');
  assert.equal(bankLine.credit, 78500);
});

test('Trade Finance: buildBankGuaranteeReleaseJournal refunds cash margin to bank account (Debit 1102, Credit 1108)', () => {
  const lines = tradeFinanceService.buildBankGuaranteeReleaseJournal('LG-2026-001', 75000, '1102');

  assert.equal(lines.length, 2);
  assert.equal(lines[0].accountCode, '1102');
  assert.equal(lines[0].debit, 75000);
  assert.equal(lines[1].accountCode, '1108');
  assert.equal(lines[1].credit, 75000);
});

test('Trade Finance: buildBankGuaranteeLiquidationJournal recognizes full confiscation loss and offsets margin', () => {
  // تسييل خطاب ضمان بقيمة 500,000 ج.م، بغطاء نقدي محجوز 75,000 ج.م
  // الفارق المخصوم من البنك = 425,000 ج.م
  const lines = tradeFinanceService.buildBankGuaranteeLiquidationJournal(
    'LG-2026-001', 500000, 75000, '1102'
  );

  assert.equal(lines.length, 3);
  const totalDebit = lines.reduce((acc, l) => acc + l.debit, 0);
  const totalCredit = lines.reduce((acc, l) => acc + l.credit, 0);

  assert.equal(totalDebit, 500000);
  assert.equal(totalCredit, 500000);

  const lossLine = lines.find(l => l.accountCode === '5204');
  assert.equal(lossLine.debit, 500000);
  const marginLine = lines.find(l => l.accountCode === '1108');
  assert.equal(marginLine.credit, 75000);
  const bankLine = lines.find(l => l.accountCode === '1102');
  assert.equal(bankLine.credit, 425000);
});

// ============================================================================
// 2. اختبارات الاعتمادات المستندية وتكلفة الاستيراد (Letters of Credit Unit Tests)
// ============================================================================

test('Trade Finance: buildLcIssuanceJournal allocates cash margin and commission', () => {
  const lines = tradeFinanceService.buildLcIssuanceJournal('LC-2026-001', 200000, 12000, '1102');

  assert.equal(lines.length, 3);
  const totalDebit = lines.reduce((acc, l) => acc + l.debit, 0);
  const totalCredit = lines.reduce((acc, l) => acc + l.credit, 0);

  assert.equal(totalDebit, 212000);
  assert.equal(totalCredit, 212000);

  const marginLine = lines.find(l => l.accountCode === '1107');
  assert.equal(marginLine.debit, 200000);
  const commLine = lines.find(l => l.accountCode === '5106');
  assert.equal(commLine.debit, 12000);
  const bankLine = lines.find(l => l.accountCode === '1102');
  assert.equal(bankLine.credit, 212000);
});

test('Trade Finance: buildLcLandedCostCapitalizationJournal capitalizes FOB, freight, and customs onto inventory', () => {
  // فاتورة استيراد FOB بالجنيه: 1,000,000 ج.م
  // شحن وتأمين بحري: 120,000 ج.م
  // رسوم جمركية وضريبية: 180,000 ج.م
  // إجمالي التكلفة الكلية Landed Cost = 1,300,000 ج.م
  // غطاء نقدي محجوز سابقاً: 200,000 ج.م
  // المتبقي للسداد من البنك = 1,100,000 ج.م
  const lines = tradeFinanceService.buildLcLandedCostCapitalizationJournal(
    'LC-2026-001', 1000000, 12000, 18000, 200000, '1104', '1102'
  );

  const totalDebit = lines.reduce((acc, l) => acc + l.debit, 0);
  const totalCredit = lines.reduce((acc, l) => acc + l.credit, 0);

  assert.equal(totalDebit, 1030000);
  assert.equal(totalCredit, 1030000);

  const invLine = lines.find(l => l.accountCode === '1104');
  assert.equal(invLine.debit, 1030000);
  const marginLine = lines.find(l => l.accountCode === '1107');
  assert.equal(marginLine.credit, 200000);
  const bankLine = lines.find(l => l.accountCode === '1102');
  assert.equal(bankLine.credit, 830000);
});

test('Trade Finance: calculateLgExpiryStatus flags expiring soon vs expired accurately', () => {
  const future10 = new Date(Date.now() + 10 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const expStatus1 = tradeFinanceService.calculateLgExpiryStatus(future10);
  assert.equal(expStatus1.isExpired, false);
  assert.equal(expStatus1.isExpiringSoon, true);

  const past5 = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const expStatus2 = tradeFinanceService.calculateLgExpiryStatus(past5);
  assert.equal(expStatus2.isExpired, true);
  assert.equal(expStatus2.isExpiringSoon, false);
});

// ============================================================================
// 3. اختبارات Controller Endpoints للضمانات والاعتمادات
// ============================================================================

test('Trade Finance Controller: issueBankGuarantee issues LG and returns HTTP 201 with journal entry', async () => {
  ledgerService.recordAndPostJournalEntry = async (_client, params) => {
    return { id: 'je-lg-uuid-1', entryNumber: params.entryNumber };
  };

  db.withTenantTransaction = async (companyId, fn) => {
    const mockDb = {
      async query(sql) {
        if (sql.includes('SELECT id FROM trade_finance_bank_guarantees')) {
          return { rows: [] }; // No duplicate
        }
        if (sql.includes('INSERT INTO trade_finance_bank_guarantees')) {
          return {
            rows: [{
              id: 'lg-uuid-1',
              lg_number: 'LG-2026-901',
              issuing_bank: 'بنك مصر',
              beneficiary_name: 'وزارة الإسكان',
              lg_amount: '300000.00',
              cash_margin_amount: '30000.00',
              status: 'ISSUED'
            }]
          };
        }
        return { rows: [] };
      }
    };
    return fn(mockDb);
  };

  const controller = loadController();
  const req = {
    user: { companyId: 'comp-1', branchId: 'branch-1', userId: 'user-1' },
    body: {
      lgNumber: 'LG-2026-901',
      issuingBank: 'بنك مصر',
      beneficiaryName: 'وزارة الإسكان',
      lgAmount: 300000,
      cashMarginPct: 10,
      bankCommission: 2500,
      expiryDate: '2027-01-01'
    }
  };
  const res = createResponse();

  await controller.issueBankGuarantee(req, res);

  assert.equal(res.statusCode, 201);
  assert.equal(res.body.success, true);
  assert.equal(res.body.data.bankGuarantee.lg_number, 'LG-2026-901');
  assert.equal(res.body.data.marginCalculation.cashMarginAmount, 30000);
});

test('Trade Finance Controller: releaseBankGuarantee returns cash margin and returns HTTP 200', async () => {
  ledgerService.recordAndPostJournalEntry = async (_client, params) => {
    return { id: 'je-lgr-uuid-1', entryNumber: params.entryNumber };
  };

  db.withTenantTransaction = async (companyId, fn) => {
    const mockDb = {
      async query(sql) {
        if (sql.includes('SELECT * FROM trade_finance_bank_guarantees')) {
          return {
            rows: [{
              id: 'lg-uuid-1',
              lg_number: 'LG-2026-901',
              beneficiary_name: 'وزارة الإسكان',
              cash_margin_amount: '30000.00',
              status: 'ISSUED'
            }]
          };
        }
        if (sql.includes('UPDATE trade_finance_bank_guarantees')) {
          return {
            rows: [{
              id: 'lg-uuid-1',
              status: 'RELEASED_RETURNED'
            }]
          };
        }
        return { rows: [] };
      }
    };
    return fn(mockDb);
  };

  const controller = loadController();
  const req = {
    user: { companyId: 'comp-1', branchId: 'branch-1', userId: 'user-1' },
    params: { id: 'lg-uuid-1' },
    body: { debitAccountCode: '1102' }
  };
  const res = createResponse();

  await controller.releaseBankGuarantee(req, res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.data.returnedMarginAmount, 30000);
  assert.equal(res.body.data.bankGuarantee.status, 'RELEASED_RETURNED');
});

test('Trade Finance Controller: getTradeFinanceSummary aggregates exposure and margin metrics', async () => {
  db.queryWithTenant = async (companyId, sql) => {
    if (sql.includes('FROM trade_finance_bank_guarantees')) {
      return {
        rows: [{
          total_lg_count: 5,
          active_lg_count: 4,
          total_active_lg_amount: 1200000,
          total_lg_margins: 180000,
          expiring_soon_lg_count: 1
        }]
      };
    }
    if (sql.includes('FROM trade_finance_lc_lifecycle')) {
      return {
        rows: [{
          total_lc_count: 3,
          active_lc_count: 2,
          total_active_lc_amount: 800000,
          total_lc_margins: 160000
        }]
      };
    }
    return { rows: [] };
  };

  const controller = loadController();
  const req = {
    user: { companyId: 'comp-1', branchId: 'branch-1', userId: 'user-1' }
  };
  const res = createResponse();

  await controller.getTradeFinanceSummary(req, res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.data.totalExposureLiability, 2000000); // 1.2M + 800k
  assert.equal(res.body.data.totalHeldCashMargins, 340000); // 180k + 160k
  assert.equal(res.body.data.bankGuarantees.activeCount, 4);
  assert.equal(res.body.data.bankGuarantees.expiringSoonCount, 1);
});

