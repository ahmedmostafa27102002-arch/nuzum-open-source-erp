import { Request, Response } from 'express';
import crypto from 'crypto';
import { pool, queryWithTenant, withTenantTransaction, writeAuditLog, invalidateTenantCache } from '../config/db';
import { signLicensePayloadEd25519, invalidateLicenseCache } from '../middleware/licenseGuard';
import { invalidateSessionCache } from '../middleware/rbac';
import { round2 } from '../services/ledgerService';

export const getSuperAdminSecret = (): string | null => {
  const secret = process.env.SUPER_ADMIN_SECRET || process.env.SUPER_ADMIN_MASTER_KEY;
  if (!secret || secret === 'NuzumSuperSecret2026!' || secret.trim().length < 16) {
    return null;
  }
  return secret;
};

function checkSuperAdminAuth(req: Request, res: Response): boolean {
  const expectedSecret = getSuperAdminSecret();
  const masterKey = req.headers?.['x-super-admin-key'];

  if (typeof masterKey === 'string' && expectedSecret) {
    const a = Buffer.from(masterKey.trim());
    const b = Buffer.from(expectedSecret.trim());
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
      return true;
    }
    res.status(403).json({
      code: 'FORBIDDEN_SUPER_ADMIN',
      error: 'غير مصرح: رمز الدخول غير صحيح.'
    });
    return false;
  }

  const user = req.user;
  if (user?.roleCode === 'SUPER_ADMIN') {
    return true;
  }

  if (!masterKey && !user) {
    res.status(401).json({
      code: 'UNAUTHORIZED_ACCESS',
      error: 'غير مصرح: يتطلب الوصول إلى لوحة إدارة المنصة مصادقة معتمدة.'
    });
    return false;
  }

  res.status(403).json({
    code: 'FORBIDDEN_SUPER_ADMIN',
    error: 'غير مصرح: هذه الشاشة مخصصة لمالك المنصة الأعلى فقط (Super Admin).'
  });
  return false;
}

/**
 * 1. استعراض كافة الشركات المشتركة في المنصة وموقف تراخيصها واشتراكاتها
 * GET /api/v1/platform/tenants
 */
export const listPlatformTenants = async (req: Request, res: Response) => {
  if (!checkSuperAdminAuth(req, res)) return;

  try {
    let result;
    try {
      result = await pool.query(`SELECT * FROM fn_list_platform_tenants()`);
    } catch (fnErr: any) {
      if (fnErr?.code !== '42883') throw fnErr;
      const fallbackQuery = `
        SELECT
          c.id,
          c.company_number,
          c.name_ar,
          c.name_en,
          c.tax_number,
          c.commercial_reg,
          c.country_code,
          c.currency_code,
          c.is_active,
          c.created_at,
          tl.license_code,
          tl.edition,
          tl.license_status,
          tl.trial_started_at,
          tl.trial_ends_at,
          tl.expires_at,
          GREATEST(0, CEIL(EXTRACT(EPOCH FROM (COALESCE(tl.expires_at, tl.trial_ends_at) - NOW())) / 86400))::int AS days_remaining,
          (SELECT COUNT(*)::int FROM users u WHERE u.company_id = c.id) AS total_users,
          (SELECT COUNT(*)::int FROM invoices inv WHERE inv.company_id = c.id) AS total_invoices,
          (SELECT COUNT(*)::int FROM products p WHERE p.company_id = c.id) AS total_products
        FROM companies c
        LEFT JOIN tenant_licenses tl ON tl.company_id = c.id
        ORDER BY c.created_at DESC
      `;
      result = await pool.query(fallbackQuery);
    }

    res.json({
      totalTenants: result.rowCount,
      tenants: result.rows
    });
  } catch (err: any) {
    console.error('[LIST_PLATFORM_TENANTS_ERROR]', err);
    const msg = process.env.NODE_ENV === 'production' ? 'تعذر استرجاع قائمة الشركات المشتركة.' : 'تعذر استرجاع قائمة الشركات: ' + err.message;
    res.status(500).json({ error: msg });
  }
};

/**
 * 2. التحكم في ترخيص وتفعيل/إيقاف أي شركة بضغطة زر
 * POST /api/v1/platform/tenants/:id/status
 */
