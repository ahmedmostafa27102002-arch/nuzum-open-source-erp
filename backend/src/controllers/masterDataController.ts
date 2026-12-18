import { Request, Response } from 'express';
import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import { queryWithTenant, withTenantTransaction, writeAuditLog } from '../config/db';
import { invalidateSessionCache, isValidUuid, requireBranchScope } from '../middleware/rbac';
import { round2 } from '../services/ledgerService';

function isStrongPassword(pwd: string): boolean {
  return (
    pwd.length >= 8 &&
    /[A-Z]/.test(pwd) &&
    /[a-z]/.test(pwd) &&
    /[0-9]/.test(pwd) &&
    /[!@#$%^&*()_+\-=\[\]{};':"\\|,.<>\/?~`]/.test(pwd)
  );
}

/**
 * وحدة البيانات الأساسية والماستر داتا (Master Data CRUD Controller)
 * 1. العملاء والموردون (partners)
 * 2. الموظفون (employees)
 * 3. مراكز التكلفة (cost_centers)
 * 4. الأصول الثابتة والعقارات (fixed_assets & real_estate_units)
 * 5. مستخدمو الشركة (users) مع احترام سقف الترخيص (max_active_users)
 * 6. حسابات شجرة الحسابات (chart_of_accounts)
 * 7. مكونات قوائم المواد للتصنيع (manufacturing_bom_items)
 */

export const listPartners = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const partnerType = req.query.partnerType as string | undefined;
  try {
    const params: any[] = [companyId];
    let sql = `SELECT * FROM partners WHERE company_id = $1`;
    if (partnerType && ['CUSTOMER', 'SUPPLIER'].includes(partnerType.toUpperCase())) {
      params.push(partnerType.toUpperCase());
      sql += ` AND partner_type = $2`;
    }
    sql += ` ORDER BY code ASC`;
    const result = await queryWithTenant(companyId, sql, params);
    res.json({ companyScope: companyId, count: result.rowCount, partners: result.rows });
  } catch (err: any) {
    res.status(500).json({ error: err.message, message: err.message });
  }
};

export const listCompanyUsers = async (req: Request, res: Response) => {
  const user = req.user!;
  const isSuper = user.roleCode === 'ADMIN' || user.roleCode === 'OWNER';
  if (!isSuper && !requireBranchScope(user, res)) return;
  const companyId = req.tenantCompanyId || user.companyId;
  try {
    const params: any[] = [companyId];
    let branchFilter = '';
    if (!isSuper) {
      params.push(user.branchId);
      branchFilter = ' AND u.branch_id = $2';
    }
    const result = await queryWithTenant(
      companyId,
      `SELECT u.id, u.company_id, u.branch_id, b.code AS branch_code, b.name_ar AS branch_name,
              r.code AS role_code, r.name_ar AS role_name,
              u.full_name, u.username, u.email, u.is_active, u.created_at
       FROM users u
       JOIN branches b ON b.id = u.branch_id AND b.company_id = u.company_id
       JOIN roles r ON r.id = u.role_id AND r.company_id = u.company_id
       WHERE u.company_id = $1${branchFilter}
       ORDER BY CASE WHEN r.code = 'OWNER' THEN 1 WHEN r.code = 'ADMIN' THEN 2 ELSE 3 END, u.created_at ASC`,
      params
    );
    res.json({ companyScope: companyId, count: result.rowCount, users: result.rows });
  } catch (err: any) {
    res.status(500).json({ error: err.message, message: err.message });
  }
};

export const createPartner = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const {
    partnerType = 'CUSTOMER',
    etaReceiverType = 'B',
    code,
    nameAr,
    category,
    taxNumber,
    nationalId14,
    governorate,
    regionCity,
    street,
    buildingNumber,
    phone,
    email,
    openingBalance = 0
  } = req.body;

  const normalizedType = String(partnerType).toUpperCase();
  const addressFields = [governorate, regionCity, street, buildingNumber];
  if (typeof nameAr !== 'string' || !nameAr.trim()) {
    return res.status(400).json({ error: 'يرجى إدخال اسم العميل أو المورد (nameAr).' });
  }
  if (nameAr.trim().length > 255) {
    return res.status(400).json({
      field: 'nameAr',
      code: 'STRING_LENGTH_EXCEEDED',
      error: 'طول اسم جهة التعامل يتجاوز الحد الأقصى المسموح به (255 حرفاً).'
    });
  }
  if (!['CUSTOMER', 'SUPPLIER'].includes(normalizedType)) {
    return res.status(400).json({ error: 'نوع جهة التعامل غير صالح.' });
  }
  if (addressFields.some((value) => typeof value !== 'string' || !value.trim())) {
    return res.status(400).json({ error: 'يرجى إدخال المحافظة والمدينة والشارع ورقم المبنى.' });
  }
  if (!Number.isFinite(Number(openingBalance)) || Number(openingBalance) !== 0) {
    return res.status(400).json({ error: 'الرصيد الافتتاحي يتطلب مسار ترحيل ومطابقة محاسبية معتمدًا.' });
  }

  try {
    const partner = await withTenantTransaction(companyId, async (client) => {
      const pCode = code || `${normalizedType === 'SUPPLIER' ? 'SUPP' : 'CUST'}-${Date.now().toString().slice(-5)}`;
      const ins = await client.query(
        `INSERT INTO partners
         (company_id, partner_type, eta_receiver_type, code, name_ar, category, tax_number, national_id_14,
          governorate, region_city, street, building_number, phone, email, current_balance)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
         RETURNING *`,
        [
          companyId,
          normalizedType,
          ['B', 'P', 'F'].includes(etaReceiverType) ? etaReceiverType : 'B',
          pCode,
          nameAr.trim(),
          category || null,
          taxNumber || null,
          nationalId14 || null,
          governorate.trim(),
          regionCity.trim(),
          street.trim(),
          buildingNumber.trim(),
          phone || null,
          email || null,
          0
        ]
      );

      await writeAuditLog(client, {
        companyId,
        branchId: user.branchId,
        userId: user.userId,
        userName: user.fullName || user.roleCode,
        roleName: user.roleCode,
        actionType: `CREATE_${normalizedType}`,
        moduleName: 'العملاء والموردون',
        entityReference: pCode,
        details: `إضافة شريك تجاري (${nameAr.trim()}) بكود (${pCode})`
      });

      return ins.rows[0];
    });

    res.status(201).json({ status: 'CREATED', partner });
  } catch (err: any) {
    if (err.code === '23505') {
      return res.status(409).json({ error: 'كود جهة التعامل مستخدم بالفعل؛ لم يتم تعديل السجل الموجود.' });
    }
    res.status(500).json({ error: err.message, message: err.message });
  }
};

