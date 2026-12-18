-- ============================================================================
-- نظام "نُظُم" (Nuzum Cloud ERP v3.1 - Patched Production Base)
-- PostgreSQL 15+ Multi-Tenant SaaS Schema (Strict RLS + Deferred Double-Entry Trigger + ETA v1.0)
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- ============================================================================
-- الأولوية 1: النواة التأسيسية، الشركات، الفروع، التراخيص (مع التجربة المجانية 14 يوم)، والجلسات
-- ============================================================================

CREATE TABLE companies (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    name_ar VARCHAR(200) NOT NULL,
    name_en VARCHAR(200),
    tax_number VARCHAR(50) NOT NULL UNIQUE, -- رقم التسجيل الضريبي المصري (9 أرقام - فريد لمنع تكرار التجربة المجانية)
    commercial_reg VARCHAR(50),
    taxpayer_activity_code VARCHAR(10) NOT NULL DEFAULT '6201', -- كود النشاط الضريبي ISIC (4 أرقام)
    country_code CHAR(2) NOT NULL DEFAULT 'EG', -- 'EG' (مصر - ETA) أو 'SA' (السعودية - ZATCA)
    governorate VARCHAR(80) NOT NULL DEFAULT 'القاهرة',
    region_city VARCHAR(80) NOT NULL DEFAULT 'القاهرة الجديدة',
    street VARCHAR(180) NOT NULL DEFAULT 'شارع التسعين الشمالي',
    building_number VARCHAR(30) NOT NULL DEFAULT '14',
    postal_code VARCHAR(20) DEFAULT '11835',
    currency_code CHAR(3) NOT NULL DEFAULT 'EGP',
    default_vat_rate NUMERIC(5,2) NOT NULL DEFAULT 14.00,
    subscription_plan VARCHAR(50) NOT NULL DEFAULT 'TRIAL_14_DAYS',
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE branches (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    code VARCHAR(30) NOT NULL,
    eta_branch_id VARCHAR(15) NOT NULL DEFAULT '0', -- كود الفرع لدى مصلحة الضرائب المصرية ('0' للمقر الرئيسي)
    name_ar VARCHAR(150) NOT NULL,
    governorate VARCHAR(80) NOT NULL DEFAULT 'القاهرة',
    city VARCHAR(100) NOT NULL,
    street VARCHAR(180) DEFAULT 'الشارع التجاري الرئيسي',
    building_number VARCHAR(30) DEFAULT '1',
    address TEXT,
    phone VARCHAR(30),
    manager_name VARCHAR(120),
    is_main_branch BOOLEAN NOT NULL DEFAULT FALSE,
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(company_id, code)
);

-- جدول حماية الملكية الفكرية والتراخيص المشفرة + محرك التجربة المجانية 14 يوماً (Trial & Ed25519 License Guard)
CREATE TABLE tenant_licenses (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    license_code VARCHAR(60) NOT NULL UNIQUE,
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    tax_number VARCHAR(50) NOT NULL UNIQUE, -- ربط التجربة بالرقم الضريبي لمنع إعادة التسجيل اللانهائي
    edition VARCHAR(50) NOT NULL DEFAULT 'BUSINESS_PRO',
    license_status VARCHAR(25) NOT NULL DEFAULT 'TRIAL' CHECK (license_status IN ('TRIAL', 'ACTIVE', 'EXPIRED_READONLY', 'REVOKED')),
    trial_started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    trial_ends_at TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '14 days'),
    has_used_trial BOOLEAN NOT NULL DEFAULT TRUE,
    allowed_domains TEXT[] NOT NULL DEFAULT ARRAY['localhost', 'app.nuzum-erp.com'],
    hardware_fingerprint VARCHAR(128),
    max_active_users INT NOT NULL DEFAULT 25,
    max_concurrent_sessions INT NOT NULL DEFAULT 10,
    max_branches INT NOT NULL DEFAULT 8,
    max_trial_invoices INT NOT NULL DEFAULT 50,
    enabled_modules TEXT[] NOT NULL DEFAULT ARRAY['ACCOUNTING','SALES','INVENTORY','POS','HR','SECTORS','ETA_EINVOICE','IFRS10'],
    issued_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '14 days'),
    ed25519_signature TEXT,
    last_heartbeat_at TIMESTAMPTZ DEFAULT NOW(),
    is_revoked BOOLEAN NOT NULL DEFAULT FALSE,
    UNIQUE(company_id)
);

