-- Controlled purchase orders, warehouse receipts, and supplier invoice matching.
INSERT INTO chart_of_accounts
    (company_id, account_code, name_ar, account_type, level, normal_balance, is_postable, current_debit, current_credit)
SELECT id, '2106', 'بضاعة مستلمة غير مفوترة (GRNI)', 'LIABILITY', 2, 'CREDIT', TRUE, 0.00, 0.00
FROM companies
ON CONFLICT (company_id, account_code) DO NOTHING;

INSERT INTO chart_of_accounts
    (company_id, account_code, name_ar, account_type, level, normal_balance, is_postable, current_debit, current_credit)
SELECT id, '1203', 'ضريبة القيمة المضافة على المدخلات القابلة للاسترداد', 'ASSET', 2, 'DEBIT', TRUE, 0.00, 0.00
FROM companies
ON CONFLICT (company_id, account_code) DO NOTHING;

DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM chart_of_accounts
        WHERE account_code = '2106'
          AND (account_type <> 'LIABILITY' OR normal_balance <> 'CREDIT' OR is_postable IS NOT TRUE)
    ) THEN
        RAISE EXCEPTION 'Account code 2106 must be a postable credit-balance liability for GRNI.';
    END IF;
    IF EXISTS (
        SELECT 1 FROM chart_of_accounts
        WHERE account_code = '1203'
          AND (account_type <> 'ASSET' OR normal_balance <> 'DEBIT' OR is_postable IS NOT TRUE)
    ) THEN
        RAISE EXCEPTION 'Account code 1203 must be a postable debit-balance asset for recoverable input VAT.';
    END IF;
END $$;

CREATE TABLE IF NOT EXISTS purchase_orders (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    branch_id UUID NOT NULL,
    supplier_id UUID NOT NULL,
    order_number VARCHAR(40) NOT NULL,
    order_date DATE NOT NULL,
    status VARCHAR(24) NOT NULL DEFAULT 'PENDING_APPROVAL'
        CHECK (status IN ('PENDING_APPROVAL', 'APPROVED', 'PARTIALLY_RECEIVED', 'RECEIVED', 'REJECTED')),
    request_payload JSONB NOT NULL,
    payload_hash CHAR(64) NOT NULL,
    idempotency_key VARCHAR(128) NOT NULL,
    order_total NUMERIC(18,2) NOT NULL CHECK (order_total > 0),
    requested_by UUID NOT NULL REFERENCES users(id),
    approved_by UUID REFERENCES users(id),
    reviewed_by UUID REFERENCES users(id),
    reviewed_at TIMESTAMPTZ,
    review_note TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(company_id, id),
    UNIQUE(company_id, order_number),
    UNIQUE(company_id, idempotency_key),
    FOREIGN KEY (company_id, branch_id) REFERENCES branches(company_id, id),
    FOREIGN KEY (company_id, supplier_id) REFERENCES partners(company_id, id),
    CHECK (approved_by IS NULL OR approved_by <> requested_by)
);

