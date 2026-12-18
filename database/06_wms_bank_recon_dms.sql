-- =========================================================================
-- الخطوة 11: المستودعات المتقدمة (WMS Serial/Bin)، التسوية البنكية (MT940)، والأرشفة الذكية (DMS/OCR)
-- =========================================================================

CREATE TABLE IF NOT EXISTS wms_batches_serials (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    branch_id UUID NOT NULL REFERENCES branches(id),
    lot_code VARCHAR(40) NOT NULL,
    product_sku VARCHAR(60) NOT NULL,
    bin_location VARCHAR(60) NOT NULL,
    serial_range VARCHAR(120) NOT NULL,
    system_qty INTEGER NOT NULL DEFAULT 0,
    counted_qty INTEGER NOT NULL DEFAULT 0,
    warranty_or_expiry VARCHAR(100),
    status VARCHAR(40) NOT NULL DEFAULT 'MATCHED',
    UNIQUE(company_id, lot_code)
);

CREATE TABLE IF NOT EXISTS bank_reconciliations (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    bank_ref VARCHAR(60) NOT NULL,
    statement_date DATE NOT NULL DEFAULT CURRENT_DATE,
    description TEXT NOT NULL,
    amount NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    line_type VARCHAR(60) NOT NULL,
    ai_risk_score VARCHAR(40) NOT NULL DEFAULT 'SAFE_99%',
    status VARCHAR(40) NOT NULL DEFAULT 'PENDING_RECON',
    UNIQUE(company_id, bank_ref)
);

CREATE TABLE IF NOT EXISTS dms_documents (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    branch_id UUID NOT NULL REFERENCES branches(id),
    doc_code VARCHAR(40) NOT NULL,
    title VARCHAR(255) NOT NULL,
    category VARCHAR(100) NOT NULL,
    expiry_date DATE,
    ocr_extracted_summary TEXT,
    status VARCHAR(40) NOT NULL DEFAULT 'ACTIVE_VERIFIED',
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(company_id, doc_code)
);
