-- Persist customer receipts and supplier payments with optional invoice allocation.
CREATE UNIQUE INDEX IF NOT EXISTS uq_branches_company_id ON branches(company_id, id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_partners_company_id ON partners(company_id, id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_invoices_company_id ON invoices(company_id, id);

INSERT INTO chart_of_accounts
    (company_id, account_code, name_ar, account_type, level, normal_balance, is_postable, current_debit, current_credit)
SELECT id, '1205', 'دفعات مقدمة للموردين', 'ASSET', 2, 'DEBIT', TRUE, 0.00, 0.00
FROM companies
ON CONFLICT (company_id, account_code) DO NOTHING;

INSERT INTO chart_of_accounts
    (company_id, account_code, name_ar, account_type, level, normal_balance, is_postable, current_debit, current_credit)
SELECT id, '2205', 'دفعات مقدمة من العملاء', 'LIABILITY', 2, 'CREDIT', TRUE, 0.00, 0.00
FROM companies
ON CONFLICT (company_id, account_code) DO NOTHING;

CREATE TABLE IF NOT EXISTS partner_payment_receipts (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    branch_id UUID NOT NULL,
    partner_id UUID NOT NULL,
    payment_direction VARCHAR(24) NOT NULL CHECK (payment_direction IN ('CUSTOMER_RECEIPT', 'SUPPLIER_PAYMENT')),
    receipt_number VARCHAR(50) NOT NULL,
    payment_date DATE NOT NULL,
    amount NUMERIC(18,2) NOT NULL CHECK (amount > 0),
    cash_account_code VARCHAR(30) NOT NULL CHECK (cash_account_code IN ('1101', '1102')),
    reference_number VARCHAR(120),
    note TEXT,
    idempotency_key VARCHAR(128) NOT NULL,
    payload_hash CHAR(64) NOT NULL,
    journal_entry_id UUID NOT NULL REFERENCES journal_entries(id),
    created_by UUID REFERENCES users(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(company_id, receipt_number),
    UNIQUE(company_id, idempotency_key),
    FOREIGN KEY (company_id, branch_id) REFERENCES branches(company_id, id),
    FOREIGN KEY (company_id, partner_id) REFERENCES partners(company_id, id)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_partner_payment_receipts_company_id ON partner_payment_receipts(company_id, id);

CREATE TABLE IF NOT EXISTS partner_payment_allocations (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    payment_receipt_id UUID NOT NULL,
    invoice_id UUID NOT NULL,
    amount NUMERIC(18,2) NOT NULL CHECK (amount > 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(payment_receipt_id, invoice_id),
    FOREIGN KEY (company_id, payment_receipt_id) REFERENCES partner_payment_receipts(company_id, id),
    FOREIGN KEY (company_id, invoice_id) REFERENCES invoices(company_id, id)
);

CREATE INDEX IF NOT EXISTS idx_partner_payments_company_partner_date
    ON partner_payment_receipts(company_id, partner_id, payment_date DESC);
CREATE INDEX IF NOT EXISTS idx_partner_payment_allocations_company_invoice
    ON partner_payment_allocations(company_id, invoice_id);

ALTER TABLE partner_payment_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE partner_payment_receipts FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_policy ON partner_payment_receipts;
CREATE POLICY tenant_isolation_policy ON partner_payment_receipts
    USING (company_id = NULLIF(current_setting('app.current_company_id', true), '')::uuid)
    WITH CHECK (company_id = NULLIF(current_setting('app.current_company_id', true), '')::uuid);

ALTER TABLE partner_payment_allocations ENABLE ROW LEVEL SECURITY;
ALTER TABLE partner_payment_allocations FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_policy ON partner_payment_allocations;
CREATE POLICY tenant_isolation_policy ON partner_payment_allocations
    USING (company_id = NULLIF(current_setting('app.current_company_id', true), '')::uuid)
    WITH CHECK (company_id = NULLIF(current_setting('app.current_company_id', true), '')::uuid);

GRANT SELECT, INSERT ON partner_payment_receipts TO nuzum_app;
GRANT SELECT, INSERT ON partner_payment_allocations TO nuzum_app;
