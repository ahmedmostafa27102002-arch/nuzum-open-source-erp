-- =========================================================================
-- Nuzum Cloud ERP v4.0 - Migration 34: Enterprise Contracting, Progressive
-- Billing, Industrial Transformation & Strict Balance Enforcer Core
-- =========================================================================

-- 1. PostgreSQL Database Deferred Constraint Trigger to Enforce Journal Balance
CREATE OR REPLACE FUNCTION fn_enforce_journal_entry_balance()
RETURNS TRIGGER AS $$
DECLARE
    v_total_debit NUMERIC(18, 4);
    v_total_credit NUMERIC(18, 4);
    v_lines_count INT;
BEGIN
    SELECT COALESCE(SUM(debit), 0.0000), COALESCE(SUM(credit), 0.0000), COUNT(*)
    INTO v_total_debit, v_total_credit, v_lines_count
    FROM journal_entry_lines
    WHERE journal_entry_id = NEW.journal_entry_id;

    IF v_lines_count < 2 OR v_total_debit <> v_total_credit OR v_total_debit = 0 THEN
        RAISE EXCEPTION 'Accounting Violation: Entry % is unbalanced! Debit: %, Credit: %',
            NEW.journal_entry_id, v_total_debit, v_total_credit;
    END IF;
    RETURN NULL;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_check_journal_balance ON journal_entry_lines;
CREATE CONSTRAINT TRIGGER trg_check_journal_balance
AFTER INSERT OR UPDATE OR DELETE ON journal_entry_lines
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION fn_enforce_journal_entry_balance();

-- 2. General-Purpose Project Contracts (العقود الهندسية والإنشائية ومقاولو الباطن)
CREATE TABLE IF NOT EXISTS project_contracts (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    contract_code VARCHAR(100) NOT NULL, -- e.g. CNT-2026-ENG-089
    contract_title VARCHAR(255) NOT NULL,
    project_id UUID REFERENCES contracting_projects(id) ON DELETE SET NULL,
    partner_id UUID REFERENCES partners(id) ON DELETE RESTRICT,
    contract_type VARCHAR(40) NOT NULL DEFAULT 'OWNER_CLIENT', -- 'OWNER_CLIENT' or 'SUBCONTRACTOR'
    total_contract_value NUMERIC(18, 4) NOT NULL DEFAULT 0.00,
    advance_payment_rate_pct NUMERIC(5, 2) NOT NULL DEFAULT 10.00,
    retention_rate_pct NUMERIC(5, 2) NOT NULL DEFAULT 5.00,
    wht_rate_pct NUMERIC(5, 2) NOT NULL DEFAULT 1.00,
    vat_rate_pct NUMERIC(5, 2) NOT NULL DEFAULT 14.00,
    status VARCHAR(40) NOT NULL DEFAULT 'ACTIVE',
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT uq_contract_code_company UNIQUE (company_id, contract_code)
);

CREATE INDEX IF NOT EXISTS idx_project_contracts_company_proj 
    ON project_contracts (company_id, project_id);

