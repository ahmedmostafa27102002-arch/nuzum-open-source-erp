-- Migration 59: Add offline_client_id and Idempotency Guard to fleet_fuel_logs
-- Ensures driver offline fuel submissions cannot be duplicated when network reconnects.

ALTER TABLE fleet_fuel_logs ADD COLUMN IF NOT EXISTS offline_client_id VARCHAR(100);

CREATE UNIQUE INDEX IF NOT EXISTS idx_fleet_fuel_logs_offline
ON fleet_fuel_logs(company_id, offline_client_id)
WHERE offline_client_id IS NOT NULL;
