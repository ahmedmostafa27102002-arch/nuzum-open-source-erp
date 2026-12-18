#!/usr/bin/env node
'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');
const { Pool } = require(require.resolve('pg', {
  paths: [path.resolve(__dirname, '../backend')]
}));

const databaseUrl = process.env.DATABASE_URL || process.env.MIGRATION_DATABASE_URL;
if (!databaseUrl) {
  throw new Error('DATABASE_URL or MIGRATION_DATABASE_URL is required to verify database invariants.');
}

const companyA = '11111111-1111-1111-1111-111111111111';
const testCompanyB = 'aaaaaaaa-aaaa-4aaa-8aaa-' + crypto.randomBytes(6).toString('hex');
const testBranchB = 'bbbbbbbb-bbbb-4bbb-8bbb-' + crypto.randomBytes(6).toString('hex');
const testAccountB1 = 'cccccccc-cccc-4ccc-8ccc-' + crypto.randomBytes(6).toString('hex');
const testAccountB2 = 'dddddddd-dddd-4ddd-8ddd-' + crypto.randomBytes(6).toString('hex');
const testJournalB = 'eeeeeeee-eeee-4eee-8eee-' + crypto.randomBytes(6).toString('hex');

const pool = new Pool({ connectionString: databaseUrl, max: 1, connectionTimeoutMillis: 5000 });

async function verifyBalancedJournalLines(client) {
  const result = await client.query(`
    SELECT je.id,
           je.company_id,
           je.total_debit,
           je.total_credit,
           COALESCE(SUM(jel.debit), 0) AS lines_debit,
           COALESCE(SUM(jel.credit), 0) AS lines_credit,
           COUNT(jel.id)::int AS line_count
    FROM journal_entries je
    LEFT JOIN journal_entry_lines jel ON jel.journal_entry_id = je.id
    GROUP BY je.id
    HAVING COUNT(jel.id) < 2
        OR ROUND(COALESCE(SUM(jel.debit), 0), 2) <> je.total_debit
        OR ROUND(COALESCE(SUM(jel.credit), 0), 2) <> je.total_credit
        OR je.total_debit <> je.total_credit
  `);
  assert.equal(result.rowCount, 0, 'Every journal entry must have at least two matching, balanced lines.');
}

async function createRollbackTenantFixture(client) {
  await client.query(
    `INSERT INTO companies (id, name_ar, name_en, tax_number, country_code, currency_code)
     VALUES ($1, 'شركة اختبار العزل', 'Isolation Test Company', $2, 'EG', 'EGP')`,
    [testCompanyB, `TEST-${crypto.randomBytes(8).toString('hex')}`]
  );
  await client.query(
    `INSERT INTO branches (id, company_id, code, name_ar, city)
     VALUES ($1, $2, 'TEST-BR', 'فرع اختبار العزل', 'القاهرة')`,
    [testBranchB, testCompanyB]
  );
  await client.query(
    `INSERT INTO chart_of_accounts
       (id, company_id, account_code, name_ar, account_type, normal_balance)
     VALUES
       ($1, $3, 'TEST-1101', 'حساب اختبار مدين', 'ASSET', 'DEBIT'),
       ($2, $3, 'TEST-4101', 'حساب اختبار دائن', 'REVENUE', 'CREDIT')`,
    [testAccountB1, testAccountB2, testCompanyB]
  );
  await client.query(
    `INSERT INTO journal_entries
       (id, company_id, branch_id, entry_number, entry_date, source_module,
        description, total_debit, total_credit, status)
     VALUES ($1, $2, $3, 'TEST-RLS-1', CURRENT_DATE, 'TEST',
             'قيد اختبار عزل الشركات', 100.00, 100.00, 'POSTED')`,
    [testJournalB, testCompanyB, testBranchB]
  );
  await client.query(
    `INSERT INTO journal_entry_lines (journal_entry_id, account_id, description, debit, credit)
     VALUES
       ($1, $2, 'مدين اختبار', 100.00, 0.00),
       ($1, $3, 'دائن اختبار', 0.00, 100.00)`,
    [testJournalB, testAccountB1, testAccountB2]
  );
}

async function verifyTenantIsolation(client) {
  await client.query('BEGIN');
  try {
    await createRollbackTenantFixture(client);

    await client.query('SET ROLE nuzum_app');
    await client.query(`SELECT set_config('app.current_company_id', $1, false)`, [companyA]);
    const companyAVisible = await client.query(
      `SELECT company_id FROM journal_entries WHERE id = $1`,
      [testJournalB]
    );
    assert.equal(companyAVisible.rowCount, 0, 'Company A must not see Company B journal entries.');

    await client.query(`SELECT set_config('app.current_company_id', $1, false)`, [testCompanyB]);
    const companyBVisible = await client.query(
      `SELECT company_id FROM journal_entries WHERE id = $1`,
      [testJournalB]
    );
    assert.equal(companyBVisible.rowCount, 1, 'Company B must see its own journal entry.');
    assert.equal(companyBVisible.rows[0].company_id, testCompanyB);

    await client.query(`SELECT set_config('app.current_company_id', $1, false)`, [companyA]);
    await assert.rejects(
      client.query(
        `INSERT INTO journal_entries
           (company_id, branch_id, entry_number, entry_date, source_module,
            description, total_debit, total_credit, status)
         VALUES ($1, $2, 'TEST-RLS-CROSS-WRITE', CURRENT_DATE, 'TEST',
                 'رفض كتابة عبر شركة أخرى', 1.00, 1.00, 'POSTED')`,
        [testCompanyB, testBranchB]
      ),
      /row-level security|policy/i,
      'RLS must reject cross-tenant writes.'
    );
  } finally {
    await client.query('ROLLBACK').catch(() => {});
    await client.query('RESET ROLE');
  }
}

async function main() {
  const client = await pool.connect();
  try {
    await verifyBalancedJournalLines(client);
    await verifyTenantIsolation(client);
    console.log('[OK] Journal balance invariants and nuzum_app tenant isolation passed.');
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch((error) => {
  console.error('[DATABASE INVARIANTS ERROR]', error.message);
  process.exitCode = 1;
});
