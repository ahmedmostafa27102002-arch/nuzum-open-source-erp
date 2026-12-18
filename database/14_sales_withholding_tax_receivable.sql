-- Record customer withholding tax as a receivable asset, separately from supplier withholding payable.
INSERT INTO chart_of_accounts
    (company_id, account_code, name_ar, account_type, level, normal_balance, is_postable, current_debit, current_credit)
SELECT id,
       '1106',
       'ضرائب الخصم والتحصيل المستقطعة من العملاء (أصل ضريبي)',
       'ASSET',
       2,
       'DEBIT',
       TRUE,
       0.00,
       0.00
FROM companies
ON CONFLICT (company_id, account_code) DO NOTHING;
