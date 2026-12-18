-- ============================================================================
-- الخطوة 15: التسويات الجردية (IFRS 15)، مخصص مكافأة نهاية الخدمة (EOSB)، والمطابقة الثلاثية
-- ============================================================================

CREATE TABLE IF NOT EXISTS accrual_deferral_schedules (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    schedule_code VARCHAR(40) NOT NULL,
    schedule_type VARCHAR(50) NOT NULL CHECK (schedule_type IN ('PREPAID_EXPENSE', 'DEFERRED_REVENUE', 'ACCRUED_EXPENSE')),
    title VARCHAR(200) NOT NULL,
    total_amount NUMERIC(18,2) NOT NULL CHECK (total_amount > 0),
    monthly_amortization NUMERIC(18,2) NOT NULL CHECK (monthly_amortization > 0),
    remaining_balance NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    status VARCHAR(40) NOT NULL DEFAULT 'ACTIVE',
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(company_id, schedule_code)
);

CREATE TABLE IF NOT EXISTS eosb_gratuity_provisions (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    employee_code VARCHAR(40) NOT NULL,
    employee_name VARCHAR(160) NOT NULL,
    years_of_service NUMERIC(5,2) NOT NULL DEFAULT 1.00,
    last_gross_salary NUMERIC(18,2) NOT NULL CHECK (last_gross_salary > 0),
    accrued_gratuity NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    monthly_provision NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    active_loan_balance NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(company_id, employee_code)
);

CREATE TABLE IF NOT EXISTS three_way_match_vouchers (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    match_code VARCHAR(40) NOT NULL,
    vendor_name VARCHAR(200) NOT NULL,
    po_reference VARCHAR(120) NOT NULL,
    grn_reference VARCHAR(120) NOT NULL,
    vendor_invoice_ref VARCHAR(120) NOT NULL,
    po_amount NUMERIC(18,2) NOT NULL,
    grn_amount NUMERIC(18,2) NOT NULL,
    invoice_amount NUMERIC(18,2) NOT NULL,
    variance_amount NUMERIC(18,2) GENERATED ALWAYS AS (ABS(invoice_amount - grn_amount)) STORED,
    status VARCHAR(40) NOT NULL DEFAULT 'MATCHED_READY',
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(company_id, match_code)
);
