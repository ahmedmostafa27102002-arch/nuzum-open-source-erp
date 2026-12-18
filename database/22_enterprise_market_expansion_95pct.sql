-- ==============================================================================
-- Nuzum Cloud ERP v4.0 - Migration 22: Enterprise 95% Market Expansion Core
-- Adds:
-- 1. Multi-UOM Engine (Base Unit, Secondary Unit, Conversion Factor) to products
-- 2. Product Batches, Lots & Grades (Ceramic Shade/Grade, Steel Heat/Diameter, Pharma Expiry)
-- 3. Partial Deliveries & Dispatch Orders (Undelivered goods balance / بضاعة أمانات)
-- 4. Commercial Checks & Promissory Notes Portfolio (أوراق قبض، أوراق دفع، تظهير، تحصيل)
-- 5. Customer Price Lists & Dynamic Tiered Pricing (قطاعي، جملة، مقاولين)
-- ==============================================================================

-- 1. Extend products with Multi-UOM conversion support
ALTER TABLE products 
  ADD COLUMN IF NOT EXISTS secondary_unit VARCHAR(40),
  ADD COLUMN IF NOT EXISTS uom_factor NUMERIC(12,4) DEFAULT 1.0000,
  ADD COLUMN IF NOT EXISTS primary_uom_label VARCHAR(40) DEFAULT 'وحدة أساسية',
  ADD COLUMN IF NOT EXISTS requires_batch BOOLEAN DEFAULT FALSE;

-- 2. Product Batches, Lots & Grade Tracking
CREATE TABLE IF NOT EXISTS product_batches (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    branch_id UUID NOT NULL REFERENCES branches(id),
    product_id UUID NOT NULL REFERENCES products(id) ON DELETE CASCADE,
    batch_number VARCHAR(80) NOT NULL,
    grade VARCHAR(40) DEFAULT 'فرز أول',
    shade_or_heat VARCHAR(80),
    variant_spec VARCHAR(120),
    expiry_date DATE,
    current_qty NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    cost_price NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    selling_price NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(company_id, product_id, batch_number)
);

CREATE INDEX IF NOT EXISTS idx_product_batches_lookup ON product_batches(company_id, product_id, current_qty);

-- 3. Delivery & Dispatch Orders (Partial fulfillment & Customer Consignment/Undelivered balance)
CREATE TABLE IF NOT EXISTS delivery_dispatch_orders (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    branch_id UUID NOT NULL REFERENCES branches(id),
    delivery_number VARCHAR(50) NOT NULL,
    sales_invoice_id UUID REFERENCES invoices(id) ON DELETE SET NULL,
    partner_id UUID NOT NULL REFERENCES partners(id),
    driver_name VARCHAR(120),
    truck_number VARCHAR(60),
    dispatch_status VARCHAR(30) NOT NULL DEFAULT 'DELIVERED' CHECK (dispatch_status IN ('PENDING_DISPATCH', 'PARTIALLY_DELIVERED', 'DELIVERED', 'RETURNED')),
    delivered_qty NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    undelivered_balance_qty NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    delivery_date DATE NOT NULL DEFAULT CURRENT_DATE,
    notes TEXT,
    created_by UUID REFERENCES users(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(company_id, delivery_number)
);

CREATE INDEX IF NOT EXISTS idx_dispatch_orders_partner ON delivery_dispatch_orders(company_id, partner_id, delivery_date DESC);

-- 4. Commercial Checks & Promissory Notes (أوراق القبض والدفع وحافظة الشيكات الآجلة)
CREATE TABLE IF NOT EXISTS commercial_checks (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    branch_id UUID NOT NULL REFERENCES branches(id),
    check_direction VARCHAR(20) NOT NULL CHECK (check_direction IN ('RECEIVABLE', 'PAYABLE')),
    check_number VARCHAR(60) NOT NULL,
    bank_name VARCHAR(120) NOT NULL,
    drawer_name VARCHAR(150),
    partner_id UUID REFERENCES partners(id),
    amount NUMERIC(18,2) NOT NULL CHECK (amount > 0),
    issue_date DATE NOT NULL DEFAULT CURRENT_DATE,
    due_date DATE NOT NULL,
    status VARCHAR(30) NOT NULL DEFAULT 'UNDER_COLLECTION' CHECK (status IN ('UNDER_COLLECTION', 'COLLECTED', 'BOUNCED', 'ENDORSED', 'CANCELLED')),
    journal_entry_id UUID REFERENCES journal_entries(id),
    collection_date DATE,
    notes TEXT,
    created_by UUID REFERENCES users(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(company_id, check_number, bank_name)
);

CREATE INDEX IF NOT EXISTS idx_commercial_checks_due ON commercial_checks(company_id, due_date, status);

-- 5. Customer Price Lists & Tiered Pricing
CREATE TABLE IF NOT EXISTS customer_price_lists (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    code VARCHAR(40) NOT NULL,
    name_ar VARCHAR(100) NOT NULL,
    tier_type VARCHAR(40) NOT NULL DEFAULT 'WHOLESALE' CHECK (tier_type IN ('RETAIL', 'WHOLESALE', 'CONTRACTOR', 'DISTRIBUTOR')),
    discount_pct NUMERIC(5,2) NOT NULL DEFAULT 0.00,
    is_default BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(company_id, code)
);

-- Enable RLS for newly created tables
ALTER TABLE product_batches ENABLE ROW LEVEL SECURITY;
ALTER TABLE delivery_dispatch_orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE commercial_checks ENABLE ROW LEVEL SECURITY;
ALTER TABLE customer_price_lists ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
    DROP POLICY IF EXISTS tenant_isolation_policy ON product_batches;
    CREATE POLICY tenant_isolation_policy ON product_batches
        USING (company_id = NULLIF(current_setting('app.current_company_id', true), '')::UUID)
        WITH CHECK (company_id = NULLIF(current_setting('app.current_company_id', true), '')::UUID);

    DROP POLICY IF EXISTS tenant_isolation_policy ON delivery_dispatch_orders;
    CREATE POLICY tenant_isolation_policy ON delivery_dispatch_orders
        USING (company_id = NULLIF(current_setting('app.current_company_id', true), '')::UUID)
        WITH CHECK (company_id = NULLIF(current_setting('app.current_company_id', true), '')::UUID);

    DROP POLICY IF EXISTS tenant_isolation_policy ON commercial_checks;
    CREATE POLICY tenant_isolation_policy ON commercial_checks
        USING (company_id = NULLIF(current_setting('app.current_company_id', true), '')::UUID)
        WITH CHECK (company_id = NULLIF(current_setting('app.current_company_id', true), '')::UUID);

    DROP POLICY IF EXISTS tenant_isolation_policy ON customer_price_lists;
    CREATE POLICY tenant_isolation_policy ON customer_price_lists
        USING (company_id = NULLIF(current_setting('app.current_company_id', true), '')::UUID)
        WITH CHECK (company_id = NULLIF(current_setting('app.current_company_id', true), '')::UUID);
END $$;
