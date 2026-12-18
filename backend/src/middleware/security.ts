import { Request, Response, NextFunction } from 'express';
import crypto from 'crypto';

/**
 * Nuzum Cloud ERP v4.0 - Enterprise Security Hardening Middleware
 * - Helmet HTTP Security Headers (CSP, HSTS, X-Frame-Options, X-Content-Type-Options, Referrer-Policy, COOP/CORP)
 * - Deep XSS Input Sanitization & Prototype Pollution Guard
 * - Parameterized SQL Query Enforcement Guard (Anti-SQLi)
 */

const DANGEROUS_PROTOTYPE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function escapeHtml(raw: any): string {
  if (raw === null || raw === undefined) return '';
  return String(raw)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function escapeXml(raw: any): string {
  return escapeHtml(raw);
}

export function sanitizeStringInput(input: string): string {
  return String(input || '')
    .replace(/\0/g, '')
    .replace(/<\s*script[^>]*>[\s\S]*?<\s*\/\s*script\s*>/gi, '')
    .replace(/<\s*iframe[^>]*>[\s\S]*?<\s*\/\s*iframe\s*>/gi, '')
    .replace(/javascript\s*:/gi, '')
    .replace(/vbscript\s*:/gi, '')
    .replace(/data\s*:\s*text\/html/gi, '')
    .replace(/\bon[a-z]+\s*=\s*(['"]).*?\1/gi, '')
    .replace(/\bon[a-z]+\s*=\s*[^\s>]+/gi, '')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .trim();
}

export function sanitizePayloadDeep(value: any, depth = 0): any {
  if (depth > 12 || value === null || value === undefined) return value;
  if (typeof value === 'string') {
    return sanitizeStringInput(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizePayloadDeep(item, depth + 1));
  }
  if (typeof value === 'object') {
    const cleanObj: Record<string, any> = {};
    for (const [k, v] of Object.entries(value)) {
      if (DANGEROUS_PROTOTYPE_KEYS.has(k)) continue;
      cleanObj[k] = sanitizePayloadDeep(v, depth + 1);
    }
    return cleanObj;
  }
  return value;
}

export function getRequestRawBody(req: Request): string {
  const tagged = (req as any).rawBody;
  if (typeof tagged === 'string') return tagged;
  if (Buffer.isBuffer(req.body)) return req.body.toString('utf8');
  try {
    return JSON.stringify(req.body || {});
  } catch {
    return '';
  }
}

export function xssSanitizerMiddleware(req: Request, _res: Response, next: NextFunction) {
  if (req.body && typeof req.body === 'object') {
    req.body = sanitizePayloadDeep(req.body);
  }
  if (req.query && typeof req.query === 'object') {
    req.query = sanitizePayloadDeep(req.query);
  }
  if (req.params && typeof req.params === 'object') {
    req.params = sanitizePayloadDeep(req.params);
  }
  next();
}

export function assertParameterizedSql(sql: string, params: any[] = []): void {
  const normalizedSql = String(sql || '').trim();
  if (!normalizedSql) {
    throw new Error('SQL_SECURITY_VIOLATION: استعلام قاعدة البيانات فارغ أو غير صالح.');
  }
  for (let i = 0; i < params.length; i++) {
    const p = params[i];
    if (typeof p === 'string') {
      if (/\0/.test(p)) {
        throw new Error(`SQL_INJECTION_BLOCKED: تم حظر محاولة حقن محارف غير صالحة في المعامل رقم $${i + 1}.`);
      }
      if (/;\s*(?:DROP|DELETE|TRUNCATE|ALTER|GRANT|CREATE)\s+/i.test(p) || /'\s*OR\s+'?1'?\s*=\s*'?1/i.test(p)) {
        throw new Error(`SQL_INJECTION_BLOCKED: تم رصد وحظر محاولة حقن SQL خبيثة في المعامل رقم $${i + 1}.`);
      }
    }
  }
}

const CLOUDFLARE_IPV4_CIDRS = [
  '173.245.48.0/20', '103.21.244.0/22', '103.22.200.0/22', '103.31.4.0/22',
  '141.101.64.0/18', '108.162.192.0/18', '190.93.240.0/20', '188.114.96.0/20',
  '197.234.240.0/22', '198.41.128.0/17', '162.158.0.0/15', '104.16.0.0/13',
  '104.24.0.0/14', '172.64.0.0/13', '131.0.72.0/22'
];

function ipToLong(ip: string): number {
  const parts = ip.split('.');
  if (parts.length !== 4) return 0;
  return parts.reduce((acc, octet) => ((acc << 8) + (parseInt(octet, 10) & 0xff)) >>> 0, 0) >>> 0;
}

function isIpInCidr(ip: string, cidr: string): boolean {
  const [range, bitsStr] = cidr.split('/');
  const bits = parseInt(bitsStr, 10);
  if (bits === 0) return true;
  const mask = bits === 32 ? 0xffffffff : (~((1 << (32 - bits)) - 1)) >>> 0;
  return (ipToLong(ip) & mask) === (ipToLong(range) & mask);
}

export function isCloudflareIp(rawIp: string): boolean {
  if (!rawIp) return false;
  const cleanIp = String(rawIp).replace(/^::ffff:/, '').trim();
  if (cleanIp === '127.0.0.1' || cleanIp === '::1' || cleanIp === 'localhost') return true;
  for (const cidr of CLOUDFLARE_IPV4_CIDRS) {
    if (isIpInCidr(cleanIp, cidr)) return true;
  }
  return false;
}

export function resolveClientIp(req: Request): string {
  const socketIp = req.socket?.remoteAddress || (req.connection as any)?.remoteAddress;
  if (!socketIp || typeof socketIp !== 'string' || !socketIp.trim()) {
    const err: any = new Error('CLIENT_IP_RESOLUTION_REJECTED: تعذر استخلاص عنوان IP الخاص بالاتصال بشكل آمن.');
    err.status = 400;
    err.statusCode = 400;
    err.code = 'CLIENT_IP_RESOLUTION_REJECTED';
    throw err;
  }
  const remoteAddr = String(socketIp).replace(/^::ffff:/, '').trim();
  if (!remoteAddr) {
    const err: any = new Error('CLIENT_IP_RESOLUTION_REJECTED: عنوان IP الخاص بالاتصال فارغ.');
    err.status = 400;
    err.statusCode = 400;
    err.code = 'CLIENT_IP_RESOLUTION_REJECTED';
    throw err;
  }

  // Only trust CF-Connecting-IP header if the physical connection originated from Cloudflare edge proxy or local loopback proxy (127.0.0.1 / ::1)
  const isTrusted = isCloudflareIp(remoteAddr);
  if (isTrusted) {
    const cfIp = req.headers['cf-connecting-ip'];
    if (typeof cfIp === 'string' && cfIp.trim()) {
      return cfIp.trim().replace(/^::ffff:/, '');
    }
  }

  return remoteAddr;
}

export function buildCspHeader(nonce: string, prodDomain?: string): string {
  const allowedConnect = ["'self'"];
  if (prodDomain && !allowedConnect.includes(prodDomain)) {
    allowedConnect.push(prodDomain);
  }
  return (
    "default-src 'self'; " +
    `script-src 'self' 'nonce-${nonce}' https://fonts.googleapis.com; ` +
    `style-src 'self' 'nonce-${nonce}' https://fonts.googleapis.com; ` +
    "font-src 'self' https://fonts.gstatic.com data:; " +
    "img-src 'self' data: blob: https:; " +
    `connect-src ${allowedConnect.join(' ')}; ` +
    "frame-ancestors 'self'; " +
    "object-src 'none'; " +
    "base-uri 'self'"
  );
}

export function helmetSecurityHeaders() {
  return (_req: Request, res: Response, next: NextFunction) => {
    res.removeHeader('X-Powered-By');
    const nonce = crypto.randomBytes(16).toString('base64');
    (res.locals as any).cspNonce = nonce;
    // Hardened Enterprise CSP — removes blanket https: and wss:, restricted to 'self' and production tunnel
    res.setHeader('Content-Security-Policy', buildCspHeader(nonce));
    res.setHeader('Strict-Transport-Security', 'max-age=63072000; includeSubDomains; preload');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('X-XSS-Protection', '1; mode=block');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('X-DNS-Prefetch-Control', 'off');
    res.setHeader('X-Download-Options', 'noopen');
    res.setHeader('X-Permitted-Cross-Domain-Policies', 'none');
    next();
  };
}

export interface ValidationErrorDetail {
  field: string;
  code: string;
  message: string;
}

export function formatZodError(error: any, requestId?: string): {
  code: 'VALIDATION_ERROR';
  field: string;
  code_name: string;
  message: string;
  error: string;
  requestId?: string;
  details: ValidationErrorDetail[];
} {
  const issues = Array.isArray(error?.issues) ? error.issues : [];
  const details: ValidationErrorDetail[] = issues.map((issue: any) => {
    const field = Array.isArray(issue.path) ? issue.path.join('.') || 'payload' : 'payload';
    let message = issue.message;

    switch (issue.code) {
      case 'invalid_type':
        if (issue.received === 'undefined' || issue.received === 'null') {
          message = `حقل (${field}) مطلوب ولا يمكن تركه فارغاً.`;
        } else {
          message = `نوع البيانات غير صالح للحقل (${field}).`;
        }
        break;
      case 'too_small':
        if (issue.type === 'string') {
          message = `قيمة الحقل (${field}) قصيرة جداً (الحد الأدنى ${issue.minimum} محارف).`;
        } else if (issue.type === 'number') {
          if (issue.inclusive === false) {
            message = issue.minimum === 0
              ? `قيمة الحقل (${field}) يجب أن تكون أكبر من الصفر.`
              : `قيمة الحقل (${field}) يجب أن تكون أكبر من ${issue.minimum}.`;
          } else {
            message = `قيمة الحقل (${field}) يجب أن تكون أكبر من أو تساوي ${issue.minimum}.`;
          }
        } else if (issue.type === 'array') {
          message = `قائمة (${field}) يجب ألا تكون فارغة.`;
        }
        break;
      case 'too_big':
        if (issue.type === 'string') {
          message = `قيمة الحقل (${field}) طويلة جداً (الحد الأقصى ${issue.maximum} محارف).`;
        } else if (issue.type === 'number') {
          if (issue.inclusive === false) {
            message = `قيمة الحقل (${field}) يجب أن تكون أقل من ${issue.maximum}.`;
          } else {
            message = `قيمة الحقل (${field}) يجب أن تكون أقل من أو تساوي ${issue.maximum}.`;
          }
        }
        break;
      case 'invalid_string':
        if (issue.validation === 'uuid') {
          message = `قيمة الحقل (${field}) يجب أن تكون معرف فريد صالح (UUID).`;
        } else if (issue.validation === 'email') {
          message = `قيمة الحقل (${field}) يجب أن تكون بريد إلكتروني صالح.`;
        } else {
          message = `صيغة الحقل (${field}) غير صالحة.`;
        }
        break;
      default:
        if (!/[\u0600-\u06FF]/.test(message || '')) {
          message = `بيانات الحقل (${field}) غير صحيحة.`;
        }
        break;
    }

    if (typeof message === 'string') {
      if (/expected number to be >\s*0/i.test(message) || /too small/i.test(message)) {
        message = `قيمة الحقل (${field}) يجب أن تكون أكبر من الصفر.`;
      } else if (/expected number/i.test(message)) {
        message = `قيمة الحقل (${field}) يجب أن تكون رقماً صالحاً.`;
      } else if (!/[\u0600-\u06FF]/.test(message)) {
        message = `بيانات الحقل (${field}) غير صالحة.`;
      }
    }

    return { field, code: issue.code || 'invalid_value', message };
  });

  const first = details[0] || { field: 'payload', code: 'invalid_payload', message: 'البيانات المدخلة غير صالحة.' };
  return {
    code: 'VALIDATION_ERROR',
    field: first.field,
    code_name: first.code,
    message: first.message,
    error: first.message,
    requestId: requestId || undefined,
    details
  };
}
