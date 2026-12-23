'use strict';

const assert = require('node:assert/strict');
const { test, beforeEach, afterEach } = require('node:test');
const database = require('../dist/config/db');
const ledgerService = require('../dist/services/ledgerService');

const controllerPath = require.resolve('../dist/controllers/employeeLoansController');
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

test('createEmployeeLoan rejects invalid employee UUID, zero/negative amount, and invalid installments', async () => {
  const { createEmployeeLoan } = loadController();
  const req = {
    user: { userId: '11111111-1111-4111-8111-111111111111', companyId: '22222222-2222-4222-8222-222222222222', roleCode: 'CFO' },
    body: { employeeId: 'invalid-uuid', loanAmount: 10000, installmentsCount: 5 }
  };
  const res = createResponse();
  await createEmployeeLoan(req, res);
  assert.equal(res.statusCode, 400);
  assert.match(res.body.error, /معرّف الموظف غير صالح/);

  // Negative amount
  req.body.employeeId = '33333333-3333-4333-8333-333333333333';
  req.body.loanAmount = -500;
  const res2 = createResponse();
  await createEmployeeLoan(req, res2);
  assert.equal(res2.statusCode, 400);
  assert.match(res2.body.error, /مبلغ السلفة يجب أن يكون رقماً موجباً/);

  // Zero installments
  req.body.loanAmount = 5000;
  req.body.installmentsCount = 0;
  const res3 = createResponse();
  await createEmployeeLoan(req, res3);
  assert.equal(res3.statusCode, 400);
  assert.match(res3.body.error, /عدد الأقساط يجب أن يكون رقماً صحيحاً/);
});

test('createEmployeeLoan calculates installments with zero rounding drift and posts disbursement journal', async () => {
  const companyId = '22222222-2222-4222-8222-222222222222';
  const employeeId = '33333333-3333-4333-8333-333333333333';
  const insertedInstallments = [];
  let journalPosted = null;

  database.withTenantTransaction = async (cId, callback) => {
    const fakeClient = {
      query: async (sql, params) => {
        if (sql.includes('FROM employees')) {
          return {
            rowCount: 1,
            rows: [{ id: employeeId, emp_code: 'EMP-001', full_name: 'أحمد طارق جابر', status: 'ACTIVE', branch_id: null }]
          };
        }
        if (sql.includes('FROM employee_loans') && sql.includes('remaining_balance > 0')) {
          return { rowCount: 0, rows: [] };
        }
        if (sql.includes('INSERT INTO employee_loans')) {
          return {
            rowCount: 1,
            rows: [{
              id: 'loan-uuid-1',
              company_id: companyId,
              employee_id: employeeId,
              loan_code: params[3],
              loan_amount: params[4],
              installments_count: params[5],
              monthly_installment: params[6],
              remaining_balance: params[4],
              status: 'ACTIVE'
            }]
          };
        }
        if (sql.includes('INSERT INTO employee_loan_installments')) {
          insertedInstallments.push({
            number: params[3],
            dueDate: params[4],
            monthLabel: params[5],
            amount: params[6]
          });
          return { rowCount: 1, rows: [] };
        }
        if (sql.includes('audit_logs')) {
          return { rowCount: 1, rows: [] };
        }
        return { rowCount: 0, rows: [] };
      }
    };
    return callback(fakeClient);
  };

  ledgerService.recordAndPostJournalEntry = async (client, params) => {
    journalPosted = params;
    return { journalEntryId: 'je-uuid-1', entryNumber: params.entryNumber };
  };

  const { createEmployeeLoan } = loadController();

  // Test amount $10,000 on 3 installments -> $3333.33, $3333.33, $3333.34 = $10,000.00 exactly!
  const req = {
    user: { userId: '11111111-1111-4111-8111-111111111111', companyId, roleCode: 'CFO' },
    body: {
      employeeId,
      loanAmount: 10000,
      installmentsCount: 3,
      startDate: '2026-08-01',
      disbursementMethod: 'BANK_TRANSFER'
    }
  };
  const res = createResponse();
  await createEmployeeLoan(req, res);

  assert.equal(res.statusCode, 201);
  assert.equal(insertedInstallments.length, 3);
  const totalInstallmentSum = insertedInstallments.reduce((acc, i) => acc + i.amount, 0);
  assert.equal(Math.round(totalInstallmentSum * 100) / 100, 10000);
  assert.equal(insertedInstallments[0].amount, 3333.33);
  assert.equal(insertedInstallments[1].amount, 3333.33);
  assert.equal(insertedInstallments[2].amount, 3333.34);

  // Journal entry verification
  assert.ok(journalPosted);
  assert.equal(journalPosted.sourceModule, 'HR_LOANS');
  assert.equal(journalPosted.lines.length, 2);
  assert.equal(journalPosted.lines[0].accountCode, '1107'); // Debit Employee Loans
  assert.equal(journalPosted.lines[0].debit, 10000);
  assert.equal(journalPosted.lines[1].accountCode, '1102'); // Credit Bank
  assert.equal(journalPosted.lines[1].credit, 10000);
});

