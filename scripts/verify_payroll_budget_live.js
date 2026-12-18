#!/usr/bin/env node
'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { Pool } = require(require.resolve('pg', {
  paths: [path.resolve(__dirname, '../backend')]
}));

const databaseUrl = process.env.MIGRATION_DATABASE_URL || process.env.DATABASE_URL;
if (!databaseUrl) {
  throw new Error('MIGRATION_DATABASE_URL or DATABASE_URL is required.');
}

const pool = new Pool({ connectionString: databaseUrl, max: 1, connectionTimeoutMillis: 5000 });

async function main() {
  const client = await pool.connect();
  try {
    const migration = await client.query(
      `SELECT filename FROM schema_migrations WHERE filename = '42_payroll_project_cost_allocation.sql'`
    );
    assert.equal(migration.rowCount, 1, 'Migration 42 is not recorded in schema_migrations.');

    const tables = await client.query(
      `SELECT relname, relrowsecurity, relforcerowsecurity
       FROM pg_class
       WHERE relname IN ('payroll_cost_allocations', 'project_budget_lines')
       ORDER BY relname`
    );
    assert.deepEqual(tables.rows.map((row) => row.relname), [
      'payroll_cost_allocations',
      'project_budget_lines'
    ]);
    for (const table of tables.rows) {
      assert.equal(table.relrowsecurity, true, `${table.relname} must have RLS enabled.`);
      assert.equal(table.relforcerowsecurity, true, `${table.relname} must force RLS.`);
    }

    const columns = await client.query(
      `SELECT table_name, column_name
       FROM information_schema.columns
       WHERE table_name IN ('payroll_cost_allocations', 'project_budget_lines')
         AND column_name IN ('company_id', 'project_id', 'budget_amount', 'actual_amount', 'gross_amount', 'employer_cost_amount')
       ORDER BY table_name, column_name`
    );
    assert.ok(columns.rowCount >= 8, 'Required payroll and budget columns are incomplete.');

    const policies = await client.query(
      `SELECT tablename FROM pg_policies
       WHERE tablename IN ('payroll_cost_allocations', 'project_budget_lines')
         AND policyname = 'tenant_isolation_policy'
       ORDER BY tablename`
    );
    assert.deepEqual(policies.rows.map((row) => row.tablename), [
      'payroll_cost_allocations',
      'project_budget_lines'
    ]);

    console.log('[OK] Migration 42, payroll allocation tables, required columns, and tenant RLS are ready.');
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch((error) => {
  console.error('[PAYROLL BUDGET LIVE CHECK FAILED]', error.message);
  process.exitCode = 1;
});
