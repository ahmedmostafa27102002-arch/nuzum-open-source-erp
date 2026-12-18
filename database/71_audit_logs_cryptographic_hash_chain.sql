-- 71_audit_logs_cryptographic_hash_chain.sql
-- Cryptographic tamper-evident hash chaining for audit_logs (prev_hash / row_hash)

CREATE EXTENSION IF NOT EXISTS pgcrypto;

ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS prev_hash VARCHAR(64);
ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS row_hash VARCHAR(64);

CREATE OR REPLACE FUNCTION trg_audit_logs_crypto_hash()
RETURNS TRIGGER AS $$
DECLARE
  last_hash VARCHAR(64);
BEGIN
  -- Obtain the hash of the immediately preceding record
  SELECT row_hash INTO last_hash 
  FROM audit_logs 
  WHERE row_hash IS NOT NULL
  ORDER BY id DESC LIMIT 1;

  IF last_hash IS NULL THEN
    -- Genesis block hash for ERP audit ledger
    NEW.prev_hash := '0000000000000000000000000000000000000000000000000000000000000000';
  ELSE
    NEW.prev_hash := last_hash;
  END IF;

  -- Compute SHA-256 over: prev_hash || company_id || user_id || action_type || module_name || details || created_at
  NEW.row_hash := encode(digest(
    COALESCE(NEW.prev_hash, '') || '|' ||
    COALESCE(NEW.company_id::text, '') || '|' ||
    COALESCE(NEW.user_id::text, '') || '|' ||
    COALESCE(NEW.action_type, '') || '|' ||
    COALESCE(NEW.module_name, '') || '|' ||
    COALESCE(NEW.details::text, '') || '|' ||
    COALESCE(NEW.created_at::text, CURRENT_TIMESTAMP::text)
  , 'sha256'), 'hex');

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_audit_logs_hash_chain ON audit_logs;
CREATE TRIGGER trg_audit_logs_hash_chain
BEFORE INSERT ON audit_logs
FOR EACH ROW
EXECUTE FUNCTION trg_audit_logs_crypto_hash();
