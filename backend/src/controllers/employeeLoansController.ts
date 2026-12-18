import { Response } from 'express';
import { AuthRequest } from '../middleware/auth';
import { isValidUuid } from '../middleware/rbac';
import { queryWithTenant, withTenantTransaction, writeAuditLog } from '../config/db';
import { recordAndPostJournalEntry, round2 } from '../services/ledgerService';

/**
 * ==============================================================================
 * Employee Loans & Payroll Installment Engine (Onyx IX Parity)
 * منظومة منح وجدولة سلف وقروض الموظفين والخصم الآلي من مسير الرواتب
 * ==============================================================================
 */

// 1. استعراض كافة سلف وقروض الموظفين للشركة
export async function listEmployeeLoans(req: AuthRequest, res: Response) {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;

  const userRole = String(user.roleCode || (user as any).role || '').trim().toUpperCase();
  const isSensitiveHrAllowed = ['OWNER', 'CFO', 'HR', 'HR_MANAGER'].includes(userRole);
  if (!isSensitiveHrAllowed) {
    return res.status(403).json({
      code: 'FORBIDDEN_SENSITIVE_HR',
      error: 'استعراض بيانات سلف وقروض الموظفين مخصص حصرياً للمالك والإدارة المالية والموارد البشرية.'
    });
  }

  try {
    const result = await queryWithTenant(
      companyId,
      `SELECT 
        l.*,
        e.emp_code,
        e.full_name as employee_name,
        e.job_title,
        e.department,
        b.name_ar as branch_name,
        (SELECT COUNT(*) FROM employee_loan_installments i WHERE i.loan_id = l.id) as total_installments_count,
        (SELECT COUNT(*) FROM employee_loan_installments i WHERE i.loan_id = l.id AND i.status = 'PAID') as paid_installments_count,
        (SELECT COUNT(*) FROM employee_loan_installments i WHERE i.loan_id = l.id AND i.status = 'PENDING') as pending_installments_count
       FROM employee_loans l
       JOIN employees e ON l.employee_id = e.id
       LEFT JOIN branches b ON l.branch_id = b.id
       WHERE l.company_id = $1
       ORDER BY l.created_at DESC`,
      [companyId]
    );

    return res.json({
      companyScope: companyId,
      count: result.rowCount,
      loans: result.rows
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message, message: err.message });
  }
}

// 2. تفاصيل وجدول أقساط سلفة معينة
export async function getEmployeeLoanSchedule(req: AuthRequest, res: Response) {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;

  const userRole = String(user.roleCode || (user as any).role || '').trim().toUpperCase();
  const isSensitiveHrAllowed = ['OWNER', 'CFO', 'HR', 'HR_MANAGER'].includes(userRole);
  if (!isSensitiveHrAllowed) {
    return res.status(403).json({
      code: 'FORBIDDEN_SENSITIVE_HR',
      error: 'استعراض جدول أقساط السلف مخصص حصرياً للمالك والإدارة المالية والموارد البشرية.'
    });
  }

  const { id } = req.params;

  if (!isValidUuid(id)) {
    return res.status(400).json({ error: 'معرّف السلفة غير صالح.' });
  }

  try {
    const loanRes = await queryWithTenant(
      companyId,
      `SELECT 
        l.*,
        e.emp_code,
        e.full_name as employee_name,
        e.job_title,
        e.department
       FROM employee_loans l
       JOIN employees e ON l.employee_id = e.id
       WHERE l.id = $1 AND l.company_id = $2
       LIMIT 1`,
      [id, companyId]
    );

    if (loanRes.rowCount === 0) {
      return res.status(404).json({ error: 'السلفة غير موجودة أو لا تتبع الشركة الحالية.' });
    }

    const installmentsRes = await queryWithTenant(
      companyId,
      `SELECT * FROM employee_loan_installments
       WHERE loan_id = $1 AND company_id = $2
       ORDER BY installment_number ASC`,
      [id, companyId]
    );

    return res.json({
      loan: loanRes.rows[0],
      installments: installmentsRes.rows
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message, message: err.message });
  }
}

