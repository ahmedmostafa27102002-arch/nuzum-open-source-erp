/**
 * ==============================================================================
 * Nuzum Cloud ERP - Automated Backup & Tenant Recovery Engine
 * محرك النسخ الاحتياطي السحابي واسترداد بيانات الشركات والمستأجرين
 * ==============================================================================
 * Features:
 * 1. Multi-tenant selective data snapshot (Per-Company JSON export).
 * 2. Full database summary and metadata validation.
 * 3. SHA-256 integrity verification.
 * 4. Zero vendor lock-in export for clients.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const dns = require('dns');
if (dns.setDefaultResultOrder) {
  dns.setDefaultResultOrder('ipv4first');
}
const { Pool } = require('pg');

// 1. Load environment variables
function loadEnv() {
  const candidates = [
    path.resolve(process.cwd(), '.env.local'),
    path.resolve(process.cwd(), '.env'),
    path.resolve(__dirname, '../.env.local'),
    path.resolve(__dirname, '../.env')
  ];
  for (const envPath of candidates) {
    if (!fs.existsSync(envPath)) continue;
    const contents = fs.readFileSync(envPath, 'utf8');
    for (const line of contents.split(/\r?\n/)) {
      const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
      if (!match || process.env[match[1]] !== undefined) continue;
      let val = match[2];
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      } else {
        val = val.replace(/\s+#.*$/, '').trim();
      }
      process.env[match[1]] = val;
    }
  }
}

loadEnv();

const dbUrl = process.env.DATABASE_URL || 'postgres://postgres:postgres@127.0.0.1:5432/nuzum_client_v4';
function resolveSslConfig(url) {
  if (process.env.NODE_ENV === 'production' && process.env.DATABASE_SSL === 'false') {
    throw new Error('CONFIG_ERROR: disabling database certificate verification is not allowed in production.');
  }
  if (process.env.DATABASE_SSL === 'false') return false;
  if (process.env.DATABASE_SSL === 'true') return { rejectUnauthorized: true };
  if (
    url.includes('sslmode=require') ||
    url.includes('ssl=true') ||
    url.includes('sslmode=no-verify')
  ) {
    return { rejectUnauthorized: true };
  }
  const isCloudHost = /render\.com|supabase\.(co|net)|railway\.app|neon\.tech|amazonaws\.com|azure\.com|aivencloud\.com/i.test(url);
  return isCloudHost ? { rejectUnauthorized: true } : undefined;
}

const pool = new Pool({
  connectionString: dbUrl,
  ssl: resolveSslConfig(dbUrl)
});

const BACKUP_DIR = path.resolve(__dirname, '../backups');
if (!fs.existsSync(BACKUP_DIR)) {
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
}

// 2. Core Tenant Tables
const TENANT_TABLES = [
  'companies',
  'branches',
  'users',
  'products',
  'partners',
  'sales_invoices',
  'sales_invoice_items',
  'purchasing_orders',
  'purchasing_order_items',
  'accounts',
  'journal_entries',
  'journal_entry_lines',
  'inventory_movements',
  'employees'
];

async function backupTenant(companyId) {
  if (!companyId) {
    throw new Error('companyId is required for tenant backup (e.g. 00000004, 00000011).');
  }

  console.log(`[Backup Engine] Starting snapshot for tenant [${companyId}]...`);
  const client = await pool.connect();

  try {
    // 1. Resolve Company identifier (UUID or company_number)
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(companyId));
    const compCheckQuery = isUuid
      ? `SELECT id, company_number, name_ar FROM companies WHERE id = $1`
      : `SELECT id, company_number, name_ar FROM companies WHERE company_number = $1`;
    const compCheckRes = await client.query(compCheckQuery, [String(companyId)]);

    if (compCheckRes.rows.length === 0) {
      throw new Error(`Company not found with identifier [${companyId}].`);
    }

    const companyRow = compCheckRes.rows[0];
    const realUuid = companyRow.id;
    const realNumber = companyRow.company_number;
    const companyName = companyRow.name_ar;

    console.log(`   Found Company: ${companyName} (No: ${realNumber}, UUID: ${realUuid})`);

    const snapshot = {
      metadata: {
        engine: 'Nuzum Cloud ERP Backup Manager v4.0',
        timestamp: new Date().toISOString(),
        companyNumber: realNumber,
        companyUuid: realUuid,
        companyNameAr: companyName,
        tablesBackedUp: []
      },
      tables: {}
    };

    for (const table of TENANT_TABLES) {
      try {
        let query;
        let params;
        if (table === 'companies') {
          query = `SELECT * FROM companies WHERE id = $1`;
          params = [realUuid];
        } else {
          // Check if column exists
          const colCheck = await client.query(
            `SELECT column_name FROM information_schema.columns WHERE table_name = $1 AND column_name = 'company_id'`,
            [table]
          );
          if (colCheck.rows.length > 0) {
            query = `SELECT * FROM "${table}" WHERE company_id = $1`;
            params = [realUuid];
          } else {
            continue;
          }
        }

        const res = await client.query(query, params);
        snapshot.tables[table] = res.rows;
        snapshot.metadata.tablesBackedUp.push({
          tableName: table,
          recordCount: res.rows.length
        });
        console.log(`   ✓ ${table.padEnd(25)} : ${res.rows.length} records`);
      } catch (tableErr) {
        // Table might not exist yet, skip gracefully
        console.warn(`   ⚠️ ${table.padEnd(25)} : skipped (${tableErr.message})`);
      }
    }

    const jsonStr = JSON.stringify(snapshot, null, 2);
    const hash = crypto.createHash('sha256').update(jsonStr).digest('hex');
    snapshot.metadata.sha256 = hash;

    const fileName = `backup_tenant_${realNumber}_${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
    const outPath = path.join(BACKUP_DIR, fileName);
    fs.writeFileSync(outPath, JSON.stringify(snapshot, null, 2), 'utf8');

    console.log(`\n[Backup Engine] Success! Snapshot written to:\n   ${outPath}`);
    console.log(`   Integrity SHA-256: ${hash}`);
    return { outPath, hash, companyNumber: realNumber, recordCount: snapshot.metadata.tablesBackedUp.reduce((s, t) => s + t.recordCount, 0) };
  } finally {
    client.release();
  }
}

/**
 * 2. Rolling Retention Cleaner
 * Keeps the most recent N backups for a tenant and removes older files
 */
