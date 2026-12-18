
const sessionMemoryCache = new Map<string, { session: any; expiresAt: number }>();

export function primeSessionCache(companyId: string, sessionId: string, sessionData: any, ttlMs = 120000) {
  if (!companyId || !sessionId) return;
  sessionMemoryCache.set(`${companyId}:${sessionId}`, {
    session: sessionData,
    expiresAt: Date.now() + ttlMs
  });
}

export function invalidateSessionCache(companyId?: string, sessionId?: string) {
  if (companyId && sessionId) sessionMemoryCache.delete(`${companyId}:${sessionId}`);
  else if (companyId) {
    for (const k of sessionMemoryCache.keys()) {
      if (k.startsWith(`${companyId}:`)) sessionMemoryCache.delete(k);
    }
  } else {
    sessionMemoryCache.clear();
  }
}
import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { pool, queryWithTenant, withTenantTransaction, writeAuditLog } from '../config/db';

export { writeAuditLog };

export interface AuthUser {
  userId: string;
  id?: string;
  username?: string;
  email?: string;
  sessionId?: string;
  companyId: string;
  branchId?: string | null;
  fullName?: string;
  roleCode: 'OWNER' | 'ADMIN' | 'ACCOUNTANT' | 'INVENTORY_MGR' | 'VIEWER' | string;
  roleName?: string;
  permissions: Record<string, string[]>;
  csrfToken?: string;
}

declare global {
  namespace Express {
    interface Request {
      user?: AuthUser;
      tenantCompanyId?: string;
    }
  }
}

export function isValidUuid(val: any): boolean {
  if (!val || typeof val !== 'string') return false;
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(val.trim());
}

export const getJwtSecret = (): string => {
  const secret = process.env.JWT_SECRET;
  if (!secret || secret.length < 32) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('CONFIG_ERROR: متغير البيئة JWT_SECRET غير معرّف أو أقل من 32 حرفاً في ملف .env الخلفي.');
    }
    return 'nuzum_default_dev_jwt_secret_key_2026_32chars_minimum';
  }
  return secret;
};

/**
 * استخراج الكوكيز من ترويسة الطلب (Cookie Header Parser) دون الحاجة لمكتبات خارجية إضافية
 */
export function parseCookies(cookieHeader?: string): Record<string, string> {
  const list: Record<string, string> = Object.create(null);
  if (!cookieHeader) return list;
  cookieHeader.split(';').forEach((cookie) => {
    const parts = cookie.split('=');
    const key = parts.shift()?.trim();
    if (!key) return;
    const rawValue = parts.join('=');
    try {
      list[key] = decodeURIComponent(rawValue);
    } catch {
      list[key] = rawValue;
    }
  });
  return list;
}

/**
 * التحقق من الجلسة الآمنة عبر httpOnly Cookie (أولوية أولى) مع فرض صارم لترويسة X-CSRF-Token
 * وفحص إبطال الجلسة الفوري (Stateful Session Revocation Check)
 */
