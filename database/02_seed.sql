-- ============================================================================
-- بيانات التأسيس الأولية المتوازنة 100% (Balanced Seed Data - v4.0 Production Base)
-- إجمالي المدين = 8,018,000.00 ج.م | إجمالي الدائن = 8,018,000.00 ج.م (فارق = 0.00)
-- ============================================================================
DO $$
DECLARE
    v_company_id UUID := '11111111-1111-1111-1111-111111111111';
    v_branch_cai UUID := '22222222-2222-2222-2222-222222222201';
    v_branch_alx UUID := '22222222-2222-2222-2222-222222222202';
    v_branch_ryd UUID := '22222222-2222-2222-2222-222222222203';
    v_role_admin UUID := '33333333-3333-3333-3333-333333333301';
    v_role_acc   UUID := '33333333-3333-3333-3333-333333333302';
    v_role_inv   UUID := '33333333-3333-3333-3333-333333333303';
    v_role_view  UUID := '33333333-3333-3333-3333-333333333304';
    v_user_admin UUID := '44444444-4444-4444-4444-444444444401';
    v_user_acc   UUID := '44444444-4444-4444-4444-444444444402';
    v_user_inv   UUID := '44444444-4444-4444-4444-444444444403';
    v_user_view  UUID := '44444444-4444-4444-4444-444444444404';
    v_open_je_id UUID := '55555555-5555-5555-5555-555555555501';
    v_cust_delta UUID := '66666666-6666-6666-6666-666666666601';
    v_supp_arab  UUID := '66666666-6666-6666-6666-666666666602';
    v_mod TEXT;
    v_all_modules TEXT[] := ARRAY[
        'dashboard', 'companies', 'rbac', 'accounting', 'sales', 'inventory', 'pos', 'hr',
        'sectors', 'einvoice', 'statements', 'treasury', 'manufacturing', 'saas_portal',
        'crm_logistics', 'fx_rfq_closing', 'wms_recon_dms', 'fpa_recurring_bi',
        'loans_lc_grc', 'consolidation_wht_notif', 'accruals_eosb_3way',
        'esg_legal_loyalty', 'lms_fieldservice_treasury_invest', 'command_center_launch'
    ];
    -- Seed accounts are disabled. Provision a real administrator through the registration API.
    v_default_pass_hash TEXT := 'DISABLED_SHARED_DEMO_ACCOUNT_REQUIRES_ADMIN_BOOTSTRAP';
