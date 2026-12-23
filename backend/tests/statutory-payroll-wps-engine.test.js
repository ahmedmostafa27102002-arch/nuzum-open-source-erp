'use strict';

const assert = require('node:assert/strict');
const { test, afterEach } = require('node:test');

const database = require('../dist/config/db');
const ledgerService = require('../dist/services/ledgerService');
const statutoryPayrollService = require('../dist/services/statutoryPayrollService');

const controllerPath = require.resolve('../dist/controllers/statutoryPayrollController');
const posHrControllerPath = require.resolve('../dist/controllers/posHrController');

function loadController() {
  delete require.cache[controllerPath];
  return require(controllerPath);
}

function loadPosHrController() {
  delete require.cache[controllerPath];
  delete require.cache[posHrControllerPath];
  return require(posHrControllerPath);
}

function createResponse() {
  return {
    statusCode: 200,
    body: null,
    headers: {},
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
    setHeader(key, value) {
      this.headers[key] = value;
    },
    send(content) {
      this.body = content;
      return this;
    }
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
  delete require.cache[posHrControllerPath];
});

// ============================================================================
// 1. اختبارات المحرك الحسابي للضرائب والتأمينات والصحي الشامل (Math Engine Unit Tests)
// ============================================================================

test('Progressive Income Tax: accurately computes Egyptian tax brackets with personal exemption', () => {
  const { calculateProgressiveIncomeTax } = statutoryPayrollService;

  // الحالة 1: موظف بأجر شهري خاضع 4,000 ج.م (الدخل السنوي 48,000 - إعفاء 20,000 = وعاء 28,000)
  // الوعاء (28,000) يقع بالكامل داخل الشريحة الأولى المعفاة (حتى 40,000) -> الضريبة = 0
  const taxTier1 = calculateProgressiveIncomeTax(4000, 20000);
  assert.equal(taxTier1.annualTaxableIncome, 28000);
  assert.equal(taxTier1.annualTax, 0);
  assert.equal(taxTier1.monthlyTax, 0);

  // الحالة 2: موظف بأجر شهري خاضع 6,000 ج.م (الدخل السنوي 72,000 - إعفاء 20,000 = وعاء 52,000)
  // أول 40,000 معفاة (0%)
  // المتبقي (12,000) يخضع للشريحة الثانية 10% = 1,200 ج.م سنوياً -> 100 ج.م شهرياً
  const taxTier2 = calculateProgressiveIncomeTax(6000, 20000);
  assert.equal(taxTier2.annualTaxableIncome, 52000);
  assert.equal(taxTier2.annualTax, 1200);
  assert.equal(taxTier2.monthlyTax, 100);

  // الحالة 3: موظف بأجر شهري خاضع 10,000 ج.م (الدخل السنوي 120,000 - إعفاء 20,000 = وعاء 100,000)
  // 0 إلى 40,000 (40,000): 0% = 0
  // 40,000 إلى 55,000 (15,000): 10% = 1,500
  // 55,000 إلى 70,000 (15,000): 15% = 2,250
  // 70,000 إلى 100,000 (30,000): 20% = 6,000
  // إجمالي الضريبة السنوية = 1,500 + 2,250 + 6,000 = 9,750 ج.م سنوياً
  // الضريبة الشهرية = 9,750 / 12 = 812.50 ج.م
  const taxTier3 = calculateProgressiveIncomeTax(10000, 20000);
  assert.equal(taxTier3.annualTaxableIncome, 100000);
  assert.equal(taxTier3.annualTax, 9750);
  assert.equal(taxTier3.monthlyTax, 812.50);

  // الحالة 4: موظف بدخل مرتفع 750,000 ج.م سنوياً (استبعاد الشريحة الأولى 0% واستبدالها بـ 15%)
  const highTax = calculateProgressiveIncomeTax(750000 / 12, 0);
  assert.ok(highTax.annualTax > 0);
  assert.ok(highTax.effectiveRatePct > 15);
});

