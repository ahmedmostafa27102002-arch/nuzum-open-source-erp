import { Response } from 'express';
import { AuthRequest } from '../middleware/auth';
import { isValidUuid } from '../middleware/rbac';
import { queryWithTenant, withTenantTransaction, writeAuditLog } from '../config/db';
import { recordAndPostJournalEntry, round2 } from '../services/ledgerService';
import { approveAndPostStatutoryMonthlyPayroll } from './statutoryPayrollController';
import { projectEmployeeAllowList } from './masterDataController';

export async function runMonthlyPayroll(req: AuthRequest, res: Response) {
  if (req.body?.validatedApprovedRun === true) {
    return approveAndPostStatutoryMonthlyPayroll(req, res);
  }

  return res.status(501).json({
    error: 'ترحيل الرواتب غير مفعل؛ يلزم اعتماد تفاصيل الاستحقاق لكل موظف والفترة والخصومات والموافقات والصرف الفعلي قبل تسجيل قيد.',
    code: 'PAYROLL_VALIDATION_NOT_IMPLEMENTED'
  });
}

export async function listSectorEntities(req: AuthRequest, res: Response) {
  const companyId = req.tenantCompanyId || req.user!.companyId;
  try {
    const [projects, units, assets] = await Promise.all([
      queryWithTenant(companyId, `SELECT * FROM contracting_projects WHERE company_id = $1 ORDER BY project_code ASC`, [companyId]),
      queryWithTenant(companyId, `SELECT * FROM real_estate_units WHERE company_id = $1 ORDER BY unit_code ASC`, [companyId]),
      queryWithTenant(companyId, `SELECT * FROM fixed_assets WHERE company_id = $1 ORDER BY asset_code ASC`, [companyId])
    ]);

    return res.json({
      companyScope: companyId,
      contractingProjects: projects.rows,
      realEstateUnits: units.rows,
      fixedAssets: assets.rows
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message, message: err.message });
  }
}

/**
 * استيراد وتسكين مجمع للموظفين والكوادر الهندسية (Bulk Employee Import)
 * تدعم استيراد حتى 1000 موظف دفعة واحدة مع التحقق من الفرع وعلاقات قاعدة البيانات
 */
export async function bulkCreateEmployees(req: AuthRequest, res: Response) {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const userRole = String(user.roleCode || (user as any).role || '').trim().toUpperCase();
  const isSensitiveHrAllowed = ['OWNER', 'CFO', 'HR', 'HR_MANAGER'].includes(userRole);

  if (!isSensitiveHrAllowed) {
    return res.status(403).json({
      code: 'FORBIDDEN_SENSITIVE_HR',
      error: 'استيراد أو تسكين الموظفين ورواتبهم مخصص حصرياً للمالك والإدارة المالية والموارد البشرية.'
    });
  }

  const { employees } = req.body || {};

  if (!Array.isArray(employees) || employees.length === 0) {
    return res.status(400).json({ error: 'يجب تزويد مصفوفة تحتوي على بيانات موظف واحد على الأقل (employees).' });
  }

  try {
    const result = await withTenantTransaction(companyId, async (client) => {
      const defBranchRes = await client.query(
        `SELECT id, code FROM branches WHERE company_id = $1 ORDER BY created_at ASC`,
        [companyId]
      );
      const defaultBranchId = defBranchRes.rows[0]?.id || user.branchId;
      const branchByCode = new Map<string, string>();
      for (const b of defBranchRes.rows) {
        if (b.code) branchByCode.set(b.code, b.id);
        branchByCode.set(b.id, b.id);
      }

      let insertedCount = 0;
      const insertedRows: any[] = [];

      for (const emp of employees) {
        const empCode = String(emp.empCode || emp.code || emp.id || '').trim();
        const fullName = String(emp.fullName || emp.name || emp.nameAr || '').trim();
        if (!empCode || !fullName) continue;

        const jobTitle = String(emp.jobTitle || emp.role || 'موظف').trim();
        const department = String(emp.department || 'عام').trim();
        const baseSalary = round2(parseFloat(emp.baseSalary || emp.salary) || 0);
        const allowances = round2(parseFloat(emp.allowances) || 0);
        const insuranceDeduction = round2(parseFloat(emp.socialInsuranceDeduction || emp.insuranceDeduction) || 0);
        const nationalId = emp.nationalId ? String(emp.nationalId).trim() : null;
        const bankName = emp.bankName ? String(emp.bankName).trim() : 'البنك التجاري الدولي CIB';
        const bankIban = emp.bankIban || emp.iban ? String(emp.bankIban || emp.iban).trim() : null;
        const bankCode = emp.bankCode ? String(emp.bankCode).trim() : 'CIB-EG';

        let targetBranchId = defaultBranchId;
        if (emp.branchId && branchByCode.has(emp.branchId)) {
          targetBranchId = branchByCode.get(emp.branchId)!;
        } else if (emp.branch && branchByCode.has(emp.branch)) {
          targetBranchId = branchByCode.get(emp.branch)!;
        }

        const insRes = await client.query(
          `INSERT INTO employees (
             company_id, branch_id, emp_code, full_name, job_title, department,
             base_salary, allowances, social_insurance_deduction, national_id,
             bank_name, bank_iban, bank_code, status
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 'ACTIVE')
           ON CONFLICT (company_id, emp_code)
           DO UPDATE SET
             branch_id = EXCLUDED.branch_id,
             full_name = EXCLUDED.full_name,
             job_title = EXCLUDED.job_title,
             department = EXCLUDED.department,
             base_salary = EXCLUDED.base_salary,
             allowances = EXCLUDED.allowances,
             social_insurance_deduction = EXCLUDED.social_insurance_deduction,
             national_id = COALESCE(EXCLUDED.national_id, employees.national_id),
             bank_name = COALESCE(EXCLUDED.bank_name, employees.bank_name),
             bank_iban = COALESCE(EXCLUDED.bank_iban, employees.bank_iban),
             bank_code = COALESCE(EXCLUDED.bank_code, employees.bank_code),
             status = 'ACTIVE'
           RETURNING id, emp_code, full_name, base_salary`,
          [
            companyId,
            targetBranchId,
            empCode,
            fullName,
            jobTitle,
            department,
            baseSalary,
            allowances,
            insuranceDeduction,
            nationalId,
            bankName,
            bankIban,
            bankCode
          ]
        );

        if (insRes.rows.length > 0) {
          insertedCount++;
          insertedRows.push(insRes.rows[0]);
        }
      }

      await writeAuditLog(client, {
        companyId,
        branchId: defaultBranchId,
        userId: user.userId,
        userName: user.fullName || user.roleCode,
        roleName: user.roleCode,
        actionType: 'BULK_IMPORT_EMPLOYEES',
        moduleName: 'الموارد البشرية HR',
        entityReference: `COUNT:${insertedCount}`,
        details: `استيراد وتحديث دفعة مجمعة من الموظفين بعدد ${insertedCount} موظف`
      });

      const sanitizedEmployees = insertedRows.map((emp) => projectEmployeeAllowList(emp, isSensitiveHrAllowed));
      return { count: insertedCount, employees: sanitizedEmployees };
    });

    return res.status(201).json({
      success: true,
      message: `تم بنجاح استيراد وتسكين ${result.count} موظف في قاعدة البيانات السحابية`,
      ...result
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message, message: err.message });
  }
}