// 3. منح سلفة جديدة وتوليد جدول الأقساط وقيد صرف السلفة
export async function createEmployeeLoan(req: AuthRequest, res: Response) {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;

  const userRole = String(user.roleCode || (user as any).role || '').trim().toUpperCase();
  const isSensitiveHrAllowed = ['OWNER', 'CFO', 'HR', 'HR_MANAGER'].includes(userRole);
  if (!isSensitiveHrAllowed) {
    return res.status(403).json({
      code: 'FORBIDDEN_SENSITIVE_HR',
      error: 'منح سلف وقروض جديدة للموظفين مخصص حصرياً للمالك والإدارة المالية والموارد البشرية.'
    });
  }

  const {
    employeeId,
    loanAmount,
    installmentsCount,
    startDate,
    disbursementMethod = 'CASH',
    disbursementAccountCode = '1101',
    notes = '',
    branchId
  } = req.body;

  if (!isValidUuid(employeeId)) {
    return res.status(400).json({ error: 'معرّف الموظف غير صالح.' });
  }

  const amount = Number(loanAmount);
  const count = Number(installmentsCount);

  if (!Number.isFinite(amount) || amount <= 0) {
    return res.status(400).json({ error: 'مبلغ السلفة يجب أن يكون رقماً موجباً أكبر من الصفر.' });
  }
  if (!Number.isInteger(count) || count < 1 || count > 120) {
    return res.status(400).json({ error: 'عدد الأقساط يجب أن يكون رقماً صحيحاً بين 1 و 120 شهراً.' });
  }

  const dateRegex = /^\d{4}-\d{2}-\d{2}$/;
  const normalizedStartDate = String(startDate || new Date().toISOString().slice(0, 10)).trim();
  if (!dateRegex.test(normalizedStartDate)) {
    return res.status(400).json({ error: 'تاريخ بداية السلفة يجب أن يكون بصيغة YYYY-MM-DD.' });
  }

  const normalizedMethod = disbursementMethod === 'BANK_TRANSFER' ? 'BANK_TRANSFER' : 'CASH';
  const targetAccountCode = normalizedMethod === 'BANK_TRANSFER' ? '1102' : (disbursementAccountCode || '1101');

  try {
    const result = await withTenantTransaction(companyId, async (client) => {
      // 1. التحقق من وجود الموظف وتبعيته للشركة
      const empRes = await client.query(
        `SELECT id, branch_id, emp_code, full_name, base_salary, status
         FROM employees
         WHERE id = $1 AND company_id = $2
         LIMIT 1`,
        [employeeId, companyId]
      );

      if (empRes.rowCount === 0) {
        throw new Error('EMPLOYEE_NOT_FOUND: الموظف المحدد غير موجود في هذه الشركة.');
      }
      const emp = empRes.rows[0];
      if (emp.status !== 'ACTIVE') {
        throw new Error('EMPLOYEE_INACTIVE: لا يمكن منح سلفة لموظف غير نشط بالمنشأة.');
      }

      const effectiveBranchId = isValidUuid(branchId) ? branchId : (emp.branch_id || user.branchId);

      // 2. التحقق من عدم وجود سلفة نشطة غير مسددة بالكامل إذا كان مطلوباً
      const activeCheck = await client.query(
        `SELECT id, loan_code, remaining_balance
         FROM employee_loans
         WHERE employee_id = $1 AND company_id = $2 AND status = 'ACTIVE' AND remaining_balance > 0
         LIMIT 1`,
        [employeeId, companyId]
      );
      if (activeCheck.rowCount && activeCheck.rowCount > 0) {
        throw new Error(
          `ACTIVE_LOAN_EXISTS: الموظف لديه سلفة جارية بالفعل برقم (${activeCheck.rows[0].loan_code}) برصيد متبقي ${activeCheck.rows[0].remaining_balance} ج.م؛ يلزم تصفية السلفة السابقة أولاً.`
        );
      }

      // 3. حساب الأقساط بدقة جبرية (منع كسور السنتات)
      const baseInstallment = round2(amount / count);
      let calculatedSum = 0;
      const installments: any[] = [];

      const start = new Date(`${normalizedStartDate}T00:00:00.000Z`);
      for (let i = 1; i <= count; i++) {
        const dueDateObj = new Date(start);
        dueDateObj.setUTCMonth(dueDateObj.getUTCMonth() + (i - 1));
        const dueDateStr = dueDateObj.toISOString().slice(0, 10);
        const monthLabel = dueDateStr.slice(0, 7);

        let instAmount = baseInstallment;
        if (i === count) {
          // القسط الأخير يمتص أي فرق في التقريب لضمان أن المجموع = المبلغ بالضبط
          instAmount = round2(amount - calculatedSum);
        }
        calculatedSum = round2(calculatedSum + instAmount);

        installments.push({
          number: i,
          dueDate: dueDateStr,
          monthLabel,
          amount: instAmount
        });
      }

      const loanCode = `LOAN-${Date.now().toString().slice(-6)}`;

      // 4. إدراج السلفة الرئيسية
      const insLoan = await client.query(
        `INSERT INTO employee_loans
         (company_id, branch_id, employee_id, loan_code, loan_amount, installments_count, monthly_installment,
          disbursement_method, disbursement_account_code, start_date, total_paid, remaining_balance, status, notes, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 0.00, $5, 'ACTIVE', $11, $12)
         RETURNING *`,
        [
          companyId,
          effectiveBranchId,
          employeeId,
          loanCode,
          round2(amount),
          count,
          baseInstallment,
          normalizedMethod,
          targetAccountCode,
          normalizedStartDate,
          notes || `سلفة شخصية للموظف ${emp.full_name}`,
          user.userId
        ]
      );
      const createdLoan = insLoan.rows[0];

      // 5. إدراج جدول الأقساط
      for (const inst of installments) {
        await client.query(
          `INSERT INTO employee_loan_installments
           (loan_id, company_id, employee_id, installment_number, due_date, month_label, amount, paid_amount, status)
           VALUES ($1, $2, $3, $4, $5, $6, $7, 0.00, 'PENDING')`,
          [
            createdLoan.id,
            companyId,
            employeeId,
            inst.number,
            inst.dueDate,
            inst.monthLabel,
            inst.amount
          ]
        );
      }

      // 6. تسجيل قيد صرف السلفة تلقائياً في الأستاذ العام
      // مدين: سلف وقروض العاملين (1106)
      // دائن: الصندوق/الخزينة (1101) أو البنك (1102)
      const jeNumber = `JE-LOAN-${Date.now().toString().slice(-6)}`;
      const je = await recordAndPostJournalEntry(client, {
        companyId,
        branchId: effectiveBranchId,
        userId: user.userId,
        entryNumber: jeNumber,
        entryDate: normalizedStartDate,
        sourceModule: 'HR_LOANS',
        sourceReference: loanCode,
        description: `صرف سلفة للموظف (${emp.full_name}) كود (${emp.emp_code}) بملف سلفة رقم (${loanCode})`,
        lines: [
          {
            accountCode: '1107',
            debit: round2(amount),
            credit: 0,
            note: `إثبات مديونية سلفة الموظف ${emp.full_name} في الأصول المتداولة`
          },
          {
            accountCode: targetAccountCode,
            debit: 0,
            credit: round2(amount),
            note: normalizedMethod === 'BANK_TRANSFER' ? 'صرف السلفة بتحويل بنكي جاري' : 'صرف السلفة نقداً من الخزينة'
          }
        ]
      });

      // 7. توثيق سجل الرقابة والمطابقة
      await writeAuditLog(client, {
        companyId,
        branchId: effectiveBranchId,
        userId: user.userId,
        userName: user.fullName || 'مسؤول الموارد البشرية',
        roleName: user.roleCode,
        actionType: 'GRANT_EMPLOYEE_LOAN',
        moduleName: 'الموارد البشرية والرواتب HR',
        entityReference: loanCode,
        details: `منح سلفة جديدة للموظف ${emp.full_name} بمبلغ ${amount} ج.م على ${count} أقساط شهرية مع ترحيل قيد الصرف رقم (${jeNumber})`
      });

      return {
        loan: createdLoan,
        installments,
        journalEntry: je
      };
    });

    return res.status(201).json({
      message: 'تم منح السلفة للموظف بنجاح وتوليد جدول الأقساط الشهرية وترحيل قيد الصرف المالي المتوازن',
      ...result
    });
  } catch (err: any) {
    const status = err.message?.includes('ACTIVE_LOAN_EXISTS') ? 409 : 400;
    return res.status(status).json({ error: err.message, message: err.message });
  }
}