test('createEmployeeLoan rejects creating a new loan if employee already has an active unpaid loan', async () => {
  const companyId = '22222222-2222-4222-8222-222222222222';
  const employeeId = '33333333-3333-4333-8333-333333333333';

  database.withTenantTransaction = async (cId, callback) => {
    const fakeClient = {
      query: async (sql) => {
        if (sql.includes('FROM employees')) {
          return { rowCount: 1, rows: [{ id: employeeId, emp_code: 'EMP-001', full_name: 'أحمد طارق جابر', status: 'ACTIVE' }] };
        }
        if (sql.includes('FROM employee_loans') && sql.includes('remaining_balance > 0')) {
          return { rowCount: 1, rows: [{ id: 'active-loan-1', loan_code: 'LOAN-999', remaining_balance: 6000 }] };
        }
        return { rowCount: 0, rows: [] };
      }
    };
    return callback(fakeClient);
  };

  const { createEmployeeLoan } = loadController();
  const req = {
    user: { userId: '11111111-1111-4111-8111-111111111111', companyId, roleCode: 'CFO' },
    body: { employeeId, loanAmount: 5000, installmentsCount: 5 }
  };
  const res = createResponse();
  await createEmployeeLoan(req, res);

  assert.equal(res.statusCode, 409);
  assert.match(res.body.error, /ACTIVE_LOAN_EXISTS/);
});

test('previewMonthlyPayroll accurately matches due loan installments and calculates net pay', async () => {
  const companyId = '22222222-2222-4222-8222-222222222222';
  const emp1 = { id: 'emp-1', emp_code: 'E01', full_name: 'علي حسن', base_salary: 8000, allowances: 1000, social_insurance_deduction: 880 };
  const emp2 = { id: 'emp-2', emp_code: 'E02', full_name: 'سارة مراد', base_salary: 12000, allowances: 2000, social_insurance_deduction: 1540 };

  database.queryWithTenant = async (cId, sql, params) => {
    if (sql.includes('FROM hr_payroll_runs')) {
      return { rowCount: 0, rows: [] };
    }
    if (sql.includes('FROM employees')) {
      return { rowCount: 2, rows: [emp1, emp2] };
    }
    if (sql.includes('FROM employee_loan_installments')) {
      // Only emp1 has an active loan installment of $2000 in month 2026-11
      return {
        rowCount: 1,
        rows: [{
          id: 'inst-1',
          loan_id: 'loan-1',
          loan_code: 'LOAN-100',
          employee_id: 'emp-1',
          month_label: '2026-11',
          amount: 2000,
          status: 'PENDING'
        }]
      };
    }
    return { rowCount: 0, rows: [] };
  };

  const { previewMonthlyPayroll } = loadController();
  const req = {
    user: { userId: 'user-1', companyId, roleCode: 'CFO' },
    body: { monthLabel: '2026-11' }
  };
  const res = createResponse();
  await previewMonthlyPayroll(req, res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.employeesCount, 2);
  assert.equal(res.body.totalGross, 23000); // (8000+1000) + (12000+2000)
  assert.equal(res.body.totalInsurance, 2420); // 880 + 1540
  assert.equal(res.body.totalLoanDeductions, 2000); // 2000 for emp1
  assert.equal(res.body.totalNet, 18580); // 23000 - 2420 - 2000

  // Emp1 net = 9000 gross - 880 ins - 2000 loan = 6120
  assert.equal(res.body.payrollSlips[0].netSalary, 6120);
  assert.equal(res.body.payrollSlips[0].loanInstallmentDeduction, 2000);

  // Emp2 net = 14000 gross - 1540 ins - 0 loan = 12460
  assert.equal(res.body.payrollSlips[1].netSalary, 12460);
  assert.equal(res.body.payrollSlips[1].loanInstallmentDeduction, 0);
});

