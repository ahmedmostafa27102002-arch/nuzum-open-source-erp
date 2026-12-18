-- ============================================================================
-- Migration 19: إصلاح أمان عزل الدخول للمستأجرين ومنع التصادم العشوائي
-- Nuzum Cloud ERP v4.0 — Multi-Tenant Login Security Patch
-- ============================================================================

CREATE OR REPLACE FUNCTION resolve_login_tenant_company_id(p_email TEXT, p_tax_number TEXT DEFAULT NULL)
RETURNS UUID AS $$
DECLARE
    v_comp_id UUID;
    v_count INT;
    v_clean_tax TEXT;
BEGIN
    IF p_tax_number IS NOT NULL AND TRIM(p_tax_number) <> '' THEN
        v_clean_tax := REGEXP_REPLACE(TRIM(p_tax_number), '[^0-9]', '', 'g');
        SELECT u.company_id INTO v_comp_id
        FROM users u
        JOIN companies c ON c.id = u.company_id
        WHERE LOWER(u.email) = LOWER(TRIM(p_email))
          AND (
            c.tax_number = TRIM(p_tax_number)
            OR (v_clean_tax <> '' AND REGEXP_REPLACE(c.tax_number, '[^0-9]', '', 'g') = v_clean_tax)
          )
          AND u.is_active = TRUE
          AND c.is_active = TRUE
        LIMIT 1;
        RETURN v_comp_id;
    ELSE
        -- إذا لم يتم تمرير الرقم الضريبي، نتحقق هل البريد مسجل في شركة واحدة نشطة فقط
        SELECT COUNT(DISTINCT u.company_id) INTO v_count
        FROM users u
        JOIN companies c ON c.id = u.company_id
        WHERE LOWER(u.email) = LOWER(TRIM(p_email))
          AND u.is_active = TRUE
          AND c.is_active = TRUE;

        IF v_count = 1 THEN
            SELECT u.company_id INTO v_comp_id
            FROM users u
            JOIN companies c ON c.id = u.company_id
            WHERE LOWER(u.email) = LOWER(TRIM(p_email))
              AND u.is_active = TRUE
              AND c.is_active = TRUE
            LIMIT 1;
            RETURN v_comp_id;
        ELSE
            -- إذا كان البريد غير موجود أو مسجلاً في أكثر من شركة، نرجع NULL لمنع العشوائية
            RETURN NULL;
        END IF;
    END IF;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

GRANT EXECUTE ON FUNCTION resolve_login_tenant_company_id(TEXT, TEXT) TO nuzum_app;
