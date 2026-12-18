-- ============================================================================
-- الخطوة 14: القوائم المالية المجمّعة، ضريبة الخصم والتحصيل (WHT)، والإشعارات الفورية
-- ============================================================================

CREATE TABLE IF NOT EXISTS intercompany_transactions (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    holding_group_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    txn_code VARCHAR(40) NOT NULL,
    from_entity_name VARCHAR(200) NOT NULL,
    to_entity_name VARCHAR(200) NOT NULL,
    description TEXT NOT NULL,
    amount NUMERIC(18,2) NOT NULL CHECK (amount > 0),
    elimination_status VARCHAR(40) NOT NULL DEFAULT 'PENDING_ELIMINATION',
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(holding_group_id, txn_code)
);

CREATE TABLE IF NOT EXISTS withholding_tax_records (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    wht_code VARCHAR(40) NOT NULL,
    vendor_name VARCHAR(200) NOT NULL,
    tax_category VARCHAR(120) NOT NULL,
    gross_amount NUMERIC(18,2) NOT NULL CHECK (gross_amount > 0),
    wht_rate NUMERIC(5,2) NOT NULL CHECK (wht_rate IN (1.00, 3.00, 5.00, 10.00)),
    wht_amount NUMERIC(18,2) NOT NULL,
    net_payable NUMERIC(18,2) NOT NULL,
    form_reference VARCHAR(80) NOT NULL DEFAULT 'FORM_41_EG',
    status VARCHAR(40) NOT NULL DEFAULT 'PENDING_REMITTANCE',
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(company_id, wht_code)
);

CREATE TABLE IF NOT EXISTS omnichannel_notifications (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    notif_code VARCHAR(40) NOT NULL,
    channel VARCHAR(40) NOT NULL CHECK (channel IN ('WHATSAPP_API', 'SMTP_EMAIL', 'SMS_GATEWAY')),
    recipient VARCHAR(200) NOT NULL,
    trigger_event TEXT NOT NULL,
    delivery_status VARCHAR(40) NOT NULL DEFAULT 'DELIVERED',
    sent_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);
