import { Request, Response, NextFunction } from 'express';
import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import { PoolClient } from 'pg';
import { connectPoolClient, writeAuditLog } from '../config/db';
import { AuthUser, authenticateJWT, optionalAuthenticateJWT, scopeByCompany, parseCookies } from './rbac';
import { signLicensePayloadEd25519 } from './licenseGuard';
import { login, mobileLogin, refreshSession, logout, revokeUserSessions, getSessionUser, adminUnlockUser } from '../controllers/authController';

export interface AuthRequest extends Request {
  user?: AuthUser;
  tenantCompanyId?: string;
}

export { login, mobileLogin, refreshSession, authenticateJWT, optionalAuthenticateJWT, scopeByCompany, revokeUserSessions, getSessionUser, adminUnlockUser };
export const logoutSession = logout;

const DEFAULT_RBAC_MODULES = [
  'dashboard', 'companies', 'rbac', 'accounting', 'sales', 'inventory', 'pos', 'hr',
  'sectors', 'einvoice', 'statements', 'treasury', 'manufacturing', 'saas_portal',
  'crm_logistics', 'fx_rfq_closing', 'wms_recon_dms', 'fpa_recurring_bi',
  'loans_lc_grc', 'consolidation_wht_notif', 'accruals_eosb_3way',
  'esg_legal_loyalty', 'lms_fieldservice_treasury_invest', 'command_center_launch', 'audit'
];

/**
 * حارس الحماية الصارم من هجمات تزوير الطلبات عبر المواقع (CSRF Strict Header Verification)
 * لا يقبل قراءة التوكن من الكوكي أبداً، بل يلزم وجود ترويسة X-CSRF-Token مطابقة للتوكن الموثق في الجلسة
 */
export const verifyCsrfProtection = (req: Request, res: Response, next: NextFunction) => {
  const mutatingMethods = ['POST', 'PUT', 'DELETE', 'PATCH'];
  if (!mutatingMethods.includes(req.method.toUpperCase())) {
    return next();
  }
  const cookies = parseCookies(req.headers.cookie);
  const cookieToken = cookies['nuzum_access_token'];
  if (!cookieToken) {
    // في حال استخدام Authorization: Bearer من تطبيق موبايل أو API Client خارجي
    return next();
  }
  const clientCsrf = req.headers['x-csrf-token'] as string | undefined;
  const userCsrf = req.user?.csrfToken;
  if (!userCsrf || !clientCsrf || userCsrf !== clientCsrf) {
    return res.status(403).json({
      code: 'CSRF_TOKEN_MISMATCH',
      error: 'رفض أمني صارم (CSRF Guard): ترويسة X-CSRF-Token مفقودة أو غير مطابقة للجلسة النشطة.'
    });
  }
  next();
};

/**
 * محرك التسجيل الذاتي الفوري للشركات في الـ SaaS (Zero-Touch Self-Service SaaS Tenant Registration)
 * ينشئ الشركة + الفرع الرئيسي + المستودع الرئيسي + الأدوار الـ 4 + مصفوفة الصلاحيات الكاملة + شجرة الحسابات + رخصة 14 يوم + حساب المدير في Transaction واحد!
 */
