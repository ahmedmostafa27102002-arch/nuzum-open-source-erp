-- =========================================================================
-- المرحلة الثامنة: تطبيق بيع سيارات التوزيع والمندوبين أوفلاين (Van Sales & Field Distribution Offline-First)
-- النطاق: المخازن المتنقلة، أوامر التحميل، فواتير المبيعات الميدانية أوفلاين، تحصيلات الذمم، وتصفية العهد نهاية اليوم
-- معايير المحاسبة: IAS 2 / EAS 2 (المخزون)، IAS 18 / IFRS 15 (الإيرادات)، والقيد المزدوج المتوازن بالكامل
-- =========================================================================

-- 0. حسابات شجرة الحسابات لعجز وزيادة الجرد وفروق العهد
INSERT INTO chart_of_accounts (company_id, account_code, name_ar, account_type, level, normal_balance, current_debit, current_credit)
SELECT id, '5103', 'عجز وفروق تسوية الجرد والمبيعات الميدانية', 'EXPENSE', 2, 'DEBIT', 0.00, 0.00
FROM companies
ON CONFLICT (company_id, account_code) DO NOTHING;

INSERT INTO chart_of_accounts (company_id, account_code, name_ar, account_type, level, normal_balance, current_debit, current_credit)
SELECT id, '4202', 'إيرادات تسوية عهد وزيادات الجرد الميداني', 'REVENUE', 2, 'CREDIT', 0.00, 0.00
FROM companies
ON CONFLICT (company_id, account_code) DO NOTHING;

-- 1. جدول سيارات التوزيع والمخازن المتنقلة (Van Mobile Warehouses)
CREATE TABLE IF NOT EXISTS van_warehouses (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    branch_id UUID NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
    van_code VARCHAR(40) NOT NULL,
    plate_number VARCHAR(60) NOT NULL,
    model_description VARCHAR(150),
    salesman_id UUID NOT NULL REFERENCES employees(id),
    default_warehouse_id UUID REFERENCES warehouses(id),
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    max_payload_kg NUMERIC(10,2) DEFAULT 1500.00,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(company_id, van_code)
);

CREATE INDEX IF NOT EXISTS idx_van_warehouses_company ON van_warehouses(company_id, is_active);
CREATE INDEX IF NOT EXISTS idx_van_warehouses_salesman ON van_warehouses(company_id, salesman_id);

-- 2. جدول رصيد مخزون سيارة التوزيع الحية (Van Inventory Balances)
CREATE TABLE IF NOT EXISTS van_inventory_balances (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    van_id UUID NOT NULL REFERENCES van_warehouses(id) ON DELETE CASCADE,
    product_id UUID NOT NULL REFERENCES products(id) ON DELETE CASCADE,
    current_qty NUMERIC(18,2) NOT NULL DEFAULT 0.00 CHECK (current_qty >= 0),
    last_loaded_at TIMESTAMPTZ,
    UNIQUE(company_id, van_id, product_id)
);

CREATE INDEX IF NOT EXISTS idx_van_inventory_lookup ON van_inventory_balances(company_id, van_id, product_id);

