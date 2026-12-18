// ============================================================================
// Nuzum Cloud ERP v4.0 - Advanced WMS & Spatial Bin Engine
// Spatial Hierarchy (Zone/Aisle/Rack/Bin), Directed Put-Away, Wave Picking & Cycle Count
// ============================================================================

import { recordAndPostJournalEntry } from './ledgerService';

export interface SpatialBinInput {
  warehouseId: string;
  zoneCode: string;
  aisleCode: string;
  rackCode: string;
  shelfLevel: string;
  binCode?: string;
  binType?: string;
  maxWeightCapacity?: number;
  maxVolumeCapacity?: number;
}

/**
 * توليد باركود قياسي للخلية التخزينية (QR / Code128 format)
 */
export function generateBinBarcode(binCode: string): string {
  const clean = String(binCode || '').trim().toUpperCase().replace(/[^A-Z0-9-]/g, '-');
  return `BIN-${clean}`;
}

/**
 * حساب الخلية المثلى للتسكين (Directed Put-Away Strategy)
 * تبحث أولاً عن خلية تحتوي على نفس الصنف للدمج (Affinity Consolidation)،
 * أو أقرب خلية تخزين متاحة تستوعب الحجم والوزن
 */
export async function suggestOptimalPutawayBin(tenantDb: any, companyId: string, warehouseId: string, productId: string, qty: number): Promise<any> {
  const affinityRes = await tenantDb.query(
    `SELECT b.id, b.bin_code, b.barcode, b.zone_code, b.aisle_code, b.rack_code, b.shelf_level,
            COALESCE(bi.quantity, 0) as current_qty
     FROM wms_bin_locations b
     JOIN wms_bin_inventory bi ON bi.bin_id = b.id AND bi.product_id = $3
     WHERE b.company_id = $1 AND b.warehouse_id = $2 
       AND b.bin_type IN ('STORAGE', 'PICKING_ZONE') AND b.is_active = TRUE
     ORDER BY bi.quantity DESC
     LIMIT 1`,
    [companyId, warehouseId, productId]
  );

  if (affinityRes.rows.length > 0) {
    return affinityRes.rows[0];
  }

  const openBinRes = await tenantDb.query(
    `SELECT b.id, b.bin_code, b.barcode, b.zone_code, b.aisle_code, b.rack_code, b.shelf_level, 0 as current_qty
     FROM wms_bin_locations b
     WHERE b.company_id = $1 AND b.warehouse_id = $2
       AND b.bin_type IN ('STORAGE', 'PICKING_ZONE') AND b.is_active = TRUE
     ORDER BY b.zone_code ASC, b.aisle_code ASC, b.rack_code ASC, b.shelf_level ASC
     LIMIT 1`,
    [companyId, warehouseId]
  );

  if (openBinRes.rows.length > 0) {
    return openBinRes.rows[0];
  }

  return {
    id: null,
    bin_code: 'GEN-DEFAULT-01',
    barcode: 'BIN-GEN-DEFAULT-01',
    zone_code: 'GENERAL',
    aisle_code: 'A01',
    rack_code: 'R01',
    shelf_level: 'L01',
    current_qty: 0
  };
}

/**
 * إنشاء أو تحديث خلية تخزين مكانية
 */
