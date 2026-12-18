
const licenseMemoryCache = new Map<string, { row: any; expiresAt: number }>();
export function invalidateLicenseCache(companyId?: string) {
  if (companyId) licenseMemoryCache.delete(companyId);
  else licenseMemoryCache.clear();
}
import { Request, Response, NextFunction } from 'express';
import crypto from 'crypto';
import { queryWithTenant, withTenantTransaction, writeAuditLog } from '../config/db';
import { resolvePlanByCode } from '../services/saasBillingService';

/**
 * توليد أو التحقق من توقيع Ed25519 غير المتماثل لرخصة التشغيل
 */
export function signLicensePayloadEd25519(payload: string): string | null {
  const privateKeyPem = process.env.LICENSE_PRIVATE_KEY_PEM;
  if (!privateKeyPem) return null;
  try {
    return crypto.sign(null, Buffer.from(payload, 'utf8'), privateKeyPem).toString('base64');
  } catch {
    return null;
  }
}

export function verifyLicensePayloadEd25519(payload: string, signatureBase64: string): boolean {
  const publicKeyPem = process.env.LICENSE_PUBLIC_KEY_PEM;
  if (!publicKeyPem || !signatureBase64) return false;
  try {
    return crypto.verify(
      null,
      Buffer.from(payload, 'utf8'),
      publicKeyPem,
      Buffer.from(signatureBase64, 'base64')
    );
  } catch {
    return false;
  }
}

function resolveRequiredModuleFromPath(reqPath: string): string | null {
  if (reqPath.startsWith('/einvoice/') || reqPath.startsWith('/tax/') || reqPath.startsWith('/eta/')) return 'einvoice';
  if (reqPath.startsWith('/manufacturing/')) return 'manufacturing';
  if (reqPath.startsWith('/contracting/') || reqPath.startsWith('/sectors/') || reqPath.startsWith('/assets')) return 'sectors';
  if (reqPath.startsWith('/wms/') || reqPath.startsWith('/wms-recon-dms/') || reqPath.startsWith('/bank-recon/') || reqPath.startsWith('/dms/')) return 'wms_recon_dms';
  if (reqPath.startsWith('/fx/') || reqPath.startsWith('/fx-rfq-closing/') || reqPath.startsWith('/rfq/') || reqPath.startsWith('/fiscal-periods/')) return 'fx_rfq_closing';
  if (reqPath.startsWith('/crm-logistics/') || reqPath.startsWith('/crm/') || reqPath.startsWith('/logistics/') || reqPath.startsWith('/quality/') || reqPath.startsWith('/fleet/')) return 'crm_logistics';
  if (reqPath.startsWith('/consolidation') || reqPath.startsWith('/wht/') || reqPath.startsWith('/notifications/')) return 'consolidation_wht_notif';
  if (reqPath.startsWith('/loans') || reqPath.startsWith('/lc/') || reqPath.startsWith('/grc/') || reqPath.startsWith('/trade-finance/')) return 'loans_lc_grc';
  if (reqPath.startsWith('/fpa') || reqPath.startsWith('/recurring/') || reqPath.startsWith('/bi/')) return 'fpa_recurring_bi';
  if (reqPath.startsWith('/accruals') || reqPath.startsWith('/eosb/') || reqPath.startsWith('/three-way-match/')) return 'accruals_eosb_3way';
  if (reqPath.startsWith('/lg') || reqPath.startsWith('/legal/') || reqPath.startsWith('/loyalty/')) return 'esg_legal_loyalty';
  if (reqPath.startsWith('/okr') || reqPath.startsWith('/fsm/') || reqPath.startsWith('/investments/')) return 'lms_fieldservice_treasury_invest';
  if (reqPath.startsWith('/command-center/')) return 'command_center_launch';
  return null;
}

const INVOICE_GENERATING_PATHS = new Set([
  '/sales/invoices',
  '/pos/checkout',
  '/vansales/invoices/sync',
  '/van-sales/invoices/sync',
  '/recurring/run-batch',
  '/recurring/bill-single',
  '/recurring/bill',
  '/crm/deals/convert',
  '/pwa/sync-offline'
]);

/**
 * Open-Source Community Edition: unlimited monthly invoices by default.
 * Only enforces commercial quotas if ENFORCE_COMMERCIAL_LICENSE=true is explicitly set.
 */