CREATE TABLE roles (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    code VARCHAR(40) NOT NULL, -- 'ADMIN', 'ACCOUNTANT', 'INVENTORY_MGR', 'VIEWER'
    name_ar VARCHAR(100) NOT NULL,
    description TEXT,
    is_system_role BOOLEAN NOT NULL DEFAULT FALSE,
    UNIQUE(company_id, code)
);

CREATE TABLE role_permissions (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    role_id UUID NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
    module_key VARCHAR(50) NOT NULL,
    can_view BOOLEAN NOT NULL DEFAULT TRUE,
    can_create BOOLEAN NOT NULL DEFAULT FALSE,
    can_edit BOOLEAN NOT NULL DEFAULT FALSE,
    can_delete BOOLEAN NOT NULL DEFAULT FALSE,
    can_post BOOLEAN NOT NULL DEFAULT FALSE,
    can_approve BOOLEAN NOT NULL DEFAULT FALSE,
    UNIQUE(role_id, module_key)
);

CREATE TABLE users (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    branch_id UUID NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
    role_id UUID NOT NULL REFERENCES roles(id) ON DELETE RESTRICT,
    full_name VARCHAR(150) NOT NULL,
    email VARCHAR(180) NOT NULL,
    password_hash TEXT NOT NULL,
    failed_login_attempts INT NOT NULL DEFAULT 0,
    locked_until TIMESTAMPTZ,
    last_login_at TIMESTAMPTZ,
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(company_id, email)
);

