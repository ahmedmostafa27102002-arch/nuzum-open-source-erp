-- =========================================================================
-- الخطوة 10: تعدد العملات (Multi-Currency FX)، مناقصات المشتريات (RFQ)، وإقفال الفترات المالية
-- =========================================================================

CREATE TABLE IF NOT EXISTS currencies_fx (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    currency_code VARCHAR(10) NOT NULL,
    currency_name VARCHAR(100) NOT NULL,
    book_rate NUMERIC(12,4) NOT NULL DEFAULT 1.0000,
    current_rate NUMERIC(12,4) NOT NULL DEFAULT 1.0000,
    foreign_balance NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    revalued BOOLEAN NOT NULL DEFAULT FALSE,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(company_id, currency_code)
);

CREATE TABLE IF NOT EXISTS procurement_rfqs (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    branch_id UUID NOT NULL REFERENCES branches(id),
    rfq_code VARCHAR(40) NOT NULL,
    title VARCHAR(255) NOT NULL,
    product_sku VARCHAR(60) NOT NULL,
    qty INTEGER NOT NULL DEFAULT 1,
    best_vendor VARCHAR(200) NOT NULL,
    best_price NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    delivery_days VARCHAR(60) NOT NULL DEFAULT '5 Days',
    bids_count INTEGER NOT NULL DEFAULT 3,
    status VARCHAR(40) NOT NULL DEFAULT 'OPEN_FOR_AWARD',
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(company_id, rfq_code)
);

CREATE TABLE IF NOT EXISTS fiscal_period_closings (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    period_name VARCHAR(100) NOT NULL,
    date_range VARCHAR(100) NOT NULL,
    profit_transferred NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    status VARCHAR(40) NOT NULL DEFAULT 'OPEN',
    closed_by VARCHAR(150),
    closed_at TIMESTAMP WITH TIME ZONE
);
