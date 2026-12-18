-- Migration 62: Stateful Refresh Token Reuse Detection (RFC 6819)
ALTER TABLE user_sessions ADD COLUMN IF NOT EXISTS previous_refresh_token_hash VARCHAR(128);
CREATE INDEX IF NOT EXISTS idx_user_sessions_prev_refresh ON user_sessions(company_id, previous_refresh_token_hash);
