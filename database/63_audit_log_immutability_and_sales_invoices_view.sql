-- Migration 63: Audit Logs Immutability Enforcement & Sales Invoices View
-- Enforces absolute append-only immutability on audit_logs and provides standard sales_invoices view

-- 1. Create immutability trigger function
CREATE OR REPLACE FUNCTION prevent_audit_log_tamper()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'Audit logs are immutable. UPDATE and DELETE operations are strictly prohibited.'
    USING ERRCODE = '55000';
END;
$$ LANGUAGE plpgsql;

-- 2. Bind trigger to audit_logs
DROP TRIGGER IF EXISTS trg_audit_logs_immutable ON audit_logs;
CREATE TRIGGER trg_audit_logs_immutable
BEFORE UPDATE OR DELETE ON audit_logs
FOR EACH ROW
EXECUTE FUNCTION prevent_audit_log_tamper();

-- 3. Revoke UPDATE, DELETE, TRUNCATE from application role nuzum_app
REVOKE UPDATE, DELETE, TRUNCATE ON audit_logs FROM nuzum_app;

-- 4. Create standard sales_invoices view over invoices with security_invoker
CREATE OR REPLACE VIEW sales_invoices
WITH (security_invoker = true) AS
SELECT * FROM invoices
WHERE invoice_type = 'SALES';

-- Grant SELECT on view to nuzum_app
GRANT SELECT ON sales_invoices TO nuzum_app;
