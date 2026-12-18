-- Migration 70: consume_rate_limit_bucket function and cleanup procedure
CREATE OR REPLACE FUNCTION public.consume_rate_limit_bucket(
  p_key VARCHAR(255),
  p_window_ms INT
)
RETURNS TABLE (
  count INT,
  reset_sec INT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  RETURN QUERY
  INSERT INTO rate_limit_buckets (key, count, reset_at)
  VALUES (p_key, 1, NOW() + (p_window_ms || ' milliseconds')::INTERVAL)
  ON CONFLICT (key) DO UPDATE
  SET count = CASE
        WHEN rate_limit_buckets.reset_at < NOW() THEN 1
        ELSE rate_limit_buckets.count + 1
      END,
      reset_at = CASE
        WHEN rate_limit_buckets.reset_at < NOW() THEN NOW() + (p_window_ms || ' milliseconds')::INTERVAL
        ELSE rate_limit_buckets.reset_at
      END
  RETURNING rate_limit_buckets.count, GREATEST(1, EXTRACT(EPOCH FROM (rate_limit_buckets.reset_at - NOW()))::int);
END;
$$;

REVOKE EXECUTE ON FUNCTION public.consume_rate_limit_bucket(VARCHAR, INT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.consume_rate_limit_bucket(VARCHAR, INT) TO nuzum_app;

CREATE OR REPLACE FUNCTION public.fn_cleanup_expired_rate_limit_buckets()
RETURNS INT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  deleted_count INT;
BEGIN
  DELETE FROM rate_limit_buckets WHERE reset_at < NOW() - INTERVAL '10 minutes';
  GET DIAGNOSTICS deleted_count = ROW_COUNT;
  RETURN deleted_count;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.fn_cleanup_expired_rate_limit_buckets() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.fn_cleanup_expired_rate_limit_buckets() TO nuzum_app;