test('Social Insurance: computes employee 11% and employer 18.75% with wage ceilings', () => {
  const { calculateSocialInsurance } = statutoryPayrollService;

  // مرتب عادي 8,000 ج.م (بين الحد الأدنى 2,000 والحد الأقصى 12,600)
  const normal = calculateSocialInsurance(8000, { minCap: 2000, maxCap: 12600 });
  assert.equal(normal.insuranceWage, 8000);
  assert.equal(normal.employeeInsurance, 880); // 8000 * 0.11
  assert.equal(normal.employerInsurance, 1500); // 8000 * 0.1875
  assert.equal(normal.totalInsuranceRemittance, 2380); // 880 + 1500

  // مرتب منخفض 1,500 ج.م (يرتفع إلى الحد الأدنى 2,000 ج.م)
  const low = calculateSocialInsurance(1500, { minCap: 2000, maxCap: 12600 });
  assert.equal(low.insuranceWage, 2000);
  assert.equal(low.employeeInsurance, 220); // 2000 * 0.11
  assert.equal(low.employerInsurance, 375); // 2000 * 0.1875

  // مرتب مرتفع 25,000 ج.م (يخضع لسقف الحد الأقصى 12,600 ج.م)
  const high = calculateSocialInsurance(25000, { minCap: 2000, maxCap: 12600 });
  assert.equal(high.insuranceWage, 12600);
  assert.equal(high.employeeInsurance, 1386); // 12600 * 0.11
  assert.equal(high.employerInsurance, 2362.50); // 12600 * 0.1875
});

test('Comprehensive Health Insurance: calculates employee 1% and employer 0.25% solidarity', () => {
  const { calculateComprehensiveHealthInsurance } = statutoryPayrollService;

  const res = calculateComprehensiveHealthInsurance(15000);
  assert.equal(res.employeeHealthInsurance, 150); // 15000 * 0.01
  assert.equal(res.employerHealthContribution, 37.50); // 15000 * 0.0025
  assert.equal(res.totalHealthRemittance, 187.50);
});

// ============================================================================
// 2. اختبارات المعاينة ومفردات الراتب (Statutory Payroll Preview)
// ============================================================================

test('previewStatutoryMonthlyPayroll aggregates earnings, statutory deductions, loans, and checks balance', async () => {
  const companyId = '22222222-2222-4222-8222-222222222222';
  const emp1 = {
    id: 'emp-1',
    emp_code: 'EMP-001',
    full_name: 'م. أحمد مصطفى',
    job_title: 'رئيس قطاع الحسابات',
    department: 'الإدارة المالية',
    base_salary: 12000,
    allowances: 3000,
    social_insurance_deduction: 0,
    national_id: '29001010101234',
    bank_name: 'البنك الأهلي المصري',
    bank_iban: 'EG00NBE00000000001',
    bank_code: 'NBE-EG'
  };

  const emp2 = {
    id: 'emp-2',
    emp_code: 'EMP-002',
    full_name: 'محمود جابر السعدي',
    job_title: 'مهندس موقع',
    department: 'المشاريع الهندسية',
    base_salary: 8000,
    allowances: 1000,
    social_insurance_deduction: 880,
    national_id: '29505050105678',
    bank_name: 'البنك التجاري الدولي CIB',
    bank_iban: 'EG00CIB00000000002',
    bank_code: 'CIB-EG'
  };

  database.queryWithTenant = async (cId, sql, params) => {
    if (sql.includes('FROM hr_payroll_runs')) {
      return { rowCount: 0, rows: [] };
    }
    if (sql.includes('FROM employees')) {
      return { rowCount: 2, rows: [emp1, emp2] };
    }
    if (sql.includes('FROM employee_loan_installments')) {
      // emp1 has loan installment of 1500
      return {
        rowCount: 1,
        rows: [{
          id: 'inst-1',
          loan_id: 'loan-1',
          loan_code: 'LOAN-2026-09',
          employee_id: 'emp-1',
          amount: 1500,
          status: 'PENDING'
        }]
      };
    }
    if (sql.includes('FROM hr_daily_attendance_sheets')) {
      // emp2 has 200 penalties and 400 overtime
      return {
        rowCount: 1,
        rows: [{
          employee_id: 'emp-2',
          total_penalties: 200,
          total_overtime: 400
        }]
      };
    }
    return { rowCount: 0, rows: [] };
  };

  const { previewStatutoryMonthlyPayroll } = loadController();
  const req = {
    user: { userId: 'u1', companyId, roleCode: 'CFO' },
    body: { monthLabel: '2026-11' }
  };
  const res = createResponse();
  await previewStatutoryMonthlyPayroll(req, res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.monthLabel, '2026-11');
  assert.equal(res.body.isAlreadyPosted, false);
  assert.equal(res.body.employeesCount, 2);

  // Financial summary verification:
  // emp1: gross = 15000, capped insurance wage = 12600 -> emp insurance = 1386, employer ins = 2362.50
  //       taxable = 15000 - 1386 = 13614 -> annual = 163368 - 20000 = 143368
  //       tax: 40k@0 + 15k@10%(1500) + 15k@15%(2250) + 73368@20%(14673.60) = 18423.60 / 12 = 1535.30
  //       health = 150 (emp) + 37.50 (employer)
  //       loan = 1500
  //       net = 15000 - 1386 - 1535.30 - 150 - 1500 = 10428.70
  assert.ok(res.body.financialSummary.totalGross > 0);
  assert.ok(res.body.financialSummary.totalNet > 0);
  assert.ok(res.body.financialSummary.totalIncomeTax > 0);
  assert.ok(res.body.financialSummary.totalEmployeeInsurance > 0);
  assert.ok(res.body.financialSummary.totalEmployerInsurance > 0);
  assert.equal(res.body.financialSummary.totalLoanDeductions, 1500);

  // Double-entry mathematical balance verification
  assert.equal(res.body.auditAndBalanceCheck.isJournalBalanced, true);
  assert.equal(res.body.auditAndBalanceCheck.variance, 0);

  // WPS summary
  assert.equal(res.body.wpsSummary.recordsCount, 2);
  assert.match(res.body.wpsSummary.fileReference, /^WPS-/);
});

