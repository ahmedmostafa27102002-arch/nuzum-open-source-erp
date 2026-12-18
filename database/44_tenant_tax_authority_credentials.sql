-- =================================================================================
-- 44_tenant_tax_authority_credentials.sql
-- جدول إعدادات وبيانات اعتماد الربط الحكومي والفوترة الإلكترونية المعزولة لكل شركة (Tenant)
-- ETA (مصر) & ZATCA (السعودية)
-- =================================================================================

CREATE TABLE IF NOT EXISTS tenant_tax_credentials (
  company_id UUID PRIMARY KEY REFERENCES companies(id) ON DELETE CASCADE,
  eta_client_id VARCHAR(255),
  eta_client_secret VARCHAR(255),
  eta_token_pin VARCHAR(255),
  zatca_csid_token TEXT,
  zatca_secret TEXT,
  zatca_private_key TEXT,
  is_live_mode BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE tenant_tax_credentials ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenant_tax_credentials FORCE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies 
    WHERE tablename = 'tenant_tax_credentials' 
      AND policyname = 'tenant_tax_credentials_isolation'
  ) THEN
    CREATE POLICY tenant_tax_credentials_isolation ON tenant_tax_credentials
      FOR ALL
      USING (company_id = NULLIF(current_setting('app.current_company_id', true), '')::uuid)
      WITH CHECK (company_id = NULLIF(current_setting('app.current_company_id', true), '')::uuid);
  END IF;
END $$;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nuzum_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE tenant_tax_credentials TO nuzum_app;
  END IF;
END $$;
