ALTER TABLE invoices
    ADD COLUMN IF NOT EXISTS payload_hash CHAR(64);

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'invoices_payload_hash_format'
          AND conrelid = 'invoices'::regclass
    ) THEN
        ALTER TABLE invoices
            ADD CONSTRAINT invoices_payload_hash_format
            CHECK (payload_hash IS NULL OR payload_hash ~ '^[0-9a-f]{64}$');
    END IF;
END;
$$;