export const authenticateJWT = async (req: Request, res: Response, next: NextFunction) => {
  const cookies = parseCookies(req.headers.cookie);
  const cookieToken = cookies['nuzum_access_token'];
  const authHeader = req.headers.authorization;
  const bearerToken = authHeader?.startsWith('Bearer ') ? authHeader.split(' ')[1] : undefined;

  const token = cookieToken || bearerToken;
  if (!token) {
    return res.status(401).json({
      code: 'UNAUTHORIZED_NO_TOKEN',
      error: 'غير مصرح بالدخول: لم يتم العثور على جلسة آمنة (httpOnly Cookie). يرجى تسجيل الدخول.'
    });
  }

  try {
    const secret = getJwtSecret();
    const decoded = jwt.verify(token, secret) as AuthUser;

    // سد ثغرة CSRF Bypass: أي طلب تعديل قادم عبر الكوكيز يجب أن يحتوي على ترويسة X-CSRF-Token مطابقة تماماً
    const mutatingMethods = ['POST', 'PUT', 'DELETE', 'PATCH'];
    if (cookieToken && mutatingMethods.includes(req.method.toUpperCase())) {
      const clientCsrf = req.headers['x-csrf-token'] as string | undefined;
      if (!clientCsrf || !decoded.csrfToken || decoded.csrfToken !== clientCsrf) {
        return res.status(403).json({
          code: 'CSRF_TOKEN_MISMATCH',
          error: 'رفض أمني صارم (CSRF Protection): ترويسة X-CSRF-Token مفقودة أو غير مطابقة للجلسة النشطة.'
        });
      }
    }

    // فحص Origin / Referer لحظر أي مصادر خبيثة عابرة للمواقع (Origin Allowlist)
    // يطبق بشكل شامل على كافة طلبات التعديل سواء استُخدمت الكوكيز أو Bearer Token
    if (mutatingMethods.includes(req.method.toUpperCase())) {
      const originHeader = (req.headers.origin || req.headers.referer) as string | undefined;
      if (originHeader) {
        try {
          const originHost = new URL(originHeader).host.toLowerCase();
          const reqHost = (req.get('host') || '').toLowerCase();
          const isProd = process.env.NODE_ENV === 'production';
          const configuredFrontendHosts = String(process.env.FRONTEND_ORIGIN || '')
            .split(',')
            .map((entry) => entry.trim())
            .filter((entry) => entry && entry !== '*')
            .map((entry) => {
              try {
                return new URL(entry).host.toLowerCase();
              } catch {
                return entry.toLowerCase();
              }
            });
          const isDevLoopback =
            !isProd &&
            (originHost === 'localhost' ||
              originHost.startsWith('localhost:') ||
              originHost === '127.0.0.1' ||
              originHost.startsWith('127.0.0.1:'));
          const isAllowed =
            originHost === reqHost ||
            configuredFrontendHosts.includes(originHost) ||
            isDevLoopback;
          if (!isAllowed) {
            return res.status(403).json({
              code: 'CROSS_ORIGIN_REQUEST_DENIED',
              error: 'رفض أمني صارم (Origin Protection): مصدر الطلب غير مصرح به.'
            });
          }
        } catch {
          return res.status(403).json({
            code: 'INVALID_ORIGIN_HEADER',
            error: 'ترويسة Origin أو Referer غير صالحة.'
          });
        }
      }
    }

    // التحقق من عدم إبطال الجلسة إدارياً في قاعدة البيانات (Immediate Session Revocation Check)
    const shouldCheckSession =
      process.env.NODE_ENV === 'production' || process.env.SKIP_STATEFUL_SESSION_CHECK !== 'true';
    if (shouldCheckSession && (!decoded.sessionId || !decoded.companyId)) {
      return res.status(401).json({
        code: 'SESSION_CLAIMS_MISSING',
        error: 'بيانات الجلسة غير مكتملة. يرجى تسجيل الدخول مجدداً.'
      });
    }
    if (shouldCheckSession) {
      const cacheKey = `${decoded.companyId}:${decoded.sessionId}`;
      const cached = sessionMemoryCache.get(cacheKey);
      let session = cached && cached.expiresAt > Date.now() ? cached.session : null;
      if (!session) {
        const sessRes = await queryWithTenant(
          decoded.companyId,
          `SELECT is_revoked, expires_at FROM user_sessions WHERE id = $1 AND company_id = $2 LIMIT 1`,
          [decoded.sessionId, decoded.companyId]
        );
        if (sessRes.rowCount !== 1) {
          return res.status(401).json({
            code: 'SESSION_NOT_FOUND',
            error: 'الجلسة غير موجودة أو لم تعد صالحة. يرجى تسجيل الدخول مجدداً.'
          });
        }
        session = sessRes.rows[0];
        if (!session.is_revoked && new Date(session.expires_at) >= new Date()) {
          sessionMemoryCache.set(cacheKey, { session, expiresAt: Date.now() + 60000 });
        }
      }
      if (session.is_revoked || new Date(session.expires_at) < new Date()) {
        sessionMemoryCache.delete(cacheKey);
        return res.status(401).json({
          code: 'SESSION_REVOKED_OR_EXPIRED',
          error: 'تم إبطال هذه الجلسة أو تسجيل الخروج منها إدارياً. يرجى إعادة تسجيل الدخول.'
        });
      }
    }

    req.user = decoded;
    req.tenantCompanyId = decoded.companyId;
    // Hardened Cache-Control on all authenticated responses (P0 Security Standard)
    res.setHeader('Cache-Control', 'no-store, private');
    res.setHeader('Pragma', 'no-cache');
    next();
  } catch (err: any) {
    if (err.message?.startsWith('CONFIG_ERROR')) {
      return res.status(500).json({ error: 'خطأ في إعدادات تشفير الخادم الداخلي' });
    }
    if (err instanceof jwt.JsonWebTokenError) {
      return res.status(401).json({
        code: 'TOKEN_EXPIRED_OR_INVALID',
        error: 'انتهت صلاحية رمز الوصول (15 دقيقة) — يرجى استدعاء /api/v1/auth/refresh لتجديد الجلسة تلقائياً.'
      });
    }
    return next(err);
  }
};