function cleanupOldBackups(companyNumber, retainCount = 30) {
  if (!fs.existsSync(BACKUP_DIR)) return [];
  const prefix = `backup_tenant_${companyNumber}_`;
  const files = fs.readdirSync(BACKUP_DIR)
    .filter(f => f.startsWith(prefix) && f.endsWith('.json'))
    .sort()
    .reverse();

  const toDelete = files.slice(retainCount);
  for (const f of toDelete) {
    try {
      fs.unlinkSync(path.join(BACKUP_DIR, f));
      console.log(`   [Retention] Purged aged backup: ${f}`);
    } catch (err) {
      console.warn(`   [Retention] Failed to delete aged file ${f}: ${err.message}`);
    }
  }
  return toDelete;
}

/**
 * 3. Backup All Active Tenants
 */
async function backupAllTenants(retainCount = 30) {
  console.log(`\n==============================================================================`);
  console.log(`[Backup Engine] Starting Global Multi-Tenant Nightly Backup Pipeline`);
  console.log(`==============================================================================`);
  
  const client = await pool.connect();
  let companies = [];
  try {
    const res = await client.query(`SELECT id, company_number, name_ar FROM companies ORDER BY company_number ASC`);
    companies = res.rows;
  } finally {
    client.release();
  }

  console.log(`[Backup Engine] Discovered ${companies.length} active tenant companies in PostgreSQL.`);
  const results = [];

  for (const comp of companies) {
    console.log(`\n--- Backing up [${comp.company_number}] ${comp.name_ar} ---`);
    try {
      const res = await backupTenant(comp.company_number);
      cleanupOldBackups(comp.company_number, retainCount);
      results.push({ ...res, success: true, nameAr: comp.name_ar });
    } catch (err) {
      console.error(`❌ [Backup Failed] Tenant [${comp.company_number}] ${comp.name_ar}: ${err.message}`);
      results.push({ companyNumber: comp.company_number, nameAr: comp.name_ar, success: false, error: err.message });
    }
  }

  console.log(`\n==============================================================================`);
  console.log(`[Backup Engine Summary] Pipeline Finished:`);
  console.table(results.map(r => ({
    'Company No': r.companyNumber,
    'Name': r.nameAr,
    'Status': r.success ? '✅ OK' : '❌ FAIL',
    'Records': r.recordCount ?? 0,
    'File': r.outPath ? path.basename(r.outPath) : (r.error || 'N/A')
  })));
  console.log(`==============================================================================\n`);

  return results;
}

async function verifyBackup(filePath) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`Backup file not found: ${filePath}`);
  }
  const raw = fs.readFileSync(filePath, 'utf8');
  const data = JSON.parse(raw);
  const recordedHash = data.metadata.sha256;
  
  delete data.metadata.sha256;
  const computedHash = crypto.createHash('sha256').update(JSON.stringify(data, null, 2)).digest('hex');
  
  const valid = recordedHash === computedHash;
  console.log(`[Verify] File: ${path.basename(filePath)}`);
  console.log(`   Tenant Number: ${data.metadata.companyNumber || data.metadata.companyId}`);
  console.log(`   Company Name: ${data.metadata.companyNameAr || 'N/A'}`);
  console.log(`   Timestamp: ${data.metadata.timestamp}`);
  console.log(`   Valid Checksum: ${valid ? '✅ PASSED' : '❌ FAILED'}`);
  return valid;
}

// CLI Argument Handler
async function main() {
  const args = process.argv.slice(2);
  const actionArg = args.find(a => a.startsWith('--action='));
  const companyArg = args.find(a => a.startsWith('--company='));

  const action = actionArg ? actionArg.split('=')[1] : 'backup-tenant';
  const companyId = companyArg ? companyArg.split('=')[1] : 'ALL';

  try {
    if (action === 'backup-tenant') {
      if (companyId.toUpperCase() === 'ALL') {
        await backupAllTenants();
      } else {
        await backupTenant(companyId);
        cleanupOldBackups(companyId);
      }
    } else if (action === 'verify') {
      const fileArg = args.find(a => a.startsWith('--file='));
      if (!fileArg) throw new Error('--file=<path> is required for verify action');
      await verifyBackup(fileArg.split('=')[1]);
    } else {
      console.log(`Usage: node scripts/backup_restore_manager.js --action=[backup-tenant|verify] --company=[<ID>|ALL]`);
    }
  } catch (err) {
    console.error(`[Error]`, err);
    process.exit(1);
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  main();
}

module.exports = { backupTenant, backupAllTenants, cleanupOldBackups, verifyBackup };
