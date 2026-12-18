-- ============================================================================
-- Migration 57: Server-Side Financial Period Locking, RLS, RBAC Hardening & Indexing
-- ============================================================================

CREATE TABLE IF NOT EXISTS financial_periods (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  period_year INT NOT NULL,
  period_month INT NOT NULL CHECK (period_month BETWEEN 1 AND 12),
  period_key VARCHAR(7) NOT NULL, -- e.g. '2026-10'
  start_date DATE NOT NULL,
  end_date DATE NOT NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'LOCKED', 'CLOSED')),
  locked_at TIMESTAMPTZ,
  locked_by UUID REFERENCES users(id),
  lock_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_financial_periods_comp_key UNIQUE (company_id, period_key)
);

-- RLS & Grants
ALTER TABLE financial_periods ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_financial_periods ON financial_periods;
CREATE POLICY tenant_financial_periods ON financial_periods
  FOR ALL
  USING (company_id = NULLIF(current_setting('app.current_company_id', true), '')::uuid);

GRANT ALL ON financial_periods TO nuzum_app;

-- Indexes for lightning-fast date range lookup
CREATE INDEX IF NOT EXISTS idx_financial_periods_dates 
  ON financial_periods (company_id, status, start_date, end_date);

CREATE INDEX IF NOT EXISTS idx_financial_periods_key 
  ON financial_periods (company_id, period_key);

-- Seed 2026 calendar periods for all existing companies
DO $$
DECLARE
  comp RECORD;
  m INT;
  p_key VARCHAR(7);
  s_date DATE;
  e_date DATE;
  p_status VARCHAR(20);
BEGIN
  FOR comp IN SELECT id FROM companies LOOP
    FOR m IN 1..12 LOOP
      p_key := '2026-' || LPAD(m::text, 2, '0');
      s_date := make_date(2026, m, 1);
      e_date := (make_date(2026, m, 1) + INTERVAL '1 month - 1 day')::date;
      
      -- Month 10 (October 2026) is locked by default
      IF m = 10 THEN
        p_status := 'LOCKED';
      ELSIF m < 10 THEN
        p_status := 'CLOSED';
      ELSE
        p_status := 'OPEN';
      END IF;

      INSERT INTO financial_periods (company_id, period_year, period_month, period_key, start_date, end_date, status, lock_reason, locked_at)
      VALUES (comp.id, 2026, m, p_key, s_date, e_date, p_status, 
              CASE WHEN p_status = 'LOCKED' THEN 'إقفال شهري رقابي معتمد يمنع أي تعديل أو ترحيل بأثر رجعي' ELSE NULL END,
              CASE WHEN p_status = 'LOCKED' THEN NOW() ELSE NULL END)
      ON CONFLICT (company_id, period_key) 
      DO UPDATE SET status = EXCLUDED.status, lock_reason = EXCLUDED.lock_reason, locked_at = EXCLUDED.locked_at;
    END LOOP;
  END LOOP;
END $$;

-- RBAC Tightening:
-- 1. VIEWER must NOT access /companies/users (module: companies) or /treasury/pdc-checks (module: treasury)
UPDATE role_permissions 
SET can_view = FALSE 
WHERE role_id IN (SELECT id FROM roles WHERE code = 'VIEWER') 
  AND module_key IN ('companies', 'treasury');

-- 2. Grant audit view permission to CFO and AUDITOR
DO $$
DECLARE
  r RECORD;
BEGIN
  FOR r IN SELECT id FROM roles WHERE code IN ('CFO', 'AUDITOR', 'ADMIN', 'OWNER') LOOP
    INSERT INTO role_permissions (role_id, module_key, can_view, can_create, can_edit, can_delete, can_post, can_approve)
    VALUES (r.id, 'audit', TRUE, FALSE, FALSE, FALSE, FALSE, FALSE)
    ON CONFLICT (role_id, module_key)
    DO UPDATE SET can_view = TRUE;
  END LOOP;
END $$;

-- 3. Add performance index on employees
CREATE INDEX IF NOT EXISTS idx_employees_comp_branch_code ON employees (company_id, branch_id, emp_code);
