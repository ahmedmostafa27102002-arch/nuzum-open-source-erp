-- =========================================================================
-- Nuzum Cloud ERP v4.0 - Migration 35: Statutory Payroll, Progressive
-- Tax Brackets, Social Insurance, Health Solidarity & WPS Engine
-- =========================================================================

-- 1. توسيع جدول مسيرات الرواتب بحقول الضرائب وحصة صاحب العمل والتأمين الصحي الشامل ومرجع ملف البنك WPS
ALTER TABLE hr_payroll_runs ADD COLUMN IF NOT EXISTS total_tax NUMERIC(18,2) NOT NULL DEFAULT 0.00;
ALTER TABLE hr_payroll_runs ADD COLUMN IF NOT EXISTS total_employer_insurance NUMERIC(18,2) NOT NULL DEFAULT 0.00;
ALTER TABLE hr_payroll_runs ADD COLUMN IF NOT EXISTS total_health_insurance NUMERIC(18,2) NOT NULL DEFAULT 0.00;
ALTER TABLE hr_payroll_runs ADD COLUMN IF NOT EXISTS total_penalties NUMERIC(18,2) NOT NULL DEFAULT 0.00;
ALTER TABLE hr_payroll_runs ADD COLUMN IF NOT EXISTS wps_sif_reference VARCHAR(80);
ALTER TABLE hr_payroll_runs ADD COLUMN IF NOT EXISTS statutory_regime VARCHAR(40) NOT NULL DEFAULT 'EG_LAW_148_2019';

-- 2. توسيع جدول الموظفين بحقول الرقم القومي والحساب البنكي والأجر التأميني
ALTER TABLE employees ADD COLUMN IF NOT EXISTS national_id VARCHAR(30);
ALTER TABLE employees ADD COLUMN IF NOT EXISTS bank_name VARCHAR(100) DEFAULT 'البنك التجاري الدولي CIB';
ALTER TABLE employees ADD COLUMN IF NOT EXISTS bank_iban VARCHAR(50);
ALTER TABLE employees ADD COLUMN IF NOT EXISTS bank_code VARCHAR(30) DEFAULT 'CIB-EG';
ALTER TABLE employees ADD COLUMN IF NOT EXISTS insurance_wage NUMERIC(18,2);
ALTER TABLE employees ADD COLUMN IF NOT EXISTS is_tax_exempt BOOLEAN NOT NULL DEFAULT FALSE;

-- 3. التأكد من وجود الحسابات المحاسبية القانونية في دليل الحسابات لجميع المنشآت
INSERT INTO chart_of_accounts
    (company_id, account_code, name_ar, account_type, level, normal_balance, is_postable, current_debit, current_credit)
SELECT id, '2102', 'مصلحة الضرائب المصرية - ضريبة كسب العمل المستقطعة', 'LIABILITY', 2, 'CREDIT', TRUE, 0.00, 0.00
FROM companies
ON CONFLICT (company_id, account_code) DO UPDATE
SET name_ar = 'مصلحة الضرائب المصرية - ضريبة كسب العمل المستقطعة', is_postable = TRUE;

INSERT INTO chart_of_accounts
    (company_id, account_code, name_ar, account_type, level, normal_balance, is_postable, current_debit, current_credit)
SELECT id, '2103', 'الهيئة القومية للتأمين الاجتماعي (حصة العامل 11% + صاحب العمل 18.75%)', 'LIABILITY', 2, 'CREDIT', TRUE, 0.00, 0.00
FROM companies
ON CONFLICT (company_id, account_code) DO UPDATE
SET name_ar = 'الهيئة القومية للتأمين الاجتماعي (حصة العامل 11% + صاحب العمل 18.75%)', is_postable = TRUE;

INSERT INTO chart_of_accounts
    (company_id, account_code, name_ar, account_type, level, normal_balance, is_postable, current_debit, current_credit)
SELECT id, '2104', 'الهيئة العامة للتأمين الصحي الشامل والمساهمة التكافلية (1% + 0.25%)', 'LIABILITY', 2, 'CREDIT', TRUE, 0.00, 0.00
FROM companies
ON CONFLICT (company_id, account_code) DO UPDATE
SET name_ar = 'الهيئة العامة للتأمين الصحي الشامل والمساهمة التكافلية (1% + 0.25%)', is_postable = TRUE;

INSERT INTO chart_of_accounts
    (company_id, account_code, name_ar, account_type, level, normal_balance, is_postable, current_debit, current_credit)
SELECT id, '5102', 'مصروفات الأجور والرواتب والبدلات ومساهمة التأمينات الاجتماعية', 'EXPENSE', 2, 'DEBIT', TRUE, 0.00, 0.00
FROM companies
ON CONFLICT (company_id, account_code) DO UPDATE
SET name_ar = 'مصروفات الأجور والرواتب والبدلات ومساهمة التأمينات الاجتماعية', is_postable = TRUE;

-- 4. فهرس لتسريع مطابقة وبحث مسيرات الرواتب وملفات WPS
CREATE INDEX IF NOT EXISTS idx_hr_payroll_runs_month
    ON hr_payroll_runs(company_id, month_label);

