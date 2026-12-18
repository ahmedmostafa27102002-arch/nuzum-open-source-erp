-- =================================================================================
-- Migration 71: Commercial SaaS RLS Hardening, Activation Replay Table & Tax Secret Columns
-- 1. Create consumed_activation_codes table with RLS + nuzum_app grants (removes runtime DDL)
-- 2. Update saas_webhook_logs RLS policy to allow platform webhook logging & idempotency
--    when app.current_company_id is unset, while enforcing strict tenant isolation when set
-- 3. Enable & FORCE ROW LEVEL SECURITY on Executive BI tables (tenant_id) + grant nuzum_app
-- 4. Widen tenant_tax_credentials secret columns to TEXT for AES-256-GCM encrypted storage
-- 5. Add hardened SECURITY DEFINER helpers for cross-tenant trial tax check & SuperAdmin tenant list
-- =================================================================================

-- 1. Single-use activation / invite code ledger (prevents replay attacks under nuzum_app)
CREATE TABLE IF NOT EXISTS consumed_activation_codes (
  code_hash VARCHAR(64) PRIMARY KEY,
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  consumed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE consumed_activation_codes ENABLE ROW LEVEL SECURITY;
ALTER TABLE consumed_activation_codes FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_policy ON consumed_activation_codes;
CREATE POLICY tenant_isolation_policy ON consumed_activation_codes
  FOR ALL
  USING (company_id = NULLIF(current_setting('app.current_company_id', true), '')::uuid)
  WITH CHECK (company_id = NULLIF(current_setting('app.current_company_id', true), '')::uuid);

-- 2. SaaS Webhook Logs RLS policy (supports unauthenticated gateway idempotency + tenant isolation)
ALTER TABLE saas_webhook_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE saas_webhook_logs FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_policy ON saas_webhook_logs;
DROP POLICY IF EXISTS saas_webhook_logs_isolation_policy ON saas_webhook_logs;
CREATE POLICY saas_webhook_logs_isolation_policy ON saas_webhook_logs
  FOR ALL
  USING (
    NULLIF(current_setting('app.current_company_id', true), '') IS NULL
    OR company_id = NULLIF(current_setting('app.current_company_id', true), '')::uuid
  )
  WITH CHECK (
    NULLIF(current_setting('app.current_company_id', true), '') IS NULL
    OR company_id IS NULL
    OR company_id = NULLIF(current_setting('app.current_company_id', true), '')::uuid
  );

-- 3. Executive Financial BI Cockpit tables (use tenant_id VARCHAR(64), missed by Migration 65)
ALTER TABLE bi_financial_snapshots ENABLE ROW LEVEL SECURITY;
ALTER TABLE bi_financial_snapshots FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_policy ON bi_financial_snapshots;
CREATE POLICY tenant_isolation_policy ON bi_financial_snapshots
  FOR ALL
  USING (tenant_id = NULLIF(current_setting('app.current_company_id', true), ''))
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_company_id', true), ''));

ALTER TABLE bi_covenant_rules ENABLE ROW LEVEL SECURITY;
ALTER TABLE bi_covenant_rules FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_policy ON bi_covenant_rules;
CREATE POLICY tenant_isolation_policy ON bi_covenant_rules
  FOR ALL
  USING (tenant_id = NULLIF(current_setting('app.current_company_id', true), ''))
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_company_id', true), ''));

ALTER TABLE bi_early_warning_alerts ENABLE ROW LEVEL SECURITY;
ALTER TABLE bi_early_warning_alerts FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_policy ON bi_early_warning_alerts;
CREATE POLICY tenant_isolation_policy ON bi_early_warning_alerts
  FOR ALL
  USING (tenant_id = NULLIF(current_setting('app.current_company_id', true), ''))
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_company_id', true), ''));

-- 4. Widen tenant_tax_credentials secret columns to TEXT for AES-256-GCM ciphertext envelopes
ALTER TABLE tenant_tax_credentials
  ALTER COLUMN eta_client_secret TYPE TEXT,
  ALTER COLUMN eta_token_pin TYPE TEXT;

-- 5. Hardened SECURITY DEFINER helpers for cross-tenant trial check & SuperAdmin platform view
CREATE OR REPLACE FUNCTION public.fn_has_tax_number_used_trial(p_tax_number VARCHAR)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  RETURN EXISTS (
    SELECT 1
    FROM public.tenant_licenses
    WHERE has_used_trial = TRUE
      AND REGEXP_REPLACE(COALESCE(tax_number, ''), '[^0-9]', '', 'g') = REGEXP_REPLACE(COALESCE(p_tax_number, ''), '[^0-9]', '', 'g')
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.fn_list_platform_tenants()
RETURNS TABLE (
  id UUID,
  company_number VARCHAR,
  name_ar VARCHAR,
  name_en VARCHAR,
  tax_number VARCHAR,
  commercial_reg VARCHAR,
  country_code CHAR(2),
  currency_code CHAR(3),
  is_active BOOLEAN,
  created_at TIMESTAMPTZ,
  license_code VARCHAR,
  edition VARCHAR,
  license_status VARCHAR,
  trial_started_at TIMESTAMPTZ,
  trial_ends_at TIMESTAMPTZ,
  expires_at TIMESTAMPTZ,
  days_remaining INT,
  total_users INT,
  total_invoices INT,
  total_products INT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  RETURN QUERY
  SELECT
    c.id,
    c.company_number,
    c.name_ar,
    c.name_en,
    c.tax_number,
    c.commercial_reg,
    c.country_code,
    c.currency_code,
    c.is_active,
    c.created_at,
    tl.license_code,
    tl.edition,
    tl.license_status,
    tl.trial_started_at,
    tl.trial_ends_at,
    tl.expires_at,
    GREATEST(0, CEIL(EXTRACT(EPOCH FROM (COALESCE(tl.expires_at, tl.trial_ends_at) - NOW())) / 86400))::int AS days_remaining,
    (SELECT COUNT(*)::int FROM public.users u WHERE u.company_id = c.id) AS total_users,
    (SELECT COUNT(*)::int FROM public.invoices inv WHERE inv.company_id = c.id) AS total_invoices,
    (SELECT COUNT(*)::int FROM public.products p WHERE p.company_id = c.id) AS total_products
  FROM public.companies c
  LEFT JOIN public.tenant_licenses tl ON tl.company_id = c.id
  ORDER BY c.created_at DESC;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.fn_has_tax_number_used_trial(VARCHAR) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.fn_list_platform_tenants() FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nuzum_app') THEN
    GRANT SELECT, INSERT ON TABLE consumed_activation_codes TO nuzum_app;
    GRANT SELECT, INSERT, UPDATE ON TABLE saas_webhook_logs TO nuzum_app;
    GRANT USAGE, SELECT ON SEQUENCE saas_webhook_logs_id_seq TO nuzum_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE bi_financial_snapshots TO nuzum_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE bi_covenant_rules TO nuzum_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE bi_early_warning_alerts TO nuzum_app;
    GRANT EXECUTE ON FUNCTION public.fn_has_tax_number_used_trial(VARCHAR) TO nuzum_app;
    GRANT EXECUTE ON FUNCTION public.fn_list_platform_tenants() TO nuzum_app;
  END IF;
END $$;
