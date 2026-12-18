-- ============================================================================
-- Migration 52: Financial Integrity, Notes Payable 2109, WMS Ledger & Tax Alignment
-- Nuzum Cloud ERP v4.0 - Enterprise Multi-Tenant Edition
-- ============================================================================

-- 1. Ensure Notes Payable account 2109 exists across all companies
INSERT INTO chart_of_accounts (company_id, account_code, name_ar, account_type, level, normal_balance, is_postable, current_debit, current_credit)
SELECT 
    c.id, 
    '2109', 
    'أوراق الدفع والشيكات الآجلة للموردين (Notes Payable)', 
    'LIABILITY', 
    2, 
    'CREDIT', 
    true,
    0.00, 
    0.00
FROM companies c
WHERE NOT EXISTS (
    SELECT 1 FROM chart_of_accounts coa WHERE coa.company_id = c.id AND coa.account_code = '2109'
);

-- 2. Clarify account 2105 as pure EOSB Provision Liability (not Notes Payable)
UPDATE chart_of_accounts
SET name_ar = 'مخصص التزامات مكافأة نهاية الخدمة (EOSB Provision Liability)'
WHERE account_code = '2105';

-- 3. Clarify account 1106 as Withholding Tax Asset Form 41
UPDATE chart_of_accounts
SET name_ar = 'ضرائب الخصم والتحصيل المستقطعة من العملاء (نموذج 41 - أصل ضريبي)'
WHERE account_code = '1106';

-- 4. Clarify account 1203 as Recoverable Input VAT
UPDATE chart_of_accounts
SET name_ar = 'ضريبة القيمة المضافة على المدخلات القابلة للاسترداد (Input VAT)'
WHERE account_code = '1203';

-- 5. Migrate any historical journal entry lines from 2105 to 2109 if they belong to payable cheques
UPDATE journal_entry_lines jel
SET account_id = coa2109.id
FROM journal_entries je,
     chart_of_accounts coa2105,
     chart_of_accounts coa2109
WHERE jel.journal_entry_id = je.id
  AND coa2105.id = jel.account_id
  AND coa2105.account_code = '2105'
  AND coa2109.company_id = je.company_id
  AND coa2109.account_code = '2109'
  AND (
    je.source_module IN ('COMMERCIAL_CHECKS', 'PAYABLE_CHECKS') 
    OR jel.description LIKE '%ورقة دفع%' 
    OR jel.description LIKE '%شيك صادر%'
  );

-- 6. Recompute current_debit and current_credit on chart_of_accounts for 2105 and 2109
UPDATE chart_of_accounts coa
SET current_debit = COALESCE(jl_sum.total_debit, 0.00),
    current_credit = COALESCE(jl_sum.total_credit, 0.00)
FROM (
    SELECT jl.account_id,
           ROUND(SUM(jl.debit), 2) AS total_debit,
           ROUND(SUM(jl.credit), 2) AS total_credit
    FROM journal_entry_lines jl
    JOIN journal_entries je ON je.id = jl.journal_entry_id
    WHERE je.status = 'POSTED'
    GROUP BY jl.account_id
) jl_sum
WHERE coa.id = jl_sum.account_id AND coa.account_code IN ('2105', '2109');

-- 7. Add journal_entry_id to wms_cycle_counts and detach old accounting_entries FK constraint
ALTER TABLE wms_cycle_counts ADD COLUMN IF NOT EXISTS journal_entry_id UUID REFERENCES journal_entries(id);
ALTER TABLE wms_cycle_counts DROP CONSTRAINT IF EXISTS wms_cycle_counts_accounting_entry_id_fkey;
