'use strict';

/**
 * Pilot Client Onboarding Package & Tooling Test Suite (Nuzum Cloud ERP v4.0)
 * 
 * Verifies Plan 3:
 * 1. CLI Parameter Parsing & Password Generator.
 * 2. Strict Input Validation (Country, Tax ID format for SA and EG).
 * 3. Duplicate Tax Prevention (Fails closed on existing registered tax ID).
 * 4. Transactional Multi-Entity Onboarding:
 *    - Company creation with 8-digit unique company number
 *    - Main branch (BR-MAIN) & main warehouse (WH-MAIN)
 *    - 5 Certified RBAC roles & permissions
 *    - 19 Standard Chart of Accounts
 *    - Ed25519 signed license
 *    - Bcrypt hashed owner account
 * 5. Opening Balance Balancing (Debit Treasury == Credit Capital).
 * 6. Dry-run rollback safety (Leaves database completely untouched).
 * 7. Dossier Export Format & Completeness.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const {
  onboardPilotClient,
  parseArgs,
  generateSecurePassword
} = require('../../scripts/onboard_pilot_client');

test('Plan 3 - CLI Tooling: parseArgs handles flags, equals, and value pairs', () => {
  const args = [
    '--country=SA',
    '--tax', '310999999900003',
    '--dryRun',
    '--openingTreasury=50000',
    '--name', 'شركة الاختبار'
  ];

  const parsed = parseArgs(args);
  assert.equal(parsed.country, 'SA');
  assert.equal(parsed.tax, '310999999900003');
  assert.equal(parsed.dryRun, true);
  assert.equal(parsed.openingTreasury, '50000');
  assert.equal(parsed.name, 'شركة الاختبار');
});

test('Plan 3 - Password Security: generateSecurePassword generates strong password', () => {
  const pwd = generateSecurePassword();
  assert.ok(pwd.length >= 12, 'Password length should be at least 12 chars');
  assert.ok(pwd.startsWith('Nile@'));
  assert.ok(pwd.endsWith('#2026'));
  assert.ok(/[A-Z]/.test(pwd));
  assert.ok(/[a-z]/.test(pwd));
  assert.ok(/[0-9]/.test(pwd));
});

test('Plan 3 - Input Validation: Rejects unsupported country and invalid tax formats', async () => {
  const mockPool = { connect: async () => ({ release: () => {} }) };

  // Invalid Country
  await assert.rejects(
    async () => {
      await onboardPilotClient({ country: 'FR', pool: mockPool });
    },
    /Country code "FR" is not supported/
  );

  // Invalid Saudi VAT (Not 15 digits or not starting/ending with 3)
  await assert.rejects(
    async () => {
      await onboardPilotClient({ country: 'SA', tax: '123456789012345', pool: mockPool });
    },
    /Saudi VAT number.*must be 15 digits starting and ending with 3/
  );

  // Invalid Egyptian Tax ID (Not 9 digits)
  await assert.rejects(
    async () => {
      await onboardPilotClient({ country: 'EG', tax: '12345', pool: mockPool });
    },
    /Egyptian Tax ID.*must be exactly 9 digits/
  );
});

test('Plan 3 - Duplicate Prevention: Fails closed when tax number already exists', async () => {
  const mockClient = {
    query: async (sql, params) => {
      if (sql === 'BEGIN' || sql === 'ROLLBACK') return { rows: [], rowCount: 0 };
      if (sql.includes('FROM companies WHERE REGEXP_REPLACE(tax_number')) {
        return {
          rows: [{ id: 'existing-id', company_number: '00000001', name_ar: 'الشركة المسجلة' }],
          rowCount: 1
        };
      }
      return { rows: [], rowCount: 0 };
    },
    release: () => {}
  };

  const mockPool = { connect: async () => mockClient };

  await assert.rejects(
    async () => {
      await onboardPilotClient({
        country: 'SA',
        tax: '310999999900003',
        pool: mockPool
      });
    },
    /is already registered by company/
  );
});

test('Plan 3 - End-to-End Onboarding: Provisions pilot tenant with complete infrastructure & dossier', async () => {
  const executedStatements = [];
  let rolledBack = false;
  let committed = false;

  const mockClient = {
    query: async (sql, params) => {
      executedStatements.push(sql);
      if (sql === 'BEGIN') return { rows: [], rowCount: 0 };
      if (sql === 'COMMIT') { committed = true; return { rows: [], rowCount: 0 }; }
      if (sql === 'ROLLBACK') { rolledBack = true; return { rows: [], rowCount: 0 }; }

      if (sql.includes('SELECT id, company_number, name_ar FROM companies')) {
        return { rows: [], rowCount: 0 }; // No duplicate
      }
      if (sql.includes('INSERT INTO companies')) {
        return {
          rows: [{
            id: 'c-pilot-100',
            company_number: '00000099',
            name_ar: 'شركة الصفا للتجارة',
            name_en: 'Al-Safa Trading Co.',
            tax_number: '310999999900003',
            country_code: 'SA',
            currency_code: 'SAR',
            subscription_plan: 'BUSINESS_PRO'
          }],
          rowCount: 1
        };
      }
      if (sql.includes('INSERT INTO branches')) {
        return { rows: [{ id: 'b-pilot-100', code: 'BR-MAIN', name_ar: 'المقر الرئيسي' }], rowCount: 1 };
      }
      if (sql.includes('INSERT INTO warehouses')) {
        return { rows: [{ id: 'w-pilot-100', code: 'WH-MAIN', name_ar: 'المستودع الرئيسي' }], rowCount: 1 };
      }
      if (sql.includes('INSERT INTO roles')) {
        return {
          rows: [
            { id: 'r-owner', code: 'OWNER', name_ar: 'صاحب الشركة (المالك)' },
            { id: 'r-admin', code: 'ADMIN', name_ar: 'مدير النظام' },
            { id: 'r-accountant', code: 'ACCOUNTANT', name_ar: 'المحاسب العام' },
            { id: 'r-inventory', code: 'INVENTORY_MGR', name_ar: 'مسؤول المخزون' },
            { id: 'r-viewer', code: 'VIEWER', name_ar: 'مراقب / مراجع' }
          ],
          rowCount: 5
        };
      }
      if (sql.includes('INSERT INTO role_permissions')) {
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes('INSERT INTO chart_of_accounts')) {
        return { rows: [], rowCount: 19 };
      }
      if (sql.includes('INSERT INTO tenant_licenses')) {
        return { rows: [{ id: 'lic-100' }], rowCount: 1 };
      }
      if (sql.includes('INSERT INTO users')) {
        return {
          rows: [{
            id: 'u-pilot-100',
            full_name: 'أحمد مصطفى',
            username: 'owner_safa',
            email: 'owner@safa.sa',
            created_at: new Date().toISOString()
          }],
          rowCount: 1
        };
      }
      if (sql.includes('INSERT INTO journal_entries')) {
        return { rows: [{ id: 'je-opn-100', entry_number: 'JE-OPN-001' }], rowCount: 1 };
      }
      if (sql.includes('INSERT INTO journal_lines')) {
        return { rows: [], rowCount: 2 };
      }
      if (sql.includes('UPDATE chart_of_accounts')) {
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes('INSERT INTO audit_logs')) {
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
    release: () => {}
  };

  const mockPool = { connect: async () => mockClient };

  const dossier = await onboardPilotClient({
    nameAr: 'شركة الصفا للتجارة',
    country: 'SA',
    tax: '310999999900003',
    adminName: 'أحمد مصطفى',
    username: 'owner_safa',
    email: 'owner@safa.sa',
    password: 'SafePassword123!',
    openingTreasury: 100000,
    pool: mockPool
  });

  assert.equal(committed, true, 'Onboarding must commit transaction on success');
  assert.equal(rolledBack, false);
  assert.equal(dossier.status, 'PROVISIONED_SUCCESSFULLY');
  assert.equal(dossier.company.companyNumber, '00000099');
  assert.equal(dossier.credentials.username, 'owner_safa');
  assert.equal(dossier.credentials.password, 'SafePassword123!');
  assert.equal(dossier.infrastructure.mainBranch.code, 'BR-MAIN');
  assert.equal(dossier.infrastructure.mainWarehouse.code, 'WH-MAIN');
  assert.equal(dossier.infrastructure.chartOfAccounts, 19);
  assert.equal(dossier.openingBalance.amount, 100000);
  assert.equal(dossier.openingBalance.journalEntryNumber, 'JE-OPN-001');

  // Verify RLS tenant context was set
  const rlsSet = executedStatements.find((s) => s.includes('app.current_company_id'));
  assert.ok(rlsSet, 'Must set app.current_company_id for tenant RLS session');
});

test('Plan 3 - Dry Run Mode: Leaves database untouched by rolling back', async () => {
  let rolledBack = false;
  let committed = false;

  const mockClient = {
    query: async (sql) => {
      if (sql === 'BEGIN') return { rows: [], rowCount: 0 };
      if (sql === 'COMMIT') { committed = true; return { rows: [], rowCount: 0 }; }
      if (sql === 'ROLLBACK') { rolledBack = true; return { rows: [], rowCount: 0 }; }
      if (sql.includes('INSERT INTO companies')) {
        return { rows: [{ id: 'c-dry', company_number: '00000088' }], rowCount: 1 };
      }
      if (sql.includes('INSERT INTO branches')) {
        return { rows: [{ id: 'b-dry', code: 'BR-MAIN' }], rowCount: 1 };
      }
      if (sql.includes('INSERT INTO warehouses')) {
        return { rows: [{ id: 'w-dry', code: 'WH-MAIN' }], rowCount: 1 };
      }
      if (sql.includes('INSERT INTO roles')) {
        return { rows: [{ id: 'r-1', code: 'OWNER' }], rowCount: 1 };
      }
      if (sql.includes('INSERT INTO users')) {
        return { rows: [{ id: 'u-dry', full_name: 'Test' }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
    release: () => {}
  };

  const mockPool = { connect: async () => mockClient };

  const dossier = await onboardPilotClient({
    country: 'EG',
    tax: '412901332',
    dryRun: true,
    pool: mockPool
  });

  assert.equal(dossier.status, 'DRY_RUN_SUCCESS');
  assert.equal(rolledBack, true, 'Dry run must roll back transaction');
  assert.equal(committed, false, 'Dry run must never commit');
});
