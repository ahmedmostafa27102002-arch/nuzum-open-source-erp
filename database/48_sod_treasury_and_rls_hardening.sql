-- ============================================================================
-- Migration 48: فصل مهام الخزينة (SoD Treasury) وتشديد عزل RLS على القيود والشركات
-- Nuzum Cloud ERP v4.0 — SoD Treasury & Deep Defense RLS Hardening
-- ============================================================================

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'neondb_owner') THEN
        SET ROLE neondb_owner;
    END IF;
END $$;

-- 1. فصل مهام الخزينة (SoD): نزع صلاحيات التسييل والاعتماد من دور المحاسب (ACCOUNTANT)
-- وإبقاؤها حصرياً للمدير المالي (CFO) والإدارة العليا (OWNER / ADMIN)
DO $$
DECLARE
    r RECORD;
BEGIN
    -- نزع can_post و can_approve و can_create و can_edit على الخزينة من كافة أدوار ACCOUNTANT
    FOR r IN SELECT id FROM roles WHERE code = 'ACCOUNTANT' LOOP
        UPDATE role_permissions
        SET can_post = FALSE,
            can_approve = FALSE,
            can_create = FALSE,
            can_edit = FALSE,
            can_view = TRUE
        WHERE role_id = r.id AND module_key = 'treasury';

        -- في حال لم يكن السجل موجوداً أصلاً، نضمن إدخاله بصلاحية قراءة فقط
        INSERT INTO role_permissions (role_id, module_key, can_view, can_create, can_edit, can_delete, can_post, can_approve)
        VALUES (r.id, 'treasury', TRUE, FALSE, FALSE, FALSE, FALSE, FALSE)
        ON CONFLICT (role_id, module_key) DO UPDATE
        SET can_post = FALSE, can_approve = FALSE, can_create = FALSE, can_edit = FALSE, can_view = TRUE;
    END LOOP;

    -- التأكيد على منح المدير المالي (CFO) كافة صلاحيات الخزينة
    FOR r IN SELECT id, company_id FROM roles WHERE code = 'CFO' LOOP
        INSERT INTO role_permissions (role_id, module_key, can_view, can_create, can_edit, can_delete, can_post, can_approve)
        VALUES (r.id, 'treasury', TRUE, TRUE, TRUE, FALSE, TRUE, TRUE)
        ON CONFLICT (role_id, module_key) DO UPDATE
        SET can_view = TRUE, can_create = TRUE, can_edit = TRUE, can_post = TRUE, can_approve = TRUE;
    END LOOP;
END $$;

-- 2. الدفاع العميق (F5): إضافة company_id وتفعيل RLS على جدول سطور القيود اليومية (journal_entry_lines)
ALTER TABLE journal_entry_lines ADD COLUMN IF NOT EXISTS company_id UUID REFERENCES companies(id) ON DELETE CASCADE;

-- ملء company_id للأسطر الحالية من جدول القيود الأب
UPDATE journal_entry_lines jel
SET company_id = je.company_id
FROM journal_entries je
WHERE jel.journal_entry_id = je.id AND jel.company_id IS NULL;

-- تفريغ أحداث الزناد المؤجلة (trg_check_journal_balance) قبل تعديل خصائص الجدول عبر ALTER TABLE
SET CONSTRAINTS ALL IMMEDIATE;
SET CONSTRAINTS ALL DEFERRED;

-- دالة زناد (Trigger) لضبط company_id تلقائياً عند أي إدراج جديد حتى لو لم يمرره الاستعلام
CREATE OR REPLACE FUNCTION trg_set_journal_entry_lines_company_id()
RETURNS TRIGGER AS $$
BEGIN
    IF NEW.company_id IS NULL THEN
        SELECT company_id INTO NEW.company_id FROM journal_entries WHERE id = NEW.journal_entry_id;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_auto_je_lines_company_id ON journal_entry_lines;
CREATE TRIGGER trg_auto_je_lines_company_id
BEFORE INSERT ON journal_entry_lines
FOR EACH ROW EXECUTE FUNCTION trg_set_journal_entry_lines_company_id();

-- تفعيل وفرض عزل المستأجرين (RLS) على سطور القيود
ALTER TABLE journal_entry_lines ENABLE ROW LEVEL SECURITY;
ALTER TABLE journal_entry_lines FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation_policy ON journal_entry_lines;
CREATE POLICY tenant_isolation_policy ON journal_entry_lines
    USING (company_id = NULLIF(current_setting('app.current_company_id', true), '')::uuid)
    WITH CHECK (company_id = NULLIF(current_setting('app.current_company_id', true), '')::uuid);

-- 3. الدفاع العميق (F6): تفعيل RLS على جدول الشركات (companies) مع حماية تسجيل الدخول
ALTER TABLE companies ENABLE ROW LEVEL SECURITY;
ALTER TABLE companies FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation_policy ON companies;
CREATE POLICY tenant_isolation_policy ON companies
    USING (id = NULLIF(current_setting('app.current_company_id', true), '')::uuid)
    WITH CHECK (id = NULLIF(current_setting('app.current_company_id', true), '')::uuid);

-- دالة تسجيل دخول آمنة (SECURITY DEFINER) للبحث عن معرف الشركة بدون كسر عزل RLS
CREATE OR REPLACE FUNCTION fn_lookup_company_for_auth(p_identifier VARCHAR)
RETURNS TABLE (
    id UUID,
    company_number VARCHAR,
    name_ar VARCHAR,
    name_en VARCHAR,
    tax_number VARCHAR,
    is_active BOOLEAN
) AS $$
BEGIN
    RETURN QUERY
    SELECT c.id, c.company_number, c.name_ar, c.name_en, c.tax_number, c.is_active
    FROM companies c
    WHERE (
        c.company_number = p_identifier
        OR c.company_number = LPAD(p_identifier, 8, '0')
        OR c.tax_number = p_identifier
        OR REGEXP_REPLACE(c.tax_number, '[^0-9]', '', 'g') = REGEXP_REPLACE(p_identifier, '[^0-9]', '', 'g')
        OR c.id::text = p_identifier
    )
    AND c.is_active = TRUE
    LIMIT 1;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

-- 4. منح الصلاحيات لدور التطبيق nuzum_app
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nuzum_app') THEN
        GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO nuzum_app;
        GRANT SELECT, INSERT, UPDATE, DELETE ON journal_entry_lines TO nuzum_app;
        GRANT SELECT ON companies TO nuzum_app;
        GRANT EXECUTE ON FUNCTION fn_lookup_company_for_auth(VARCHAR) TO nuzum_app;
    END IF;
    RESET ROLE;
END $$;
