const fs = require('fs');
const path = require('path');
const { Client } = require('../backend/node_modules/pg');
const bcrypt = require('../backend/node_modules/bcryptjs');

if (fs.existsSync(path.resolve(__dirname, '../.env.local'))) {
  const lines = fs.readFileSync(path.resolve(__dirname, '../.env.local'), 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && !process.env[m[1]]) {
      process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
    }
  }
}

const DB_URL = process.env.DATABASE_URL || 'postgresql://workflow_test:workflow_test_pass@127.0.0.1:54330/nuzum_workflow_test';

async function seed() {
  const client = new Client({
    connectionString: DB_URL,
    ssl: DB_URL.includes('neon.tech') || DB_URL.includes('sslmode=require') ? { rejectUnauthorized: true } : undefined
  });
  await client.connect();
  console.log('Connected to PostgreSQL for demo companies seeding...');

  try {
    await client.query('BEGIN');

    const hashedPassword = await bcrypt.hash('Password123!', 10);

    const companies = [
      {
        number: '00000001',
        nameAr: 'مجموعة النيل والخليج للتجارة والتقنية ش.م.م',
        nameEn: 'Nile and Gulf Trading & Technology Group LLC',
        taxNumber: '310492881',
        commercialReg: '109482-القاهرة',
        country: 'EG',
        currency: 'EGP',
        users: [
          { username: 'owner1', email: 'owner1@nuzum-erp.com', fullName: 'م. طارق المنشاوي', role: 'OWNER' },
          { username: 'admin1', email: 'admin1@nuzum-erp.com', fullName: 'أ. أحمد عبد الرحمن', role: 'ADMIN' },
          { username: 'accountant1', email: 'accountant1@nuzum-erp.com', fullName: 'أ. سارة الحسيني', role: 'ACCOUNTANT' },
          { username: 'cfo_cleo', email: 'cfo.cleo@nuzum-erp.com', fullName: 'أ. حسام فؤاد - المستشار المالي لكليوباترا', role: 'ACCOUNTANT' },
          { username: 'wms_manager', email: 'wms.manager@nuzum-erp.com', fullName: 'م. أشرف عبد المنعم - مدير المستودعات والباركود', role: 'INVENTORY_MGR' },
          { username: 'pos_cashier', email: 'pos.cashier@nuzum-erp.com', fullName: 'أ. كريم سامي - كاشير المعارض ونقاط البيع', role: 'ACCOUNTANT' },
          { username: 'inventory1', email: 'inventory1@nuzum-erp.com', fullName: 'أ. محمود الجمل', role: 'INVENTORY_MGR' },
          { username: 'viewer1', email: 'viewer1@nuzum-erp.com', fullName: 'د. خالد السبيعي', role: 'VIEWER' }
        ],
        branchName: 'الفرع الرئيسي - القاهرة',
        branchCode: 'BR-CAI',
        products: [
          { sku: 'PRD-EG-101', name: 'خادم حوسبة مؤسسي Rack Server Enterprise', cat: 'أجهزة وخوادم', price: 125000, cost: 95000, qty: 15 },
          { sku: 'PRD-EG-102', name: 'جهاز حاسوب محمول للأعمال ThinkPad Pro', cat: 'أجهزة مكتبية', price: 34500, cost: 26000, qty: 30 },
          { sku: 'PRD-EG-103', name: 'شاشة عرض تفاعلية ذكية 4K 65-Inch', cat: 'شاشات ذكية', price: 42000, cost: 31000, qty: 12 }
        ]
      },
      {
        number: '00000002',
        nameAr: 'شركة الأهرام للتوريدات الهندسية ش.م.م',
        nameEn: 'Al-Ahram Engineering Supplies LLC',
        taxNumber: '310492882',
        commercialReg: '109483-الجيزة',
        country: 'EG',
        currency: 'EGP',
        users: [
          { username: 'owner2', email: 'owner2@alahram-eng.com', fullName: 'د. يوسف الراوي', role: 'OWNER' },
          { username: 'admin2', email: 'admin2@alahram-eng.com', fullName: 'م. حسام الدين شريف', role: 'ADMIN' },
          { username: 'accountant2', email: 'accountant2@alahram-eng.com', fullName: 'أ. منى الصاوي', role: 'ACCOUNTANT' },
          { username: 'inventory2', email: 'inventory2@alahram-eng.com', fullName: 'أ. كريم عبد العزيز', role: 'INVENTORY_MGR' },
          { username: 'viewer2', email: 'viewer2@alahram-eng.com', fullName: 'أ. هاني شاكر', role: 'VIEWER' }
        ],
        branchName: 'فرع الإدارة الهندسية - الجيزة',
        branchCode: 'BR-GZA',
        products: [
          { sku: 'ENG-EG-201', name: 'مولد كهربائي صناعي ديزل 100KVA', cat: 'معدات صناعية', price: 380000, cost: 310000, qty: 5 },
          { sku: 'ENG-EG-202', name: 'لوحة تحكم إلكترونية ذكية PLC Siemens', cat: 'تحكم آلي', price: 78000, cost: 58000, qty: 18 },
          { sku: 'ENG-EG-203', name: 'مضخة هيدروليكية ذات ضغط عالي', cat: 'مضخات صناعية', price: 45000, cost: 33000, qty: 25 }
        ]
      },
      {
        number: '00000003',
        nameAr: 'مؤسسة الرياض للحلول السحابية واللوجستية',
        nameEn: 'Riyadh Cloud & Logistics Est.',
        taxNumber: '31049288300003',
        commercialReg: '1010889922-الرياض',
        country: 'SA',
        currency: 'SAR',
        users: [
          { username: 'owner3', email: 'owner3@riyadh-cloud.sa', fullName: 'الشيخ سلطان القحطاني', role: 'OWNER' },
          { username: 'admin3', email: 'admin3@riyadh-cloud.sa', fullName: 'م. فهد العتيبي', role: 'ADMIN' },
          { username: 'accountant3', email: 'accountant3@riyadh-cloud.sa', fullName: 'أ. هتان الشهري', role: 'ACCOUNTANT' },
          { username: 'inventory3', email: 'inventory3@riyadh-cloud.sa', fullName: 'أ. نايف الدوسري', role: 'INVENTORY_MGR' },
          { username: 'viewer3', email: 'viewer3@riyadh-cloud.sa', fullName: 'أ. تركي الغامدي', role: 'VIEWER' }
        ],
        branchName: 'المركز اللوجستي الرئيسي - العليا الرياض',
        branchCode: 'BR-RYD',
        products: [
          { sku: 'CLD-SA-301', name: 'اشتراك منصة سحابية سنوية Enterprise Cloud', cat: 'خدمات سحابية', price: 18500, cost: 9000, qty: 100 },
          { sku: 'CLD-SA-302', name: 'محطة طرفية ذكية لنقاط البيع POS ZATCA-Ready', cat: 'أجهزة نقاط البيع', price: 4800, cost: 3200, qty: 40 },
          { sku: 'CLD-SA-303', name: 'طابعة باركود وإيصالات حرارية سريعة', cat: 'أجهزة مساندة', price: 1650, cost: 1100, qty: 65 }
        ]
      }
    ];

    for (const comp of companies) {
      console.log(`Processing company ${comp.number} - ${comp.nameAr}...`);

      let compRes = await client.query('SELECT id FROM companies WHERE company_number = $1', [comp.number]);
      let companyId;

      if (compRes.rowCount > 0) {
        companyId = compRes.rows[0].id;
        await client.query(`
          UPDATE companies
          SET name_ar = $1, name_en = $2, tax_number = $3, commercial_reg = $4, country_code = $5, currency_code = $6
          WHERE id = $7
        `, [comp.nameAr, comp.nameEn, comp.taxNumber, comp.commercialReg, comp.country, comp.currency, companyId]);
      } else {
        const insComp = await client.query(`
          INSERT INTO companies (company_number, name_ar, name_en, tax_number, commercial_reg, country_code, currency_code, is_active)
          VALUES ($1, $2, $3, $4, $5, $6, $7, TRUE)
          RETURNING id
        `, [comp.number, comp.nameAr, comp.nameEn, comp.taxNumber, comp.commercialReg, comp.country, comp.currency]);
        companyId = insComp.rows[0].id;
      }

      // Ensure system roles exist for this company
      const standardRoles = [
        { code: 'OWNER', nameAr: 'صاحب الشركة (المالك)', desc: 'المالك والمفوض الأعلى للشركة' },
        { code: 'ADMIN', nameAr: 'مدير النظام', desc: 'صلاحية إدارة كاملة' },
        { code: 'ACCOUNTANT', nameAr: 'المحاسب المالي', desc: 'مالية وحسابات' },
        { code: 'INVENTORY_MGR', nameAr: 'مسؤول المخزون والتوريد', desc: 'مستودعات وأصناف' },
        { code: 'VIEWER', nameAr: 'المراقب المالي / المشاهد', desc: 'عرض وتقارير فقط' }
      ];

      for (const r of standardRoles) {
        await client.query(`
          INSERT INTO roles (company_id, code, name_ar, description)
          VALUES ($1, $2, $3, $4)
          ON CONFLICT (company_id, code) DO UPDATE
          SET name_ar = EXCLUDED.name_ar, description = EXCLUDED.description
        `, [companyId, r.code, r.nameAr, r.desc]);
      }

      // Ensure Branch
      let branchRes = await client.query('SELECT id FROM branches WHERE company_id = $1 AND code = $2', [companyId, comp.branchCode]);
      let branchId;
      if (branchRes.rowCount > 0) {
        branchId = branchRes.rows[0].id;
      } else {
        const insBranch = await client.query(`
          INSERT INTO branches (company_id, code, name_ar, city, is_main_branch, is_active)
          VALUES ($1, $2, $3, $4, TRUE, TRUE)
          RETURNING id
        `, [companyId, comp.branchCode, comp.branchName, comp.country === 'SA' ? 'الرياض' : 'القاهرة']);
        branchId = insBranch.rows[0].id;
      }

      // Ensure Warehouse
      let whRes = await client.query('SELECT id FROM warehouses WHERE company_id = $1 LIMIT 1', [companyId]);
      let warehouseId;
      if (whRes.rowCount > 0) {
        warehouseId = whRes.rows[0].id;
      } else {
        const insWh = await client.query(`
          INSERT INTO warehouses (company_id, branch_id, code, name_ar)
          VALUES ($1, $2, $3, $4)
          RETURNING id
        `, [companyId, branchId, 'WH-' + comp.branchCode, 'المستودع الرئيسي - ' + comp.branchName]);
        warehouseId = insWh.rows[0].id;
      }

      // Seed Users
      for (const u of comp.users) {
        const roleRes = await client.query('SELECT id FROM roles WHERE company_id = $1 AND code = $2', [companyId, u.role]);
        const roleId = roleRes.rows[0]?.id;

        // Check if user exists by username or email in company
        const existingUser = await client.query(
          'SELECT id FROM users WHERE company_id = $1 AND (LOWER(username) = LOWER($2) OR LOWER(email) = LOWER($3))',
          [companyId, u.username, u.email]
        );

        if (existingUser.rowCount > 0) {
          await client.query(`
            UPDATE users
            SET username = $1, email = $2, password_hash = $3, full_name = $4, role_id = $5, branch_id = $6, is_active = TRUE
            WHERE id = $7
          `, [u.username, u.email, hashedPassword, u.fullName, roleId, branchId, existingUser.rows[0].id]);
          console.log(`  Updated user: @${u.username} (${u.role})`);
        } else {
          await client.query(`
            INSERT INTO users (company_id, branch_id, role_id, username, email, password_hash, full_name, is_active)
            VALUES ($1, $2, $3, $4, $5, $6, $7, TRUE)
          `, [companyId, branchId, roleId, u.username, u.email, hashedPassword, u.fullName]);
          console.log(`  Created user: @${u.username} (${u.role})`);
        }
      }

      // Seed Products
      for (const p of comp.products) {
        const existingProd = await client.query(
          'SELECT id FROM products WHERE company_id = $1 AND sku = $2',
          [companyId, p.sku]
        );
        if (existingProd.rowCount > 0) {
          await client.query(`
            UPDATE products
            SET name_ar = $1, category = $2, selling_price = $3, cost_price = $4, current_qty = $5
            WHERE id = $6
          `, [p.name, p.cat, p.price, p.cost, p.qty, existingProd.rows[0].id]);
        } else {
          await client.query(`
            INSERT INTO products (company_id, branch_id, sku, name_ar, category, selling_price, cost_price, current_qty, reorder_level)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 5)
          `, [companyId, branchId, p.sku, p.name, p.cat, p.price, p.cost, p.qty]);
        }
      }

      // Seed Standard Chart of Accounts if empty
      const coaCount = await client.query('SELECT COUNT(*)::int AS cnt FROM chart_of_accounts WHERE company_id = $1', [companyId]);
      if (coaCount.rows[0].cnt === 0) {
        const accounts = [
          { code: '1101', name: 'الصندوق والخزينة الرئيسية', type: 'ASSET' },
          { code: '1102', name: 'البنك - الحساب الجاري', type: 'ASSET' },
          { code: '1103', name: 'العملاء والمدينون', type: 'ASSET' },
          { code: '1104', name: 'مخزون البضائع', type: 'ASSET' },
          { code: '2101', name: 'الموردون والدائنون', type: 'LIABILITY' },
          { code: '2102', name: 'ضريبة القيمة المضافة المستحقة', type: 'LIABILITY' },
          { code: '3101', name: 'رأس المال العامل والأرباح المبقاة', type: 'EQUITY' },
          { code: '4101', name: 'إيرادات المبيعات والخدمات', type: 'REVENUE' },
          { code: '5101', name: 'تكلفة البضاعة المباعة (COGS)', type: 'EXPENSE' },
          { code: '5201', name: 'المصروفات العمومية والإدارية', type: 'EXPENSE' }
        ];
        for (const a of accounts) {
          await client.query(`
            INSERT INTO chart_of_accounts (company_id, account_code, name_ar, account_type, level, is_postable)
            VALUES ($1, $2, $3, $4, 2, TRUE)
          `, [companyId, a.code, a.name, a.type]);
        }
      }

      // Seed License
      await client.query(`
        INSERT INTO tenant_licenses (company_id, license_code, tax_number, edition, license_status, max_active_users, max_branches, expires_at)
        VALUES ($1, $2, $3, 'ENTERPRISE', 'ACTIVE', 50, 10, NOW() + INTERVAL '10 years')
        ON CONFLICT (company_id) DO UPDATE
        SET license_status = 'ACTIVE', expires_at = NOW() + INTERVAL '10 years'
      `, [companyId, 'LIC-' + comp.number + '-ENTERPRISE-PERMANENT', comp.taxNumber]);
    }

    await client.query('COMMIT');
    console.log('Seeding finished successfully! All 3 companies and users created and persisted in PostgreSQL.');
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Seeding failed:', err);
    process.exit(1);
  } finally {
    await client.end();
  }
}

seed();
