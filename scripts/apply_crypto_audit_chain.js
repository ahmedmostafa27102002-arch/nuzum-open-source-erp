const { Pool } = require('pg');
const fs = require('fs');
const path = require('path');

// Load environment
const envCandidates = [
  path.resolve(__dirname, '../.env.local'),
  path.resolve(__dirname, '../backend/.env.local'),
  path.resolve(__dirname, '../.env'),
];
for (const envPath of envCandidates) {
  if (fs.existsSync(envPath)) {
    const envContent = fs.readFileSync(envPath, 'utf8');
    envContent.split('\n').forEach((line) => {
      const match = line.match(/^\s*([\w.-]+)\s*=\s*(.*)?\s*$/);
      if (match) {
        let val = (match[2] || '').trim();
        if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
          val = val.slice(1, -1);
        }
        process.env[match[1]] = val;
      }
    });
  }
}

async function run() {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  pool.on('error', (err) => console.warn('[POOL ERROR]', err.message));

  console.log('>>> Applying Migration 71: Cryptographic Hash Chaining for audit_logs...');
  const sql = fs.readFileSync(path.resolve(__dirname, '../database/71_audit_logs_cryptographic_hash_chain.sql'), 'utf8');
  await pool.query(sql);
  console.log('[OK] Migration 71 SQL executed successfully.');

  console.log('>>> Running server-side PL/pgSQL block for high-speed sequential SHA-256 backfill...');
  await pool.query(`
    DO $$
    DECLARE
      rec RECORD;
      last_hash VARCHAR(64) := '0000000000000000000000000000000000000000000000000000000000000000';
      curr_row_hash VARCHAR(64);
    BEGIN
      ALTER TABLE audit_logs DISABLE TRIGGER trg_audit_logs_immutable;
      ALTER TABLE audit_logs DISABLE TRIGGER trg_audit_logs_hash_chain;

      -- Check if any row already has a row_hash to continue chain
      SELECT row_hash INTO last_hash FROM audit_logs WHERE row_hash IS NOT NULL ORDER BY id DESC LIMIT 1;
      IF last_hash IS NULL THEN
        last_hash := '0000000000000000000000000000000000000000000000000000000000000000';
      END IF;

      FOR rec IN (
        SELECT id, company_id, user_id, action_type, module_name, details, created_at 
        FROM audit_logs 
        WHERE row_hash IS NULL 
        ORDER BY id ASC
      ) LOOP
        curr_row_hash := encode(digest(
          last_hash || '|' ||
          COALESCE(rec.company_id::text, '') || '|' ||
          COALESCE(rec.user_id::text, '') || '|' ||
          COALESCE(rec.action_type, '') || '|' ||
          COALESCE(rec.module_name, '') || '|' ||
          COALESCE(rec.details::text, '') || '|' ||
          COALESCE(rec.created_at::text, '')
        , 'sha256'), 'hex');

        UPDATE audit_logs 
        SET prev_hash = last_hash, row_hash = curr_row_hash 
        WHERE id = rec.id;

        last_hash := curr_row_hash;
      END LOOP;

      ALTER TABLE audit_logs ENABLE TRIGGER trg_audit_logs_immutable;
      ALTER TABLE audit_logs ENABLE TRIGGER trg_audit_logs_hash_chain;
    END $$;
  `);

  console.log('[OK] Server-side backfill finished successfully!');

  // Check remaining unhashed rows
  const remaining = await pool.query('SELECT COUNT(*) as unhashed_count FROM audit_logs WHERE row_hash IS NULL;');
  console.log('Unhashed rows remaining:', remaining.rows[0].unhashed_count);

  // Check recent 5 rows with hashes
  const sample = await pool.query(`
    SELECT id, action_type, prev_hash, row_hash, created_at
    FROM audit_logs
    ORDER BY id DESC
    LIMIT 5;
  `);
  console.log('Recent 5 audit records with cryptographic SHA-256 chain:');
  console.table(sample.rows);

  await pool.end();
}

run().catch((err) => {
  console.error('[FATAL]', err);
  process.exit(1);
});