BEGIN
    -- تفعيل سياق RLS للشركة التأسيسية قبل الإدراج
    PERFORM set_config('app.current_company_id', v_company_id::text, true);

    INSERT INTO companies (id, name_ar, name_en, tax_number, commercial_reg, country_code, currency_code, default_vat_rate, subscription_plan)
    VALUES (v_company_id, 'مجموعة النيل والخليج للتجارة والتقنية والمقاولات ش.م.م', 'Nile & Gulf ERP Group', '310492881', '109482-القاهرة', 'EG', 'EGP', 14.00, 'BUSINESS_PRO')
    ON CONFLICT (id) DO NOTHING;

    INSERT INTO tenant_licenses (license_code, company_id, tax_number, edition, license_status, trial_started_at, trial_ends_at, expires_at, max_active_users, max_concurrent_sessions, max_branches, max_trial_invoices)
    VALUES ('LIC-EG-DEFAULT-2026', v_company_id, '310492881', 'BUSINESS_PRO', 'ACTIVE', NOW(), NOW() + INTERVAL '365 days', NOW() + INTERVAL '365 days', 25, 10, 8, 7000)
    ON CONFLICT (company_id) DO NOTHING;

    INSERT INTO branches (id, company_id, code, eta_branch_id, name_ar, city, manager_name, is_main_branch)
    VALUES
        (v_branch_cai, v_company_id, 'BR-CAI', '0', 'فرع القاهرة الرئيسي', 'القاهرة', 'م. أحمد عبد الرحمن', TRUE),
        (v_branch_alx, v_company_id, 'BR-ALX', '1', 'فرع الإسكندرية', 'الإسكندرية', 'أ. كريم محمود', FALSE),
        (v_branch_ryd, v_company_id, 'BR-RYD', '2', 'فرع الرياض الإقليمي', 'الرياض', 'م. فهد العتيبي', FALSE)
    ON CONFLICT (company_id, code) DO NOTHING;

    INSERT INTO warehouses (company_id, branch_id, code, name_ar)
    VALUES
        (v_company_id, v_branch_cai, 'WH-CAI', 'المستودع المركزي - القاهرة'),
        (v_company_id, v_branch_alx, 'WH-ALX', 'مستودع الإسكندرية اللوجستي'),
        (v_company_id, v_branch_ryd, 'WH-RYD', 'مستودع الرياض الإقليمي')
    ON CONFLICT (company_id, code) DO NOTHING;

    INSERT INTO roles (id, company_id, code, name_ar, description, is_system_role)
    VALUES
        (v_role_admin, v_company_id, 'ADMIN', 'مدير النظام', 'صلاحية كاملة لإدارة المستخدمين والفروع والإعدادات ومراجعة جميع العمليات', TRUE),
        (v_role_acc,   v_company_id, 'ACCOUNTANT', 'المحاسب العام', 'إدارة الحسابات والقيود اليومية المتوازنة والفواتير والتقارير المالية', TRUE),
        (v_role_inv,   v_company_id, 'INVENTORY_MGR', 'مسؤول المخزون', 'إدارة المنتجات والمستودعات والكميات وحد إعادة الطلب وحركات المخزون', TRUE),
        (v_role_view,  v_company_id, 'VIEWER', 'المستخدم المشاهد', 'الاطلاع على البيانات والتقارير دون تعديلها', TRUE)
    ON CONFLICT (company_id, code) DO NOTHING;

    -- تأسيس مصفوفة الصلاحيات الكاملة للأدوار الأربعة
    FOREACH v_mod IN ARRAY v_all_modules LOOP
        INSERT INTO role_permissions (role_id, module_key, can_view, can_create, can_edit, can_delete, can_post, can_approve)
        VALUES
            (v_role_admin, v_mod, TRUE, TRUE, TRUE, TRUE, TRUE, TRUE),
            (v_role_acc,   v_mod, TRUE,
                v_mod IN ('accounting','sales','pos','hr','sectors','einvoice','fx_rfq_closing','fpa_recurring_bi','loans_lc_grc','consolidation_wht_notif','accruals_eosb_3way','esg_legal_loyalty'),
                v_mod IN ('accounting','sales','fx_rfq_closing','accruals_eosb_3way'),
                FALSE,
                v_mod IN ('accounting','sales','hr','sectors','fx_rfq_closing','wms_recon_dms','fpa_recurring_bi','loans_lc_grc','consolidation_wht_notif','accruals_eosb_3way','esg_legal_loyalty','lms_fieldservice_treasury_invest'),
                v_mod IN ('einvoice','fx_rfq_closing','accruals_eosb_3way')
            ),
            (v_role_inv,   v_mod,
                v_mod IN ('dashboard','inventory','pos','manufacturing','crm_logistics','wms_recon_dms'),
                v_mod IN ('inventory','pos','manufacturing','crm_logistics','wms_recon_dms'),
                v_mod IN ('inventory','manufacturing','crm_logistics','wms_recon_dms'),
                FALSE, FALSE, FALSE
            ),
            (v_role_view,  v_mod, TRUE, FALSE, FALSE, FALSE, FALSE, FALSE)
        ON CONFLICT (role_id, module_key) DO NOTHING;
    END LOOP;

    -- إنشاء المستخدمين القياسيين للشركة
    INSERT INTO users (id, company_id, branch_id, role_id, full_name, email, password_hash, is_active)
    VALUES
        (v_user_admin, v_company_id, v_branch_cai, v_role_admin, 'م. أحمد عبد الرحمن (مدير النظام)', 'admin@nuzum-erp.com', v_default_pass_hash, FALSE),
        (v_user_acc,   v_company_id, v_branch_cai, v_role_acc,   'أ. ندى شريف (رئيس الحسابات)', 'accountant@nuzum-erp.com', v_default_pass_hash, FALSE),
        (v_user_inv,   v_company_id, v_branch_alx, v_role_inv,   'أ. وائل الصاوي (مدير المخازن)', 'inventory@nuzum-erp.com', v_default_pass_hash, FALSE),
        (v_user_view,  v_company_id, v_branch_cai, v_role_view,  'د. طارق علام (المراجع القانوني)', 'auditor@nuzum-erp.com', v_default_pass_hash, FALSE)
    ON CONFLICT (company_id, email) DO NOTHING;

    -- Also disable these accounts on databases that already ran an earlier seed.
    UPDATE users
       SET is_active = FALSE,
           password_hash = v_default_pass_hash
     WHERE company_id = v_company_id
       AND email IN ('admin@nuzum-erp.com', 'accountant@nuzum-erp.com',
                     'inventory@nuzum-erp.com', 'auditor@nuzum-erp.com');

    -- شجرة الحسابات المتوازنة بالقرش:
    -- إجمالي المدين = 8,018,000.00 | إجمالي الدائن = 8,018,000.00
    INSERT INTO chart_of_accounts (company_id, account_code, name_ar, account_type, level, normal_balance, current_debit, current_credit)
    VALUES
        (v_company_id, '1101', 'النقدية بالصندوق والخزينة الرئيسية', 'ASSET', 2, 'DEBIT', 1080000.00, 245000.00),
        (v_company_id, '1102', 'البنك التجاري الدولي - حساب جاري شركات', 'ASSET', 2, 'DEBIT', 1850000.00, 620000.00),
        (v_company_id, '1103', 'العملاء والمدينون التجاريون', 'ASSET', 2, 'DEBIT', 640000.00, 210000.00),
        (v_company_id, '1104', 'مخزون البضائع والمستودعات', 'ASSET', 2, 'DEBIT', 1120000.00, 390000.00),
        (v_company_id, '1201', 'الأصول الثابتة (معدات وعقارات وأجهزة)', 'ASSET', 2, 'DEBIT', 1850000.00, 277500.00),
        (v_company_id, '2101', 'الموردون والدائنون التجاريون', 'LIABILITY', 2, 'CREDIT', 180000.00, 720000.00),
        (v_company_id, '2102', 'مصلحة الضرائب - ضريبة القيمة المضافة المستحقة', 'LIABILITY', 2, 'CREDIT', 45000.00, 268000.00),
        (v_company_id, '2103', 'الهيئة القومية للتأمينات والرواتب المستحقة', 'LIABILITY', 2, 'CREDIT', 95000.00, 195000.00),
        (v_company_id, '2104', 'مصلحة الضرائب - ضريبة الخصم والتحصيل (نموذج 41)', 'LIABILITY', 2, 'CREDIT', 0.00, 0.00),
        (v_company_id, '3101', 'رأس المال العامل وحقوق الملكية', 'EQUITY', 2, 'CREDIT', 0.00, 2500000.00),
        (v_company_id, '3102', 'الأرباح المبقاة والاحتياطيات القانونية', 'EQUITY', 2, 'CREDIT', 0.00, 0.00),
        (v_company_id, '4101', 'إيرادات المبيعات والتوريدات المعتمدة', 'REVENUE', 2, 'CREDIT', 0.00, 1980000.00),
        (v_company_id, '4102', 'إيرادات مستخلصات المقاولات وإيجارات العقارات', 'REVENUE', 2, 'CREDIT', 0.00, 612500.00),
        (v_company_id, '5101', 'تكلفة البضاعة المباعة والمشتريات', 'EXPENSE', 2, 'DEBIT', 690000.00, 0.00),
        (v_company_id, '5102', 'مصروفات الرواتب والأجور والتأمينات', 'EXPENSE', 2, 'DEBIT', 345000.00, 0.00),
        (v_company_id, '5103', 'مصروفات التشغيل وإهلاك الأصول الثابتة', 'EXPENSE', 2, 'DEBIT', 123000.00, 0.00)
    ON CONFLICT (company_id, account_code) DO NOTHING;

    -- تسجيل القيد الافتتاحي المجمع المتوازن (8,018,000.00 مدين = 8,018,000.00 دائن) مع سطوره في journal_entry_lines
    IF NOT EXISTS (SELECT 1 FROM journal_entries WHERE id = v_open_je_id) THEN
        INSERT INTO journal_entries (id, company_id, branch_id, entry_number, entry_date, source_module, source_reference, description, total_debit, total_credit, status, created_by)
        VALUES (v_open_je_id, v_company_id, v_branch_cai, 'JE-OPEN-2026', '2026-01-01', 'OPENING_BALANCE', 'SEED-2026', 'القيد الافتتاحي المتوازن للأرصدة التأسيسية وميزان المراجعة', 8018000.00, 8018000.00, 'POSTED', v_user_admin);

        INSERT INTO journal_entry_lines (journal_entry_id, account_id, description, debit, credit)
        SELECT v_open_je_id, id, 'رصيد تأسيسي مدين - ' || name_ar, current_debit, 0
        FROM chart_of_accounts
        WHERE company_id = v_company_id AND current_debit > 0;

        INSERT INTO journal_entry_lines (journal_entry_id, account_id, description, debit, credit)
        SELECT v_open_je_id, id, 'رصيد تأسيسي دائن - ' || name_ar, 0, current_credit
        FROM chart_of_accounts
        WHERE company_id = v_company_id AND current_credit > 0;
    END IF;

    -- تأسيس الأصناف القياسية (Products)
    INSERT INTO products (company_id, branch_id, sku, barcode, eta_code_type, eta_item_code, eta_unit_type, name_ar, category, unit, cost_price, selling_price, current_qty, reorder_level)
    VALUES
        (v_company_id, v_branch_cai, 'PRD-101', '6221000001018', 'EGS', 'EG-310492881-PRD101', 'EA', 'خادم سحابي قياسي Rack Server G11', 'أجهزة وشبكات', 'وحدة', 24000.00, 32000.00, 25.00, 5.00),
        (v_company_id, v_branch_cai, 'PRD-102', '6221000001025', 'EGS', 'EG-310492881-PRD102', 'EA', 'نقطة بيع كاشير ذكية مع طابعة حرارية POS Pro', 'أنظمة نقاط البيع', 'جهاز', 6500.00, 9500.00, 40.00, 8.00),
        (v_company_id, v_branch_alx, 'PRD-103', '6221000001032', 'EGS', 'EG-310492881-PRD103', 'EA', 'وحدة تحكم صناعية PLC للخطوط الإنتاجية', 'مكونات تصنيع', 'قطعة', 3200.00, 4800.00, 4.00, 10.00),
        (v_company_id, v_branch_cai, 'PRD-104', '6221000001049', 'EGS', 'EG-310492881-PRD104', 'EA', 'قارئ باركود ليزر صناعي لاسلكي 2D', 'أنظمة نقاط البيع', 'جهاز', 1650.00, 2500.00, 30.00, 8.00)
    ON CONFLICT (company_id, sku) DO NOTHING;

    -- تأسيس العملاء والموردين (Partners)
    INSERT INTO partners (id, company_id, partner_type, eta_receiver_type, code, name_ar, category, tax_number, phone, governorate, region_city, current_balance)
    VALUES
        (v_cust_delta, v_company_id, 'CUSTOMER', 'B', 'CUST-101', 'شركة الدلتا للتوريدات والمقاولات ش.م.م', 'قطاع المقاولات', '412901332', '01001122334', 'القاهرة', 'مدينة نصر', 250000.00),
        (uuid_generate_v4(), v_company_id, 'CUSTOMER', 'B', 'CUST-102', 'مجموعة الأمل التجارية للاستيراد والتوزيع', 'تجارة الجملة', '518290441', '01005566778', 'الإسكندرية', 'سموحة', 180000.00),
        (v_supp_arab, v_company_id, 'SUPPLIER', 'B', 'SUPP-201', 'الشركة العربية لتكنولوجيا المعلومات والأنظمة', 'مورد أجهزة', '619402118', '01223344556', 'القاهرة', 'المعادي', 340000.00),
        (uuid_generate_v4(), v_company_id, 'SUPPLIER', 'B', 'SUPP-202', 'مصنع الرواد للصناعات الهندسية والكابلات', 'مورد صناعي', '729104553', '01119988776', 'الجيزة', 'السادس من أكتوبر', 200000.00)
    ON CONFLICT (company_id, code) DO NOTHING;

    -- تأسيس الفواتير الافتتاحية المرجعية (Sales & Purchase Invoices)
    INSERT INTO invoices (company_id, branch_id, partner_id, invoice_number, invoice_type, eta_document_type, invoice_date, total_sales_amount, subtotal, tax_amount, wht_rate, wht_tax_amount, total_amount, payment_status, einvoice_status, einvoice_uuid, journal_entry_id, created_by)
    VALUES
        (v_company_id, v_branch_cai, v_cust_delta, 'INV-901', 'SALES', 'I', '2026-10-15', 64000.00, 64000.00, 8960.00, 0.00, 0.00, 72960.00, 'PAID', 'VALID', 'ETA-UUID-INV901-VALID', v_open_je_id, v_user_admin),
        (v_company_id, v_branch_cai, v_supp_arab,  'PUR-401', 'PURCHASE', 'I', '2026-10-16', 48000.00, 48000.00, 6720.00, 1.00, 480.00, 54240.00, 'CREDIT', 'VALID', 'ETA-UUID-PUR401-VALID', v_open_je_id, v_user_admin)
    ON CONFLICT (company_id, invoice_number) DO NOTHING;

    -- بيانات أولية للأولوية 3: الموظفون، المشاريع، العقارات، والأصول الثابتة
    INSERT INTO employees (company_id, branch_id, emp_code, full_name, job_title, department, base_salary, allowances, social_insurance_deduction)
    VALUES
        (v_company_id, v_branch_cai, 'EMP-101', 'م. سامح عبد العزيز', 'مدير مشروعات تقنية', 'المشاريع', 28000.00, 6500.00, 2400.00),
        (v_company_id, v_branch_cai, 'EMP-102', 'أ. ندى شريف', 'رئيس حسابات ومراجعة', 'الإدارة المالية', 22000.00, 4000.00, 1950.00),
        (v_company_id, v_branch_alx, 'EMP-103', 'أ. وائل الصاوي', 'مشرف مستودعات وإمداد', 'المخزون', 14500.00, 2500.00, 1300.00)
    ON CONFLICT (company_id, emp_code) DO NOTHING;

    INSERT INTO contracting_projects (company_id, branch_id, project_code, project_name, client_name, contract_value, billed_amount, completion_pct)
    VALUES
        (v_company_id, v_branch_cai, 'PRJ-2026-01', 'تجهيز البنية التحتية الرقمية لأبراج العاصمة', 'مؤسسة البنيان للمقاولات والتطوير', 2400000.00, 1350000.00, 62.00)
    ON CONFLICT (company_id, project_code) DO NOTHING;

    INSERT INTO real_estate_units (company_id, unit_code, property_name, unit_type, purpose, annual_rent_or_price, occupancy_status, tenant_or_buyer)
    VALUES
        (v_company_id, 'RE-A101', 'برج النيل الإداري - التجمع الخامس', 'مقر إداري ذكي', 'إيجار سنوي', 360000.00, 'OCCUPIED', 'شركة دلتا للاستشارات الهندسية')
    ON CONFLICT (company_id, unit_code) DO NOTHING;

    INSERT INTO fixed_assets (company_id, branch_id, asset_code, asset_name, purchase_date, purchase_cost, depreciation_rate, accumulated_depreciation, net_book_value)
    VALUES
        (v_company_id, v_branch_cai, 'AST-001', 'أسطول سيارات التوزيع اللوجستي (3 مركبات)', '2025-01-15', 1850000.00, 15.00, 277500.00, 1572500.00)
    ON CONFLICT (company_id, asset_code) DO NOTHING;
END $$;
