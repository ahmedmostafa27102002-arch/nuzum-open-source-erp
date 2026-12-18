-- ============================================================================
-- Migration 54: Strict Tenant Binding on Login (Require companyNumber Pair)
-- Nuzum Cloud ERP v4.0 — Reject Login Without Explicit Company Identifier
-- ============================================================================

CREATE OR REPLACE FUNCTION resolve_login_tenant_company_id(
    p_identifier TEXT,
    p_company_ref TEXT DEFAULT NULL
)
RETURNS UUID AS $$
DECLARE
    v_comp_id UUID;
    v_clean_ref TEXT;
    v_clean_tax TEXT;
    v_clean_id TEXT;
BEGIN
    v_clean_ref := TRIM(COALESCE(p_company_ref, ''));
    v_clean_id := TRIM(COALESCE(p_identifier, ''));

    -- إلزامية وجود رقم الشركة أو الرقم الضريبي الصريح: لا يُسمح بحل المستأجر من اسم المستخدم وحده أبداً
    IF v_clean_ref = '' OR v_clean_id = '' THEN
        RETURN NULL;
    END IF;

    -- 1. البحث الصارم بالزوج (رقم الشركة 8 أرقام + اسم المستخدم/البريد)
    SELECT c.id INTO v_comp_id
    FROM companies c
    JOIN users u ON u.company_id = c.id
    WHERE (
        c.company_number = v_clean_ref
        OR (v_clean_ref ~ '^[0-9]{1,8}$' AND c.company_number = LPAD(v_clean_ref, 8, '0'))
    )
      AND (LOWER(u.username) = LOWER(v_clean_id) OR LOWER(u.email) = LOWER(v_clean_id))
      AND u.is_active = TRUE
      AND c.is_active = TRUE
    LIMIT 1;

    IF v_comp_id IS NOT NULL THEN
        RETURN v_comp_id;
    END IF;

    -- 2. البحث البديل بالزوج (الرقم الضريبي غير الفارغ + اسم المستخدم/البريد) للتوافق العكسي
    v_clean_tax := REGEXP_REPLACE(v_clean_ref, '[^0-9]', '', 'g');
    SELECT c.id INTO v_comp_id
    FROM companies c
    JOIN users u ON u.company_id = c.id
    WHERE (
        c.tax_number = v_clean_ref
        OR (v_clean_tax <> '' AND REGEXP_REPLACE(c.tax_number, '[^0-9]', '', 'g') = v_clean_tax)
    )
      AND (LOWER(u.username) = LOWER(v_clean_id) OR LOWER(u.email) = LOWER(v_clean_id))
      AND u.is_active = TRUE
      AND c.is_active = TRUE
    LIMIT 1;

    RETURN v_comp_id;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

CREATE OR REPLACE FUNCTION fn_lookup_company_for_auth(p_identifier VARCHAR)
RETURNS TABLE (
    id UUID,
    company_number VARCHAR,
    name_ar VARCHAR,
    name_en VARCHAR,
    tax_number VARCHAR,
    is_active BOOLEAN
) AS $$
DECLARE
    v_clean TEXT := TRIM(COALESCE(p_identifier, ''));
    v_clean_digits TEXT := REGEXP_REPLACE(TRIM(COALESCE(p_identifier, '')), '[^0-9]', '', 'g');
BEGIN
    IF v_clean = '' THEN
        RETURN;
    END IF;

    RETURN QUERY
    SELECT c.id, c.company_number, c.name_ar, c.name_en, c.tax_number, c.is_active
    FROM companies c
    WHERE (
        c.company_number = v_clean
        OR (v_clean ~ '^[0-9]{1,8}$' AND c.company_number = LPAD(v_clean, 8, '0'))
        OR c.tax_number = v_clean
        OR (v_clean_digits <> '' AND REGEXP_REPLACE(c.tax_number, '[^0-9]', '', 'g') = v_clean_digits)
        OR c.id::text = v_clean
    )
    AND c.is_active = TRUE
    LIMIT 1;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nuzum_app') THEN
        GRANT EXECUTE ON FUNCTION resolve_login_tenant_company_id(TEXT, TEXT) TO nuzum_app;
        GRANT EXECUTE ON FUNCTION fn_lookup_company_for_auth(VARCHAR) TO nuzum_app;
    END IF;
END $$;