// ============================================================================
// 3. اعتماد وترحيل مسير الرواتب (Approve and Post Statutory Payroll)
// ============================================================================

test('approveAndPostStatutoryMonthlyPayroll posts balanced journal, updates loan, and stores WPS run', async () => {
  const companyId = '22222222-2222-4222-8222-222222222222';
  const emp1 = {
    id: 'emp-1',
    emp_code: 'EMP-001',
    full_name: 'علي حسن السويفي',
    job_title: 'مدير مشتريات',
    department: 'المشتريات',
    base_salary: 10000,
    allowances: 2000,
    social_insurance_deduction: 1100,
    national_id: '29101010104444',
    bank_name: 'البنك التجاري الدولي CIB',
    bank_iban: 'EG00CIB00000000010',
    bank_code: 'CIB-EG',
    insurance_wage: 10000
  };

  let loanUpdated = false;
  let installmentUpdated = false;
  let postedJournal = null;
  let payrollRunInserted = false;

  database.withTenantTransaction = async (cId, callback) => {
    const fakeClient = {
      query: async (sql, params) => {
        if (sql.includes('FROM hr_payroll_runs') && sql.includes('LIMIT 1')) {
          return { rowCount: 0, rows: [] };
        }
        if (sql.includes('FROM companies')) {
          return { rowCount: 1, rows: [{ id: companyId, name_ar: 'شركة النظم الحديثة للتطوير', tax_number: '100-244-990' }] };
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
              loan_code: 'LOAN-100',
              employee_id: 'emp-1',
              amount: 1000
            }]
          };
        }
        if (sql.includes('FROM hr_daily_attendance_sheets')) {
          return { rowCount: 0, rows: [] };
        }
        if (sql.includes('UPDATE employee_loan_installments')) {
          installmentUpdated = true;
          return { rowCount: 1, rows: [] };
        }
        if (sql.includes('UPDATE employee_loans')) {
          loanUpdated = true;
          return { rowCount: 1, rows: [] };
        }
        if (sql.includes('UPDATE hr_daily_attendance_sheets')) {
          return { rowCount: 1, rows: [] };
        }
        if (sql.includes('INSERT INTO hr_payroll_runs')) {
          payrollRunInserted = true;
          return { rowCount: 1, rows: [{ id: 'run-1', month_label: '2026-11' }] };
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
    postedJournal = params;
    return { journalEntryId: 'je-payroll-stat-1', entryNumber: params.entryNumber };
  };

  const { approveAndPostStatutoryMonthlyPayroll } = loadController();
  const req = {
    user: { userId: '11111111-1111-4111-8111-111111111111', companyId, roleCode: 'CFO' },
    body: { monthLabel: '2026-11', disbursementAccountCode: '1102' }
  };
  const res = createResponse();
  await approveAndPostStatutoryMonthlyPayroll(req, res);

  assert.equal(res.statusCode, 201);
  assert.ok(installmentUpdated, 'Loan installment must be updated to PAID');
  assert.ok(loanUpdated, 'Parent loan remaining balance must be reduced');
  assert.ok(payrollRunInserted, 'Payroll run record must be inserted');
  assert.ok(postedJournal, 'Balanced journal must be posted');

  // Verify journal lines balance:
  // sum(debit) === sum(credit) to the exact cent
  const totalDebit = postedJournal.lines.reduce((s, l) => s + (l.debit || 0), 0);
  const totalCredit = postedJournal.lines.reduce((s, l) => s + (l.credit || 0), 0);
  assert.ok(Math.abs(totalDebit - totalCredit) < 0.01, `Unbalanced! Debit=${totalDebit}, Credit=${totalCredit}`);

  // Must have debit lines for Gross (5102) and Employer Insurance (5102)
  const debit5102 = postedJournal.lines.filter(l => l.accountCode === '5102' && l.debit > 0);
  assert.ok(debit5102.length >= 2, 'Must have debit lines for Salaries and Employer Insurance');

  // Must have credit lines for:
  // 1102 (Net pay), 2106 (Tax), 2103 (Social Insurance 29.75%), 2105 (Health 1.25%), 1106 (Loan)
  const credit1102 = postedJournal.lines.find(l => l.accountCode === '1102' && l.credit > 0);
  const credit2106 = postedJournal.lines.find(l => l.accountCode === '2106' && l.credit > 0);
  const credit2103 = postedJournal.lines.find(l => l.accountCode === '2103' && l.credit > 0);
  const credit2105 = postedJournal.lines.find(l => (l.accountCode === '2105' || l.accountCode === '2104') && l.credit > 0);
  const credit1106 = postedJournal.lines.find(l => (l.accountCode === '1106' || l.accountCode === '1107') && l.credit > 0);

  assert.ok(credit1102, 'Must credit bank 1102 for net salary');
  assert.ok(credit2106, 'Must credit tax authority 2106 for income tax');
  assert.ok(credit2103, 'Must credit social insurance 2103 for combined 29.75%');
  assert.ok(credit2105, 'Must credit health insurance for 1.25%');
  assert.ok(credit1106, 'Must credit loan receivable 1106 for 1000 EGP installment');
  assert.equal(credit1106.credit, 1000);
});

