-- Migration 69: Harden SECURITY DEFINER search_path, execute grants, and atomic rate limiter table

-- 1. Create atomic rate limiter table
CREATE TABLE IF NOT EXISTS rate_limit_buckets (
  key VARCHAR(255) PRIMARY KEY,
  count INT NOT NULL DEFAULT 1,
  reset_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rate_limit_reset ON rate_limit_buckets(reset_at);
GRANT SELECT, INSERT, UPDATE, DELETE ON rate_limit_buckets TO nuzum_app;

-- 2. Harden SECURITY DEFINER functions with search_path and grant isolation
ALTER FUNCTION public.resolve_session_tenant_company_id(text) SET search_path = public, pg_temp;
REVOKE EXECUTE ON FUNCTION public.resolve_session_tenant_company_id(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.resolve_session_tenant_company_id(text) TO nuzum_app;

ALTER FUNCTION public.set_tenant_context(uuid) SET search_path = public, pg_temp;
REVOKE EXECUTE ON FUNCTION public.set_tenant_context(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.set_tenant_context(uuid) TO nuzum_app;

ALTER FUNCTION public.fn_cleanup_expired_sessions() SET search_path = public, pg_temp;
REVOKE EXECUTE ON FUNCTION public.fn_cleanup_expired_sessions() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.fn_cleanup_expired_sessions() TO nuzum_app;

ALTER FUNCTION public.resolve_login_tenant_company_id(text, text) SET search_path = public, pg_temp;
REVOKE EXECUTE ON FUNCTION public.resolve_login_tenant_company_id(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.resolve_login_tenant_company_id(text, text) TO nuzum_app;

ALTER FUNCTION public.fn_lookup_company_for_auth(varchar) SET search_path = public, pg_temp;
REVOKE EXECUTE ON FUNCTION public.fn_lookup_company_for_auth(varchar) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.fn_lookup_company_for_auth(varchar) TO nuzum_app;

ALTER FUNCTION public.fn_check_tax_number_exists(varchar) SET search_path = public, pg_temp;
REVOKE EXECUTE ON FUNCTION public.fn_check_tax_number_exists(varchar) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.fn_check_tax_number_exists(varchar) TO nuzum_app;

-- 3. VIEWER permission revocation for HR and Audit
UPDATE role_permissions
SET can_view = FALSE, can_create = FALSE, can_edit = FALSE, can_delete = FALSE, can_post = FALSE, can_approve = FALSE
WHERE role_id IN (SELECT id FROM roles WHERE code = 'VIEWER')
  AND module_key IN ('hr', 'audit');
