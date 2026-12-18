-- ============================================================================
-- Nuzum Cloud ERP v4.0 - Migration 53: Fix Trade Finance RLS & Van Sales Subledger Parity
-- ============================================================================

-- 1. تفعيل سياسات أمان تعدد المستأجرين (RLS Policies) لجداول التمويل التجاري
-- Fix P0: Ensure trade_finance_bank_guarantees and trade_finance_lc_lifecycle have proper RLS policies
ALTER TABLE trade_finance_bank_guarantees ENABLE ROW LEVEL SECURITY;
ALTER TABLE trade_finance_bank_guarantees FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation_policy ON trade_finance_bank_guarantees;
CREATE POLICY tenant_isolation_policy ON trade_finance_bank_guarantees
    USING (company_id = NULLIF(current_setting('app.current_company_id', true), '')::uuid)
    WITH CHECK (company_id = NULLIF(current_setting('app.current_company_id', true), '')::uuid);

ALTER TABLE trade_finance_lc_lifecycle ENABLE ROW LEVEL SECURITY;
ALTER TABLE trade_finance_lc_lifecycle FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation_policy ON trade_finance_lc_lifecycle;
CREATE POLICY tenant_isolation_policy ON trade_finance_lc_lifecycle
    USING (company_id = NULLIF(current_setting('app.current_company_id', true), '')::uuid)
    WITH CHECK (company_id = NULLIF(current_setting('app.current_company_id', true), '')::uuid);

-- 2. دعم منع التكرار (Idempotency) في التقفيلة اليومية لمبيعات التوزيع (Van Sales EOD)
ALTER TABLE van_eod_reconciliations 
ADD COLUMN IF NOT EXISTS offline_client_id VARCHAR(150);

CREATE INDEX IF NOT EXISTS idx_van_eod_recon_unique_lookup 
ON van_eod_reconciliations (company_id, van_id, reconciliation_date);

CREATE INDEX IF NOT EXISTS idx_van_eod_offline_client_id 
ON van_eod_reconciliations (company_id, offline_client_id);

-- 3. تأكيد منح الصلاحيات لدور التطبيق التشغيلي (nuzum_app)
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nuzum_app') THEN
        GRANT SELECT, INSERT, UPDATE, DELETE ON trade_finance_bank_guarantees TO nuzum_app;
        GRANT SELECT, INSERT, UPDATE, DELETE ON trade_finance_lc_lifecycle TO nuzum_app;
        GRANT SELECT, INSERT, UPDATE, DELETE ON van_warehouses TO nuzum_app;
        GRANT SELECT, INSERT, UPDATE, DELETE ON van_inventory_balances TO nuzum_app;
        GRANT SELECT, INSERT, UPDATE, DELETE ON van_loading_orders TO nuzum_app;
        GRANT SELECT, INSERT, UPDATE, DELETE ON van_loading_order_items TO nuzum_app;
        GRANT SELECT, INSERT, UPDATE, DELETE ON van_sales_invoices TO nuzum_app;
        GRANT SELECT, INSERT, UPDATE, DELETE ON van_sales_invoice_lines TO nuzum_app;
        GRANT SELECT, INSERT, UPDATE, DELETE ON van_cash_collections TO nuzum_app;
        GRANT SELECT, INSERT, UPDATE, DELETE ON van_eod_reconciliations TO nuzum_app;
    END IF;
END $$;