/**
 * التحقق الاختياري من الجلسة الآمنة: في حال وجود جلسة صالحة تُرفق بالطلب، وفي حال عدم وجودها يمر الطلب كـ unauthenticated
 * يمنع صدور أخطاء 401 حمراء في كونسول المتصفح عند زيارة الواجهة أول مرة
 */
export const optionalAuthenticateJWT = async (req: Request, _res: Response, next: NextFunction) => {
  const cookies = parseCookies(req.headers.cookie);
  const cookieToken = cookies['nuzum_access_token'];
  const authHeader = req.headers.authorization;
  const bearerToken = authHeader?.startsWith('Bearer ') ? authHeader.split(' ')[1] : undefined;

  const token = cookieToken || bearerToken;
  if (!token) {
    req.user = undefined;
    return next();
  }

  try {
    const secret = getJwtSecret();
    const decoded = jwt.verify(token, secret) as AuthUser;

    const shouldCheckSession =
      process.env.NODE_ENV === 'production' || process.env.SKIP_STATEFUL_SESSION_CHECK !== 'true';
    if (shouldCheckSession && decoded.sessionId && decoded.companyId) {
      const sessRes = await queryWithTenant(
        decoded.companyId,
        `SELECT is_revoked, expires_at FROM user_sessions WHERE id = $1 AND company_id = $2 LIMIT 1`,
        [decoded.sessionId, decoded.companyId]
      );
      if (sessRes.rowCount === 1) {
        const session = sessRes.rows[0];
        if (session.is_revoked || new Date(session.expires_at) < new Date()) {
          req.user = undefined;
          return next();
        }
      } else {
        req.user = undefined;
        return next();
      }
    }

    req.user = decoded;
    req.tenantCompanyId = decoded.companyId;
    return next();
  } catch (_err) {
    req.user = undefined;
    return next();
  }
};

/**
 * Middleware عزل الشركات الإلزامي (scopeByCompany)
 */
export const scopeByCompany = (req: Request, res: Response, next: NextFunction) => {
  const user = req.user;
  if (!user || !user.companyId) {
    return res.status(401).json({
      code: 'MISSING_TENANT_SCOPE',
      error: 'رفض أمني (Multi-Tenant Isolation): لا يمكن تنفيذ أي طلب بدون سياق شركة موثق (company_id).'
    });
  }

  const spoofedBodyCompany = req.body?.companyId || req.body?.company_id || req.body?.tenantId || req.body?.tenant_id;
  const spoofedQueryCompany = req.query?.companyId || req.query?.company_id || req.query?.tenantId || req.query?.tenant_id;
  const spoofedHeaderCompany = req.headers?.['x-company-id'] || req.headers?.['x-tenant-scope'] || req.headers?.['x-tenant-id'];
  if (
    (spoofedBodyCompany && String(spoofedBodyCompany).trim() !== String(user.companyId).trim()) ||
    (spoofedQueryCompany && String(spoofedQueryCompany).trim() !== String(user.companyId).trim()) ||
    (spoofedHeaderCompany && String(spoofedHeaderCompany).trim() !== String(user.companyId).trim())
  ) {
    return res.status(404).json({
      code: 'NOT_FOUND',
      error: 'المورد المطلوب غير موجود أو تم نقله.'
    });
  }

  req.tenantCompanyId = user.companyId;
  res.setHeader('X-Tenant-Scope', user.companyId);
  next();
};

export const requireRole = (allowedRoles: string[]) => {
  const normalized = allowedRoles.map(r => r.toUpperCase());
  return (req: Request, res: Response, next: NextFunction) => {
    const user = req.user;
    if (!user) {
      return res.status(401).json({ code: 'UNAUTHORIZED_NO_TOKEN', error: 'غير مصرح؛ يرجى تسجيل الدخول.' });
    }
    const roleCode = String(user.roleCode || (user as any).role_code || '').toUpperCase();
    if (!normalized.includes(roleCode)) {
      return res.status(403).json({
        code: 'FORBIDDEN_ROLE',
        error: `غير مصرح لدور (${roleCode}) بالوصول إلى بيانات الاعتماد الضريبية الحساسة. تقتصر الصلاحية على: ${allowedRoles.join(', ')}.`
      });
    }
    next();
  };
};

