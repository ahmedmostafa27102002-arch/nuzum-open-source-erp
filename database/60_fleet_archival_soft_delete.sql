-- Migration 60: Fleet trips and fuel logs archival & soft delete
ALTER TABLE fleet_driver_trips ADD COLUMN IF NOT EXISTS is_archived BOOLEAN DEFAULT FALSE;
ALTER TABLE fleet_driver_trips ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ;
ALTER TABLE fleet_driver_trips ADD COLUMN IF NOT EXISTS archived_by UUID;

ALTER TABLE fleet_fuel_logs ADD COLUMN IF NOT EXISTS is_archived BOOLEAN DEFAULT FALSE;
ALTER TABLE fleet_fuel_logs ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ;
ALTER TABLE fleet_fuel_logs ADD COLUMN IF NOT EXISTS archived_by UUID;