export const checkMaxInvoices = async (req: Request, res: Response, next: NextFunction) => {
  if (process.env.ENFORCE_COMMERCIAL_LICENSE !== 'true') {
    return next();
  }
  const user = req.user;
  const companyId = req.tenantCompanyId || user?.companyId;
  if (!companyId) {
    return res.status(401).json({ error: 'غير مصرح: سياق الشركة غير متوفر لفحص حصة الفواتير.' });
  }

  try {
    const lic = (req as any).license;
    const edition = lic?.edition || 'BUSINESS_PRO';
    const planDef = resolvePlanByCode(edition);
    const maxInvoicesQuota = Number(lic?.maxMonthlyInvoices || planDef.quotas.maxMonthlyInvoices || 7000);

    const invCntRes = await queryWithTenant(
      companyId,
      `SELECT COUNT(*)::int AS cnt
       FROM invoices
       WHERE company_id = $1
         AND invoice_date >= date_trunc('month', CURRENT_DATE)::date
         AND invoice_date < (date_trunc('month', CURRENT_DATE) + INTERVAL '1 month')::date`,
      [companyId]
    );
    const usedInvoices = Number(invCntRes.rows[0]?.cnt || 0);

    if (usedInvoices >= maxInvoicesQuota) {
      return res.status(402).json({
        code: 'INVOICE_QUOTA_EXCEEDED',
        currentEdition: edition,
        usedInvoices,
        maxMonthlyInvoices: maxInvoicesQuota,
        upgradeUrl: '/api/v1/saas/plans',
        error: `تم استنفاد الحد الأقصى للفواتير المسموح بها في باقتك الحالية (${usedInvoices} من أصل ${maxInvoicesQuota} فاتورة). يرجى ترقية الباقة لمواصلة إصدار الفواتير.`
      });
    }

    if (usedInvoices >= Math.floor(maxInvoicesQuota * 0.8)) {
      res.setHeader('X-Nuzum-Quota-Warning', `${usedInvoices}/${maxInvoicesQuota}`);
    }

    return next();
  } catch (_err: any) {
    return res.status(500).json({
      code: 'QUOTA_CHECK_FAILED',
      error: 'تعذر التحقق من رصيد حصة الفواتير الشهرية للشركة.'
    });
  }
};

/**
 * Open-Source Community Edition (MIT): all ERP modules and quotas are unlocked by default.
 * Commercial license enforcement is disabled unless ENFORCE_COMMERCIAL_LICENSE=true.
 */
