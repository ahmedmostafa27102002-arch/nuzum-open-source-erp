-- ============================================================================
-- 25_commercial_checks_pdc_lifecycle.sql
-- منظومة إدارة أوراق القبض والدفع وحافظة الشيكات الآجلة (PDC Lifecycle & Accounting)
-- النظير الكامل لمنظومة الشيكات في أونكس آي إكس (Onyx IX Parity)
-- ============================================================================

-- 1. إضافة حسابات أوراق القبض وأوراق الدفع إلى شجرة الحسابات (Chart of Accounts)
-- حساب 1105: أوراق القبض والشيكات تحت التحصيل (أصول متداولة - مدين)
INSERT INTO chart_of_accounts (company_id, account_code, name_ar, account_type, level, normal_balance, current_debit, current_credit)
SELECT id, '1105', 'أوراق القبض والشيكات تحت التحصيل', 'ASSET', 2, 'DEBIT', 0.00, 0.00
FROM companies
ON CONFLICT (company_id, account_code) DO NOTHING;

-- حساب 2105: أوراق الدفع والشيكات الصادرة للموردين (خصوم متداولة - دائن)
INSERT INTO chart_of_accounts (company_id, account_code, name_ar, account_type, level, normal_balance, current_debit, current_credit)
SELECT id, '2105', 'أوراق الدفع والشيكات الصادرة للموردين', 'LIABILITY', 2, 'CREDIT', 0.00, 0.00
FROM companies
ON CONFLICT (company_id, account_code) DO NOTHING;

-- 2. ترقية وتوسيع جدول الشيكات التجارية (commercial_checks) لدعم دورة الحياة المحاسبية الكاملة
CREATE TABLE IF NOT EXISTS commercial_checks (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    branch_id UUID NOT NULL REFERENCES branches(id),
    check_direction VARCHAR(20) NOT NULL CHECK (check_direction IN ('RECEIVABLE', 'PAYABLE')),
    check_number VARCHAR(60) NOT NULL,
    bank_name VARCHAR(120) NOT NULL,
    drawer_name VARCHAR(150),
    partner_id UUID REFERENCES partners(id),
    amount NUMERIC(18,2) NOT NULL CHECK (amount > 0),
    issue_date DATE NOT NULL DEFAULT CURRENT_DATE,
    due_date DATE NOT NULL,
    status VARCHAR(30) NOT NULL DEFAULT 'UNDER_COLLECTION' CHECK (status IN ('UNDER_COLLECTION', 'COLLECTED', 'BOUNCED', 'ENDORSED', 'CANCELLED')),
    journal_entry_id UUID REFERENCES journal_entries(id),
    collection_date DATE,
    notes TEXT,
    created_by UUID REFERENCES users(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(company_id, check_number, bank_name)
);

-- إضافة الأعمدة التوسيعية إن لم تكن موجودة
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'commercial_checks' AND column_name = 'clearing_journal_entry_id') THEN
        ALTER TABLE commercial_checks ADD COLUMN clearing_journal_entry_id UUID REFERENCES journal_entries(id);
    END IF;

    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'commercial_checks' AND column_name = 'bounce_journal_entry_id') THEN
        ALTER TABLE commercial_checks ADD COLUMN bounce_journal_entry_id UUID REFERENCES journal_entries(id);
    END IF;

    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'commercial_checks' AND column_name = 'deposit_bank_account_code') THEN
        ALTER TABLE commercial_checks ADD COLUMN deposit_bank_account_code VARCHAR(30) DEFAULT '1102';
    END IF;

    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'commercial_checks' AND column_name = 'rejection_reason') THEN
        ALTER TABLE commercial_checks ADD COLUMN rejection_reason TEXT;
    END IF;

    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'commercial_checks' AND column_name = 'bounce_fee') THEN
        ALTER TABLE commercial_checks ADD COLUMN bounce_fee NUMERIC(18,2) DEFAULT 0.00;
    END IF;
END $$;

-- 3. فهارس الأداء السريع لاستعلامات الحافظة وتواريخ الاستحقاق
CREATE INDEX IF NOT EXISTS idx_commercial_checks_company_status ON commercial_checks(company_id, status);
CREATE INDEX IF NOT EXISTS idx_commercial_checks_due_date ON commercial_checks(company_id, due_date ASC);
CREATE INDEX IF NOT EXISTS idx_commercial_checks_partner ON commercial_checks(company_id, partner_id);

-- 4. فرض وتفعيل درع العزل السيادي (RLS)
ALTER TABLE commercial_checks ENABLE ROW LEVEL SECURITY;
ALTER TABLE commercial_checks FORCE ROW LEVEL SECURITY;

DO $$
BEGIN
    DROP POLICY IF EXISTS tenant_isolation_policy ON commercial_checks;
    CREATE POLICY tenant_isolation_policy ON commercial_checks
        USING (company_id = NULLIF(current_setting('app.current_company_id', true), '')::UUID)
        WITH CHECK (company_id = NULLIF(current_setting('app.current_company_id', true), '')::UUID);
END $$;

