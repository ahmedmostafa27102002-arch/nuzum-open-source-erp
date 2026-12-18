-- =========================================================================
-- المرحلة التاسعة: موديول إدارة الأسطول والمركبات وتتبع السائقين والمصاريف أوفلاين
-- النطاق: رخص وتراخيص المركبات، الصيانة الدورية، مراقبة الوقود والكفاءة،
--        رحلات السائقين، مصاريف الطريق الميدانية، وعُهد السائقين المربوطة بالأستاذ العام
-- معايير: IFRS / EAS 16 (الأصول الثابتة)، EAS 1 (العرض والإفصاح)، والقيد المزدوج التام
-- =========================================================================

-- 1. إضافة الحسابات المحاسبية المتخصصة لمصروفات وعُهد الأسطول إلى شجرة الحسابات
INSERT INTO chart_of_accounts (company_id, account_code, name_ar, account_type, level, normal_balance, current_debit, current_credit)
SELECT id, '5301', 'مصاريف صيانة وإصلاح أسطول سيارات التوزيع', 'EXPENSE', 2, 'DEBIT', 0.00, 0.00
FROM companies
ON CONFLICT (company_id, account_code) DO NOTHING;

INSERT INTO chart_of_accounts (company_id, account_code, name_ar, account_type, level, normal_balance, current_debit, current_credit)
SELECT id, '5302', 'مصاريف وقود ومحروقات أسطول التوزيع الميداني', 'EXPENSE', 2, 'DEBIT', 0.00, 0.00
FROM companies
ON CONFLICT (company_id, account_code) DO NOTHING;

INSERT INTO chart_of_accounts (company_id, account_code, name_ar, account_type, level, normal_balance, current_debit, current_credit)
SELECT id, '5303', 'رسوم كارتات الطرق وبوابات النقل وتراخيص المركبات', 'EXPENSE', 2, 'DEBIT', 0.00, 0.00
FROM companies
ON CONFLICT (company_id, account_code) DO NOTHING;

INSERT INTO chart_of_accounts (company_id, account_code, name_ar, account_type, level, normal_balance, current_debit, current_credit)
SELECT id, '110103', 'عهد نقدية وسيطة لسائقي ومندوبي التوزيع الميداني', 'ASSET', 2, 'DEBIT', 0.00, 0.00
FROM companies
ON CONFLICT (company_id, account_code) DO NOTHING;

-- 2. ترقية وتوسيع جدول سيارات التوزيع (van_warehouses) ليشمل بيانات الأسطول والرخص
ALTER TABLE van_warehouses
ADD COLUMN IF NOT EXISTS chassis_number VARCHAR(100),
ADD COLUMN IF NOT EXISTS motor_number VARCHAR(100),
ADD COLUMN IF NOT EXISTS license_number VARCHAR(80),
ADD COLUMN IF NOT EXISTS license_expiry_date DATE,
ADD COLUMN IF NOT EXISTS insurance_policy_number VARCHAR(100),
ADD COLUMN IF NOT EXISTS insurance_expiry_date DATE,
ADD COLUMN IF NOT EXISTS inspection_expiry_date DATE,
ADD COLUMN IF NOT EXISTS current_odometer_km NUMERIC(12,2) DEFAULT 0.00,
ADD COLUMN IF NOT EXISTS fuel_type VARCHAR(30) DEFAULT 'DIESEL',
ADD COLUMN IF NOT EXISTS fuel_tank_capacity_liters NUMERIC(8,2) DEFAULT 80.00,
ADD COLUMN IF NOT EXISTS driver_custody_balance NUMERIC(18,2) DEFAULT 0.00;

CREATE INDEX IF NOT EXISTS idx_van_warehouses_lic_expiry ON van_warehouses(company_id, license_expiry_date);
CREATE INDEX IF NOT EXISTS idx_van_warehouses_insp_expiry ON van_warehouses(company_id, inspection_expiry_date);

