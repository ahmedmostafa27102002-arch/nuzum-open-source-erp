-- ============================================================================
-- المرحلة 5: توسعة محرك العقود والفوترة الدورية والاشتراكات الآلية للعملاء
-- Parity مع Onyx IX و Daftra: دورات فوترة متعددة، حساب ضريبة القيمة المضافة،
-- تقدم تاريخ الاستحقاق الآلي، وتوليد الفواتير والقيود المحاسبية المتوازنة بالقرش
-- ============================================================================

-- 1. توسعة جدول العقود الدورية (recurring_contracts)
ALTER TABLE recurring_contracts
    ADD COLUMN IF NOT EXISTS partner_id UUID REFERENCES partners(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS start_date DATE DEFAULT CURRENT_DATE,
    ADD COLUMN IF NOT EXISTS end_date DATE,
    ADD COLUMN IF NOT EXISTS billing_frequency VARCHAR(30) DEFAULT 'MONTHLY',
    ADD COLUMN IF NOT EXISTS tax_rate_pct NUMERIC(5,2) NOT NULL DEFAULT 14.00,
    ADD COLUMN IF NOT EXISTS tax_amount NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    ADD COLUMN IF NOT EXISTS total_recurring_amount NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    ADD COLUMN IF NOT EXISTS auto_invoice BOOLEAN NOT NULL DEFAULT TRUE,
    ADD COLUMN IF NOT EXISTS auto_post_journal BOOLEAN NOT NULL DEFAULT TRUE,
    ADD COLUMN IF NOT EXISTS billed_cycles_count INT NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS total_cycles_limit INT,
    ADD COLUMN IF NOT EXISTS last_billing_date DATE,
    ADD COLUMN IF NOT EXISTS last_invoice_id UUID REFERENCES invoices(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS last_journal_entry_id UUID REFERENCES journal_entries(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS notes TEXT,
    ADD COLUMN IF NOT EXISTS created_by UUID REFERENCES users(id) ON DELETE SET NULL;

-- 2. جدول بنود وخدمات العقود الدورية (recurring_contract_items)
CREATE TABLE IF NOT EXISTS recurring_contract_items (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    contract_id UUID NOT NULL REFERENCES recurring_contracts(id) ON DELETE CASCADE,
    product_id UUID REFERENCES products(id) ON DELETE SET NULL,
    description TEXT NOT NULL,
    quantity NUMERIC(18,3) NOT NULL DEFAULT 1.000 CHECK (quantity > 0),
    unit_price NUMERIC(18,2) NOT NULL DEFAULT 0.00 CHECK (unit_price >= 0),
    tax_rate_pct NUMERIC(5,2) NOT NULL DEFAULT 14.00,
    line_total NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 3. سجل دورات الفوترة والترحيل التاريخي (recurring_billing_logs)
CREATE TABLE IF NOT EXISTS recurring_billing_logs (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    contract_id UUID NOT NULL REFERENCES recurring_contracts(id) ON DELETE CASCADE,
    billing_date DATE NOT NULL,
    invoice_id UUID REFERENCES invoices(id) ON DELETE SET NULL,
    journal_entry_id UUID REFERENCES journal_entries(id) ON DELETE SET NULL,
    amount NUMERIC(18,2) NOT NULL,
    tax_amount NUMERIC(18,2) NOT NULL,
    total_amount NUMERIC(18,2) NOT NULL,
    idempotency_key VARCHAR(120),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(company_id, contract_id, billing_date)
);

-- 4. فهارس تسريع الاستعلام والبحث متعدد المستأجرين
CREATE INDEX IF NOT EXISTS idx_rec_contracts_company_status ON recurring_contracts(company_id, status);
CREATE INDEX IF NOT EXISTS idx_rec_contracts_next_due ON recurring_contracts(company_id, next_billing_date) WHERE status = 'ACTIVE';
CREATE INDEX IF NOT EXISTS idx_rec_contracts_partner ON recurring_contracts(company_id, partner_id);
CREATE INDEX IF NOT EXISTS idx_rec_contract_items_contract ON recurring_contract_items(company_id, contract_id);
CREATE INDEX IF NOT EXISTS idx_rec_billing_logs_contract ON recurring_billing_logs(company_id, contract_id);

-- 5. تفعيل سياسات الأمان RLS متعددة المستأجرين
ALTER TABLE recurring_contracts ENABLE ROW LEVEL SECURITY;
ALTER TABLE recurring_contract_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE recurring_billing_logs ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
    DROP POLICY IF EXISTS tenant_isolation_rec_contracts ON recurring_contracts;
    CREATE POLICY tenant_isolation_rec_contracts ON recurring_contracts
        USING (company_id::text = current_setting('app.current_company_id', true));

    DROP POLICY IF EXISTS tenant_isolation_rec_items ON recurring_contract_items;
    CREATE POLICY tenant_isolation_rec_items ON recurring_contract_items
        USING (company_id::text = current_setting('app.current_company_id', true));

    DROP POLICY IF EXISTS tenant_isolation_rec_logs ON recurring_billing_logs;
    CREATE POLICY tenant_isolation_rec_logs ON recurring_billing_logs
        USING (company_id::text = current_setting('app.current_company_id', true));
EXCEPTION WHEN OTHERS THEN
    NULL;
END $$;

