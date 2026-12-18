-- =========================================================================
-- النواة المؤسسية: دورة حياة الأصول الثابتة المتقدمة والصيانة الوقائية والاستبعاد
-- المحطة 3: تتبع العهد والمواقع، الصيانة الرأسمالية والتشغيلية، واستبعاد الأصول مع قيود الأرباح/الخسائر الرأسمالية
-- =========================================================================

-- 1. إضافة حسابات الأرباح والخسائر الرأسمالية ومصروفات الصيانة إلى شجرة الحسابات
INSERT INTO chart_of_accounts (company_id, account_code, name_ar, account_type, level, normal_balance, current_debit, current_credit)
SELECT id, '4203', 'أرباح رأسمالية من استبعاد وبيع أصول ثابتة', 'REVENUE', 2, 'CREDIT', 0.00, 0.00
FROM companies
ON CONFLICT (company_id, account_code) DO NOTHING;

INSERT INTO chart_of_accounts (company_id, account_code, name_ar, account_type, level, normal_balance, current_debit, current_credit)
SELECT id, '5203', 'خسائر رأسمالية من استبعاد وتكهين أصول ثابتة', 'EXPENSE', 2, 'DEBIT', 0.00, 0.00
FROM companies
ON CONFLICT (company_id, account_code) DO NOTHING;

INSERT INTO chart_of_accounts (company_id, account_code, name_ar, account_type, level, normal_balance, current_debit, current_credit)
SELECT id, '5105', 'مصروفات صيانة وإصلاح الأصول والمعدات', 'EXPENSE', 2, 'DEBIT', 0.00, 0.00
FROM companies
ON CONFLICT (company_id, account_code) DO NOTHING;

-- 2. ترقية جدول الأصول الثابتة بأعمدة العهد والضمان والتأمين والاستبعاد
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'fixed_assets' AND column_name = 'serial_number') THEN
        ALTER TABLE fixed_assets ADD COLUMN serial_number VARCHAR(100);
    END IF;

    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'fixed_assets' AND column_name = 'model_number') THEN
        ALTER TABLE fixed_assets ADD COLUMN model_number VARCHAR(100);
    END IF;

    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'fixed_assets' AND column_name = 'manufacturer') THEN
        ALTER TABLE fixed_assets ADD COLUMN manufacturer VARCHAR(100);
    END IF;

    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'fixed_assets' AND column_name = 'warranty_expiry_date') THEN
        ALTER TABLE fixed_assets ADD COLUMN warranty_expiry_date DATE;
    END IF;

    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'fixed_assets' AND column_name = 'insurance_policy_number') THEN
        ALTER TABLE fixed_assets ADD COLUMN insurance_policy_number VARCHAR(80);
    END IF;

    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'fixed_assets' AND column_name = 'insurance_expiry_date') THEN
        ALTER TABLE fixed_assets ADD COLUMN insurance_expiry_date DATE;
    END IF;

    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'fixed_assets' AND column_name = 'custodian_employee_id') THEN
        ALTER TABLE fixed_assets ADD COLUMN custodian_employee_id UUID REFERENCES employees(id);
    END IF;

    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'fixed_assets' AND column_name = 'physical_location') THEN
        ALTER TABLE fixed_assets ADD COLUMN physical_location VARCHAR(150);
    END IF;

    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'fixed_assets' AND column_name = 'disposal_date') THEN
        ALTER TABLE fixed_assets ADD COLUMN disposal_date DATE;
    END IF;

    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'fixed_assets' AND column_name = 'disposal_type') THEN
        ALTER TABLE fixed_assets ADD COLUMN disposal_type VARCHAR(30);
    END IF;

    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'fixed_assets' AND column_name = 'disposal_proceeds') THEN
        ALTER TABLE fixed_assets ADD COLUMN disposal_proceeds NUMERIC(18,2) DEFAULT 0.00;
    END IF;

    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'fixed_assets' AND column_name = 'disposal_journal_entry_id') THEN
        ALTER TABLE fixed_assets ADD COLUMN disposal_journal_entry_id UUID REFERENCES journal_entries(id);
    END IF;
END $$;

-- 3. جدول نقل الأصول والعهد بين الفروع ومراكز التكلفة (Asset Transfers)
CREATE TABLE IF NOT EXISTS asset_transfers (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    asset_id UUID NOT NULL REFERENCES fixed_assets(id) ON DELETE CASCADE,
    transfer_number VARCHAR(50) NOT NULL,
    from_branch_id UUID REFERENCES branches(id),
    to_branch_id UUID NOT NULL REFERENCES branches(id),
    from_cost_center_id UUID REFERENCES cost_centers(id),
    to_cost_center_id UUID REFERENCES cost_centers(id),
    from_custodian_id UUID REFERENCES employees(id),
    to_custodian_id UUID REFERENCES employees(id),
    transfer_date DATE NOT NULL DEFAULT CURRENT_DATE,
    reason TEXT,
    transferred_by UUID REFERENCES users(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(company_id, transfer_number)
);

CREATE INDEX IF NOT EXISTS idx_asset_transfers_asset ON asset_transfers(company_id, asset_id);

-- 4. جدول أوامر الصيانة الوقائية والطارئة للأصول (Asset Maintenance Orders)
CREATE TABLE IF NOT EXISTS asset_maintenance_orders (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    branch_id UUID NOT NULL REFERENCES branches(id),
    asset_id UUID NOT NULL REFERENCES fixed_assets(id) ON DELETE CASCADE,
    order_number VARCHAR(50) NOT NULL,
    title VARCHAR(200) NOT NULL,
    maintenance_type VARCHAR(30) NOT NULL 
        CHECK (maintenance_type IN ('PREVENTIVE', 'CORRECTIVE', 'OVERHAUL', 'CALIBRATION')),
    cost_treatment VARCHAR(30) NOT NULL DEFAULT 'EXPENSED' 
        CHECK (cost_treatment IN ('EXPENSED', 'CAPITALIZED')),
    maintenance_cost NUMERIC(18,2) NOT NULL DEFAULT 0.00 CHECK (maintenance_cost >= 0),
    scheduled_date DATE NOT NULL,
    completed_date DATE,
    status VARCHAR(30) NOT NULL DEFAULT 'SCHEDULED' 
        CHECK (status IN ('SCHEDULED', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED')),
    service_vendor VARCHAR(150),
    technician_notes TEXT,
    journal_entry_id UUID REFERENCES journal_entries(id),
    created_by UUID REFERENCES users(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(company_id, order_number)
);

CREATE INDEX IF NOT EXISTS idx_asset_maint_status ON asset_maintenance_orders(company_id, status);
CREATE INDEX IF NOT EXISTS idx_asset_maint_asset ON asset_maintenance_orders(company_id, asset_id);

-- 5. تفعيل سياسات الأمان RLS
ALTER TABLE asset_transfers ENABLE ROW LEVEL SECURITY;
ALTER TABLE asset_transfers FORCE ROW LEVEL SECURITY;

ALTER TABLE asset_maintenance_orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE asset_maintenance_orders FORCE ROW LEVEL SECURITY;

