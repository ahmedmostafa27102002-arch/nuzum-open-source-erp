-- ============================================================================
-- الخطوة 12: التخطيط المالي (FP&A)، العقود والفوترة الدورية، وذكاء الأعمال (BI)
-- ============================================================================

CREATE TABLE IF NOT EXISTS fpa_scenarios (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    scenario_name VARCHAR(120) NOT NULL,
    sales_growth_pct NUMERIC(6,2) NOT NULL DEFAULT 15.00,
    cost_inflation_pct NUMERIC(6,2) NOT NULL DEFAULT 5.00,
    projected_revenue NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    projected_expenses NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    projected_net_cashflow NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS recurring_contracts (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    branch_id UUID NOT NULL REFERENCES branches(id),
    contract_code VARCHAR(40) NOT NULL,
    customer_name VARCHAR(200) NOT NULL,
    service_title TEXT NOT NULL,
    billing_cycle VARCHAR(30) NOT NULL CHECK (billing_cycle IN ('MONTHLY', 'QUARTERLY', 'YEARLY')),
    next_billing_date DATE NOT NULL,
    recurring_amount NUMERIC(18,2) NOT NULL CHECK (recurring_amount > 0),
    status VARCHAR(30) NOT NULL DEFAULT 'ACTIVE',
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(company_id, contract_code)
);
