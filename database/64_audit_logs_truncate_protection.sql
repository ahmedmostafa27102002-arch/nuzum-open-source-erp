-- Migration 64: Audit Logs Statement-Level TRUNCATE Protection
DROP TRIGGER IF EXISTS trg_audit_logs_prevent_truncate ON audit_logs;
CREATE TRIGGER trg_audit_logs_prevent_truncate
BEFORE TRUNCATE ON audit_logs
FOR EACH STATEMENT
EXECUTE FUNCTION prevent_audit_log_tamper();

REVOKE ALL ON audit_logs FROM PUBLIC;
REVOKE UPDATE, DELETE, TRUNCATE ON audit_logs FROM nuzum_app;
GRANT SELECT, INSERT ON audit_logs TO nuzum_app;
