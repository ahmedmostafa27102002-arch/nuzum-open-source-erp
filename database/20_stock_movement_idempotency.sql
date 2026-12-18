-- ============================================================================
-- Migration 20: Database-Enforced Idempotency for Stock Movements
-- Nuzum Cloud ERP v4.0 — Multi-Tenant Inventory Hardening
-- ============================================================================

-- 1. Ensure idempotency columns exist on stock_movements (backward-compatible, nullable for historical rows)
ALTER TABLE stock_movements
    ADD COLUMN IF NOT EXISTS idempotency_key VARCHAR(128) NULL,
    ADD COLUMN IF NOT EXISTS payload_hash VARCHAR(64) NULL,
    ADD COLUMN IF NOT EXISTS journal_entry_id UUID NULL REFERENCES journal_entries(id);

-- 2. Update movement_type check constraint to safely include all operations
ALTER TABLE stock_movements
    DROP CONSTRAINT IF EXISTS stock_movements_movement_type_check;

ALTER TABLE stock_movements
    ADD CONSTRAINT stock_movements_movement_type_check
    CHECK (movement_type IN ('IN', 'OUT', 'ADJUSTMENT', 'OPENING_BALANCE', 'TRANSFER_IN', 'TRANSFER_OUT'));

-- 3. Unique partial index to enforce database-level idempotency per company
-- Backward-compatible: historical rows with NULL idempotency_key are unaffected
CREATE UNIQUE INDEX IF NOT EXISTS idx_stock_movements_tenant_idempotency
ON stock_movements (company_id, idempotency_key)
WHERE idempotency_key IS NOT NULL;

-- ============================================================================
-- Rollback SQL (Documented for operational safety, not automatically executed):
-- DROP INDEX IF EXISTS idx_stock_movements_tenant_idempotency;
-- ALTER TABLE stock_movements DROP CONSTRAINT IF EXISTS stock_movements_movement_type_check;
-- ALTER TABLE stock_movements ADD CONSTRAINT stock_movements_movement_type_check CHECK (movement_type IN ('IN', 'OUT', 'ADJUSTMENT'));
-- ALTER TABLE stock_movements DROP COLUMN IF EXISTS journal_entry_id;
-- ALTER TABLE stock_movements DROP COLUMN IF EXISTS payload_hash;
-- ALTER TABLE stock_movements DROP COLUMN IF EXISTS idempotency_key;
-- ============================================================================
