-- ============================================================================
-- Migration 21: دعم رقم الشركة التسلسلي (8 أرقام) واسم المستخدم وصلاحية صاحب الشركة
-- Nuzum Cloud ERP v4.0 — Sequential Company Number, Username & Owner Role
-- ============================================================================

-- 1. تسلسل أرقام الشركات المكون من 8 خانات (يبدأ من 00000001)
CREATE SEQUENCE IF NOT EXISTS company_number_seq START WITH 1 INCREMENT BY 1;

-- 2. إضافة عمود رقم الشركة في جدول companies
ALTER TABLE companies ADD COLUMN IF NOT EXISTS company_number VARCHAR(8) UNIQUE;

-- 3. ترقيم الشركات الحالية التي لا تملك رقم شركة بتنسيق 8 أرقام (00000001, 00000002, ...)
DO $$
DECLARE
    r RECORD;
    next_num BIGINT;
BEGIN
    FOR r IN SELECT id FROM companies WHERE company_number IS NULL ORDER BY created_at ASC LOOP
        next_num := nextval('company_number_seq');
        UPDATE companies SET company_number = LPAD(next_num::TEXT, 8, '0') WHERE id = r.id;
    END LOOP;
END $$;

-- 4. جعل القيمة الافتراضية للشركات الجديدة هو الرقم التالي بالتسلسل 8 خانات
ALTER TABLE companies ALTER COLUMN company_number SET DEFAULT LPAD(nextval('company_number_seq')::TEXT, 8, '0');

-- 5. إضافة عمود اسم المستخدم في جدول users
ALTER TABLE users ADD COLUMN IF NOT EXISTS username VARCHAR(80);
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_company_username ON users (company_id, LOWER(username)) WHERE username IS NOT NULL;

-- 6. ملء اسم المستخدم للمستخدمين الحاليين إن كان فارغاً استناداً للبريد الإلكتروني
UPDATE users 
SET username = SPLIT_PART(email, '@', 1) 
WHERE username IS NULL;

-- 7. إضافة دور صاحب الشركة (OWNER) لكافة الشركات ومنحه الصلاحيات الكاملة
DO $$
DECLARE
    c RECORD;
    owner_role_id UUID;
    first_admin_id UUID;
BEGIN
    FOR c IN SELECT id FROM companies LOOP
        SELECT id INTO owner_role_id FROM roles WHERE company_id = c.id AND code = 'OWNER';
        IF owner_role_id IS NULL THEN
            INSERT INTO roles (company_id, code, name_ar, description, is_system_role)
            VALUES (c.id, 'OWNER', 'صاحب الشركة (المالك)', 'أعلى صلاحية مطلقة لإدارة الشركة والمديرين والموظفين وكافة الأقسام', TRUE)
            RETURNING id INTO owner_role_id;

            INSERT INTO role_permissions (role_id, module_key, can_view, can_create, can_edit, can_delete, can_post, can_approve)
            SELECT owner_role_id, module_key, TRUE, TRUE, TRUE, TRUE, TRUE, TRUE
            FROM (
                VALUES 
                ('dashboard'), ('companies'), ('rbac'), ('accounting'), ('sales'), ('inventory'), ('pos'), ('hr'),
                ('sectors'), ('einvoice'), ('statements'), ('treasury'), ('manufacturing'), ('saas_portal'),
                ('crm_logistics'), ('fx_rfq_closing'), ('wms_recon_dms'), ('fpa_recurring_bi'),
                ('loans_lc_grc'), ('consolidation_wht_notif'), ('accruals_eosb_3way'),
                ('esg_legal_loyalty'), ('lms_fieldservice_treasury_invest'), ('command_center_launch')
            ) AS mods(module_key)
            ON CONFLICT (role_id, module_key) DO NOTHING;
        END IF;

        -- ترقية أول حساب مسؤول منشئ للشركة إلى دور صاحب الشركة OWNER
        SELECT id INTO first_admin_id 
        FROM users 
        WHERE company_id = c.id 
        ORDER BY created_at ASC 
        LIMIT 1;

        IF first_admin_id IS NOT NULL THEN
            UPDATE users SET role_id = owner_role_id WHERE id = first_admin_id;
        END IF;
    END LOOP;
END $$;

-- 8. تحديث دالة حل الشركة أثناء تسجيل الدخول لتدعم رقم الشركة (8 أرقام) واسم المستخدم
DROP FUNCTION IF EXISTS resolve_login_tenant_company_id(TEXT, TEXT);
CREATE OR REPLACE FUNCTION resolve_login_tenant_company_id(
    p_identifier TEXT,
    p_company_ref TEXT DEFAULT NULL
)
RETURNS UUID AS $$
DECLARE
    v_comp_id UUID;
    v_count INT;
    v_clean_ref TEXT;
BEGIN
    IF p_company_ref IS NOT NULL AND TRIM(p_company_ref) <> '' THEN
        v_clean_ref := TRIM(p_company_ref);

        -- البحث أولاً برقم الشركة (8 أرقام)
        SELECT c.id INTO v_comp_id
        FROM companies c
        JOIN users u ON u.company_id = c.id
        WHERE (c.company_number = v_clean_ref OR c.company_number = LPAD(v_clean_ref, 8, '0'))
          AND (LOWER(u.username) = LOWER(TRIM(p_identifier)) OR LOWER(u.email) = LOWER(TRIM(p_identifier)))
          AND u.is_active = TRUE
          AND c.is_active = TRUE
        LIMIT 1;

        IF v_comp_id IS NOT NULL THEN
            RETURN v_comp_id;
        END IF;

        -- البحث ثانياً بالرقم الضريبي للتوافق العكسي
        SELECT c.id INTO v_comp_id
        FROM companies c
        JOIN users u ON u.company_id = c.id
        WHERE (c.tax_number = v_clean_ref OR REGEXP_REPLACE(c.tax_number, '[^0-9]', '', 'g') = REGEXP_REPLACE(v_clean_ref, '[^0-9]', '', 'g'))
          AND (LOWER(u.username) = LOWER(TRIM(p_identifier)) OR LOWER(u.email) = LOWER(TRIM(p_identifier)))
          AND u.is_active = TRUE
          AND c.is_active = TRUE
        LIMIT 1;

        RETURN v_comp_id;
    ELSE
        -- في حال عدم إدخال رقم الشركة، نتحقق إن كان اسم المستخدم أو البريد فريداً في شركة واحدة نشطة
        SELECT COUNT(DISTINCT u.company_id) INTO v_count
        FROM users u
        JOIN companies c ON c.id = u.company_id
        WHERE (LOWER(u.username) = LOWER(TRIM(p_identifier)) OR LOWER(u.email) = LOWER(TRIM(p_identifier)))
          AND u.is_active = TRUE
          AND c.is_active = TRUE;

        IF v_count = 1 THEN
            SELECT u.company_id INTO v_comp_id
            FROM users u
            JOIN companies c ON c.id = u.company_id
            WHERE (LOWER(u.username) = LOWER(TRIM(p_identifier)) OR LOWER(u.email) = LOWER(TRIM(p_identifier)))
              AND u.is_active = TRUE
              AND c.is_active = TRUE
            LIMIT 1;
            RETURN v_comp_id;
        ELSE
            RETURN NULL;
        END IF;
    END IF;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

GRANT EXECUTE ON FUNCTION resolve_login_tenant_company_id(TEXT, TEXT) TO nuzum_app;
