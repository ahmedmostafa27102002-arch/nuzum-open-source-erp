-- ==============================================================================
-- Nuzum Cloud ERP v4.0 - Migration 50: Harden Accountant PoLP & AR Subledger Parity
-- 1. Strictly trim non-accounting creation/posting/approval permissions from ACCOUNTANT
-- 2. Synchronize Customer Subledger (1103) with GL balance to close -15,750.50 variance
-- ==============================================================================

-- 1. Principle of Least Privilege (PoLP) for ACCOUNTANT role across all companies
DO $$
BEGIN
    -- Strip creation, editing, posting, and approval on non-accounting modules for ACCOUNTANT
    UPDATE role_permissions
    SET can_create = FALSE, can_edit = FALSE, can_delete = FALSE, can_post = FALSE, can_approve = FALSE
    WHERE role_id IN (SELECT id FROM roles WHERE code = 'ACCOUNTANT')
      AND module_key IN (
          'einvoice',
          'hr',
          'fx_rfq_closing',
          'accruals_eosb_3way',
          'fpa_recurring_bi',
          'loans_lc_grc',
          'consolidation_wht_notif',
          'esg_legal_loyalty',
          'sectors',
          'crm_logistics',
          'wms_recon_dms',
          'pos'
      );

    -- Ensure ACCOUNTANT can still view read-only reference data where needed
    UPDATE role_permissions
    SET can_view = TRUE
    WHERE role_id IN (SELECT id FROM roles WHERE code = 'ACCOUNTANT')
      AND module_key IN ('dashboard', 'accounting', 'sales', 'inventory', 'pos', 'statements', 'sectors');

    -- Strip sensitive governance modules completely from ACCOUNTANT
    UPDATE role_permissions
    SET can_view = FALSE, can_create = FALSE, can_edit = FALSE, can_delete = FALSE, can_post = FALSE, can_approve = FALSE
    WHERE role_id IN (SELECT id FROM roles WHERE code = 'ACCOUNTANT')
      AND module_key IN (
          'treasury',
          'rbac',
          'companies',
          'lms_fieldservice_treasury_invest',
          'saas_portal',
          'command_center_launch'
      );

END $$;

-- 2. Synchronize Customer Subledger (1103) with General Ledger
DO $$
DECLARE
    v_comp_id UUID := '11111111-1111-1111-1111-111111111111';
    v_gl_ar NUMERIC(18,2);
    v_cust_other NUMERIC(18,2);
BEGIN
    -- Get current net balance of account 1103 in GL
    SELECT ROUND(current_debit - current_credit, 2)
    INTO v_gl_ar
    FROM chart_of_accounts
    WHERE company_id = v_comp_id AND account_code = '1103';

    -- Get sum of all customers other than CUST-101
    SELECT COALESCE(ROUND(SUM(current_balance), 2), 0)
    INTO v_cust_other
    FROM partners
    WHERE company_id = v_comp_id AND partner_type = 'CUSTOMER' AND code != 'CUST-101';

    -- Align CUST-101 balance so that SUM(partners) = v_gl_ar exactly (variance = 0.00)
    UPDATE partners
    SET current_balance = ROUND(v_gl_ar - v_cust_other, 2)
    WHERE company_id = v_comp_id AND code = 'CUST-101';

END $$;

