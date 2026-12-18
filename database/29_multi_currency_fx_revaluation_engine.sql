-- =========================================================================
-- المرحلة 6: محرك إعادة تقييم العملات الأجنبية وفروق أسعار الصرف
-- Multi-Currency Revaluation & Realized/Unrealized FX Engine
-- =========================================================================

-- 1. التأكد من وجود حسابات فروق العملة في شجرة الحسابات (Chart of Accounts)
INSERT INTO chart_of_accounts
    (company_id, account_code, name_ar, account_type, level, normal_balance, is_postable, current_debit, current_credit)
SELECT id, '4201', 'أرباح فروق تقييم وسعر صرف العملات الأجنبية (FX Gain)', 'REVENUE', 2, 'CREDIT', TRUE, 0.00, 0.00
FROM companies
ON CONFLICT (company_id, account_code) DO UPDATE
SET name_ar = 'أرباح فروق تقييم وسعر صرف العملات الأجنبية (FX Gain)', is_postable = TRUE;

INSERT INTO chart_of_accounts
    (company_id, account_code, name_ar, account_type, level, normal_balance, is_postable, current_debit, current_credit)
SELECT id, '5201', 'خسائر فروق تقييم وسعر صرف العملات الأجنبية (FX Loss)', 'EXPENSE', 2, 'DEBIT', TRUE, 0.00, 0.00
FROM companies
ON CONFLICT (company_id, account_code) DO UPDATE
SET name_ar = 'خسائر فروق تقييم وسعر صرف العملات الأجنبية (FX Loss)', is_postable = TRUE;

INSERT INTO chart_of_accounts
    (company_id, account_code, name_ar, account_type, level, normal_balance, is_postable, current_debit, current_credit)
SELECT id, '1105', 'حسابات البنوك والخزينة بالعملات الأجنبية', 'ASSET', 2, 'DEBIT', TRUE, 0.00, 0.00
FROM companies
ON CONFLICT (company_id, account_code) DO NOTHING;

-- 2. توسيع جدول العملات currencies_fx
ALTER TABLE currencies_fx ADD COLUMN IF NOT EXISTS symbol VARCHAR(10) DEFAULT '$';
ALTER TABLE currencies_fx ADD COLUMN IF NOT EXISTS is_base BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE currencies_fx ADD COLUMN IF NOT EXISTS buy_rate NUMERIC(14,4) NOT NULL DEFAULT 1.0000;
ALTER TABLE currencies_fx ADD COLUMN IF NOT EXISTS sell_rate NUMERIC(14,4) NOT NULL DEFAULT 1.0000;
ALTER TABLE currencies_fx ADD COLUMN IF NOT EXISTS last_revalued_at TIMESTAMPTZ;
ALTER TABLE currencies_fx ADD COLUMN IF NOT EXISTS notes TEXT;
ALTER TABLE currencies_fx ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

