-- ============================================================================
-- Migration 68: POS Cash Shifts, Ceilings & Cash Register Association
-- ============================================================================

CREATE TABLE IF NOT EXISTS pos_shifts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  branch_id UUID NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
  cashier_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  shift_number VARCHAR(50) NOT NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'OPEN',
  opened_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  closed_at TIMESTAMPTZ,
  opening_balance NUMERIC(18,2) NOT NULL DEFAULT 0.00,
  total_cash_sales NUMERIC(18,2) NOT NULL DEFAULT 0.00,
  closing_balance NUMERIC(18,2),
  notes TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT pos_shifts_status_check CHECK (status IN ('OPEN', 'CLOSED'))
);

CREATE INDEX IF NOT EXISTS idx_pos_shifts_company_cashier ON pos_shifts(company_id, cashier_id, status);
CREATE INDEX IF NOT EXISTS idx_pos_shifts_branch_status ON pos_shifts(branch_id, status);

ALTER TABLE pos_shifts ENABLE ROW LEVEL SECURITY;
ALTER TABLE pos_shifts FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS pos_shifts_company_isolation ON pos_shifts;
CREATE POLICY pos_shifts_company_isolation ON pos_shifts
  FOR ALL TO nuzum_app
  USING (company_id = (NULLIF(current_setting('app.current_company_id'::text, true), ''::text))::uuid)
  WITH CHECK (company_id = (NULLIF(current_setting('app.current_company_id'::text, true), ''::text))::uuid);

GRANT SELECT, INSERT, UPDATE ON pos_shifts TO nuzum_app;