export const updatePartner = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const { id } = req.params;
  const { nameAr, phone, email, category, taxNumber, creditLimit } = req.body || {};

  if (!isValidUuid(id)) {
    return res.status(400).json({ error: 'معرّف جهة التعامل غير صالح (UUID مطلوب).' });
  }

  try {
    const updated = await withTenantTransaction(companyId, async (client) => {
      const oldRes = await client.query(
        `SELECT * FROM partners WHERE id = $1 AND company_id = $2 FOR UPDATE`,
        [id, companyId]
      );
      if (oldRes.rowCount === 0) {
        throw new Error('PARTNER_NOT_FOUND: جهة التعامل غير موجودة أو لا تنتمي لهذه المنشأة.');
      }
      const old = oldRes.rows[0];

      const resUp = await client.query(
        `UPDATE partners
         SET name_ar = COALESCE($1, name_ar),
             phone = COALESCE($2, phone),
             email = COALESCE($3, email),
             category = COALESCE($4, category),
             tax_number = COALESCE($5, tax_number)
         WHERE id = $6 AND company_id = $7
         RETURNING *`,
        [
          nameAr ? String(nameAr).trim() : null,
          phone ? String(phone).trim() : null,
          email ? String(email).trim() : null,
          category ? String(category).trim() : null,
          taxNumber ? String(taxNumber).trim() : null,
          id,
          companyId
        ]
      );

      const updatedRow = resUp.rows[0];

      await writeAuditLog(client, {
        companyId,
        branchId: user.branchId,
        userId: user.userId || (user as any).id,
        userName: user.fullName || user.roleCode,
        roleName: user.roleCode,
        actionType: `UPDATE_${old.partner_type || 'PARTNER'}`,
        moduleName: 'العملاء والموردون',
        entityReference: old.code,
        details: JSON.stringify({
          entityId: id,
          code: old.code,
          oldValues: { nameAr: old.name_ar, phone: old.phone, email: old.email, category: old.category },
          newValues: { nameAr: updatedRow.name_ar, phone: updatedRow.phone, email: updatedRow.email, category: updatedRow.category }
        })
      });

      return updatedRow;
    });

    res.json({ status: 'UPDATED', partner: updated });
  } catch (err: any) {
    const isNotFound = err.message.includes('NOT_FOUND') || err.message.includes('PARTNER_NOT_FOUND');
    const requestId = (res.locals as any)?.requestId || undefined;
    res.status(isNotFound ? 404 : 400).json({
      code: isNotFound ? 'PARTNER_NOT_FOUND' : 'BAD_REQUEST',
      field: isNotFound ? 'partnerId' : null,
      error: err.message,
      message: err.message,
      requestId
    });
  }
};