// ============================================================================
// 4. تصدير ملف حماية الأجور (WPS SIF / CSV Export)
// ============================================================================

test('exportWpsSifFile returns valid SIF text and CSV formats', async () => {
  const companyId = '22222222-2222-4222-8222-222222222222';
  const mockRun = {
    id: 'run-1',
    company_id: companyId,
    month_label: '2026-11',
    tax_number: '100-244-990',
    company_name: 'شركة النظم الذكية',
    details_json: JSON.stringify([
      {
        empCode: 'EMP-01',
        fullName: 'أحمد محمود',
        nationalId: '29001010101234',
        bankIban: 'EG00CIB0001',
        bankCode: 'CIB-EG',
        netSalary: 8500,
        baseSalary: 8000,
        allowances: 1000,
        overtimeAmount: 0,
        totalDeductions: 500
      }
    ])
  };

  database.queryWithTenant = async (cId, sql) => {
    if (sql.includes('FROM hr_payroll_runs')) {
      return { rowCount: 1, rows: [mockRun] };
    }
    return { rowCount: 0, rows: [] };
  };

  const { exportWpsSifFile } = loadController();

  // Test SIF format (text/plain)
  const reqSif = {
    user: { userId: 'u1', companyId, roleCode: 'CFO' },
    query: { month: '2026-11', format: 'txt' }
  };
  const resSif = createResponse();
  await exportWpsSifFile(reqSif, resSif);

  assert.equal(resSif.statusCode, 200);
  assert.match(resSif.body, /^SCR,100-244-990,CIB-EG,2026-11/);
  assert.match(resSif.body, /EDR,EMP-01,29001010101234,EG00CIB0001,CIB-EG,8500\.00/);

  // Test CSV format
  const reqCsv = {
    user: { userId: 'u1', companyId, roleCode: 'CFO' },
    query: { month: '2026-11', format: 'csv' }
  };
  const resCsv = createResponse();
  await exportWpsSifFile(reqCsv, resCsv);

  assert.equal(resCsv.statusCode, 200);
  assert.match(resCsv.body, /كود الموظف,اسم الموظف,الرقم القومي/);
  assert.match(resCsv.body, /EMP-01,"أحمد محمود",29001010101234/);
});

// ============================================================================
// 5. استرجاع إعدادات وشرائح الضرائب (getStatutoryTaxConfig)
// ============================================================================

test('getStatutoryTaxConfig returns accurate Egyptian statutory brackets and rules', async () => {
  const { getStatutoryTaxConfig } = loadController();
  const req = { user: { userId: 'u1', companyId: 'c1' } };
  const res = createResponse();

  await getStatutoryTaxConfig(req, res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.config.annualPersonalExemption, 20000);
  assert.equal(res.body.socialInsuranceRules.employeeRatePct, 11);
  assert.equal(res.body.socialInsuranceRules.employerRatePct, 18.75);
  assert.equal(res.body.socialInsuranceRules.totalInsurancePct, 29.75);
  assert.equal(res.body.healthInsuranceRules.employeeRatePct, 1);
  assert.equal(res.body.healthInsuranceRules.employerRatePct, 0.25);
  assert.equal(res.body.taxBrackets.length, 7);
});