-- 3. جدول تاريخ وسجل أسعار الصرف اليومية (Currency Exchange Rates History)
CREATE TABLE IF NOT EXISTS currency_exchange_rates_history (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    currency_code VARCHAR(10) NOT NULL,
    rate_date DATE NOT NULL,
    official_rate NUMERIC(14,4) NOT NULL CHECK (official_rate > 0),
    buy_rate NUMERIC(14,4) NOT NULL DEFAULT 1.0000 CHECK (buy_rate > 0),
    sell_rate NUMERIC(14,4) NOT NULL DEFAULT 1.0000 CHECK (sell_rate > 0),
    source VARCHAR(100) NOT NULL DEFAULT 'CENTRAL_BANK',
    created_by UUID REFERENCES users(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(company_id, currency_code, rate_date)
);

CREATE INDEX IF NOT EXISTS idx_curr_fx_hist_company_date
    ON currency_exchange_rates_history(company_id, currency_code, rate_date DESC);

-- 4. جدول دفعات إعادة التقييم المالي الدوري (FX Revaluation Runs)
CREATE TABLE IF NOT EXISTS fx_revaluation_runs (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    branch_id UUID NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
    run_code VARCHAR(50) NOT NULL,
    revaluation_date DATE NOT NULL,
    target_scope VARCHAR(30) NOT NULL DEFAULT 'ALL' CHECK (target_scope IN ('ALL', 'CASH_BANK', 'RECEIVABLES', 'PAYABLES')),
    currency_code VARCHAR(10) NOT NULL,
    old_exchange_rate NUMERIC(14,4) NOT NULL CHECK (old_exchange_rate > 0),
    new_exchange_rate NUMERIC(14,4) NOT NULL CHECK (new_exchange_rate > 0),
    total_foreign_balance NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    total_unrealized_gain NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    total_unrealized_loss NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    net_unrealized_fx NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    journal_entry_id UUID REFERENCES journal_entries(id),
    idempotency_key VARCHAR(128) NOT NULL,
    status VARCHAR(30) NOT NULL DEFAULT 'POSTED' CHECK (status IN ('DRAFT', 'POSTED', 'REVERSED')),
    notes TEXT,
    created_by UUID REFERENCES users(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(company_id, run_code),
    UNIQUE(company_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_fx_runs_company_date
    ON fx_revaluation_runs(company_id, revaluation_date DESC);

-- 5. جدول سطور وبنود دفعة إعادة التقييم (FX Revaluation Run Items)
CREATE TABLE IF NOT EXISTS fx_revaluation_run_items (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    run_id UUID NOT NULL REFERENCES fx_revaluation_runs(id) ON DELETE CASCADE,
    item_type VARCHAR(30) NOT NULL CHECK (item_type IN ('BANK_ACCOUNT', 'CUSTOMER_RECEIVABLE', 'SUPPLIER_PAYABLE')),
    account_code VARCHAR(30) NOT NULL,
    account_name VARCHAR(150) NOT NULL,
    partner_id UUID REFERENCES partners(id) ON DELETE SET NULL,
    partner_name VARCHAR(180),
    foreign_balance NUMERIC(18,2) NOT NULL,
    book_rate NUMERIC(14,4) NOT NULL,
    book_local_amount NUMERIC(18,2) NOT NULL,
    new_rate NUMERIC(14,4) NOT NULL,
    revalued_local_amount NUMERIC(18,2) NOT NULL,
    fx_diff_amount NUMERIC(18,2) NOT NULL,
    gain_or_loss VARCHAR(10) NOT NULL CHECK (gain_or_loss IN ('GAIN', 'LOSS', 'NONE')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_fx_run_items_run
    ON fx_revaluation_run_items(company_id, run_id);

-- 6. جدول تسويات فروق العملة المحققة عند سداد الفواتير (Realized FX Gain/Loss Logs)
CREATE TABLE IF NOT EXISTS fx_realized_gain_loss_logs (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    branch_id UUID NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
    partner_id UUID NOT NULL REFERENCES partners(id) ON DELETE CASCADE,
    invoice_id UUID REFERENCES invoices(id) ON DELETE SET NULL,
    currency_code VARCHAR(10) NOT NULL,
    foreign_amount NUMERIC(18,2) NOT NULL CHECK (foreign_amount > 0),
    invoice_rate NUMERIC(14,4) NOT NULL CHECK (invoice_rate > 0),
    settlement_rate NUMERIC(14,4) NOT NULL CHECK (settlement_rate > 0),
    invoice_local_amount NUMERIC(18,2) NOT NULL,
    settlement_local_amount NUMERIC(18,2) NOT NULL,
    realized_diff NUMERIC(18,2) NOT NULL,
    gain_or_loss VARCHAR(10) NOT NULL CHECK (gain_or_loss IN ('GAIN', 'LOSS')),
    journal_entry_id UUID REFERENCES journal_entries(id),
    idempotency_key VARCHAR(128) NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(company_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_fx_realized_company_partner
    ON fx_realized_gain_loss_logs(company_id, partner_id, created_at DESC);

-- 7. تفعيل سياسات الأمان والعزل التام على مستوى الصف (Row-Level Security - RLS)
ALTER TABLE currency_exchange_rates_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE currency_exchange_rates_history FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_policy ON currency_exchange_rates_history;
CREATE POLICY tenant_isolation_policy ON currency_exchange_rates_history
    USING (company_id = NULLIF(current_setting('app.current_company_id', true), '')::uuid)
    WITH CHECK (company_id = NULLIF(current_setting('app.current_company_id', true), '')::uuid);

ALTER TABLE fx_revaluation_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE fx_revaluation_runs FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_policy ON fx_revaluation_runs;
CREATE POLICY tenant_isolation_policy ON fx_revaluation_runs
    USING (company_id = NULLIF(current_setting('app.current_company_id', true), '')::uuid)
    WITH CHECK (company_id = NULLIF(current_setting('app.current_company_id', true), '')::uuid);

ALTER TABLE fx_revaluation_run_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE fx_revaluation_run_items FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_policy ON fx_revaluation_run_items;
CREATE POLICY tenant_isolation_policy ON fx_revaluation_run_items
    USING (company_id = NULLIF(current_setting('app.current_company_id', true), '')::uuid)
    WITH CHECK (company_id = NULLIF(current_setting('app.current_company_id', true), '')::uuid);

ALTER TABLE fx_realized_gain_loss_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE fx_realized_gain_loss_logs FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_policy ON fx_realized_gain_loss_logs;
CREATE POLICY tenant_isolation_policy ON fx_realized_gain_loss_logs
    USING (company_id = NULLIF(current_setting('app.current_company_id', true), '')::uuid)
    WITH CHECK (company_id = NULLIF(current_setting('app.current_company_id', true), '')::uuid);

GRANT SELECT, INSERT, UPDATE, DELETE ON currency_exchange_rates_history TO nuzum_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON fx_revaluation_runs TO nuzum_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON fx_revaluation_run_items TO nuzum_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON fx_realized_gain_loss_logs TO nuzum_app;

