'use strict';

const assert = require('node:assert/strict');
const { test, afterEach } = require('node:test');
const database = require('../dist/config/db');
const ledgerService = require('../dist/services/ledgerService');

const controllerPath = require.resolve('../dist/controllers/bioTimeAttendanceLeavesController');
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

test('Biometric Punches Import & Daily Attendance: imports punches with deduplication and computes hours, late penalty, and overtime', async () => {
  const reqUser = {
    userId: 'u-hr-1',
    companyId: 'comp-hr-10',
    branchId: '22222222-2222-4222-8222-222222222201',
    fullName: 'مسؤول الموارد البشرية',
    roleCode: 'OWNER'
  };

  const empId = 'a1b2c3d4-e5f6-7a8b-9c0d-1e2f3a4b5c6d';

  // 1. Validation: Empty punches array
  {
    const { importBiometricPunches } = loadController();
    const req = { user: reqUser, body: { punches: [] } };
    const res = createResponse();
    await importBiometricPunches(req, res);
    assert.equal(res.statusCode, 400);
    assert.match(res.body.error, /يجب تزويد قائمة تحتوي على حركة بصمة واحدة/);
  }

  // 2. Success: Import punches with deduplication
  {
    let insertedPunchesCount = 0;
    database.withTenantTransaction = async (companyId, callback) => {
      const mockClient = {
        query: async (sql, params) => {
          if (sql.includes('INSERT INTO hr_biometric_punches')) {
            insertedPunchesCount++;
            return { rows: [{ id: 'punch-' + insertedPunchesCount }] };
          }
          return { rows: [] };
        }
      };
      return callback(mockClient);
    };
    database.writeAuditLog = async () => {};

    const { importBiometricPunches } = loadController();
    const req = {
      user: reqUser,
      body: {
        punches: [
          { employeeId: empId, punchTime: '2026-11-02T09:35:00.000Z', punchType: 'CHECK_IN' },
          { employeeId: empId, punchTime: '2026-11-02T19:00:00.000Z', punchType: 'CHECK_OUT' }
        ]
      }
    };
    const res = createResponse();
    await importBiometricPunches(req, res);

    assert.equal(res.statusCode, 201);
    assert.equal(res.body.status, 'SUCCESS');
    assert.equal(res.body.importedCount, 2);
  }

  // 3. Compute Daily Attendance with Late Penalty & Overtime
  {
    database.withTenantTransaction = async (companyId, callback) => {
      const mockClient = {
        query: async (sql, params) => {
          if (sql.includes('FROM employees WHERE id = $1')) {
            return {
              rows: [{
                id: empId,
                emp_code: 'EMP-101',
                full_name: 'أحمد محمود عبد الله',
                base_salary: 9000.00,
                allowances: 0.00
              }]
            };
          }
          if (sql.includes('FROM hr_shifts')) {
            return {
              rows: [{
                id: 'shift-1',
                start_time: '09:00:00',
                end_time: '17:00:00',
                grace_period_minutes: 15,
                work_hours: 8.00
              }]
            };
          }
          if (sql.includes('FROM hr_biometric_punches')) {
            return {
              rows: [
                { punch_type: 'CHECK_IN', punch_time: '2026-11-02T09:35:00.000Z' },
                { punch_type: 'CHECK_OUT', punch_time: '2026-11-02T19:00:00.000Z' }
              ]
            };
          }
          if (sql.includes('FROM hr_leave_requests')) {
            return { rows: [] }; // No leave
          }
          if (sql.includes('INSERT INTO hr_daily_attendance_sheets')) {
            return {
              rows: [{
                employee_id: empId,
                work_date: params[4],
                check_in_time: params[5],
                check_out_time: params[6],
                actual_hours: params[7],
                late_minutes: params[9],
                overtime_hours: params[11],
                attendance_status: params[12],
                penalty_deduction: params[13],
                overtime_compensation: params[14]
              }]
            };
          }
          return { rows: [] };
        }
      };
      return callback(mockClient);
    };

    const { computeDailyAttendanceAndPenalties } = loadController();
    const req = {
      user: reqUser,
      body: { employeeId: empId, workDate: '2026-11-02' }
    };
    const res = createResponse();
    await computeDailyAttendanceAndPenalties(req, res);

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.status, 'SUCCESS');
    assert.equal(res.body.dailyWage, 300.00); // 9000 / 30
    assert.equal(res.body.hourlyWage, 37.50); // 300 / 8

    const sheet = res.body.sheet;
    assert.equal(sheet.attendance_status, 'LATE');
    assert.equal(sheet.late_minutes, 35);
    // Late 35 min > 15 grace <= 60 min => quarter day penalty = 300 * 0.25 = 75
    assert.equal(sheet.penalty_deduction, 75.00);
    // Actual hours: 09:35 to 19:00 = 9.42 hours - 8.00 expected = 1.42 overtime hours
    assert.ok(sheet.actual_hours > 8.00);
    assert.ok(sheet.overtime_compensation > 0);
  }
});

