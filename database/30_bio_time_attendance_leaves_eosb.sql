-- =========================================================================
-- المرحلة 7: منظومة إدارة البصمة الحيوية، الحضور والانصراف، رصيد الإجازات، ومكافأة نهاية الخدمة
-- Bio-Time Attendance, Leave Balances & End-of-Service Benefits (EOSB) Engine
-- =========================================================================

-- 1. التأكد من وجود حسابات نهاية الخدمة في شجرة الحسابات (Chart of Accounts)
INSERT INTO chart_of_accounts
    (company_id, account_code, name_ar, account_type, level, normal_balance, is_postable, current_debit, current_credit)
SELECT id, '2105', 'مخصص التزامات مكافأة نهاية الخدمة (EOSB Provision Liability)', 'LIABILITY', 2, 'CREDIT', TRUE, 0.00, 0.00
FROM companies
ON CONFLICT (company_id, account_code) DO UPDATE
SET name_ar = 'مخصص التزامات مكافأة نهاية الخدمة (EOSB Provision Liability)', is_postable = TRUE;

INSERT INTO chart_of_accounts
    (company_id, account_code, name_ar, account_type, level, normal_balance, is_postable, current_debit, current_credit)
SELECT id, '5104', 'مصروف مخصص مكافأة نهاية الخدمة للموظفين (EOSB Expense)', 'EXPENSE', 2, 'DEBIT', TRUE, 0.00, 0.00
FROM companies
ON CONFLICT (company_id, account_code) DO UPDATE
SET name_ar = 'مصروف مخصص مكافأة نهاية الخدمة للموظفين (EOSB Expense)', is_postable = TRUE;

-- 2. توسيع جدول الموظفين بحقول تاريخ التعيين وبصمة الجهاز واستحقاق الإجازات
ALTER TABLE employees ADD COLUMN IF NOT EXISTS hire_date DATE NOT NULL DEFAULT CURRENT_DATE;
ALTER TABLE employees ADD COLUMN IF NOT EXISTS biometric_pin VARCHAR(50);
ALTER TABLE employees ADD COLUMN IF NOT EXISTS annual_leave_days_entitlement INT NOT NULL DEFAULT 21;

-- 3. جدول الورديات وساعات العمل (Shifts & Working Hours)
CREATE TABLE IF NOT EXISTS hr_shifts (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    branch_id UUID REFERENCES branches(id),
    shift_code VARCHAR(30) NOT NULL,
    shift_name VARCHAR(120) NOT NULL,
    start_time TIME NOT NULL DEFAULT '09:00:00',
    end_time TIME NOT NULL DEFAULT '17:00:00',
    grace_period_minutes INT NOT NULL DEFAULT 15,
    work_hours NUMERIC(4,2) NOT NULL DEFAULT 8.00,
    is_overtime_allowed BOOLEAN NOT NULL DEFAULT TRUE,
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(company_id, shift_code)
);

-- 4. جدول سجل حركات البصمة الحيوية الخام (Biometric Punches - ZKTeco / Devices)
CREATE TABLE IF NOT EXISTS hr_biometric_punches (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    branch_id UUID REFERENCES branches(id),
    employee_id UUID NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
    device_sn VARCHAR(80) NOT NULL DEFAULT 'ZKTECO-UFACE-01',
    punch_time TIMESTAMPTZ NOT NULL,
    punch_type VARCHAR(20) NOT NULL CHECK (punch_type IN ('CHECK_IN', 'CHECK_OUT', 'BREAK_IN', 'BREAK_OUT')),
    verification_mode VARCHAR(30) NOT NULL DEFAULT 'FINGERPRINT' CHECK (verification_mode IN ('FINGERPRINT', 'FACE', 'CARD', 'PIN', 'MANUAL')),
    idempotency_hash VARCHAR(64) NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(company_id, idempotency_hash)
);

CREATE INDEX IF NOT EXISTS idx_hr_punches_company_emp_time
    ON hr_biometric_punches(company_id, employee_id, punch_time);