export const requirePermission = (
  moduleKey: string,
  action: 'view' | 'create' | 'edit' | 'delete' | 'post' | 'approve'
) => {
  return (req: Request, res: Response, next: NextFunction) => {
    const user = req.user;
    if (!user) return res.status(401).json({ error: 'غير مصرح' });
    if (user.roleCode === 'ADMIN' || user.roleCode === 'OWNER') return next();
    if (user.roleCode === 'VIEWER' && (moduleKey === 'hr' || moduleKey === 'audit')) {
      return res.status(403).json({
        code: 'FORBIDDEN_VIEWER_RESTRICTION',
        error: `منع الوصول (RBAC): دور المراقب (VIEWER) محجوب تماماً عن الاطلاع على وحدة (${moduleKey}).`
      });
    }
    if (user.roleCode === 'AUDITOR' && moduleKey === 'audit') {
      if (action === 'view') return next();
      return res.status(403).json({
        error: `منع الوصول (RBAC): دور المراجع (AUDITOR) مقيد بصلاحيات العرض والتدقيق فقط ولا يملك صلاحية (${action}).`
      });
    }

    const allowedActions = user.permissions?.[moduleKey] || [];

    if (!allowedActions.includes(action)) {
      return res.status(403).json({
        error: `منع الوصول (RBAC): دورك الحالي (${user.roleCode}) لا يملك صلاحية (${action}) على وحدة (${moduleKey})`
      });
    }

    const requestedBranchId = req.body?.branchId || req.query?.branchId;
    if (requestedBranchId && requestedBranchId !== 'ALL' && isValidUuid(requestedBranchId) && requestedBranchId !== user.branchId) {
      return res.status(403).json({
        error: `منع عزل الفروع (Branch Isolation): لا يمكنك تنفيذ عمليات على فرع آخر (${requestedBranchId}) خارج فرعك المعتمد (${user.branchId}).`
      });
    }
    next();
  };
};

export const requireAnyPermission = (
  moduleKeys: string[],
  action: 'view' | 'create' | 'edit' | 'delete' | 'post' | 'approve'
) => {
  return (req: Request, res: Response, next: NextFunction) => {
    const user = req.user;
    if (!user) return res.status(401).json({ error: 'غير مصرح' });
    if (user.roleCode === 'ADMIN' || user.roleCode === 'OWNER') return next();
    if (user.roleCode === 'VIEWER' && moduleKeys.every(m => m === 'hr' || m === 'audit')) {
      return res.status(403).json({
        code: 'FORBIDDEN_VIEWER_RESTRICTION',
        error: `منع الوصول (RBAC): دور المراقب (VIEWER) محجوب تماماً عن الاطلاع على هذه الوحدات.`
      });
    }
    if (user.roleCode === 'AUDITOR' && moduleKeys.includes('audit')) {
      if (action === 'view') return next();
      return res.status(403).json({
        error: `منع الوصول (RBAC): دور المراجع (AUDITOR) مقيد بصلاحيات العرض والتدقيق فقط ولا يملك صلاحية (${action}).`
      });
    }

    const hasPerm = moduleKeys.some((mKey) => (user.permissions?.[mKey] || []).includes(action));
    if (!hasPerm) {
      return res.status(403).json({
        error: `منع الوصول (RBAC): دورك الحالي (${user.roleCode}) لا يملك صلاحية (${action}) على أي من الوحدات المصرحة (${moduleKeys.join(', ')})`
      });
    }

    const requestedBranchId = req.body?.branchId || req.query?.branchId;
    if (requestedBranchId && requestedBranchId !== 'ALL' && isValidUuid(requestedBranchId) && requestedBranchId !== user.branchId) {
      return res.status(403).json({
        error: `منع عزل الفروع (Branch Isolation): لا يمكنك تنفيذ عمليات على فرع آخر (${requestedBranchId}) خارج فرعك المعتمد (${user.branchId}).`
      });
    }
    next();
  };
};

export const canPostCustomerReceipt = (user: AuthUser): boolean => {
  if (user.roleCode === 'ADMIN' || user.roleCode === 'OWNER') return true;
  if (
    user.permissions?.sales?.includes('post') ||
    user.permissions?.accounting?.includes('post') ||
    user.permissions?.treasury?.includes('post')
  ) {
    return true;
  }
  if (user.roleCode === 'ACCOUNTANT' && (!user.permissions || Object.keys(user.permissions).length === 0)) {
    return true;
  }
  return false;
};