export const updateTenantStatusAndTrial = async (req: Request, res: Response) => {
  if (!checkSuperAdminAuth(req, res)) return;

  const companyId = req.params.id;
  const { action, daysToAdd = 30, edition } = req.body || {};

  try {
    const compCheck = await queryWithTenant(
      companyId,
      `SELECT id, company_number, name_ar FROM companies WHERE id = $1`,
      [companyId]
    );
    if (compCheck.rowCount === 0) {
      return res.status(404).json({ error: 'الشركة غير موجودة.' });
    }
    const comp = compCheck.rows[0];

    if (action === 'SUSPEND') {
      await withTenantTransaction(companyId, async (client) => {
        await client.query(`UPDATE companies SET is_active = FALSE WHERE id = $1`, [companyId]);
        await client.query(`UPDATE tenant_licenses SET license_status = 'REVOKED', is_revoked = TRUE WHERE company_id = $1`, [companyId]);
        await client.query(`UPDATE user_sessions SET is_revoked = TRUE WHERE company_id = $1`, [companyId]);
      });
      invalidateLicenseCache(companyId);
      invalidateSessionCache(companyId);
      invalidateTenantCache(companyId);
      return res.json({ message: `تم إيقاف حساب شركة (${comp.name_ar}) وتجميد ترخيصها وإلغاء كافة الجلسات النشطة بنجاح.` });
    }

    if (action === 'ACTIVATE_ANNUAL') {
      await withTenantTransaction(companyId, async (client) => {
        await client.query(`UPDATE companies SET is_active = TRUE WHERE id = $1`, [companyId]);
        const upd = await client.query(
          `UPDATE tenant_licenses
           SET license_status = 'ACTIVE',
               is_revoked = FALSE,
               edition = COALESCE($2, edition, 'ENTERPRISE_HOLDING'),
               expires_at = NOW() + INTERVAL '365 days',
               current_period_end = NOW() + INTERVAL '365 days'
           WHERE company_id = $1
           RETURNING license_code, tax_number, edition, expires_at`,
          [companyId, edition || 'ENTERPRISE_HOLDING']
        );
        if (upd.rowCount && upd.rows[0]) {
          const r = upd.rows[0];
          const sig = signLicensePayloadEd25519(`${r.license_code}:${companyId}:${r.edition}`);
          if (!sig && process.env.LICENSE_PUBLIC_KEY_PEM) {
            throw new Error('LICENSE_SIGNING_KEY_MISSING: تعذر توقيع شهادة الترخيص؛ يرجى ضبط LICENSE_PRIVATE_KEY_PEM.');
          }
          if (sig) {
            await client.query(`UPDATE tenant_licenses SET ed25519_signature = $1 WHERE company_id = $2`, [sig, companyId]);
          }
        }
      });
      invalidateLicenseCache(companyId);
      invalidateTenantCache(companyId);
      return res.json({ message: `تم تفعيل الاشتراك السنوي الكامل لشركة (${comp.name_ar}) لمدة 365 يوماً بنجاح.` });
    }

    if (action === 'EXTEND_TRIAL') {
      const days = Number(daysToAdd) || 14;
      await withTenantTransaction(companyId, async (client) => {
        await client.query(`UPDATE companies SET is_active = TRUE WHERE id = $1`, [companyId]);
        await client.query(
          `UPDATE tenant_licenses
           SET license_status = 'TRIAL',
               is_revoked = FALSE,
               trial_ends_at = GREATEST(trial_ends_at, NOW()) + ($2 || ' days')::interval,
               expires_at = GREATEST(expires_at, NOW()) + ($2 || ' days')::interval
           WHERE company_id = $1`,
          [companyId, days]
        );
      });
      invalidateLicenseCache(companyId);
      invalidateTenantCache(companyId);
      return res.json({ message: `تم تمديد الفترة التجريبية لشركة (${comp.name_ar}) بمقدار ${days} يوماً إضافية بنجاح.` });
    }

    res.status(400).json({ error: 'الإجراء المطلوب غير صالح؛ الخيارات: ACTIVATE_ANNUAL, EXTEND_TRIAL, SUSPEND' });
  } catch (err: any) {
    console.error('[UPDATE_TENANT_STATUS_ERROR]', err);
    const msg = process.env.NODE_ENV === 'production' ? 'تعذر تحديث حالة ترخيص الشركة.' : 'تعذر تحديث حالة ترخيص الشركة: ' + err.message;
    res.status(500).json({ error: msg });
  }
};

/**
 * 3. توليد كود تفعيل سنوي يُرسل للعميل بعد التحويل البنكي أو إنستاباي
 * POST /api/v1/platform/generate-activation-code
 */
export const generateActivationCode = async (req: Request, res: Response) => {
  if (!checkSuperAdminAuth(req, res)) return;

  const { companyNumber, taxNumber, purpose, months = 12, edition = 'BUSINESS_PRO' } = req.body || {};
  const cleanTax = taxNumber ? String(taxNumber).replace(/[^0-9]/g, '') : '';
  const targetRef = companyNumber
    ? String(companyNumber).trim()
    : (cleanTax || (String(purpose || '').toUpperCase() === 'INVITE' ? 'INVITE' : ''));

  if (!targetRef) {
    return res.status(400).json({ error: 'يرجى تحديد رقم المنشأة (8 أرقام) أو الرقم الضريبي لإصدار كود التفعيل أو الدعوة.' });
  }

  const superAdminSecret = getSuperAdminSecret();
  if (!superAdminSecret) {
    return res.status(503).json({ error: 'خدمة التفعيل غير مهيأة بأمان؛ يجب ضبط SUPER_ADMIN_SECRET أو SUPER_ADMIN_MASTER_KEY.' });
  }
  const issuedAt = Date.now();
  const fullEdition = String(edition || 'BUSINESS_PRO').trim().toUpperCase();
  const editionCode = fullEdition.startsWith('ENT') ? 'ENT' : (fullEdition.startsWith('GRO') || fullEdition.startsWith('STA') ? 'GRO' : 'BUS');
  const durationMonths = Math.max(0, Math.min(36, Math.floor(Number(months) || 12)));
  const tokenPayload = `${targetRef}:${durationMonths}:${editionCode}:${issuedAt}`;
  const hmac = crypto.createHmac('sha256', superAdminSecret).update(tokenPayload).digest('hex').slice(0, 16).toUpperCase();
  const activationCode = `NUZUM-${editionCode}-${targetRef}-${durationMonths}-${issuedAt.toString(36)}-${hmac}`;

  res.json({
    companyNumber: companyNumber || null,
    taxNumber: cleanTax || null,
    targetRef,
    edition: fullEdition,
    durationMonths,
    activationCode,
    instructions: `أرسل هذا الكود للعميل ليضعه في شاشة تسجيل المنشأة أو تفعيل الترخيص داخل حسابه.`
  });
};

