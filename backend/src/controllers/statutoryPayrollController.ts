import { Response } from 'express';
import { AuthRequest } from '../middleware/auth';
import { isValidUuid } from '../middleware/rbac';
import { queryWithTenant, withTenantTransaction, writeAuditLog } from '../config/db';
import { recordAndPostJournalEntry, round2 } from '../services/ledgerService';
import {
  DEFAULT_EGYPT_STATUTORY_CONFIG,
  calculateProgressiveIncomeTax,
  calculateSocialInsurance,
  calculateComprehensiveHealthInsurance,
  calculateStatutoryEmployeePayslip,
  generateStatutoryPayrollJournalLines,
  generateWageProtectionFile,
  StatutoryPayslipResult,
  StatutoryPayrollConfig
} from '../services/statutoryPayrollService';

/**
 * استرجاع إعدادات وشرائح الضرائب والتأمينات القانونية المعتمدة
 */
export async function getStatutoryTaxConfig(req: AuthRequest, res: Response) {
  return res.json({
    regime: 'EGYPT_STATUTORY_LAW_148_2019_AND_LAW_7_2024',
    title: 'منظومة ضرائب كسب العمل والتأمينات الاجتماعية والتأمين الصحي الشامل',
    config: DEFAULT_EGYPT_STATUTORY_CONFIG,
    taxBrackets: [
      { label: 'الشريحة الأولى (معفاة)', min: 0, max: 40000, ratePct: 0 },
      { label: 'الشريحة الثانية', min: 40000, max: 55000, ratePct: 10 },
      { label: 'الشريحة الثالثة', min: 55000, max: 70000, ratePct: 15 },
      { label: 'الشريحة الرابعة', min: 70000, max: 200000, ratePct: 20 },
      { label: 'الشريحة الخامسة', min: 200000, max: 400000, ratePct: 22.5 },
      { label: 'الشريحة السادسة', min: 400000, max: 1200000, ratePct: 25 },
      { label: 'الشريحة السابعة (أعلى شريحة)', min: 1200000, max: null, ratePct: 27.5 }
    ],
    socialInsuranceRules: {
      employeeRatePct: 11,
      employerRatePct: 18.75,
      totalInsurancePct: 29.75,
      minWage: DEFAULT_EGYPT_STATUTORY_CONFIG.minInsuranceWage,
      maxWage: DEFAULT_EGYPT_STATUTORY_CONFIG.maxInsuranceWage
    },
    healthInsuranceRules: {
      employeeRatePct: 1,
      employerRatePct: 0.25,
      totalHealthPct: 1.25
    }
  });
}

function getMonthDateBounds(normalizedMonth: string): { start: string; end: string } {
  const parts = normalizedMonth.split('-');
  const year = parseInt(parts[0], 10);
  const month = parseInt(parts[1], 10);
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const padDay = String(lastDay).padStart(2, '0');
  return {
    start: `${normalizedMonth}-01`,
    end: `${normalizedMonth}-${padDay}`
  };
}

/**
 * معاينة مسير الرواتب القانوني وحساب الضرائب والشرائح والتأمينات وأقساط السلف والجزاءات
 */
