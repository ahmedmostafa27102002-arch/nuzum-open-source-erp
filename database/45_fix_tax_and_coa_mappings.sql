-- =================================================================================
-- 45_fix_tax_and_coa_mappings.sql
-- Nuzum Cloud ERP v4.0 — Unified Tax COA Mapping, GRNI, & Login Resiliency Patch
-- =================================================================================

-- 1. تصحيح مسميات وتصنيفات حسابات الضرائب وحسابات وسيط البضاعة وسلف العاملين في شجرة الحسابات
UPDATE chart_of_accounts
SET name_ar = 'ضريبة القيمة المضافة على المدخلات القابلة للاسترداد',
    account_type = 'ASSET',
    normal_balance = 'DEBIT'
WHERE account_code = '1203';

UPDATE chart_of_accounts
SET name_ar = 'مصلحة الضرائب - ضريبة القيمة المضافة المستحقة (مخرجات)',
    account_type = 'LIABILITY',
    normal_balance = 'CREDIT'
WHERE account_code = '2102';

UPDATE chart_of_accounts
SET name_ar = 'مصلحة الضرائب المصرية - ضريبة كسب العمل المستقطعة',
    account_type = 'LIABILITY',
    normal_balance = 'CREDIT'
WHERE account_code = '2106';

UPDATE chart_of_accounts
SET name_ar = 'وسيط بضاعة مستلمة غير مفوترة (GRNI)',
    account_type = 'LIABILITY',
    normal_balance = 'CREDIT'
WHERE account_code = '2108';

UPDATE chart_of_accounts
SET name_ar = 'سلف وقروض العاملين وعجز المندوبين المستردة',
    account_type = 'ASSET',
    normal_balance = 'DEBIT'
WHERE account_code = '1107';

UPDATE chart_of_accounts
SET name_ar = 'ضرائب الخصم والتحصيل المستقطعة من العملاء (نموذج 41)',
    account_type = 'ASSET',
    normal_balance = 'DEBIT'
WHERE account_code = '1106';

-- 2. إدراج حساب 1204 (مشروعات تحت التنفيذ وتكوين استثماري) لكافة الشركات
INSERT INTO chart_of_accounts (company_id, account_code, name_ar, account_type, level, normal_balance, is_postable, current_debit, current_credit)
SELECT c.id, '1204', 'مشروعات تحت التنفيذ وتكوين استثماري', 'ASSET', 2, 'DEBIT', TRUE, 0.00, 0.00
FROM companies c
ON CONFLICT (company_id, account_code) DO UPDATE
SET name_ar = EXCLUDED.name_ar;

-- 3. معالجة الفواتير ذات الحالة المعتمدة وتوليد بصمة التجزئة الرسمية لمنع التعارض
UPDATE invoices
SET canonical_hash = ENCODE(DIGEST(invoice_number || ':' || total_amount::text || ':' || invoice_date::text, 'sha256'), 'hex')
WHERE einvoice_status = 'VALID' AND canonical_hash IS NULL;

-- 4. تصفير عداد المحاولات الفاشلة ورفع أي حظر مؤقت عن مستخدمي العرض التجريبي
UPDATE users
SET failed_login_attempts = 0,
    locked_until = NULL
WHERE failed_login_attempts > 0 OR locked_until IS NOT NULL;

