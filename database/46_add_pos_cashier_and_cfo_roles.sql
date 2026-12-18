-- Migration 46: Create Dedicated POS_CASHIER and CFO Roles with Least-Privilege & Separation of Duties (SoD)

DO $$
DECLARE
    v_company_id UUID := '11111111-1111-1111-1111-111111111111';
    v_cashier_role_id UUID;
    v_cfo_role_id UUID;
BEGIN
    -- 1. Create or get POS_CASHIER role
    SELECT id INTO v_cashier_role_id FROM roles WHERE company_id = v_company_id AND code = 'POS_CASHIER';
    IF v_cashier_role_id IS NULL THEN
        INSERT INTO roles (company_id, code, name_ar, description, is_system_role)
        VALUES (v_company_id, 'POS_CASHIER', 'كاشير نقطة البيع والمعارض', 'إصدار فواتير نقاط البيع الفورية وتحصيل نقدية المعارض فقط دون صلاحيات محاسبية أو بنكية', TRUE)
        RETURNING id INTO v_cashier_role_id;
    END IF;

    -- 2. Create or get CFO role
    SELECT id INTO v_cfo_role_id FROM roles WHERE company_id = v_company_id AND code = 'CFO';
    IF v_cfo_role_id IS NULL THEN
        INSERT INTO roles (company_id, code, name_ar, description, is_system_role)
        VALUES (v_company_id, 'CFO', 'المدير المالي التنفيذي (CFO)', 'صلاحيات إشرافية واعتمادات مالية ومراجعة القيود والقوائم الختامية', TRUE)
        RETURNING id INTO v_cfo_role_id;
    END IF;

    -- 3. Configure POS_CASHIER permissions (Strict Least Privilege: POS + Sales Create/Post only, NO accounting, NO treasury)
    DELETE FROM role_permissions WHERE role_id = v_cashier_role_id;
    INSERT INTO role_permissions (role_id, module_key, can_view, can_create, can_edit, can_delete, can_post, can_approve)
    VALUES
        (v_cashier_role_id, 'dashboard', TRUE, FALSE, FALSE, FALSE, FALSE, FALSE),
        (v_cashier_role_id, 'pos',       TRUE, TRUE,  FALSE, FALSE, TRUE,  FALSE),
        (v_cashier_role_id, 'sales',     TRUE, TRUE,  FALSE, FALSE, TRUE,  FALSE),
        (v_cashier_role_id, 'inventory', TRUE, FALSE, FALSE, FALSE, FALSE, FALSE);

    -- 4. Configure CFO permissions (Full Approval and Financial Oversight)
    DELETE FROM role_permissions WHERE role_id = v_cfo_role_id;
    INSERT INTO role_permissions (role_id, module_key, can_view, can_create, can_edit, can_delete, can_post, can_approve)
    VALUES
        (v_cfo_role_id, 'dashboard',       TRUE, TRUE,  FALSE, FALSE, FALSE, FALSE),
        (v_cfo_role_id, 'companies',       TRUE, FALSE, FALSE, FALSE, FALSE, FALSE),
        (v_cfo_role_id, 'accounting',      TRUE, TRUE,  TRUE,  FALSE, TRUE,  TRUE),
        (v_cfo_role_id, 'treasury',        TRUE, TRUE,  TRUE,  FALSE, TRUE,  TRUE),
        (v_cfo_role_id, 'statements',      TRUE, FALSE, FALSE, FALSE, FALSE, FALSE),
        (v_cfo_role_id, 'fpa_recurring_bi',TRUE, TRUE,  TRUE,  FALSE, TRUE,  TRUE),
        (v_cfo_role_id, 'loans_lc_grc',    TRUE, TRUE,  TRUE,  FALSE, TRUE,  TRUE),
        (v_cfo_role_id, 'einvoice',        TRUE, TRUE,  FALSE, FALSE, TRUE,  TRUE),
        (v_cfo_role_id, 'hr',              TRUE, FALSE, FALSE, FALSE, TRUE,  TRUE),
        (v_cfo_role_id, 'sales',           TRUE, FALSE, FALSE, FALSE, FALSE, TRUE),
        (v_cfo_role_id, 'inventory',       TRUE, FALSE, FALSE, FALSE, FALSE, FALSE);

    -- 5. Reassign users to their dedicated specialized roles
    UPDATE users SET role_id = v_cashier_role_id WHERE username = 'pos_cashier' AND company_id = v_company_id;
    UPDATE users SET role_id = v_cfo_role_id     WHERE username = 'cfo_cleo'    AND company_id = v_company_id;

END $$;

