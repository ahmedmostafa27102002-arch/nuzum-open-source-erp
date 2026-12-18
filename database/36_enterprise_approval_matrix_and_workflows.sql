-- =========================================================================
-- Nuzum Cloud ERP v4.0 - Migration 36: Enterprise Delegation of Authority (DOA),
-- Multi-Tier Approval Matrix & Audit-Compliant Workflow Engine
-- =========================================================================

-- 1. جدول قواعد مصفوفة الصلاحيات والاعتمادات المالية (Approval Policy Rules)
CREATE TABLE IF NOT EXISTS approval_policy_rules (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    document_type VARCHAR(40) NOT NULL, -- 'PURCHASE_ORDER', 'SUPPLIER_PAYMENT', 'MANUAL_JOURNAL', 'CONTRACT_CLAIM', 'EMPLOYEE_LOAN', 'ASSET_DISPOSAL'
    tier_level INT NOT NULL CHECK (tier_level >= 1 AND tier_level <= 5),
    min_amount NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    max_amount NUMERIC(18,2), -- NULL means infinity (no upper cap for this tier)
    approver_role VARCHAR(50) NOT NULL, -- 'BRANCH_MANAGER', 'FIN_DIRECTOR', 'EXECUTIVE_DIRECTOR', 'GENERAL_MANAGER', 'AUDITOR'
    requires_all_tiers_below BOOLEAN NOT NULL DEFAULT TRUE,
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(company_id, document_type, tier_level)
);

-- 2. جدول طلبات الاعتماد المؤسسية (Enterprise Approval Requests)
CREATE TABLE IF NOT EXISTS enterprise_approval_requests (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    branch_id UUID REFERENCES branches(id),
    request_code VARCHAR(50) NOT NULL, -- e.g. APR-2026-PO-0012
    document_type VARCHAR(40) NOT NULL,
    document_reference VARCHAR(100) NOT NULL, -- e.g. PO-2026-0042, JE-2026-8801
    total_amount NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    currency VARCHAR(10) NOT NULL DEFAULT 'EGP',
    maker_user_id UUID NOT NULL REFERENCES users(id),
    required_levels_count INT NOT NULL DEFAULT 1,
    current_level INT NOT NULL DEFAULT 1,
    status VARCHAR(30) NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'IN_PROGRESS', 'APPROVED', 'REJECTED', 'CANCELLED')),
    payload_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb,
    payload_hash VARCHAR(64) NOT NULL,
    rejection_reason TEXT,
    completed_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(company_id, request_code)
);

-- 3. جدول خطوات وتاريخ التوقيعات الرقمية للاعتمادات (Approval Steps & Signatures)
CREATE TABLE IF NOT EXISTS enterprise_approval_steps (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    approval_request_id UUID NOT NULL REFERENCES enterprise_approval_requests(id) ON DELETE CASCADE,
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    tier_level INT NOT NULL,
    approver_role VARCHAR(50) NOT NULL,
    approver_user_id UUID REFERENCES users(id),
    action VARCHAR(20) NOT NULL CHECK (action IN ('APPROVED', 'REJECTED', 'REQUEST_CHANGE')),
    decision_notes TEXT,
    digital_signature_hash VARCHAR(64) NOT NULL,
    decided_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(approval_request_id, tier_level)
);

-- 4. إدراج القواعد الافتراضية القياسية لمصفوفة الصلاحيات لجميع الشركات
INSERT INTO approval_policy_rules (company_id, document_type, tier_level, min_amount, max_amount, approver_role, requires_all_tiers_below)
SELECT id, 'PURCHASE_ORDER', 1, 0.00, 50000.00, 'BRANCH_MANAGER', FALSE FROM companies
ON CONFLICT (company_id, document_type, tier_level) DO NOTHING;

INSERT INTO approval_policy_rules (company_id, document_type, tier_level, min_amount, max_amount, approver_role, requires_all_tiers_below)
SELECT id, 'PURCHASE_ORDER', 2, 50000.01, 250000.00, 'FIN_DIRECTOR', TRUE FROM companies
ON CONFLICT (company_id, document_type, tier_level) DO NOTHING;

INSERT INTO approval_policy_rules (company_id, document_type, tier_level, min_amount, max_amount, approver_role, requires_all_tiers_below)
SELECT id, 'PURCHASE_ORDER', 3, 250000.01, NULL, 'EXECUTIVE_DIRECTOR', TRUE FROM companies
ON CONFLICT (company_id, document_type, tier_level) DO NOTHING;

-- قواعد القيود المحاسبية اليدوية الكبرى (MANUAL_JOURNAL)
INSERT INTO approval_policy_rules (company_id, document_type, tier_level, min_amount, max_amount, approver_role, requires_all_tiers_below)
SELECT id, 'MANUAL_JOURNAL', 1, 0.00, 50000.00, 'CHIEF_ACCOUNTANT', FALSE FROM companies
ON CONFLICT (company_id, document_type, tier_level) DO NOTHING;

INSERT INTO approval_policy_rules (company_id, document_type, tier_level, min_amount, max_amount, approver_role, requires_all_tiers_below)
SELECT id, 'MANUAL_JOURNAL', 2, 50000.01, 250000.00, 'FIN_DIRECTOR', TRUE FROM companies
ON CONFLICT (company_id, document_type, tier_level) DO NOTHING;

INSERT INTO approval_policy_rules (company_id, document_type, tier_level, min_amount, max_amount, approver_role, requires_all_tiers_below)
SELECT id, 'MANUAL_JOURNAL', 3, 250000.01, NULL, 'EXECUTIVE_DIRECTOR', TRUE FROM companies
ON CONFLICT (company_id, document_type, tier_level) DO NOTHING;

-- قواعد مستخلصات المقاولات (CONTRACT_CLAIM)
INSERT INTO approval_policy_rules (company_id, document_type, tier_level, min_amount, max_amount, approver_role, requires_all_tiers_below)
SELECT id, 'CONTRACT_CLAIM', 1, 0.00, 100000.00, 'PROJECT_MANAGER', FALSE FROM companies
ON CONFLICT (company_id, document_type, tier_level) DO NOTHING;

INSERT INTO approval_policy_rules (company_id, document_type, tier_level, min_amount, max_amount, approver_role, requires_all_tiers_below)
SELECT id, 'CONTRACT_CLAIM', 2, 100000.01, 500000.00, 'FIN_DIRECTOR', TRUE FROM companies
ON CONFLICT (company_id, document_type, tier_level) DO NOTHING;

INSERT INTO approval_policy_rules (company_id, document_type, tier_level, min_amount, max_amount, approver_role, requires_all_tiers_below)
SELECT id, 'CONTRACT_CLAIM', 3, 500000.01, NULL, 'EXECUTIVE_DIRECTOR', TRUE FROM companies
ON CONFLICT (company_id, document_type, tier_level) DO NOTHING;

-- 5. فهارس الأداء وتأمين عزل المستأجرين
CREATE INDEX IF NOT EXISTS idx_approval_requests_pending
    ON enterprise_approval_requests(company_id, status, current_level);

CREATE INDEX IF NOT EXISTS idx_approval_requests_doc
    ON enterprise_approval_requests(company_id, document_type, document_reference);

