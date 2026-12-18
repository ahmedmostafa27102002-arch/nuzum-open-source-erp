-- Payroll project / cost-center allocation and project budget-vs-actual tracking.
ALTER TABLE employees
    ADD COLUMN IF NOT EXISTS project_id UUID REFERENCES contracting_projects(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS cost_center_id UUID REFERENCES cost_centers(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS boq_item_id UUID REFERENCES contract_boq_items(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_employees_company_project_cost
    ON employees (company_id, project_id, cost_center_id);

CREATE TABLE IF NOT EXISTS payroll_cost_allocations (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    payroll_run_id UUID NOT NULL REFERENCES hr_payroll_runs(id) ON DELETE CASCADE,
    project_id UUID REFERENCES contracting_projects(id) ON DELETE SET NULL,
    cost_center_id UUID REFERENCES cost_centers(id) ON DELETE SET NULL,
    boq_item_id UUID REFERENCES contract_boq_items(id) ON DELETE SET NULL,
    allocation_key VARCHAR(180) NOT NULL,
    employees_count INT NOT NULL CHECK (employees_count >= 0),
    gross_amount NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    employer_cost_amount NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    net_amount NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (payroll_run_id, allocation_key)
);

CREATE INDEX IF NOT EXISTS idx_payroll_allocations_company_project
    ON payroll_cost_allocations (company_id, project_id, cost_center_id, boq_item_id);

CREATE TABLE IF NOT EXISTS project_budget_lines (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    project_id UUID NOT NULL REFERENCES contracting_projects(id) ON DELETE CASCADE,
    cost_center_id UUID REFERENCES cost_centers(id) ON DELETE SET NULL,
    boq_item_id UUID REFERENCES contract_boq_items(id) ON DELETE SET NULL,
    budget_amount NUMERIC(18,2) NOT NULL DEFAULT 0.00 CHECK (budget_amount >= 0),
    actual_amount NUMERIC(18,2) NOT NULL DEFAULT 0.00 CHECK (actual_amount >= 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (company_id, project_id, cost_center_id, boq_item_id)
);

CREATE INDEX IF NOT EXISTS idx_project_budget_lines_scope
    ON project_budget_lines (company_id, project_id);

-- Keep payroll allocations and budgets tenant-isolated even when accessed outside
-- the application transaction wrapper.
DO $$
DECLARE
    tbl TEXT;
BEGIN
    FOREACH tbl IN ARRAY ARRAY['payroll_cost_allocations', 'project_budget_lines'] LOOP
        EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY;', tbl);
        EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY;', tbl);
        EXECUTE format('DROP POLICY IF EXISTS tenant_isolation_policy ON %I;', tbl);
        EXECUTE format(
            'CREATE POLICY tenant_isolation_policy ON %I ' ||
            'USING (company_id = NULLIF(current_setting(''app.current_company_id'', true), '''')::uuid) ' ||
            'WITH CHECK (company_id = NULLIF(current_setting(''app.current_company_id'', true), '''')::uuid);',
            tbl
        );
    END LOOP;
END $$;

-- PostgreSQL UNIQUE constraints treat NULLs as distinct. These partial indexes
-- preserve one budget line for each nullable cost-center/BOQ combination.
CREATE UNIQUE INDEX IF NOT EXISTS uq_project_budget_lines_project_only
    ON project_budget_lines (company_id, project_id)
    WHERE cost_center_id IS NULL AND boq_item_id IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_project_budget_lines_project_cost_center
    ON project_budget_lines (company_id, project_id, cost_center_id)
    WHERE cost_center_id IS NOT NULL AND boq_item_id IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_project_budget_lines_project_boq
    ON project_budget_lines (company_id, project_id, boq_item_id)
    WHERE cost_center_id IS NULL AND boq_item_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_project_budget_lines_project_cost_boq
    ON project_budget_lines (company_id, project_id, cost_center_id, boq_item_id)
    WHERE cost_center_id IS NOT NULL AND boq_item_id IS NOT NULL;

GRANT SELECT, INSERT, UPDATE, DELETE ON payroll_cost_allocations, project_budget_lines TO nuzum_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO nuzum_app;
