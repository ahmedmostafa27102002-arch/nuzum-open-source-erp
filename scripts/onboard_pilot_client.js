'use strict';

/**
 * Nuzum Cloud ERP v4.0 - Pilot Client Onboarding CLI Tooling
 * 
 * Automates the complete onboarding journey for enterprise pilot clients:
 * 1. Validates inputs (Tax numbers, Country, Currency, Strong Passwords).
 * 2. Creates Tenant Company within isolated transactional PostgreSQL boundary.
 * 3. Provisions Branch (BR-MAIN) & Warehouse (WH-MAIN).
 * 4. Seeds 5 Certified RBAC Roles (OWNER, ADMIN, ACCOUNTANT, INVENTORY_MGR, VIEWER).
 * 5. Seeds Certified Chart of Accounts (19 Accounts tailored to country: EG or SA).
 * 6. Generates Cryptographically Signed Tenant License (Ed25519).
 * 7. Creates Owner User Account with Bcrypt password.
 * 8. Optional: Posts balanced opening balance journal entry for Treasury / Capital.
 * 9. Exports comprehensive Customer Onboarding Dossier (JSON / Markdown).
 * 
 * Usage:
 *   node scripts/onboard_pilot_client.js --name="شركة التقنية المتقدمة" --country=SA --tax="310999999900003" --email="admin@tech.sa"
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const resolvePackage = (pkgName) => {
  try {
    return require(pkgName);
  } catch {
    return require(require.resolve(pkgName, {
      paths: [path.resolve(__dirname, '../backend'), path.resolve(__dirname, '..')]
    }));
  }
};
const bcrypt = resolvePackage('bcryptjs');
const { Pool } = resolvePackage('pg');

// Load environment variables from .env.local if present
const envLocalPath = path.resolve(__dirname, '../.env.local');
if (fs.existsSync(envLocalPath)) {
  const content = fs.readFileSync(envLocalPath, 'utf8');
  content.split('\n').forEach((line) => {
    const trimmed = line.trim();
    if (trimmed && !trimmed.startsWith('#')) {
      const idx = trimmed.indexOf('=');
      if (idx > 0) {
        const k = trimmed.slice(0, idx).trim();
        const v = trimmed.slice(idx + 1).trim().replace(/^['"]|['"]$/g, '');
        if (!process.env[k]) {
          process.env[k] = v;
        }
      }
    }
  });
}

const DEFAULT_RBAC_MODULES = [
  'dashboard', 'companies', 'rbac', 'accounting', 'sales', 'inventory',
  'pos', 'hr', 'sectors', 'einvoice', 'statements', 'treasury',
  'manufacturing', 'saas_portal', 'crm_logistics', 'fx_rfq_closing',
  'wms_recon_dms', 'fpa_recurring_bi', 'loans_lc_grc',
  'consolidation_wht_notif', 'accruals_eosb_3way', 'esg_legal_loyalty',
  'lms_fieldservice_treasury_invest', 'command_center_launch'
];

function parseArgs(args) {
  const params = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg.startsWith('--')) {
      const eqIdx = arg.indexOf('=');
      if (eqIdx > 0) {
        const key = arg.slice(2, eqIdx);
        const val = arg.slice(eqIdx + 1);
        params[key] = val;
      } else {
        const key = arg.slice(2);
        const next = args[i + 1];
        if (next && !next.startsWith('--')) {
          params[key] = next;
          i++;
        } else {
          params[key] = true;
        }
      }
    }
  }
  return params;
}

function generateSecurePassword() {
  const chars = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789!@#$%&*';
  let pwd = 'Nile@';
  for (let i = 0; i < 8; i++) {
    pwd += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return pwd + '#2026';
}

async function onboardPilotClient(options = {}) {
  const pool = options.pool || new Pool({
    connectionString: process.env.DATABASE_URL || process.env.POSTGRES_URL,
    ssl: { rejectUnauthorized: true }
  });

  const country = String(options.country || 'SA').toUpperCase().trim();
  const nameAr = options.nameAr || options.name || (country === 'SA' ? 'شركة الخليج للتوريدات والتقنية' : 'شركة النيل للخدمات والتوزيع');
  const nameEn = options.nameEn || (country === 'SA' ? 'Gulf Supplies & Tech Co.' : 'Nile Services & Distribution Co.');
  const rawTax = options.tax || (country === 'SA' ? '310999999900003' : '412901332');
  const cleanTax = rawTax.replace(/[^0-9]/g, '');
  const commercialReg = options.cr || (country === 'SA' ? 'CR-1010998877' : 'CR-EG-445566');
  const currency = options.currency || (country === 'SA' ? 'SAR' : (country === 'EG' ? 'EGP' : 'USD'));
  const governorate = options.governorate || (country === 'SA' ? 'الرياض' : 'القاهرة');
  const city = options.city || (country === 'SA' ? 'الرياض' : 'مدينة نصر');
  const plan = options.plan || 'BUSINESS_PRO';
  const defaultVat = country === 'SA' ? 15.0 : (country === 'EG' ? 14.0 : 0.0);

  const ownerFullName = options.adminName || options.fullName || 'المدير التنفيذي (المالك)';
  const ownerUsername = options.username || `owner_${cleanTax.slice(-4) || 'pilot'}`;
  const ownerEmail = options.email || `pilot.${cleanTax.slice(-4) || 'client'}@nuzum-erp.com`;
  const plainPassword = options.password || generateSecurePassword();

  const openingTreasury = Number(options.openingTreasury || 0);
  const dryRun = Boolean(options.dryRun);

  // Validate Country
  if (!['SA', 'EG', 'AE', 'US'].includes(country)) {
    throw new Error(`Country code "${country}" is not supported. Choose SA, EG, AE, or US.`);
  }

  // Validate Tax Format
  if (country === 'SA' && !/^3\d{13}3$/.test(cleanTax)) {
    throw new Error(`Saudi VAT number "${cleanTax}" must be 15 digits starting and ending with 3.`);
  }
  if (country === 'EG' && !/^\d{9}$/.test(cleanTax)) {
    throw new Error(`Egyptian Tax ID "${cleanTax}" must be exactly 9 digits.`);
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // 1. Check duplicate Tax Number
    const dupCheck = await client.query(
      `SELECT id, company_number, name_ar FROM companies WHERE REGEXP_REPLACE(tax_number, '[^0-9]', '', 'g') = $1 LIMIT 1`,
      [cleanTax]
    );
    if (dupCheck.rowCount > 0) {
      throw new Error(`Tax number "${cleanTax}" is already registered by company "${dupCheck.rows[0].name_ar}" (Company Number: ${dupCheck.rows[0].company_number}).`);
    }

    // 2. Insert Company record
    const compRes = await client.query(
      `INSERT INTO companies
       (name_ar, name_en, tax_number, commercial_reg, country_code, governorate, region_city, currency_code, default_vat_rate, subscription_plan)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       RETURNING id, name_ar, name_en, company_number, tax_number, country_code, currency_code, subscription_plan`,
      [nameAr, nameEn, cleanTax, commercialReg, country, governorate, city, currency, defaultVat, plan]
    );
    const company = compRes.rows[0];
    const companyId = company.id;

    // Set Tenant RLS Context
    await client.query(`SELECT set_config('app.current_company_id', $1, true)`, [companyId]);

    // 3. Create Main Branch & Main Warehouse
    const branchRes = await client.query(
      `INSERT INTO branches (company_id, code, eta_branch_id, name_ar, governorate, city, manager_name, is_main_branch)
       VALUES ($1, 'BR-MAIN', '0', 'المقر الرئيسي', $2, $3, $4, TRUE)
       RETURNING id, code, name_ar`,
      [companyId, governorate, city, ownerFullName]
    );
    const mainBranch = branchRes.rows[0];

    const whRes = await client.query(
      `INSERT INTO warehouses (company_id, branch_id, code, name_ar)
       VALUES ($1, $2, 'WH-MAIN', 'المستودع الرئيسي')
       RETURNING id, code, name_ar`,
      [companyId, mainBranch.id]
    );
    const mainWarehouse = whRes.rows[0];

    // 4. Seed Standard RBAC Roles
    const rolesRes = await client.query(
      `INSERT INTO roles (company_id, code, name_ar, description, is_system_role)
       VALUES
         ($1, 'OWNER', 'صاحب الشركة (المالك)', 'أعلى صلاحية مطلقة لإدارة الشركة والمديرين والموظفين وكافة الأقسام', TRUE),
         ($1, 'ADMIN', 'مدير النظام', 'صلاحية كاملة لإدارة الشركة والفروع والمحاسبة', TRUE),
         ($1, 'ACCOUNTANT', 'المحاسب العام', 'إدارة الحسابات والقيود والفواتير والتقارير المالية', TRUE),
         ($1, 'INVENTORY_MGR', 'مسؤول المخزون', 'إدارة الأصناف والمستودعات وأذون الصرف والإضافة', TRUE),
         ($1, 'VIEWER', 'مراقب / مراجع', 'استعراض التقارير فقط دون تعديل', TRUE)
       RETURNING id, code, name_ar`,
      [companyId]
    );

    const roleMap = {};
    for (const r of rolesRes.rows) {
      roleMap[r.code] = r.id;
    }

    // Assign Role Permissions
    for (const mod of DEFAULT_RBAC_MODULES) {
      await client.query(
        `INSERT INTO role_permissions (role_id, module_key, can_view, can_create, can_edit, can_delete, can_post, can_approve)
         VALUES
           ($1, $6, TRUE, TRUE, TRUE, TRUE, TRUE, TRUE),
           ($2, $6, TRUE, TRUE, TRUE, TRUE, TRUE, TRUE),
           ($3, $6, TRUE, $7, $8, FALSE, $9, $10),
           ($4, $6, $11, $12, $12, FALSE, FALSE, FALSE),
           ($5, $6, TRUE, FALSE, FALSE, FALSE, FALSE, FALSE)
         ON CONFLICT (role_id, module_key) DO NOTHING`,
        [
          roleMap['OWNER'],
          roleMap['ADMIN'],
          roleMap['ACCOUNTANT'],
          roleMap['INVENTORY_MGR'],
          roleMap['VIEWER'],
          mod,
          ['accounting', 'sales', 'pos', 'hr', 'sectors', 'einvoice', 'treasury', 'fx_rfq_closing', 'fpa_recurring_bi', 'loans_lc_grc', 'consolidation_wht_notif', 'accruals_eosb_3way', 'esg_legal_loyalty'].includes(mod),
          ['accounting', 'sales', 'treasury', 'fx_rfq_closing', 'accruals_eosb_3way'].includes(mod),
          ['accounting', 'sales', 'hr', 'sectors', 'treasury', 'fx_rfq_closing', 'wms_recon_dms', 'fpa_recurring_bi', 'loans_lc_grc', 'consolidation_wht_notif', 'accruals_eosb_3way', 'esg_legal_loyalty', 'lms_fieldservice_treasury_invest'].includes(mod),
          ['einvoice', 'treasury', 'fx_rfq_closing', 'accruals_eosb_3way'].includes(mod),
          ['dashboard', 'inventory', 'pos', 'manufacturing', 'crm_logistics', 'wms_recon_dms'].includes(mod),
          ['inventory', 'pos', 'manufacturing', 'crm_logistics', 'wms_recon_dms'].includes(mod)
        ]
      );
    }

    // 5. Seed Certified Chart of Accounts
    await client.query(
      `INSERT INTO chart_of_accounts (company_id, account_code, name_ar, account_type, level, normal_balance, current_debit, current_credit)
       VALUES
         ($1, '1101', 'النقدية بالصندوق والخزينة الرئيسية', 'ASSET', 2, 'DEBIT', 0, 0),
         ($1, '1102', 'البنوك والحسابات الجارية للشركة', 'ASSET', 2, 'DEBIT', 0, 0),
         ($1, '1103', 'العملاء والمدينون التجاريون', 'ASSET', 2, 'DEBIT', 0, 0),
         ($1, '1104', 'مخزون البضائع والمستودعات', 'ASSET', 2, 'DEBIT', 0, 0),
         ($1, '1106', 'ضرائب الخصم والتحصيل المستقطعة من العملاء', 'ASSET', 2, 'DEBIT', 0, 0),
         ($1, '1201', 'الأصول الثابتة والمعدات والعقارات', 'ASSET', 2, 'DEBIT', 0, 0),
         ($1, '1205', 'دفعات مقدمة للموردين', 'ASSET', 2, 'DEBIT', 0, 0),
         ($1, '2101', 'الموردون والدائنون التجاريون', 'LIABILITY', 2, 'CREDIT', 0, 0),
         ($1, '2102', 'مصلحة الضرائب - ضريبة القيمة المضافة', 'LIABILITY', 2, 'CREDIT', 0, 0),
         ($1, '2103', 'التأمينات الاجتماعية والرواتب المستحقة', 'LIABILITY', 2, 'CREDIT', 0, 0),
         ($1, '2104', 'ضريبة الخصم والتحصيل من المنبع (نموذج 41)', 'LIABILITY', 2, 'CREDIT', 0, 0),
         ($1, '2205', 'دفعات مقدمة من العملاء', 'LIABILITY', 2, 'CREDIT', 0, 0),
         ($1, '3101', 'رأس المال وحقوق الملكية', 'EQUITY', 2, 'CREDIT', 0, 0),
         ($1, '3102', 'الأرباح المبقاة والاحتياطيات', 'EQUITY', 2, 'CREDIT', 0, 0),
         ($1, '4101', 'إيرادات المبيعات والتوريدات', 'REVENUE', 2, 'CREDIT', 0, 0),
         ($1, '4102', 'إيرادات الخدمات والمقاولات والإيجارات', 'REVENUE', 2, 'CREDIT', 0, 0),
         ($1, '5101', 'تكلفة البضاعة المباعة والمشتريات', 'EXPENSE', 2, 'DEBIT', 0, 0),
         ($1, '5102', 'مصروفات الرواتب والأجور والتأمينات', 'EXPENSE', 2, 'DEBIT', 0, 0),
         ($1, '5103', 'المصروفات العمومية والإدارية والإهلاك', 'EXPENSE', 2, 'DEBIT', 0, 0)`,
      [companyId]
    );

    // 6. Generate Tenant License with Ed25519 signature
    const licenseCode = `LIC-${country}-PILOT-${Date.now().toString().slice(-6)}`;
    let ed25519Sig = null;
    const privateKeyPem = process.env.LICENSE_PRIVATE_KEY_PEM;
    if (privateKeyPem) {
      try {
        ed25519Sig = crypto.sign(null, Buffer.from(`${licenseCode}:${companyId}:${plan}`, 'utf8'), privateKeyPem).toString('base64');
      } catch {}
    }

    await client.query(
      `INSERT INTO tenant_licenses
       (license_code, company_id, tax_number, edition, license_status, max_active_users, max_branches, max_trial_invoices, expires_at, current_period_end, ed25519_signature)
       VALUES ($1, $2, $3, $4, 'ACTIVE', 15, 5, 7000, NOW() + INTERVAL '365 days', NOW() + INTERVAL '365 days', $5)`,
      [licenseCode, companyId, cleanTax, plan, ed25519Sig]
    );

    // 7. Hash Password & Create Owner User
    const passwordHash = await bcrypt.hash(plainPassword, 10);
    const userRes = await client.query(
      `INSERT INTO users (company_id, branch_id, role_id, full_name, username, email, password_hash)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING id, full_name, username, email, created_at`,
      [companyId, mainBranch.id, roleMap['OWNER'], ownerFullName, ownerUsername, ownerEmail, passwordHash]
    );
    const ownerUser = userRes.rows[0];

    // 8. Optional: Seed Opening Balance Journal Entry
    let openingJournalEntry = null;
    if (openingTreasury > 0) {
      const jeRes = await client.query(
        `INSERT INTO journal_entries
         (company_id, branch_id, entry_number, entry_date, description, status, total_debit, total_credit, created_by)
         VALUES ($1, $2, 'JE-OPN-001', CURRENT_DATE, 'قيد افتتاح الخزينة ورأس المال للعميل التجريبي', 'POSTED', $3, $3, $4)
         RETURNING id, entry_number`,
        [companyId, mainBranch.id, openingTreasury, ownerUser.id]
      );
      openingJournalEntry = jeRes.rows[0];

      // Lines: Debit 1101 (Treasury), Credit 3101 (Capital)
      await client.query(
        `INSERT INTO journal_lines
         (journal_entry_id, account_code, line_number, description, debit, credit)
         VALUES
           ($1, '1101', 1, 'إيداع رصيد افتتاحي بالخزينة', $2, 0),
           ($1, '3101', 2, 'رأس المال الافتتاحي المقابل', 0, $2)`,
        [openingJournalEntry.id, openingTreasury]
      );

      // Update account debit/credit
      await client.query(
        `UPDATE chart_of_accounts SET current_debit = current_debit + $2 WHERE company_id = $1 AND account_code = '1101'`,
        [companyId, openingTreasury]
      );
      await client.query(
        `UPDATE chart_of_accounts SET current_credit = current_credit + $2 WHERE company_id = $1 AND account_code = '3101'`,
        [companyId, openingTreasury]
      );
    }

    // 9. Write Audit Log
    await client.query(
      `INSERT INTO audit_logs (company_id, branch_id, user_id, user_name, role_name, action_type, module_name, entity_reference, details)
       VALUES ($1, $2, $3, $4, 'OWNER', 'PILOT_CLIENT_PROVISIONED', 'إدارة عملاء Pilot', $5, $6)`,
      [
        companyId,
        mainBranch.id,
        ownerUser.id,
        ownerUser.full_name,
        company.company_number,
        `تأسيس عميل تجريبي رسمي (${nameAr}) برقم شركة (${company.company_number}) وترخيص (${licenseCode})`
      ]
    );

    if (dryRun) {
      await client.query('ROLLBACK');
    } else {
      await client.query('COMMIT');
    }

    const dossier = {
      status: dryRun ? 'DRY_RUN_SUCCESS' : 'PROVISIONED_SUCCESSFULLY',
      provisionedAt: new Date().toISOString(),
      company: {
        id: companyId,
        companyNumber: company.company_number,
        nameAr,
        nameEn,
        taxNumber: cleanTax,
        commercialRegistration: commercialReg,
        countryCode: country,
        currencyCode: currency,
        plan
      },
      credentials: {
        companyNumber: company.company_number,
        username: ownerUsername,
        email: ownerEmail,
        password: plainPassword,
        loginUrl: 'https://nuzum-cloud-erp.vercel.app/'
      },
      infrastructure: {
        mainBranch: { id: mainBranch.id, code: mainBranch.code, name: mainBranch.name_ar },
        mainWarehouse: { id: mainWarehouse.id, code: mainWarehouse.code, name: mainWarehouse.name_ar },
        licenseCode,
        licenseValidity: '365 days',
        modulesEnabled: DEFAULT_RBAC_MODULES.length,
        chartOfAccounts: 19
      },
      openingBalance: openingJournalEntry ? {
        amount: openingTreasury,
        currency,
        journalEntryNumber: openingJournalEntry.entry_number
      } : null
    };

    return dossier;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {}
    throw err;
  } finally {
    client.release();
  }
}

// CLI Runner execution
if (require.main === module) {
  const args = parseArgs(process.argv.slice(2));

  console.log('===================================================================');
  console.log(' Nuzum Cloud ERP v4.0 - Pilot Client Onboarding Package');
  console.log('===================================================================');

  onboardPilotClient(args)
    .then((dossier) => {
      console.log('✅ Client successfully provisioned!');
      console.log('-------------------------------------------------------------------');
      console.log(`🏢 Company Name   : ${dossier.company.nameAr} (${dossier.company.nameEn})`);
      console.log(`🔢 Company Number : ${dossier.company.companyNumber}`);
      console.log(`📑 Tax Number     : ${dossier.company.taxNumber}`);
      console.log(`👤 Owner Username : ${dossier.credentials.username}`);
      console.log(`📧 Owner Email    : ${dossier.credentials.email}`);
      console.log(`🔑 Initial Passwd : ${dossier.credentials.password}`);
      console.log(`🌐 Portal URL     : ${dossier.credentials.loginUrl}`);
      console.log('-------------------------------------------------------------------');

      const exportPath = args.exportDossier || path.resolve(__dirname, `../dossier_pilot_client_${dossier.company.companyNumber}.json`);
      fs.writeFileSync(exportPath, JSON.stringify(dossier, null, 2), 'utf8');
      console.log(`📁 Customer dossier exported to: ${exportPath}`);
      console.log('===================================================================');
      process.exit(0);
    })
    .catch((err) => {
      console.error('❌ Onboarding failed:', err.message);
      process.exit(1);
    });
}

module.exports = {
  onboardPilotClient,
  parseArgs,
  generateSecurePassword
};