export const requireValidLicense = async (req: Request, res: Response, next: NextFunction) => {
  const user = req.user;
  const companyId = req.tenantCompanyId || user?.companyId;
  if (!companyId) {
    return res.status(401).json({ error: 'سياق الشركة غير متوفر.' });
  }

  if (process.env.ENFORCE_COMMERCIAL_LICENSE !== 'true') {
    (req as any).license = {
      licenseCode: 'OPEN-SOURCE-MIT',
      edition: 'OPEN_SOURCE_UNLIMITED',
      status: 'ACTIVE',
      daysRemaining: 9999,
      maxUsers: 999999,
      maxConcurrentSessions: 999999,
      maxBranches: 999999,
      maxMonthlyInvoices: 999999999,
      enabledModules: ['all_32_modules']
    };
    return next();
  }

  try {
    const cachedLic = licenseMemoryCache.get(companyId);
    let licResRow = cachedLic && cachedLic.expiresAt > Date.now() ? cachedLic.row : null;
    if (!licResRow) {
      const licRes = await queryWithTenant(
        companyId,
        `SELECT id, license_code, edition, license_status, trial_started_at, trial_ends_at,
                max_active_users, max_concurrent_sessions, max_branches, max_trial_invoices, enabled_modules,
                expires_at, ed25519_signature, is_revoked
         FROM tenant_licenses
         WHERE company_id = $1
         LIMIT 1`,
        [companyId]
      );
      if ((licRes.rowCount ?? 0) > 0) {
        licResRow = licRes.rows[0];
        licenseMemoryCache.set(companyId, { row: licResRow, expiresAt: Date.now() + 30000 });
      }
    }

    const isSaasBillingRoute = req.path.startsWith('/saas/');

    if (!licResRow) {
      if (process.env.NODE_ENV === 'production' && !isSaasBillingRoute) {
        return res.status(402).json({
          code: 'LICENSE_RECORD_MISSING',
          upgradeUrl: '/api/v1/saas/plans',
          error: 'لا يوجد سجل ترخيص نشط أو فترة تجريبية لهذه الشركة. يرجى تفعيل التجربة المجانية أو الاشتراك.'
        });
      }
      (req as any).license = {
        licenseCode: isSaasBillingRoute ? 'UNLICENSED-BILLING-ACCESS' : 'DEV-TRIAL-LOCAL',
        status: isSaasBillingRoute ? 'PENDING_ACTIVATION' : 'TRIAL',
        edition: 'BUSINESS_PRO',
        maxMonthlyInvoices: 7000,
        daysRemaining: isSaasBillingRoute ? 0 : 14
      };
      return next();
    }

    const lic = licResRow;
    if (lic.is_revoked || lic.license_status === 'REVOKED') {
      return res.status(403).json({
        code: 'LICENSE_REVOKED',
        error: 'تم إيقاف ترخيص هذه الشركة إدارياً. يرجى التواصل مع إدارة منصة نُظُم.'
      });
    }

    const now = new Date();
    const expiresAt = new Date(lic.expires_at || lic.trial_ends_at);
    const isExpired = expiresAt < now;
    const daysRemaining = Math.max(0, Math.ceil((expiresAt.getTime() - now.getTime()) / (1000 * 60 * 60 * 24)));

    if (lic.license_status === 'ACTIVE' && process.env.LICENSE_PUBLIC_KEY_PEM) {
      const payload = `${lic.license_code}:${companyId}:${lic.edition}`;
      if (!lic.ed25519_signature || !verifyLicensePayloadEd25519(payload, lic.ed25519_signature)) {
        return res.status(403).json({
          code: 'INVALID_ED25519_SIGNATURE',
          error: 'فشل التحقق من التوقيع الرقمي غير المتماثل (Ed25519) لرخصة التشغيل.'
        });
      }
    }

    const effectiveStatus = isExpired ? 'EXPIRED_READONLY' : lic.license_status;
    const planDef = resolvePlanByCode(lic.edition);
    const maxInvoicesQuota =
      lic.edition === 'BUSINESS_PRO'
        ? Math.max(7000, Number(lic.max_trial_invoices || 7000))
        : Number(lic.max_trial_invoices || planDef.quotas.maxMonthlyInvoices || 300);

    (req as any).license = {
      licenseCode: lic.license_code,
      edition: lic.edition,
      status: effectiveStatus,
      daysRemaining,
      maxUsers: lic.max_active_users,
      maxConcurrentSessions: lic.max_concurrent_sessions,
      maxBranches: lic.max_branches,
      maxMonthlyInvoices: maxInvoicesQuota,
      enabledModules: lic.enabled_modules || planDef.enabledModules
    };

    const mutatingMethods = ['POST', 'PUT', 'DELETE', 'PATCH'];
    const isMutating = mutatingMethods.includes(req.method.toUpperCase());

    if (effectiveStatus === 'EXPIRED_READONLY' && isMutating && !isSaasBillingRoute) {
      return res.status(402).json({
        code: 'TRIAL_OR_LICENSE_EXPIRED_READONLY',
        upgradeUrl: '/api/v1/saas/plans',
        error: 'انتهت الفترة التجريبية (14 يوماً) — تم تحويل الحساب لوضع القراءة فقط لحماية بياناتك. يرجى ترقية الباقة لإضافة فواتير أو قيود جديدة.'
      });
    }

    const activeModules = new Set([
      ...planDef.enabledModules,
      ...(Array.isArray(lic.enabled_modules) ? lic.enabled_modules.map((m: any) => String(m).toLowerCase()) : [])
    ]);
    const isDemoShowcase = companyId === '11111111-1111-1111-1111-111111111111';
    const isFullTrialEvaluation = effectiveStatus === 'TRIAL';

    if (
      !isSaasBillingRoute &&
      !isDemoShowcase &&
      !isFullTrialEvaluation &&
      lic.edition !== 'ENTERPRISE_HOLDING' &&
      !activeModules.has('all_32_modules')
    ) {
      const reqMod = resolveRequiredModuleFromPath(req.path);
      if (reqMod && !activeModules.has(reqMod)) {
        const enterpriseOnlyModules = new Set([
          'consolidation_wht_notif',
          'loans_lc_grc',
          'fpa_recurring_bi',
          'accruals_eosb_3way',
          'esg_legal_loyalty',
          'lms_fieldservice_treasury_invest',
          'command_center_launch'
        ]);
        return res.status(402).json({
          code: 'MODULE_UPGRADE_REQUIRED',
          currentEdition: lic.edition,
          requiredModule: reqMod,
          recommendedEdition: enterpriseOnlyModules.has(reqMod) ? 'ENTERPRISE_HOLDING' : 'BUSINESS_PRO',
          upgradeUrl: '/api/v1/saas/plans',
          error: `هذه الوحدة المتقدمة (${reqMod}) غير متاحة في باقة (${planDef.nameAr}). يرجى ترقية الباقة لتفعيلها فوراً.`
        });
      }
    }

    if (isMutating && INVOICE_GENERATING_PATHS.has(req.path)) {
      return checkMaxInvoices(req, res, next);
    }

    next();
  } catch (_err: any) {
    return res.status(500).json({
      code: 'LICENSE_GUARD_FAILURE',
      error: 'تعذر التحقق من شهادة الترخيص الخاصة بالشركة.'
    });
  }
};

