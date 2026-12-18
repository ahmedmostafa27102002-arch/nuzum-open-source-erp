-- =========================================================================
-- الخطوة 9: جداول علاقات العملاء (CRM)، الشحن اللوجستي، والجودة والصيانة (SLA)
-- =========================================================================

CREATE TABLE IF NOT EXISTS crm_deals (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    branch_id UUID NOT NULL REFERENCES branches(id),
    deal_code VARCHAR(40) NOT NULL,
    client_name VARCHAR(200) NOT NULL,
    title VARCHAR(255) NOT NULL,
    product_sku VARCHAR(60) NOT NULL,
    qty INTEGER NOT NULL DEFAULT 1,
    estimated_value NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    probability INTEGER NOT NULL DEFAULT 75,
    stage VARCHAR(40) NOT NULL DEFAULT 'QUOTATION_SENT',
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(company_id, deal_code)
);

CREATE TABLE IF NOT EXISTS logistics_shipments (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    branch_id UUID NOT NULL REFERENCES branches(id),
    shipment_code VARCHAR(40) NOT NULL,
    invoice_ref VARCHAR(40) NOT NULL,
    customer_name VARCHAR(200) NOT NULL,
    destination TEXT NOT NULL,
    vehicle_info VARCHAR(150) NOT NULL,
    driver_name VARCHAR(150) NOT NULL,
    shipping_cost NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    status VARCHAR(40) NOT NULL DEFAULT 'IN_TRANSIT',
    delivered_at TIMESTAMP WITH TIME ZONE,
    UNIQUE(company_id, shipment_code)
);

CREATE TABLE IF NOT EXISTS quality_maintenance_tickets (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    branch_id UUID NOT NULL REFERENCES branches(id),
    ticket_code VARCHAR(40) NOT NULL,
    ticket_type VARCHAR(80) NOT NULL,
    item_description VARCHAR(255) NOT NULL,
    inspector_name VARCHAR(150) NOT NULL,
    sla_window VARCHAR(60) NOT NULL DEFAULT '4 Hours',
    status VARCHAR(40) NOT NULL DEFAULT 'PENDING_INSPECTION',
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(company_id, ticket_code)
);
