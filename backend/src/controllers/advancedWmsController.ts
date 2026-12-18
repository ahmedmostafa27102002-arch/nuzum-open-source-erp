// ============================================================================
// Nuzum Cloud ERP v4.0 - Advanced WMS Controller
// REST Endpoints for Spatial Bins, Put-Away, Wave Picking & Cycle Counts
// ============================================================================

import { Response } from 'express';
import { AuthRequest } from '../middleware/auth';
import { withTenantTransaction, queryWithTenant } from '../config/db';
import {
  suggestOptimalPutawayBin,
  upsertBinLocation,
  executePutawayTask,
  verifyAndPickItem,
  executeCycleCountReconciliation,
  getSpatialCapacityOverview
} from '../services/advancedWmsService';

const isValidUuid = (val: any): boolean =>
  typeof val === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(val);

async function resolveWarehouseId(tenantDb: any, companyId: string, inputId?: any): Promise<string> {
  if (inputId && isValidUuid(String(inputId))) {
    return String(inputId);
  }
  try {
    const r = await tenantDb.query(
      `SELECT id FROM warehouses WHERE company_id = $1 ORDER BY created_at ASC LIMIT 1`,
      [companyId]
    );
    if (r && r.rows && r.rows.length > 0) {
      return r.rows[0].id;
    }
  } catch {}
  return String(inputId || '00000000-0000-0000-0000-000000000000');
}

/**
 * استعراض مواقع وخلايا التخزين المكانية
 */
export async function listBinLocations(req: AuthRequest, res: Response) {
  try {
    const user = req.user!;
    const { warehouseId, zoneCode, binType } = req.query;

    const bins = await withTenantTransaction(user.companyId, async (tenantDb: any) => {
      let sql = `
        SELECT b.*, 
               w.name_ar as warehouse_name,
               COALESCE(SUM(bi.quantity), 0) as total_qty,
               COUNT(DISTINCT bi.product_id) as product_types_count
        FROM wms_bin_locations b
        JOIN warehouses w ON w.id = b.warehouse_id
        LEFT JOIN wms_bin_inventory bi ON bi.bin_id = b.id AND bi.quantity > 0
        WHERE b.company_id = $1
      `;
      const params: any[] = [user.companyId];

      if (warehouseId) {
        const targetWh = isValidUuid(warehouseId) ? warehouseId : await resolveWarehouseId(tenantDb, user.companyId);
        params.push(targetWh);
        sql += ` AND b.warehouse_id = $${params.length}`;
      }
      if (zoneCode) {
        params.push(zoneCode);
        sql += ` AND b.zone_code = $${params.length}`;
      }
      if (binType) {
        params.push(binType);
        sql += ` AND b.bin_type = $${params.length}`;
      }

      sql += ` GROUP BY b.id, w.name_ar ORDER BY b.zone_code ASC, b.aisle_code ASC, b.rack_code ASC, b.shelf_level ASC`;
      const r = await tenantDb.query(sql, params);
      return r.rows;
    });

    return res.status(200).json({ success: true, count: bins.length, data: bins });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message || 'خطأ في جلب مواقع التخزين.' });
  }
}

/**
 * إنشاء أو تعديل خلية تخزين مكانية
 */
export async function upsertBinLocationEndpoint(req: AuthRequest, res: Response) {
  try {
    const user = req.user!;
    const { warehouseId, zoneCode, aisleCode, rackCode, shelfLevel, binCode, barcode, binType, maxWeightCapacity, maxVolumeCapacity } = req.body;

    if (!warehouseId || !zoneCode || !aisleCode || !rackCode || !shelfLevel) {
      return res.status(400).json({ success: false, error: 'المستودع، المنطقة، الممر، الستاند، ومستوى الرف حقول إلزامية.' });
    }

    const bin = await withTenantTransaction(user.companyId, async (tenantDb: any) => {
      const targetWh = await resolveWarehouseId(tenantDb, user.companyId, warehouseId);
      return await upsertBinLocation(tenantDb, user.companyId, user.branchId, {
        warehouseId: targetWh, zoneCode, aisleCode, rackCode, shelfLevel, binCode, barcode, binType, maxWeightCapacity, maxVolumeCapacity
      });
    });

    return res.status(201).json({ success: true, message: 'تم حفظ وتحديث خلية التخزين بنجاح.', data: bin });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message || 'خطأ في حفظ خلية التخزين.' });
  }
}

/**
 * استعراض مهام التسكين الذكية (Put-Away Tasks)
 */