export const startCompanyFreeTrial = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const { taxNumber } = req.body;

  const cleanTax = String(taxNumber || '').replace(/[^0-9]/g, '');
  if (cleanTax.length < 9) {
    return res.status(400).json({
      error: 'يجب إدخال رقم تسجيل ضريبي صحيح مكون من 9 أرقام على الأقل لتفعيل التجربة المجانية.'
    });
  }

  try {
    const result = await withTenantTransaction(companyId, async (client) => {
      let globalTrialUsed = false;
      try {
        const globalCheck = await client.query(
          `SELECT fn_has_tax_number_used_trial($1) AS used`,
          [cleanTax]
        );
        globalTrialUsed = Boolean(globalCheck.rows[0]?.used);
      } catch (fnErr: any) {
        if (fnErr?.code !== '42883') throw fnErr;
      }
      if (globalTrialUsed) {
        throw new Error('TRIAL_ALREADY_USED: تم استنفاد الفترة التجريبية المجانية لهذا الرقم الضريبي مسبقاً.');
      }

      const existing = await client.query(
        `SELECT id, has_used_trial, trial_ends_at
         FROM tenant_licenses
         WHERE company_id = $1 OR REGEXP_REPLACE(tax_number, '[^0-9]', '', 'g') = $2
         LIMIT 1`,
        [companyId, cleanTax]
      );
      if (existing.rowCount && existing.rowCount > 0 && existing.rows[0].has_used_trial) {
        throw new Error('TRIAL_ALREADY_USED: تم استنفاد الفترة التجريبية المجانية لهذا الرقم الضريبي مسبقاً.');
      }

      const licCode = `TRIAL-${cleanTax.slice(0, 5)}-${Date.now().toString().slice(-4)}`;
      const ins = await client.query(
        `INSERT INTO tenant_licenses
         (license_code, company_id, tax_number, edition, license_status, trial_started_at, trial_ends_at, has_used_trial, expires_at)
         VALUES ($1, $2, $3, 'BUSINESS_PRO', 'TRIAL', NOW(), NOW() + INTERVAL '14 days', TRUE, NOW() + INTERVAL '14 days')
         ON CONFLICT (company_id)
         DO UPDATE SET license_status = 'TRIAL',
                       trial_started_at = NOW(),
                       trial_ends_at = NOW() + INTERVAL '14 days',
                       expires_at = NOW() + INTERVAL '14 days',
                       has_used_trial = TRUE
         WHERE tenant_licenses.has_used_trial = FALSE
         RETURNING *`,
        [licCode, companyId, cleanTax]
      );

      if (ins.rowCount === 0) {
        throw new Error('TRIAL_ALREADY_USED: لا يمكن إعادة تفعيل الفترة التجريبية لنفس الشركة مرتين.');
      }

      await writeAuditLog(client, {
        companyId,
        branchId: user.branchId,
        userId: user.userId,
        userName: user.fullName || 'مدير النظام',
        roleName: user.roleCode,
        actionType: 'START_14D_TRIAL',
        moduleName: 'حارس التراخيص والاشتراكات',
        entityReference: licCode,
        details: `تفعيل فترة تجربة مجانية لمدة 14 يوماً مرتبطة بالرقم الضريبي (${cleanTax})`
      });

      return ins.rows[0];
    });

    invalidateLicenseCache(companyId);
    res.status(201).json({
      status: 'TRIAL_ACTIVATED',
      trialDays: 14,
      license: result
    });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
};
