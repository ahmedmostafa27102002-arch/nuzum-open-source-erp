-- ============================================================================
-- المرحلة 7: جداول أوامر التصنيع (Work Orders & Multi-Item BOM + Scrap) ومراكز التكلفة (Cost Centers)
-- ============================================================================
CREATE TABLE IF NOT EXISTS cost_centers (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    branch_id UUID REFERENCES branches(id),
    code VARCHAR(30) NOT NULL,
    name_ar VARCHAR(180) NOT NULL,
    annual_budget NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    actual_spent NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    manager_name VARCHAR(120),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(company_id, code)
);

CREATE TABLE IF NOT EXISTS manufacturing_work_orders (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    branch_id UUID NOT NULL REFERENCES branches(id),
    work_order_number VARCHAR(40) NOT NULL,
    finished_product_id UUID REFERENCES products(id),
    routing_stage VARCHAR(60) NOT NULL DEFAULT 'ASSEMBLY_AND_QC',
    bom_summary TEXT NOT NULL,
    qty_planned NUMERIC(18,3) NOT NULL DEFAULT 1,
    scrap_qty NUMERIC(18,3) NOT NULL DEFAULT 0.000,
    unit_manufacturing_cost NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    status VARCHAR(25) NOT NULL DEFAULT 'IN_PROGRESS',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(company_id, work_order_number)
);

-- جدول مكونات قوائم المواد (Structured BOM Items) لدعم الـ Backflushing الآلي ونسب الهالك (Scrap %)
CREATE TABLE IF NOT EXISTS manufacturing_bom_items (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    finished_product_id UUID NOT NULL REFERENCES products(id) ON DELETE CASCADE,
    component_product_id UUID NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
    qty_per_unit NUMERIC(18,4) NOT NULL CHECK (qty_per_unit > 0),
    scrap_pct NUMERIC(5,2) NOT NULL DEFAULT 0.00 CHECK (scrap_pct >= 0 AND scrap_pct < 100),
    routing_stage VARCHAR(60) NOT NULL DEFAULT 'STAGE_1_PREPARATION',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(company_id, finished_product_id, component_product_id)
);
