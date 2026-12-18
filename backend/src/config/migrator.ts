import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { Request, Response } from 'express';
import { migrationPool } from './db';

export interface MigrationFileStatus {
  filename: string;
  checksumSha256: string;
  status: 'APPLIED' | 'PENDING' | 'CHECKSUM_DRIFT';
  appliedAt: string | null;
  executionMs: number | null;
}

function getOrderedMigrations(dbDir: string): string[] {
  const manifestPath = path.join(dbDir, 'migrations.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const migrationNames: unknown[] = Array.isArray(manifest.migrations) ? manifest.migrations : [];
  if (migrationNames.length === 0 ||
      migrationNames[0] !== 'schema.sql' ||
      migrationNames.some((filename) =>
        typeof filename !== 'string' ||
        filename !== path.basename(filename) ||
        !/^[A-Za-z0-9_.-]+\.sql$/.test(filename)
      ) ||
      new Set(migrationNames).size !== migrationNames.length) {
    throw new Error('MIGRATION_MANIFEST_INVALID: migrations.json must start with schema.sql and contain unique SQL filenames only.');
  }
  const validMigrationNames = migrationNames.filter((filename) => typeof filename === 'string') as string[];
  for (const filename of validMigrationNames) {
    if (!fs.existsSync(path.join(dbDir, filename))) {
      throw new Error('MIGRATION_FILE_MISSING: ' + filename);
    }
  }
  if (process.env.NODE_ENV === 'production' && process.env.NUZUM_DEMO_SEED !== 'true') {
    return validMigrationNames.filter((filename) => filename !== '02_seed.sql');
  }
  return validMigrationNames;
}

export function resolveDatabaseDir(): string {
  const candidates = [
    process.env.DATABASE_DIR,
    path.resolve(process.cwd(), '../database'),
    path.resolve(process.cwd(), 'database'),
    path.resolve(__dirname, '../../../database'),
    '/database',
  ].filter(Boolean) as string[];
  for (const dir of candidates) {
    if (fs.existsSync(dir)) return dir;
  }
  return candidates[0];
}

export function computeFileSha256(filePath: string): string {
  const content = fs.readFileSync(filePath, 'utf8');
  // Canonical LF normalization ensures identical checksums across Windows, Linux, and Vercel
  const normalized = content.replace(/\r\n/g, '\n');
  return crypto.createHash('sha256').update(normalized, 'utf8').digest('hex');
}

export function computeFileCrlfSha256(filePath: string): string {
  const content = fs.readFileSync(filePath, 'utf8');
  const normalized = content.replace(/\r\n/g, '\n').replace(/\n/g, '\r\n');
  return crypto.createHash('sha256').update(normalized, 'utf8').digest('hex');
}

export async function ensureMigrationTable(): Promise<void> {
  await migrationPool.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      filename VARCHAR(255) PRIMARY KEY,
      checksum_sha256 VARCHAR(64) NOT NULL,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      execution_ms INT NOT NULL DEFAULT 0
    );
  `);
}

export async function inspectMigrations(): Promise<MigrationFileStatus[]> {
  const dbDir = resolveDatabaseDir();
  let appliedMap = new Map<string, { checksum: string; appliedAt: string; executionMs: number }>();

  try {
    await ensureMigrationTable();
    const res = await migrationPool.query(
      `SELECT filename, checksum_sha256, applied_at, execution_ms FROM schema_migrations ORDER BY filename ASC`
    );
    for (const row of res.rows) {
      appliedMap.set(row.filename, {
        checksum: row.checksum_sha256,
        appliedAt: new Date(row.applied_at).toISOString(),
        executionMs: Number(row.execution_ms || 0),
      });
    }
  } catch (err) {
    if (process.env.NODE_ENV === 'production') throw err;
    // In development only, allow the migration panel to show local file state without a database.
  }

  const results: MigrationFileStatus[] = [];
  for (const fname of getOrderedMigrations(dbDir)) {
    const fullPath = path.join(dbDir, fname);
    const sha256 = computeFileSha256(fullPath);
    const crlfSha256 = computeFileCrlfSha256(fullPath);
    const rec = appliedMap.get(fname);
    if (!rec) {
      results.push({
        filename: fname,
        checksumSha256: sha256,
        status: 'PENDING',
        appliedAt: null,
        executionMs: null,
      });
    } else if (rec.checksum !== sha256 && rec.checksum !== crlfSha256) {
      results.push({
        filename: fname,
        checksumSha256: sha256,
        status: 'CHECKSUM_DRIFT',
        appliedAt: rec.appliedAt,
        executionMs: rec.executionMs,
      });
    } else {
      results.push({
        filename: fname,
        checksumSha256: sha256,
        status: 'APPLIED',
        appliedAt: rec.appliedAt,
        executionMs: rec.executionMs,
      });
    }
  }
  return results;
}

export async function runPendingMigrations(): Promise<{
  appliedCount: number;
  skippedCount: number;
  migrations: MigrationFileStatus[];
}> {
  const dbDir = resolveDatabaseDir();
  await ensureMigrationTable();
  const currentStatuses = await inspectMigrations();
  let appliedCount = 0;
  let skippedCount = 0;

  const drifted = currentStatuses.filter((item) => item.status === 'CHECKSUM_DRIFT');
  if (drifted.length > 0) {
    throw new Error('MIGRATION_CHECKSUM_DRIFT: ' + drifted.map((item) => item.filename).join(', '));
  }

  const baseline = await migrationPool.query(
    `SELECT to_regclass('public.companies') AS companies_table,
            (SELECT COUNT(*)::int FROM schema_migrations) AS recorded_count`
  );
  if (baseline.rows[0]?.companies_table && Number(baseline.rows[0]?.recorded_count || 0) === 0) {
    throw new Error('MIGRATION_BASELINE_REQUIRED: Existing schema has no migration ledger; baseline it before applying migrations.');
  }

  for (const item of currentStatuses) {
    if (item.status === 'APPLIED') {
      skippedCount++;
      continue;
    }
    const fullPath = path.join(dbDir, item.filename);
    const sqlContent = fs.readFileSync(fullPath, 'utf8');
    const startMs = Date.now();
    const client = await migrationPool.connect();
    let connectionBroken = false;
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [item.filename]);
      const latest = await client.query(
        `SELECT checksum_sha256 FROM schema_migrations WHERE filename = $1`,
        [item.filename]
      );
      if ((latest.rowCount ?? 0) > 0) {
        if (latest.rows[0].checksum_sha256 !== item.checksumSha256 && latest.rows[0].checksum_sha256 !== computeFileCrlfSha256(fullPath)) {
          throw new Error('MIGRATION_CHECKSUM_DRIFT: ' + item.filename);
        }
        await client.query('COMMIT');
        skippedCount++;
        continue;
      }
      await client.query(sqlContent);
      const elapsed = Date.now() - startMs;
      await client.query(
        `INSERT INTO schema_migrations (filename, checksum_sha256, applied_at, execution_ms)
         VALUES ($1, $2, NOW(), $3)
         ON CONFLICT (filename)
         DO UPDATE SET checksum_sha256 = EXCLUDED.checksum_sha256,
                       applied_at = NOW(),
                       execution_ms = EXCLUDED.execution_ms`,
        [item.filename, item.checksumSha256, elapsed]
      );
      await client.query('COMMIT');
      appliedCount++;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {
        connectionBroken = true;
      });
      throw err;
    } finally {
      client.release(connectionBroken);
    }
  }

  if (process.env.NODE_ENV === 'production') {
    const appPassword = process.env.APP_DB_PASSWORD || '';
    if (appPassword.length < 32) {
      throw new Error('CONFIG_ERROR: APP_DB_PASSWORD must be at least 32 characters in production.');
    }
    const roleRes = await migrationPool.query(`SELECT 1 FROM pg_roles WHERE rolname = 'nuzum_app'`);
    if (roleRes.rowCount === 0) {
      throw new Error('CONFIG_ERROR: Migration did not create the restricted nuzum_app database role.');
    }
    const alterRole = await migrationPool.query(
      `SELECT format('ALTER ROLE nuzum_app WITH LOGIN PASSWORD %L', $1::text) AS statement`,
      [appPassword]
    );
    await migrationPool.query(alterRole.rows[0].statement);
  }

  const updated = await inspectMigrations();
  return { appliedCount, skippedCount, migrations: updated };
}

export async function getSystemMigrationsEndpoint(_req: Request, res: Response) {
  try {
    const migrations = await inspectMigrations();
    const appliedCount = migrations.filter((m) => m.status === 'APPLIED').length;
    const pendingCount = migrations.filter((m) => m.status === 'PENDING').length;
    const driftCount = migrations.filter((m) => m.status === 'CHECKSUM_DRIFT').length;
    res.json({
      engine: 'Nuzum Idempotent SQL Migrator v3.4',
      totalFiles: migrations.length,
      appliedCount,
      pendingCount,
      driftCount,
      migrations,
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message, message: err.message });
  }
}