CREATE TABLE IF NOT EXISTS purchase_order_lines (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    purchase_order_id UUID NOT NULL,
    product_id UUID NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
    line_number INTEGER NOT NULL CHECK (line_number > 0),
    ordered_quantity NUMERIC(18,2) NOT NULL CHECK (ordered_quantity > 0),
    received_quantity NUMERIC(18,2) NOT NULL DEFAULT 0 CHECK (received_quantity >= 0 AND received_quantity <= ordered_quantity),
    unit_cost NUMERIC(18,2) NOT NULL CHECK (unit_cost > 0),
    tax_rate NUMERIC(5,2) NOT NULL DEFAULT 0 CHECK (tax_rate >= 0 AND tax_rate <= 100),
    UNIQUE(company_id, id),
    UNIQUE(purchase_order_id, line_number),
    UNIQUE(purchase_order_id, product_id),
    FOREIGN KEY (company_id, purchase_order_id) REFERENCES purchase_orders(company_id, id) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS purchase_receipts (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    branch_id UUID NOT NULL,
    purchase_order_id UUID NOT NULL,
    receipt_number VARCHAR(60) NOT NULL,
    idempotency_key VARCHAR(128) NOT NULL,
    payload_hash CHAR(64) NOT NULL,
    journal_entry_id UUID REFERENCES journal_entries(id),
    received_by UUID NOT NULL REFERENCES users(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(company_id, id),
    UNIQUE(company_id, receipt_number),
    UNIQUE(company_id, idempotency_key),
    FOREIGN KEY (company_id, branch_id) REFERENCES branches(company_id, id),
    FOREIGN KEY (company_id, purchase_order_id) REFERENCES purchase_orders(company_id, id) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS purchase_receipt_lines (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    receipt_id UUID NOT NULL,
    purchase_order_line_id UUID NOT NULL,
    product_id UUID NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
    quantity NUMERIC(18,2) NOT NULL CHECK (quantity > 0),
    unit_cost NUMERIC(18,2) NOT NULL CHECK (unit_cost > 0),
    net_amount NUMERIC(18,2) NOT NULL CHECK (net_amount > 0),
    inventory_value NUMERIC(18,2) NOT NULL CHECK (inventory_value > 0),
    UNIQUE(company_id, id),
    UNIQUE(receipt_id, purchase_order_line_id),
    FOREIGN KEY (company_id, receipt_id) REFERENCES purchase_receipts(company_id, id) ON DELETE RESTRICT,
    FOREIGN KEY (company_id, purchase_order_line_id) REFERENCES purchase_order_lines(company_id, id) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS supplier_invoice_matches (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    branch_id UUID NOT NULL,
    purchase_order_id UUID NOT NULL,
    receipt_id UUID NOT NULL,
    supplier_id UUID NOT NULL,
    invoice_number VARCHAR(50) NOT NULL,
    invoice_date DATE NOT NULL,
    document_reference VARCHAR(250) NOT NULL,
    document_sha256 CHAR(64) NOT NULL CHECK (document_sha256 ~ '^[0-9a-fA-F]{64}$'),
    subtotal NUMERIC(18,2) NOT NULL CHECK (subtotal >= 0),
    tax_amount NUMERIC(18,2) NOT NULL CHECK (tax_amount >= 0),
    total_amount NUMERIC(18,2) NOT NULL CHECK (total_amount > 0),
    payload_hash CHAR(64) NOT NULL,
    idempotency_key VARCHAR(128) NOT NULL,
    requested_by UUID NOT NULL REFERENCES users(id),
    status VARCHAR(24) NOT NULL DEFAULT 'PENDING_VERIFICATION'
        CHECK (status IN ('PENDING_VERIFICATION', 'POSTED', 'REJECTED')),
    reviewed_by UUID REFERENCES users(id),
    reviewed_at TIMESTAMPTZ,
    review_note TEXT,
    invoice_id UUID REFERENCES invoices(id),
    journal_entry_id UUID REFERENCES journal_entries(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(company_id, id),
    UNIQUE(company_id, idempotency_key),
    FOREIGN KEY (company_id, branch_id) REFERENCES branches(company_id, id),
    FOREIGN KEY (company_id, purchase_order_id) REFERENCES purchase_orders(company_id, id),
    FOREIGN KEY (company_id, receipt_id) REFERENCES purchase_receipts(company_id, id),
    FOREIGN KEY (company_id, supplier_id) REFERENCES partners(company_id, id),
    CHECK (ROUND(subtotal + tax_amount, 2) = total_amount)
);

CREATE INDEX IF NOT EXISTS idx_purchase_orders_branch_status
    ON purchase_orders(company_id, branch_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_purchase_receipts_order
    ON purchase_receipts(company_id, purchase_order_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_supplier_invoice_matches_status
    ON supplier_invoice_matches(company_id, branch_id, status, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS uq_supplier_invoice_matches_active_number
    ON supplier_invoice_matches(company_id, invoice_number) WHERE status <> 'REJECTED';
CREATE UNIQUE INDEX IF NOT EXISTS uq_supplier_invoice_matches_active_receipt
    ON supplier_invoice_matches(company_id, receipt_id) WHERE status <> 'REJECTED';

DO $$
DECLARE
    table_name TEXT;
BEGIN
    FOREACH table_name IN ARRAY ARRAY[
        'purchase_orders', 'purchase_order_lines', 'purchase_receipts',
        'purchase_receipt_lines', 'supplier_invoice_matches'
    ] LOOP
        EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', table_name);
        EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', table_name);
        EXECUTE format('DROP POLICY IF EXISTS tenant_isolation_policy ON %I', table_name);
        EXECUTE format(
            'CREATE POLICY tenant_isolation_policy ON %I USING (company_id = NULLIF(current_setting(''app.current_company_id'', true), '''')::uuid) WITH CHECK (company_id = NULLIF(current_setting(''app.current_company_id'', true), '''')::uuid)',
            table_name
        );
        EXECUTE format('GRANT SELECT, INSERT, UPDATE ON %I TO nuzum_app', table_name);
    END LOOP;
END $$;