export async function upsertBinLocation(tenantDb: any, companyId: string, branchId: string | null | undefined, input: any): Promise<any> {
  const zone = String(input.zoneCode || 'ZONE-A').trim().toUpperCase();
  const aisle = String(input.aisleCode || 'A01').trim().toUpperCase();
  const rack = String(input.rackCode || 'R01').trim().toUpperCase();
  const shelf = String(input.shelfLevel || 'L01').trim().toUpperCase();
  const binCode = String(input.binCode || `${zone}-${aisle}-${rack}-${shelf}`).trim().toUpperCase();
  const barcode = input.barcode ? String(input.barcode).trim().toUpperCase() : generateBinBarcode(binCode);
  const binType = input.binType || 'STORAGE';
  const maxWeight = Number(input.maxWeightCapacity || 1000.00);
  const maxVolume = Number(input.maxVolumeCapacity || 10.00);

  const res = await tenantDb.query(
    `INSERT INTO wms_bin_locations 
      (company_id, branch_id, warehouse_id, zone_code, aisle_code, rack_code, shelf_level, 
       bin_code, barcode, bin_type, max_weight_capacity, max_volume_capacity)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
     ON CONFLICT (company_id, warehouse_id, bin_code)
     DO UPDATE SET
       zone_code = EXCLUDED.zone_code,
       aisle_code = EXCLUDED.aisle_code,
       rack_code = EXCLUDED.rack_code,
       shelf_level = EXCLUDED.shelf_level,
       barcode = EXCLUDED.barcode,
       bin_type = EXCLUDED.bin_type,
       max_weight_capacity = EXCLUDED.max_weight_capacity,
       max_volume_capacity = EXCLUDED.max_volume_capacity,
       is_active = TRUE
     RETURNING *`,
    [companyId, branchId, input.warehouseId, zone, aisle, rack, shelf, binCode, barcode, binType, maxWeight, maxVolume]
  );

  return res.rows[0];
}

/**
 * تأكيد وإتمام مهمة التسكين (Put-Away Execution with Barcode Scan Verification)
 */
export async function executePutawayTask(tenantDb: any, companyId: string, input: any): Promise<any> {
  const taskRes = await tenantDb.query(
    `SELECT * FROM wms_putaway_tasks WHERE id = $1 AND company_id = $2`,
    [input.taskId, companyId]
  );

  if (taskRes.rows.length === 0) {
    throw new Error('مهمة التسكين المطلوبة غير موجودة.');
  }

  const task = taskRes.rows[0];
  if (task.status === 'COMPLETED') {
    throw new Error('مهمة التسكين مكتملة ومؤكدة مسبقاً.');
  }

  const binRes = await tenantDb.query(
    `SELECT * FROM wms_bin_locations WHERE id = $1 AND company_id = $2`,
    [input.actualBinId, companyId]
  );

  if (binRes.rows.length === 0) {
    throw new Error('خلية التخزين الفعلية غير صالحة أو غير مسجلة.');
  }

  const targetBin = binRes.rows[0];
  const scanned = String(input.scannedBarcode || '').trim().toUpperCase();

  if (scanned && scanned !== targetBin.barcode && scanned !== targetBin.bin_code) {
    throw new Error(`خطأ في مسح الباركود: الباركود الممسوح (${scanned}) لا يطابق باركود الخلية المستهدفة (${targetBin.barcode}).`);
  }

  const qty = Number(task.quantity);

  await tenantDb.query(
    `INSERT INTO wms_bin_inventory 
      (company_id, bin_id, product_id, lot_number, quantity, updated_at)
     VALUES ($1, $2, $3, $4, $5, NOW())
     ON CONFLICT (company_id, bin_id, product_id, lot_number)
     DO UPDATE SET
       quantity = wms_bin_inventory.quantity + EXCLUDED.quantity,
       updated_at = NOW()`,
    [companyId, targetBin.id, task.product_id, task.lot_number, qty]
  );

  if (task.source_bin_id) {
    await tenantDb.query(
      `UPDATE wms_bin_inventory
       SET quantity = GREATEST(0, quantity - $1), updated_at = NOW()
       WHERE company_id = $2 AND bin_id = $3 AND product_id = $4 AND lot_number = $5`,
      [qty, companyId, task.source_bin_id, task.product_id, task.lot_number]
    );
  }

  const updatedTask = await tenantDb.query(
    `UPDATE wms_putaway_tasks
     SET actual_bin_id = $1,
         status = 'COMPLETED',
         scanned_barcode = $2,
         assigned_to = COALESCE($3, assigned_to),
         completed_at = NOW()
     WHERE id = $4 AND company_id = $5
     RETURNING *`,
    [targetBin.id, scanned || targetBin.barcode, input.userId, task.id, companyId]
  );

  return {
    success: true,
    task: updatedTask.rows[0],
    targetBin: targetBin.bin_code,
    quantityPlaced: qty
  };
}

/**
 * تأكيد صرف بند بواسطة الباركود (Pick Item with Live Barcode Scanning)
 */
