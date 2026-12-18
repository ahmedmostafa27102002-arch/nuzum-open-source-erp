-- Migration 66: Automated Session Cleanup Maintenance Routine
CREATE OR REPLACE FUNCTION fn_cleanup_expired_sessions()
RETURNS integer
SECURITY DEFINER
AS $$
DECLARE
    deleted_count integer;
BEGIN
    DELETE FROM user_sessions
    WHERE expires_at < NOW() OR is_revoked = TRUE;
    GET DIAGNOSTICS deleted_count = ROW_COUNT;
    RETURN deleted_count;
END;
$$ LANGUAGE plpgsql;

GRANT EXECUTE ON FUNCTION fn_cleanup_expired_sessions() TO nuzum_app;