export const canPostSupplierPayment = (user: AuthUser): boolean => {
  if (user.roleCode === 'ADMIN' || user.roleCode === 'OWNER') return true;
  if (
    user.permissions?.accounting?.includes('post') ||
    user.permissions?.treasury?.includes('post')
  ) {
    return true;
  }
  if (user.roleCode === 'ACCOUNTANT' && (!user.permissions || Object.keys(user.permissions).length === 0)) {
    return true;
  }
  return false;
};

export const requirePartnerPaymentPermission = (req: Request, res: Response, next: NextFunction) => {
  const user = req.user;
  if (!user) return res.status(401).json({ error: 'غير مصرح' });
  if (user.roleCode === 'ADMIN' || user.roleCode === 'OWNER') return next();

  const requestedBranchId = req.body?.branchId || req.query?.branchId;
  if (requestedBranchId && requestedBranchId !== 'ALL' && isValidUuid(requestedBranchId) && requestedBranchId !== user.branchId) {
    return res.status(403).json({
      error: `منع عزل الفروع (Branch Isolation): لا يمكنك تنفيذ عمليات على فرع آخر (${requestedBranchId}) خارج فرعك المعتمد (${user.branchId}).`
    });
  }

  if (!canPostCustomerReceipt(user) && !canPostSupplierPayment(user)) {
    return res.status(403).json({
      error: `منع الوصول (RBAC): دورك الحالي (${user.roleCode}) لا يملك صلاحية (post) على سندات الشركاء (المبيعات / المحاسبة / الخزينة)`
    });
  }
  next();
};

export const resolveBranchScope = (user: AuthUser, requestedBranch?: string): string | null => {
  if (requestedBranch && requestedBranch !== 'ALL' && isValidUuid(requestedBranch)) {
    return requestedBranch;
  }
  if (user.branchId && isValidUuid(user.branchId)) {
    return user.branchId;
  }
  return null;
};

export const requireBranchScope = (user: AuthUser, res: Response): boolean => {
  if (
    user.roleCode === 'ADMIN' ||
    user.roleCode === 'OWNER' ||
    isValidUuid(user.branchId)
  ) {
    return true;
  }
  res.status(403).json({
    code: 'BRANCH_SCOPE_REQUIRED',
    error: 'لا يمكن الوصول إلى بيانات الشركة قبل تعيين المستخدم على فرع معتمد.'
  });
  return false;
};

/**
 * حماية الحقول الحساسة (Field-Level Security): إخفاء سعر التكلفة وهامش الربح عن غير المدير والمحاسب
 */
export function maskSensitiveProductCost<T extends Record<string, any>>(user: AuthUser, items: T[]): T[] {
  if (user.roleCode === 'ADMIN' || user.roleCode === 'OWNER' || user.roleCode === 'ACCOUNTANT' || user.roleCode === 'CFO') {
    return items;
  }
  return items.map((item) => {
    const clone = { ...item };
    delete clone.cost;
    delete clone.cost_price;
    delete clone.unit_cost;
    delete clone.profit_margin;
    return clone;
  });
}

export const getRoleMatrix = async (req: Request, res: Response) => {
  const user = req.user!;
  const tenantCompanyId = req.tenantCompanyId || user.companyId;
  try {
    const rolesRes = await queryWithTenant(
      tenantCompanyId,
      `SELECT r.id, r.code, r.name_ar, r.description,
              COALESCE(
                json_agg(
                  json_build_object(
                    'moduleKey', rp.module_key,
                    'canView', rp.can_view,
                    'canCreate', rp.can_create,
                    'canEdit', rp.can_edit,
                    'canDelete', rp.can_delete,
                    'canPost', rp.can_post,
                    'canApprove', rp.can_approve
                  )
                ) FILTER (WHERE rp.id IS NOT NULL),
                '[]'::json
              ) AS permissions
       FROM roles r
       LEFT JOIN role_permissions rp ON rp.role_id = r.id
       WHERE r.company_id = $1
       GROUP BY r.id
       ORDER BY r.code ASC`,
      [tenantCompanyId]
    );
    res.json({ companyScope: tenantCompanyId, roles: rolesRes.rows });
  } catch (err: any) {
    res.status(500).json({ error: 'تعذر جلب مصفوفة الأدوار والصلاحيات: ' + err.message });
  }
};