-- 3. جدول أوامر شحن وتحميل بضاعة السيارات (Van Loading / Dispatch Orders)
CREATE TABLE IF NOT EXISTS van_loading_orders (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    branch_id UUID NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
    order_number VARCHAR(60) NOT NULL,
    van_id UUID NOT NULL REFERENCES van_warehouses(id) ON DELETE CASCADE,
    source_warehouse_id UUID NOT NULL REFERENCES warehouses(id),
    dispatch_date DATE NOT NULL DEFAULT CURRENT_DATE,
    status VARCHAR(30) NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT', 'DISPATCHED', 'RECONCILED', 'CANCELLED')),
    total_items_count INTEGER NOT NULL DEFAULT 0,
    total_cost NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    notes TEXT,
    created_by UUID REFERENCES users(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(company_id, order_number)
);

CREATE INDEX IF NOT EXISTS idx_van_loading_orders_company ON van_loading_orders(company_id, dispatch_date DESC);
CREATE INDEX IF NOT EXISTS idx_van_loading_orders_van ON van_loading_orders(company_id, van_id, status);

-- 4. جدول بنود أمر الشحن والتحميل (Van Loading Order Items)
CREATE TABLE IF NOT EXISTS van_loading_order_items (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    loading_order_id UUID NOT NULL REFERENCES van_loading_orders(id) ON DELETE CASCADE,
    product_id UUID NOT NULL REFERENCES products(id),
    dispatched_qty NUMERIC(18,2) NOT NULL CHECK (dispatched_qty > 0),
    unit_cost NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    total_cost NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    returned_qty NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    sold_qty NUMERIC(18,2) NOT NULL DEFAULT 0.00
);

CREATE INDEX IF NOT EXISTS idx_van_loading_items_parent ON van_loading_order_items(loading_order_id);

-- 5. جدول فواتير مبيعات المندوبين الميدانية أوفلاين (Van Sales Invoices - Offline-First)
CREATE TABLE IF NOT EXISTS van_sales_invoices (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    branch_id UUID NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
    van_id UUID NOT NULL REFERENCES van_warehouses(id) ON DELETE CASCADE,
    customer_id UUID REFERENCES partners(id),
    customer_name_manual VARCHAR(200),
    invoice_number VARCHAR(60) NOT NULL,
    offline_client_id VARCHAR(100) NOT NULL,
    payment_method VARCHAR(20) NOT NULL DEFAULT 'CASH' CHECK (payment_method IN ('CASH', 'CREDIT', 'TRANSFER', 'SPLIT')),
    subtotal_amount NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    tax_amount NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    total_amount NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    cost_amount NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    sync_status VARCHAR(30) NOT NULL DEFAULT 'SYNCED' CHECK (sync_status IN ('PENDING_SYNC', 'SYNCED', 'REJECTED')),
    synced_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    bluetooth_printed BOOLEAN NOT NULL DEFAULT FALSE,
    latitude NUMERIC(10,7),
    longitude NUMERIC(10,7),
    journal_entry_id UUID REFERENCES journal_entries(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(company_id, offline_client_id),
    UNIQUE(company_id, invoice_number)
);

CREATE INDEX IF NOT EXISTS idx_van_sales_invoices_van ON van_sales_invoices(company_id, van_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_van_sales_invoices_sync ON van_sales_invoices(company_id, sync_status);

-- 6. جدول بنود فواتير مبيعات المندوبين (Van Sales Invoice Lines)
CREATE TABLE IF NOT EXISTS van_sales_invoice_lines (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    van_invoice_id UUID NOT NULL REFERENCES van_sales_invoices(id) ON DELETE CASCADE,
    product_id UUID NOT NULL REFERENCES products(id),
    quantity NUMERIC(18,2) NOT NULL CHECK (quantity > 0),
    unit_price NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    unit_cost NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    tax_rate NUMERIC(5,2) NOT NULL DEFAULT 14.00,
    subtotal NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    tax_amount NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    total_amount NUMERIC(18,2) NOT NULL DEFAULT 0.00
);

CREATE INDEX IF NOT EXISTS idx_van_sales_lines_parent ON van_sales_invoice_lines(van_invoice_id);

-- 7. جدول سندات تحصيل المندوبين من العملاء الميدانيين (Van Cash Collections)
CREATE TABLE IF NOT EXISTS van_cash_collections (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    branch_id UUID NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
    van_id UUID NOT NULL REFERENCES van_warehouses(id) ON DELETE CASCADE,
    customer_id UUID NOT NULL REFERENCES partners(id),
    collection_number VARCHAR(60) NOT NULL,
    offline_client_id VARCHAR(100) NOT NULL,
    amount_collected NUMERIC(18,2) NOT NULL CHECK (amount_collected > 0),
    collection_type VARCHAR(20) NOT NULL DEFAULT 'CASH' CHECK (collection_type IN ('CASH', 'CHEQUE', 'TRANSFER')),
    cheque_number VARCHAR(60),
    notes TEXT,
    journal_entry_id UUID REFERENCES journal_entries(id),
    synced_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(company_id, offline_client_id),
    UNIQUE(company_id, collection_number)
);

CREATE INDEX IF NOT EXISTS idx_van_collections_van ON van_cash_collections(company_id, van_id, created_at DESC);

-- 8. جدول تصفية عهدة سيارة التوزيع وإغلاق اليومية (Van End-of-Day Reconciliations)
CREATE TABLE IF NOT EXISTS van_eod_reconciliations (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    branch_id UUID NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
    reconciliation_number VARCHAR(60) NOT NULL,
    van_id UUID NOT NULL REFERENCES van_warehouses(id) ON DELETE CASCADE,
    loading_order_id UUID REFERENCES van_loading_orders(id),
    reconciliation_date DATE NOT NULL DEFAULT CURRENT_DATE,
    expected_cash NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    actual_cash_handed_over NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    cash_variance NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    total_stock_variance_cost NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    status VARCHAR(30) NOT NULL DEFAULT 'SETTLED' CHECK (status IN ('PENDING', 'SETTLED', 'DISPUTED')),
    notes TEXT,
    journal_entry_id UUID REFERENCES journal_entries(id),
    created_by UUID REFERENCES users(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(company_id, reconciliation_number)
);

CREATE INDEX IF NOT EXISTS idx_van_eod_company ON van_eod_reconciliations(company_id, reconciliation_date DESC);

-- 9. تفعيل سياسات الأمان على مستوى الصف (Row-Level Security - RLS)
ALTER TABLE van_warehouses ENABLE ROW LEVEL SECURITY;
ALTER TABLE van_inventory_balances ENABLE ROW LEVEL SECURITY;
ALTER TABLE van_loading_orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE van_loading_order_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE van_sales_invoices ENABLE ROW LEVEL SECURITY;
ALTER TABLE van_sales_invoice_lines ENABLE ROW LEVEL SECURITY;
ALTER TABLE van_cash_collections ENABLE ROW LEVEL SECURITY;
ALTER TABLE van_eod_reconciliations ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation_van_warehouses ON van_warehouses;
CREATE POLICY tenant_isolation_van_warehouses ON van_warehouses
    USING (company_id = NULLIF(current_setting('app.current_company_id', true), '')::uuid);

DROP POLICY IF EXISTS tenant_isolation_van_inventory_balances ON van_inventory_balances;
CREATE POLICY tenant_isolation_van_inventory_balances ON van_inventory_balances
    USING (company_id = NULLIF(current_setting('app.current_company_id', true), '')::uuid);

DROP POLICY IF EXISTS tenant_isolation_van_loading_orders ON van_loading_orders;
CREATE POLICY tenant_isolation_van_loading_orders ON van_loading_orders
    USING (company_id = NULLIF(current_setting('app.current_company_id', true), '')::uuid);

DROP POLICY IF EXISTS tenant_isolation_van_loading_order_items ON van_loading_order_items;
CREATE POLICY tenant_isolation_van_loading_order_items ON van_loading_order_items
    USING (company_id = NULLIF(current_setting('app.current_company_id', true), '')::uuid);

DROP POLICY IF EXISTS tenant_isolation_van_sales_invoices ON van_sales_invoices;
CREATE POLICY tenant_isolation_van_sales_invoices ON van_sales_invoices
    USING (company_id = NULLIF(current_setting('app.current_company_id', true), '')::uuid);

DROP POLICY IF EXISTS tenant_isolation_van_sales_invoice_lines ON van_sales_invoice_lines;
CREATE POLICY tenant_isolation_van_sales_invoice_lines ON van_sales_invoice_lines
    USING (company_id = NULLIF(current_setting('app.current_company_id', true), '')::uuid);

DROP POLICY IF EXISTS tenant_isolation_van_cash_collections ON van_cash_collections;
CREATE POLICY tenant_isolation_van_cash_collections ON van_cash_collections
    USING (company_id = NULLIF(current_setting('app.current_company_id', true), '')::uuid);

DROP POLICY IF EXISTS tenant_isolation_van_eod_reconciliations ON van_eod_reconciliations;
CREATE POLICY tenant_isolation_van_eod_reconciliations ON van_eod_reconciliations
    USING (company_id = NULLIF(current_setting('app.current_company_id', true), '')::uuid);
