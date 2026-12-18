-- =========================================================================
-- النواة المؤسسية: إدارة المستودعات وسلاسل الإمداد المتقدمة (WMS & Spatial Bins)
-- المحطة 2: تنظيم الأرفف والممرات، مهام التسكين الذكية، الصرف بالباركود، والجرد الدوري الدوار
-- =========================================================================

-- 1. جدول مواقع وخلايا التخزين المكانية (Warehouse Spatial Bin Locations)
CREATE TABLE IF NOT EXISTS wms_bin_locations (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    branch_id UUID NOT NULL REFERENCES branches(id),
    warehouse_id UUID NOT NULL REFERENCES warehouses(id) ON DELETE CASCADE,
    zone_code VARCHAR(30) NOT NULL DEFAULT 'GENERAL',
    aisle_code VARCHAR(20) NOT NULL DEFAULT 'A01',
    rack_code VARCHAR(20) NOT NULL DEFAULT 'R01',
    shelf_level VARCHAR(20) NOT NULL DEFAULT 'L01',
    bin_code VARCHAR(60) NOT NULL,
    barcode VARCHAR(80) NOT NULL,
    bin_type VARCHAR(30) NOT NULL DEFAULT 'STORAGE' 
        CHECK (bin_type IN ('STORAGE', 'RECEIVING_DOCK', 'PICKING_ZONE', 'DISPATCH_BAY', 'QUARANTINE')),
    max_weight_capacity NUMERIC(12,2) NOT NULL DEFAULT 1000.00,
    max_volume_capacity NUMERIC(12,2) NOT NULL DEFAULT 10.00,
    current_weight NUMERIC(12,2) NOT NULL DEFAULT 0.00,
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(company_id, warehouse_id, bin_code),
    UNIQUE(company_id, barcode)
);

CREATE INDEX IF NOT EXISTS idx_wms_bins_comp_wh_zone ON wms_bin_locations(company_id, warehouse_id, zone_code);
CREATE INDEX IF NOT EXISTS idx_wms_bins_barcode ON wms_bin_locations(company_id, barcode);

-- 2. جدول أرصدة الخلايا والتشغيلات وتتبع الصلاحية (Bin Inventory Balances & Lots)
CREATE TABLE IF NOT EXISTS wms_bin_inventory (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    bin_id UUID NOT NULL REFERENCES wms_bin_locations(id) ON DELETE CASCADE,
    product_id UUID NOT NULL REFERENCES products(id) ON DELETE CASCADE,
    lot_number VARCHAR(60) NOT NULL DEFAULT 'DEFAULT_LOT',
    serial_number VARCHAR(80),
    quantity NUMERIC(18,4) NOT NULL DEFAULT 0.0000 CHECK (quantity >= 0),
    reserved_quantity NUMERIC(18,4) NOT NULL DEFAULT 0.0000 CHECK (reserved_quantity >= 0),
    manufacture_date DATE,
    expiry_date DATE,
    qc_status VARCHAR(30) NOT NULL DEFAULT 'RELEASED' 
        CHECK (qc_status IN ('RELEASED', 'QUARANTINE', 'REJECTED')),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(company_id, bin_id, product_id, lot_number)
);

CREATE INDEX IF NOT EXISTS idx_wms_bin_inv_lookup ON wms_bin_inventory(company_id, bin_id, product_id);
CREATE INDEX IF NOT EXISTS idx_wms_bin_inv_lot ON wms_bin_inventory(company_id, product_id, lot_number);

-- 3. جدول مهام التسكين وتوجيه الخلايا التلقائي (Directed Put-Away Tasks)
CREATE TABLE IF NOT EXISTS wms_putaway_tasks (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    branch_id UUID NOT NULL REFERENCES branches(id),
    task_number VARCHAR(50) NOT NULL,
    warehouse_id UUID NOT NULL REFERENCES warehouses(id) ON DELETE CASCADE,
    product_id UUID NOT NULL REFERENCES products(id) ON DELETE CASCADE,
    lot_number VARCHAR(60) NOT NULL DEFAULT 'DEFAULT_LOT',
    quantity NUMERIC(18,4) NOT NULL CHECK (quantity > 0),
    source_bin_id UUID REFERENCES wms_bin_locations(id),
    suggested_bin_id UUID NOT NULL REFERENCES wms_bin_locations(id),
    actual_bin_id UUID REFERENCES wms_bin_locations(id),
    assigned_to UUID REFERENCES users(id),
    status VARCHAR(30) NOT NULL DEFAULT 'PENDING' 
        CHECK (status IN ('PENDING', 'ASSIGNED', 'COMPLETED', 'CANCELLED')),
    scanned_barcode VARCHAR(100),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    completed_at TIMESTAMPTZ,
    UNIQUE(company_id, task_number)
);

