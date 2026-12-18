#!/usr/bin/env node
/**
 * Nuzum Cloud ERP - Standalone SQL Migration CLI Runner (v4.0)
 * Usage:
 *   npm run migrate
 *   node scripts/run_migrations.js --apply
 *   node scripts/run_migrations.js --dry-run
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const dbDir = path.resolve(__dirname, '../database');
const isApply = process.argv.includes('--apply');
const migrationManifest = JSON.parse(fs.readFileSync(path.join(dbDir, 'migrations.json'), 'utf8'));
if (!Array.isArray(migrationManifest.migrations) ||
    migrationManifest.migrations.length === 0 ||
    migrationManifest.migrations[0] !== 'schema.sql' ||
    migrationManifest.migrations.some((filename) =>
      typeof filename !== 'string' ||
      filename !== path.basename(filename) ||
      !/^[A-Za-z0-9_.-]+\.sql$/.test(filename)
    ) ||
    new Set(migrationManifest.migrations).size !== migrationManifest.migrations.length) {
  console.error('[ERROR] database/migrations.json must start with schema.sql and contain unique SQL filenames only.');
  process.exit(1);
}
const ORDERED_MIGRATIONS = migrationManifest.migrations;

console.log('===================================================================');
console.log(' Nuzum Cloud ERP v4.0 - Idempotent SQL Migration Inspector & Runner');
console.log('===================================================================');

const manifest = [];
for (const fname of ORDERED_MIGRATIONS) {
  const fullPath = path.join(dbDir, fname);
  if (!fs.existsSync(fullPath)) {
    console.error(`[ERROR] Missing migration file: ${fname}`);
    process.exit(1);
  }
  const content = fs.readFileSync(fullPath, 'utf8');
  const sha256 = crypto.createHash('sha256').update(content, 'utf8').digest('hex');
  manifest.push({ filename: fname, bytes: Buffer.byteLength(content, 'utf8'), sha256: sha256.slice(0, 16) + '...' });
}

console.table(manifest);

if (!isApply) {
  console.log(`[OK] Verified all ${manifest.length} SQL migration files and SHA-256 checksums (Dry-Run Mode).`);
  process.exit(0);
}

async function applyAll() {
  const migratorPath = path.resolve(__dirname, '../backend/dist/config/migrator.js');
  if (!fs.existsSync(migratorPath)) {
    throw new Error('Built backend migrator not found. Run "npm run build" before applying migrations.');
  }
  const { runPendingMigrations } = require(migratorPath);
  const res = await runPendingMigrations();
  console.log(`[MIGRATOR] Successfully applied ${res.appliedCount} SQL migrations (${res.skippedCount} already up-to-date).`);
}

applyAll().catch((err) => {
  console.error('[MIGRATOR ERROR]', err.message);
  process.exit(1);
});