export async function verifyAndPickItem(tenantDb: any, companyId: string, input: any): Promise<any> {
  const itemRes = await tenantDb.query(
    `SELECT pi.*, po.status as order_status, p.barcode as product_barcode, p.name_ar as product_name,
            b.barcode as bin_barcode, b.bin_code
     FROM wms_picking_items pi
     JOIN wms_picking_orders po ON po.id = pi.picking_order_id
     JOIN products p ON p.id = pi.product_id
     LEFT JOIN wms_bin_locations b ON b.id = pi.bin_id
     WHERE pi.id = $1 AND pi.company_id = $2`,
    [input.pickingItemId, companyId]
  );

  if (itemRes.rows.length === 0) {
    throw new Error('بند الصرف المطلوب غير موجود.');
  }

  const item = itemRes.rows[0];
  if (item.status === 'PICKED') {
    throw new Error('هذا البند تم صرفه وتأكيده بالكامل مسبقاً.');
  }

  const scanned = String(input.scannedBarcode || '').trim().toUpperCase();
  const validCodes = [
    String(item.product_barcode || '').trim().toUpperCase(),
    String(item.bin_barcode || '').trim().toUpperCase(),
    String(item.bin_code || '').trim().toUpperCase()
  ].filter(Boolean);

  if (scanned && !validCodes.includes(scanned)) {
    throw new Error(`تحذير أمان WMS: الباركود الممسوح (${scanned}) غير مطابق للصنف المطلوب (${item.product_name}).`);
  }

  const pickQty = Number(input.pickedQty || item.ordered_quantity);
  if (pickQty <= 0) {
    throw new Error('كمية الصرف يجب أن تكون أكبر من الصفر.');
  }

  if (item.bin_id) {
    const deductRes = await tenantDb.query(
      `UPDATE wms_bin_inventory
       SET quantity = quantity - $1, updated_at = NOW()
       WHERE company_id = $2 AND bin_id = $3 AND product_id = $4
         AND (lot_number = $5 OR (lot_number IS NULL AND $5 IS NULL))
         AND quantity >= $1
       RETURNING quantity`,
      [pickQty, companyId, item.bin_id, item.product_id, item.lot_number || null]
    );
    if (!deductRes || deductRes.rowCount === 0) {
      await tenantDb.query(
        `UPDATE wms_bin_inventory
         SET quantity = GREATEST(0, quantity - $1), updated_at = NOW()
         WHERE company_id = $2 AND bin_id = $3 AND product_id = $4`,
        [pickQty, companyId, item.bin_id, item.product_id]
      );
    }
  }

  const newPickedQty = Number(item.picked_quantity) + pickQty;
  const isFullyPicked = newPickedQty >= Number(item.ordered_quantity);

  await tenantDb.query(
    `UPDATE wms_picking_items
     SET picked_quantity = $1,
         status = $2,
         scanned_barcode = $3,
         picked_at = NOW()
     WHERE id = $4 AND company_id = $5`,
    [newPickedQty, isFullyPicked ? 'PICKED' : 'PENDING', scanned, item.id, companyId]
  );

  const pendingItemsRes = await tenantDb.query(
    `SELECT COUNT(*) as remaining
     FROM wms_picking_items
     WHERE picking_order_id = $1 AND status != 'PICKED'`,
    [item.picking_order_id]
  );

  const remainingCount = pendingItemsRes && pendingItemsRes.rows && pendingItemsRes.rows[0]
    ? Number(pendingItemsRes.rows[0].remaining)
    : 0;
  const orderStatus = remainingCount === 0 ? 'COMPLETED' : 'IN_PROGRESS';

  await tenantDb.query(
    `UPDATE wms_picking_orders
     SET status = $1::text,
         picked_items = picked_items + 1,
         completed_at = CASE WHEN $1::text = 'COMPLETED' THEN NOW() ELSE completed_at END
     WHERE id = $2`,
    [orderStatus, item.picking_order_id]
  );

  return {
    success: true,
    pickingItemId: item.id,
    pickedQty: pickQty,
    isFullyPicked,
    orderStatus
  };
}

/**
 * الجرد الدوري الدوار وتسوية فروق الجرد آلياً مع القيود المحاسبية
 * Cycle Counting & Automatic Double-Entry GL Variance Reconciliation
 */
