-- Migration 56: Performance Optimization & Query Composite Indexes (P1)
-- Speeds up van-sales summary, financial statement queries, and partner/product lookups

CREATE INDEX IF NOT EXISTS idx_van_sales_invoices_comp_created ON van_sales_invoices (company_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_van_loading_orders_comp_created ON van_loading_orders (company_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_van_cash_collections_comp_created ON van_cash_collections (company_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_van_inventory_balances_van_qty ON van_inventory_balances (van_id, current_qty);
CREATE INDEX IF NOT EXISTS idx_journal_entry_lines_acc_je ON journal_entry_lines (account_id, journal_entry_id);
CREATE INDEX IF NOT EXISTS idx_journal_entries_comp_date ON journal_entries (company_id, entry_date DESC);
CREATE INDEX IF NOT EXISTS idx_partners_comp_type ON partners (company_id, partner_type);
CREATE INDEX IF NOT EXISTS idx_products_comp_sku ON products (company_id, sku);