-- 5. جدول سجل الدوام اليومي المحتسب (Daily Attendance Sheets)
CREATE TABLE IF NOT EXISTS hr_daily_attendance_sheets (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    branch_id UUID REFERENCES branches(id),
    employee_id UUID NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
    shift_id UUID REFERENCES hr_shifts(id),
    work_date DATE NOT NULL,
    check_in_time TIMESTAMPTZ,
    check_out_time TIMESTAMPTZ,
    actual_hours NUMERIC(5,2) NOT NULL DEFAULT 0.00,
    expected_hours NUMERIC(5,2) NOT NULL DEFAULT 8.00,
    late_minutes INT NOT NULL DEFAULT 0,
    early_departure_minutes INT NOT NULL DEFAULT 0,
    overtime_hours NUMERIC(5,2) NOT NULL DEFAULT 0.00,
    attendance_status VARCHAR(30) NOT NULL DEFAULT 'PRESENT' CHECK (attendance_status IN ('PRESENT', 'ABSENT', 'LATE', 'LEAVE', 'HOLIDAY', 'WEEKEND')),
    penalty_deduction NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    overtime_compensation NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    notes TEXT,
    is_payroll_processed BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(company_id, employee_id, work_date)
);

CREATE INDEX IF NOT EXISTS idx_hr_attendance_emp_date
    ON hr_daily_attendance_sheets(company_id, employee_id, work_date DESC);

-- 6. جدول طلبات وسجلات الإجازات (Leave Requests)
CREATE TABLE IF NOT EXISTS hr_leave_requests (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    branch_id UUID REFERENCES branches(id),
    employee_id UUID NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
    request_code VARCHAR(40) NOT NULL,
    leave_type VARCHAR(30) NOT NULL CHECK (leave_type IN ('ANNUAL', 'SICK', 'CASUAL', 'UNPAID', 'MATERNITY', 'HAJJ')),
    start_date DATE NOT NULL,
    end_date DATE NOT NULL,
    days_count NUMERIC(5,2) NOT NULL CHECK (days_count > 0),
    paid_status VARCHAR(20) NOT NULL DEFAULT 'PAID' CHECK (paid_status IN ('PAID', 'HALF_PAID', 'UNPAID')),
    salary_deduction_amount NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    reason TEXT,
    status VARCHAR(30) NOT NULL DEFAULT 'APPROVED' CHECK (status IN ('PENDING', 'APPROVED', 'REJECTED', 'CANCELLED')),
    approved_by UUID REFERENCES users(id),
    approved_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(company_id, request_code)
);

CREATE INDEX IF NOT EXISTS idx_hr_leaves_emp_dates
    ON hr_leave_requests(company_id, employee_id, start_date);

-- 7. جدول أرصدة إجازات الموظفين السنوية (Employee Leave Balances)
CREATE TABLE IF NOT EXISTS hr_leave_balances (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    employee_id UUID NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
    fiscal_year INT NOT NULL,
    annual_entitlement_days NUMERIC(5,2) NOT NULL DEFAULT 21.00,
    carried_forward_days NUMERIC(5,2) NOT NULL DEFAULT 0.00,
    taken_paid_days NUMERIC(5,2) NOT NULL DEFAULT 0.00,
    taken_unpaid_days NUMERIC(5,2) NOT NULL DEFAULT 0.00,
    remaining_days NUMERIC(5,2) NOT NULL DEFAULT 21.00,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(company_id, employee_id, fiscal_year)
);

