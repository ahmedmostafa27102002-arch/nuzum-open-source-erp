-- Migration 67: Refresh Token Family Replay Resolution
-- Updates resolve_session_tenant_company_id to recognize both active and previous refresh token hashes
-- enabling automatic tenant context resolution for immediate token family revocation upon replay attack.

CREATE OR REPLACE FUNCTION public.resolve_session_tenant_company_id(p_refresh_token_hash text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
AS $function$
DECLARE
    v_comp_id UUID;
BEGIN
    SELECT company_id INTO v_comp_id
    FROM user_sessions
    WHERE refresh_token_hash = p_refresh_token_hash
       OR previous_refresh_token_hash = p_refresh_token_hash
    LIMIT 1;
    RETURN v_comp_id;
END;
$function$;