test('Leave Management: approves annual leave, decrements balance, and computes unpaid leave salary deduction', async () => {
  const reqUser = {
    userId: 'u-hr-2',
    companyId: 'comp-hr-20',
    branchId: 'br-cai',
    fullName: 'مدير الموارد البشرية',
    roleCode: 'ADMIN'
  };

  const empId = 'b2c3d4e5-f6a7-8b9c-0d1e-2f3a4b5c6d7e';

  // Case A: Annual Leave 5 days with sufficient balance
  {
    let leaveBalanceUpdated = false;
    database.withTenantTransaction = async (companyId, callback) => {
      const mockClient = {
        query: async (sql, params) => {
          if (sql.includes('FROM employees WHERE id = $1')) {
            return {
              rows: [{
                id: empId,
                emp_code: 'EMP-202',
                full_name: 'محمد علي عثمان',
                base_salary: 6000.00,
                annual_leave_days_entitlement: 21
              }]
            };
          }
          if (sql.includes('FROM hr_leave_balances')) {
            return {
              rows: [{
                id: 'bal-1',
                remaining_days: 21.00,
                taken_paid_days: 0.00,
                taken_unpaid_days: 0.00
              }]
            };
          }
          if (sql.includes('UPDATE hr_leave_balances')) {
            leaveBalanceUpdated = true;
            return { rowCount: 1 };
          }
          if (sql.includes('INSERT INTO hr_leave_requests')) {
            return {
              rows: [{
                request_code: params[3],
                leave_type: params[4],
                days_count: params[7],
                paid_status: params[8],
                salary_deduction_amount: params[9],
                status: 'APPROVED'
              }]
            };
          }
          return { rows: [] };
        }
      };
      return callback(mockClient);
    };
    database.writeAuditLog = async () => {};

    const { submitAndApproveLeaveRequest } = loadController();
    const req = {
      user: reqUser,
      body: {
        employeeId: empId,
        leaveType: 'ANNUAL',
        startDate: '2026-11-10',
        endDate: '2026-11-14',
        daysCount: 5,
        reason: 'إجازة سنوية اعتيادية'
      }
    };
    const res = createResponse();
    await submitAndApproveLeaveRequest(req, res);

    assert.equal(res.statusCode, 201);
    assert.equal(res.body.status, 'APPROVED');
    assert.equal(res.body.remainingDays, 16.00); // 21 - 5 = 16
    assert.equal(res.body.deductionAmount, 0.00);
    assert.ok(leaveBalanceUpdated);
  }

  // Case B: Insufficient Annual Leave Balance Rejection
  {
    database.withTenantTransaction = async (companyId, callback) => {
      const mockClient = {
        query: async (sql) => {
          if (sql.includes('FROM employees')) {
            return { rows: [{ id: empId, full_name: 'محمد', base_salary: 6000 }] };
          }
          if (sql.includes('FROM hr_leave_balances')) {
            return { rows: [{ id: 'bal-2', remaining_days: 2.00 }] }; // Only 2 days left
          }
          return { rows: [] };
        }
      };
      return callback(mockClient);
    };

    const { submitAndApproveLeaveRequest } = loadController();
    const req = {
      user: reqUser,
      body: {
        employeeId: empId,
        leaveType: 'ANNUAL',
        startDate: '2026-11-10',
        endDate: '2026-11-15',
        daysCount: 6
      }
    };
    const res = createResponse();
    await submitAndApproveLeaveRequest(req, res);

    assert.equal(res.statusCode, 500);
    assert.match(res.body.error, /INSUFFICIENT_LEAVE_BALANCE/);
  }

  // Case C: Unpaid Leave 3 days (Daily wage 200 => 600 deduction)
  {
    database.withTenantTransaction = async (companyId, callback) => {
      const mockClient = {
        query: async (sql, params) => {
          if (sql.includes('FROM employees')) {
            return { rows: [{ id: empId, full_name: 'محمد', base_salary: 6000.00 }] };
          }
          if (sql.includes('FROM hr_leave_balances')) {
            return { rows: [{ id: 'bal-3', remaining_days: 10.00 }] };
          }
          if (sql.includes('UPDATE hr_leave_balances') || sql.includes('INSERT INTO hr_leave_requests')) {
            return {
              rows: [{
                paid_status: 'UNPAID',
                days_count: 3,
                salary_deduction_amount: 600.00
              }]
            };
          }
          return { rows: [] };
        }
      };
      return callback(mockClient);
    };
    database.writeAuditLog = async () => {};

    const { submitAndApproveLeaveRequest } = loadController();
    const req = {
      user: reqUser,
      body: {
        employeeId: empId,
        leaveType: 'UNPAID',
        startDate: '2026-11-20',
        endDate: '2026-11-22',
        daysCount: 3
      }
    };
    const res = createResponse();
    await submitAndApproveLeaveRequest(req, res);

    assert.equal(res.statusCode, 201);
    assert.equal(res.body.deductionAmount, 600.00); // 6000 / 30 = 200 * 3 = 600
  }
});

