#!/usr/bin/env node
'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { Pool } = require(require.resolve('pg', {
  paths: [path.resolve(__dirname, '../backend')]
}));

const projectRoot = path.resolve(__dirname, '..');
const databaseDir = path.join(projectRoot, 'database');
const manifest = JSON.parse(fs.readFileSync(path.join(databaseDir, 'migrations.json'), 'utf8'));
const expectedMigrations = manifest.migrations.filter((filename) =>
  !(process.env.NODE_ENV === 'production' &&
    process.env.NUZUM_DEMO_SEED !== 'true' &&
    filename === '02_seed.sql')
);
const databaseUrl = process.env.MIGRATION_DATABASE_URL || process.env.DATABASE_URL;

if (!databaseUrl) {
  throw new Error('MIGRATION_DATABASE_URL or DATABASE_URL is required to verify migration idempotency.');
}

const pool = new Pool({ connectionString: databaseUrl, max: 1, connectionTimeoutMillis: 5000 });

async function readMigrationLedger() {
  const result = await pool.query(
    `SELECT filename, checksum_sha256, applied_at::text AS applied_at, execution_ms
     FROM schema_migrations
     ORDER BY filename`
  );
  const filenames = result.rows.map((row) => row.filename);
  assert.equal(new Set(filenames).size, filenames.length, 'Migration ledger contains duplicate filenames.');
  assert.deepEqual(
    filenames,
    [...expectedMigrations].sort(),
    'Migration ledger does not contain exactly the expected migration files.'
  );
  return result.rows;
}

async function main() {
  const before = await readMigrationLedger();
  const npmCommand = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const rerun = spawnSync(npmCommand, ['run', 'migrate'], {
    cwd: projectRoot,
    env: process.env,
    encoding: 'utf8',
    shell: true
  });
  if (rerun.stdout) process.stdout.write(rerun.stdout);
  if (rerun.stderr) process.stderr.write(rerun.stderr);
  if (rerun.error) throw rerun.error;
  if (rerun.status !== 0) {
    throw new Error(`Migration re-run exited with status ${rerun.status}.`);
  }
  assert.match(
    rerun.stdout,
    /\[MIGRATOR\] Successfully applied 0 SQL migrations \(\d+ already up-to-date\)\./,
    'Migration re-run must apply zero additional migrations.'
  );

  const after = await readMigrationLedger();
  assert.equal(after.length, before.length, 'Migration re-run added or removed ledger records.');
  assert.deepEqual(after, before, 'Migration re-run changed the existing migration ledger.');
  console.log(`[OK] Re-running migrations left all ${after.length} ledger records unchanged; no duplicates or additional migrations.`);
}

main()
  .catch((error) => {
    console.error('[MIGRATION IDEMPOTENCY ERROR]', error.message);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