export async function previewStatutoryMonthlyPayroll(req: AuthRequest, res: Response) {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const { monthLabel, branchId } = req.body;
  const normalizedMonth = String(monthLabel || new Date().toISOString().slice(0, 7)).trim();

  if (!/^\d{4}-\d{2}$/.test(normalizedMonth)) {
    return res.status(400).json({ error: 'صيغة الشهر غير صالحة؛ استخدم YYYY-MM (مثال: 2026-11).' });
  }

  const userRole = String(user.roleCode || (user as any).role || '').trim().toUpperCase();
  const isSensitiveHrAllowed = ['OWNER', 'CFO', 'HR', 'HR_MANAGER'].includes(userRole);
  if (!isSensitiveHrAllowed) {
    return res.status(403).json({
      code: 'FORBIDDEN_SENSITIVE_HR',
      error: 'معاينة واعتماد مسير الرواتب والبيانات المالية للموظفين مخصصة حصرياً للمالك والإدارة المالية والموارد البشرية.'
    });
  }

  const monthBounds = getMonthDateBounds(normalizedMonth);

  try {
    // 1. التحقق هل تم اعتماد هذا الشهر مسبقاً
    const postedCheck = await queryWithTenant(
      companyId,
      `SELECT id, journal_entry_id, employees_count, total_gross, total_insurance, total_employer_insurance,
              total_tax, total_health_insurance, total_loan_deductions, total_penalties, total_net,
              details_json, wps_sif_reference, status, statutory_regime
       FROM hr_payroll_runs
       WHERE company_id = $1 AND month_label = $2 LIMIT 1`,
      [companyId, normalizedMonth]
    );

    const isAlreadyPosted = (postedCheck.rowCount ?? 0) > 0;
    const existingRun = isAlreadyPosted ? postedCheck.rows[0] : null;

    // 2. جلب الموظفين النشطين
    let empQuery = `SELECT id, emp_code, full_name, job_title, department, branch_id,
                           base_salary, allowances, social_insurance_deduction,
                           national_id, bank_name, bank_iban, bank_code, insurance_wage, is_tax_exempt
                    FROM employees
                    WHERE company_id = $1 AND status = 'ACTIVE'`;
    const empParams: any[] = [companyId];

    if (isValidUuid(branchId)) {
      empQuery += ` AND branch_id = $2`;
      empParams.push(branchId);
    }
    empQuery += ` ORDER BY emp_code ASC`;

    const empsRes = await queryWithTenant(companyId, empQuery, empParams);
    if (empsRes.rowCount === 0) {
      return res.status(404).json({ error: 'لا يوجد موظفون نشطون مسجلون في هذه المنشأة لاحتساب مسير الرواتب.' });
    }

    // 3. جلب أقساط السلف المستحقة لهذا الشهر
    const installmentsRes = await queryWithTenant(
      companyId,
      `SELECT i.*, l.loan_code
       FROM employee_loan_installments i
       JOIN employee_loans l ON i.loan_id = l.id
       WHERE i.company_id = $1 AND i.month_label = $2 AND i.status IN ('PENDING', 'PAID')`,
      [companyId, normalizedMonth]
    );
    const installmentByEmpId = new Map<string, any>();
    for (const inst of installmentsRes.rows) {
      installmentByEmpId.set(inst.employee_id, inst);
    }

    // 4. جلب جزاءات الحضور والانصراف والعمل الإضافي إن وجدت في جدول الدوام
    let attendanceMap = new Map<string, { penalties: number; overtime: number }>();
    try {
      const attRes = await queryWithTenant(
        companyId,
        `SELECT employee_id,
                COALESCE(SUM(penalty_deduction), 0.00) as total_penalties,
                COALESCE(SUM(overtime_compensation), 0.00) as total_overtime
         FROM hr_daily_attendance_sheets
         WHERE company_id = $1 AND work_date >= $2 AND work_date <= $3
         GROUP BY employee_id`,
        [companyId, monthBounds.start, monthBounds.end]
      );
      for (const row of attRes.rows) {
        attendanceMap.set(row.employee_id, {
          penalties: Number(row.total_penalties || 0),
          overtime: Number(row.total_overtime || 0)
        });
      }
    } catch {
      // إذا لم يكن جدول الدوام مدخلاً لهذا الشهر، يتم المتابعة بصفر
    }

    // 5. احتساب مفردات المرتب لكل موظف وفق القانون
    const payslips: StatutoryPayslipResult[] = [];
    let totalGross = 0;
    let totalEmployeeInsurance = 0;
    let totalEmployerInsurance = 0;
    let totalIncomeTax = 0;
    let totalEmployeeHealth = 0;
    let totalEmployerHealth = 0;
    let totalLoanDeductions = 0;
    let totalPenalties = 0;
    let totalNet = 0;
    let totalEmployerCost = 0;

    for (const emp of empsRes.rows) {
      const loanInst = installmentByEmpId.get(emp.id);
      const att = attendanceMap.get(emp.id) || { penalties: 0, overtime: 0 };

      const payslip = calculateStatutoryEmployeePayslip({
        employeeId: emp.id,
        empCode: emp.emp_code,
        fullName: emp.full_name,
        jobTitle: emp.job_title,
        department: emp.department,
        nationalId: emp.national_id,
        bankName: emp.bank_name,
        bankIban: emp.bank_iban,
        bankCode: emp.bank_code,
        baseSalary: Number(emp.base_salary || 0),
        allowances: Number(emp.allowances || 0),
        overtimeAmount: att.overtime,
        explicitInsuranceDeduction: Number(emp.social_insurance_deduction || 0),
        explicitInsuranceWage: emp.insurance_wage ? Number(emp.insurance_wage) : undefined,
        isTaxExempt: Boolean(emp.is_tax_exempt),
        loanInstallmentAmount: loanInst ? Number(loanInst.amount || 0) : 0,
        loanCode: loanInst ? loanInst.loan_code : null,
        loanInstallmentId: loanInst ? loanInst.id : null,
        attendancePenaltyDeduction: att.penalties
      });

      payslips.push(payslip);

      totalGross = round2(totalGross + payslip.grossSalary);
      totalEmployeeInsurance = round2(totalEmployeeInsurance + payslip.employeeInsurance);
      totalEmployerInsurance = round2(totalEmployerInsurance + payslip.employerInsurance);
      totalIncomeTax = round2(totalIncomeTax + payslip.incomeTax);
      totalEmployeeHealth = round2(totalEmployeeHealth + payslip.employeeHealthInsurance);
      totalEmployerHealth = round2(totalEmployerHealth + payslip.employerHealthContribution);
      totalLoanDeductions = round2(totalLoanDeductions + payslip.loanInstallmentDeduction);
      totalPenalties = round2(totalPenalties + payslip.attendancePenaltyDeduction);
      totalNet = round2(totalNet + payslip.netSalary);
      totalEmployerCost = round2(totalEmployerCost + payslip.totalEmployerCost);
    }

    // 6. التحقق من توازن القيد المحاسبي المتوقع 100%
    const expectedJournalLines = generateStatutoryPayrollJournalLines({
      monthLabel: normalizedMonth,
      employeesCount: empsRes.rowCount,
      totalGross,
      totalNet,
      totalEmployeeInsurance,
      totalEmployerInsurance,
      totalIncomeTax,
      totalEmployeeHealth,
      totalEmployerHealth,
      totalLoanDeductions,
      totalPenalties
    });

    const sumDebits = round2(expectedJournalLines.reduce((s, l) => s + l.debit, 0));
    const sumCredits = round2(expectedJournalLines.reduce((s, l) => s + l.credit, 0));
    const isJournalBalanced = Math.abs(sumDebits - sumCredits) < 0.01;

    // 7. إنشاء معاينة ملف حماية الأجور WPS
    const wpsPreview = generateWageProtectionFile({
      companyTaxNumber: '100-244-990',
      companyName: 'نُـظُـم إنتربرايز ERP',
      employerBankCode: 'CIB-EG',
      monthLabel: normalizedMonth,
      payslips
    });

    const effectiveFinancialSummary = (isAlreadyPosted && existingRun)
      ? {
        totalGross: round2(Number(existingRun.total_gross || totalGross)),
        totalNet: round2(Number(existingRun.total_net || totalNet)),
        totalEmployeeInsurance: round2(Number(existingRun.total_insurance || totalEmployeeInsurance)),
        totalEmployerInsurance: round2(Number(existingRun.total_employer_insurance || totalEmployerInsurance)),
        totalInsuranceRemittance: round2(
          Number(existingRun.total_insurance || totalEmployeeInsurance) +
          Number(existingRun.total_employer_insurance || totalEmployerInsurance)
        ),
        totalIncomeTax: round2(Number(existingRun.total_tax || totalIncomeTax)),
        totalEmployeeHealth: round2(Number(existingRun.total_health_insurance || totalEmployeeHealth)),
        totalEmployerHealth: round2(totalEmployerHealth),
        totalHealthRemittance: round2(Number(existingRun.total_health_insurance || totalEmployeeHealth) + totalEmployerHealth),
        totalLoanDeductions: round2(Number(existingRun.total_loan_deductions || totalLoanDeductions)),
        totalPenalties: round2(Number(existingRun.total_penalties || totalPenalties)),
        totalEmployerCost: round2(
          Number(existingRun.total_gross || totalGross) +
          Number(existingRun.total_employer_insurance || totalEmployerInsurance) +
          totalEmployerHealth
        )
      }
      : {
        totalGross,
        totalNet,
        totalEmployeeInsurance,
        totalEmployerInsurance,
        totalInsuranceRemittance: round2(totalEmployeeInsurance + totalEmployerInsurance),
        totalIncomeTax,
        totalEmployeeHealth,
        totalEmployerHealth,
        totalHealthRemittance: round2(totalEmployeeHealth + totalEmployerHealth),
        totalLoanDeductions,
        totalPenalties,
        totalEmployerCost
      };

    const effectivePayslips = (isAlreadyPosted && existingRun?.details_json?.payslips)
      ? existingRun.details_json.payslips
      : payslips;

    return res.json({
      monthLabel: normalizedMonth,
      isAlreadyPosted,
      existingRun,
      employeesCount: isAlreadyPosted && existingRun?.employees_count ? existingRun.employees_count : empsRes.rowCount,
      financialSummary: effectiveFinancialSummary,
      auditAndBalanceCheck: {
        sumDebits,
        sumCredits,
        isJournalBalanced,
        variance: round2(sumDebits - sumCredits)
      },
      wpsSummary: {
        fileReference: isAlreadyPosted && existingRun?.wps_sif_reference ? existingRun.wps_sif_reference : wpsPreview.fileReference,
        recordsCount: isAlreadyPosted && existingRun?.employees_count ? existingRun.employees_count : wpsPreview.recordsCount,
        totalSalaries: effectiveFinancialSummary.totalNet
      },
      payslips: effectivePayslips
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message, message: err.message });
  }
}

