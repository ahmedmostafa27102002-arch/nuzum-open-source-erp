-- =========================================================================
-- Nuzum Cloud ERP v4.0 - Migration 33: AI Cash Flow Forecasting,
-- Financial Anomaly & Fraud Detection Engine (المرحلة العاشرة)
-- =========================================================================

-- 1. AI Cash Flow Forecasts (محرك التنبؤ بالسيولة النقدية 30/60/90 يوماً)
CREATE TABLE IF NOT EXISTS ai_cashflow_forecasts (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    forecast_date DATE NOT NULL DEFAULT CURRENT_DATE,
    horizon_days INT NOT NULL DEFAULT 30, -- 30, 60, 90 days
    opening_cash_balance NUMERIC(18, 4) NOT NULL DEFAULT 0.00,
    projected_inflows NUMERIC(18, 4) NOT NULL DEFAULT 0.00,
    projected_outflows NUMERIC(18, 4) NOT NULL DEFAULT 0.00,
    projected_net_cash NUMERIC(18, 4) NOT NULL DEFAULT 0.00,
    minimum_safety_buffer NUMERIC(18, 4) NOT NULL DEFAULT 0.00,
    monthly_burn_rate NUMERIC(18, 4) NOT NULL DEFAULT 0.00,
    runway_months NUMERIC(8, 2) NOT NULL DEFAULT 0.00,
    confidence_score NUMERIC(5, 2) NOT NULL DEFAULT 95.00,
    summary_notes TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_ai_cashflow_forecasts_company_date 
    ON ai_cashflow_forecasts (company_id, forecast_date DESC);

-- 2. AI Cash Flow Forecast Breakdown Lines (تفاصيل التدفقات المتوقعة الداخلة والخارجة)
CREATE TABLE IF NOT EXISTS ai_cashflow_forecast_lines (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    forecast_id UUID NOT NULL REFERENCES ai_cashflow_forecasts(id) ON DELETE CASCADE,
    category VARCHAR(50) NOT NULL, -- 'COLLECTION', 'PDC_RECEIVABLE', 'RECURRING_CONTRACT', 'VENDOR_PAYABLE', 'PDC_PAYABLE', 'PAYROLL', 'TAX_WHT', 'LOAN_INSTALLMENT'
    due_date DATE NOT NULL,
    counterparty_name VARCHAR(255),
    reference_id VARCHAR(100),
    amount NUMERIC(18, 4) NOT NULL,
    probability_pct NUMERIC(5, 2) NOT NULL DEFAULT 100.00,
    weighted_amount NUMERIC(18, 4) NOT NULL,
    impact_type VARCHAR(10) NOT NULL, -- 'INFLOW' or 'OUTFLOW'
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_ai_cashflow_lines_forecast_date 
    ON ai_cashflow_forecast_lines (forecast_id, due_date ASC);

-- 3. AI Financial Anomalies & Fraud Incidents (سجل الحالات الشاذة والاحتيال المكتشفة)
CREATE TABLE IF NOT EXISTS ai_financial_anomalies (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    rule_code VARCHAR(60) NOT NULL, -- 'BENFORD_DEVIATION', 'SPLIT_TRANSACTION_THRESHOLD', 'OFF_HOURS_MANUAL_ENTRY', 'DORMANT_VENDOR_SPIKE', 'PRICE_SPIKE_ZSCORE', 'EXCESSIVE_REVERSALS'
    severity VARCHAR(20) NOT NULL DEFAULT 'MEDIUM', -- 'LOW', 'MEDIUM', 'HIGH', 'CRITICAL'
    target_entity_type VARCHAR(40) NOT NULL, -- 'JOURNAL_ENTRY', 'INVOICE', 'PURCHASE_ORDER', 'PAYMENT', 'VENDOR'
    target_entity_id VARCHAR(100) NOT NULL,
    target_entity_ref VARCHAR(100),
    risk_score INT NOT NULL DEFAULT 50, -- 0 to 100
    anomaly_details JSONB DEFAULT '{}'::jsonb,
    status VARCHAR(40) NOT NULL DEFAULT 'OPEN', -- 'OPEN', 'INVESTIGATING', 'RESOLVED_FALSE_POSITIVE', 'RESOLVED_CONFIRMED_FRAUD'
    assigned_auditor_id UUID REFERENCES users(id) ON DELETE SET NULL,
    investigation_notes TEXT,
    detected_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    resolved_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_ai_financial_anomalies_company_status 
    ON ai_financial_anomalies (company_id, status, severity, detected_at DESC);

-- 4. AI Fraud Rules Configuration (إعدادات وحساسية قواعد كشف الاحتيال لكل شركة)
CREATE TABLE IF NOT EXISTS ai_fraud_rules_config (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    rule_code VARCHAR(60) NOT NULL,
    is_enabled BOOLEAN NOT NULL DEFAULT true,
    sensitivity_threshold NUMERIC(10, 2) NOT NULL DEFAULT 10000.00,
    alert_email_enabled BOOLEAN NOT NULL DEFAULT true,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT uq_ai_fraud_rule_company UNIQUE (company_id, rule_code)
);

-- =========================================================================
-- Multi-Tenant Row-Level Security (RLS) Isolation
-- =========================================================================

ALTER TABLE ai_cashflow_forecasts ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_cashflow_forecast_lines ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_financial_anomalies ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_fraud_rules_config ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS p_ai_cashflow_forecasts_isolation ON ai_cashflow_forecasts;
CREATE POLICY p_ai_cashflow_forecasts_isolation ON ai_cashflow_forecasts
    FOR ALL
    USING (company_id = NULLIF(current_setting('app.current_company_id', true), '')::uuid)
    WITH CHECK (company_id = NULLIF(current_setting('app.current_company_id', true), '')::uuid);

DROP POLICY IF EXISTS p_ai_cashflow_lines_isolation ON ai_cashflow_forecast_lines;
CREATE POLICY p_ai_cashflow_lines_isolation ON ai_cashflow_forecast_lines
    FOR ALL
    USING (forecast_id IN (
        SELECT f.id FROM ai_cashflow_forecasts f
        WHERE f.company_id = NULLIF(current_setting('app.current_company_id', true), '')::uuid
    ));

DROP POLICY IF EXISTS p_ai_financial_anomalies_isolation ON ai_financial_anomalies;
CREATE POLICY p_ai_financial_anomalies_isolation ON ai_financial_anomalies
    FOR ALL
    USING (company_id = NULLIF(current_setting('app.current_company_id', true), '')::uuid)
    WITH CHECK (company_id = NULLIF(current_setting('app.current_company_id', true), '')::uuid);

DROP POLICY IF EXISTS p_ai_fraud_rules_config_isolation ON ai_fraud_rules_config;
CREATE POLICY p_ai_fraud_rules_config_isolation ON ai_fraud_rules_config
    FOR ALL
    USING (company_id = NULLIF(current_setting('app.current_company_id', true), '')::uuid)
    WITH CHECK (company_id = NULLIF(current_setting('app.current_company_id', true), '')::uuid);

