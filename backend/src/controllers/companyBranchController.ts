import { Request, Response } from 'express';
import { queryWithTenant, withTenantTransaction, writeAuditLog } from '../config/db';

export const getCompanyAndBranches = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  try {
    const [compRes, branchRes, whRes] = await Promise.all([
      queryWithTenant(companyId, `SELECT * FROM companies WHERE id = $1`, [companyId]),
      queryWithTenant(
        companyId,
        `SELECT * FROM branches WHERE company_id = $1 ORDER BY is_main_branch DESC, created_at ASC`,
        [companyId]
      ),
      queryWithTenant(
        companyId,
        `SELECT * FROM warehouses WHERE company_id = $1 ORDER BY created_at ASC`,
        [companyId]
      )
    ]);

    const comp = compRes.rows[0];
    if (user.roleCode === 'SALESMAN' || user.roleCode === 'DRIVER') {
      return res.json({
        company: {
          id: comp?.id,
          name_ar: comp?.name_ar,
          name_en: comp?.name_en,
          currency_code: comp?.currency_code || 'EGP'
        },
        branches: (branchRes.rows || []).filter((b: any) => !user.branchId || b.id === user.branchId).map((b: any) => ({
          id: b.id,
          name_ar: b.name_ar,
          code: b.code
        })),
        warehouses: []
      });
    }

    res.json({
      company: comp,
      branches: branchRes.rows,
      warehouses: whRes.rows
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message, message: err.message });
  }
};

export const createBranch = async (req: Request, res: Response) => {
  const user = req.user!;
  if (user.roleCode !== 'ADMIN' && user.roleCode !== 'OWNER') {
    return res.status(403).json({ error: 'إنشاء فرع جديد عملية على مستوى الشركة وتتطلب مالك أو مدير الشركة.' });
  }
  const companyId = req.tenantCompanyId || user.companyId;
  const { code: rawCode, nameAr: rawName, city: rawCity, address, phone, managerName, warehouseName } = req.body;
  const code = typeof rawCode === 'string' ? rawCode.trim().toUpperCase() : '';
  const nameAr = typeof rawName === 'string' ? rawName.trim() : '';
  const city = typeof rawCity === 'string' ? rawCity.trim() : '';

  if (!code || code.length > 30 || !nameAr || nameAr.length > 150 || !city || city.length > 100) {
    return res.status(400).json({ error: 'يرجى إدخال كود الفرع (code) واسم الفرع (nameAr) والمدينة (city).' });
  }

  try {
    const branch = await withTenantTransaction(companyId, async (client) => {
      // التحقق من الحد الأقصى للفروع في ترخيص الشركة
      const licRes = await client.query(
        `SELECT max_branches FROM tenant_licenses WHERE company_id = $1 LIMIT 1`,
        [companyId]
      );
      const countRes = await client.query(
        `SELECT COUNT(*)::int AS cnt FROM branches WHERE company_id = $1 AND is_active = TRUE`,
        [companyId]
      );
      const maxBranches = Number(licRes.rows[0]?.max_branches || 8);
      if ((countRes.rows[0]?.cnt || 0) >= maxBranches) {
        throw new Error(`BRANCH_LIMIT_REACHED: تم الوصول للحد الأقصى للفروع المسموح بها في الترخيص (${maxBranches} فروع).`);
      }

      const brRes = await client.query(
        `INSERT INTO branches (company_id, code, eta_branch_id, name_ar, city, address, phone, manager_name)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
        [companyId, code, '0', nameAr, city, address || '', phone || '', managerName || '']
      );
      const createdBranch = brRes.rows[0];

      const warehouseRes = await client.query(
        `INSERT INTO warehouses (company_id, branch_id, code, name_ar)
         VALUES ($1,$2,$3,$4)
         ON CONFLICT (company_id, code) DO NOTHING
         RETURNING id`,
        [companyId, createdBranch.id, `WH-${code}`, warehouseName || `مستودع ${nameAr}`]
      );
      if (warehouseRes.rowCount === 0) {
        throw new Error('WAREHOUSE_CODE_CONFLICT: كود المستودع المرتبط مستخدم بالفعل.');
      }

      await writeAuditLog(client, {
        companyId,
        branchId: createdBranch.id,
        userId: user.userId,
        userName: user.fullName || 'مدير النظام',
        roleName: user.roleCode,
        actionType: 'CREATE_BRANCH',
        moduleName: 'الشركات والفروع',
        entityReference: code,
        details: `إنشاء فرع جديد (${nameAr}) ومستودع مرتبط به`
      });

      return createdBranch;
    });

    res.status(201).json(branch);
  } catch (err: any) {
    if (err.code === '23505') {
      return res.status(409).json({ error: 'كود الفرع مستخدم بالفعل في الشركة الحالية.' });
    }
    const status = err.message?.startsWith('BRANCH_LIMIT_REACHED') ? 403 :
      err.message?.startsWith('WAREHOUSE_CODE_CONFLICT') ? 409 : 500;
    res.status(status).json({ error: err.message, message: err.message });
  }
};