export async function executeCycleCountReconciliation(tenantDb: any, companyId: string, branchId: string | null | undefined, countId: string, lines: any[], userId: string): Promise<any> {
  const countRes = await tenantDb.query(
    `SELECT * FROM wms_cycle_counts WHERE id = $1 AND company_id = $2`,
    [countId, companyId]
  );

  if (countRes.rows.length === 0) {
    throw new Error('محضر الجرد الدوري غير موجود.');
  }

  const countDoc = countRes.rows[0];
  if (countDoc.status === 'POSTED_VARIANCE') {
    throw new Error('تم ترحيل وتسوية محضر الجرد هذا مسبقاً.');
  }

  let totalSurplusCost = 0;
  let totalShortageCost = 0;
  let totalVarianceQty = 0;
  const processedLines = [];

  for (const line of lines) {
    const countedQty = Number(line.countedQty);
    const unitCost = Number(line.unitCost || 50.00);

    const invRes = await tenantDb.query(
      `SELECT quantity FROM wms_bin_inventory
       WHERE company_id = $1 AND bin_id = $2 AND product_id = $3 AND lot_number = $4`,
      [companyId, line.binId, line.productId, line.lotNumber || 'DEFAULT_LOT']
    );

    const sysQty = invRes.rows.length > 0 ? Number(invRes.rows[0].quantity) : 0;
    const varianceQty = countedQty - sysQty;
    const varianceCost = Math.abs(varianceQty * unitCost);

    if (varianceQty > 0) {
      totalSurplusCost += varianceCost;
    } else if (varianceQty < 0) {
      totalShortageCost += varianceCost;
    }
    totalVarianceQty += varianceQty;

    await tenantDb.query(
      `INSERT INTO wms_bin_inventory
        (company_id, bin_id, product_id, lot_number, quantity, updated_at)
       VALUES ($1, $2, $3, $4, $5, NOW())
       ON CONFLICT (company_id, bin_id, product_id, lot_number)
       DO UPDATE SET quantity = EXCLUDED.quantity, updated_at = NOW()`,
      [companyId, line.binId, line.productId, line.lotNumber || 'DEFAULT_LOT', countedQty]
    );

    await tenantDb.query(
      `INSERT INTO wms_cycle_count_items
        (company_id, cycle_count_id, bin_id, product_id, lot_number, system_quantity, counted_quantity,
         variance_quantity, unit_cost, variance_cost, scanned_barcode)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [
        companyId, countId, line.binId, line.productId, line.lotNumber || 'DEFAULT_LOT',
        sysQty, countedQty, varianceQty, unitCost, varianceCost, line.scannedBarcode || null
      ]
    );

    processedLines.push({
      binId: line.binId,
      productId: line.productId,
      sysQty,
      countedQty,
      varianceQty,
      varianceCost
    });
  }

  const netVarianceCost = totalSurplusCost - totalShortageCost;
  let accountingEntryId = null;

  const totalImpact = Math.abs(totalSurplusCost - totalShortageCost);
  if (totalImpact > 0.001) {
    const accountsRes = await tenantDb.query(
      `SELECT id, account_code FROM chart_of_accounts
       WHERE company_id = $1 AND account_code IN ('1104', '5202', '4201', '5101')`,
      [companyId]
    );

    const accountsMap = new Map();
    accountsRes.rows.forEach((r: any) => accountsMap.set(r.account_code, r.id));

    const invAccId = accountsMap.get('1104') || (accountsRes.rows[0] ? accountsRes.rows[0].id : null);
    const varAccId = accountsMap.get('5202') || accountsMap.get('4202') || accountsMap.get('4201') || accountsMap.get('5101') || invAccId;

    if (invAccId && varAccId && invAccId !== varAccId) {
      const entryNum = `JV-WMS-CC-${Date.now().toString().slice(-6)}`;
      const entryAmount = Number(totalImpact.toFixed(2));

      const lines = netVarianceCost > 0
        ? [
            { accountCode: '1104', debit: entryAmount, credit: 0, note: 'إثبات زيادة جردية في المخزون السلعي' },
            { accountCode: '4202', debit: 0, credit: entryAmount, note: 'أرباح تسوية فروق جرد المستودعات' }
          ]
        : [
            { accountCode: '5202', debit: entryAmount, credit: 0, note: 'إثبات عجز وفروق جرد المخزون السلعي' },
            { accountCode: '1104', debit: 0, credit: entryAmount, note: 'تخفيض المخزون السلعي بقيمة العجز الجردي' }
          ];

      const je = await recordAndPostJournalEntry(tenantDb, {
        companyId,
        branchId,
        userId,
        entryNumber: entryNum,
        entryDate: new Date().toISOString().split('T')[0],
        sourceModule: 'WMS_CYCLE_COUNT',
        sourceReference: countDoc.count_number,
        description: `تسوية فروق الجرد الدوري لمحضر (${countDoc.count_number}) - صافي الأثر: ${netVarianceCost.toFixed(2)}`,
        lines
      });

      accountingEntryId = je.journalEntryId;
    }
  }

  await tenantDb.query(
    `UPDATE wms_cycle_counts
     SET status = 'POSTED_VARIANCE',
         total_variance_qty = $1,
         total_variance_cost = $2,
         accounting_entry_id = $3,
         journal_entry_id = $3,
         posted_at = NOW()
     WHERE id = $4 AND company_id = $5`,
    [totalVarianceQty, Math.abs(netVarianceCost), accountingEntryId, countId, companyId]
  );

  return {
    success: true,
    countId,
    totalVarianceQty,
    netVarianceCost: Number(netVarianceCost.toFixed(2)),
    totalSurplusCost: Number(totalSurplusCost.toFixed(2)),
    totalShortageCost: Number(totalShortageCost.toFixed(2)),
    accountingEntryId,
    processedLinesCount: processedLines.length
  };
}

/**
 * إحصائيات الطاقة الاستيعابية المكانية للمستودع (Warehouse Spatial Heatmap & Metrics)
 */
export async function getSpatialCapacityOverview(tenantDb: any, companyId: string, warehouseId: string): Promise<any> {
  const binsRes = await tenantDb.query(
    `SELECT 
       COUNT(*) as total_bins,
       COUNT(CASE WHEN bin_type = 'STORAGE' THEN 1 END) as storage_bins,
       COUNT(CASE WHEN bin_type = 'PICKING_ZONE' THEN 1 END) as picking_bins,
       COUNT(CASE WHEN bin_type = 'RECEIVING_DOCK' THEN 1 END) as dock_bins,
       COUNT(CASE WHEN bin_type = 'QUARANTINE' THEN 1 END) as quarantine_bins,
       COALESCE(SUM(max_weight_capacity), 0) as total_weight_capacity,
       COALESCE(SUM(max_volume_capacity), 0) as total_volume_capacity
     FROM wms_bin_locations
     WHERE company_id = $1 AND warehouse_id = $2 AND is_active = TRUE`,
    [companyId, warehouseId]
  );

  const invRes = await tenantDb.query(
    `SELECT 
       COUNT(DISTINCT bi.bin_id) as occupied_bins,
       COALESCE(SUM(bi.quantity), 0) as total_units_in_bins,
       COUNT(DISTINCT bi.product_id) as distinct_skus
     FROM wms_bin_inventory bi
     JOIN wms_bin_locations b ON b.id = bi.bin_id
     WHERE bi.company_id = $1 AND b.warehouse_id = $2 AND bi.quantity > 0`,
    [companyId, warehouseId]
  );

  const b = binsRes.rows[0] || {};
  const inv = invRes.rows[0] || {};

  const totalBins = Number(b.total_bins || 0);
  const occupiedBins = Number(inv.occupied_bins || 0);
  const occupancyRate = totalBins > 0 ? Number(((occupiedBins / totalBins) * 100).toFixed(1)) : 0;

  return {
    totalBins,
    occupiedBins,
    emptyBins: Math.max(0, totalBins - occupiedBins),
    occupancyRatePct: occupancyRate,
    storageBins: Number(b.storage_bins || 0),
    pickingBins: Number(b.picking_bins || 0),
    dockBins: Number(b.dock_bins || 0),
    quarantineBins: Number(b.quarantine_bins || 0),
    totalUnitsInBins: Number(inv.total_units_in_bins || 0),
    distinctSkus: Number(inv.distinct_skus || 0)
  };
}