export const updateRolePermissions = async (req: Request, res: Response) => {
  const user = req.user!;
  if (user.roleCode !== 'ADMIN' && user.roleCode !== 'OWNER') {
    return res.status(403).json({ error: 'تعديل مصفوفة الصلاحيات يتطلب مالك أو مدير الشركة.' });
  }
  const tenantCompanyId = req.tenantCompanyId || user.companyId;
  const {
    roleCode,
    moduleKey,
    canView = true,
    canCreate = false,
    canEdit = false,
    canDelete = false,
    canPost = false,
    canApprove = false
  } = req.body || {};
  if (typeof roleCode !== 'string' || !roleCode.trim() ||
    typeof moduleKey !== 'string' || !/^[a-z0-9_]{1,50}$/i.test(moduleKey)) {
    return res.status(400).json({ error: 'يرجى تحديد كود الدور الوظيفي (roleCode) والوحدة (moduleKey).' });
  }
  const normalizedRoleCode = roleCode.trim().toUpperCase() === 'INVENTORY'
    ? 'INVENTORY_MGR'
    : roleCode.trim().toUpperCase();
  if (normalizedRoleCode === 'ADMIN' || normalizedRoleCode === 'OWNER') {
    return res.status(403).json({ error: 'لا يمكن تعديل صلاحيات المالك أو مدير الشركة عبر مصفوفة الأدوار.' });
  }
  const permissionValues = [canView, canCreate, canEdit, canDelete, canPost, canApprove];
  if (permissionValues.some((value) => typeof value !== 'boolean')) {
    return res.status(400).json({ error: 'يجب إرسال قيم الصلاحيات بصيغة منطقية صريحة.' });
  }
  try {
    await withTenantTransaction(tenantCompanyId, async (client) => {
      const roleRes = await client.query(
        `SELECT id, name_ar FROM roles WHERE company_id = $1 AND code = $2 LIMIT 1`,
        [tenantCompanyId, normalizedRoleCode]
      );
      if (roleRes.rowCount === 0) {
        throw new Error('ROLE_NOT_FOUND: الدور الوظيفي غير موجود في هذه الشركة');
      }
      const roleId = roleRes.rows[0].id;
      await client.query(
        `INSERT INTO role_permissions (role_id, module_key, can_view, can_create, can_edit, can_delete, can_post, can_approve)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (role_id, module_key)
         DO UPDATE SET can_view = EXCLUDED.can_view,
                       can_create = EXCLUDED.can_create,
                       can_edit = EXCLUDED.can_edit,
                       can_delete = EXCLUDED.can_delete,
                       can_post = EXCLUDED.can_post,
                       can_approve = EXCLUDED.can_approve`,
        [roleId, moduleKey, Boolean(canView), Boolean(canCreate), Boolean(canEdit), Boolean(canDelete), Boolean(canPost), Boolean(canApprove)]
      );
      // إبطال الجلسات النشطة لحاملي هذا الدور لضمان تطبيق مصفوفة الصلاحيات المحدثة فوراً
      await client.query(
        `UPDATE user_sessions
         SET is_revoked = TRUE, revoked_reason = 'RBAC_PERMISSIONS_UPDATED'
         WHERE company_id = $1
           AND is_revoked = FALSE
           AND user_id IN (SELECT id FROM users WHERE company_id = $1 AND role_id = $2)`,
        [tenantCompanyId, roleId]
      );
      await writeAuditLog(client, {
        companyId: tenantCompanyId,
        branchId: user.branchId,
        userId: user.userId,
        userName: user.fullName || 'مدير النظام',
        roleName: user.roleCode,
        actionType: 'UPDATE_RBAC_MATRIX',
        moduleName: 'الأدوار والصلاحيات RBAC',
        entityReference: `${normalizedRoleCode}:${moduleKey}`,
        details: `تحديث صلاحيات الدور (${normalizedRoleCode}) على وحدة (${moduleKey})`
      });
    });
    invalidateSessionCache(tenantCompanyId);
    res.json({ status: 'UPDATED', roleCode: normalizedRoleCode, moduleKey });
  } catch (err: any) {
    const status = err.message?.startsWith('ROLE_NOT_FOUND') ? 404 : 500;
    res.status(status).json({ error: err.message });
  }
};