-- 3. Bill of Quantities (BOQ) Items per Contract (جدول بنود وكميات العقد)
CREATE TABLE IF NOT EXISTS contract_boq_items (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    contract_id UUID NOT NULL REFERENCES project_contracts(id) ON DELETE CASCADE,
    item_code VARCHAR(100) NOT NULL,
    description TEXT NOT NULL,
    uom VARCHAR(50) NOT NULL DEFAULT 'UNIT', -- 'M3', 'TON', 'M2', 'LM', 'UNIT'
    contract_quantity NUMERIC(18, 4) NOT NULL DEFAULT 0.00,
    unit_rate NUMERIC(18, 4) NOT NULL DEFAULT 0.00,
    total_amount NUMERIC(18, 4) NOT NULL DEFAULT 0.00,
    cumulative_executed_qty NUMERIC(18, 4) NOT NULL DEFAULT 0.00,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_contract_boq_items_contract 
    ON contract_boq_items (contract_id);

-- 4. Progressive Cumulative Claims / Certificates (المستخلصات الجارية التراكمية)
CREATE TABLE IF NOT EXISTS project_progress_claims (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    contract_id UUID NOT NULL REFERENCES project_contracts(id) ON DELETE RESTRICT,
    claim_number VARCHAR(100) NOT NULL, -- e.g. CLM-2026-003
    sequence_number INT NOT NULL DEFAULT 1,
    cutoff_date DATE NOT NULL DEFAULT CURRENT_DATE,
    cumulative_amount_to_date NUMERIC(18, 4) NOT NULL DEFAULT 0.00, -- 4,000,000.00
    previous_certified_amount NUMERIC(18, 4) NOT NULL DEFAULT 0.00, -- 2,500,000.00
    current_gross_work_amount NUMERIC(18, 4) NOT NULL DEFAULT 0.00, -- 1,500,000.00
    advance_payment_recovery_pct NUMERIC(5, 2) NOT NULL DEFAULT 10.00,
    advance_payment_recovery_amount NUMERIC(18, 4) NOT NULL DEFAULT 0.00, -- 150,000.00
    retention_rate_pct NUMERIC(5, 2) NOT NULL DEFAULT 5.00,
    retention_amount NUMERIC(18, 4) NOT NULL DEFAULT 0.00, -- 75,000.00
    net_subject_to_vat NUMERIC(18, 4) NOT NULL DEFAULT 0.00, -- 1,275,000.00
    vat_rate_pct NUMERIC(5, 2) NOT NULL DEFAULT 14.00,
    vat_amount NUMERIC(18, 4) NOT NULL DEFAULT 0.00, -- 178,500.00
    wht_rate_pct NUMERIC(5, 2) NOT NULL DEFAULT 1.00,
    wht_amount NUMERIC(18, 4) NOT NULL DEFAULT 0.00, -- 15,000.00
    back_to_back_materials_deduction NUMERIC(18, 4) NOT NULL DEFAULT 0.00,
    net_payable_amount NUMERIC(18, 4) NOT NULL DEFAULT 0.00, -- 1,438,500.00
    journal_entry_id UUID REFERENCES journal_entries(id) ON DELETE SET NULL,
    status VARCHAR(40) NOT NULL DEFAULT 'APPROVED', -- 'DRAFT', 'SUBMITTED', 'APPROVED', 'PAID'
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT uq_claim_number_company UNIQUE (company_id, claim_number)
);

CREATE INDEX IF NOT EXISTS idx_project_claims_contract 
    ON project_progress_claims (contract_id, cutoff_date DESC);

-- 5. Industrial Transformation Extensions (تتبع أرقام الصب والتشغيلة وخصم الهوالك)
ALTER TABLE manufacturing_work_orders
    ADD COLUMN IF NOT EXISTS heat_number VARCHAR(100),
    ADD COLUMN IF NOT EXISTS consumables_cost NUMERIC(18, 4) NOT NULL DEFAULT 0.00,
    ADD COLUMN IF NOT EXISTS direct_labor_cost NUMERIC(18, 4) NOT NULL DEFAULT 0.00,
    ADD COLUMN IF NOT EXISTS scrap_item_id UUID REFERENCES products(id),
    ADD COLUMN IF NOT EXISTS scrap_quantity NUMERIC(18, 4) NOT NULL DEFAULT 0.00,
    ADD COLUMN IF NOT EXISTS scrap_credit_amount NUMERIC(18, 4) NOT NULL DEFAULT 0.00,
    ADD COLUMN IF NOT EXISTS net_production_cost NUMERIC(18, 4) NOT NULL DEFAULT 0.00;

-- 6. Hierarchical Multi-Level Project Cost Centers (الشجرة الهرمية لمراكز التكلفة والمشاريع)
ALTER TABLE cost_centers
    ADD COLUMN IF NOT EXISTS parent_cost_center_id UUID REFERENCES cost_centers(id) ON DELETE CASCADE,
    ADD COLUMN IF NOT EXISTS project_id UUID REFERENCES contracting_projects(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS level_depth INT NOT NULL DEFAULT 1;

-- =========================================================================
-- Multi-Tenant Row-Level Security (RLS) Isolation
-- =========================================================================

ALTER TABLE project_contracts ENABLE ROW LEVEL SECURITY;
ALTER TABLE contract_boq_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE project_progress_claims ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS p_project_contracts_isolation ON project_contracts;
CREATE POLICY p_project_contracts_isolation ON project_contracts
    FOR ALL
    USING (company_id = NULLIF(current_setting('app.current_company_id', true), '')::uuid)
    WITH CHECK (company_id = NULLIF(current_setting('app.current_company_id', true), '')::uuid);

DROP POLICY IF EXISTS p_contract_boq_items_isolation ON contract_boq_items;
CREATE POLICY p_contract_boq_items_isolation ON contract_boq_items
    FOR ALL
    USING (contract_id IN (
        SELECT c.id FROM project_contracts c
        WHERE c.company_id = NULLIF(current_setting('app.current_company_id', true), '')::uuid
    ));

DROP POLICY IF EXISTS p_project_progress_claims_isolation ON project_progress_claims;
CREATE POLICY p_project_progress_claims_isolation ON project_progress_claims
    FOR ALL
    USING (company_id = NULLIF(current_setting('app.current_company_id', true), '')::uuid)
    WITH CHECK (company_id = NULLIF(current_setting('app.current_company_id', true), '')::uuid);

