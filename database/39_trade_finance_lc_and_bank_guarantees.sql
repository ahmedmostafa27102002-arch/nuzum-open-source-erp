-- =========================================================================
-- النواة المؤسسية: الاعتمادات المستندية وخطابات الضمان البنكية والتمويل التجاري
-- المحطة 4: دورة حياة خطابات الضمان (LG)، الاعتمادات المستندية (LC)، ورسملة تكلفة الاستيراد
-- =========================================================================

-- 1. إضافة حسابات الأغطية النقدية والعمولات البنكية للتمويل التجاري
INSERT INTO chart_of_accounts (company_id, account_code, name_ar, account_type, level, normal_balance, current_debit, current_credit)
SELECT id, '1107', 'غطاء نقدي لاعتمادات مستندية محجوزة لدى البنوك', 'ASSET', 2, 'DEBIT', 0.00, 0.00
FROM companies
ON CONFLICT (company_id, account_code) DO NOTHING;

INSERT INTO chart_of_accounts (company_id, account_code, name_ar, account_type, level, normal_balance, current_debit, current_credit)
SELECT id, '1108', 'غطاء نقدي لخطابات ضمان بنكية محجوزة لدى البنوك', 'ASSET', 2, 'DEBIT', 0.00, 0.00
FROM companies
ON CONFLICT (company_id, account_code) DO NOTHING;

INSERT INTO chart_of_accounts (company_id, account_code, name_ar, account_type, level, normal_balance, current_debit, current_credit)
SELECT id, '5106', 'عمولات ومصروفات بنكية للاعتمادات وخطابات الضمان', 'EXPENSE', 2, 'DEBIT', 0.00, 0.00
FROM companies
ON CONFLICT (company_id, account_code) DO NOTHING;

INSERT INTO chart_of_accounts (company_id, account_code, name_ar, account_type, level, normal_balance, current_debit, current_credit)
SELECT id, '5204', 'خسائر ومطالبات تسييل خطابات الضمان', 'EXPENSE', 2, 'DEBIT', 0.00, 0.00
FROM companies
ON CONFLICT (company_id, account_code) DO NOTHING;

-- 2. جدول خطابات الضمان البنكية المتقدمة (Bank Guarantees - LG)
CREATE TABLE IF NOT EXISTS trade_finance_bank_guarantees (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    branch_id UUID NOT NULL REFERENCES branches(id),
    lg_number VARCHAR(50) NOT NULL,
    issuing_bank VARCHAR(150) NOT NULL,
    beneficiary_name VARCHAR(200) NOT NULL,
    project_contract_ref VARCHAR(150),
    lg_type VARCHAR(40) NOT NULL 
        CHECK (lg_type IN ('BID_BOND', 'PERFORMANCE_BOND', 'ADVANCE_PAYMENT_BOND', 'MAINTENANCE_BOND', 'FINANCIAL_BOND')),
    currency VARCHAR(10) NOT NULL DEFAULT 'EGP',
    lg_amount NUMERIC(18,2) NOT NULL CHECK (lg_amount > 0),
    cash_margin_pct NUMERIC(5,2) NOT NULL DEFAULT 10.00 CHECK (cash_margin_pct >= 0 AND cash_margin_pct <= 100),
    cash_margin_amount NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    bank_commission NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    issue_date DATE NOT NULL DEFAULT CURRENT_DATE,
    expiry_date DATE NOT NULL,
    status VARCHAR(30) NOT NULL DEFAULT 'ISSUED' 
        CHECK (status IN ('ISSUED', 'RENEWED', 'RELEASED_RETURNED', 'LIQUIDATED_CONFISCATED', 'CANCELLED')),
    issuance_journal_entry_id UUID REFERENCES journal_entries(id),
    release_journal_entry_id UUID REFERENCES journal_entries(id),
    notes TEXT,
    created_by UUID REFERENCES users(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(company_id, lg_number)
);

CREATE INDEX IF NOT EXISTS idx_tf_bg_company_status ON trade_finance_bank_guarantees(company_id, status);
CREATE INDEX IF NOT EXISTS idx_tf_bg_expiry ON trade_finance_bank_guarantees(company_id, expiry_date);

-- 3. جدول الاعتمادات المستندية المتقدمة ورسملة التكاليف (Letters of Credit Lifecycle - LC)
CREATE TABLE IF NOT EXISTS trade_finance_lc_lifecycle (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    branch_id UUID NOT NULL REFERENCES branches(id),
    lc_number VARCHAR(50) NOT NULL,
    lc_type VARCHAR(30) NOT NULL DEFAULT 'IMPORT_SIGHT' 
        CHECK (lc_type IN ('IMPORT_SIGHT', 'IMPORT_USANCE', 'EXPORT_CONFIRMED')),
    foreign_partner_name VARCHAR(200) NOT NULL,
    issuing_bank VARCHAR(150) NOT NULL,
    currency VARCHAR(10) NOT NULL DEFAULT 'USD',
    exchange_rate NUMERIC(12,4) NOT NULL DEFAULT 1.0000,
    foreign_fob_amount NUMERIC(18,2) NOT NULL,
    fob_amount_egp NUMERIC(18,2) NOT NULL,
    cash_margin_amount NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    bank_commission NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    shipping_insurance_cost NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    customs_and_taxes_cost NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    total_landed_cost NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    current_stage VARCHAR(30) NOT NULL DEFAULT 'ISSUED' 
        CHECK (current_stage IN ('ISSUED', 'DOCUMENTS_MATCHED', 'GOODS_RECEIVED_LANDED', 'SETTLED_CLOSED', 'CANCELLED')),
    issuance_journal_entry_id UUID REFERENCES journal_entries(id),
    landed_journal_entry_id UUID REFERENCES journal_entries(id),
    created_by UUID REFERENCES users(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(company_id, lc_number)
);

CREATE INDEX IF NOT EXISTS idx_tf_lc_company_stage ON trade_finance_lc_lifecycle(company_id, current_stage);

-- 4. تفعيل سياسات الأمان RLS
ALTER TABLE trade_finance_bank_guarantees ENABLE ROW LEVEL SECURITY;
ALTER TABLE trade_finance_bank_guarantees FORCE ROW LEVEL SECURITY;

ALTER TABLE trade_finance_lc_lifecycle ENABLE ROW LEVEL SECURITY;
ALTER TABLE trade_finance_lc_lifecycle FORCE ROW LEVEL SECURITY;

