-- ============================================================================
-- 26_fixed_assets_and_cost_centers.sql
-- منظومة إدارة الأصول الثابتة ومحرك الإهلاك الآلي ومراكز التكلفة (Onyx IX Parity)
-- ============================================================================

-- 1. إضافة حساب مجمع إهلاك الأصول الثابتة (1202) إلى شجرة الحسابات (Contra-Asset)
INSERT INTO chart_of_accounts (company_id, account_code, name_ar, account_type, level, normal_balance, current_debit, current_credit)
SELECT id, '1202', 'مجمع إهلاك الأصول الثابتة', 'ASSET', 2, 'CREDIT', 0.00, 0.00
FROM companies
ON CONFLICT (company_id, account_code) DO NOTHING;

-- 2. ترقية جدول الأصول الثابتة (fixed_assets)
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'fixed_assets' AND column_name = 'category') THEN
        ALTER TABLE fixed_assets ADD COLUMN category VARCHAR(60) NOT NULL DEFAULT 'EQUIPMENT';
    END IF;

    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'fixed_assets' AND column_name = 'salvage_value') THEN
        ALTER TABLE fixed_assets ADD COLUMN salvage_value NUMERIC(18,2) NOT NULL DEFAULT 0.00;
    END IF;

    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'fixed_assets' AND column_name = 'useful_life_months') THEN
        ALTER TABLE fixed_assets ADD COLUMN useful_life_months INT NOT NULL DEFAULT 60;
    END IF;

    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'fixed_assets' AND column_name = 'cost_center_id') THEN
        ALTER TABLE fixed_assets ADD COLUMN cost_center_id UUID REFERENCES cost_centers(id);
    END IF;

    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'fixed_assets' AND column_name = 'status') THEN
        ALTER TABLE fixed_assets ADD COLUMN status VARCHAR(30) NOT NULL DEFAULT 'ACTIVE';
    END IF;

    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'fixed_assets' AND column_name = 'last_depreciation_date') THEN
        ALTER TABLE fixed_assets ADD COLUMN last_depreciation_date DATE;
    END IF;
END $$;

-- 3. جدول دورات وسجلات إهلاك الأصول الشهرية المعتمدة (Asset Depreciation Runs)
CREATE TABLE IF NOT EXISTS asset_depreciation_runs (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    branch_id UUID REFERENCES branches(id),
    month_label VARCHAR(20) NOT NULL,
    journal_entry_id UUID REFERENCES journal_entries(id),
    assets_count INT NOT NULL,
    total_depreciation NUMERIC(18,2) NOT NULL,
    details_json JSONB DEFAULT '[]'::jsonb,
    run_by UUID REFERENCES users(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(company_id, month_label)
);

-- 4. تأسيس مراكز تكلفة قياسية للشركات إن لم تكن مسجلة
INSERT INTO cost_centers (company_id, code, name_ar, annual_budget, actual_spent, manager_name)
SELECT id, 'CC-101', 'مركز تكلفة التشغيل والإنتاج والمصانع', 1500000.00, 420000.00, 'مدير الإنتاج والعمليات'
FROM companies
ON CONFLICT (company_id, code) DO NOTHING;

INSERT INTO cost_centers (company_id, code, name_ar, annual_budget, actual_spent, manager_name)
SELECT id, 'CC-201', 'مركز تكلفة المبيعات والتسويق والتوزيع', 850000.00, 215000.00, 'مدير التسويق والمبيعات'
FROM companies
ON CONFLICT (company_id, code) DO NOTHING;

INSERT INTO cost_centers (company_id, code, name_ar, annual_budget, actual_spent, manager_name)
SELECT id, 'CC-301', 'مركز تكلفة الإدارة العامة وتكنولوجيا المعلومات', 600000.00, 180000.00, 'المدير المالي والتنفيذي'
FROM companies
ON CONFLICT (company_id, code) DO NOTHING;

-- 5. فهارس الأداء السريع
CREATE INDEX IF NOT EXISTS idx_fixed_assets_company_status ON fixed_assets(company_id, status);
CREATE INDEX IF NOT EXISTS idx_fixed_assets_cost_center ON fixed_assets(company_id, cost_center_id);
CREATE INDEX IF NOT EXISTS idx_depreciation_runs_month ON asset_depreciation_runs(company_id, month_label);

-- 6. فرض درع العزل السيادي (RLS)
ALTER TABLE fixed_assets ENABLE ROW LEVEL SECURITY;
ALTER TABLE fixed_assets FORCE ROW LEVEL SECURITY;

ALTER TABLE cost_centers ENABLE ROW LEVEL SECURITY;
ALTER TABLE cost_centers FORCE ROW LEVEL SECURITY;

ALTER TABLE asset_depreciation_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE asset_depreciation_runs FORCE ROW LEVEL SECURITY;

DO $$
DECLARE
    tbl TEXT;
    fa_tables TEXT[] := ARRAY['fixed_assets', 'cost_centers', 'asset_depreciation_runs'];
BEGIN
    FOREACH tbl IN ARRAY fa_tables LOOP
        EXECUTE format('DROP POLICY IF EXISTS tenant_isolation_policy ON %I;', tbl);
        EXECUTE format(
            'CREATE POLICY tenant_isolation_policy ON %I ' ||
            'USING (company_id = NULLIF(current_setting(''app.current_company_id'', true), '''')::uuid) ' ||
            'WITH CHECK (company_id = NULLIF(current_setting(''app.current_company_id'', true), '''')::uuid);',
            tbl
        );
    END LOOP;
END $$;