export async function listPutawayTasks(req: AuthRequest, res: Response) {
  try {
    const user = req.user!;
    const { warehouseId, status } = req.query;

    const tasks = await withTenantTransaction(user.companyId, async (tenantDb: any) => {
      let sql = `
        SELECT pt.*, 
               p.name_ar as product_name, p.barcode as product_barcode,
               sb.bin_code as suggested_bin_code, sb.barcode as suggested_bin_barcode,
               ab.bin_code as actual_bin_code,
               u.full_name as assigned_to_name
        FROM wms_putaway_tasks pt
        JOIN products p ON p.id = pt.product_id
        JOIN wms_bin_locations sb ON sb.id = pt.suggested_bin_id
        LEFT JOIN wms_bin_locations ab ON ab.id = pt.actual_bin_id
        LEFT JOIN users u ON u.id = pt.assigned_to
        WHERE pt.company_id = $1
      `;
      const params: any[] = [user.companyId];

      if (warehouseId) {
        const targetWh = isValidUuid(warehouseId) ? warehouseId : await resolveWarehouseId(tenantDb, user.companyId);
        params.push(targetWh);
        sql += ` AND pt.warehouse_id = $${params.length}`;
      }
      if (status) {
        params.push(status);
        sql += ` AND pt.status = $${params.length}`;
      }

      sql += ` ORDER BY pt.created_at DESC`;
      const r = await tenantDb.query(sql, params);
      return r.rows;
    });

    return res.status(200).json({ success: true, count: tasks.length, data: tasks });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message || 'خطأ في جلب مهام التسكين.' });
  }
}

/**
 * إنشاء مهمة تسكين ذكية مع تحديد الخلية المقترحة تلقائياً
 */
export async function createPutawayTask(req: AuthRequest, res: Response) {
  try {
    const user = req.user!;
    const { warehouseId, productId, quantity, lotNumber, sourceBinId } = req.body;

    if (!warehouseId || !productId || !quantity || Number(quantity) <= 0) {
      return res.status(400).json({ success: false, error: 'المستودع، الصنف، والكمية حقول إلزامية صحيحة.' });
    }

    const result = await withTenantTransaction(user.companyId, async (tenantDb: any) => {
      const targetWh = await resolveWarehouseId(tenantDb, user.companyId, warehouseId);
      let suggestedBin = await suggestOptimalPutawayBin(
        tenantDb, user.companyId, targetWh, productId, Number(quantity)
      );

      if (!suggestedBin || !suggestedBin.id) {
        suggestedBin = await upsertBinLocation(tenantDb, user.companyId, user.branchId, {
          warehouseId: targetWh, zoneCode: 'ZONE-A', aisleCode: 'A01', rackCode: 'R01', shelfLevel: 'L01', binType: 'STORAGE'
        });
      }

      const taskNum = `PUT-${Date.now().toString().slice(-6)}`;
      const r = await tenantDb.query(
        `INSERT INTO wms_putaway_tasks
          (company_id, branch_id, task_number, warehouse_id, product_id, lot_number, quantity, source_bin_id, suggested_bin_id, assigned_to, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'PENDING')
         RETURNING *`,
        [
          user.companyId, user.branchId, taskNum, targetWh, productId,
          lotNumber || 'DEFAULT_LOT', Number(quantity), sourceBinId || null, suggestedBin.id, user.userId
        ]
      );

      return { task: r.rows[0], suggestedBin };
    });

    return res.status(201).json({ success: true, message: 'تم إنشاء وتوجيه مهمة التسكين بنجاح.', data: result });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message || 'خطأ في إنشاء مهمة التسكين.' });
  }
}

/**
 * تنفيذ وتأكيد التسكين بمسح الباركود
 */
export async function completePutawayTask(req: AuthRequest, res: Response) {
  try {
    const user = req.user!;
    const { id } = req.params;
    const { actualBinId, scannedBarcode } = req.body;

    if (!actualBinId) {
      return res.status(400).json({ success: false, error: 'معرف الخلية التخزينية الفعلية مطلوب.' });
    }

    const result = await withTenantTransaction(user.companyId, async (tenantDb: any) => {
      return await executePutawayTask(tenantDb, user.companyId, {
        taskId: id,
        actualBinId,
        scannedBarcode,
        userId: user.userId
      });
    });

    return res.status(200).json({ success: true, message: 'تم إتمام مهمة التسكين وتحديث رصيد الخلية بنجاح.', data: result });
  } catch (err: any) {
    return res.status(400).json({ success: false, error: err.message || 'فشل في إتمام مهمة التسكين.' });
  }
}

