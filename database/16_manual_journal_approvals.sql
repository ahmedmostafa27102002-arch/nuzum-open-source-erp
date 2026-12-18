CREATE TABLE IF NOT EXISTS manual_journal_approval_requests (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    branch_id UUID NOT NULL,
    entry_number VARCHAR(40) NOT NULL,
    entry_date DATE NOT NULL,
    description VARCHAR(500) NOT NULL,
    request_payload JSONB NOT NULL CHECK (jsonb_typeof(request_payload) = 'object'),
    payload_hash CHAR(64) NOT NULL,
    total_amount NUMERIC(18,2) NOT NULL CHECK (total_amount > 0),
    status VARCHAR(20) NOT NULL DEFAULT 'PENDING'
        CHECK (status IN ('PENDING', 'APPROVED', 'REJECTED')),
    requested_by UUID NOT NULL REFERENCES users(id),
    reviewed_by UUID REFERENCES users(id),
    reviewed_at TIMESTAMPTZ,
    review_note TEXT,
    journal_entry_id UUID REFERENCES journal_entries(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (company_id, entry_number),
    FOREIGN KEY (company_id, branch_id) REFERENCES branches(company_id, id),
    CHECK (
        (status = 'PENDING' AND reviewed_by IS NULL AND reviewed_at IS NULL AND journal_entry_id IS NULL)
        OR
        (status = 'APPROVED' AND reviewed_by IS NOT NULL AND reviewed_at IS NOT NULL AND journal_entry_id IS NOT NULL)
        OR
        (status = 'REJECTED' AND reviewed_by IS NOT NULL AND reviewed_at IS NOT NULL AND journal_entry_id IS NULL)
    ),
    CHECK (reviewed_by IS NULL OR reviewed_by <> requested_by)
);

CREATE INDEX IF NOT EXISTS idx_manual_journal_approvals_company_status
    ON manual_journal_approval_requests(company_id, status, created_at DESC);

ALTER TABLE manual_journal_approval_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE manual_journal_approval_requests FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_policy ON manual_journal_approval_requests;
CREATE POLICY tenant_isolation_policy ON manual_journal_approval_requests
    USING (company_id = NULLIF(current_setting('app.current_company_id', true), '')::uuid)
    WITH CHECK (company_id = NULLIF(current_setting('app.current_company_id', true), '')::uuid);

GRANT SELECT, INSERT, UPDATE ON manual_journal_approval_requests TO nuzum_app;