export const deletePartner = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const { id } = req.params;

  if (!isValidUuid(id)) {
    return res.status(400).json({ error: 'معرّف جهة التعامل غير صالح (UUID مطلوب).' });
  }

  try {
    const deleted = await withTenantTransaction(companyId, async (client) => {
      const oldRes = await client.query(
        `SELECT * FROM partners WHERE id = $1 AND company_id = $2 FOR UPDATE`,
        [id, companyId]
      );
      if (oldRes.rowCount === 0) {
        throw new Error('PARTNER_NOT_FOUND: جهة التعامل غير موجودة أو لا تنتمي لهذه المنشأة.');
      }
      const old = oldRes.rows[0];

      await client.query(
        `DELETE FROM partners WHERE id = $1 AND company_id = $2`,
        [id, companyId]
      );

      await writeAuditLog(client, {
        companyId,
        branchId: user.branchId,
        userId: user.userId || (user as any).id,
        userName: user.fullName || user.roleCode,
        roleName: user.roleCode,
        actionType: `DELETE_${old.partner_type || 'PARTNER'}`,
        moduleName: 'العملاء والموردون',
        entityReference: old.code,
        details: JSON.stringify({
          entityId: id,
          code: old.code,
          deletedValues: { nameAr: old.name_ar, code: old.code, type: old.partner_type }
        })
      });

      return old;
    });

    res.json({ status: 'DELETED', message: 'تم حذف جهة التعامل بنجاح وتوثيق العملية في سجل الرقابة.', partner: deleted });
  } catch (err: any) {
    const isNotFound = err.message.includes('NOT_FOUND') || err.message.includes('PARTNER_NOT_FOUND');
    const requestId = (res.locals as any)?.requestId || undefined;
    res.status(isNotFound ? 404 : 400).json({
      code: isNotFound ? 'PARTNER_NOT_FOUND' : 'BAD_REQUEST',
      field: isNotFound ? 'partnerId' : null,
      error: err.message,
      message: err.message,
      requestId
    });
  }
};

export const PUBLIC_EMPLOYEE_FIELDS = [
  'id',
  'company_id',
  'branch_id',
  'branch_name',
  'emp_code',
  'full_name',
  'name_ar',
  'name_en',
  'job_title',
  'job_title_ar',
  'job_title_en',
  'department',
  'department_id',
  'department_name',
  'hire_date',
  'status',
  'employment_status',
  'employment_type',
  'is_active',
  'created_at',
  'updated_at'
];

export function projectEmployeeAllowList(emp: any, isSensitiveHrAllowed: boolean): any {
  if (isSensitiveHrAllowed) return emp;
  const projected: any = {};
  for (const field of PUBLIC_EMPLOYEE_FIELDS) {
    if (field in emp) {
      projected[field] = emp[field];
    }
  }
  return projected;
}

