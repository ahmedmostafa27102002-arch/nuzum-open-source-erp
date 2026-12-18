-- ============================================================================
-- الخطوة 19: وحدات التكافؤ التجاري مع دفترة (Daftra SaaS Parity) + تفعيل RLS الشامل + دور تطبيق غير Superuser
-- ============================================================================

-- 1. جدول خطط وجدولة الأقساط للعملاء (Installments Management)
CREATE TABLE IF NOT EXISTS customer_installment_plans (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    branch_id UUID REFERENCES branches(id),
    plan_code VARCHAR(40) NOT NULL,
    invoice_number VARCHAR(50) NOT NULL,
    customer_name VARCHAR(200) NOT NULL,
    total_financed_amount NUMERIC(18,2) NOT NULL CHECK (total_financed_amount > 0),
    down_payment NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    installments_count INT NOT NULL DEFAULT 6 CHECK (installments_count > 0),
    installment_amount NUMERIC(18,2) NOT NULL CHECK (installment_amount > 0),
    paid_installments INT NOT NULL DEFAULT 0,
    remaining_balance NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    next_due_date DATE NOT NULL DEFAULT CURRENT_DATE,
    status VARCHAR(30) NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'COMPLETED', 'OVERDUE')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(company_id, plan_code)
);

-- 2. جدول المبيعات المستهدفة وعمولات المندوبين (Sales Targets & Rep Commissions)
CREATE TABLE IF NOT EXISTS sales_targets_commissions (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    branch_id UUID REFERENCES branches(id),
    target_code VARCHAR(40) NOT NULL,
    sales_rep_name VARCHAR(160) NOT NULL,
    period_label VARCHAR(60) NOT NULL DEFAULT 'Q4-2026',
    target_amount NUMERIC(18,2) NOT NULL CHECK (target_amount > 0),
    achieved_amount NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    commission_rate_pct NUMERIC(5,2) NOT NULL DEFAULT 2.50,
    accrued_commission NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    status VARCHAR(30) NOT NULL DEFAULT 'IN_PROGRESS' CHECK (status IN ('IN_PROGRESS', 'TARGET_MET', 'PAID')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(company_id, target_code)
);

-- 3. جدول الحضور والانصراف والورديات والإجازات (Attendance, Shifts & Leaves)
CREATE TABLE IF NOT EXISTS hr_attendance_leaves (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    branch_id UUID REFERENCES branches(id),
    record_code VARCHAR(40) NOT NULL,
    employee_name VARCHAR(160) NOT NULL,
    record_type VARCHAR(40) NOT NULL CHECK (record_type IN ('ATTENDANCE_SHIFT', 'ANNUAL_LEAVE', 'SICK_LEAVE', 'OVERTIME', 'SALARY_ADVANCE')),
    shift_or_leave_title VARCHAR(180) NOT NULL,
    work_date DATE NOT NULL DEFAULT CURRENT_DATE,
    hours_or_days NUMERIC(6,2) NOT NULL DEFAULT 8.00,
    financial_impact NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    status VARCHAR(30) NOT NULL DEFAULT 'APPROVED' CHECK (status IN ('PENDING', 'APPROVED', 'REJECTED', 'POSTED')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(company_id, record_code)
);

-- 4. جدول الحجوزات والمواعيد ومطالبات شركات التأمين (Bookings & Insurance Claims)
CREATE TABLE IF NOT EXISTS bookings_and_insurance_claims (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    branch_id UUID REFERENCES branches(id),
    booking_code VARCHAR(40) NOT NULL,
    client_name VARCHAR(180) NOT NULL,
    service_or_unit_name VARCHAR(200) NOT NULL,
    insurance_provider VARCHAR(160),
    policy_number VARCHAR(80),
    gross_amount NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    copay_pct NUMERIC(5,2) NOT NULL DEFAULT 20.00,
    client_share NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    insurance_claim_amount NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    booking_date TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    status VARCHAR(40) NOT NULL DEFAULT 'CONFIRMED' CHECK (status IN ('CONFIRMED', 'CLAIMED', 'COLLECTED', 'CANCELLED')),
    UNIQUE(company_id, booking_code)
);

-- 5. جدول قوالب طباعة الفواتير والحقول المخصصة وبوابات الدفع SaaS (Custom Templates & SaaS Billing)
CREATE TABLE IF NOT EXISTS custom_templates_and_fields (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    template_code VARCHAR(40) NOT NULL,
    template_name VARCHAR(160) NOT NULL,
    paper_format VARCHAR(30) NOT NULL DEFAULT 'A4_TAX_INVOICE' CHECK (paper_format IN ('A4_TAX_INVOICE', 'THERMAL_80MM', 'THERMAL_58MM', 'QUOTATION_PRO')),
    custom_fields_schema JSONB NOT NULL DEFAULT '[]'::jsonb,
    show_qr_code BOOLEAN NOT NULL DEFAULT TRUE,
    show_company_stamp BOOLEAN NOT NULL DEFAULT TRUE,
    is_default BOOLEAN NOT NULL DEFAULT FALSE,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(company_id, template_code)
);

-- ============================================================================
-- تفعيل الدرع السيادي لعزل الشركات (PostgreSQL RLS) على كافة جداول التوسعة (03 -> 12)
-- ============================================================================
DO $$
DECLARE
    tbl TEXT;
    expansion_tables TEXT[] := ARRAY[
        'cost_centers', 'manufacturing_work_orders', 'manufacturing_bom_items',
        'crm_deals', 'logistics_shipments', 'quality_maintenance_tickets',
        'currencies_fx', 'procurement_rfqs', 'fiscal_period_closings',
        'wms_batches_serials', 'bank_reconciliations', 'dms_documents',
        'fpa_scenarios', 'recurring_contracts',
        'corporate_loans', 'letters_of_credit', 'grc_controls',
        'withholding_tax_records', 'omnichannel_notifications',
        'accrual_deferral_schedules', 'eosb_gratuity_provisions', 'three_way_match_vouchers',
        'letters_of_guarantee', 'legal_cases_litigation', 'customer_loyalty_wallets',
        'employee_okr_reviews', 'field_service_missions', 'treasury_investments',
        'customer_installment_plans', 'sales_targets_commissions',
        'hr_attendance_leaves', 'bookings_and_insurance_claims', 'custom_templates_and_fields'
    ];
BEGIN
    FOREACH tbl IN ARRAY expansion_tables LOOP
        EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY;', tbl);
        EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY;', tbl);
        EXECUTE format('DROP POLICY IF EXISTS tenant_isolation_policy ON %I;', tbl);
        EXECUTE format(
            'CREATE POLICY tenant_isolation_policy ON %I ' ||
            'USING (company_id = NULLIF(current_setting(''app.current_company_id'', true), '''')::uuid) ' ||
            'WITH CHECK (company_id = NULLIF(current_setting(''app.current_company_id'', true), '''')::uuid);',
            tbl
        );
    END LOOP;

    -- جدول المعاملات بين الشركات الشقيقة uses holding_group_id
    ALTER TABLE intercompany_transactions ENABLE ROW LEVEL SECURITY;
    ALTER TABLE intercompany_transactions FORCE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS tenant_isolation_policy ON intercompany_transactions;
    CREATE POLICY tenant_isolation_policy ON intercompany_transactions
        USING (holding_group_id = NULLIF(current_setting('app.current_company_id', true), '')::uuid)
        WITH CHECK (holding_group_id = NULLIF(current_setting('app.current_company_id', true), '')::uuid);
END $$;

-- ============================================================================
-- إنشاء مستخدم تطبيق غير Superuser (nuzum_app) بدون صلاحية BYPASSRLS لضمان عمل RLS فعلياً
-- ============================================================================
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nuzum_app') THEN
        CREATE ROLE nuzum_app WITH NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
    END IF;
    GRANT USAGE ON SCHEMA public TO nuzum_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO nuzum_app;
    GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO nuzum_app;
END $$;

-- ============================================================================
-- دوال SECURITY DEFINER الآمنة لتمهيد مصادقة الجلسات قبل تعيين سياق RLS (Pre-Auth Bootstrap)
-- ============================================================================
CREATE OR REPLACE FUNCTION resolve_login_tenant_company_id(p_email TEXT, p_tax_number TEXT DEFAULT NULL)
RETURNS UUID AS $$
DECLARE
    v_comp_id UUID;
BEGIN
    SELECT u.company_id INTO v_comp_id
    FROM users u
    JOIN companies c ON c.id = u.company_id
    WHERE LOWER(u.email) = LOWER(TRIM(p_email))
      AND (p_tax_number IS NULL OR c.tax_number = p_tax_number)
    LIMIT 1;
    RETURN v_comp_id;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

CREATE OR REPLACE FUNCTION resolve_session_tenant_company_id(p_refresh_token_hash TEXT)
RETURNS UUID AS $$
DECLARE
    v_comp_id UUID;
BEGIN
    SELECT company_id INTO v_comp_id
    FROM user_sessions
    WHERE refresh_token_hash = p_refresh_token_hash
    LIMIT 1;
    RETURN v_comp_id;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

GRANT EXECUTE ON FUNCTION resolve_login_tenant_company_id(TEXT, TEXT) TO nuzum_app;
GRANT EXECUTE ON FUNCTION resolve_session_tenant_company_id(TEXT) TO nuzum_app;
GRANT EXECUTE ON FUNCTION set_tenant_context(UUID) TO nuzum_app;

-- تحديث إحصائيات المخطط الاستعلامي (Query Planner Statistics) للجداول المليونية (7M+ Rows)
ANALYZE journal_entries;
ANALYZE journal_entry_lines;
ANALYZE accounting_entries;
ANALYZE journal_lines;


-- ============================================================================
-- الخطوة 20: محرك التسعير السحابي متعدد العملات (EGP / SAR / USD) وعدادات الاستهلاك وبوابات الدفع
-- (Daftra-Style Self-Serve SaaS + Odoo-Style Modular Expansion)
-- ============================================================================
CREATE TABLE IF NOT EXISTS saas_pricing_plans (
    plan_code VARCHAR(40) PRIMARY KEY,
    name_ar VARCHAR(160) NOT NULL,
    name_en VARCHAR(160) NOT NULL,
    target_segment_ar TEXT NOT NULL,
    monthly_egp NUMERIC(12,2) NOT NULL,
    annual_egp NUMERIC(12,2) NOT NULL,
    monthly_sar NUMERIC(12,2) NOT NULL,
    annual_sar NUMERIC(12,2) NOT NULL,
    monthly_usd NUMERIC(12,2) NOT NULL,
    annual_usd NUMERIC(12,2) NOT NULL,
    extra_user_monthly_sar NUMERIC(10,2) NOT NULL DEFAULT 65.00,
    extra_user_monthly_usd NUMERIC(10,2) NOT NULL DEFAULT 18.00,
    extra_user_monthly_egp NUMERIC(10,2) NOT NULL DEFAULT 400.00,
    max_users INT NOT NULL,
    max_branches INT NOT NULL,
    max_monthly_invoices INT NOT NULL,
    included_modules TEXT[] NOT NULL,
    payment_gateways TEXT[] NOT NULL DEFAULT ARRAY['MOYASAR_MADA_KSA', 'STRIPE_GLOBAL_USD', 'PAYMOB_FAWRY_EG'],
    is_popular BOOLEAN NOT NULL DEFAULT FALSE,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO saas_pricing_plans (
    plan_code, name_ar, name_en, target_segment_ar,
    monthly_egp, annual_egp, monthly_sar, annual_sar, monthly_usd, annual_usd,
    extra_user_monthly_sar, extra_user_monthly_usd, extra_user_monthly_egp,
    max_users, max_branches, max_monthly_invoices, included_modules, is_popular
) VALUES
    (
        'GROWTH_CORE',
        'باقة النمو التجاري (Growth Core)',
        'Nuzum Growth Core',
        'للشركات التجارية والخدمية الصغيرة والمتوسطة (محاسبة + مبيعات + مخزون + نقاط بيع)',
        2450.00, 24500.00,
        299.00,  2990.00,
        79.00,   790.00,
        45.00,   12.00,   250.00,
        5, 2, 500,
        ARRAY['ACCOUNTING','SALES','INVENTORY','POS','PARTNERS'],
        FALSE
    ),
    (
        'BUSINESS_PRO',
        'باقة الأعمال والامتثال الضريبي (Business Pro + ZATCA/ETA)',
        'Nuzum Business Pro (ZATCA Phase 2 & ETA v1.0)',
        'للشركات المتوسطة والمصانع والمقاولات (شاملة الفاتورة الإلكترونية ZATCA المرحلة 2 وETA وشؤون الموظفين)',
        4900.00, 49000.00,
        599.00,  5990.00,
        159.00,  1590.00,
        65.00,   18.00,   400.00,
        15, 5, 7000,
        ARRAY['ACCOUNTING','SALES','INVENTORY','POS','HR','SECTORS','ETA_EINVOICE','ZATCA_PHASE2','MANUFACTURING','CRM_LOGISTICS','TREASURY'],
        TRUE
    ),
    (
        'ENTERPRISE_HOLDING',
        'الباقة المؤسسية والشركات القابضة (Enterprise & IFRS 10)',
        'Nuzum Enterprise Holding',
        'للمجموعات القابضة والشركات متعددة الفروع والدول (شاملة القوائم الموحدة IFRS 10 والاعتمادات المستندية وذكاء الأعمال)',
        11500.00, 115000.00,
        1299.00,  12990.00,
        349.00,   3490.00,
        85.00,    24.00,    600.00,
        50, 25, 25000,
        ARRAY['ALL_32_MODULES','IFRS10_CONSOLIDATION','ZATCA_PHASE2','ETA_EINVOICE','DEDICATED_SLA','CUSTOM_WORKFLOWS'],
        FALSE
    )
ON CONFLICT (plan_code) DO UPDATE SET
    monthly_egp = EXCLUDED.monthly_egp,
    annual_egp = EXCLUDED.annual_egp,
    monthly_sar = EXCLUDED.monthly_sar,
    annual_sar = EXCLUDED.annual_sar,
    monthly_usd = EXCLUDED.monthly_usd,
    annual_usd = EXCLUDED.annual_usd,
    max_users = EXCLUDED.max_users,
    max_branches = EXCLUDED.max_branches,
    max_monthly_invoices = EXCLUDED.max_monthly_invoices,
    updated_at = NOW();

CREATE TABLE IF NOT EXISTS saas_subscription_invoices (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    invoice_code VARCHAR(50) NOT NULL UNIQUE,
    plan_code VARCHAR(40) NOT NULL,
    billing_cycle VARCHAR(20) NOT NULL CHECK (billing_cycle IN ('MONTHLY', 'ANNUAL')),
    billing_currency CHAR(3) NOT NULL CHECK (billing_currency IN ('EGP', 'SAR', 'USD')),
    base_amount NUMERIC(12,2) NOT NULL,
    extra_seats INT NOT NULL DEFAULT 0,
    extra_seats_amount NUMERIC(12,2) NOT NULL DEFAULT 0.00,
    tax_amount NUMERIC(12,2) NOT NULL DEFAULT 0.00,
    total_paid NUMERIC(12,2) NOT NULL,
    payment_gateway VARCHAR(40) NOT NULL DEFAULT 'MOYASAR_MADA_KSA',
    payment_reference VARCHAR(120) NOT NULL,
    status VARCHAR(30) NOT NULL DEFAULT 'PAID',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE saas_subscription_invoices ENABLE ROW LEVEL SECURITY;
ALTER TABLE saas_subscription_invoices FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_policy ON saas_subscription_invoices;
CREATE POLICY tenant_isolation_policy ON saas_subscription_invoices
    USING (company_id = NULLIF(current_setting('app.current_company_id', true), '')::uuid)
    WITH CHECK (company_id = NULLIF(current_setting('app.current_company_id', true), '')::uuid);

GRANT SELECT ON saas_pricing_plans TO nuzum_app;
GRANT SELECT, INSERT, UPDATE ON saas_subscription_invoices TO nuzum_app;

-- ============================================================================
-- الخطوة 21: جداول إغلاق دورة الدفع السحابي (Checkout Sessions, Subscriptions & Webhook Logs)
-- ============================================================================
ALTER TABLE tenant_licenses ADD COLUMN IF NOT EXISTS current_period_end TIMESTAMPTZ DEFAULT (NOW() + INTERVAL '14 days');

CREATE TABLE IF NOT EXISTS saas_checkout_sessions (
    session_id VARCHAR(80) PRIMARY KEY,
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    edition VARCHAR(50) NOT NULL DEFAULT 'BUSINESS_PRO',
    billing_cycle VARCHAR(20) NOT NULL DEFAULT 'ANNUAL' CHECK (billing_cycle IN ('MONTHLY', 'ANNUAL')),
    currency CHAR(3) NOT NULL CHECK (currency IN ('SAR', 'AED', 'USD', 'EGP')),
    total_amount NUMERIC(14,2) NOT NULL CHECK (total_amount > 0),
    max_active_users INT NOT NULL DEFAULT 15,
    max_branches INT NOT NULL DEFAULT 5,
    max_monthly_invoices INT NOT NULL DEFAULT 7000,
    customer_email VARCHAR(180),
    status VARCHAR(30) NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'COMPLETED', 'EXPIRED')),
    expires_at TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '30 minutes'),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS saas_subscriptions (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    checkout_session_id VARCHAR(80) REFERENCES saas_checkout_sessions(session_id),
    gateway VARCHAR(30) NOT NULL CHECK (gateway IN ('MOYASAR', 'STRIPE', 'PAYMOB')),
    gateway_transaction_id VARCHAR(120) NOT NULL UNIQUE,
    edition VARCHAR(50) NOT NULL,
    billing_cycle VARCHAR(20) NOT NULL,
    currency CHAR(3) NOT NULL,
    amount_paid NUMERIC(14,2) NOT NULL,
    max_active_users INT NOT NULL,
    max_branches INT NOT NULL,
    status VARCHAR(30) NOT NULL DEFAULT 'ACTIVE',
    current_period_start TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    current_period_end TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS saas_webhook_logs (
    id BIGSERIAL PRIMARY KEY,
    webhook_id VARCHAR(128) NOT NULL UNIQUE,
    gateway VARCHAR(30) NOT NULL CHECK (gateway IN ('MOYASAR', 'STRIPE', 'PAYMOB')),
    event_type VARCHAR(80) NOT NULL,
    company_id UUID REFERENCES companies(id) ON DELETE SET NULL,
    checkout_session_id VARCHAR(80),
    signature_valid BOOLEAN NOT NULL DEFAULT FALSE,
    processing_status VARCHAR(40) NOT NULL CHECK (processing_status IN ('PROVISIONED', 'REJECTED', 'PROCESSED', 'DUPLICATE_IGNORED', 'REJECTED_INVALID_SIGNATURE', 'FAILED')),
    http_status INT NOT NULL,
    error_message TEXT,
    raw_payload JSONB NOT NULL,
    execution_ms INT NOT NULL DEFAULT 0,
    received_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_saas_webhook_logs_gateway_received ON saas_webhook_logs(gateway, received_at DESC);
CREATE INDEX IF NOT EXISTS idx_saas_subscriptions_company_status ON saas_subscriptions(company_id, status, current_period_end DESC);

GRANT SELECT, INSERT, UPDATE ON saas_checkout_sessions TO nuzum_app;
GRANT SELECT, INSERT, UPDATE ON saas_subscriptions TO nuzum_app;
GRANT SELECT, INSERT, UPDATE ON saas_webhook_logs TO nuzum_app;
GRANT USAGE, SELECT ON SEQUENCE saas_webhook_logs_id_seq TO nuzum_app;
