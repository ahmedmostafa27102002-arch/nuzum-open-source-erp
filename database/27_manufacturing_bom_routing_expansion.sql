-- ============================================================================
-- المرحلة 4: توسعة محرك التصنيع وشجرة المواد (BOM) وأوامر التشغيل وتكاليف الإنتاج
-- Parity مع Onyx IX: Backflushing آلي، نسب الهالك المعياري، مراكز تكلفة خطوط الإنتاج
-- ============================================================================

-- 1. توسعة جدول أوامر التشغيل (manufacturing_work_orders)
ALTER TABLE manufacturing_work_orders
    ADD COLUMN IF NOT EXISTS cost_center_id UUID REFERENCES cost_centers(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS direct_labor_cost NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    ADD COLUMN IF NOT EXISTS overhead_cost NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    ADD COLUMN IF NOT EXISTS total_cost NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    ADD COLUMN IF NOT EXISTS start_date DATE DEFAULT CURRENT_DATE,
    ADD COLUMN IF NOT EXISTS due_date DATE,
    ADD COLUMN IF NOT EXISTS actual_completion_date TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS journal_entry_id UUID REFERENCES journal_entries(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS created_by UUID REFERENCES users(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS notes TEXT;

-- 2. توسعة جدول شجرة وقوائم المواد (manufacturing_bom_items)
ALTER TABLE manufacturing_bom_items
    ADD COLUMN IF NOT EXISTS unit_of_measure VARCHAR(30) DEFAULT 'UNIT',
    ADD COLUMN IF NOT EXISTS notes TEXT;

-- 3. فهارس تسريع الاستعلام والبحث متعدد المستأجرين (Multi-Tenant Indexes)
CREATE INDEX IF NOT EXISTS idx_mfg_wo_company_status ON manufacturing_work_orders(company_id, status);
CREATE INDEX IF NOT EXISTS idx_mfg_wo_company_created ON manufacturing_work_orders(company_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_mfg_bom_comp_lookup ON manufacturing_bom_items(company_id, finished_product_id);
CREATE INDEX IF NOT EXISTS idx_mfg_wo_cost_center ON manufacturing_work_orders(company_id, cost_center_id);

