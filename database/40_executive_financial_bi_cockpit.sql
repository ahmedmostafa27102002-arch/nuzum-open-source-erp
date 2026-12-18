-- ============================================================================
-- Migration 40: Executive Financial BI Cockpit & Enterprise Ratio Engine
-- Nuzum ERP 4.0 - Advanced Financial Analytics, Liquidity, Solvency & CCC
-- ============================================================================

CREATE TABLE IF NOT EXISTS bi_financial_snapshots (
    id VARCHAR(64) PRIMARY KEY,
    tenant_id VARCHAR(64) NOT NULL,
    snapshot_date DATE NOT NULL,
    period_type VARCHAR(32) NOT NULL DEFAULT 'MONTHLY',
    current_ratio NUMERIC(10, 4) NOT NULL DEFAULT 0,
    quick_ratio NUMERIC(10, 4) NOT NULL DEFAULT 0,
    cash_ratio NUMERIC(10, 4) NOT NULL DEFAULT 0,
    debt_to_equity NUMERIC(10, 4) NOT NULL DEFAULT 0,
    debt_ratio NUMERIC(10, 4) NOT NULL DEFAULT 0,
    gross_margin_pct NUMERIC(10, 4) NOT NULL DEFAULT 0,
    operating_margin_pct NUMERIC(10, 4) NOT NULL DEFAULT 0,
    net_margin_pct NUMERIC(10, 4) NOT NULL DEFAULT 0,
    roa_pct NUMERIC(10, 4) NOT NULL DEFAULT 0,
    roe_pct NUMERIC(10, 4) NOT NULL DEFAULT 0,
    dso_days NUMERIC(10, 2) NOT NULL DEFAULT 0,
    dio_days NUMERIC(10, 2) NOT NULL DEFAULT 0,
    dpo_days NUMERIC(10, 2) NOT NULL DEFAULT 0,
    cash_conversion_cycle_days NUMERIC(10, 2) NOT NULL DEFAULT 0,
    composite_health_score NUMERIC(10, 2) NOT NULL DEFAULT 100,
    health_status VARCHAR(32) NOT NULL DEFAULT 'EXCELLENT',
    raw_metrics_json TEXT,
    notes TEXT,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_bi_snapshots_tenant_date 
    ON bi_financial_snapshots (tenant_id, snapshot_date DESC);

CREATE TABLE IF NOT EXISTS bi_covenant_rules (
    id VARCHAR(64) PRIMARY KEY,
    tenant_id VARCHAR(64) NOT NULL,
    code VARCHAR(64) NOT NULL,
    metric_key VARCHAR(64) NOT NULL,
    title_ar VARCHAR(255) NOT NULL,
    comparator VARCHAR(16) NOT NULL DEFAULT '>=',
    target_value NUMERIC(14, 4) NOT NULL,
    warning_value NUMERIC(14, 4),
    severity VARCHAR(32) NOT NULL DEFAULT 'WARNING',
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_bi_covenants_tenant 
    ON bi_covenant_rules (tenant_id, is_active);

CREATE TABLE IF NOT EXISTS bi_early_warning_alerts (
    id VARCHAR(64) PRIMARY KEY,
    tenant_id VARCHAR(64) NOT NULL,
    rule_id VARCHAR(64),
    metric_key VARCHAR(64) NOT NULL,
    actual_value NUMERIC(14, 4) NOT NULL,
    threshold_value NUMERIC(14, 4) NOT NULL,
    severity VARCHAR(32) NOT NULL DEFAULT 'WARNING',
    title_ar VARCHAR(255) NOT NULL,
    message_ar TEXT NOT NULL,
    recommendation_ar TEXT,
    is_resolved BOOLEAN NOT NULL DEFAULT FALSE,
    resolved_at TIMESTAMP WITH TIME ZONE,
    resolved_by VARCHAR(64),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_bi_alerts_tenant_resolved 
    ON bi_early_warning_alerts (tenant_id, is_resolved, created_at DESC);