test('Monthly EOSB Gratuity Provision: calculates active employees accrual and posts balanced double-entry journal', async () => {
  const reqUser = {
    userId: 'u-hr-3',
    companyId: 'comp-hr-30',
    branchId: '22222222-2222-4222-8222-222222222201',
    fullName: 'المدير المالي',
    roleCode: 'OWNER'
  };

  let postedJournal = null;

  database.withTenantTransaction = async (companyId, callback) => {
    const mockClient = {
      query: async (sql) => {
        if (sql.includes('FROM employees WHERE company_id = $1 AND status = \'ACTIVE\'')) {
          return {
            rows: [
              // Employee 1: 3 years service, gross 12,000 => factor 0.5 => (12,000 * 0.5) / 12 = 500
              {
                id: 'e1',
                emp_code: 'EMP-01',
                full_name: 'خالد عبد الرحمن',
                base_salary: 10000.00,
                allowances: 2000.00,
                hire_date: '2023-11-02' // 3 years
              },
              // Employee 2: 7 years service, gross 24,000 => factor 1.0 => (24,000 * 1.0) / 12 = 2,000
              {
                id: 'e2',
                emp_code: 'EMP-02',
                full_name: 'سارة إبراهيم',
                base_salary: 20000.00,
                allowances: 4000.00,
                hire_date: '2019-11-02' // 7 years
              }
            ]
          };
        }
        return { rows: [] };
      }
    };
    return callback(mockClient);
  };

  ledgerService.recordAndPostJournalEntry = async (client, params) => {
    postedJournal = params;
    return { id: 'je-eosb-prov-1', ...params };
  };

  database.writeAuditLog = async () => {};

  const { calculateAndPostEosbMonthlyProvision } = loadController();
  const req = {
    user: reqUser,
    body: { provisionMonth: '2026-11' }
  };
  const res = createResponse();
  await calculateAndPostEosbMonthlyProvision(req, res);

  assert.equal(res.statusCode, 201);
  assert.equal(res.body.status, 'POSTED');
  assert.equal(res.body.employeesCount, 2);
  assert.equal(res.body.totalMonthlyProvision, 2500.00); // 500 + 2000 = 2500

  // Verify journal double-entry balance:
  // Debit 5104 (EOSB Expense): 2,500
  // Credit 2105 (EOSB Provision Liability): 2,500
  assert.ok(postedJournal);
  const debitLine = postedJournal.lines.find(l => l.accountCode === '5104');
  const creditLine = postedJournal.lines.find(l => l.accountCode === '2105');
  assert.ok(debitLine && creditLine);
  assert.equal(debitLine.debit, 2500.00);
  assert.equal(creditLine.credit, 2500.00);
  assert.equal(debitLine.debit, creditLine.credit);
});

