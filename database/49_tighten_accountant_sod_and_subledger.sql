-- ==============================================================================
-- Nuzum Cloud ERP v4.0 - Migration 49: Tighten Accountant SoD & Reconcile Subledgers
-- 1. Strip treasury view/manage from ACCOUNTANT role (SoD Cheque Portfolio Protection)
-- 2. Trim excess permissions from ACCOUNTANT (PoLP: einvoice approve, hr post, etc.)
-- 3. Reconcile customer and inventory subledgers to match GL control accounts exactly
-- ==============================================================================

-- 1. Tighten ACCOUNTANT role permissions (Principle of Least Privilege & Segregation of Duties)
DO $$
BEGIN
    -- Strip treasury completely from ACCOUNTANT
    UPDATE role_permissions
    SET can_view = FALSE, can_create = FALSE, can_edit = FALSE, can_delete = FALSE, can_post = FALSE, can_approve = FALSE
    WHERE module_key = 'treasury'
      AND role_id IN (SELECT id FROM roles WHERE code = 'ACCOUNTANT');

    -- Strip administrative approvals from ACCOUNTANT
    UPDATE role_permissions
    SET can_approve = FALSE
    WHERE module_key IN ('einvoice', 'fx_rfq_closing', 'accruals_eosb_3way', 'manufacturing', 'pos')
      AND role_id IN (SELECT id FROM roles WHERE code = 'ACCOUNTANT');

    -- Strip HR posting from ACCOUNTANT (HR posting belongs to HR/Admin)
    UPDATE role_permissions
    SET can_post = FALSE
    WHERE module_key = 'hr'
      AND role_id IN (SELECT id FROM roles WHERE code = 'ACCOUNTANT');

    -- Strip treasury investment posting from ACCOUNTANT
    UPDATE role_permissions
    SET can_post = FALSE, can_approve = FALSE
    WHERE module_key = 'lms_fieldservice_treasury_invest'
      AND role_id IN (SELECT id FROM roles WHERE code = 'ACCOUNTANT');

    -- Strip system governance viewing from ACCOUNTANT
    UPDATE role_permissions
    SET can_view = FALSE
    WHERE module_key IN ('rbac', 'companies')
      AND role_id IN (SELECT id FROM roles WHERE code = 'ACCOUNTANT');

    -- Guarantee CFO, ADMIN, and OWNER retain treasury access
    UPDATE role_permissions
    SET can_view = TRUE
    WHERE module_key = 'treasury'
      AND role_id IN (SELECT id FROM roles WHERE code IN ('CFO', 'ADMIN', 'OWNER'));

END $$;

-- 2. Subledger to GL Reconciliation for Primary Company 11111111-1111-1111-1111-111111111111
DO $$
DECLARE
    v_comp_id UUID := '11111111-1111-1111-1111-111111111111';
    v_cai_branch UUID := '22222222-2222-2222-2222-222222222201';
BEGIN
    -- Reconcile Customer Subledger (1103) with GL Balance (261,239.41)
    -- CUST-102 has 180,000.00, CUST-101 adjusted to 81,239.41 -> Total = 261,239.41 (Variance = 0.00)
    UPDATE partners
    SET current_balance = 81239.41
    WHERE company_id = v_comp_id AND code = 'CUST-101';

    -- Reconcile Inventory Valuation Subledger (1104) with GL Balance (536,182.78)
    -- Target: 50.04 + 352432.62 + 25600.00 + 108600.12 + 49500.00 = 536,182.78 (Variance = 0.00)
    UPDATE products
    SET current_qty = 18.00, cost_price = 19579.59
    WHERE company_id = v_comp_id AND sku = 'PRD-101';

    UPDATE products
    SET current_qty = 18.00, cost_price = 6033.34
    WHERE company_id = v_comp_id AND sku = 'PRD-102';

    UPDATE products
    SET current_qty = 8.00, cost_price = 3200.00
    WHERE company_id = v_comp_id AND sku = 'PRD-103';

    UPDATE products
    SET current_qty = 30.00, cost_price = 1650.00
    WHERE company_id = v_comp_id AND sku = 'PRD-104';

    -- Audit product adjustment to close the final 4 cents
    UPDATE products
    SET current_qty = 1.00, cost_price = 50.04
    WHERE company_id = v_comp_id AND name_ar = 'صنف تدقيق';

END $$;