export const listEmployees = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  try {
    const page = Math.max(1, parseInt(req.query.page as string) || 1);
    const limit = Math.min(200, Math.max(1, parseInt(req.query.limit as string) || 50));
    const offset = (page - 1) * limit;

    const requestedBranchId = req.query.branchId as string | undefined;
    const effectiveBranchId =
      user.roleCode !== 'ADMIN' && user.roleCode !== 'OWNER' && user.roleCode !== 'CFO'
        ? user.branchId || requestedBranchId
        : requestedBranchId && requestedBranchId !== 'ALL'
          ? requestedBranchId
          : null;

    let whereSql = 'WHERE company_id = $1';
    const params: any[] = [companyId];

    if (effectiveBranchId && isValidUuid(effectiveBranchId)) {
      params.push(effectiveBranchId);
      whereSql += ` AND (branch_id = $${params.length} OR branch_id IS NULL)`;
    }

    const [countRes, result] = await Promise.all([
      queryWithTenant(
        companyId,
        `SELECT COUNT(*)::int AS total FROM employees ${whereSql}`,
        params
      ),
      queryWithTenant(
        companyId,
        `SELECT * FROM employees ${whereSql} ORDER BY emp_code ASC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, limit, offset]
      )
    ]);
    const totalCount = countRes.rows[0]?.total || 0;

    const userRole = String(user.roleCode || (user as any).role || '').trim().toUpperCase();
    const isSensitiveHrAllowed = ['OWNER', 'CFO', 'HR', 'HR_MANAGER'].includes(userRole);
    const sanitizedEmployees = result.rows.map((emp: any) => projectEmployeeAllowList(emp, isSensitiveHrAllowed));

    res.json({
      companyScope: companyId,
      page,
      limit,
      totalCount,
      count: result.rowCount,
      employees: sanitizedEmployees
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message, message: err.message });
  }
};

export const getEmployeeById = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const { id } = req.params;

  const requestId = req.headers['x-request-id'] || (res.locals as any)?.requestId || crypto.randomUUID();

  if (!isValidUuid(id)) {
    return res.status(400).json({ code: 'INVALID_ID', field: 'id', error: 'معرّف الموظف غير صالح.', message: 'معرّف الموظف غير صالح.', requestId });
  }

  try {
    const result = await queryWithTenant(
      companyId,
      `SELECT e.*, b.name_ar as branch_name
       FROM employees e
       LEFT JOIN branches b ON b.id = e.branch_id
       WHERE e.company_id = $1 AND e.id = $2
       LIMIT 1`,
      [companyId, id]
    );

    if (result.rowCount === 0) {
      return res.status(404).json({ code: 'EMPLOYEE_NOT_FOUND', field: 'id', error: 'الموظف غير موجود أو تم حذفه.', message: 'الموظف غير موجود أو تم حذفه.', requestId });
    }

    const userRole = String(user.roleCode || (user as any).role || '').trim().toUpperCase();
    const isSensitiveHrAllowed = ['OWNER', 'CFO', 'HR', 'HR_MANAGER'].includes(userRole);
    const emp = result.rows[0];
    const sanitized = projectEmployeeAllowList(emp, isSensitiveHrAllowed);

    return res.json({ companyScope: companyId, employee: sanitized, requestId });
  } catch (err: any) {
    return res.status(500).json({ error: err.message, message: err.message, requestId });
  }
};

export const createEmployee = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;

  const userRole = String(user.roleCode || (user as any).role || '').trim().toUpperCase();
  const isSensitiveHrAllowed = ['OWNER', 'CFO', 'HR', 'HR_MANAGER'].includes(userRole);
  if (!isSensitiveHrAllowed) {
    return res.status(403).json({
      code: 'FORBIDDEN_SENSITIVE_HR',
      error: 'إضافة أو تعديل بيانات الموظفين والرواتب مخصص حصرياً للمالك والإدارة المالية والموارد البشرية.'
    });
  }

  const { empCode, fullName, jobTitle = 'موظف', department = 'الإدارة العامة', baseSalary = 0, allowances = 0, socialInsuranceDeduction = 0, branchId } = req.body;
  const normalizedName = String(fullName || '').trim();
  const salary = Number(baseSalary);
  const normalizedAllowances = Number(allowances);
  const insuranceDeduction = Number(socialInsuranceDeduction);

  if (
    !normalizedName ||
    !Number.isFinite(salary) ||
    salary <= 0 ||
    !Number.isFinite(normalizedAllowances) ||
    normalizedAllowances < 0 ||
    !Number.isFinite(insuranceDeduction) ||
    insuranceDeduction < 0 ||
    insuranceDeduction > salary + normalizedAllowances
  ) {
    return res.status(400).json({
      error: 'بيانات الموظف غير صالحة؛ يلزم اسم وراتب أساسي موجب وبدلات/خصومات تأمينات غير سالبة، وألا يتجاوز الخصم إجمالي الاستحقاق.'
    });
  }
  if (branchId && !isValidUuid(branchId)) {
    return res.status(400).json({ error: 'معرّف الفرع غير صالح.' });
  }

  const effectiveBranchId = isValidUuid(branchId) ? branchId : user.branchId;
  if (user.branchId && effectiveBranchId !== user.branchId) {
    return res.status(403).json({ error: 'لا يمكن إنشاء موظف خارج نطاق الفرع المعيّن للمستخدم.' });
  }

  try {
    const emp = await withTenantTransaction(companyId, async (client) => {
      if (effectiveBranchId) {
        const branchRes = await client.query(
          `SELECT id FROM branches WHERE id = $1 AND company_id = $2 LIMIT 1`,
          [effectiveBranchId, companyId]
        );
        if (branchRes.rowCount === 0) {
          throw new Error('BRANCH_NOT_FOUND: الفرع غير مرتبط بالشركة الحالية.');
        }
      }

      const code = empCode || `EMP-${Date.now().toString().slice(-5)}`;
      const ins = await client.query(
        `INSERT INTO employees
         (company_id, branch_id, emp_code, full_name, job_title, department, base_salary, allowances, social_insurance_deduction, status)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'ACTIVE')
         RETURNING *`,
        [
          companyId,
          effectiveBranchId,
          code,
          normalizedName,
          jobTitle,
          department,
          round2(salary),
          round2(normalizedAllowances),
          round2(insuranceDeduction)
        ]
      );

      await writeAuditLog(client, {
        companyId,
        branchId: user.branchId,
        userId: user.userId,
        userName: user.fullName || user.roleCode,
        roleName: user.roleCode,
        actionType: 'CREATE_EMPLOYEE',
        moduleName: 'الموارد البشرية HR',
        entityReference: code,
        details: `إضافة ملف الموظف (${normalizedName}) براتب أساسي ${salary}`
      });

      return ins.rows[0];
    });

    res.status(201).json({ status: 'CREATED', employee: projectEmployeeAllowList(emp, isSensitiveHrAllowed) });
  } catch (err: any) {
    const status = err.message?.startsWith('BRANCH_NOT_FOUND') ? 400 : 500;
    res.status(status).json({ error: err.message, message: err.message });
  }
};

export const createCostCenter = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const { code, nameAr, annualBudget = 0, managerName = '' } = req.body;

  if (!nameAr) {
    return res.status(400).json({ error: 'يرجى إدخال اسم مركز التكلفة (nameAr).' });
  }

  try {
    const cc = await withTenantTransaction(companyId, async (client) => {
      const ccCode = code || `CC-${Date.now().toString().slice(-4)}`;
      const ins = await client.query(
        `INSERT INTO cost_centers (company_id, branch_id, code, name_ar, annual_budget, manager_name)
         VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT (company_id, code)
         DO UPDATE SET name_ar = EXCLUDED.name_ar, annual_budget = EXCLUDED.annual_budget
         RETURNING *`,
        [companyId, user.branchId, ccCode, nameAr, round2(annualBudget), managerName]
      );
      return ins.rows[0];
    });
    res.status(201).json({ status: 'CREATED', costCenter: cc });
  } catch (err: any) {
    res.status(500).json({ error: err.message, message: err.message });
  }
};

export const createFixedAsset = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const { assetCode, assetName, purchaseDate, purchaseCost, depreciationRate = 15 } = req.body;
  const cost = round2(purchaseCost);

  if (!assetName || cost <= 0) {
    return res.status(400).json({ error: 'يرجى إدخال اسم الأصل الثابت (assetName) وتكلفة الشراء (purchaseCost > 0).' });
  }

  try {
    const asset = await withTenantTransaction(companyId, async (client) => {
      const code = assetCode || `AST-${Date.now().toString().slice(-5)}`;
      const ins = await client.query(
        `INSERT INTO fixed_assets
         (company_id, branch_id, asset_code, asset_name, purchase_date, purchase_cost, depreciation_rate, accumulated_depreciation, net_book_value)
         VALUES ($1,$2,$3,$4,COALESCE($5::date, CURRENT_DATE),$6,$7,0,$6)
         ON CONFLICT (company_id, asset_code)
         DO UPDATE SET asset_name = EXCLUDED.asset_name, depreciation_rate = EXCLUDED.depreciation_rate
         RETURNING *`,
        [companyId, user.branchId, code, assetName, purchaseDate || null, cost, round2(depreciationRate)]
      );
      return ins.rows[0];
    });
    res.status(201).json({ status: 'CREATED', fixedAsset: asset });
  } catch (err: any) {
    res.status(500).json({ error: err.message, message: err.message });
  }
};

export const createAccountInChart = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const { accountCode, nameAr, accountType, level = 2, normalBalance } = req.body;

  if (typeof accountCode !== 'string' || !accountCode.trim() || typeof nameAr !== 'string' || !nameAr.trim()) {
    return res.status(400).json({ error: 'يرجى إدخال كود الحساب (accountCode) واسم الحساب (nameAr).' });
  }

  const validTypes = ['ASSET', 'LIABILITY', 'EQUITY', 'REVENUE', 'EXPENSE'];
  const cleanType = String(accountType || '').toUpperCase();
  if (!validTypes.includes(cleanType)) {
    return res.status(400).json({ error: 'تصنيف الحساب غير صالح.' });
  }
  if (!Number.isInteger(Number(level)) || Number(level) < 1 || Number(level) > 10) {
    return res.status(400).json({ error: 'مستوى الحساب غير صالح.' });
  }
  const normBal = normalBalance || (['ASSET', 'EXPENSE'].includes(cleanType) ? 'DEBIT' : 'CREDIT');
  if (!['DEBIT', 'CREDIT'].includes(String(normBal).toUpperCase())) {
    return res.status(400).json({ error: 'الرصيد الطبيعي للحساب غير صالح.' });
  }

  try {
    const account = await withTenantTransaction(companyId, async (client) => {
      const ins = await client.query(
        `INSERT INTO chart_of_accounts (company_id, account_code, name_ar, account_type, level, normal_balance, is_postable)
         VALUES ($1,$2,$3,$4,$5,$6,TRUE)
         RETURNING *`,
        [companyId, accountCode.trim(), nameAr.trim(), cleanType, Number(level), String(normBal).toUpperCase()]
      );
      return ins.rows[0];
    });
    res.status(201).json({ status: 'CREATED', account });
  } catch (err: any) {
    if (err.code === '23505') {
      return res.status(409).json({ error: 'كود الحساب مستخدم بالفعل؛ لم يتم تعديل الحساب الموجود.' });
    }
    res.status(500).json({ error: err.message, message: err.message });
  }
};

export const createCompanyUser = async (req: Request, res: Response) => {
  const caller = req.user!;
  const isOwner = caller.roleCode === 'OWNER';
  const isAdmin = caller.roleCode === 'ADMIN';
  const companyId = req.tenantCompanyId || caller.companyId;

  const { fullName: rawFullName, username: rawUsername, email: rawEmail, password, roleCode: rawRoleCode, branchId } = req.body;
  const fullName = typeof rawFullName === 'string' ? rawFullName.trim() : '';
  const email = typeof rawEmail === 'string' ? rawEmail.trim().toLowerCase() : '';
  const username = typeof rawUsername === 'string' && rawUsername.trim() ? rawUsername.trim().toLowerCase() : (email ? email.split('@')[0] : '');
  const roleCode = typeof rawRoleCode === 'string' ? rawRoleCode.trim().toUpperCase() : '';

  if (!fullName || fullName.length > 150 || !email || email.length > 180 ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
    !username || username.length < 3 || username.length > 80 ||
    typeof password !== 'string' || password.length < 8) {
    return res.status(400).json({ error: 'يرجى إدخال الاسم الكامل، اسم مستخدم صحيح (3 أحرف على الأقل)، البريد الإلكتروني، وكلمة المرور (8 أحرف على الأقل).' });
  }
  if (!isStrongPassword(password)) {
    return res.status(400).json({
      error: 'كلمة المرور يجب أن تحتوي على حرف كبير، حرف صغير، رقم، ورمز خاص واحد على الأقل (مثال: Nuzum@2026).'
    });
  }

  if (!roleCode) return res.status(400).json({ error: 'يرجى تحديد الدور الوظيفي للمستخدم الجديد.' });
  const normalizedRoleCode = roleCode === 'INVENTORY' ? 'INVENTORY_MGR' : roleCode;

  if (normalizedRoleCode === 'OWNER' && !isOwner) {
    return res.status(403).json({ error: 'صاحب الشركة فقط هو المخول بتعيين حساب صاحب شركة آخر.' });
  }
  if (normalizedRoleCode === 'ADMIN' && !isOwner && !isAdmin) {
    return res.status(403).json({ error: 'إنشاء مدير شركة يتطلب تنفيذ العملية بواسطة صاحب الشركة أو مدير النظام.' });
  }
  if (!isOwner && !isAdmin) {
    if (!branchId || !isValidUuid(branchId) || branchId !== caller.branchId) {
      return res.status(403).json({ error: 'لا يمكن إنشاء مستخدم في فرع خارج نطاقك.' });
    }
  }

  try {
    const createdUser = await withTenantTransaction(companyId, async (client) => {
      let resolvedBranchId = null;
      if (isValidUuid(branchId)) {
        const branchRes = await client.query(
          `SELECT id FROM branches WHERE id = $1 AND company_id = $2 AND is_active = TRUE LIMIT 1`,
          [branchId, companyId]
        );
        if ((branchRes.rowCount ?? 0) > 0) resolvedBranchId = branchRes.rows[0].id;
      }
      if (!resolvedBranchId) {
        const branchRes = await client.query(
          `SELECT id FROM branches WHERE company_id = $1 AND is_active = TRUE AND (code = $2 OR is_main_branch = TRUE) ORDER BY is_main_branch DESC LIMIT 1`,
          [companyId, branchId || '']
        );
        if ((branchRes.rowCount ?? 0) > 0) resolvedBranchId = branchRes.rows[0].id;
      }
      if (!resolvedBranchId) {
        throw new Error('BRANCH_NOT_FOUND: الفرع غير نشط أو غير مرتبط بالشركة الحالية.');
      }
      if (!isOwner && !isAdmin && caller.branchId && resolvedBranchId !== caller.branchId) {
        throw new Error('UNAUTHORIZED_BRANCH: لا يمكن إنشاء مستخدم في فرع خارج نطاقك.');
      }
      // التحقق من الحد الأقصى للمستخدمين النشطين في الترخيص
      const licRes = await client.query(`SELECT max_active_users FROM tenant_licenses WHERE company_id = $1 LIMIT 1`, [companyId]);
      const cntRes = await client.query(`SELECT COUNT(*)::int AS cnt FROM users WHERE company_id = $1 AND is_active = TRUE`, [companyId]);
      const maxUsers = Number(licRes.rows[0]?.max_active_users || 25);
      if ((cntRes.rows[0]?.cnt || 0) >= maxUsers) {
        throw new Error(`USER_LIMIT_REACHED: تم الوصول للحد الأقصى للمستخدمين المسموح به في الترخيص (${maxUsers} مستخدم).`);
      }

      const roleRes = await client.query(`SELECT id, code, name_ar FROM roles WHERE company_id = $1 AND code = $2 LIMIT 1`, [companyId, normalizedRoleCode]);
      if (roleRes.rowCount === 0) {
        throw new Error(`ROLE_NOT_FOUND: الدور الوظيفي (${normalizedRoleCode}) غير موجود.`);
      }

      const passHash = await bcrypt.hash(String(password), 10);
      const ins = await client.query(
        `INSERT INTO users (company_id, branch_id, role_id, full_name, username, email, password_hash)
         VALUES ($1,$2,$3,$4,$5,$6,$7)
         RETURNING id, company_id, branch_id, full_name, username, email, is_active, created_at`,
        [companyId, resolvedBranchId, roleRes.rows[0].id, fullName, username, email, passHash]
      );

      await writeAuditLog(client, {
        companyId,
        branchId: caller.branchId || resolvedBranchId,
        userId: caller.userId,
        userName: caller.fullName || caller.roleCode,
        roleName: caller.roleCode,
        actionType: 'CREATE_USER',
        moduleName: 'إدارة المستخدمين والصلاحيات',
        entityReference: username,
        details: `إضافة مستخدم جديد (${fullName} - @${username}) بدور (${normalizedRoleCode}) بواسطة (${caller.fullName})`
      });

      return {
        ...ins.rows[0],
        role_code: roleRes.rows[0].code,
        role_name: roleRes.rows[0].name_ar
      };
    });

    res.status(201).json({ status: 'CREATED', user: createdUser });
  } catch (err: any) {
    if (err.code === '23505') {
      const msg = err.detail?.includes('username')
        ? 'اسم المستخدم هذا مسجل بالفعل في هذه الشركة. اختر اسم مستخدم آخر.'
        : 'البريد الإلكتروني مستخدم بالفعل في هذه الشركة.';
      return res.status(409).json({ error: msg });
    }
    const status = err.message?.startsWith('USER_LIMIT_REACHED') ? 403 :
      err.message?.startsWith('BRANCH_NOT_FOUND') ? 400 :
        err.message?.startsWith('ROLE_NOT_FOUND') ? 400 : 500;
    res.status(status).json({ error: err.message, message: err.message });
  }
};

export const updateCompanyUser = async (req: Request, res: Response) => {
  const caller = req.user!;
  const isOwner = caller.roleCode === 'OWNER';
  const isAdmin = caller.roleCode === 'ADMIN';
  const companyId = req.tenantCompanyId || caller.companyId;
  const targetUserId = req.params.id;

  if (!isValidUuid(targetUserId)) {
    return res.status(400).json({ error: 'معرّف المستخدم غير صالح.' });
  }

  const { fullName, roleCode, branchId, password, isActive } = req.body;
  if (password !== undefined && password !== null && String(password).length > 0) {
    if (!isStrongPassword(String(password))) {
      return res.status(400).json({
        error: 'كلمة المرور الجديدة يجب ألا تقل عن 8 أحرف وأن تحتوي على حرف كبير، حرف صغير، رقم، ورمز خاص واحد على الأقل.'
      });
    }
  }

  let shouldInvalidateSessions = false;

  try {
    const updated = await withTenantTransaction(companyId, async (client) => {
      // جلب بيانات المستخدم المستهدف للتحقق من هرمية الصلاحيات
      const targetRes = await client.query(
        `SELECT u.id, u.full_name, u.username, u.email, u.branch_id, u.role_id, u.is_active, r.code AS role_code
         FROM users u
         JOIN roles r ON r.id = u.role_id
         WHERE u.id = $1 AND u.company_id = $2`,
        [targetUserId, companyId]
      );

      if (targetRes.rowCount === 0) {
        throw new Error('USER_NOT_FOUND: المستخدم غير موجود في هذه الشركة.');
      }

      const target = targetRes.rows[0];

      // حماية صارمة: لا يمكن لأي مستخدم بما في ذلك المدير تعديل صاحب الشركة (OWNER) إلا إذا كان المتصل هو المالك نفسه
      if (target.role_code === 'OWNER' && !isOwner) {
        throw new Error('OWNER_PROTECTION: صاحب الشركة فقط هو المخول بتعديل حسابه أو تعيين مالك آخر.');
      }

      // لا يمكن للمدير ترقية أي مستخدم إلى OWNER
      if (roleCode && String(roleCode).toUpperCase() === 'OWNER' && !isOwner) {
        throw new Error('OWNER_ROLE_RESTRICTED: صاحب الشركة فقط يمكنه منح صلاحية المالك.');
      }

      // لا يمكن للمدير تغيير دور أو عزل مدير آخر إذا لم يكن المالك
      if (target.role_code === 'ADMIN' && roleCode && roleCode !== 'ADMIN' && !isOwner) {
        throw new Error('ADMIN_DEMOTION_RESTRICTED: صاحب الشركة فقط هو المخول بتغيير دور أو عزل مدير النظام.');
      }

      let newRoleId = target.role_id;
      if (roleCode) {
        const normRole = String(roleCode).toUpperCase() === 'INVENTORY' ? 'INVENTORY_MGR' : String(roleCode).toUpperCase();
        const rRes = await client.query(`SELECT id FROM roles WHERE company_id = $1 AND code = $2`, [companyId, normRole]);
        if (rRes.rowCount === 0) throw new Error('ROLE_NOT_FOUND: الدور الوظيفي غير موجود.');
        newRoleId = rRes.rows[0].id;
      }

      let newPassHash = null;
      if (password !== undefined && password !== null && String(password).length > 0) {
        newPassHash = await bcrypt.hash(String(password), 10);
      }

      const resolvedNewBranch = branchId && isValidUuid(branchId) ? branchId : null;
      if (resolvedNewBranch) {
        const bCheck = await client.query(
          `SELECT id FROM branches WHERE id = $1 AND company_id = $2 AND is_active = TRUE LIMIT 1`,
          [resolvedNewBranch, companyId]
        );
        if (bCheck.rowCount === 0) {
          throw new Error('BRANCH_NOT_FOUND: الفرع المحدد غير موجود أو غير نشط في هذه الشركة.');
        }
      }

      const upd = await client.query(
        `UPDATE users
         SET full_name = COALESCE($1, full_name),
             branch_id = COALESCE($2, branch_id),
             role_id = COALESCE($3, role_id),
             password_hash = COALESCE($4, password_hash),
             is_active = COALESCE($5, is_active)
         WHERE id = $6 AND company_id = $7
         RETURNING id, full_name, username, email, branch_id, is_active`,
        [
          fullName ? String(fullName).trim() : null,
          resolvedNewBranch,
          newRoleId,
          newPassHash,
          typeof isActive === 'boolean' ? isActive : null,
          targetUserId,
          companyId
        ]
      );

      const roleChanged = newRoleId !== target.role_id;
      const branchChanged = Boolean(resolvedNewBranch && resolvedNewBranch !== target.branch_id);
      const deactivated = typeof isActive === 'boolean' && isActive === false && target.is_active !== false;
      const passwordChanged = Boolean(newPassHash);
      if (roleChanged || branchChanged || deactivated || passwordChanged) {
        shouldInvalidateSessions = true;
        await client.query(
          `UPDATE user_sessions
           SET is_revoked = TRUE, revoked_reason = 'USER_SECURITY_PROFILE_UPDATED'
           WHERE user_id = $1 AND company_id = $2 AND is_revoked = FALSE`,
          [targetUserId, companyId]
        );
      }

      await writeAuditLog(client, {
        companyId,
        branchId: caller.branchId,
        userId: caller.userId,
        userName: caller.fullName || caller.roleCode,
        roleName: caller.roleCode,
        actionType: 'UPDATE_USER',
        moduleName: 'إدارة المستخدمين والصلاحيات',
        entityReference: target.username || target.email,
        details: `تعديل بيانات المستخدم (${target.full_name}) بواسطة (${caller.fullName})`
      });

      return upd.rows[0];
    });

    if (shouldInvalidateSessions) {
      invalidateSessionCache(companyId);
    }
    res.json({ status: 'UPDATED', user: updated });
  } catch (err: any) {
    const status = err.message?.startsWith('OWNER_PROTECTION') || err.message?.startsWith('ADMIN_DEMOTION_RESTRICTED') ? 403 :
      err.message?.startsWith('USER_NOT_FOUND') ? 404 : 500;
    res.status(status).json({ error: err.message, message: err.message });
  }
};

export const deleteOrDeactivateCompanyUser = async (req: Request, res: Response) => {
  const caller = req.user!;
  const isOwner = caller.roleCode === 'OWNER';
  const isAdmin = caller.roleCode === 'ADMIN';
  const companyId = req.tenantCompanyId || caller.companyId;
  const targetUserId = req.params.id;

  if (!isValidUuid(targetUserId)) {
    return res.status(400).json({ error: 'معرّف المستخدم غير صالح.' });
  }

  if (targetUserId === caller.userId) {
    return res.status(400).json({ error: 'لا يمكنك إيقاف أو حذف حسابك الخاص.' });
  }

  try {
    await withTenantTransaction(companyId, async (client) => {
      const targetRes = await client.query(
        `SELECT u.id, u.full_name, u.username, u.email, r.code AS role_code
         FROM users u
         JOIN roles r ON r.id = u.role_id
         WHERE u.id = $1 AND u.company_id = $2`,
        [targetUserId, companyId]
      );

      if (targetRes.rowCount === 0) {
        throw new Error('USER_NOT_FOUND: المستخدم غير موجود.');
      }

      const target = targetRes.rows[0];

      if (target.role_code === 'OWNER') {
        throw new Error('CANNOT_DELETE_OWNER: لا يمكن إيقاف أو حذف حساب صاحب الشركة نهائياً.');
      }

      if (target.role_code === 'ADMIN' && !isOwner) {
        throw new Error('OWNER_ONLY_CAN_REMOVE_ADMIN: صاحب الشركة فقط هو المخول بإزالة أو إيقاف مدير النظام.');
      }

      // إلغاء تفعيل المستخدم وإبطال جلساته فوراً
      await client.query(`UPDATE users SET is_active = FALSE WHERE id = $1 AND company_id = $2`, [targetUserId, companyId]);
      await client.query(
        `UPDATE user_sessions SET is_revoked = TRUE, revoked_reason = 'ADMIN_REVOKED' WHERE user_id = $1 AND company_id = $2`,
        [targetUserId, companyId]
      );

      await writeAuditLog(client, {
        companyId,
        branchId: caller.branchId,
        userId: caller.userId,
        userName: caller.fullName || caller.roleCode,
        roleName: caller.roleCode,
        actionType: 'DEACTIVATE_USER',
        moduleName: 'إدارة المستخدمين والصلاحيات',
        entityReference: target.username || target.email,
        details: `إيقاف حساب المستخدم (${target.full_name} - @${target.username}) وإبطال كافة جلساته بواسطة (${caller.fullName})`
      });
    });

    invalidateSessionCache(companyId);
    res.json({ status: 'DEACTIVATED', message: 'تم إيقاف حساب المستخدم وإبطال كافة جلساته بنجاح.' });
  } catch (err: any) {
    const status = err.message?.startsWith('CANNOT_DELETE_OWNER') || err.message?.startsWith('OWNER_ONLY_CAN_REMOVE_ADMIN') ? 403 :
      err.message?.startsWith('USER_NOT_FOUND') ? 404 : 500;
    res.status(status).json({ error: err.message, message: err.message });
  }
};

export const upsertBomItem = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const { finishedProductId, componentProductId, qtyPerUnit = 1, scrapPct = 0, routingStage = 'STAGE_1_PREPARATION' } = req.body;

  if (!finishedProductId || !componentProductId || Number(qtyPerUnit) <= 0) {
    return res.status(400).json({ error: 'يرجى تحديد المنتج التام (finishedProductId) والمادة الخام (componentProductId) والكمية المعيارية.' });
  }

  try {
    const bomItem = await withTenantTransaction(companyId, async (client) => {
      const ins = await client.query(
        `INSERT INTO manufacturing_bom_items
         (company_id, finished_product_id, component_product_id, qty_per_unit, scrap_pct, routing_stage)
         VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT (company_id, finished_product_id, component_product_id)
         DO UPDATE SET qty_per_unit = EXCLUDED.qty_per_unit, scrap_pct = EXCLUDED.scrap_pct, routing_stage = EXCLUDED.routing_stage
         RETURNING *`,
        [companyId, finishedProductId, componentProductId, round2(qtyPerUnit), round2(scrapPct), routingStage]
      );
      return ins.rows[0];
    });
    res.status(201).json({ status: 'BOM_ITEM_SAVED', bomItem });
  } catch (err: any) {
    res.status(500).json({ error: err.message, message: err.message });
  }
};