test('Final EOSB Settlement: calculates statutory gratuity, offsets active employee loan, and posts balanced journal', async () => {
  const reqUser = {
    userId: 'u-hr-4',
    companyId: 'comp-hr-40',
    branchId: '22222222-2222-4222-8222-222222222201',
    fullName: 'المدير المالي',
    roleCode: 'OWNER'
  };

  const empId = 'c3d4e5f6-a7b8-9c0d-1e2f-3a4b5c6d7e8f';
  let postedJournal = null;
  let employeeTerminated = false;
  let loanPaidOff = false;
  let terminationUpdateParams = null;

  database.withTenantTransaction = async (companyId, callback) => {
    const mockClient = {
      query: async (sql, params) => {
        if (sql.includes('FROM employees WHERE id = $1')) {
          return {
            rows: [{
              id: empId,
              emp_code: 'EMP-404',
              full_name: 'كريم محمود يوسف',
              base_salary: 10000.00,
              allowances: 0.00,
              hire_date: '2020-11-02' // Exactly 6 years up to 2026-11-02
            }]
          };
        }
        if (sql.includes('FROM employee_loans')) {
          // Employee has an active loan of 5,000 remaining
          return {
            rows: [{
              id: 'loan-404',
              loan_code: 'LOAN-404',
              remaining_balance: 5000.00
            }]
          };
        }
        if (sql.includes('UPDATE employee_loans')) {
          loanPaidOff = true;
          return { rowCount: 1 };
        }
        if (sql.includes('UPDATE employees SET status = \'TERMINATED\'') && sql.includes('company_id')) {
          employeeTerminated = true;
          terminationUpdateParams = params;
          return { rowCount: 1 };
        }
        if (sql.includes('INSERT INTO hr_eosb_settlements')) {
          return {
            rows: [{
              settlement_code: params[3],
              gross_eosb_amount: params[11],
              active_loan_deduction: params[12],
              net_settlement_payable: params[13]
            }]
          };
        }
        return { rows: [] };
      }
    };
    return callback(mockClient);
  };

  ledgerService.recordAndPostJournalEntry = async (client, params) => {
    postedJournal = params;
    return { id: 'je-eosb-settle-1', ...params };
  };

  database.writeAuditLog = async () => {};

  const { settleEmployeeEndOfService } = loadController();
  const req = {
    user: reqUser,
    body: {
      employeeId: empId,
      terminationDate: '2026-11-02',
      terminationReason: 'END_OF_CONTRACT',
      disbursementAccountCode: '1102'
    }
  };
  const res = createResponse();
  await settleEmployeeEndOfService(req, res);

  assert.equal(res.statusCode, 201);
  assert.equal(res.body.status, 'SETTLED');
  assert.deepEqual(terminationUpdateParams, [empId, reqUser.companyId]);

  // Calculations for 6 years service, gross 10,000:
  // First 5 years: 5 * 0.5 * 10,000 = 25,000
  // Year 6: 1 * 1.0 * 10,000 = 10,000
  // Total Gross EOSB = 35,000.00
  // Active Loan Offset = 5,000.00
  // Net Payable = 30,000.00
  assert.equal(res.body.grossEosbAmount, 35000.00);
  assert.equal(res.body.activeLoanDeduction, 5000.00);
  assert.equal(res.body.netSettlementPayable, 30000.00);
  assert.ok(employeeTerminated);
  assert.ok(loanPaidOff);

  // Verify journal double-entry balance:
  // Debit 2105 (EOSB Liability): 35,000
  // Credit 1102 (Bank): 30,000
  // Credit 1101 (Loan recovery): 5,000
  assert.ok(postedJournal);
  const totalDebit = postedJournal.lines.reduce((s, l) => s + (l.debit || 0), 0);
  const totalCredit = postedJournal.lines.reduce((s, l) => s + (l.credit || 0), 0);
  assert.equal(totalDebit, 35000.00);
  assert.equal(totalCredit, 35000.00);
  assert.equal(totalDebit, totalCredit);
});

test('Bio-Time Dashboard Summary: aggregates attendance metrics, active leaves, and total settled gratuities', async () => {
  const reqUser = {
    userId: 'u-hr-5',
    companyId: 'comp-hr-50',
    fullName: 'مدير النظام',
    roleCode: 'ADMIN'
  };

  database.queryWithTenant = async (companyId, sql) => {
    if (sql.includes('SELECT COUNT(*) AS total_count FROM employees')) {
      return { rows: [{ total_count: 50 }] };
    }
    if (sql.includes('SELECT COUNT(DISTINCT employee_id) AS present_count')) {
      return { rows: [{ present_count: 42 }] };
    }
    if (sql.includes('SELECT COUNT(*) AS active_leaves')) {
      return { rows: [{ active_leaves: 3 }] };
    }
    if (sql.includes('SELECT COALESCE(SUM(gross_eosb_amount)')) {
      return { rows: [{ total_eosb_settled: 125000.00 }] };
    }
    if (sql.includes('FROM hr_biometric_punches')) {
      return { rows: [{ id: 'p1', punch_time: '2026-11-02T09:00:00Z', full_name: 'أحمد' }] };
    }
    if (sql.includes('FROM hr_leave_requests')) {
      return { rows: [{ id: 'l1', leave_type: 'ANNUAL', full_name: 'محمد' }] };
    }
    return { rows: [] };
  };

  const { getBioTimeAndHrSummary } = loadController();
  const req = { user: reqUser };
  const res = createResponse();
  await getBioTimeAndHrSummary(req, res);

  assert.equal(res.statusCode, 200);
  const summary = res.body.summary;
  assert.equal(summary.totalEmployees, 50);
  assert.equal(summary.presentToday, 42);
  assert.equal(summary.onLeaveToday, 3);
  assert.equal(summary.absentToday, 5); // 50 - 42 - 3 = 5
  assert.equal(summary.totalEosbSettled, 125000.00);
});