// 4. معاينة مسير الرواتب الشهري مع احتساب استقطاعات أقساط السلف آلياً لكل موظف
export async function previewMonthlyPayroll(req: AuthRequest, res: Response) {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const { monthLabel } = req.body;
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

  try {
    // التحقق هل تم اعتماد هذا الشهر مسبقاً
    const postedCheck = await queryWithTenant(
      companyId,
      `SELECT id, journal_entry_id, employees_count, total_net FROM hr_payroll_runs
       WHERE company_id = $1 AND month_label = $2 LIMIT 1`,
      [companyId, normalizedMonth]
    );

    const isAlreadyPosted = (postedCheck.rowCount ?? 0) > 0;

    // جلب الموظفين النشطين
    const empsRes = await queryWithTenant(
      companyId,
      `SELECT id, emp_code, full_name, job_title, department, base_salary, allowances, social_insurance_deduction
       FROM employees
       WHERE company_id = $1 AND status = 'ACTIVE'
       ORDER BY emp_code ASC`,
      [companyId]
    );

    if (empsRes.rowCount === 0) {
      return res.status(404).json({ error: 'لا يوجد موظفون نشطون مسجلون في هذه الشركة.' });
    }

    // جلب أقساط السلف المستحقة لهذا الشهر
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

    let totalGross = 0;
    let totalInsurance = 0;
    let totalLoanDeductions = 0;
    let totalNet = 0;

    const previewList = empsRes.rows.map((emp) => {
      const base = Number(emp.base_salary || 0);
      const allow = Number(emp.allowances || 0);
      const ins = Number(emp.social_insurance_deduction || 0);
      const gross = round2(base + allow);

      const loanInst = installmentByEmpId.get(emp.id);
      const loanDeduction = loanInst ? round2(Number(loanInst.amount || 0)) : 0;
      const net = round2(gross - ins - loanDeduction);

      totalGross = round2(totalGross + gross);
      totalInsurance = round2(totalInsurance + ins);
      totalLoanDeductions = round2(totalLoanDeductions + loanDeduction);
      totalNet = round2(totalNet + net);

      return {
        employeeId: emp.id,
        empCode: emp.emp_code,
        fullName: emp.full_name,
        jobTitle: emp.job_title,
        baseSalary: base,
        allowances: allow,
        grossSalary: gross,
        insuranceDeduction: ins,
        loanInstallmentDeduction: loanDeduction,
        loanCode: loanInst ? loanInst.loan_code : null,
        loanInstallmentId: loanInst ? loanInst.id : null,
        netSalary: net
      };
    });

    return res.json({
      monthLabel: normalizedMonth,
      isAlreadyPosted,
      employeesCount: empsRes.rowCount,
      totalGross,
      totalInsurance,
      totalLoanDeductions,
      totalNet,
      payrollSlips: previewList
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message, message: err.message });
  }
}