-- 3. جدول رحلات السائقين وتتبع المسارات الميدانية (fleet_driver_trips)
CREATE TABLE IF NOT EXISTS fleet_driver_trips (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    branch_id UUID NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
    van_id UUID NOT NULL REFERENCES van_warehouses(id) ON DELETE CASCADE,
    driver_id UUID NOT NULL REFERENCES employees(id),
    trip_number VARCHAR(60) NOT NULL,
    route_name VARCHAR(150) NOT NULL,
    planned_start_at TIMESTAMPTZ,
    actual_start_at TIMESTAMPTZ,
    actual_end_at TIMESTAMPTZ,
    start_odometer_km NUMERIC(12,2) NOT NULL DEFAULT 0.00,
    end_odometer_km NUMERIC(12,2),
    total_distance_km NUMERIC(10,2) GENERATED ALWAYS AS (GREATEST(0, COALESCE(end_odometer_km, start_odometer_km) - start_odometer_km)) STORED,
    start_lat NUMERIC(10,7),
    start_lng NUMERIC(10,7),
    end_lat NUMERIC(10,7),
    end_lng NUMERIC(10,7),
    status VARCHAR(30) NOT NULL DEFAULT 'PLANNED' CHECK (status IN ('PLANNED', 'IN_ROUTE', 'COMPLETED', 'CANCELLED')),
    loading_order_id UUID REFERENCES van_loading_orders(id),
    notes TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(company_id, trip_number)
);

CREATE INDEX IF NOT EXISTS idx_fleet_driver_trips_comp_status ON fleet_driver_trips(company_id, status);
CREATE INDEX IF NOT EXISTS idx_fleet_driver_trips_van ON fleet_driver_trips(company_id, van_id, actual_start_at DESC);
CREATE INDEX IF NOT EXISTS idx_fleet_driver_trips_driver ON fleet_driver_trips(company_id, driver_id, status);

-- 4. جدول مصاريف السائق والطريق الميدانية أوفلاين (fleet_driver_expenses)
CREATE TABLE IF NOT EXISTS fleet_driver_expenses (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    branch_id UUID NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
    van_id UUID NOT NULL REFERENCES van_warehouses(id) ON DELETE CASCADE,
    driver_id UUID NOT NULL REFERENCES employees(id),
    trip_id UUID REFERENCES fleet_driver_trips(id) ON DELETE SET NULL,
    offline_client_id VARCHAR(100) NOT NULL,
    expense_number VARCHAR(60) NOT NULL,
    expense_type VARCHAR(30) NOT NULL CHECK (expense_type IN ('TOLL_ROAD', 'FUEL', 'PARKING', 'MEALS', 'TIRE_REPAIR', 'EMERGENCY_REPAIR', 'OTHER')),
    amount NUMERIC(18,2) NOT NULL CHECK (amount > 0),
    receipt_number VARCHAR(100),
    vendor_name VARCHAR(150),
    receipt_photo_url TEXT,
    latitude NUMERIC(10,7),
    longitude NUMERIC(10,7),
    payment_source VARCHAR(30) NOT NULL DEFAULT 'DRIVER_CUSTODY' CHECK (payment_source IN ('DRIVER_CUSTODY', 'COMPANY_CASH', 'FUEL_CARD')),
    status VARCHAR(30) NOT NULL DEFAULT 'PENDING_APPROVAL' CHECK (status IN ('PENDING_APPROVAL', 'APPROVED', 'REJECTED', 'SETTLED')),
    approved_by UUID REFERENCES users(id),
    approved_at TIMESTAMPTZ,
    journal_entry_id UUID REFERENCES journal_entries(id),
    notes TEXT,
    synced_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(company_id, offline_client_id),
    UNIQUE(company_id, expense_number)
);