/**
 * استعراض أوامر وموجات الصرف (Picking Orders)
 */
export async function listPickingOrders(req: AuthRequest, res: Response) {
  try {
    const user = req.user!;
    const { warehouseId, status } = req.query;

    const orders = await withTenantTransaction(user.companyId, async (tenantDb: any) => {
      let sql = `
        SELECT po.*, w.name_ar as warehouse_name, u.full_name as picker_name
        FROM wms_picking_orders po
        JOIN warehouses w ON w.id = po.warehouse_id
        LEFT JOIN users u ON u.id = po.picker_user_id
        WHERE po.company_id = $1
      `;
      const params: any[] = [user.companyId];

      if (warehouseId) {
        const targetWh = isValidUuid(warehouseId) ? warehouseId : await resolveWarehouseId(tenantDb, user.companyId);
        params.push(targetWh);
        sql += ` AND po.warehouse_id = $${params.length}`;
      }
      if (status) {
        params.push(status);
        sql += ` AND po.status = $${params.length}`;
      }

      sql += ` ORDER BY po.created_at DESC`;
      const r = await tenantDb.query(sql, params);
      return r.rows;
    });

    return res.status(200).json({ success: true, count: orders.length, data: orders });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message || 'خطأ في جلب أوامر الصرف.' });
  }
}

/**
 * إنشاء أمر صرف جديد (Wave Picking Order)
 */
export async function createPickingOrder(req: AuthRequest, res: Response) {
  try {
    const user = req.user!;
    const { orderReference, warehouseId, items } = req.body;

    if (!orderReference || !warehouseId || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ success: false, error: 'مرجع الطلب، المستودع، وقائمة الأصناف حقول إلزامية.' });
    }

    const result = await withTenantTransaction(user.companyId, async (tenantDb: any) => {
      const targetWh = await resolveWarehouseId(tenantDb, user.companyId, warehouseId);
      const orderNum = `PICK-${Date.now().toString().slice(-6)}`;

      const orderRes = await tenantDb.query(
        `INSERT INTO wms_picking_orders
          (company_id, branch_id, order_number, order_reference, warehouse_id, picker_user_id, status, total_items)
         VALUES ($1, $2, $3, $4, $5, $6, 'PENDING', $7)
         RETURNING *`,
        [user.companyId, user.branchId, orderNum, orderReference, targetWh, user.userId, items.length]
      );

      const order = orderRes.rows[0];
      const createdItems = [];

      for (const it of items) {
        let binId = it.binId;
        if (!binId) {
          const locRes = await tenantDb.query(
            `SELECT bi.bin_id FROM wms_bin_inventory bi
             JOIN wms_bin_locations b ON b.id = bi.bin_id
             WHERE bi.company_id = $1 AND b.warehouse_id = $2 AND bi.product_id = $3 AND bi.quantity >= $4
             ORDER BY bi.quantity DESC LIMIT 1`,
            [user.companyId, targetWh, it.productId, Number(it.quantity)]
          );
          binId = locRes.rows[0] ? locRes.rows[0].bin_id : null;
        }

        const itemRes = await tenantDb.query(
          `INSERT INTO wms_picking_items
            (company_id, picking_order_id, product_id, bin_id, lot_number, ordered_quantity, status)
           VALUES ($1, $2, $3, $4, $5, $6, 'PENDING')
           RETURNING *`,
          [user.companyId, order.id, it.productId, binId, it.lotNumber || 'DEFAULT_LOT', Number(it.quantity)]
        );
        createdItems.push(itemRes.rows[0]);
      }

      return { order, items: createdItems };
    });

    return res.status(201).json({ success: true, message: 'تم إنشاء أمر الصرف بنجاح.', data: result });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message || 'خطأ في إنشاء أمر الصرف.' });
  }
}

/**
 * مسح وتأكيد صرف بند (Pick Item Scan)
 */
export async function scanAndPickItem(req: AuthRequest, res: Response) {
  try {
    const user = req.user!;
    const { id } = req.params;
    const { scannedBarcode, pickedQty } = req.body;

    const result = await withTenantTransaction(user.companyId, async (tenantDb: any) => {
      return await verifyAndPickItem(tenantDb, user.companyId, {
        pickingItemId: id,
        scannedBarcode,
        pickedQty,
        userId: user.userId
      });
    });

    return res.status(200).json({ success: true, message: 'تم تأكيد صرف البند بنجاح.', data: result });
  } catch (err: any) {
    return res.status(400).json({ success: false, error: err.message || 'فشل في تأكيد صرف البند.' });
  }
}