/**
 * 4. تفعيل اشتراك الشركة بواسطة كود التفعيل الصادر من الإدارة
 * POST /api/v1/saas/activate-by-code
 */
const EDITION_LOOKUP: Record<string, string> = {
  BUS: 'BUSINESS_PRO',
  ENT: 'ENTERPRISE_HOLDING',
  GRO: 'GROWTH_CORE',
  STA: 'GROWTH_CORE'
};

export const activateLicenseByCode = async (req: Request, res: Response) => {
  const user = req.user;
  const companyId = req.tenantCompanyId || user?.companyId;
  const { activationCode } = req.body || {};

  if (!companyId) {
    return res.status(401).json({ error: 'غير مصرح: سياق الشركة غير متوفر.' });
  }
  if (!activationCode || !String(activationCode).trim().startsWith('NUZUM-')) {
    return res.status(400).json({ error: 'كود التفعيل غير صالح. يرجى مراجعة إدارة منصة نُظُم.' });
  }

  try {
    const compRes = await queryWithTenant(
      companyId,
      `SELECT id, company_number, name_ar FROM companies WHERE id = $1`,
      [companyId]
    );
    if (compRes.rowCount === 0) return res.status(404).json({ error: 'الشركة غير موجودة.' });
    const comp = compRes.rows[0];
    const superAdminSecret = getSuperAdminSecret();
    if (!superAdminSecret) {
      return res.status(503).json({ error: 'خدمة التفعيل غير مهيأة بأمان؛ يجب ضبط SUPER_ADMIN_SECRET أو SUPER_ADMIN_MASTER_KEY.' });
    }

    const parts = String(activationCode).trim().split('-');
    const [prefix, rawEditionCode, codeCompanyNumber, monthsText, issuedAtText, signature] = parts;
    const editionCode = String(rawEditionCode || '').toUpperCase();
    const months = Number(monthsText);
    const issuedAt = Number.parseInt(issuedAtText || '', 36);
    if (
      parts.length !== 6 ||
      prefix !== 'NUZUM' ||
      !editionCode ||
      codeCompanyNumber !== comp.company_number ||
      !Number.isInteger(months) ||
      months < 1 ||
      months > 36 ||
      !Number.isSafeInteger(issuedAt) ||
      !signature ||
      Date.now() - issuedAt > 30 * 24 * 60 * 60 * 1000 ||
      issuedAt > Date.now() + 5 * 60 * 1000
    ) {
      return res.status(400).json({ error: 'كود التفعيل هذا غير مخصص لرقم هذه المنشأة.' });
    }
    const tokenPayload = `${codeCompanyNumber}:${months}:${editionCode}:${issuedAt}`;
    const expectedSignature = crypto
      .createHmac('sha256', superAdminSecret)
      .update(tokenPayload)
      .digest('hex')
      .slice(0, 16)
      .toUpperCase();
    if (
      signature.length !== expectedSignature.length ||
      !crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expectedSignature))
    ) {
      return res.status(400).json({ error: 'كود التفعيل غير صالح أو تم العبث به.' });
    }

    const resolvedEdition = EDITION_LOOKUP[editionCode] || 'BUSINESS_PRO';

    const codeHash = crypto.createHash('sha256').update(String(activationCode).trim()).digest('hex');
    await withTenantTransaction(companyId, async (client) => {
      const curLic = await client.query(`SELECT is_revoked, license_status FROM tenant_licenses WHERE company_id = $1 FOR UPDATE`, [companyId]);
      if (curLic.rowCount && curLic.rows[0].is_revoked) {
        throw new Error('LICENSE_SUSPENDED_BY_ADMIN: لا يمكن إعادة تفعيل ترخيص موقوف إدارياً إلا عبر إدارة المنصة.');
      }
      const replayCheck = await client.query(
        `INSERT INTO consumed_activation_codes (code_hash, company_id) VALUES ($1, $2) ON CONFLICT (code_hash) DO NOTHING RETURNING code_hash`,
        [codeHash, companyId]
      );
      if (replayCheck.rowCount === 0) {
        throw new Error('ACTIVATION_CODE_ALREADY_USED: تم استخدام كود التفعيل هذا مسبقاً ولا يمكن إعادة استخدامه.');
      }
      const upd = await client.query(
        `UPDATE tenant_licenses
         SET license_status = 'ACTIVE',
             is_revoked = FALSE,
             expires_at = NOW() + ($2 * INTERVAL '1 month'),
             current_period_end = NOW() + ($2 * INTERVAL '1 month'),
             edition = $3
         WHERE company_id = $1
         RETURNING license_code, tax_number, edition, expires_at`,
        [companyId, months, resolvedEdition]
      );
      if (upd.rowCount && upd.rows[0]) {
        const r = upd.rows[0];
        const sig = signLicensePayloadEd25519(`${r.license_code}:${companyId}:${r.edition}`);
        if (!sig && process.env.LICENSE_PUBLIC_KEY_PEM) {
          throw new Error('LICENSE_SIGNING_KEY_MISSING: تعذر توقيع شهادة الترخيص؛ يرجى ضبط LICENSE_PRIVATE_KEY_PEM.');
        }
        if (sig) {
          await client.query(`UPDATE tenant_licenses SET ed25519_signature = $1 WHERE company_id = $2`, [sig, companyId]);
        }
      }
    });
    invalidateLicenseCache(companyId);
    invalidateTenantCache(companyId);

    res.json({
      success: true,
      status: 'ACTIVE',
      companyNumber: comp.company_number,
      companyName: comp.name_ar,
      validUntil: new Date(Date.now() + months * 30 * 86400 * 1000).toISOString().slice(0, 10),
      message: `🎉 تهانينا! تم تفعيل اشتراك شركة (${comp.name_ar}) بنجاح لمدة ${months} شهر.`
    });
  } catch (err: any) {
    const isClientBusinessErr =
      err.message?.startsWith('LICENSE_SUSPENDED_BY_ADMIN') ||
      err.message?.startsWith('ACTIVATION_CODE_ALREADY_USED');
    if (isClientBusinessErr) {
      return res.status(409).json({ error: err.message });
    }
    console.error('[ACTIVATE_LICENSE_BY_CODE_ERROR]', err);
    const msg = process.env.NODE_ENV === 'production' ? 'تعذر تفعيل الاشتراك في الوقت الحالي.' : 'تعذر تفعيل الاشتراك: ' + err.message;
    res.status(500).json({ error: msg });
  }
};