CREATE INDEX IF NOT EXISTS idx_fleet_driver_expenses_comp_status ON fleet_driver_expenses(company_id, status);
CREATE INDEX IF NOT EXISTS idx_fleet_driver_expenses_van ON fleet_driver_expenses(company_id, van_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_fleet_driver_expenses_driver ON fleet_driver_expenses(company_id, driver_id);

-- 5. جدول الصيانة الدورية والعمرات للأسطول (fleet_maintenance_records)
CREATE TABLE IF NOT EXISTS fleet_maintenance_records (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    branch_id UUID NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
    van_id UUID NOT NULL REFERENCES van_warehouses(id) ON DELETE CASCADE,
    service_number VARCHAR(60) NOT NULL,
    service_type VARCHAR(40) NOT NULL CHECK (service_type IN ('OIL_CHANGE', 'TIRES_ROTATION_REPLACE', 'BRAKES', 'ENGINE_TUNEUP', 'PERIODIC_10K', 'PERIODIC_40K', 'ELECTRICAL', 'EMERGENCY_BREAKDOWN')),
    service_date DATE NOT NULL DEFAULT CURRENT_DATE,
    odometer_km NUMERIC(12,2) NOT NULL,
    next_service_odometer_km NUMERIC(12,2),
    service_center VARCHAR(150),
    invoice_ref VARCHAR(80),
    parts_cost NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    labor_cost NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    total_cost NUMERIC(18,2) GENERATED ALWAYS AS (parts_cost + labor_cost) STORED,
    status VARCHAR(30) NOT NULL DEFAULT 'COMPLETED' CHECK (status IN ('SCHEDULED', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED')),
    journal_entry_id UUID REFERENCES journal_entries(id),
    notes TEXT,
    created_by UUID REFERENCES users(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(company_id, service_number)
);

CREATE INDEX IF NOT EXISTS idx_fleet_maintenance_comp_van ON fleet_maintenance_records(company_id, van_id, service_date DESC);
CREATE INDEX IF NOT EXISTS idx_fleet_maintenance_next_odo ON fleet_maintenance_records(company_id, next_service_odometer_km);

-- 6. جدول تتبع التزود بالوقود ومؤشر كفاءة الاستهلاك (fleet_fuel_logs)
CREATE TABLE IF NOT EXISTS fleet_fuel_logs (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    branch_id UUID NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
    van_id UUID NOT NULL REFERENCES van_warehouses(id) ON DELETE CASCADE,
    driver_id UUID NOT NULL REFERENCES employees(id),
    trip_id UUID REFERENCES fleet_driver_trips(id) ON DELETE SET NULL,
    log_date DATE NOT NULL DEFAULT CURRENT_DATE,
    odometer_km NUMERIC(12,2) NOT NULL,
    liters NUMERIC(10,2) NOT NULL CHECK (liters > 0),
    unit_price NUMERIC(10,2) NOT NULL CHECK (unit_price > 0),
    total_amount NUMERIC(18,2) NOT NULL,
    fuel_station VARCHAR(150),
    fuel_card_number VARCHAR(60),
    previous_odometer_km NUMERIC(12,2),
    km_since_last_refuel NUMERIC(10,2),
    fuel_efficiency_km_per_liter NUMERIC(8,2),
    payment_method VARCHAR(30) NOT NULL DEFAULT 'DRIVER_CUSTODY' CHECK (payment_method IN ('DRIVER_CUSTODY', 'FUEL_CARD', 'COMPANY_CASH', 'CREDIT_ACCOUNT')),
    journal_entry_id UUID REFERENCES journal_entries(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_fleet_fuel_logs_comp_van ON fleet_fuel_logs(company_id, van_id, log_date DESC);
CREATE INDEX IF NOT EXISTS idx_fleet_fuel_logs_driver ON fleet_fuel_logs(company_id, driver_id);

-- 7. جدول تتبع نقاط وإحداثيات GPS الميدانية (fleet_gps_pings)
CREATE TABLE IF NOT EXISTS fleet_gps_pings (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    van_id UUID NOT NULL REFERENCES van_warehouses(id) ON DELETE CASCADE,
    driver_id UUID REFERENCES employees(id),
    trip_id UUID REFERENCES fleet_driver_trips(id) ON DELETE CASCADE,
    latitude NUMERIC(10,7) NOT NULL,
    longitude NUMERIC(10,7) NOT NULL,
    speed_kmh NUMERIC(6,2),
    battery_level NUMERIC(5,2),
    activity_type VARCHAR(40) DEFAULT 'IN_TRANSIT',
    recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_fleet_gps_pings_lookup ON fleet_gps_pings(company_id, van_id, recorded_at DESC);
CREATE INDEX IF NOT EXISTS idx_fleet_gps_pings_trip ON fleet_gps_pings(trip_id, recorded_at ASC);

-- 8. تفعيل سياسات أمان عزل الشركات التام (Row-Level Security)
ALTER TABLE fleet_driver_trips ENABLE ROW LEVEL SECURITY;
ALTER TABLE fleet_driver_expenses ENABLE ROW LEVEL SECURITY;
ALTER TABLE fleet_maintenance_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE fleet_fuel_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE fleet_gps_pings ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation_fleet_driver_trips ON fleet_driver_trips;
CREATE POLICY tenant_isolation_fleet_driver_trips ON fleet_driver_trips
    FOR ALL
    USING (company_id = COALESCE(NULLIF(current_setting('app.current_company_id', true), ''), NULLIF(current_setting('app.current_tenant', true), ''))::uuid)
    WITH CHECK (company_id = COALESCE(NULLIF(current_setting('app.current_company_id', true), ''), NULLIF(current_setting('app.current_tenant', true), ''))::uuid);

DROP POLICY IF EXISTS tenant_isolation_fleet_driver_expenses ON fleet_driver_expenses;
CREATE POLICY tenant_isolation_fleet_driver_expenses ON fleet_driver_expenses
    FOR ALL
    USING (company_id = COALESCE(NULLIF(current_setting('app.current_company_id', true), ''), NULLIF(current_setting('app.current_tenant', true), ''))::uuid)
    WITH CHECK (company_id = COALESCE(NULLIF(current_setting('app.current_company_id', true), ''), NULLIF(current_setting('app.current_tenant', true), ''))::uuid);

DROP POLICY IF EXISTS tenant_isolation_fleet_maintenance ON fleet_maintenance_records;
CREATE POLICY tenant_isolation_fleet_maintenance ON fleet_maintenance_records
    FOR ALL
    USING (company_id = COALESCE(NULLIF(current_setting('app.current_company_id', true), ''), NULLIF(current_setting('app.current_tenant', true), ''))::uuid)
    WITH CHECK (company_id = COALESCE(NULLIF(current_setting('app.current_company_id', true), ''), NULLIF(current_setting('app.current_tenant', true), ''))::uuid);

DROP POLICY IF EXISTS tenant_isolation_fleet_fuel ON fleet_fuel_logs;
CREATE POLICY tenant_isolation_fleet_fuel ON fleet_fuel_logs
    FOR ALL
    USING (company_id = COALESCE(NULLIF(current_setting('app.current_company_id', true), ''), NULLIF(current_setting('app.current_tenant', true), ''))::uuid)
    WITH CHECK (company_id = COALESCE(NULLIF(current_setting('app.current_company_id', true), ''), NULLIF(current_setting('app.current_tenant', true), ''))::uuid);

DROP POLICY IF EXISTS tenant_isolation_fleet_gps ON fleet_gps_pings;
CREATE POLICY tenant_isolation_fleet_gps ON fleet_gps_pings
    FOR ALL
    USING (company_id = COALESCE(NULLIF(current_setting('app.current_company_id', true), ''), NULLIF(current_setting('app.current_tenant', true), ''))::uuid)
    WITH CHECK (company_id = COALESCE(NULLIF(current_setting('app.current_company_id', true), ''), NULLIF(current_setting('app.current_tenant', true), ''))::uuid);

-- 9. منح صلاحيات الاستعلام والكتابة لمستخدم التطبيق الإنتاجي nuzum_app
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nuzum_app') THEN
        GRANT SELECT, INSERT, UPDATE, DELETE ON fleet_driver_trips TO nuzum_app;
        GRANT SELECT, INSERT, UPDATE, DELETE ON fleet_driver_expenses TO nuzum_app;
        GRANT SELECT, INSERT, UPDATE, DELETE ON fleet_maintenance_records TO nuzum_app;
        GRANT SELECT, INSERT, UPDATE, DELETE ON fleet_fuel_logs TO nuzum_app;
        GRANT SELECT, INSERT, UPDATE, DELETE ON fleet_gps_pings TO nuzum_app;
    END IF;
END $$;