/**
 * استعراض محاضر الجرد الدوري (Cycle Counts)
 */
export async function listCycleCounts(req: AuthRequest, res: Response) {
  try {
    const user = req.user!;
    const { warehouseId, status } = req.query;

    const counts = await withTenantTransaction(user.companyId, async (tenantDb: any) => {
      let sql = `
        SELECT cc.*, w.name_ar as warehouse_name, u.full_name as counted_by_name
        FROM wms_cycle_counts cc
        JOIN warehouses w ON w.id = cc.warehouse_id
        LEFT JOIN users u ON u.id = cc.counted_by
        WHERE cc.company_id = $1
      `;
      const params: any[] = [user.companyId];

      if (warehouseId) {
        const targetWh = isValidUuid(warehouseId) ? warehouseId : await resolveWarehouseId(tenantDb, user.companyId);
        params.push(targetWh);
        sql += ` AND cc.warehouse_id = $${params.length}`;
      }
      if (status) {
        params.push(status);
        sql += ` AND cc.status = $${params.length}`;
      }

      sql += ` ORDER BY cc.created_at DESC`;
      const r = await tenantDb.query(sql, params);
      return r.rows;
    });

    return res.status(200).json({ success: true, count: counts.length, data: counts });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message || 'خطأ في جلب محاضر الجرد.' });
  }
}

/**
 * إنشاء محضر جرد دوري جديد
 */
export async function createCycleCount(req: AuthRequest, res: Response) {
  try {
    const user = req.user!;
    const { warehouseId, zoneCode } = req.body;

    if (!warehouseId) {
      return res.status(400).json({ success: false, error: 'المستودع حقل إلزامي.' });
    }

    const result = await withTenantTransaction(user.companyId, async (tenantDb: any) => {
      const targetWh = await resolveWarehouseId(tenantDb, user.companyId, warehouseId);
      const countNum = `CC-${Date.now().toString().slice(-6)}`;
      const r = await tenantDb.query(
        `INSERT INTO wms_cycle_counts
          (company_id, branch_id, count_number, warehouse_id, zone_code, status, counted_by)
         VALUES ($1, $2, $3, $4, $5, 'IN_PROGRESS', $6)
         RETURNING *`,
        [user.companyId, user.branchId, countNum, targetWh, zoneCode || 'ALL', user.userId]
      );
      return r.rows[0];
    });

    return res.status(201).json({ success: true, message: 'تم فتح محضر الجرد الدوري بنجاح.', data: result });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message || 'خطأ في إنشاء محضر الجرد.' });
  }
}

/**
 * تسوية وترحيل فروق الجرد الدوري آلياً في دفتر الأستاذ العام
 */
export async function reconcileCycleCount(req: AuthRequest, res: Response) {
  try {
    const user = req.user!;
    const { countId, items } = req.body;

    if (!countId || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ success: false, error: 'معرف المحضر وبنود الجرد حقول إلزامية.' });
    }

    const result = await withTenantTransaction(user.companyId, async (tenantDb: any) => {
      return await executeCycleCountReconciliation(
        tenantDb, user.companyId, user.branchId, countId, items, user.userId
      );
    });

    return res.status(200).json({
      success: true,
      message: 'تمت تسوية فروق الجرد وترحيل القيد المحاسبي المتوازن في الأستاذ العام بنجاح.',
      data: result
    });
  } catch (err: any) {
    return res.status(400).json({ success: false, error: err.message || 'فشل في تسوية فروق الجرد.' });
  }
}

/**
 * مؤشرات وإحصائيات الطاقة الاستيعابية المكانية للمستودع
 */
export async function getWmsOverview(req: AuthRequest, res: Response) {
  try {
    const user = req.user!;
    const { warehouseId } = req.query;

    if (!warehouseId) {
      return res.status(400).json({ success: false, error: 'معرف المستودع مطلوب.' });
    }

    const overview = await withTenantTransaction(user.companyId, async (tenantDb: any) => {
      const targetWh = await resolveWarehouseId(tenantDb, user.companyId, warehouseId);
      return await getSpatialCapacityOverview(tenantDb, user.companyId, String(targetWh));
    });

    return res.status(200).json({ success: true, data: overview });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message || 'خطأ في جلب ملخص المستودع.' });
  }
}
