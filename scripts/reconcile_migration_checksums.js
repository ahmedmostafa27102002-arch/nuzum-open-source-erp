#!/usr/bin/env node
'use strict';

/**
 * Reconcile Migration Checksums to Canonical LF SHA-256
 *
 * Updates schema_migrations table in PostgreSQL to ensure all records
 * use the canonical LF sha256 hash matching Git and Linux/Vercel environments.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Pool } = require(require.resolve('pg', {
  paths: [path.resolve(__dirname, '../backend')]
}));

// Load database URL from environment or .env.local
let dbUrl = process.env.DATABASE_URL;
const envLocalPath = path.resolve(__dirname, '../.env.local');
if (!dbUrl && fs.existsSync(envLocalPath)) {
  const content = fs.readFileSync(envLocalPath, 'utf8');
  for (const line of content.split(/\r?\n/)) {
    const m = line.match(/^\s*DATABASE_URL\s*=\s*["']?(.*?)["']?\s*$/);
    if (m) {
      dbUrl = m[1];
      break;
    }
  }
}

if (!dbUrl) {
  console.error('[ERROR] DATABASE_URL not found in environment or .env.local');
  process.exit(1);
}

const pool = new Pool({
  connectionString: dbUrl,
  ssl: dbUrl.includes('neon.tech') || dbUrl.includes('sslmode=require') ? { rejectUnauthorized: true } : undefined
});

async function reconcile() {
  const dbDir = path.resolve(__dirname, '../database');
  const manifest = JSON.parse(fs.readFileSync(path.join(dbDir, 'migrations.json'), 'utf8'));

  console.log('===================================================================');
  console.log(' Nuzum Cloud ERP - Reconciling Migration Checksums to Canonical LF');
  console.log('===================================================================');

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    let updatedCount = 0;
    for (const filename of manifest.migrations) {
      const fullPath = path.join(dbDir, filename);
      if (!fs.existsSync(fullPath)) continue;

      const content = fs.readFileSync(fullPath, 'utf8');
      const canonicalLfHash = crypto.createHash('sha256').update(content.replace(/\r\n/g, '\n'), 'utf8').digest('hex');

      const existing = await client.query('SELECT checksum_sha256 FROM schema_migrations WHERE filename = $1', [filename]);
      if (existing.rowCount > 0) {
        const currentHash = existing.rows[0].checksum_sha256;
        if (currentHash !== canonicalLfHash) {
          await client.query(
            'UPDATE schema_migrations SET checksum_sha256 = $1 WHERE filename = $2',
            [canonicalLfHash, filename]
          );
          console.log(`[UPDATED] ${filename}: ${currentHash.slice(0, 12)}... -> ${canonicalLfHash.slice(0, 12)}... (LF Normalized)`);
          updatedCount++;
        } else {
          console.log(`[ALREADY LF] ${filename}: ${canonicalLfHash.slice(0, 12)}...`);
        }
      }
    }

    await client.query('COMMIT');
    console.log('===================================================================');
    console.log(`[SUCCESS] Reconciled ${updatedCount} migration checksums to canonical LF in PostgreSQL.`);
    console.log('===================================================================');
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('[ERROR]', err);
    process.exit(1);
  } finally {
    client.release();
    await pool.end();
  }
}

reconcile();