// 5. اعتماد مسير الرواتب وترحيل القيود وتحديث حالة أقساط السلف آلياً
export async function approveAndPostMonthlyPayroll(req: AuthRequest, res: Response) {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const { monthLabel, branchId, disbursementAccountCode = '1102' } = req.body;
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

  const effectiveBranchId = isValidUuid(branchId) ? branchId : user.branchId;

  try {
    const result = await withTenantTransaction(companyId, async (client) => {
      // 1. منع تكرار ترحيل نفس الشهر لنفس الشركة
      const dupCheck = await client.query(
        `SELECT id FROM hr_payroll_runs WHERE company_id = $1 AND month_label = $2 LIMIT 1`,
        [companyId, normalizedMonth]
      );
      if (dupCheck.rowCount && dupCheck.rowCount > 0) {
        throw new Error(
          `PAYROLL_ALREADY_POSTED: مسير رواتب شهر (${normalizedMonth}) معتمد ومرحل بالفعل مسبقاً لهذه الشركة.`
        );
      }

      // 2. جلب الموظفين النشطين
      const empsRes = await client.query(
        `SELECT id, emp_code, full_name, base_salary, allowances, social_insurance_deduction
         FROM employees
         WHERE company_id = $1 AND status = 'ACTIVE'`,
        [companyId]
      );
      if (empsRes.rowCount === 0) {
        throw new Error('NO_ACTIVE_EMPLOYEES: لا يوجد موظفون نشطون مسجلون في هذه الشركة.');
      }

      // 3. جلب أقساط السلف المستحقة غير المسددة لهذا الشهر
      const instRes = await client.query(
        `SELECT i.*, l.id as parent_loan_id, l.remaining_balance
         FROM employee_loan_installments i
         JOIN employee_loans l ON i.loan_id = l.id
         WHERE i.company_id = $1 AND i.month_label = $2 AND i.status = 'PENDING'`,
        [companyId, normalizedMonth]
      );

      const instMap = new Map<string, any>();
      for (const inst of instRes.rows) {
        instMap.set(inst.employee_id, inst);
      }

      let totalGross = 0;
      let totalInsurance = 0;
      let totalLoanDeductions = 0;
      let totalNet = 0;
      const detailsJson: any[] = [];

      for (const emp of empsRes.rows) {
        const base = Number(emp.base_salary || 0);
        const allow = Number(emp.allowances || 0);
        const ins = Number(emp.social_insurance_deduction || 0);
        const gross = round2(base + allow);

        const inst = instMap.get(emp.id);
        const loanDed = inst ? round2(Number(inst.amount || 0)) : 0;
        const net = round2(gross - ins - loanDed);

        totalGross = round2(totalGross + gross);
        totalInsurance = round2(totalInsurance + ins);
        totalLoanDeductions = round2(totalLoanDeductions + loanDed);
        totalNet = round2(totalNet + net);

        detailsJson.push({
          employeeId: emp.id,
          empCode: emp.emp_code,
          name: emp.full_name,
          gross,
          insurance: ins,
          loanDeduction: loanDed,
          net
        });

        // 4. إذا كان عليه قسط سلفة: تحديث حالة القسط إلى PAID وتحديث رصيد السلفة
        if (inst) {
          await client.query(
            `UPDATE employee_loan_installments
             SET status = 'PAID', paid_amount = amount, paid_at = NOW()
             WHERE id = $1`,
            [inst.id]
          );

          await client.query(
            `UPDATE employee_loans
             SET total_paid = ROUND((total_paid + $1)::numeric, 2),
                 remaining_balance = ROUND((remaining_balance - $1)::numeric, 2),
                 status = CASE WHEN ROUND((remaining_balance - $1)::numeric, 2) <= 0 THEN 'PAID_OFF' ELSE 'ACTIVE' END
             WHERE id = $2`,
            [loanDed, inst.parent_loan_id]
          );
        }
      }

      if (totalGross <= 0) {
        throw new Error('INVALID_PAYROLL_TOTAL: إجمالي استحقاقات الرواتب يساوي صفراً.');
      }

      // 5. تسجيل القيد المزدوج المتوازن:
      // مدين: 5102 (مصروفات الرواتب والأجور والبدلات) -> totalGross
      // دائن: 2103 (الهيئة القومية للتأمينات الاجتماعية) -> totalInsurance
      // دائن: 1106 (سلف وقروض العاملين - خصم الأقساط المستردة) -> totalLoanDeductions
      // دائن: 1102 (البنك التجاري الدولي أو الخزينة - صافي الرواتب المحولة) -> totalNet
      const jeNumber = `JE-PAY-${Date.now().toString().slice(-6)}`;
      const jeLines: any[] = [
        {
          accountCode: '5102',
          debit: totalGross,
          credit: 0,
          note: `إجمالي استحقاقات الرواتب والبدلات لشهر (${normalizedMonth}) لعدد (${empsRes.rowCount}) موظف`
        }
      ];

      if (totalInsurance > 0) {
        jeLines.push({
          accountCode: '2103',
          debit: 0,
          credit: totalInsurance,
          note: `استقطاعات التأمينات الاجتماعية المستحقة لشهر (${normalizedMonth})`
        });
      }

      if (totalLoanDeductions > 0) {
        jeLines.push({
          accountCode: '1107',
          debit: 0,
          credit: totalLoanDeductions,
          note: `استرداد وتخفيض سلف العاملين بخصم أقساط شهر (${normalizedMonth})`
        });
      }

      jeLines.push({
        accountCode: disbursementAccountCode || '1102',
        debit: 0,
        credit: totalNet,
        note: `تحويل صافي الرواتب المستحقة للعاملين لشهر (${normalizedMonth})`
      });

      const jeResult = await recordAndPostJournalEntry(client, {
        companyId,
        branchId: effectiveBranchId,
        userId: user.userId,
        entryNumber: jeNumber,
        entryDate: `${normalizedMonth}-28`,
        sourceModule: 'HR_PAYROLL',
        sourceReference: normalizedMonth,
        description: `مسير الرواتب المعتمد والتأمينات واستقطاعات سلف العاملين لشهر (${normalizedMonth})`,
        lines: jeLines
      });

      // 6. تسجيل المسير في جدول مسيرات الرواتب المعتمدة
      const insPayroll = await client.query(
        `INSERT INTO hr_payroll_runs
         (company_id, branch_id, month_label, journal_entry_id, employees_count, total_gross, total_insurance,
          total_loan_deductions, total_net, details_json, approved_by, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'POSTED')
         RETURNING *`,
        [
          companyId,
          effectiveBranchId,
          normalizedMonth,
          jeResult.journalEntryId,
          empsRes.rowCount,
          totalGross,
          totalInsurance,
          totalLoanDeductions,
          totalNet,
          JSON.stringify(detailsJson),
          user.userId
        ]
      );

      // 7. توثيق سجل التدقيق والرقابة
      await writeAuditLog(client, {
        companyId,
        branchId: effectiveBranchId,
        userId: user.userId,
        userName: user.fullName || 'المدير المالي والـ HR',
        roleName: user.roleCode,
        actionType: 'APPROVE_POST_PAYROLL',
        moduleName: 'الموارد البشرية والرواتب HR',
        entityReference: normalizedMonth,
        details: `اعتماد مسير رواتب (${normalizedMonth}) لعدد ${empsRes.rowCount} موظف بإجمالي ${totalGross} وصافي ${totalNet} وخصم سلف ${totalLoanDeductions} وترحيل قيد رقم (${jeNumber})`
      });

      return {
        payrollRun: insPayroll.rows[0],
        journalEntry: jeResult,
        totalGross,
        totalInsurance,
        totalLoanDeductions,
        totalNet,
        employeesCount: empsRes.rowCount
      };
    });

    return res.status(201).json({
      message: `تم اعتماد وترحيل مسير رواتب شهر (${normalizedMonth}) بنجاح وخصم أقساط السلف وترحيل القيد المتوازن في الأستاذ العام`,
      ...result
    });
  } catch (err: any) {
    const status = err.message?.includes('PAYROLL_ALREADY_POSTED') ? 409 : 400;
    return res.status(status).json({ error: err.message, message: err.message });
  }
}
