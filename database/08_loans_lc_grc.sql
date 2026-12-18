-- ============================================================================
-- الخطوة 13: القروض والتمويل البنكي، الاعتمادات المستندية (LC)، والحوكمة (GRC)
-- ============================================================================

CREATE TABLE IF NOT EXISTS corporate_loans (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    branch_id UUID NOT NULL REFERENCES branches(id),
    loan_code VARCHAR(40) NOT NULL,
    lender_bank VARCHAR(160) NOT NULL,
    facility_type VARCHAR(160) NOT NULL,
    principal_amount NUMERIC(18,2) NOT NULL CHECK (principal_amount > 0),
    remaining_balance NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    installment_principal NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    installment_interest NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    status VARCHAR(40) NOT NULL DEFAULT 'ACTIVE',
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(company_id, loan_code)
);

CREATE TABLE IF NOT EXISTS letters_of_credit (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    branch_id UUID NOT NULL REFERENCES branches(id),
    lc_number VARCHAR(40) NOT NULL,
    foreign_supplier VARCHAR(200) NOT NULL,
    issuing_bank VARCHAR(160) NOT NULL,
    product_sku VARCHAR(60) NOT NULL,
    quantity INTEGER NOT NULL CHECK (quantity > 0),
    fob_value NUMERIC(18,2) NOT NULL,
    freight_insurance NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    customs_duty NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    total_landed_cost NUMERIC(18,2) GENERATED ALWAYS AS (fob_value + freight_insurance + customs_duty) STORED,
    status VARCHAR(40) NOT NULL DEFAULT 'AT_PORT',
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(company_id, lc_number)
);

CREATE TABLE IF NOT EXISTS grc_controls (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    control_code VARCHAR(40) NOT NULL,
    category VARCHAR(120) NOT NULL,
    title TEXT NOT NULL,
    risk_level VARCHAR(30) NOT NULL DEFAULT 'HIGH',
    compliance_score INTEGER NOT NULL DEFAULT 100,
    status VARCHAR(40) NOT NULL DEFAULT 'COMPLIANT',
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);
