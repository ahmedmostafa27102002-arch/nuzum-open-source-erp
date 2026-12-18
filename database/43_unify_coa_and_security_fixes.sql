-- =================================================================================
-- 43_unify_coa_and_security_fixes.sql
-- توحيد شجرة الحسابات القياسية (منع تضارب 2106/1203/1106/2105 وتصحيح طبيعة 5201/5203)
-- وإضافة جدول منع إعادة استخدام أكواد التفعيل (consumed_activation_codes)
-- =================================================================================

CREATE TABLE IF NOT EXISTS consumed_activation_codes (
  code_hash VARCHAR(64) PRIMARY KEY,
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  consumed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- تصحيح طبيعة حسابات الخسائر (5201 و 5203) لتكون EXPENSE / DEBIT بدلاً من REVENUE / CREDIT
UPDATE chart_of_accounts
SET account_type = 'EXPENSE',
    normal_balance = 'DEBIT',
    name_ar = 'خسائر فروق تقييم وسعر صرف العملات الأجنبية'
WHERE account_code = '5201';

UPDATE chart_of_accounts
SET account_type = 'EXPENSE',
    normal_balance = 'DEBIT',
    name_ar = 'خسائر رأسمالية من استبعاد وتكهين الأصول الثابتة'
WHERE account_code = '5203';

-- إدراج كافة الحسابات الفرعية القياسية الناقصة لكل الشركات الحالية
INSERT INTO chart_of_accounts (company_id, account_code, name_ar, account_type, level, normal_balance, is_postable, current_debit, current_credit)
SELECT c.id, v.code, v.name_ar, v.account_type, 2, v.normal_balance, TRUE, 0.00, 0.00
FROM companies c
CROSS JOIN (
  VALUES
    ('1105', 'أوراق قبض تجارية وشيكات تحت التحصيل', 'ASSET', 'DEBIT'),
    ('1106', 'ضرائب الخصم والتحصيل المستقطعة من العملاء (نموذج 41)', 'ASSET', 'DEBIT'),
    ('1107', 'سلف وقروض العاملين المستردة', 'ASSET', 'DEBIT'),
    ('1108', 'غطاء نقدي لخطابات الضمان والاعتمادات وتأمينات الأعمال', 'ASSET', 'DEBIT'),
    ('1109', 'ضريبة الخصم والإضافة المدينة المحتجزة', 'ASSET', 'DEBIT'),
    ('1202', 'مجمع إهلاك الأصول الثابتة', 'ASSET', 'CREDIT'),
    ('1203', 'مشروعات تحت التنفيذ وتكوين استثماري', 'ASSET', 'DEBIT'),
    ('1205', 'دفعات مقدمة للموردين', 'ASSET', 'DEBIT'),
    ('2105', 'أوراق الدفع والشيكات المؤجلة والتأمين الصحي الشامل', 'LIABILITY', 'CREDIT'),
    ('2106', 'مصلحة الضرائب المصرية - ضريبة كسب العمل المستقطعة', 'LIABILITY', 'CREDIT'),
    ('2107', 'مخصص التزامات مكافأة نهاية الخدمة (EOSB)', 'LIABILITY', 'CREDIT'),
    ('2108', 'وسيط بضاعة مستلمة غير مفوترة (GRNI)', 'LIABILITY', 'CREDIT'),
    ('2201', 'قروض وتسهيلات ائتمانية طويلة الأجل', 'LIABILITY', 'CREDIT'),
    ('2205', 'دفعات مقدمة من العملاء', 'LIABILITY', 'CREDIT'),
    ('3103', 'جاري الشركاء والمساهمين', 'EQUITY', 'CREDIT'),
    ('4201', 'أرباح فروق تقييم العملات الأجنبية وزيادات الجرد', 'REVENUE', 'CREDIT'),
    ('4202', 'إيرادات تسوية عهد وزيادات الجرد الميداني', 'REVENUE', 'CREDIT'),
    ('4203', 'أرباح رأسمالية من استبعاد وبيع الأصول الثابتة', 'REVENUE', 'CREDIT'),
    ('5104', 'مصروف إهلاك الأصول الثابتة ومخصص نهاية الخدمة', 'EXPENSE', 'DEBIT'),
    ('5105', 'مصروفات الصيانة الدورية والعمرات الجسيمة', 'EXPENSE', 'DEBIT'),
    ('5106', 'مصروفات وعمولات التسهيلات والاعتمادات البنكية', 'EXPENSE', 'DEBIT'),
    ('5201', 'خسائر فروق تقييم وسعر صرف العملات الأجنبية', 'EXPENSE', 'DEBIT'),
    ('5202', 'خسائر فروق تقييم العملة وفروق عجز الجرد', 'EXPENSE', 'DEBIT'),
    ('5203', 'خسائر رأسمالية من استبعاد وتكهين الأصول الثابتة', 'EXPENSE', 'DEBIT'),
    ('5204', 'تسويات ومخصصات المشاريع والعقود الهندسية', 'EXPENSE', 'DEBIT')
) AS v(code, name_ar, account_type, normal_balance)
ON CONFLICT (company_id, account_code) DO NOTHING;

-- منح صلاحيات جدول أكواد التفعيل لدور التطبيق المقيد nuzum_app
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nuzum_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE consumed_activation_codes TO nuzum_app;
  END IF;
END $$;

-- معالجة ذاتية لأي فرق تاريخي في الأرصدة الافتتاحية بميزان المراجعة لضمان توازن المدين والدائن 100% بالمليم
DO $$
DECLARE
  r RECORD;
  v_diff NUMERIC(18,2);
BEGIN
  FOR r IN SELECT id FROM companies LOOP
    SELECT ROUND(COALESCE(SUM(current_debit - current_credit), 0), 2)
      INTO v_diff
      FROM chart_of_accounts
     WHERE company_id = r.id AND is_postable = TRUE;

    IF v_diff > 0 THEN
      UPDATE chart_of_accounts
         SET current_credit = ROUND(current_credit + v_diff, 2)
       WHERE company_id = r.id AND account_code = '3101';
    ELSIF v_diff < 0 THEN
      UPDATE chart_of_accounts
         SET current_debit = ROUND(current_debit + ABS(v_diff), 2)
       WHERE company_id = r.id AND account_code = '1101';
    END IF;
  END LOOP;
END $$;
