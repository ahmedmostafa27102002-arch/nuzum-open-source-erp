-- =========================================================================
-- المرحلة التاسعة: بوابة الخدمة الذاتية الموحدة للموردين والعملاء (B2B Self-Service Portal)
-- النطاق: رفع فواتير الموردين إلكترونياً، متابعة أوامر الشراء، كشوف الحساب التفاعلية ومصادقة الرصيد، وطلبات العملاء
-- معايير المحاسبة: EAS / IFRS (مطابقة الذمم الدائنة والمدينة والأستاذ المساعد)، وتأمين العمليات بعزل RLS
-- =========================================================================

-- 1. جدول حسابات ومفاتيح دخول الشركاء للبوابة الذاتية (Partner Portal Accounts & Access Keys)
CREATE TABLE IF NOT EXISTS portal_partner_accounts (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    partner_id UUID NOT NULL REFERENCES partners(id) ON DELETE CASCADE,
    portal_role VARCHAR(20) NOT NULL DEFAULT 'SUPPLIER' CHECK (portal_role IN ('SUPPLIER', 'CUSTOMER', 'BOTH')),
    access_key VARCHAR(80) NOT NULL,
    portal_email VARCHAR(150) NOT NULL,
    hashed_pin VARCHAR(100),
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    last_login_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(company_id, partner_id),
    UNIQUE(company_id, access_key)
);

CREATE INDEX IF NOT EXISTS idx_portal_partner_company ON portal_partner_accounts(company_id, is_active);
CREATE INDEX IF NOT EXISTS idx_portal_partner_key ON portal_partner_accounts(company_id, access_key);

-- 2. جدول فواتير الموردين المرفوعة ذاتياً إلكترونياً (Supplier Uploaded Portal Invoices)
CREATE TABLE IF NOT EXISTS portal_supplier_invoices (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    branch_id UUID REFERENCES branches(id) ON DELETE CASCADE,
    partner_id UUID NOT NULL REFERENCES partners(id) ON DELETE CASCADE,
    purchase_order_id UUID REFERENCES purchase_orders(id),
    supplier_invoice_number VARCHAR(80) NOT NULL,
    invoice_date DATE NOT NULL,
    due_date DATE,
    subtotal_amount NUMERIC(18,2) NOT NULL CHECK (subtotal_amount > 0),
    tax_amount NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    total_amount NUMERIC(18,2) NOT NULL CHECK (total_amount > 0),
    currency_code VARCHAR(10) NOT NULL DEFAULT 'EGP',
    status VARCHAR(30) NOT NULL DEFAULT 'SUBMITTED' CHECK (status IN ('SUBMITTED', 'UNDER_REVIEW', 'APPROVED_FOR_PAYMENT', 'REJECTED')),
    attachment_doc_ref VARCHAR(255),
    notes TEXT,
    review_notes TEXT,
    reviewed_by UUID REFERENCES users(id),
    reviewed_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(company_id, partner_id, supplier_invoice_number)
);

CREATE INDEX IF NOT EXISTS idx_portal_supp_inv_partner ON portal_supplier_invoices(company_id, partner_id, status);
CREATE INDEX IF NOT EXISTS idx_portal_supp_inv_po ON portal_supplier_invoices(company_id, purchase_order_id);

-- 3. جدول مصادقة الأرصدة الإلكترونية وتسوية كشوف الحساب (Partner SOA Reconciliations & Confirmations)
CREATE TABLE IF NOT EXISTS portal_soa_reconciliations (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    partner_id UUID NOT NULL REFERENCES partners(id) ON DELETE CASCADE,
    as_of_date DATE NOT NULL,
    system_balance NUMERIC(18,2) NOT NULL,
    partner_claimed_balance NUMERIC(18,2) NOT NULL,
    variance_amount NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    status VARCHAR(30) NOT NULL DEFAULT 'CONFIRMED' CHECK (status IN ('CONFIRMED', 'DISPUTED', 'RESOLVED')),
    dispute_reason TEXT,
    confirmed_by_name VARCHAR(150) NOT NULL,
    signature_hash VARCHAR(128),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_portal_soa_partner ON portal_soa_reconciliations(company_id, partner_id, as_of_date DESC);

-- 4. جدول طلبات العملاء الذاتية واستفسارات عروض الأسعار (Customer Self-Service Orders & RFQs)
CREATE TABLE IF NOT EXISTS portal_customer_orders (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    partner_id UUID NOT NULL REFERENCES partners(id) ON DELETE CASCADE,
    order_request_number VARCHAR(60) NOT NULL,
    request_type VARCHAR(20) NOT NULL DEFAULT 'ORDER' CHECK (request_type IN ('ORDER', 'RFQ_INQUIRY')),
    items_payload JSONB NOT NULL DEFAULT '[]',
    estimated_total NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    status VARCHAR(30) NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'ACCEPTED', 'QUOTED', 'REJECTED')),
    delivery_address TEXT,
    notes TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(company_id, order_request_number)
);

CREATE INDEX IF NOT EXISTS idx_portal_cust_orders ON portal_customer_orders(company_id, partner_id, created_at DESC);

-- 5. تفعيل سياسات الأمان على مستوى الصف (Row-Level Security - RLS)
ALTER TABLE portal_partner_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE portal_supplier_invoices ENABLE ROW LEVEL SECURITY;
ALTER TABLE portal_soa_reconciliations ENABLE ROW LEVEL SECURITY;
ALTER TABLE portal_customer_orders ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation_portal_partner_accounts ON portal_partner_accounts;
CREATE POLICY tenant_isolation_portal_partner_accounts ON portal_partner_accounts
    USING (company_id = NULLIF(current_setting('app.current_company_id', true), '')::uuid);

DROP POLICY IF EXISTS tenant_isolation_portal_supplier_invoices ON portal_supplier_invoices;
CREATE POLICY tenant_isolation_portal_supplier_invoices ON portal_supplier_invoices
    USING (company_id = NULLIF(current_setting('app.current_company_id', true), '')::uuid);

DROP POLICY IF EXISTS tenant_isolation_portal_soa_reconciliations ON portal_soa_reconciliations;
CREATE POLICY tenant_isolation_portal_soa_reconciliations ON portal_soa_reconciliations
    USING (company_id = NULLIF(current_setting('app.current_company_id', true), '')::uuid);

DROP POLICY IF EXISTS tenant_isolation_portal_customer_orders ON portal_customer_orders;
CREATE POLICY tenant_isolation_portal_customer_orders ON portal_customer_orders
    USING (company_id = NULLIF(current_setting('app.current_company_id', true), '')::uuid);

