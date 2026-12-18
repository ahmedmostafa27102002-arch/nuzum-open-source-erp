-- Migration 47: Grant Purchasing and Accruals Permissions to CFO and Enforce SoD on Purchasing Orders

DO $$
DECLARE
    v_company_id UUID := '11111111-1111-1111-1111-111111111111';
    v_cfo_role_id UUID;
    v_cashier_role_id UUID;
    v_wms_role_id UUID;
    v_purchasing_mgr_role_id UUID;
BEGIN
    -- 1. Get CFO role ID
    SELECT id INTO v_cfo_role_id FROM roles WHERE company_id = v_company_id AND code = 'CFO';
    
    IF v_cfo_role_id IS NOT NULL THEN
        -- Ensure CFO has full approve & view & post permissions on purchasing and accruals_eosb_3way
        DELETE FROM role_permissions WHERE role_id = v_cfo_role_id AND module_key IN ('purchasing', 'accruals_eosb_3way');
        
        INSERT INTO role_permissions (role_id, module_key, can_view, can_create, can_edit, can_delete, can_post, can_approve)
        VALUES
            (v_cfo_role_id, 'purchasing',         TRUE, TRUE,  TRUE,  FALSE, TRUE, TRUE),
            (v_cfo_role_id, 'accruals_eosb_3way', TRUE, TRUE,  TRUE,  FALSE, TRUE, TRUE);
    END IF;

    -- 2. Verify POS_CASHIER role has strictly NO purchasing or accruals permissions
    SELECT id INTO v_cashier_role_id FROM roles WHERE company_id = v_company_id AND code = 'POS_CASHIER';
    IF v_cashier_role_id IS NOT NULL THEN
        DELETE FROM role_permissions WHERE role_id = v_cashier_role_id AND module_key IN ('purchasing', 'accruals_eosb_3way');
    END IF;

    -- 3. Verify INVENTORY_MGR (WMS Manager) has inventory permissions but NO purchasing order pricing view
    SELECT id INTO v_wms_role_id FROM roles WHERE company_id = v_company_id AND code = 'INVENTORY_MGR';
    IF v_wms_role_id IS NOT NULL THEN
        DELETE FROM role_permissions WHERE role_id = v_wms_role_id AND module_key IN ('purchasing', 'accruals_eosb_3way');
    END IF;

END $$;