test('approveAndPostMonthlyPayroll updates loan installments, decrements balance, and posts balanced journal', async () => {
  const companyId = '22222222-2222-4222-8222-222222222222';
  const emp1 = { id: 'emp-1', emp_code: 'E01', full_name: 'علي حسن', base_salary: 8000, allowances: 1000, social_insurance_deduction: 880 };
  let installmentUpdated = false;
  let loanUpdated = false;
  let journalPosted = null;
  let payrollRunInserted = false;

  database.withTenantTransaction = async (cId, callback) => {
    const fakeClient = {
      query: async (sql, params) => {
        if (sql.includes('FROM hr_payroll_runs') && sql.includes('LIMIT 1')) {
          return { rowCount: 0, rows: [] };
        }
        if (sql.includes('FROM employees')) {
          return { rowCount: 1, rows: [emp1] };
        }
        if (sql.includes('FROM employee_loan_installments') && sql.includes('PENDING')) {
          return {
            rowCount: 1,
            rows: [{
              id: 'inst-1',
              parent_loan_id: 'loan-1',
              employee_id: 'emp-1',
              amount: 2000,
              month_label: '2026-11'
            }]
          };
        }
        if (sql.includes('UPDATE employee_loan_installments')) {
          installmentUpdated = true;
          return { rowCount: 1, rows: [] };
        }
        if (sql.includes('UPDATE employee_loans')) {
          loanUpdated = true;
          return { rowCount: 1, rows: [] };
        }
        if (sql.includes('INSERT INTO hr_payroll_runs')) {
          payrollRunInserted = true;
          return { rowCount: 1, rows: [{ id: 'payroll-run-1' }] };
        }
        if (sql.includes('audit_logs')) {
          return { rowCount: 1, rows: [] };
        }
        return { rowCount: 0, rows: [] };
      }
    };
    return callback(fakeClient);
  };

  ledgerService.recordAndPostJournalEntry = async (client, params) => {
    journalPosted = params;
    return { journalEntryId: 'je-payroll-1', entryNumber: params.entryNumber };
  };

  const { approveAndPostMonthlyPayroll } = loadController();
  const req = {
    user: { userId: '11111111-1111-4111-8111-111111111111', companyId, roleCode: 'CFO' },
    body: { monthLabel: '2026-11', disbursementAccountCode: '1102' }
  };
  const res = createResponse();
  await approveAndPostMonthlyPayroll(req, res);

  assert.equal(res.statusCode, 201);
  assert.ok(installmentUpdated);
  assert.ok(loanUpdated);
  assert.ok(payrollRunInserted);

  // Journal entry verification:
  // Debit 5102 = 9000
  // Credit 2103 = 880
  // Credit 1106 = 2000
  // Credit 1102 = 6120
  // Sum Debit (9000) === Sum Credit (880 + 2000 + 6120 = 9000) -> 100% Balanced!
  assert.ok(journalPosted);
  const totalDebit = journalPosted.lines.reduce((s, l) => s + (l.debit || 0), 0);
  const totalCredit = journalPosted.lines.reduce((s, l) => s + (l.credit || 0), 0);
  assert.equal(totalDebit, 9000);
  assert.equal(totalCredit, 9000);
  assert.equal(journalPosted.lines.find(l => l.accountCode === '1107').credit, 2000);
});

test('approveAndPostMonthlyPayroll rejects duplicate posting of the same month', async () => {
  const companyId = '22222222-2222-4222-8222-222222222222';

  database.withTenantTransaction = async (cId, callback) => {
    const fakeClient = {
      query: async (sql) => {
        if (sql.includes('FROM hr_payroll_runs')) {
          return { rowCount: 1, rows: [{ id: 'existing-run' }] };
        }
        return { rowCount: 0, rows: [] };
      }
    };
    return callback(fakeClient);
  };

  const { approveAndPostMonthlyPayroll } = loadController();
  const req = {
    user: { userId: 'user-1', companyId, roleCode: 'CFO' },
    body: { monthLabel: '2026-11' }
  };
  const res = createResponse();
  await approveAndPostMonthlyPayroll(req, res);

  assert.equal(res.statusCode, 409);
  assert.match(res.body.error, /PAYROLL_ALREADY_POSTED/);
});