// ============================================================================
// 6. التحقق من التوافق الخلفي لـ posHrController.runMonthlyPayroll
// ============================================================================

test('posHrController.runMonthlyPayroll preserves 501 on unvalidated calls and executes on validated', async () => {
  const { runMonthlyPayroll } = loadPosHrController();

  // الحالة 1: استدعاء بدون validatedApprovedRun (يطابق بالضبط اختبار branch-scope.test.js)
  const reqUnvalidated = {
    user: { userId: 'u1', companyId: 'c1' },
    body: { monthLabel: '2026-10' }
  };
  const resUnvalidated = createResponse();
  await runMonthlyPayroll(reqUnvalidated, resUnvalidated);

  assert.equal(resUnvalidated.statusCode, 501);
  assert.equal(resUnvalidated.body.code, 'PAYROLL_VALIDATION_NOT_IMPLEMENTED');

  // الحالة 2: استدعاء مع validatedApprovedRun: true (يتم توجيهه للاعتماد القانوني)
  database.withTenantTransaction = async (cId, callback) => {
    return {
      payrollRun: { id: 'run-100', month_label: '2026-10' },
      journalEntry: { journalEntryId: 'je-1', entryNumber: 'JE-PAY-001' }
    };
  };
  const { runMonthlyPayroll: runValidated } = loadPosHrController();
  const reqValidated = {
    user: { userId: '11111111-1111-4111-8111-111111111111', companyId: '22222222-2222-4222-8222-222222222222', roleCode: 'HR_MANAGER' },
    body: { monthLabel: '2026-10', validatedApprovedRun: true }
  };
  const resValidated = createResponse();
  await runValidated(reqValidated, resValidated);
  assert.equal(resValidated.statusCode, 201);
});

// ============================================================================
// 7. اختبار استيراد الموظفين المجمع بقاعدة البيانات السحابية (Bulk Employee Import)
// ============================================================================

test('posHrController.bulkCreateEmployees inserts employees in batch with transaction and audit log', async () => {
  const companyId = '22222222-2222-4222-8222-222222222222';
  const branchId = '33333333-3333-4333-8333-333333333333';
  const executedInserts = [];

  database.withTenantTransaction = async (cId, callback) => {
    const mockClient = {
      async query(sql, params) {
        if (sql.includes('SELECT id, code FROM branches')) {
          return { rowCount: 1, rows: [{ id: branchId, code: 'BR-CAI' }] };
        }
        if (sql.includes('INSERT INTO employees')) {
          executedInserts.push({ sql, params });
          return {
            rows: [{
              id: 'emp-' + params[2],
              emp_code: params[2],
              full_name: params[3],
              base_salary: params[6]
            }]
          };
        }
        if (sql.includes('INSERT INTO audit_logs')) {
          return { rows: [] };
        }
        return { rows: [] };
      }
    };
    return callback(mockClient);
  };

  const { bulkCreateEmployees } = loadPosHrController();

  // 1. استدعاء بدون مصفوفة موظفين يجب أن يرفض بـ 400
  const reqEmpty = {
    user: { userId: 'u1', companyId, branchId, roleCode: 'HR_MANAGER' },
    body: { employees: [] }
  };
  const resEmpty = createResponse();
  await bulkCreateEmployees(reqEmpty, resEmpty);
  assert.equal(resEmpty.statusCode, 400);

  // 2. استدعاء مع 3 موظفين يجب أن ينفذ 3 عمليات إدراج ويرجع 201
  const reqValid = {
    user: { userId: 'u1', companyId, branchId, roleCode: 'HR_MANAGER' },
    body: {
      employees: [
        { empCode: 'DS-001', fullName: 'م. طارق المنشاوي', jobTitle: 'مدير مشروع', baseSalary: 25000, branch: 'BR-CAI' },
        { empCode: 'DS-002', fullName: 'م. سارة حسنين', jobTitle: 'مهندس معماري', baseSalary: 18000, branch: 'BR-CAI' },
        { empCode: 'DS-003', fullName: 'أ. محمود الجمل', jobTitle: 'مشرف تنفيذ', baseSalary: 10000, branch: 'BR-CAI' }
      ]
    }
  };
  const resValid = createResponse();
  await bulkCreateEmployees(reqValid, resValid);

  assert.equal(resValid.statusCode, 201);
  assert.equal(resValid.body.success, true);
  assert.equal(resValid.body.count, 3);
  assert.equal(executedInserts.length, 3);
  assert.equal(executedInserts[0].params[2], 'DS-001');
});
