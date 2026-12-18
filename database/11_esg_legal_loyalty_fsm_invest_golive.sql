-- ============================================================================
-- الخطوات 16 و17 و18: خطابات الضمان (LG)، الشؤون القانونية، الولاء، الأداء OKRs،
-- الصيانة الميدانية (FSM)، الودائع الاستثمارية، ومعالج استيراد البيانات الافتتاحية
-- ============================================================================

CREATE TABLE IF NOT EXISTS letters_of_guarantee (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    lg_code VARCHAR(40) NOT NULL,
    lg_type VARCHAR(80) NOT NULL,
    project_or_tender VARCHAR(200) NOT NULL,
    issuing_bank VARCHAR(160) NOT NULL,
    lg_amount NUMERIC(18,2) NOT NULL CHECK (lg_amount > 0),
    cash_margin_pct NUMERIC(5,2) NOT NULL DEFAULT 20.00,
    cash_margin_amount NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    expiry_date DATE NOT NULL,
    status VARCHAR(40) NOT NULL DEFAULT 'ACTIVE_HELD',
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(company_id, lg_code)
);

CREATE TABLE IF NOT EXISTS legal_cases_litigation (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    case_code VARCHAR(40) NOT NULL,
    title VARCHAR(220) NOT NULL,
    court_name VARCHAR(160) NOT NULL,
    claim_amount NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    legal_counsel VARCHAR(160) NOT NULL,
    next_hearing_date DATE,
    status VARCHAR(40) NOT NULL DEFAULT 'OPEN_LITIGATION',
    UNIQUE(company_id, case_code)
);

CREATE TABLE IF NOT EXISTS customer_loyalty_wallets (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    wallet_code VARCHAR(40) NOT NULL,
    customer_name VARCHAR(200) NOT NULL,
    membership_tier VARCHAR(60) NOT NULL DEFAULT 'GOLD_VIP',
    points_balance INTEGER NOT NULL DEFAULT 0,
    cashback_equivalent NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    promo_code VARCHAR(40),
    status VARCHAR(40) NOT NULL DEFAULT 'AVAILABLE',
    UNIQUE(company_id, wallet_code)
);

CREATE TABLE IF NOT EXISTS employee_okr_reviews (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    okr_code VARCHAR(40) NOT NULL,
    employee_name VARCHAR(160) NOT NULL,
    objective_title TEXT NOT NULL,
    kpi_score NUMERIC(5,2) NOT NULL CHECK (kpi_score >= 0 AND kpi_score <= 100),
    bonus_amount NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    lms_certification VARCHAR(200),
    status VARCHAR(40) NOT NULL DEFAULT 'READY_FOR_PAYOUT',
    UNIQUE(company_id, okr_code)
);

CREATE TABLE IF NOT EXISTS field_service_missions (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    mission_code VARCHAR(40) NOT NULL,
    client_name VARCHAR(200) NOT NULL,
    site_location VARCHAR(200) NOT NULL,
    assigned_engineer VARCHAR(160) NOT NULL,
    task_description TEXT NOT NULL,
    spare_parts_value NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    service_fee NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    status VARCHAR(40) NOT NULL DEFAULT 'COMPLETED_PENDING_BILLING',
    UNIQUE(company_id, mission_code)
);

CREATE TABLE IF NOT EXISTS treasury_investments (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    investment_code VARCHAR(40) NOT NULL,
    instrument_name VARCHAR(200) NOT NULL,
    principal_amount NUMERIC(18,2) NOT NULL CHECK (principal_amount > 0),
    annual_yield_pct NUMERIC(5,2) NOT NULL CHECK (annual_yield_pct > 0),
    accrued_return NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    maturity_date VARCHAR(40) NOT NULL,
    status VARCHAR(40) NOT NULL DEFAULT 'ACCRUED_READY',
    UNIQUE(company_id, investment_code)
);
