-- 23_multi_uom_product_attributes_persistence.sql
-- Idempotent schema evolution for Universal Multi-UOM, Product Attributes, and Consignment Logistics

ALTER TABLE products ADD COLUMN IF NOT EXISTS primary_uom VARCHAR(60) DEFAULT 'طرد / كرتونة';
ALTER TABLE products ADD COLUMN IF NOT EXISTS secondary_uom VARCHAR(60) DEFAULT 'متر مربع / كجم';
ALTER TABLE products ADD COLUMN IF NOT EXISTS uom_factor NUMERIC(18,4) DEFAULT 1.0000;
ALTER TABLE products ADD COLUMN IF NOT EXISTS attributes JSONB DEFAULT '{}'::jsonb;

-- Consignment & Partial Dispatch logistics on invoices
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS delivery_policy VARCHAR(50) DEFAULT 'IMMEDIATE';
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS dispatched_qty NUMERIC(18,2) DEFAULT 0.00;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS remaining_consignment_qty NUMERIC(18,2) DEFAULT 0.00;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS dispatch_notes JSONB DEFAULT '[]'::jsonb;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS last_truck_plate VARCHAR(60);
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS last_driver VARCHAR(100);
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS last_scale_ticket VARCHAR(100);