CREATE INDEX IF NOT EXISTS idx_wms_putaway_status ON wms_putaway_tasks(company_id, warehouse_id, status);

-- 4. جدول أوامر وموجات الصرف والتجهيز (Wave & Order Picking)
CREATE TABLE IF NOT EXISTS wms_picking_orders (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    branch_id UUID NOT NULL REFERENCES branches(id),
    order_number VARCHAR(50) NOT NULL,
    order_reference VARCHAR(60) NOT NULL,
    warehouse_id UUID NOT NULL REFERENCES warehouses(id) ON DELETE CASCADE,
    picker_user_id UUID REFERENCES users(id),
    status VARCHAR(30) NOT NULL DEFAULT 'PENDING' 
        CHECK (status IN ('PENDING', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED')),
    total_items INTEGER NOT NULL DEFAULT 0,
    picked_items INTEGER NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    completed_at TIMESTAMPTZ,
    UNIQUE(company_id, order_number)
);

CREATE INDEX IF NOT EXISTS idx_wms_picking_status ON wms_picking_orders(company_id, warehouse_id, status);

-- 5. بنود أمر الصرف وتأكيد مسح الباركود (Picking Items with Barcode Verification)
CREATE TABLE IF NOT EXISTS wms_picking_items (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    picking_order_id UUID NOT NULL REFERENCES wms_picking_orders(id) ON DELETE CASCADE,
    product_id UUID NOT NULL REFERENCES products(id) ON DELETE CASCADE,
    bin_id UUID NOT NULL REFERENCES wms_bin_locations(id),
    lot_number VARCHAR(60) NOT NULL DEFAULT 'DEFAULT_LOT',
    ordered_quantity NUMERIC(18,4) NOT NULL CHECK (ordered_quantity > 0),
    picked_quantity NUMERIC(18,4) NOT NULL DEFAULT 0.0000,
    scanned_barcode VARCHAR(100),
    status VARCHAR(30) NOT NULL DEFAULT 'PENDING' 
        CHECK (status IN ('PENDING', 'PICKED')),
    picked_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_wms_picking_items_parent ON wms_picking_items(picking_order_id, status);

-- 6. جدول الجرد الدوري الدوار وتسوية الفروق (Cycle Counting & GL Reconciliation)
CREATE TABLE IF NOT EXISTS wms_cycle_counts (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    branch_id UUID NOT NULL REFERENCES branches(id),
    count_number VARCHAR(50) NOT NULL,
    warehouse_id UUID NOT NULL REFERENCES warehouses(id) ON DELETE CASCADE,
    zone_code VARCHAR(30),
    status VARCHAR(30) NOT NULL DEFAULT 'IN_PROGRESS' 
        CHECK (status IN ('IN_PROGRESS', 'POSTED_VARIANCE', 'CANCELLED')),
    total_variance_qty NUMERIC(18,4) NOT NULL DEFAULT 0.0000,
    total_variance_cost NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    accounting_entry_id UUID REFERENCES accounting_entries(id),
    counted_by UUID REFERENCES users(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    posted_at TIMESTAMPTZ,
    UNIQUE(company_id, count_number)
);

CREATE TABLE IF NOT EXISTS wms_cycle_count_items (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    cycle_count_id UUID NOT NULL REFERENCES wms_cycle_counts(id) ON DELETE CASCADE,
    bin_id UUID NOT NULL REFERENCES wms_bin_locations(id),
    product_id UUID NOT NULL REFERENCES products(id),
    lot_number VARCHAR(60) NOT NULL DEFAULT 'DEFAULT_LOT',
    system_quantity NUMERIC(18,4) NOT NULL DEFAULT 0.0000,
    counted_quantity NUMERIC(18,4) NOT NULL DEFAULT 0.0000,
    variance_quantity NUMERIC(18,4) NOT NULL DEFAULT 0.0000,
    unit_cost NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    variance_cost NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    scanned_barcode VARCHAR(100)
);

CREATE INDEX IF NOT EXISTS idx_wms_cycle_counts_status ON wms_cycle_counts(company_id, warehouse_id, status);