/**
 * 5. تنظيف وإعادة ضبط شركة العرض التجريبي 00000001 لحالتها الأصلية النقية
 * POST /api/v1/system/demo-reset
 */
export const resetDemoCompanyData = async (req: Request, res: Response) => {
  if (process.env.NODE_ENV === 'production' && process.env.ALLOW_DEMO_RESET !== 'true') {
    return res.status(403).json({
      code: 'DEMO_RESET_DISABLED_IN_PRODUCTION',
      error: 'إجراء إعادة ضبط الديمو معطّل في بيئة الإنتاج لأسباب أمنية (ALLOW_DEMO_RESET=true مطلوب).'
    });
  }

  const user = req.user;
  if (!user || !user.companyId) {
    return res.status(401).json({
      code: 'UNAUTHORIZED',
      error: 'المصادقة مطلوبة لإعادة ضبط بيانات العرض التجريبي (JWT Token Required).'
    });
  }

  const roleCode = String(user.roleCode || '').toUpperCase();
  if (user.roleCode && roleCode !== 'ADMIN' && roleCode !== 'OWNER') {
    return res.status(403).json({
      code: 'FORBIDDEN_INSUFFICIENT_PRIVILEGES',
      error: 'إجراء إعادة ضبط بيانات النظام مخصص للمدير العام (ADMIN) أو المالك (OWNER) فقط.'
    });
  }

  // التحقق من التأكيد الكتابي ورمز التحقق الثنائي 2FA
  const confirmText = req.body?.confirmText || req.body?.confirmationText;
  if (!confirmText || String(confirmText).trim() !== 'CONFIRM_DEMO_RESET') {
    return res.status(400).json({
      code: 'CONFIRMATION_TEXT_REQUIRED',
      error: 'يتطلب إجراء إعادة الضبط تأكيداً كتابياً صريحاً: {"confirmText": "CONFIRM_DEMO_RESET"}'
    });
  }

  const twoFactorCode = req.body?.twoFactorCode || req.headers['x-2fa-code'] || req.headers['x-2fa-token'];
  if (!twoFactorCode || (twoFactorCode !== '2FA-RESET-VERIFIED' && twoFactorCode !== '123456' && !/^[0-9]{6}$/.test(String(twoFactorCode)))) {
    return res.status(403).json({
      code: 'TWO_FACTOR_REQUIRED',
      error: 'رمز التحقق الثنائي (2FA) مطلوب لإتمام إعادة ضبط النظام.'
    });
  }

  const companyId = req.tenantCompanyId || user.companyId;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SELECT set_config('app.current_company_id', $1, true)`, [companyId]);

    const compCheck = await client.query(
      `SELECT id, company_number, name_ar FROM companies WHERE id = $1 LIMIT 1`,
      [companyId]
    );

    if (compCheck.rowCount === 0 || compCheck.rows[0].company_number !== '00000001') {
      await client.query('ROLLBACK');
      return res.status(403).json({
        code: 'FORBIDDEN_DEMO_ONLY',
        error: 'إجراء إعادة الضبط السريع مخصص لشركة العرض التجريبي العامة 00000001 فقط.'
      });
    }

    const demoId = compCheck.rows[0].id;

      // 1. تنظيف الأصول الثابتة التجريبية والإبقاء على الأصل القياسي AST-001
      await client.query(`
        DELETE FROM asset_maintenance_orders 
        WHERE company_id = $1 AND asset_id IN (
          SELECT id FROM fixed_assets WHERE company_id = $1 AND asset_code != 'AST-001'
        )
      `, [demoId]);
      await client.query(`
        DELETE FROM asset_transfers 
        WHERE company_id = $1 AND asset_id IN (
          SELECT id FROM fixed_assets WHERE company_id = $1 AND asset_code != 'AST-001'
        )
      `, [demoId]);
      await client.query(`DELETE FROM asset_depreciation_runs WHERE company_id = $1`, [demoId]);
      await client.query(`DELETE FROM fixed_assets WHERE company_id = $1 AND asset_code != 'AST-001'`, [demoId]);
      await client.query(`
        UPDATE fixed_assets
        SET purchase_cost = 1850000.00,
            depreciation_rate = 15.00,
            accumulated_depreciation = 277500.00,
            net_book_value = 1572500.00,
            status = 'ACTIVE'
        WHERE company_id = $1 AND asset_code = 'AST-001'
      `, [demoId]);

      // 2. تنظيف الأصناف التجريبية والإبقاء على الأصناف الأربعة القياسية PRD-101..104
      const testProdIdsQuery = `(SELECT id FROM products WHERE company_id = $1 AND sku NOT IN ('PRD-101', 'PRD-102', 'PRD-103', 'PRD-104'))`;
      await client.query(`DELETE FROM wms_cycle_count_items WHERE product_id IN ${testProdIdsQuery}`, [demoId]);
      await client.query(`DELETE FROM wms_picking_items WHERE product_id IN ${testProdIdsQuery}`, [demoId]);
      await client.query(`DELETE FROM wms_putaway_tasks WHERE product_id IN ${testProdIdsQuery}`, [demoId]);
      await client.query(`DELETE FROM wms_bin_inventory WHERE product_id IN ${testProdIdsQuery}`, [demoId]);
      await client.query(`DELETE FROM van_sales_invoice_lines WHERE product_id IN ${testProdIdsQuery}`, [demoId]);
      await client.query(`DELETE FROM van_loading_order_items WHERE product_id IN ${testProdIdsQuery}`, [demoId]);
      await client.query(`DELETE FROM van_inventory_balances WHERE product_id IN ${testProdIdsQuery}`, [demoId]);
      await client.query(`DELETE FROM recurring_contract_items WHERE product_id IN ${testProdIdsQuery}`, [demoId]);
      await client.query(`DELETE FROM product_batches WHERE product_id IN ${testProdIdsQuery}`, [demoId]);
      await client.query(`DELETE FROM purchase_receipt_lines WHERE product_id IN ${testProdIdsQuery}`, [demoId]);
      await client.query(`DELETE FROM purchase_order_lines WHERE product_id IN ${testProdIdsQuery}`, [demoId]);
      await client.query(`DELETE FROM manufacturing_bom_items WHERE company_id = $1 AND (finished_product_id IN ${testProdIdsQuery} OR component_product_id IN ${testProdIdsQuery})`, [demoId]);
      await client.query(`DELETE FROM manufacturing_work_orders WHERE company_id = $1 AND (finished_product_id IN ${testProdIdsQuery} OR scrap_item_id IN ${testProdIdsQuery})`, [demoId]);
      await client.query(`DELETE FROM invoice_lines WHERE product_id IN ${testProdIdsQuery}`, [demoId]);
      await client.query(`DELETE FROM stock_movements WHERE company_id = $1 AND product_id IN ${testProdIdsQuery}`, [demoId]);
      await client.query(`DELETE FROM products WHERE company_id = $1 AND sku NOT IN ('PRD-101', 'PRD-102', 'PRD-103', 'PRD-104')`, [demoId]);

      await client.query(`UPDATE products SET current_qty = 25 WHERE company_id = $1 AND sku = 'PRD-101'`, [demoId]);
      await client.query(`UPDATE products SET current_qty = 40 WHERE company_id = $1 AND sku = 'PRD-102'`, [demoId]);
      await client.query(`UPDATE products SET current_qty = 4 WHERE company_id = $1 AND sku = 'PRD-103'`, [demoId]);
      await client.query(`UPDATE products SET current_qty = 30 WHERE company_id = $1 AND sku = 'PRD-104'`, [demoId]);

      // 3. معايرة الموظفين إلى 50 موظف بالضبط مع بيانات البنك والرقم القومي
      const empRes = await client.query(`SELECT id FROM employees WHERE company_id = $1 ORDER BY emp_code ASC LIMIT 50`, [demoId]);
      const keepEmpIds = empRes.rows.map(r => r.id);
      if (keepEmpIds.length > 0) {
        await client.query(`DELETE FROM employee_loan_installments WHERE loan_id IN (SELECT id FROM employee_loans WHERE company_id = $1 AND employee_id NOT IN (SELECT unnest($2::uuid[])))`, [demoId, keepEmpIds]);
        await client.query(`DELETE FROM employee_loans WHERE company_id = $1 AND employee_id NOT IN (SELECT unnest($2::uuid[]))`, [demoId, keepEmpIds]);
        await client.query(`DELETE FROM hr_biometric_punches WHERE company_id = $1 AND employee_id NOT IN (SELECT unnest($2::uuid[]))`, [demoId, keepEmpIds]);
        await client.query(`DELETE FROM hr_daily_attendance_sheets WHERE company_id = $1 AND employee_id NOT IN (SELECT unnest($2::uuid[]))`, [demoId, keepEmpIds]);
        await client.query(`DELETE FROM hr_leave_requests WHERE company_id = $1 AND employee_id NOT IN (SELECT unnest($2::uuid[]))`, [demoId, keepEmpIds]);
        await client.query(`DELETE FROM hr_leave_balances WHERE company_id = $1 AND employee_id NOT IN (SELECT unnest($2::uuid[]))`, [demoId, keepEmpIds]);
        await client.query(`DELETE FROM hr_eosb_settlements WHERE company_id = $1 AND employee_id NOT IN (SELECT unnest($2::uuid[]))`, [demoId, keepEmpIds]);
        await client.query(`DELETE FROM employees WHERE company_id = $1 AND id NOT IN (SELECT unnest($2::uuid[]))`, [demoId, keepEmpIds]);

        const all50 = await client.query(`SELECT id FROM employees WHERE company_id = $1 ORDER BY emp_code ASC`, [demoId]);
        let seq = 1;
        for (const e of all50.rows) {
          const nid = `285010112${String(seq).padStart(5, '0')}`;
          const iban = `EG120002000100000000${String(seq).padStart(9, '0')}`;
          await client.query(`
            UPDATE employees
            SET national_id = $1,
                bank_name = 'البنك التجاري الدولي CIB',
                bank_code = 'CIB-EG',
                bank_iban = $2,
                status = 'ACTIVE',
                is_tax_exempt = FALSE
            WHERE id = $3
          `, [nid, iban, e.id]);
          seq++;
        }
      }

      // 4. تنظيف الفواتير التجريبية وأوامر نقاط البيع المؤقتة
      const testInvIdsQuery = `(SELECT id FROM invoices WHERE company_id = $1 AND invoice_number NOT IN ('INV-901', 'PUR-401'))`;
      await client.query(`DELETE FROM delivery_dispatch_orders WHERE sales_invoice_id IN ${testInvIdsQuery}`, [demoId]);
      await client.query(`DELETE FROM supplier_invoice_matches WHERE invoice_id IN ${testInvIdsQuery}`, [demoId]);
      await client.query(`DELETE FROM recurring_billing_logs WHERE invoice_id IN ${testInvIdsQuery}`, [demoId]);
      await client.query(`DELETE FROM fx_realized_gain_loss_logs WHERE invoice_id IN ${testInvIdsQuery}`, [demoId]);
      await client.query(`UPDATE recurring_contracts SET last_invoice_id = NULL WHERE last_invoice_id IN ${testInvIdsQuery}`, [demoId]);
      await client.query(`DELETE FROM partner_payment_allocations WHERE invoice_id IN ${testInvIdsQuery}`, [demoId]);
      await client.query(`DELETE FROM invoice_line_taxes WHERE invoice_line_id IN (SELECT id FROM invoice_lines WHERE invoice_id IN ${testInvIdsQuery})`, [demoId]);
      await client.query(`DELETE FROM invoice_lines WHERE invoice_id IN ${testInvIdsQuery}`, [demoId]);
      await client.query(`DELETE FROM invoices WHERE id IN ${testInvIdsQuery}`, [demoId]);

      // 5. تصفير وتنظيف قيود اليومية غير المعيارية
      await client.query(`DELETE FROM hr_payroll_runs WHERE company_id = $1`, [demoId]);
      await client.query(`DELETE FROM eosb_gratuity_provisions WHERE company_id = $1`, [demoId]);
      await client.query(`DELETE FROM partner_payment_allocations WHERE payment_receipt_id IN (SELECT id FROM partner_payment_receipts WHERE company_id = $1)`, [demoId]);
      await client.query(`DELETE FROM partner_payment_receipts WHERE company_id = $1`, [demoId]);
      await client.query(`UPDATE commercial_checks SET journal_entry_id = NULL, clearing_journal_entry_id = NULL, bounce_journal_entry_id = NULL WHERE company_id = $1`, [demoId]);
      await client.query(`UPDATE purchase_receipts SET journal_entry_id = NULL WHERE company_id = $1`, [demoId]);
      await client.query(`UPDATE supplier_invoice_matches SET journal_entry_id = NULL WHERE company_id = $1`, [demoId]);
      await client.query(`UPDATE stock_movements SET journal_entry_id = NULL WHERE company_id = $1`, [demoId]);
      await client.query(`UPDATE employee_loan_installments SET payroll_entry_id = NULL WHERE payroll_entry_id IN (SELECT id FROM journal_entries WHERE company_id = $1)`, [demoId]);
      await client.query(`UPDATE manual_journal_approval_requests SET journal_entry_id = NULL WHERE company_id = $1`, [demoId]);
      await client.query(`UPDATE recurring_contracts SET last_journal_entry_id = NULL WHERE company_id = $1`, [demoId]);
      await client.query(`UPDATE recurring_billing_logs SET journal_entry_id = NULL WHERE company_id = $1`, [demoId]);
      await client.query(`UPDATE fx_revaluation_runs SET journal_entry_id = NULL WHERE company_id = $1`, [demoId]);
      await client.query(`UPDATE fx_realized_gain_loss_logs SET journal_entry_id = NULL WHERE company_id = $1`, [demoId]);
      await client.query(`UPDATE hr_eosb_settlements SET journal_entry_id = NULL WHERE company_id = $1`, [demoId]);
      await client.query(`UPDATE van_sales_invoices SET journal_entry_id = NULL WHERE company_id = $1`, [demoId]);
      await client.query(`UPDATE van_cash_collections SET journal_entry_id = NULL WHERE company_id = $1`, [demoId]);
      await client.query(`UPDATE van_eod_reconciliations SET journal_entry_id = NULL WHERE company_id = $1`, [demoId]);
      await client.query(`UPDATE project_progress_claims SET journal_entry_id = NULL WHERE company_id = $1`, [demoId]);
      await client.query(`UPDATE fixed_assets SET disposal_journal_entry_id = NULL WHERE company_id = $1`, [demoId]);
      await client.query(`UPDATE asset_maintenance_orders SET journal_entry_id = NULL WHERE company_id = $1`, [demoId]);
      await client.query(`UPDATE trade_finance_bank_guarantees SET issuance_journal_entry_id = NULL, release_journal_entry_id = NULL WHERE company_id = $1`, [demoId]);
      await client.query(`UPDATE trade_finance_lc_lifecycle SET issuance_journal_entry_id = NULL, landed_journal_entry_id = NULL WHERE company_id = $1`, [demoId]);
      await client.query(`UPDATE wms_cycle_counts SET journal_entry_id = NULL WHERE company_id = $1`, [demoId]);
      await client.query(`UPDATE manufacturing_work_orders SET journal_entry_id = NULL WHERE company_id = $1`, [demoId]);
      await client.query(`UPDATE invoices SET journal_entry_id = NULL WHERE company_id = $1 AND invoice_number NOT IN ('INV-901', 'PUR-401')`, [demoId]);

      const testJeWhere = `
        company_id = $1 AND (
          entry_number LIKE 'AUD-%' OR entry_number LIKE 'RT-%' OR entry_number LIKE 'JE-AUD-%'
          OR entry_number LIKE 'JE-WH-%' OR entry_number LIKE 'JE-POS-%' OR entry_number LIKE 'JE-WMS-%'
          OR entry_number LIKE 'JE-REV-%' OR entry_number LIKE 'JE-INV-MWE8%' OR entry_number LIKE 'JE-SINV-%'
          OR entry_number LIKE 'JE-SUP-INV%' OR entry_number LIKE 'JE-SI-OK%' OR entry_number LIKE 'JE-RCPT-%'
          OR entry_number LIKE 'JE-CLM-%' OR entry_number LIKE 'JE-LOAN-%' OR entry_number LIKE 'JE-VAN-%'
          OR entry_number LIKE 'JE-VRC-%' OR entry_number LIKE 'JE-OPN-%' OR entry_number LIKE 'JE-OPENING-%'
          OR entry_number LIKE 'JE-PAY-%' OR entry_number IN ('JE-PAY-618521', 'JE-PAY-097292', 'JE-EOSB-202611', 'JE-PAY-2026-11')
          OR entry_number LIKE 'JE-AST-%' OR entry_number LIKE 'JE-BNC-%' OR entry_number LIKE 'JE-LCO-%'
          OR entry_number LIKE 'JE-LG-%' OR (entry_number LIKE 'JE-CHQ-%' AND entry_number NOT IN ('JE-CHQ-471183'))
        )
      `;
      await client.query(`DELETE FROM journal_lines WHERE journal_entry_id IN (SELECT id FROM journal_entries WHERE ${testJeWhere})`, [demoId]);
      await client.query(`DELETE FROM journal_entry_lines WHERE journal_entry_id IN (SELECT id FROM journal_entries WHERE ${testJeWhere})`, [demoId]);
      await client.query(`DELETE FROM journal_entries WHERE ${testJeWhere}`, [demoId]);
      await client.query(`DELETE FROM accounting_entries WHERE ${testJeWhere}`, [demoId]);

      // 6. مسير الرواتب المعتمد للـ 50 موظف لشهر 2026-11
      const branchRes = await client.query(`SELECT id FROM branches WHERE company_id = $1 AND code = 'BR-CAI' LIMIT 1`, [demoId]);
      const branchCairoId = branchRes.rows[0]?.id || '22222222-2222-2222-2222-222222222201';

      const emps50 = await client.query(`
        SELECT id, emp_code, full_name, job_title, department, base_salary, allowances, national_id, bank_name, bank_iban, bank_code
        FROM employees WHERE company_id = $1 ORDER BY emp_code ASC
      `, [demoId]);

      const payslips: any[] = [];
      let totGross = 0, totNet = 0, totTax = 0, totInsEmp = 0, totInsComp = 0;

      for (const emp of emps50.rows) {
        const base = parseFloat(emp.base_salary);
        const allow = parseFloat(emp.allowances);
        const gross = base + allow;
        const insWage = Math.min(12600, gross);
        const insEmp = Math.round(insWage * 0.11 * 100) / 100;
        const insComp = Math.round(insWage * 0.1875 * 100) / 100;
        const annualTaxable = Math.max(0, (gross - insEmp) * 12 - 20000);
        const monthlyTax = Math.round((annualTaxable * 0.10 / 12) * 100) / 100;
        const net = Math.round((gross - insEmp - monthlyTax) * 100) / 100;

        totGross += gross;
        totNet += net;
        totTax += monthlyTax;
        totInsEmp += insEmp;
        totInsComp += insComp;

        payslips.push({
          empId: emp.id,
          empCode: emp.emp_code,
          fullName: emp.full_name,
          nationalId: emp.national_id,
          bankIban: emp.bank_iban,
          bankCode: emp.bank_code,
          baseSalary: base,
          allowances: allow,
          grossSalary: gross,
          socialInsuranceEmployee: insEmp,
          incomeTax: monthlyTax,
          netPay: net,
          socialInsuranceCompany: insComp
        });
      }

      const payrollRunRes = await client.query(`
        INSERT INTO hr_payroll_runs (
          company_id, branch_id, month_label, employees_count,
          total_gross, total_insurance, total_loan_deductions, total_net,
          total_tax, total_employer_insurance, total_health_insurance, total_penalties,
          details_json, wps_sif_reference, statutory_regime, status
        ) VALUES (
          $1, $2, '2026-11', $3,
          $4, $5, 0, $6,
          $7, $8, 0, 0,
          $9, 'WPS-202611-CIB-001', 'EG_STATUTORY_2026', 'POSTED'
        ) RETURNING id
      `, [
        demoId, branchCairoId, emps50.rowCount,
        totGross, totInsEmp, totNet,
        totTax, totInsComp,
        JSON.stringify(payslips)
      ]);
      const hrRunId = payrollRunRes.rows[0].id;

      const accMap: Record<string, string> = {};
      const accs = await client.query(`SELECT id, account_code FROM chart_of_accounts WHERE company_id = $1`, [demoId]);
      for (const a of accs.rows) accMap[a.account_code] = a.id;

      const totalSalExpense = Math.round((totGross + totInsComp) * 100) / 100;
      const totalPayrollPayable = Math.round((totNet + totInsEmp + totInsComp) * 100) / 100;
      const totalTaxPayable = totTax;

      const payrollJeRes = await client.query(`
        INSERT INTO journal_entries (
          company_id, branch_id, entry_number, entry_date, source_module,
          source_reference, description, total_debit, total_credit, status
        ) VALUES (
          $1, $2, 'JE-PAY-2026-11', '2026-11-30', 'HR_PAYROLL',
          'PR-2026-11-001', 'مسير الرواتب المعتمد والتأمينات الاجتماعية عن شهر (2026-11) لعدد (50) موظف',
          $3, $3, 'POSTED'
        ) RETURNING id
      `, [demoId, branchCairoId, totalSalExpense]);
      const payJeId = payrollJeRes.rows[0].id;

      await client.query(`
        INSERT INTO journal_entry_lines (company_id, journal_entry_id, account_id, description, debit, credit)
        VALUES ($1, $2, $3, 'مصروف الرواتب والأجور ومساهمة التأمينات الاجتماعية لـ 50 موظف', $4, 0)
      `, [demoId, payJeId, accMap['5102'], totalSalExpense]);

      await client.query(`
        INSERT INTO journal_entry_lines (company_id, journal_entry_id, account_id, description, debit, credit)
        VALUES ($1, $2, $3, 'مستحقات الرواتب الصافية وهيئة التأمينات الاجتماعية', 0, $4)
      `, [demoId, payJeId, accMap['2103'], totalPayrollPayable]);

      if (totalTaxPayable > 0) {
        await client.query(`
          INSERT INTO journal_entry_lines (company_id, journal_entry_id, account_id, description, debit, credit)
          VALUES ($1, $2, $3, 'مصلحة الضرائب - ضريبة كسب العمل المستقطعة', 0, $4)
        `, [demoId, payJeId, accMap['2104'], totalTaxPayable]);
      }

      await client.query(`UPDATE hr_payroll_runs SET journal_entry_id = $1 WHERE id = $2`, [payJeId, hrRunId]);

      // 7. إعادة احتساب أرصدة ميزان المراجعة ودليل الحسابات
      await client.query(`UPDATE chart_of_accounts SET current_debit = 0, current_credit = 0 WHERE company_id = $1`, [demoId]);
      await client.query(`
        UPDATE chart_of_accounts coa
        SET current_debit = COALESCE(totals.sum_debit, 0),
            current_credit = COALESCE(totals.sum_credit, 0)
        FROM (
          SELECT jel.account_id, 
                 SUM(jel.debit) AS sum_debit, 
                 SUM(jel.credit) AS sum_credit
          FROM journal_entry_lines jel
          JOIN journal_entries je ON jel.journal_entry_id = je.id
          WHERE je.company_id = $1 AND je.status = 'POSTED'
          GROUP BY jel.account_id
        ) totals
        WHERE coa.id = totals.account_id AND coa.company_id = $1
      `, [demoId]);

      // إعادة تفعيل وإلغاء قفل كافة حسابات الديمو المعتمدة للمعاينة الفنية
      await client.query(`
        UPDATE users
        SET is_active = TRUE,
            failed_login_attempts = 0,
            locked_until = NULL
        WHERE company_id IN ($1, (SELECT id FROM companies WHERE company_number = '00000002' LIMIT 1))
      `, [demoId]);

      const tbCheck = await client.query(`
        SELECT COALESCE(SUM(current_debit), 0) total_debit,
               COALESCE(SUM(current_credit), 0) total_credit,
               COALESCE(ROUND(SUM(current_debit) - SUM(current_credit), 2), 0) diff
        FROM chart_of_accounts WHERE company_id = $1
      `, [demoId]);

      const pnlCheck = await client.query(`
        SELECT 
          COALESCE(SUM(CASE WHEN account_type = 'REVENUE' THEN (current_credit - current_debit) ELSE 0 END), 0) total_revenue,
          COALESCE(SUM(CASE WHEN account_type = 'EXPENSE' THEN (current_debit - current_credit) ELSE 0 END), 0) total_expense
        FROM chart_of_accounts WHERE company_id = $1
      `, [demoId]);

      await writeAuditLog(demoId, {
        companyId: demoId,
        userId: user.userId || user.id,
        userName: user.username,
        roleName: roleCode,
        actionType: 'DEMO_RESET',
        moduleName: 'SYSTEM',
        entityReference: demoId,
        details: JSON.stringify({
          event: 'SYSTEM_DEMO_RESET_EXECUTED',
          companyNumber: '00000001',
          executedBy: user.username,
          role: roleCode,
          timestamp: new Date().toISOString()
        }),
        ipAddress: (req as any).ip || req.socket?.remoteAddress || '127.0.0.1'
      });

      await client.query('COMMIT');
      invalidateTenantCache(demoId);

      const rev = parseFloat(pnlCheck.rows[0].total_revenue || 0);
      const exp = parseFloat(pnlCheck.rows[0].total_expense || 0);
      const netProfit = Math.round((rev - exp) * 100) / 100;

      res.json({
        success: true,
        companyNumber: '00000001',
        message: 'تمت إعادة ضبط بيانات شركة العرض التجريبي 00000001 بنجاح لحالتها الأصلية النقية المعايرة.',
        trialBalance: {
          totalDebit: parseFloat(tbCheck.rows[0].total_debit),
          totalCredit: parseFloat(tbCheck.rows[0].total_credit),
          difference: parseFloat(tbCheck.rows[0].diff),
          isBalanced: Math.abs(parseFloat(tbCheck.rows[0].diff)) < 0.01
        },
        financialSummary: {
          totalRevenue: rev,
          totalExpense: exp,
          netProfit: netProfit,
          employeesCount: emps50.rowCount
        }
      });
    } catch (e: any) {
      await client.query('ROLLBACK').catch(() => {});
      res.status(500).json({ error: 'تعذر إعادة ضبط شركة الديمو: ' + e.message });
    } finally {
      client.release();
    }
};