-- جدول الجلسات النشطة وتدوير التوكن (Stateful Refresh Token Rotation & Concurrent Session Limit)
CREATE TABLE user_sessions (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    refresh_token_hash VARCHAR(128) NOT NULL UNIQUE,
    csrf_token VARCHAR(64) NOT NULL,
    device_fingerprint VARCHAR(180),
    ip_address VARCHAR(60),
    user_agent TEXT,
    is_revoked BOOLEAN NOT NULL DEFAULT FALSE,
    revoked_reason VARCHAR(120),
    expires_at TIMESTAMPTZ NOT NULL,
    last_used_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_user_sessions_active ON user_sessions(company_id, user_id, is_revoked, expires_at);

CREATE TABLE audit_logs (
    id BIGSERIAL PRIMARY KEY,
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    branch_id UUID REFERENCES branches(id),
    user_id UUID REFERENCES users(id),
    user_name VARCHAR(150) NOT NULL,
    role_name VARCHAR(100) NOT NULL,
    action_type VARCHAR(60) NOT NULL,
    module_name VARCHAR(80) NOT NULL,
    entity_reference VARCHAR(80),
    details TEXT NOT NULL,
    ip_address VARCHAR(45),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_audit_logs_company_created ON audit_logs(company_id, created_at DESC);

-- ============================================================================
-- الأولوية 2: المحرك المحاسبي، المخزون، العملاء والموردون، والفواتير الضريبية متعددة البنود
-- ============================================================================

CREATE TABLE chart_of_accounts (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    account_code VARCHAR(30) NOT NULL,
    name_ar VARCHAR(150) NOT NULL,
    account_type VARCHAR(30) NOT NULL CHECK (account_type IN ('ASSET', 'LIABILITY', 'EQUITY', 'REVENUE', 'EXPENSE')),
    parent_id UUID REFERENCES chart_of_accounts(id),
    level INT NOT NULL DEFAULT 1,
    normal_balance VARCHAR(10) NOT NULL DEFAULT 'DEBIT',
    is_postable BOOLEAN NOT NULL DEFAULT TRUE,
    current_debit NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    current_credit NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    UNIQUE(company_id, account_code)
);

CREATE INDEX idx_coa_company_code ON chart_of_accounts(company_id, account_code);

CREATE TABLE journal_entries (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    branch_id UUID NOT NULL REFERENCES branches(id),
    entry_number VARCHAR(40) NOT NULL,
    entry_date DATE NOT NULL DEFAULT CURRENT_DATE,
    source_module VARCHAR(50) NOT NULL DEFAULT 'MANUAL',
    source_reference VARCHAR(60),
    description TEXT NOT NULL,
    total_debit NUMERIC(18,2) NOT NULL,
    total_credit NUMERIC(18,2) NOT NULL,
    status VARCHAR(20) NOT NULL DEFAULT 'POSTED' CHECK (status IN ('DRAFT', 'POSTED', 'REVERSED')),
    created_by UUID REFERENCES users(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    -- قيد صارم على مستوى قاعدة البيانات يمنع حفظ أي قيد غير متوازن
    CONSTRAINT chk_journal_balanced CHECK (total_debit = total_credit AND total_debit > 0),
    UNIQUE(company_id, entry_number)
);

CREATE INDEX idx_je_company_date ON journal_entries(company_id, entry_date DESC, created_at DESC);

CREATE TABLE journal_entry_lines (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    journal_entry_id UUID NOT NULL REFERENCES journal_entries(id) ON DELETE CASCADE,
    account_id UUID NOT NULL REFERENCES chart_of_accounts(id) ON DELETE RESTRICT,
    description TEXT,
    debit NUMERIC(18,2) NOT NULL DEFAULT 0.00 CHECK (debit >= 0),
    credit NUMERIC(18,2) NOT NULL DEFAULT 0.00 CHECK (credit >= 0),
    CONSTRAINT chk_line_not_both_zero CHECK (debit > 0 OR credit > 0)
);

CREATE INDEX idx_je_lines_entry_id ON journal_entry_lines(journal_entry_id);
CREATE INDEX idx_je_lines_account_id ON journal_entry_lines(account_id);

-- ============================================================================
-- فهارس الأداء الفائق لـ 7 ملايين سجل (PostgreSQL 7M+ Rows High-Scale Indexing)
-- Covering B-Tree (INCLUDE) + Partial Indexes + BRIN Time-Series Indexes
-- على كل من: journal_entries / journal_entry_lines و accounting_entries / journal_lines
-- ============================================================================
CREATE INDEX IF NOT EXISTS idx_je_7m_company_status_date_cov
    ON journal_entries(company_id, status, entry_date DESC)
    INCLUDE (branch_id, total_debit, total_credit, source_module);

CREATE INDEX IF NOT EXISTS idx_je_7m_company_branch_date
    ON journal_entries(company_id, branch_id, entry_date DESC);

CREATE INDEX IF NOT EXISTS idx_je_7m_company_source_module
    ON journal_entries(company_id, source_module, entry_date DESC);

CREATE INDEX IF NOT EXISTS idx_je_7m_posted_partial
    ON journal_entries(company_id, entry_date DESC, branch_id)
    WHERE status = 'POSTED';

CREATE INDEX IF NOT EXISTS idx_je_7m_entry_date_brin
    ON journal_entries USING brin (entry_date) WITH (pages_per_range = 32);

CREATE INDEX IF NOT EXISTS idx_jel_7m_account_entry_cov
    ON journal_entry_lines(account_id, journal_entry_id)
    INCLUDE (debit, credit);

CREATE INDEX IF NOT EXISTS idx_jel_7m_entry_account_cov
    ON journal_entry_lines(journal_entry_id, account_id)
    INCLUDE (debit, credit, description);

CREATE INDEX IF NOT EXISTS idx_jel_7m_nonzero_debit
    ON journal_entry_lines(account_id, debit)
    WHERE debit > 0;

CREATE INDEX IF NOT EXISTS idx_jel_7m_nonzero_credit
    ON journal_entry_lines(account_id, credit)
    WHERE credit > 0;

-- جداول وفهارس التوافق للدفاتر المليونية (accounting_entries & journal_lines - 7M Rows Ready)
CREATE TABLE IF NOT EXISTS accounting_entries (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    branch_id UUID NOT NULL REFERENCES branches(id),
    entry_number VARCHAR(40) NOT NULL,
    entry_date DATE NOT NULL DEFAULT CURRENT_DATE,
    fiscal_year INT NOT NULL DEFAULT EXTRACT(YEAR FROM CURRENT_DATE)::INT,
    source_module VARCHAR(50) NOT NULL DEFAULT 'MANUAL',
    source_reference VARCHAR(60),
    description TEXT NOT NULL,
    total_debit NUMERIC(18,2) NOT NULL,
    total_credit NUMERIC(18,2) NOT NULL,
    status VARCHAR(20) NOT NULL DEFAULT 'POSTED' CHECK (status IN ('DRAFT', 'POSTED', 'REVERSED')),
    created_by UUID REFERENCES users(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT chk_accounting_entries_balanced CHECK (total_debit = total_credit AND total_debit > 0),
    UNIQUE(company_id, entry_number)
);

CREATE TABLE IF NOT EXISTS journal_lines (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    accounting_entry_id UUID REFERENCES accounting_entries(id) ON DELETE CASCADE,
    journal_entry_id UUID REFERENCES journal_entries(id) ON DELETE CASCADE,
    account_id UUID NOT NULL REFERENCES chart_of_accounts(id) ON DELETE RESTRICT,
    account_code VARCHAR(30),
    entry_date DATE NOT NULL DEFAULT CURRENT_DATE,
    description TEXT,
    debit NUMERIC(18,2) NOT NULL DEFAULT 0.00 CHECK (debit >= 0),
    credit NUMERIC(18,2) NOT NULL DEFAULT 0.00 CHECK (credit >= 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT chk_journal_lines_not_both_zero CHECK (debit > 0 OR credit > 0)
);

CREATE INDEX IF NOT EXISTS idx_accounting_entries_7m_company_date
    ON accounting_entries(company_id, entry_date DESC, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_accounting_entries_7m_company_fiscal_status_cov
    ON accounting_entries(company_id, fiscal_year, status, entry_date DESC)
    INCLUDE (branch_id, total_debit, total_credit, source_module);

CREATE INDEX IF NOT EXISTS idx_accounting_entries_7m_branch_date
    ON accounting_entries(company_id, branch_id, entry_date DESC);

CREATE INDEX IF NOT EXISTS idx_accounting_entries_7m_posted_partial
    ON accounting_entries(company_id, entry_date DESC, branch_id)
    WHERE status = 'POSTED';

CREATE INDEX IF NOT EXISTS idx_accounting_entries_7m_brin_date
    ON accounting_entries USING brin (entry_date) WITH (pages_per_range = 32);

CREATE INDEX IF NOT EXISTS idx_journal_lines_7m_entry_id
    ON journal_lines(accounting_entry_id);

CREATE INDEX IF NOT EXISTS idx_journal_lines_7m_je_id
    ON journal_lines(journal_entry_id);

CREATE INDEX IF NOT EXISTS idx_journal_lines_7m_account_id
    ON journal_lines(account_id);

CREATE INDEX IF NOT EXISTS idx_journal_lines_7m_company_account_date_cov
    ON journal_lines(company_id, account_id, entry_date DESC)
    INCLUDE (debit, credit, journal_entry_id, accounting_entry_id);

CREATE INDEX IF NOT EXISTS idx_journal_lines_7m_company_code_cov
    ON journal_lines(company_id, account_code)
    INCLUDE (debit, credit);

CREATE INDEX IF NOT EXISTS idx_journal_lines_7m_brin_date
    ON journal_lines USING brin (entry_date) WITH (pages_per_range = 32);

-- مزامنة تلقائية بين journal_entries/journal_entry_lines و accounting_entries/journal_lines
CREATE OR REPLACE FUNCTION sync_accounting_entries_mirror()
RETURNS TRIGGER AS $$
BEGIN
    INSERT INTO accounting_entries (
        id, company_id, branch_id, entry_number, entry_date, fiscal_year,
        source_module, source_reference, description, total_debit, total_credit, status, created_by, created_at
    ) VALUES (
        NEW.id, NEW.company_id, NEW.branch_id, NEW.entry_number, NEW.entry_date,
        EXTRACT(YEAR FROM NEW.entry_date)::INT, NEW.source_module, NEW.source_reference,
        NEW.description, NEW.total_debit, NEW.total_credit, NEW.status, NEW.created_by, NEW.created_at
    )
    ON CONFLICT (id) DO UPDATE SET
        status = EXCLUDED.status,
        total_debit = EXCLUDED.total_debit,
        total_credit = EXCLUDED.total_credit,
        description = EXCLUDED.description;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_sync_accounting_entries_mirror ON journal_entries;
CREATE TRIGGER trg_sync_accounting_entries_mirror
AFTER INSERT OR UPDATE ON journal_entries
FOR EACH ROW EXECUTE FUNCTION sync_accounting_entries_mirror();

CREATE OR REPLACE FUNCTION sync_journal_lines_mirror()
RETURNS TRIGGER AS $$
DECLARE
    v_comp_id UUID;
    v_entry_date DATE;
    v_acc_code VARCHAR(30);
BEGIN
    SELECT company_id, entry_date INTO v_comp_id, v_entry_date
    FROM journal_entries WHERE id = NEW.journal_entry_id;

    SELECT account_code INTO v_acc_code
    FROM chart_of_accounts WHERE id = NEW.account_id;

    IF v_comp_id IS NOT NULL THEN
        INSERT INTO journal_lines (
            id, company_id, accounting_entry_id, journal_entry_id, account_id, account_code,
            entry_date, description, debit, credit
        ) VALUES (
            NEW.id, v_comp_id, NEW.journal_entry_id, NEW.journal_entry_id, NEW.account_id,
            v_acc_code, COALESCE(v_entry_date, CURRENT_DATE), NEW.description, NEW.debit, NEW.credit
        )
        ON CONFLICT (id) DO NOTHING;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_sync_journal_lines_mirror ON journal_entry_lines;
CREATE TRIGGER trg_sync_journal_lines_mirror
AFTER INSERT ON journal_entry_lines
FOR EACH ROW EXECUTE FUNCTION sync_journal_lines_mirror();

-- قيد Trigger مؤجل لنهاية المعاملة (DEFERRABLE INITIALLY DEFERRED) يمنع حفظ رأس قيد بدون سطور متوازنة
CREATE OR REPLACE FUNCTION enforce_journal_lines_integrity()
RETURNS TRIGGER AS $$
DECLARE
    v_entry_id UUID;
    v_header_debit NUMERIC(18,2);
    v_header_credit NUMERIC(18,2);
    v_lines_debit NUMERIC(18,2);
    v_lines_credit NUMERIC(18,2);
    v_lines_count INT;
BEGIN
    IF TG_TABLE_NAME = 'journal_entries' THEN
        v_entry_id := CASE WHEN TG_OP = 'DELETE' THEN OLD.id ELSE NEW.id END;
    ELSE
        IF TG_OP = 'DELETE' THEN
            v_entry_id := OLD.journal_entry_id;
        ELSE
            v_entry_id := NEW.journal_entry_id;
        END IF;
    END IF;

    SELECT total_debit, total_credit INTO v_header_debit, v_header_credit
    FROM journal_entries WHERE id = v_entry_id;

    IF NOT FOUND THEN
        RETURN NULL;
    END IF;

    SELECT COUNT(*)::int, COALESCE(ROUND(SUM(debit), 2), 0), COALESCE(ROUND(SUM(credit), 2), 0)
    INTO v_lines_count, v_lines_debit, v_lines_credit
    FROM journal_entry_lines
    WHERE journal_entry_id = v_entry_id;

    IF v_lines_count < 2 THEN
        RAISE EXCEPTION 'JOURNAL_LINES_MISSING: القيد المحاسبي (%) يجب أن يحتوي على سطرين على الأقل في journal_entry_lines (الموجود: %).', v_entry_id, v_lines_count;
    END IF;

    IF v_lines_debit <> v_header_debit OR v_lines_credit <> v_header_credit OR v_lines_debit <> v_lines_credit THEN
        RAISE EXCEPTION 'JOURNAL_LINES_UNBALANCED: مجموع سطور القيد (مدين: %, دائن: %) لا يطابق رأس القيد (%).', v_lines_debit, v_lines_credit, v_header_debit;
    END IF;

    RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE CONSTRAINT TRIGGER trg_enforce_journal_header_lines
AFTER INSERT OR UPDATE ON journal_entries
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION enforce_journal_lines_integrity();

CREATE TABLE warehouses (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    branch_id UUID NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
    code VARCHAR(30) NOT NULL,
    name_ar VARCHAR(150) NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(company_id, code)
);

CREATE TABLE products (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    branch_id UUID NOT NULL REFERENCES branches(id),
    sku VARCHAR(60) NOT NULL,
    barcode VARCHAR(60),
    eta_code_type VARCHAR(10) NOT NULL DEFAULT 'EGS' CHECK (eta_code_type IN ('EGS', 'GS1')),
    eta_item_code VARCHAR(100) NOT NULL DEFAULT 'EG-310492881-ITEM',
    eta_unit_type VARCHAR(10) NOT NULL DEFAULT 'EA',
    name_ar VARCHAR(200) NOT NULL,
    category VARCHAR(100) NOT NULL,
    unit VARCHAR(30) NOT NULL DEFAULT 'وحدة',
    cost_price NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    selling_price NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    default_tax_rate NUMERIC(5,2) NOT NULL DEFAULT 14.00,
    eta_tax_type VARCHAR(10) NOT NULL DEFAULT 'T1',
    eta_tax_sub_type VARCHAR(10) NOT NULL DEFAULT 'V009',
    current_qty NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    reorder_level NUMERIC(18,2) NOT NULL DEFAULT 5.00,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(company_id, sku)
);

CREATE INDEX idx_products_company_sku ON products(company_id, sku);

CREATE TABLE stock_movements (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    branch_id UUID NOT NULL REFERENCES branches(id),
    product_id UUID NOT NULL REFERENCES products(id),
    movement_type VARCHAR(20) NOT NULL CHECK (movement_type IN ('IN', 'OUT', 'ADJUSTMENT')),
    quantity NUMERIC(18,2) NOT NULL CHECK (quantity > 0),
    reference_code VARCHAR(60),
    created_by UUID REFERENCES users(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_stock_movements_company_product ON stock_movements(company_id, product_id, created_at DESC);

CREATE TABLE partners (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    partner_type VARCHAR(20) NOT NULL CHECK (partner_type IN ('CUSTOMER', 'SUPPLIER')),
    eta_receiver_type CHAR(1) NOT NULL DEFAULT 'B' CHECK (eta_receiver_type IN ('B', 'P', 'F')),
    code VARCHAR(40) NOT NULL,
    name_ar VARCHAR(180) NOT NULL,
    category VARCHAR(100),
    tax_number VARCHAR(50),
    national_id_14 VARCHAR(14),
    country_code CHAR(2) NOT NULL DEFAULT 'EG',
    governorate VARCHAR(80) NOT NULL DEFAULT 'القاهرة',
    region_city VARCHAR(80) NOT NULL DEFAULT 'مدينة نصر',
    street VARCHAR(180) NOT NULL DEFAULT 'شارع مكرم عبيد',
    building_number VARCHAR(30) NOT NULL DEFAULT '22',
    postal_code VARCHAR(20),
    phone VARCHAR(40),
    email VARCHAR(150),
    current_balance NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(company_id, code)
);

CREATE INDEX idx_partners_company_type ON partners(company_id, partner_type);

-- جدول رأس الفاتورة الضريبية (يُجمع من بنود الفاتورة المقربة ROUND(..., 2) لكل سطر)
CREATE TABLE invoices (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    branch_id UUID NOT NULL REFERENCES branches(id),
    invoice_number VARCHAR(50) NOT NULL,
    invoice_type VARCHAR(20) NOT NULL CHECK (invoice_type IN ('SALES', 'PURCHASE', 'POS', 'POS_RECEIPT', 'SALES_RETURN', 'CREDIT_NOTE', 'DEBIT_NOTE')),
    eta_document_type CHAR(1) NOT NULL DEFAULT 'I' CHECK (eta_document_type IN ('I', 'C', 'D')),
    eta_document_version VARCHAR(10) NOT NULL DEFAULT '1.0',
    reference_invoice_uuid VARCHAR(100),
    partner_id UUID REFERENCES partners(id),
    invoice_date DATE NOT NULL DEFAULT CURRENT_DATE,
    issued_at_utc TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    currency_code CHAR(3) NOT NULL DEFAULT 'EGP',
    exchange_rate NUMERIC(12,5) NOT NULL DEFAULT 1.00000,
    total_sales_amount NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    discount_amount NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    subtotal NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    tax_amount NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    wht_rate NUMERIC(5,2) NOT NULL DEFAULT 0.00,
    wht_tax_amount NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    total_amount NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    payment_status VARCHAR(20) NOT NULL DEFAULT 'PAID' CHECK (payment_status IN ('PAID', 'PARTIAL', 'CREDIT')),
    einvoice_status VARCHAR(30) NOT NULL DEFAULT 'PENDING' CHECK (einvoice_status IN ('PENDING', 'SUBMITTED', 'VALID', 'VALIDATED', 'REJECTED', 'CANCELLED')),
    einvoice_uuid VARCHAR(100),
    eta_submission_uuid VARCHAR(100),
    eta_long_id VARCHAR(120),
    canonical_hash VARCHAR(128),
    cades_bes_signature TEXT,
    eta_response_log JSONB,
    journal_entry_id UUID REFERENCES journal_entries(id),
    created_by UUID REFERENCES users(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(company_id, invoice_number)
);

CREATE INDEX idx_invoices_company_branch_date ON invoices(company_id, branch_id, invoice_date DESC);

-- جدول بنود الفاتورة التفصيلية (Invoice Lines) مع التقريب المالي الإلزامي لمنظومة ETA المصرية
CREATE TABLE invoice_lines (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    invoice_id UUID NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
    product_id UUID REFERENCES products(id) ON DELETE RESTRICT,
    line_number INT NOT NULL DEFAULT 1,
    item_description VARCHAR(250) NOT NULL,
    eta_code_type VARCHAR(10) NOT NULL DEFAULT 'EGS',
    eta_item_code VARCHAR(100) NOT NULL,
    eta_unit_type VARCHAR(10) NOT NULL DEFAULT 'EA',
    quantity NUMERIC(18,3) NOT NULL CHECK (quantity > 0),
    unit_price NUMERIC(18,5) NOT NULL CHECK (unit_price >= 0),
    sales_total NUMERIC(18,2) NOT NULL,
    discount_rate NUMERIC(5,2) NOT NULL DEFAULT 0.00,
    discount_amount NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    net_total NUMERIC(18,2) NOT NULL,
    value_difference NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    total_taxable_fees NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    items_discount NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    line_tax_total NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    line_wht_total NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    line_total NUMERIC(18,2) NOT NULL
);

CREATE INDEX idx_invoice_lines_invoice_id ON invoice_lines(invoice_id);

-- جدول الضرائب المتعددة لكل بند في الفاتورة (Per-Line Multi-Tax Array: T1 VAT, T2 Table Tax, T4 WHT)
CREATE TABLE invoice_line_taxes (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    invoice_line_id UUID NOT NULL REFERENCES invoice_lines(id) ON DELETE CASCADE,
    tax_type VARCHAR(10) NOT NULL,
    sub_type VARCHAR(10) NOT NULL,
    tax_rate NUMERIC(5,2) NOT NULL DEFAULT 14.00,
    tax_amount NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    ledger_account_code VARCHAR(30) NOT NULL DEFAULT '2102'
);

CREATE INDEX idx_invoice_line_taxes_line_id ON invoice_line_taxes(invoice_line_id);

-- ============================================================================
-- الأولوية 3 و 4: الموارد البشرية، المقاولات، العقارات، والأصول الثابتة
-- ============================================================================

CREATE TABLE employees (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    branch_id UUID NOT NULL REFERENCES branches(id),
    emp_code VARCHAR(30) NOT NULL,
    full_name VARCHAR(150) NOT NULL,
    job_title VARCHAR(120) NOT NULL,
    department VARCHAR(100),
    base_salary NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    allowances NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    social_insurance_deduction NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    status VARCHAR(20) NOT NULL DEFAULT 'ACTIVE',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(company_id, emp_code)
);

CREATE TABLE contracting_projects (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    branch_id UUID NOT NULL REFERENCES branches(id),
    project_code VARCHAR(40) NOT NULL,
    project_name VARCHAR(200) NOT NULL,
    client_name VARCHAR(180) NOT NULL,
    contract_value NUMERIC(18,2) NOT NULL,
    billed_amount NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    completion_pct NUMERIC(5,2) NOT NULL DEFAULT 0.00,
    status VARCHAR(30) NOT NULL DEFAULT 'IN_PROGRESS',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(company_id, project_code)
);

CREATE TABLE real_estate_units (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    unit_code VARCHAR(40) NOT NULL,
    property_name VARCHAR(180) NOT NULL,
    unit_type VARCHAR(50) NOT NULL,
    purpose VARCHAR(30) NOT NULL,
    annual_rent_or_price NUMERIC(18,2) NOT NULL,
    occupancy_status VARCHAR(30) NOT NULL DEFAULT 'AVAILABLE',
    tenant_or_buyer VARCHAR(150),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(company_id, unit_code)
);

CREATE TABLE fixed_assets (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    branch_id UUID NOT NULL REFERENCES branches(id),
    asset_code VARCHAR(40) NOT NULL,
    asset_name VARCHAR(180) NOT NULL,
    purchase_date DATE NOT NULL,
    purchase_cost NUMERIC(18,2) NOT NULL,
    depreciation_rate NUMERIC(5,2) NOT NULL DEFAULT 10.00,
    accumulated_depreciation NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    net_book_value NUMERIC(18,2) NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(company_id, asset_code)
);

-- ============================================================================
-- الدرع السيادي لعزل بيانات الشركات (PostgreSQL Row-Level Security - RLS)
-- يضمن استحالة تسريب أي فاتورة أو قيد أو حساب بين شركتين حتى لو نسي المبرمج WHERE company_id = $1
-- ============================================================================

CREATE OR REPLACE FUNCTION set_tenant_context(p_company_id UUID)
RETURNS VOID AS $$
BEGIN
    PERFORM set_config('app.current_company_id', p_company_id::text, true);
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

DO $$
DECLARE
    tbl TEXT;
    tenant_tables TEXT[] := ARRAY[
        'branches', 'tenant_licenses', 'roles', 'users', 'user_sessions', 'audit_logs',
        'chart_of_accounts', 'journal_entries', 'accounting_entries', 'journal_lines', 'journal_entry_lines', 'companies', 'warehouses', 'products', 'stock_movements',
        'partners', 'invoices', 'employees', 'contracting_projects', 'real_estate_units', 'fixed_assets'
    ];
BEGIN
    FOREACH tbl IN ARRAY tenant_tables LOOP
        EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY;', tbl);
        EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY;', tbl);
        EXECUTE format(
            'CREATE POLICY tenant_isolation_policy ON %I ' ||
            'USING (company_id = NULLIF(current_setting(''app.current_company_id'', true), '''')::uuid) ' ||
            'WITH CHECK (company_id = NULLIF(current_setting(''app.current_company_id'', true), '''')::uuid);',
            tbl
        );
    END LOOP;
END $$;

-- ============================================================================
-- 10. جدول منع تكرار الـ Webhooks (Payment & E-Commerce Webhook Idempotency)
-- ============================================================================
CREATE TABLE IF NOT EXISTS webhook_events (
    idempotency_key VARCHAR(128) PRIMARY KEY,
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    provider VARCHAR(64) NOT NULL,
    event_type VARCHAR(64) NOT NULL,
    payload_sha256 VARCHAR(64) NOT NULL,
    journal_entry_id UUID,
    processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE webhook_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE webhook_events FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_webhook_events ON webhook_events;
CREATE POLICY tenant_isolation_webhook_events ON webhook_events
    USING (company_id = NULLIF(current_setting('app.current_company_id', true), '')::uuid)
    WITH CHECK (company_id = NULLIF(current_setting('app.current_company_id', true), '')::uuid);