export const registerSaasTenant = async (req: Request, res: Response) => {
  // Mass Assignment Protection: strictly extract and sanitize allowed payload fields only
  const {
    companyNameAr,
    companyNameEn,
    taxNumber,
    commercialReg,
    countryCode: rawCountryCode = 'EG',
    currencyCode: rawCurrencyCode,
    governorate = 'القاهرة',
    city = 'القاهرة الجديدة',
    adminFullName,
    ownerFullName,
    adminEmail,
    ownerEmail,
    adminUsername,
    ownerUsername,
    username: rawUsername,
    adminPassword,
    ownerPassword,
    activationCode: rawActivationCode,
    inviteCode: rawInviteCode,
    subscriptionPlan = 'TRIAL_14_DAYS'
  } = req.body || {};

  const requestId = (res.locals as any)?.requestId || undefined;

  // 1. التحقق من كود الدولة والعملة المتسقة (Country & Currency Validation) - أولاً قبل أي فحص آخر
  const countryCode = String(rawCountryCode || 'EG').trim().toUpperCase();
  if (countryCode !== 'EG' && countryCode !== 'SA') {
    return res.status(400).json({
      code: 'UNSUPPORTED_COUNTRY',
      field: 'countryCode',
      error: 'كود الدولة غير مدعوم حالياً. الدول المدعومة هي جمهورية مصر العربية (EG) والمملكة العربية السعودية (SA).',
      message: 'كود الدولة غير مدعوم حالياً. الدول المدعومة هي جمهورية مصر العربية (EG) والمملكة العربية السعودية (SA).',
      requestId
    });
  }

  const expectedCurrency = countryCode === 'SA' ? 'SAR' : 'EGP';
  const currencyCode = rawCurrencyCode ? String(rawCurrencyCode).trim().toUpperCase() : expectedCurrency;
  if (countryCode === 'EG' && currencyCode !== 'EGP') {
    return res.status(400).json({
      code: 'CURRENCY_COUNTRY_MISMATCH',
      field: 'currencyCode',
      error: 'العملة المختارة غير متسقة مع دولة المنشأة (مصر تتطلب عملة EGP).',
      message: 'العملة المختارة غير متسقة مع دولة المنشأة (مصر تتطلب عملة EGP).',
      requestId
    });
  }
  if (countryCode === 'SA' && currencyCode !== 'SAR') {
    return res.status(400).json({
      code: 'CURRENCY_COUNTRY_MISMATCH',
      field: 'currencyCode',
      error: 'العملة المختارة غير متسقة مع دولة المنشأة (السعودية تتطلب عملة SAR).',
      message: 'العملة المختارة غير متسقة مع دولة المنشأة (السعودية تتطلب عملة SAR).',
      requestId
    });
  }

  // 2. التحقق الدقيق من الرقم الضريبي حسب قواعد كل دولة (Tax Number Validation) - ثانياً
  const normalizedTax = String(taxNumber || '').replace(/[^0-9]/g, '');
  if (countryCode === 'EG') {
    if (!/^[0-9]{9}$/.test(normalizedTax)) {
      return res.status(400).json({
        code: 'INVALID_TAX_NUMBER',
        field: 'taxNumber',
        error: 'الرقم الضريبي لجمهورية مصر العربية يجب أن يتكون من 9 أرقام بالضبط (مثال: 123456789).',
        message: 'الرقم الضريبي لجمهورية مصر العربية يجب أن يتكون من 9 أرقام بالضبط (مثال: 123456789).',
        requestId
      });
    }
  } else if (countryCode === 'SA') {
    if (!/^3[0-9]{13}3$/.test(normalizedTax)) {
      return res.status(400).json({
        code: 'INVALID_TAX_NUMBER',
        field: 'taxNumber',
        error: 'الرقم الضريبي للمملكة العربية السعودية يجب أن يتكون من 15 رقماً ويبدأ وينتهي بالرقم 3.',
        message: 'الرقم الضريبي للمملكة العربية السعودية يجب أن يتكون من 15 رقماً ويبدأ وينتهي بالرقم 3.',
        requestId
      });
    }
  }

  // 3. فحص كود التفعيل الإلزامي في بيئة الإنتاج (Production Activation Guard) - بعد صحة بيانات المدخلات
  const isProd = process.env.NODE_ENV === 'production';
  const requireInviteInProd = isProd && process.env.ALLOW_PUBLIC_SAAS_REGISTRATION !== 'true';
  const activationCode = String(rawActivationCode || rawInviteCode || '').trim();
  if (requireInviteInProd && !activationCode) {
    return res.status(403).json({
      code: 'ACTIVATION_CODE_REQUIRED',
      field: 'activationCode',
      error: 'رمز التفعيل أو الدعوة المعتمد من المنصة إلزامي لإنشاء منشأة جديدة في بيئة الإنتاج.',
      message: 'رمز التفعيل أو الدعوة المعتمد من المنصة إلزامي لإنشاء منشأة جديدة في بيئة الإنتاج.',
      requestId
    });
  }

  let verifiedActivationEdition = 'BUSINESS_PRO';
  let verifiedActivationMonths = 0;
  let verifiedActivationHash: string | null = null;

  if (activationCode) {
    if (!activationCode.startsWith('NUZUM-') || activationCode.length < 24) {
      return res.status(403).json({
        code: 'INVALID_ACTIVATION_CODE',
        field: 'activationCode',
        error: 'رمز التفعيل أو الدعوة المدخل غير صالح. يرجى مراجعة إدارة منصة نُظُم.',
        message: 'رمز التفعيل أو الدعوة المدخل غير صالح. يرجى مراجعة إدارة منصة نُظُم.',
        requestId
      });
    }

    const superAdminSecret = process.env.SUPER_ADMIN_SECRET || process.env.SUPER_ADMIN_MASTER_KEY;
    if (!superAdminSecret || superAdminSecret === 'NuzumSuperSecret2026!' || superAdminSecret.trim().length < 16) {
      return res.status(503).json({
        code: 'ACTIVATION_SERVICE_UNCONFIGURED',
        error: 'خدمة التحقق من رموز الدعوة والتفعيل غير مهيأة؛ يرجى ضبط SUPER_ADMIN_SECRET.',
        message: 'خدمة التحقق من رموز الدعوة والتفعيل غير مهيأة؛ يرجى ضبط SUPER_ADMIN_SECRET.',
        requestId
      });
    }

    const parts = activationCode.split('-');
    const [prefix, rawEditionCode, targetRef, monthsText, issuedAtText, signature] = parts;
    const editionCode = String(rawEditionCode || '').toUpperCase();
    const months = Number(monthsText);
    const issuedAt = Number.parseInt(issuedAtText || '', 36);
    const editionLookup: Record<string, string> = {
      BUS: 'BUSINESS_PRO',
      ENT: 'ENTERPRISE_HOLDING',
      GRO: 'GROWTH_CORE',
      STA: 'GROWTH_CORE'
    };

    const isRefValid = targetRef === 'INVITE' || targetRef === normalizedTax;
    if (
      parts.length !== 6 ||
      prefix !== 'NUZUM' ||
      !editionLookup[editionCode] ||
      !isRefValid ||
      !Number.isInteger(months) ||
      months < 0 ||
      months > 36 ||
      !Number.isSafeInteger(issuedAt) ||
      !signature ||
      Date.now() - issuedAt > 30 * 24 * 60 * 60 * 1000 ||
      issuedAt > Date.now() + 5 * 60 * 1000
    ) {
      return res.status(403).json({
        code: 'INVALID_ACTIVATION_CODE',
        field: 'activationCode',
        error: 'رمز التفعيل أو الدعوة غير صالح أو منتهي الصلاحية أو غير مخصص لهذا الرقم الضريبي.',
        message: 'رمز التفعيل أو الدعوة غير صالح أو منتهي الصلاحية أو غير مخصص لهذا الرقم الضريبي.',
        requestId
      });
    }

    const tokenPayload = `${targetRef}:${months}:${editionCode}:${issuedAt}`;
    const expectedSignature = crypto
      .createHmac('sha256', superAdminSecret.trim())
      .update(tokenPayload)
      .digest('hex')
      .slice(0, 16)
      .toUpperCase();

    if (
      signature.length !== expectedSignature.length ||
      !crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expectedSignature))
    ) {
      return res.status(403).json({
        code: 'INVALID_ACTIVATION_CODE',
        field: 'activationCode',
        error: 'رمز التفعيل أو الدعوة غير صالح أو تم العبث بتوقيعه الرقمي.',
        message: 'رمز التفعيل أو الدعوة غير صالح أو تم العبث بتوقيعه الرقمي.',
        requestId
      });
    }

    verifiedActivationEdition = editionLookup[editionCode];
    verifiedActivationMonths = months;
    verifiedActivationHash = crypto.createHash('sha256').update(activationCode).digest('hex');
  }

  const finalFullName = ownerFullName || adminFullName || 'صاحب الشركة';
  const finalEmail = String(ownerEmail || adminEmail || '').trim().toLowerCase();
  const finalPassword = ownerPassword || adminPassword;
  const finalUsername = String(rawUsername || ownerUsername || adminUsername || (finalEmail ? finalEmail.split('@')[0] : 'owner')).trim().toLowerCase();

  if (!companyNameAr || !finalEmail || !finalPassword) {
    return res.status(400).json({
      error: 'يرجى إدخال اسم الشركة، الرقم الضريبي، اسم المستخدم، البريد الإلكتروني، وكلمة المرور.'
    });
  }

  if (String(finalPassword).length < 8) {
    return res.status(400).json({
      error: 'كلمة المرور يجب ألا تقل عن 8 أحرف لحماية حساب الشركة.'
    });
  }

  // Password Complexity Policy: at least 1 uppercase, 1 lowercase, 1 digit, 1 special character
  const passwordStr = String(finalPassword);
  const hasUpper = /[A-Z]/.test(passwordStr);
  const hasLower = /[a-z]/.test(passwordStr);
  const hasDigit = /[0-9]/.test(passwordStr);
  const hasSpecial = /[!@#$%^&*()_+\-=\[\]{};':"\\|,.<>\/?~`]/.test(passwordStr);
  if (!hasUpper || !hasLower || !hasDigit || !hasSpecial) {
    return res.status(400).json({
      error: 'كلمة المرور يجب أن تحتوي على حرف كبير، حرف صغير، رقم، ورمز خاص واحد على الأقل (مثال: Nuzum@2026).'
    });
  }

  let client: PoolClient | null = null;
  let connectionBroken = false;

  try {
    client = await connectPoolClient(1);
    await client.query('BEGIN');

    // 1. فحص عدم تكرار الرقم الضريبي المطبّع لمنع التحايل على الفترة التجريبية
    const existingComp = await client.query(
      `SELECT fn_check_tax_number_exists($1) AS exists`,
      [normalizedTax]
    );
    if (existingComp.rows[0]?.exists) {
      await client.query('ROLLBACK');
      return res.status(409).json({
        code: 'DUPLICATE_TAX_NUMBER',
        error: 'هذا الرقم الضريبي مسجل مسبقاً في المنصة واستفاد من الفترة التجريبية.'
      });
    }

    const defaultVat = countryCode === 'SA' ? 15.0 : 14.0;
    const companyId = crypto.randomUUID();

    // تفعيل سياق RLS للشركة الجديدة قبل الإدراج
    await client.query(`SELECT set_config('app.current_company_id', $1, true)`, [companyId]);

    // 2. إنشاء سجل الشركة (Tenant) وتوليد رقم الشركة التسلسلي (8 خانات)
    const compRes = await client.query(
      `INSERT INTO companies
       (id, name_ar, name_en, tax_number, commercial_reg, country_code, governorate, region_city, currency_code, default_vat_rate, subscription_plan)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       RETURNING id, name_ar, company_number, tax_number, country_code, currency_code, subscription_plan`,
      [
        companyId,
        companyNameAr,
        companyNameEn || companyNameAr,
        normalizedTax,
        commercialReg || 'CR-NEW',
        countryCode,
        governorate,
        city,
        currencyCode,
        defaultVat,
        subscriptionPlan
      ]
    );
    const company = compRes.rows[0];

    // 3. إنشاء الفرع الرئيسي والمستودع الرئيسي
    const branchRes = await client.query(
      `INSERT INTO branches (company_id, code, eta_branch_id, name_ar, governorate, city, manager_name, is_main_branch)
       VALUES ($1, 'BR-MAIN', '0', 'المقر الرئيسي', $2, $3, $4, TRUE)
       RETURNING id, code, name_ar`,
      [companyId, governorate, city, finalFullName]
    );
    const mainBranch = branchRes.rows[0];

    await client.query(
      `INSERT INTO warehouses (company_id, branch_id, code, name_ar)
       VALUES ($1, $2, 'WH-MAIN', 'المستودع الرئيسي')`,
      [companyId, mainBranch.id]
    );

    // 4. إنشاء الأدوار القياسية الـ 5 للشركة (بما فيها دور صاحب الشركة OWNER)
    const rolesInsertRes = await client.query(
      `INSERT INTO roles (company_id, code, name_ar, description, is_system_role)
       VALUES
         ($1, 'OWNER', 'صاحب الشركة (المالك)', 'أعلى صلاحية مطلقة لإدارة الشركة والمديرين والموظفين وكافة الأقسام', TRUE),
         ($1, 'ADMIN', 'مدير النظام', 'صلاحية كاملة لإدارة الشركة والفروع والمحاسبة', TRUE),
         ($1, 'ACCOUNTANT', 'المحاسب العام', 'إدارة الحسابات والقيود والفواتير والتقارير المالية', TRUE),
         ($1, 'INVENTORY_MGR', 'مسؤول المخزون', 'إدارة الأصناف والمستودعات وأذون الصرف والإضافة', TRUE),
         ($1, 'VIEWER', 'مراقب / مراجع', 'استعراض التقارير فقط دون تعديل', TRUE)
       RETURNING id, code`,
      [companyId]
    );

    const roleMap: Record<string, string> = {};
    for (const r of rolesInsertRes.rows) {
      roleMap[r.code] = r.id;
    }
    const ownerRoleId = roleMap['OWNER'];

    for (const mod of DEFAULT_RBAC_MODULES) {
      await client.query(
        `INSERT INTO role_permissions (role_id, module_key, can_view, can_create, can_edit, can_delete, can_post, can_approve)
         VALUES
           ($1, $6, TRUE, TRUE, TRUE, TRUE, TRUE, TRUE),
           ($2, $6, TRUE, TRUE, TRUE, TRUE, TRUE, TRUE),
           ($3, $6, TRUE, $7, $8, FALSE, $9, $10),
           ($4, $6, $11, $12, $12, FALSE, FALSE, FALSE),
           ($5, $6, $13, FALSE, FALSE, FALSE, FALSE, FALSE)
         ON CONFLICT (role_id, module_key) DO NOTHING`,
        [
          roleMap['OWNER'],
          roleMap['ADMIN'],
          roleMap['ACCOUNTANT'],
          roleMap['INVENTORY_MGR'],
          roleMap['VIEWER'],
          mod,
          ['accounting', 'sales', 'pos', 'hr', 'sectors', 'einvoice', 'treasury', 'fx_rfq_closing', 'fpa_recurring_bi', 'loans_lc_grc', 'consolidation_wht_notif', 'accruals_eosb_3way', 'esg_legal_loyalty'].includes(mod),
          ['accounting', 'sales', 'treasury', 'fx_rfq_closing', 'accruals_eosb_3way'].includes(mod),
          ['accounting', 'sales', 'hr', 'sectors', 'treasury', 'fx_rfq_closing', 'wms_recon_dms', 'fpa_recurring_bi', 'loans_lc_grc', 'consolidation_wht_notif', 'accruals_eosb_3way', 'esg_legal_loyalty', 'lms_fieldservice_treasury_invest'].includes(mod),
          ['einvoice', 'treasury', 'fx_rfq_closing', 'accruals_eosb_3way'].includes(mod),
          ['dashboard', 'inventory', 'pos', 'manufacturing', 'crm_logistics', 'wms_recon_dms'].includes(mod),
          ['inventory', 'pos', 'manufacturing', 'crm_logistics', 'wms_recon_dms'].includes(mod),
          !['hr', 'audit'].includes(mod)
        ]
      );
    }

    // 5. تأسيس شجرة الحسابات القياسية المعتمدة (شجرة الحسابات الشاملة المتوافقة مع معايير المحاسبة المصرية والدولية)
    await client.query(
      `INSERT INTO chart_of_accounts (company_id, account_code, name_ar, account_type, level, normal_balance, current_debit, current_credit)
       VALUES
         ($1, '1101', 'النقدية بالصندوق والخزينة الرئيسية', 'ASSET', 2, 'DEBIT', 0, 0),
         ($1, '1102', 'البنوك والحسابات الجارية للشركة', 'ASSET', 2, 'DEBIT', 0, 0),
         ($1, '1103', 'العملاء والمدينون التجاريون', 'ASSET', 2, 'DEBIT', 0, 0),
         ($1, '1104', 'مخزون البضائع والمستودعات', 'ASSET', 2, 'DEBIT', 0, 0),
         ($1, '1105', 'أوراق قبض تجارية وشيكات تحت التحصيل', 'ASSET', 2, 'DEBIT', 0, 0),
         ($1, '1106', 'ضرائب الخصم والتحصيل المستقطعة من العملاء (أصل ضريبي)', 'ASSET', 2, 'DEBIT', 0, 0),
         ($1, '1107', 'سلف وقروض العاملين المستردة', 'ASSET', 2, 'DEBIT', 0, 0),
         ($1, '1108', 'تأمينات نقدية غطاء خطابات الضمان والاعتمادات', 'ASSET', 2, 'DEBIT', 0, 0),
         ($1, '1109', 'ضريبة الخصم والإضافة المدينة المحتجزة', 'ASSET', 2, 'DEBIT', 0, 0),
         ($1, '1201', 'الأصول الثابتة والمعدات والعقارات', 'ASSET', 2, 'DEBIT', 0, 0),
         ($1, '1202', 'مجمع إهلاك الأصول الثابتة', 'ASSET', 2, 'CREDIT', 0, 0),
         ($1, '1203', 'مشروعات تحت التنفيذ وتكوين استثماري', 'ASSET', 2, 'DEBIT', 0, 0),
         ($1, '1205', 'دفعات مقدمة للموردين', 'ASSET', 2, 'DEBIT', 0, 0),
         ($1, '2101', 'الموردون والدائنون التجاريون', 'LIABILITY', 2, 'CREDIT', 0, 0),
         ($1, '2102', 'مصلحة الضرائب - ضريبة القيمة المضافة', 'LIABILITY', 2, 'CREDIT', 0, 0),
         ($1, '2103', 'التأمينات الاجتماعية والرواتب المستحقة', 'LIABILITY', 2, 'CREDIT', 0, 0),
         ($1, '2104', 'ضريبة الخصم والتحصيل من المنبع (نموذج 41)', 'LIABILITY', 2, 'CREDIT', 0, 0),
         ($1, '2105', 'مخصص التزامات مكافأة نهاية الخدمة (EOSB Provision Liability)', 'LIABILITY', 2, 'CREDIT', 0, 0),
         ($1, '2106', 'مصلحة الضرائب المصرية - ضريبة كسب العمل المستقطعة', 'LIABILITY', 2, 'CREDIT', 0, 0),
         ($1, '2107', 'مخصص التزامات مكافأة نهاية الخدمة (EOSB)', 'LIABILITY', 2, 'CREDIT', 0, 0),
         ($1, '2108', 'وسيط بضاعة مستلمة غير مفوترة (GRNI)', 'LIABILITY', 2, 'CREDIT', 0, 0),
         ($1, '2109', 'أوراق الدفع والشيكات الآجلة للموردين (Notes Payable)', 'LIABILITY', 2, 'CREDIT', 0, 0),
         ($1, '2201', 'قروض وتسهيلات ائتمانية طويلة الأجل', 'LIABILITY', 2, 'CREDIT', 0, 0),
         ($1, '2205', 'دفعات مقدمة من العملاء', 'LIABILITY', 2, 'CREDIT', 0, 0),
         ($1, '3101', 'رأس المال وحقوق الملكية', 'EQUITY', 2, 'CREDIT', 0, 0),
         ($1, '3102', 'الأرباح المبقاة والاحتياطيات', 'EQUITY', 2, 'CREDIT', 0, 0),
         ($1, '3103', 'جاري الشركاء والمساهمين', 'EQUITY', 2, 'CREDIT', 0, 0),
         ($1, '4101', 'إيرادات المبيعات والتوريدات', 'REVENUE', 2, 'CREDIT', 0, 0),
         ($1, '4102', 'إيرادات الخدمات والمقاولات والإيجارات', 'REVENUE', 2, 'CREDIT', 0, 0),
         ($1, '4201', 'أرباح فروق تقييم العملات الأجنبية وزيادات الجرد', 'REVENUE', 2, 'CREDIT', 0, 0),
         ($1, '4202', 'إيرادات تسوية عهد وزيادات الجرد الميداني', 'REVENUE', 2, 'CREDIT', 0, 0),
         ($1, '4203', 'أرباح رأسمالية من استبعاد وبيع الأصول الثابتة', 'REVENUE', 2, 'CREDIT', 0, 0),
         ($1, '5101', 'تكلفة البضاعة المباعة والمشتريات', 'EXPENSE', 2, 'DEBIT', 0, 0),
         ($1, '5102', 'مصروفات الرواتب والأجور والتأمينات', 'EXPENSE', 2, 'DEBIT', 0, 0),
         ($1, '5103', 'المصروفات العمومية والإدارية والعموميات', 'EXPENSE', 2, 'DEBIT', 0, 0),
         ($1, '5104', 'مصروف إهلاك الأصول الثابتة ومخصص نهاية الخدمة', 'EXPENSE', 2, 'DEBIT', 0, 0),
         ($1, '5105', 'مصروفات الصيانة الدورية والعمرات الجسيمة', 'EXPENSE', 2, 'DEBIT', 0, 0),
         ($1, '5106', 'مصروفات وعمولات التسهيلات والاعتمادات البنكية', 'EXPENSE', 2, 'DEBIT', 0, 0),
         ($1, '5201', 'خسائر فروق تقييم وسعر صرف العملات الأجنبية', 'EXPENSE', 2, 'DEBIT', 0, 0),
         ($1, '5202', 'خسائر فروق تقييم العملة وفروق عجز الجرد', 'EXPENSE', 2, 'DEBIT', 0, 0),
         ($1, '5203', 'خسائر رأسمالية من استبعاد وتكهين الأصول الثابتة', 'EXPENSE', 2, 'DEBIT', 0, 0),
         ($1, '5204', 'تسويات ومخصصات المشاريع والعقود الهندسية', 'EXPENSE', 2, 'DEBIT', 0, 0)
       ON CONFLICT (company_id, account_code) DO NOTHING`,
      [companyId]
    );

    // 6. إصدار رخصة الشركة (تفعيل مدفوع مباشر إذا تضمن كود الدعوة أشهراً مدفوعة، أو تجربة مجانية 14 يوماً)
    if (verifiedActivationHash) {
      const replayCheck = await client.query(
        `INSERT INTO consumed_activation_codes (code_hash, company_id) VALUES ($1, $2) ON CONFLICT (code_hash) DO NOTHING RETURNING code_hash`,
        [verifiedActivationHash, companyId]
      );
      if (replayCheck.rowCount === 0) {
        await client.query('ROLLBACK');
        return res.status(409).json({
          code: 'ACTIVATION_CODE_ALREADY_USED',
          field: 'activationCode',
          error: 'تم استخدام رمز التفعيل أو الدعوة هذا مسبقاً ولا يمكن إعادة استخدامه.'
        });
      }
    }

    const licenseCode = `LIC-${countryCode}-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
    if (verifiedActivationMonths > 0) {
      const ed25519Sig = signLicensePayloadEd25519(`${licenseCode}:${companyId}:${verifiedActivationEdition}`);
      await client.query(
        `INSERT INTO tenant_licenses
         (license_code, company_id, tax_number, edition, license_status, trial_started_at, trial_ends_at, expires_at, current_period_end, ed25519_signature)
         VALUES ($1, $2, $3, $4, 'ACTIVE', NOW(), NOW() + ($5 * INTERVAL '1 month'), NOW() + ($5 * INTERVAL '1 month'), NOW() + ($5 * INTERVAL '1 month'), $6)`,
        [licenseCode, companyId, normalizedTax, verifiedActivationEdition, verifiedActivationMonths, ed25519Sig]
      );
    } else {
      await client.query(
        `INSERT INTO tenant_licenses
         (license_code, company_id, tax_number, edition, license_status, trial_started_at, trial_ends_at, expires_at)
         VALUES ($1, $2, $3, $4, 'TRIAL', NOW(), NOW() + INTERVAL '14 days', NOW() + INTERVAL '14 days')`,
        [licenseCode, companyId, normalizedTax, verifiedActivationEdition]
      );
    }

    // 7. تشفير كلمة المرور وإنشاء حساب صاحب الشركة (المالك)
    const passwordHash = await bcrypt.hash(String(finalPassword), 10);
    const userRes = await client.query(
      `INSERT INTO users (company_id, branch_id, role_id, full_name, username, email, password_hash)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING id, full_name, username, email`,
      [companyId, mainBranch.id, ownerRoleId, finalFullName, finalUsername, finalEmail, passwordHash]
    );

    await writeAuditLog(client, {
      companyId,
      branchId: mainBranch.id,
      userId: userRes.rows[0].id,
      userName: userRes.rows[0].full_name,
      roleName: 'OWNER',
      actionType: 'SAAS_TENANT_ONBOARDING',
      moduleName: 'بوابة اشتراكات SaaS',
      entityReference: company.company_number,
      details: `تسجيل شركة سحابية جديدة (${companyNameAr}) برقم شركة (${company.company_number}) وحساب المالك (${finalUsername})`
    });

    await client.query('COMMIT');

    res.status(201).json({
      status: 'TENANT_PROVISIONED',
      message: `تم إنشاء حساب شركتك بنجاح! رقم الشركة للدخول هو: (${company.company_number}). احتفظ به لتسجيل الدخول.`,
      company,
      companyNumber: company.company_number,
      mainBranch,
      licenseCode,
      ownerUser: {
        ...userRes.rows[0],
        roleCode: 'OWNER',
        roleName: 'صاحب الشركة (المالك)'
      },
      adminUser: {
        ...userRes.rows[0],
        roleCode: 'OWNER',
        roleName: 'صاحب الشركة (المالك)'
      }
    });
  } catch (err: any) {
    if (client) {
      await client.query('ROLLBACK').catch(() => {
        connectionBroken = true;
      });
    }
    res.status(500).json({ error: 'تعذر إتمام تسجيل الشركة الجديدة: ' + err.message });
  } finally {
    if (client) {
      client.release(connectionBroken);
    }
  }
};