-- 8. جدول تصفية ومخصص مكافأة نهاية الخدمة (End-of-Service Gratuity Settlements)
CREATE TABLE IF NOT EXISTS hr_eosb_settlements (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    branch_id UUID REFERENCES branches(id),
    employee_id UUID NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
    settlement_code VARCHAR(40) NOT NULL,
    calculation_date DATE NOT NULL,
    hire_date DATE NOT NULL,
    termination_date DATE NOT NULL,
    years_of_service NUMERIC(5,2) NOT NULL CHECK (years_of_service >= 0),
    last_gross_salary NUMERIC(18,2) NOT NULL CHECK (last_gross_salary > 0),
    termination_reason VARCHAR(40) NOT NULL CHECK (termination_reason IN ('RESIGNATION', 'END_OF_CONTRACT', 'COMPANY_TERMINATION', 'RETIREMENT', 'DEATH_OR_DISABILITY')),
    statutory_factor NUMERIC(4,2) NOT NULL DEFAULT 1.00,
    gross_eosb_amount NUMERIC(18,2) NOT NULL CHECK (gross_eosb_amount >= 0),
    active_loan_deduction NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    unpaid_leave_deduction NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    net_settlement_payable NUMERIC(18,2) NOT NULL CHECK (net_settlement_payable >= 0),
    disbursement_account_code VARCHAR(30) NOT NULL DEFAULT '1102',
    journal_entry_id UUID REFERENCES journal_entries(id),
    status VARCHAR(30) NOT NULL DEFAULT 'POSTED' CHECK (status IN ('DRAFT', 'APPROVED', 'POSTED', 'PAID')),
    notes TEXT,
    created_by UUID REFERENCES users(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(company_id, settlement_code)
);

CREATE INDEX IF NOT EXISTS idx_hr_eosb_emp
    ON hr_eosb_settlements(company_id, employee_id, calculation_date DESC);

-- 9. تفعيل سياسات الأمان والعزل التام على مستوى الصف (Row-Level Security - RLS)
ALTER TABLE hr_shifts ENABLE ROW LEVEL SECURITY;
ALTER TABLE hr_shifts FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_policy ON hr_shifts;
CREATE POLICY tenant_isolation_policy ON hr_shifts
    USING (company_id = NULLIF(current_setting('app.current_company_id', true), '')::uuid)
    WITH CHECK (company_id = NULLIF(current_setting('app.current_company_id', true), '')::uuid);

ALTER TABLE hr_biometric_punches ENABLE ROW LEVEL SECURITY;
ALTER TABLE hr_biometric_punches FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_policy ON hr_biometric_punches;
CREATE POLICY tenant_isolation_policy ON hr_biometric_punches
    USING (company_id = NULLIF(current_setting('app.current_company_id', true), '')::uuid)
    WITH CHECK (company_id = NULLIF(current_setting('app.current_company_id', true), '')::uuid);

ALTER TABLE hr_daily_attendance_sheets ENABLE ROW LEVEL SECURITY;
ALTER TABLE hr_daily_attendance_sheets FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_policy ON hr_daily_attendance_sheets;
CREATE POLICY tenant_isolation_policy ON hr_daily_attendance_sheets
    USING (company_id = NULLIF(current_setting('app.current_company_id', true), '')::uuid)
    WITH CHECK (company_id = NULLIF(current_setting('app.current_company_id', true), '')::uuid);

ALTER TABLE hr_leave_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE hr_leave_requests FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_policy ON hr_leave_requests;
CREATE POLICY tenant_isolation_policy ON hr_leave_requests
    USING (company_id = NULLIF(current_setting('app.current_company_id', true), '')::uuid)
    WITH CHECK (company_id = NULLIF(current_setting('app.current_company_id', true), '')::uuid);

ALTER TABLE hr_leave_balances ENABLE ROW LEVEL SECURITY;
ALTER TABLE hr_leave_balances FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_policy ON hr_leave_balances;
CREATE POLICY tenant_isolation_policy ON hr_leave_balances
    USING (company_id = NULLIF(current_setting('app.current_company_id', true), '')::uuid)
    WITH CHECK (company_id = NULLIF(current_setting('app.current_company_id', true), '')::uuid);

ALTER TABLE hr_eosb_settlements ENABLE ROW LEVEL SECURITY;
ALTER TABLE hr_eosb_settlements FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_policy ON hr_eosb_settlements;
CREATE POLICY tenant_isolation_policy ON hr_eosb_settlements
    USING (company_id = NULLIF(current_setting('app.current_company_id', true), '')::uuid)
    WITH CHECK (company_id = NULLIF(current_setting('app.current_company_id', true), '')::uuid);

GRANT SELECT, INSERT, UPDATE, DELETE ON hr_shifts TO nuzum_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON hr_biometric_punches TO nuzum_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON hr_daily_attendance_sheets TO nuzum_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON hr_leave_requests TO nuzum_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON hr_leave_balances TO nuzum_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON hr_eosb_settlements TO nuzum_app;