/**
 * اعتماد وترحيل مسير الرواتب القانوني وتوليد القيود المتوازنة وتحديث السلف وملف WPS
 */
export async function approveAndPostStatutoryMonthlyPayroll(req: AuthRequest, res: Response) {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const { monthLabel, month, branchId, disbursementAccountCode = '1102' } = req.body || {};
  const normalizedMonth = String(monthLabel || month || new Date().toISOString().slice(0, 7)).trim();

  if (!/^\d{4}-\d{2}$/.test(normalizedMonth)) {
    return res.status(400).json({ error: 'صيغة الشهر غير صالحة؛ استخدم YYYY-MM (مثال: 2026-11).' });
  }

  const userRole = String(user.roleCode || (user as any).role || '').trim().toUpperCase();
  const isSensitiveHrAllowed = ['OWNER', 'CFO', 'HR', 'HR_MANAGER'].includes(userRole);
  if (!isSensitiveHrAllowed) {
    return res.status(403).json({
      code: 'FORBIDDEN_SENSITIVE_HR',
      error: 'معاينة واعتماد مسير الرواتب والبيانات المالية للموظفين مخصصة حصرياً للمالك والإدارة المالية والموارد البشرية.'
    });
  }

  const monthBounds = getMonthDateBounds(normalizedMonth);
  const effectiveBranchId = isValidUuid(branchId) ? branchId : user.branchId;

  try {
    const result = await withTenantTransaction(companyId, async (client) => {
      // 1. منع تكرار ترحيل نفس الشهر لنفس الشركة
      const dupCheck = await client.query(
        `SELECT r.id, r.journal_entry_id, je.entry_number
         FROM hr_payroll_runs r
         LEFT JOIN journal_entries je ON je.id = r.journal_entry_id
         WHERE r.company_id = $1 AND r.month_label = $2 LIMIT 1`,
        [companyId, normalizedMonth]
      );
      if (dupCheck.rowCount && dupCheck.rowCount > 0) {
        const jeDisplay = dupCheck.rows[0].entry_number || dupCheck.rows[0].journal_entry_id;
        throw new Error(
          `PAYROLL_ALREADY_POSTED: مسير رواتب شهر (${normalizedMonth}) معتمد ومرحل بالفعل مسبقاً بالقيد رقم (${jeDisplay}).`
        );
      }

      // 2. جلب بيانات المنشأة لاستخراج الرقم الضريبي
      const compRes = await client.query(
        `SELECT id, name_ar, tax_number FROM companies WHERE id = $1`,
        [companyId]
      );
      const companyData = compRes.rows[0] || { name_ar: 'المنشأة', tax_number: '100-244-990' };

      // 3. جلب الموظفين النشطين
      const empsRes = await client.query(
        `SELECT e.id, e.emp_code, e.full_name, e.job_title, e.department, e.branch_id,
                e.project_id, e.cost_center_id, e.boq_item_id,
                base_salary, allowances, social_insurance_deduction,
                national_id, bank_name, bank_iban, bank_code, insurance_wage, is_tax_exempt
                    FROM employees e
                    LEFT JOIN contracting_projects p ON p.id = e.project_id AND p.company_id = e.company_id
                    LEFT JOIN cost_centers cc ON cc.id = e.cost_center_id AND cc.company_id = e.company_id
                    LEFT JOIN contract_boq_items bi ON bi.id = e.boq_item_id
                    LEFT JOIN project_contracts pc ON pc.id = bi.contract_id AND pc.company_id = e.company_id
         WHERE e.company_id = $1 AND e.status = 'ACTIVE'
         ORDER BY emp_code ASC`,
        [companyId]
      );

      if (empsRes.rowCount === 0) {
        throw new Error('NO_ACTIVE_EMPLOYEES: لا يوجد موظفون نشطون مسجلون في هذه الشركة لتشغيل مسير الرواتب.');
      }

      // 4. جلب أقساط السلف المستحقة غير المسددة لهذا الشهر
      const instRes = await client.query(
        `SELECT i.*, l.id as parent_loan_id, l.remaining_balance, l.loan_code
         FROM employee_loan_installments i
         JOIN employee_loans l ON i.loan_id = l.id
         WHERE i.company_id = $1 AND i.month_label = $2 AND i.status = 'PENDING'`,
        [companyId, normalizedMonth]
      );

      const instMap = new Map<string, any>();
      for (const inst of instRes.rows) {
        instMap.set(inst.employee_id, inst);
      }

      // 5. جلب جزاءات الحضور والانصراف والعمل الإضافي إن وجدت
      let attendanceMap = new Map<string, { penalties: number; overtime: number }>();
      try {
        const attRes = await client.query(
          `SELECT employee_id,
                  COALESCE(SUM(penalty_deduction), 0.00) as total_penalties,
                  COALESCE(SUM(overtime_compensation), 0.00) as total_overtime
           FROM hr_daily_attendance_sheets
           WHERE company_id = $1 AND work_date >= $2 AND work_date <= $3
           GROUP BY employee_id`,
          [companyId, monthBounds.start, monthBounds.end]
        );
        for (const row of attRes.rows) {
          attendanceMap.set(row.employee_id, {
            penalties: Number(row.total_penalties || 0),
            overtime: Number(row.total_overtime || 0)
          });
        }
      } catch {
        // يتم التجاوز إذا كان الجدول غير مدخل
      }

      // 6. احتساب مفردات المرتب لكل موظف وتحديث السلف
      const payslips: StatutoryPayslipResult[] = [];
      let totalGross = 0;
      let totalEmployeeInsurance = 0;
      let totalEmployerInsurance = 0;
      let totalIncomeTax = 0;
      let totalEmployeeHealth = 0;
      let totalEmployerHealth = 0;
      let totalLoanDeductions = 0;
      let totalPenalties = 0;
      let totalNet = 0;
      let totalEmployerCost = 0;
      const allocationMap = new Map<string, {
        projectId: string | null;
        costCenterId: string | null;
        boqItemId: string | null;
        employeesCount: number;
        grossAmount: number;
        employerCostAmount: number;
        netAmount: number;
      }>();

      for (const emp of empsRes.rows) {
        const loanInst = instMap.get(emp.id);
        const att = attendanceMap.get(emp.id) || { penalties: 0, overtime: 0 };

        const payslip = calculateStatutoryEmployeePayslip({
          employeeId: emp.id,
          empCode: emp.emp_code,
          fullName: emp.full_name,
          jobTitle: emp.job_title,
          department: emp.department,
          nationalId: emp.national_id,
          bankName: emp.bank_name,
          bankIban: emp.bank_iban,
          bankCode: emp.bank_code,
          baseSalary: Number(emp.base_salary || 0),
          allowances: Number(emp.allowances || 0),
          overtimeAmount: att.overtime,
          explicitInsuranceDeduction: Number(emp.social_insurance_deduction || 0),
          explicitInsuranceWage: emp.insurance_wage ? Number(emp.insurance_wage) : undefined,
          isTaxExempt: Boolean(emp.is_tax_exempt),
          loanInstallmentAmount: loanInst ? Number(loanInst.amount || 0) : 0,
          loanCode: loanInst ? loanInst.loan_code : null,
          loanInstallmentId: loanInst ? loanInst.id : null,
          attendancePenaltyDeduction: att.penalties
        });

        payslips.push(payslip);

        totalGross = round2(totalGross + payslip.grossSalary);
        totalEmployeeInsurance = round2(totalEmployeeInsurance + payslip.employeeInsurance);
        totalEmployerInsurance = round2(totalEmployerInsurance + payslip.employerInsurance);
        totalIncomeTax = round2(totalIncomeTax + payslip.incomeTax);
        totalEmployeeHealth = round2(totalEmployeeHealth + payslip.employeeHealthInsurance);
        totalEmployerHealth = round2(totalEmployerHealth + payslip.employerHealthContribution);
        totalLoanDeductions = round2(totalLoanDeductions + payslip.loanInstallmentDeduction);
        totalPenalties = round2(totalPenalties + payslip.attendancePenaltyDeduction);
        totalNet = round2(totalNet + payslip.netSalary);
        totalEmployerCost = round2(totalEmployerCost + payslip.totalEmployerCost);

        const allocationKey = [
          emp.project_id || 'GENERAL',
          emp.cost_center_id || 'GENERAL',
          emp.boq_item_id || 'GENERAL'
        ].join(':');
        const allocation = allocationMap.get(allocationKey) || {
          projectId: emp.project_id || null,
          costCenterId: emp.cost_center_id || null,
          boqItemId: emp.boq_item_id || null,
          employeesCount: 0,
          grossAmount: 0,
          employerCostAmount: 0,
          netAmount: 0
        };
        allocation.employeesCount += 1;
        allocation.grossAmount = round2(allocation.grossAmount + payslip.grossSalary);
        allocation.employerCostAmount = round2(allocation.employerCostAmount + payslip.totalEmployerCost);
        allocation.netAmount = round2(allocation.netAmount + payslip.netSalary);
        allocationMap.set(allocationKey, allocation);

        // إذا كان على الموظف قسط سلفة: تحديث حالة القسط إلى PAID وتحديث رصيد السلفة
        if (loanInst) {
          await client.query(
            `UPDATE employee_loan_installments
             SET status = 'PAID', paid_amount = amount, paid_at = NOW()
             WHERE id = $1`,
            [loanInst.id]
          );

          await client.query(
            `UPDATE employee_loans
             SET total_paid = ROUND((total_paid + $1)::numeric, 2),
                 remaining_balance = ROUND((remaining_balance - $1)::numeric, 2),
                 status = CASE WHEN ROUND((remaining_balance - $1)::numeric, 2) <= 0 THEN 'PAID_OFF' ELSE 'ACTIVE' END
             WHERE id = $2`,
            [loanInst.amount, loanInst.parent_loan_id]
          );
        }
      }

      if (totalGross <= 0) {
        throw new Error('INVALID_PAYROLL_TOTAL: إجمالي استحقاقات الرواتب يساوي صفراً.');
      }

      // تحديث حالة حضور الشهر إلى معالج في الرواتب
      await client.query(
        `UPDATE hr_daily_attendance_sheets
         SET is_payroll_processed = TRUE
         WHERE company_id = $1 AND work_date >= $2 AND work_date <= $3`,
        [companyId, monthBounds.start, monthBounds.end]
      );

      // 7. توليد وتسجيل القيد المحاسبي المتوازن 100%
      const jeLines = generateStatutoryPayrollJournalLines({
        monthLabel: normalizedMonth,
        employeesCount: empsRes.rowCount,
        totalGross,
        totalNet,
        totalEmployeeInsurance,
        totalEmployerInsurance,
        totalIncomeTax,
        totalEmployeeHealth,
        totalEmployerHealth,
        totalLoanDeductions,
        totalPenalties,
        disbursementAccountCode
      });

      const jeNumber = `JE-PAY-${Date.now().toString().slice(-6)}`;
      const jeResult = await recordAndPostJournalEntry(client, {
        companyId,
        branchId: effectiveBranchId,
        userId: user.userId,
        entryNumber: jeNumber,
        entryDate: `${normalizedMonth}-28`,
        sourceModule: 'HR_PAYROLL',
        sourceReference: normalizedMonth,
        description: `مسير الرواتب المعتمد والضرائب والتأمينات الاجتماعية والتأمين الصحي لشهر (${normalizedMonth})`,
        lines: jeLines
      });

      // 8. توليد ملف حماية الأجور (WPS SIF)
      const wps = generateWageProtectionFile({
        companyTaxNumber: companyData.tax_number || '100-244-990',
        companyName: companyData.name_ar || 'نُـظُـم إنتربرايز ERP',
        employerBankCode: 'CIB-EG',
        monthLabel: normalizedMonth,
        payslips
      });

      // 9. إدراج المسير في جدول مسيرات الرواتب المعتمدة
      const insPayroll = await client.query(
        `INSERT INTO hr_payroll_runs
         (company_id, branch_id, month_label, journal_entry_id, employees_count,
          total_gross, total_insurance, total_loan_deductions, total_net,
          total_tax, total_employer_insurance, total_health_insurance, total_penalties,
          wps_sif_reference, statutory_regime, details_json, approved_by, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, 'POSTED')
         RETURNING *`,
        [
          companyId,
          effectiveBranchId,
          normalizedMonth,
          jeResult.journalEntryId,
          empsRes.rowCount,
          totalGross,
          round2(totalEmployeeInsurance + totalEmployerInsurance),
          totalLoanDeductions,
          totalNet,
          totalIncomeTax,
          totalEmployerInsurance,
          round2(totalEmployeeHealth + totalEmployerHealth),
          totalPenalties,
          wps.fileReference,
          'EG_LAW_148_2019',
          JSON.stringify(payslips),
          user.userId
        ]
      );

      for (const [allocationKey, allocation] of allocationMap) {
        await client.query(
          `INSERT INTO payroll_cost_allocations
             (company_id, payroll_run_id, project_id, cost_center_id, boq_item_id,
              allocation_key, employees_count, gross_amount, employer_cost_amount, net_amount)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
          [
            companyId,
            insPayroll.rows[0].id,
            allocation.projectId,
            allocation.costCenterId,
            allocation.boqItemId,
            allocationKey,
            allocation.employeesCount,
            allocation.grossAmount,
            allocation.employerCostAmount,
            allocation.netAmount
          ]
        );

        if (allocation.projectId) {
          const budgetRes = await client.query(
            `SELECT id FROM project_budget_lines
             WHERE company_id = $1 AND project_id = $2
               AND cost_center_id IS NOT DISTINCT FROM $3
               AND boq_item_id IS NOT DISTINCT FROM $4
             LIMIT 1`,
            [companyId, allocation.projectId, allocation.costCenterId, allocation.boqItemId]
          );
          if (budgetRes.rowCount) {
            await client.query(
              `UPDATE project_budget_lines
               SET actual_amount = ROUND(actual_amount + $1, 2), updated_at = NOW()
               WHERE id = $2 AND company_id = $3`,
              [allocation.employerCostAmount, budgetRes.rows[0].id, companyId]
            );
          }
        }
      }

      // 10. توثيق سجل التدقيق والرقابة
      await writeAuditLog(client, {
        companyId,
        branchId: effectiveBranchId,
        userId: user.userId,
        userName: user.fullName || 'المدير المالي والـ HR',
        roleName: user.roleCode,
        actionType: 'APPROVE_POST_STATUTORY_PAYROLL',
        moduleName: 'الموارد البشرية والرواتب HR',
        entityReference: normalizedMonth,
        details: `اعتماد وترحيل مسير الرواتب القانوني (${normalizedMonth}) لعدد ${empsRes.rowCount} موظف بإجمالي ${totalGross} وصافي ${totalNet} وضريبة كسب عمل ${totalIncomeTax} وتأمينات ${totalEmployeeInsurance + totalEmployerInsurance} وترحيل قيد (${jeNumber}) وملف WPS (${wps.fileReference})`
      });

      return {
        payrollRun: insPayroll.rows[0],
        journalEntry: jeResult,
        wpsSummary: {
          fileReference: wps.fileReference,
          recordsCount: wps.recordsCount,
          totalSalaries: wps.totalSalaries
        },
        financialSummary: {
          totalGross,
          totalNet,
          totalEmployeeInsurance,
          totalEmployerInsurance,
          totalIncomeTax,
          totalEmployeeHealth,
          totalEmployerHealth,
          totalLoanDeductions,
          totalPenalties,
          totalEmployerCost
        },
        payslips
        ,
        costAllocations: Array.from(allocationMap.entries()).map(([allocationKey, allocation]) => ({
          allocationKey,
          ...allocation
        }))
      };
    });

    return res.status(201).json({
      message: 'تم اعتماد مسير الرواتب القانوني وترحيل القيود المحاسبية المتوازنة وتوليد ملف حماية الأجور بنجاح',
      ...result
    });
  } catch (err: any) {
    const status = err.message?.includes('PAYROLL_ALREADY_POSTED') ? 409 : 400;
    return res.status(status).json({ error: err.message, message: err.message });
  }
}

/**
 * تصدير ملف حماية الأجور (WPS / SIF) للتحويلات البنكية ومطابقة الرواتب
 */
export async function exportWpsSifFile(req: AuthRequest, res: Response) {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const month = String(req.query.month || req.body.monthLabel || new Date().toISOString().slice(0, 7)).trim();
  const format = String(req.query.format || 'txt').toLowerCase();

  const userRole = String(user.roleCode || (user as any).role || '').trim().toUpperCase();
  const isSensitiveHrAllowed = ['OWNER', 'CFO', 'HR', 'HR_MANAGER'].includes(userRole);
  if (!isSensitiveHrAllowed) {
    return res.status(403).json({
      code: 'FORBIDDEN_SENSITIVE_HR',
      error: 'تصدير ملف حماية الأجور (WPS) وبيانات الرواتب مخصص حصرياً للمالك والإدارة المالية والموارد البشرية.'
    });
  }

  try {
    const runRes = await queryWithTenant(
      companyId,
      `SELECT r.*, c.tax_number, c.name_ar as company_name
       FROM hr_payroll_runs r
       JOIN companies c ON r.company_id = c.id
       WHERE r.company_id = $1 AND r.month_label = $2 LIMIT 1`,
      [companyId, month]
    );

    if (runRes.rowCount === 0) {
      return res.status(422).json({
        code: 'PAYROLL_RUN_NOT_FOUND',
        error: `لا يوجد مسير رواتب معتمد ومرحل لشهر (${month})؛ يلزم اعتماد المسير أولاً لتصدير ملف البنك.`
      });
    }

    const run = runRes.rows[0];
    const details: StatutoryPayslipResult[] = typeof run.details_json === 'string'
      ? JSON.parse(run.details_json)
      : (run.details_json || []);

    const missingBankEmployees = details.filter((p: any) => !p.bankIban || !p.nationalId);
    if (missingBankEmployees.length > 0) {
      return res.status(422).json({
        code: 'MISSING_BANK_DATA',
        error: `تعذر تصدير ملف حماية الأجور WPS: يوجد عدد (${missingBankEmployees.length}) موظف بدون رقم قومي أو رقم آيبان بنكي معتمد.`,
        missingCount: missingBankEmployees.length,
        employees: missingBankEmployees.map((e: any) => ({ empCode: e.empCode, fullName: e.fullName }))
      });
    }

    const wps = generateWageProtectionFile({
      companyTaxNumber: run.tax_number || '100-244-990',
      companyName: run.company_name || 'نُـظُـم إنتربرايز',
      employerBankCode: 'CIB-EG',
      monthLabel: month,
      payslips: details
    });

    if (format === 'csv') {
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="WPS_PAYROLL_${month}.csv"`);
      return res.send('\uFEFF' + wps.csvContent);
    }

    if (format === 'json') {
      return res.json({
        monthLabel: month,
        fileReference: wps.fileReference,
        recordsCount: wps.recordsCount,
        totalSalaries: wps.totalSalaries,
        sifContent: wps.sifContent,
        csvContent: wps.csvContent
      });
    }

    // Default: TXT SIF file
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="SIF_${wps.fileReference}.txt"`);
    return res.send(wps.sifContent);
  } catch (err: any) {
    return res.status(500).json({ error: err.message, message: err.message });
  }
}

export const listPayrollRuns = async (req: AuthRequest, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  try {
    const runs = await queryWithTenant(
      companyId,
      `SELECT pr.*, je.entry_number AS journal_entry_number
       FROM hr_payroll_runs pr
       LEFT JOIN journal_entries je ON je.id = pr.journal_entry_id AND je.company_id = pr.company_id
       WHERE pr.company_id = $1
       ORDER BY pr.month_label DESC, pr.created_at DESC`,
      [companyId]
    );
    res.json({ runs: runs.rows, total: runs.rowCount });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
};
