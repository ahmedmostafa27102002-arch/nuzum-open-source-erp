import { assertParameterizedSql } from '../middleware/security';
import { Pool, PoolClient, QueryResult } from 'pg';
import fs from 'fs';
import path from 'path';

function loadEnvironmentFile(): void {
  const candidates = [
    path.resolve(process.cwd(), '.env.local'),
    path.resolve(process.cwd(), '.env'),
    path.resolve(__dirname, '../../.env.local'),
    path.resolve(__dirname, '../../.env'),
    path.resolve(__dirname, '../../../.env.local'),
    path.resolve(__dirname, '../../../.env'),
  ];
  for (const envPath of candidates) {
    if (!fs.existsSync(envPath)) continue;

    const contents = fs.readFileSync(envPath, 'utf8');
    for (const line of contents.split(/\r?\n/)) {
      const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
      if (!match || process.env[match[1]] !== undefined) continue;

      let value = match[2];
      if (
        (value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))
      ) {
        value = value.slice(1, -1);
      } else {
        value = value.replace(/\s+#.*$/, '').trim();
      }
      process.env[match[1]] = value;
    }
  }
}

loadEnvironmentFile();

function resolveDatabaseUrl(): string {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  if (process.env.NODE_ENV === 'production') {
    throw new Error('CONFIG_ERROR: متغير البيئة DATABASE_URL إلزامي في بيئة الإنتاج.');
  }
  return 'postgresql://localhost:5432/nuzum_cloud_erp';
}

function resolveSslConfig(url: string) {
  if (process.env.NODE_ENV === 'production' && process.env.DATABASE_SSL === 'false') {
    throw new Error('CONFIG_ERROR: تعطيل التحقق من شهادة قاعدة البيانات غير مسموح في الإنتاج.');
  }
  if (process.env.DATABASE_SSL === 'false') return false;
  if (process.env.DATABASE_SSL === 'true') return { rejectUnauthorized: true };
  if (url.includes('sslmode=require') || url.includes('ssl=true') || url.includes('sslmode=no-verify')) {
    return { rejectUnauthorized: true };
  }
  const isCloudHost = /render\.com|supabase\.(co|net)|railway\.app|neon\.tech|amazonaws\.com|azure\.com|aivencloud\.com/i.test(url);
  if (isCloudHost) {
    return { rejectUnauthorized: true };
  }
  return undefined;
}

const dbUrl = resolveDatabaseUrl();
const migrationDbUrl = process.env.MIGRATION_DATABASE_URL || process.env.DATABASE_URL_UNPOOLED || dbUrl;

export const pool = new Pool({
  connectionString: dbUrl,
  ssl: resolveSslConfig(dbUrl),
  max: Number(process.env.DB_POOL_MAX || 75),
  min: 0, // Allows Neon serverless compute to scale down to zero when idle
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 30000,
  keepAlive: true,
  keepAliveInitialDelayMillis: 10000
});

pool.on('connect', (client) => {
  client.on('error', (err: any) => {
    console.warn('[DATABASE CLIENT SOCKET RESET]', err?.message || err);
  });
});

pool.on('error', (err) => {
  console.error('[DATABASE POOL ERROR]', err.message);
});

export const migrationPool = new Pool({
  connectionString: migrationDbUrl,
  ssl: resolveSslConfig(migrationDbUrl),
  max: Number(process.env.MIGRATION_DB_POOL_MAX || 3),
  idleTimeoutMillis: 60000,
  connectionTimeoutMillis: 25000,
  keepAlive: true,
  keepAliveInitialDelayMillis: 10000
});

migrationPool.on('connect', (client) => {
  client.on('error', (err: any) => {
    console.warn('[MIGRATION CLIENT SOCKET RESET]', err?.message || err);
  });
});

migrationPool.on('error', (err) => {
  console.error('[MIGRATION POOL ERROR]', err.message);
});

export async function connectPoolClient(retries = 3): Promise<PoolClient> {
  let lastErr: any = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await pool.connect();
    } catch (err: any) {
      lastErr = err;
      const msg = String(err?.message || '').toLowerCase();
      const isTransient =
        err?.code === 'ECONNRESET' ||
        err?.code === 'ETIMEDOUT' ||
        err?.code === 'ECONNREFUSED' ||
        msg.includes('connection terminated') ||
        msg.includes('connection timeout') ||
        msg.includes('econnreset');
      if (!isTransient || attempt === retries) {
        throw err;
      }
      await new Promise((r) => setTimeout(r, 150 * (attempt + 1)));
    }
  }
  throw lastErr;
}

