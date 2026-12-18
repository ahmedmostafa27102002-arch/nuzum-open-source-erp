-- ============================================================================
-- 24_employee_loans_and_payroll_installments.sql
-- منظومة منح وجدولة سلف وقروض الموظفين والخصم الآلي من مسير الرواتب (Onyx IX Parity)
-- ============================================================================

-- 1. جدول سلف وقروض الموظفين (Employee Loans & Advances)
CREATE TABLE IF NOT EXISTS employee_loans (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    branch_id UUID REFERENCES branches(id),
    employee_id UUID NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
    loan_code VARCHAR(40) NOT NULL,
    loan_amount NUMERIC(18,2) NOT NULL CHECK (loan_amount > 0),
    installments_count INT NOT NULL CHECK (installments_count > 0),
    monthly_installment NUMERIC(18,2) NOT NULL CHECK (monthly_installment > 0),
    disbursement_method VARCHAR(30) NOT NULL DEFAULT 'CASH' CHECK (disbursement_method IN ('CASH', 'BANK_TRANSFER')),
    disbursement_account_code VARCHAR(30) NOT NULL DEFAULT '1101',
    start_date DATE NOT NULL,
    total_paid NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    remaining_balance NUMERIC(18,2) NOT NULL,
    status VARCHAR(30) NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('PENDING', 'ACTIVE', 'PAID_OFF', 'CANCELLED')),
    notes TEXT,
    created_by UUID REFERENCES users(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(company_id, loan_code)
);

-- 2. جدول جدول الأقساط الشهرية للسلفة (Loan Installment Schedule)
CREATE TABLE IF NOT EXISTS employee_loan_installments (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    loan_id UUID NOT NULL REFERENCES employee_loans(id) ON DELETE CASCADE,
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    employee_id UUID NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
    installment_number INT NOT NULL,
    due_date DATE NOT NULL,
    month_label VARCHAR(20) NOT NULL,
    amount NUMERIC(18,2) NOT NULL CHECK (amount > 0),
    paid_amount NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    status VARCHAR(30) NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'PAID', 'SKIPPED', 'WAIVED')),
    payroll_entry_id UUID REFERENCES journal_entries(id),
    paid_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(loan_id, installment_number)
);

-- 3. جدول مسيرات الرواتب المعتمدة (Approved Payroll Runs)
CREATE TABLE IF NOT EXISTS hr_payroll_runs (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    branch_id UUID REFERENCES branches(id),
    month_label VARCHAR(20) NOT NULL,
    journal_entry_id UUID REFERENCES journal_entries(id),
    employees_count INT NOT NULL,
    total_gross NUMERIC(18,2) NOT NULL,
    total_insurance NUMERIC(18,2) NOT NULL,
    total_loan_deductions NUMERIC(18,2) NOT NULL,
    total_net NUMERIC(18,2) NOT NULL,
    details_json JSONB DEFAULT '[]'::jsonb,
    approved_by UUID REFERENCES users(id),
    status VARCHAR(30) NOT NULL DEFAULT 'POSTED',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(company_id, month_label)
);

-- 4. تفعيل الدرع السيادي لعزل المستأجرين (Row Level Security - RLS)
DO $$
DECLARE
    tbl TEXT;
    loan_tables TEXT[] := ARRAY['employee_loans', 'employee_loan_installments', 'hr_payroll_runs'];
BEGIN
    FOREACH tbl IN ARRAY loan_tables LOOP
        EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY;', tbl);
        EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY;', tbl);
        EXECUTE format('DROP POLICY IF EXISTS tenant_isolation_policy ON %I;', tbl);
        EXECUTE format(
            'CREATE POLICY tenant_isolation_policy ON %I ' ||
            'USING (company_id = NULLIF(current_setting(''app.current_company_id'', true), '''')::uuid) ' ||
            'WITH CHECK (company_id = NULLIF(current_setting(''app.current_company_id'', true), '''')::uuid);',
            tbl
        );
    END LOOP;
END $$;

-- 5. ضمان وجود حساب سلف وقروض العاملين (1106) في دليل الحسابات
INSERT INTO chart_of_accounts (company_id, account_code, name_ar, account_type, level, normal_balance, current_debit, current_credit)
SELECT id, '1106', 'سلف وقروض العاملين', 'ASSET', 2, 'DEBIT', 0.00, 0.00
FROM companies
ON CONFLICT (company_id, account_code) DO NOTHING;

