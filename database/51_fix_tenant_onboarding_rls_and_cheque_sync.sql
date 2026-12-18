-- ==============================================================================
-- Nuzum Cloud ERP v4.0 - Migration 51: Fix Tenant Onboarding RLS, Cheque Sync & Tax Lookup
-- 1. Split tenant_isolation_policy on companies to permit INSERT for tenant onboarding
-- 2. Add SECURITY DEFINER function fn_check_tax_number_exists for onboarding duplicate check
-- 3. Grant proper permissions on companies and functions to nuzum_app
-- 4. Reconcile -1,000.00 customer balance on company 00000001 from commercial cheque audit
-- ==============================================================================

-- 1. Split tenant isolation policy on companies
DROP POLICY IF EXISTS tenant_isolation_policy ON companies;
DROP POLICY IF EXISTS companies_tenant_select ON companies;
DROP POLICY IF EXISTS companies_tenant_insert ON companies;
DROP POLICY IF EXISTS companies_tenant_update ON companies;
DROP POLICY IF EXISTS companies_tenant_delete ON companies;

CREATE POLICY companies_tenant_select ON companies
  FOR SELECT
  USING (id = NULLIF(current_setting('app.current_company_id', true), '')::uuid);

CREATE POLICY companies_tenant_update ON companies
  FOR UPDATE
  USING (id = NULLIF(current_setting('app.current_company_id', true), '')::uuid)
  WITH CHECK (id = NULLIF(current_setting('app.current_company_id', true), '')::uuid);

CREATE POLICY companies_tenant_delete ON companies
  FOR DELETE
  USING (id = NULLIF(current_setting('app.current_company_id', true), '')::uuid);

CREATE POLICY companies_tenant_insert ON companies
  FOR INSERT
  WITH CHECK (
    id = NULLIF(current_setting('app.current_company_id', true), '')::uuid
    OR NULLIF(current_setting('app.current_company_id', true), '') IS NULL
  );

-- 2. Ensure nuzum_app has table permissions on companies
GRANT SELECT, INSERT, UPDATE, DELETE ON companies TO nuzum_app;

-- 3. Global duplicate tax number check function (SECURITY DEFINER)
CREATE OR REPLACE FUNCTION fn_check_tax_number_exists(p_tax_number VARCHAR)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  RETURN EXISTS (
    SELECT 1 FROM companies
    WHERE REGEXP_REPLACE(tax_number, '[^0-9]', '', 'g') = REGEXP_REPLACE(p_tax_number, '[^0-9]', '', 'g')
  );
END;
$$;

GRANT EXECUTE ON FUNCTION fn_check_tax_number_exists(VARCHAR) TO nuzum_app;

-- 4. Reconcile -1,000.00 customer AR balance on company 00000001
-- Check CHQ-AUDIT-2026 for 1,000.00 credited GL 1103 without updating partner balance
UPDATE partners
SET current_balance = ROUND(current_balance - 1000.00, 2)
WHERE id = 'f7c83c5d-bb08-4823-9720-9e284e4074de'
  AND company_id = '11111111-1111-1111-1111-111111111111'
  AND current_balance = 1710.00;