/**
 * تنفيذ عملية أو معاملة محاسبية داخل سياق شركة محدد (PostgreSQL Row-Level Security - RLS)
 * يقوم بتفعيل `SET LOCAL app.current_company_id = companyId` تلقائياً لمنع أي تسريب بيانات بين الشركات
 */
export async function withTenantTransaction<T>(
  companyId: string,
  callback: (client: PoolClient) => Promise<T>
): Promise<T> {
  if (!companyId) {
    throw new Error('TENANT_ISOLATION_ERROR: لا يمكن فتح اتصال بقاعدة البيانات بدون معرف الشركة (companyId).');
  }
  const client = await connectPoolClient(1);
  let connectionBroken = false;
  try {
    await client.query('BEGIN');
    await client.query(`SELECT set_config('app.current_company_id', $1, true)`, [companyId]);
    const result = await callback(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      connectionBroken = true;
    }
    throw err;
  } finally {
    client.release(connectionBroken);
  }
}

/**
 * استعلام قراءة معزول بشركة محددة (يفعّل RLS قبل تنفيذ الاستعلام)
 */
export async function queryWithTenant(
  companyId: string,
  sql: string,
  params: any[] = []
): Promise<QueryResult> {
  assertParameterizedSql(sql, params);
  return withTenantTransaction(companyId, async (client) => {
    return client.query(sql, params);
  });
}

export interface AuditParams {
  companyId: string;
  branchId?: string | null;
  userId?: string | null;
  userName?: string;
  roleName?: string;
  actionType: string;
  moduleName?: string;
  entityReference?: string;
  details: string | Record<string, unknown>;
  ipAddress?: string;
}

export async function writeAuditLog(
  clientOrCompany: PoolClient | Pool | string,
  paramsOrUserId: AuditParams | string,
  legacyActionType?: string,
  legacyDetails?: string
) {
  const isCompanyString = typeof clientOrCompany === 'string';
  const isParamsObject = typeof paramsOrUserId === 'object' && paramsOrUserId !== null;
  const params: AuditParams = isParamsObject
    ? (paramsOrUserId as AuditParams)
    : {
        companyId: isCompanyString ? clientOrCompany : '',
        userId: typeof paramsOrUserId === 'string' ? paramsOrUserId : undefined,
        actionType: legacyActionType || 'UNKNOWN',
        moduleName: 'SYSTEM',
        userName: 'SYSTEM',
        roleName: 'SYSTEM',
        details: legacyDetails || ''
      };

  const rawUserId = params.userId as any;
  const cleanUserId = (typeof rawUserId === 'string' && rawUserId.length === 36) ? rawUserId : null;
  const targetCompanyId = params.companyId || (isCompanyString ? clientOrCompany : null);

  const insertSql = `INSERT INTO audit_logs
     (company_id, branch_id, user_id, user_name, role_name, action_type, module_name, entity_reference, details, ip_address)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`;
  const values = [
    targetCompanyId,
    params.branchId || null,
    cleanUserId,
    params.userName || 'SYSTEM',
    params.roleName || 'SYSTEM',
    params.actionType,
    params.moduleName || 'SYSTEM',
    params.entityReference || null,
    typeof params.details === 'string' ? params.details : JSON.stringify(params.details),
    params.ipAddress || '127.0.0.1'
  ];

  try {
    if (isCompanyString || clientOrCompany === pool || !clientOrCompany) {
      if (targetCompanyId) {
        await queryWithTenant(targetCompanyId, insertSql, values);
      } else {
        await pool.query(insertSql, values);
      }
    } else {
      await (clientOrCompany as PoolClient).query(insertSql, values);
    }
  } catch (err: any) {
    console.error('[AUDIT LOG ERROR]', err.message);
  }
}

let registeredTenantCacheInvalidator: any = null;

export function registerTenantCacheInvalidator(fn: any): void {
  registeredTenantCacheInvalidator = typeof fn === 'function' ? fn : null;
}

export function invalidateTenantCache(companyId?: string): void {
  if (registeredTenantCacheInvalidator) {
    registeredTenantCacheInvalidator(companyId);
  }
}
