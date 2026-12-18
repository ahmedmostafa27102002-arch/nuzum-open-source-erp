-- Migration 55: Van Loading Order Idempotency Guard
-- Adds idempotency_key and offline_client_id to prevent duplicate warehouse deductions

ALTER TABLE van_loading_orders ADD COLUMN IF NOT EXISTS idempotency_key VARCHAR(128);
ALTER TABLE van_loading_orders ADD COLUMN IF NOT EXISTS offline_client_id VARCHAR(128);

CREATE INDEX IF NOT EXISTS idx_van_loading_orders_idempotency ON van_loading_orders(company_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_van_loading_orders_offline ON van_loading_orders(company_id, offline_client_id) WHERE offline_client_id IS NOT NULL;
