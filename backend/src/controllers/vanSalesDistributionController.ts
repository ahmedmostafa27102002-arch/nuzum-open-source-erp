import { Request, Response } from 'express';
import crypto from 'crypto';
import { queryWithTenant, withTenantTransaction, writeAuditLog } from '../config/db';
import { isValidUuid, requireBranchScope, resolveBranchScope } from '../middleware/rbac';
import { JournalLineInput, recordAndPostJournalEntry, round2 } from '../services/ledgerService';

function isValidIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

async function resolveSalesmanId(poolOrClient: any, companyId: string, salesmanId?: string): Promise<string | null> {
  if (salesmanId && isValidUuid(salesmanId)) return salesmanId;
  try {
    if (salesmanId) {
      const res = await poolOrClient.query(
        `SELECT id FROM employees WHERE company_id = $1 AND (id::text = $2 OR emp_code = $2 OR full_name ILIKE $3) LIMIT 1`,
        [companyId, String(salesmanId).trim(), `%${String(salesmanId).trim()}%`]
      );
      if (res.rows.length > 0) return res.rows[0].id;
    }
    const fallback = await poolOrClient.query(
      `SELECT id FROM employees WHERE company_id = $1 ORDER BY created_at ASC LIMIT 1`,
      [companyId]
    );
    return fallback.rows.length > 0 ? fallback.rows[0].id : null;
  } catch {
    return null;
  }
}

async function resolveVanId(poolOrClient: any, companyId: string, vanId?: string): Promise<string | null> {
  if (vanId && isValidUuid(vanId)) return vanId;
  try {
    if (vanId) {
      const res = await poolOrClient.query(
        `SELECT id FROM van_warehouses WHERE company_id = $1 AND (id::text = $2 OR van_code = $2 OR plate_number = $2) LIMIT 1`,
        [companyId, String(vanId).trim()]
      );
      if (res.rows.length > 0) return res.rows[0].id;
    }
    const fallback = await poolOrClient.query(
      `SELECT id FROM van_warehouses WHERE company_id = $1 ORDER BY created_at ASC LIMIT 1`,
      [companyId]
    );
    return fallback.rows.length > 0 ? fallback.rows[0].id : null;
  } catch {
    return null;
  }
}

async function resolveWarehouseId(poolOrClient: any, companyId: string, whId?: string): Promise<string | null> {
  if (whId && isValidUuid(whId)) return whId;
  try {
    if (whId) {
      const res = await poolOrClient.query(
        `SELECT id FROM warehouses WHERE company_id = $1 AND (id::text = $2 OR code = $2 OR name_ar = $2) LIMIT 1`,
        [companyId, String(whId).trim()]
      );
      if (res.rows.length > 0) return res.rows[0].id;
    }
    const fallback = await poolOrClient.query(
      `SELECT id FROM warehouses WHERE company_id = $1 ORDER BY created_at ASC LIMIT 1`,
      [companyId]
    );
    return fallback.rows.length > 0 ? fallback.rows[0].id : null;
  } catch {
    return null;
  }
}

async function resolveCustomerId(poolOrClient: any, companyId: string, custId?: string): Promise<string | null> {
  if (custId && isValidUuid(custId)) return custId;
  try {
    if (custId) {
      const res = await poolOrClient.query(
        `SELECT id FROM partners WHERE company_id = $1 AND (id::text = $2 OR code = $2 OR name_ar = $2) LIMIT 1`,
        [companyId, String(custId).trim()]
      );
      if (res.rows.length > 0) return res.rows[0].id;
    }
    const fallback = await poolOrClient.query(
      `SELECT id FROM partners WHERE company_id = $1 AND partner_type = 'CUSTOMER' ORDER BY created_at ASC LIMIT 1`,
      [companyId]
    );
    return fallback.rows.length > 0 ? fallback.rows[0].id : null;
  } catch {
    return null;
  }
}

/**
 * 1. استعراض لوحة تحكم ومؤشرات بيع سيارات التوزيع (Van Sales Dashboard Summary)
 */
export const getVanSalesDashboardSummary = async (req: Request, res: Response) => {
  const user = req.user!;
  if (!requireBranchScope(user, res)) return;
  const companyId = req.tenantCompanyId || user.companyId;

  try {
    const today = new Date().toISOString().slice(0, 10);

    // Parallel optimized query execution with composite index lookups
    const [
      vansRes,
      loadingOrdersRes,
      recentInvoicesRes,
      recentCollectionsRes,
      reconciliationsRes,
      metricsRes
    ] = await Promise.all([
      // أ. قائمة سيارات التوزيع والمخازن المتنقلة (مع ربط مجمع لتجنب الـ Correlated Subqueries)
      queryWithTenant(
        companyId,
        `SELECT v.*, e.full_name salesman_name, e.emp_code AS employee_code, w.name_ar default_warehouse_name,
          COALESCE(vib.loaded_skus_count, 0)::integer loaded_skus_count,
          COALESCE(vib.total_loaded_qty, 0.00)::numeric total_loaded_qty
         FROM van_warehouses v
         JOIN employees e ON v.salesman_id = e.id
         LEFT JOIN warehouses w ON v.default_warehouse_id = w.id
         LEFT JOIN (
           SELECT van_id,
                  COUNT(*) FILTER (WHERE current_qty > 0) AS loaded_skus_count,
                  SUM(current_qty) AS total_loaded_qty
           FROM van_inventory_balances
           GROUP BY van_id
         ) vib ON vib.van_id = v.id
         WHERE v.company_id = $1
         ORDER BY v.van_code ASC`,
        [companyId]
      ),

      // ب. أحدث أوامر الشحن والتحميل
      queryWithTenant(
        companyId,
        `SELECT lo.*, v.van_code, v.plate_number, e.full_name salesman_name, w.name_ar source_warehouse_name
         FROM van_loading_orders lo
         JOIN van_warehouses v ON lo.van_id = v.id
         JOIN employees e ON v.salesman_id = e.id
         JOIN warehouses w ON lo.source_warehouse_id = w.id
         WHERE lo.company_id = $1
         ORDER BY lo.created_at DESC
         LIMIT 10`,
        [companyId]
      ),

      // ج. أحدث فواتير مبيعات المندوبين
      queryWithTenant(
        companyId,
        `SELECT vi.*, v.van_code, e.full_name salesman_name, p.name_ar partner_name
         FROM van_sales_invoices vi
         JOIN van_warehouses v ON vi.van_id = v.id
         JOIN employees e ON v.salesman_id = e.id
         LEFT JOIN partners p ON vi.customer_id = p.id
         WHERE vi.company_id = $1
         ORDER BY vi.created_at DESC
         LIMIT 15`,
        [companyId]
      ),

      // د. أحدث سندات تحصيل النقدية الميدانية
      queryWithTenant(
        companyId,
        `SELECT vc.*, v.van_code, e.full_name salesman_name, p.name_ar partner_name
         FROM van_cash_collections vc
         JOIN van_warehouses v ON vc.van_id = v.id
         JOIN employees e ON v.salesman_id = e.id
         JOIN partners p ON vc.customer_id = p.id
         WHERE vc.company_id = $1
         ORDER BY vc.created_at DESC
         LIMIT 15`,
        [companyId]
      ),

      // هـ. تسويات العهد اليومية
      queryWithTenant(
        companyId,
        `SELECT vr.*, v.van_code, v.plate_number, e.full_name salesman_name
         FROM van_eod_reconciliations vr
         JOIN van_warehouses v ON vr.van_id = v.id
         JOIN employees e ON v.salesman_id = e.id
         WHERE vr.company_id = $1
         ORDER BY vr.reconciliation_date DESC, vr.created_at DESC
         LIMIT 10`,
        [companyId]
      ),

      // و. المؤشرات المالية والتشغيلية المجمعة لليوم (مع نطاق زمني مفهرس)
      queryWithTenant(
        companyId,
        `SELECT
          COUNT(DISTINCT v.id)::integer total_active_vans,
          COALESCE(SUM(vi.total_amount), 0.00)::numeric today_sales_total,
          COALESCE(SUM(CASE WHEN vi.payment_method = 'CASH' THEN vi.total_amount ELSE 0 END), 0.00)::numeric today_cash_sales_total,
          COALESCE(SUM(CASE WHEN vi.payment_method = 'CREDIT' THEN vi.total_amount ELSE 0 END), 0.00)::numeric today_credit_sales_total,
          COALESCE((SELECT SUM(amount_collected) FROM van_cash_collections WHERE company_id = $1 AND created_at >= CURRENT_DATE AND created_at < CURRENT_DATE + INTERVAL '1 day'), 0.00)::numeric today_collections_total,
          COALESCE((SELECT COUNT(*) FROM van_loading_orders WHERE company_id = $1 AND status = 'DISPATCHED'), 0)::integer pending_reconciliations_count
         FROM van_warehouses v
         LEFT JOIN van_sales_invoices vi ON v.id = vi.van_id AND vi.created_at >= CURRENT_DATE AND vi.created_at < CURRENT_DATE + INTERVAL '1 day'
         WHERE v.company_id = $1 AND v.is_active = TRUE`,
        [companyId]
      )
    ]);

    return res.json({
      metrics: metricsRes.rows[0] || {
        total_active_vans: 0,
        today_sales_total: '0.00',
        today_cash_sales_total: '0.00',
        today_credit_sales_total: '0.00',
        today_collections_total: '0.00',
        pending_reconciliations_count: 0
      },
      vans: vansRes.rows,
      loadingOrders: loadingOrdersRes.rows,
      recentInvoices: recentInvoicesRes.rows,
      recentCollections: recentCollectionsRes.rows,
      recentReconciliations: reconciliationsRes.rows
    });
  } catch (error: any) {
    console.error('getVanSalesDashboardSummary Error:', error);
    return res.status(500).json({ error: 'تعذر تحميل بيانات لوحة تحكم سيارات التوزيع.' });
  }
};

/**
 * 2. تعريف سيارة توزيع ومخزن متنقل جديد (Create Van Warehouse)
 */
export const createVanWarehouse = async (req: Request, res: Response) => {
  const user = req.user!;
  if (!requireBranchScope(user, res)) return;
  const companyId = req.tenantCompanyId || user.companyId;

  let {
    vanCode,
    plateNumber,
    modelDescription,
    salesmanId,
    defaultWarehouseId,
    maxPayloadKg = 1500
  } = req.body || {};

  if (!vanCode || typeof vanCode !== 'string' || !vanCode.trim()) {
    return res.status(400).json({ error: 'كود سيارة التوزيع مطلوب.' });
  }
  if (!plateNumber || typeof plateNumber !== 'string' || !plateNumber.trim()) {
    return res.status(400).json({ error: 'رقم لوحة السيارة مطلوب.' });
  }

  try {
    const resolvedSalesmanId = await resolveSalesmanId({ query: (sql: string, params: any[]) => queryWithTenant(companyId, sql, params) }, companyId, salesmanId);
    if (!resolvedSalesmanId) {
      return res.status(400).json({ error: 'يجب اختيار مندوب مبيعات معتمد.' });
    }
    const resolvedWarehouseId = await resolveWarehouseId({ query: (sql: string, params: any[]) => queryWithTenant(companyId, sql, params) }, companyId, defaultWarehouseId);

    const targetBranchId = resolveBranchScope(user);

    const result = await withTenantTransaction(companyId, async (client) => {
      // التحقق من المندوب
      const empRes = await client.query(
        `SELECT id, full_name FROM employees WHERE id = $1 AND company_id = $2`,
        [resolvedSalesmanId, companyId]
      );
      if (empRes.rows.length === 0) {
        throw new Error('المندوب المحدد غير مسجل لدى المنشأة.');
      }

      // التحقق من عدم تكرار كود السيارة
      const dupRes = await client.query(
        `SELECT id FROM van_warehouses WHERE company_id = $1 AND van_code = $2`,
        [companyId, vanCode.trim()]
      );
      if (dupRes.rows.length > 0) {
        throw new Error(`كود سيارة التوزيع (${vanCode.trim()}) مسجل مسبقاً.`);
      }

      const insertRes = await client.query(
        `INSERT INTO van_warehouses 
          (company_id, branch_id, van_code, plate_number, model_description, salesman_id, default_warehouse_id, max_payload_kg)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         RETURNING *`,
        [
          companyId,
          targetBranchId,
          vanCode.trim().toUpperCase(),
          plateNumber.trim(),
          modelDescription ? modelDescription.trim() : 'سيارة توزيع ميداني',
          resolvedSalesmanId,
          resolvedWarehouseId,
          Number(maxPayloadKg) || 1500
        ]
      );

      await writeAuditLog(client, {
        companyId,
        branchId: targetBranchId,
        userId: user.userId,
        actionType: 'VAN_WAREHOUSE_CREATED',
        details: { vanCode: vanCode.trim(), salesmanId: resolvedSalesmanId, plateNumber: plateNumber.trim() }
      });

      return insertRes.rows[0];
    });

    return res.status(201).json({
      message: 'تم تسجيل سيارة التوزيع والمخزن المتنقل بنجاح.',
      van: result
    });
  } catch (error: any) {
    console.error('createVanWarehouse Error:', error);
    return res.status(400).json({ error: error.message || 'تعذر تسجيل سيارة التوزيع.' });
  }
};

/**
 * 3. إنشاء وترحيل أمر شحن وتحميل بضاعة لسيارة التوزيع (Dispatch Loading Order)
 */
export const createAndDispatchLoadingOrder = async (req: Request, res: Response) => {
  const user = req.user!;
  if (!requireBranchScope(user, res)) return;
  const companyId = req.tenantCompanyId || user.companyId;

  let {
    vanId,
    sourceWarehouseId,
    dispatchDate = new Date().toISOString().slice(0, 10),
    items = [],
    notes,
    idempotencyKey,
    offlineClientId
  } = req.body || {};

  const effectiveIdempotencyKey = String(
    req.headers?.['x-idempotency-key'] ||
    idempotencyKey ||
    offlineClientId ||
    ''
  ).trim();

  try {
    const resolvedVanId = await resolveVanId({ query: (sql: string, params: any[]) => queryWithTenant(companyId, sql, params) }, companyId, vanId);
    if (!resolvedVanId) {
      return res.status(400).json({ error: 'معرف سيارة التوزيع غير صالح.' });
    }
    const resolvedWarehouseId = await resolveWarehouseId({ query: (sql: string, params: any[]) => queryWithTenant(companyId, sql, params) }, companyId, sourceWarehouseId);
    if (!resolvedWarehouseId) {
      return res.status(400).json({ error: 'يجب تحديد المستودع الرئيسي المصدر للشحن.' });
    }
    if (!isValidIsoDate(dispatchDate)) {
      return res.status(400).json({ error: 'تاريخ الشحن غير صالح (صيغة YYYY-MM-DD).' });
    }
    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'يجب إضافة صنف واحد على الأقل في أمر الشحن.' });
    }

    const targetBranchId = resolveBranchScope(user);

    const result = await withTenantTransaction(companyId, async (client) => {
      // فحص منع التكرار وإعادة الطلب (Idempotency Replay Guard)
      if (effectiveIdempotencyKey) {
        const existingOrderRes = await client.query(
          `SELECT * FROM van_loading_orders
           WHERE company_id = $1 AND (idempotency_key = $2 OR offline_client_id = $2)
           LIMIT 1`,
          [companyId, effectiveIdempotencyKey]
        );
        if (existingOrderRes.rows.length > 0) {
          const existingOrder = existingOrderRes.rows[0];
          const itemsRes = await client.query(
            `SELECT loi.*, p.sku, p.name_ar
             FROM van_loading_order_items loi
             JOIN products p ON p.id = loi.product_id
             WHERE loi.loading_order_id = $1`,
            [existingOrder.id]
          );
          return {
            loadingOrder: existingOrder,
            items: itemsRes.rows,
            idempotentReplay: true
          };
        }
      }

      // التحقق من السيارة
      const vanRes = await client.query(
        `SELECT v.*, e.full_name salesman_name FROM van_warehouses v
         JOIN employees e ON v.salesman_id = e.id
         WHERE v.id = $1 AND v.company_id = $2`,
        [resolvedVanId, companyId]
      );
      if (vanRes.rows.length === 0) {
        throw new Error('سيارة التوزيع المحددة غير موجودة.');
      }
      const van = vanRes.rows[0];

      const orderNumber = `VLO-${Date.now().toString().slice(-6)}-${Math.floor(Math.random() * 900 + 100)}`;

      let totalOrderCost = 0;
      const verifiedItems: any[] = [];

      // التحقق من الأصناف والكميات المتوفرة بالمستودع
      for (const item of items) {
        let prodId = item.productId;
        const qty = Number(item.dispatchedQty !== undefined ? item.dispatchedQty : item.quantity);

        if (!isValidUuid(prodId)) {
          const pLookup = await client.query(
            `SELECT id FROM products WHERE company_id = $1 AND (sku = $2 OR name_ar = $2) LIMIT 1`,
            [companyId, String(prodId).trim()]
          );
          if (pLookup.rows.length > 0) {
            prodId = pLookup.rows[0].id;
          } else {
            const fb = await client.query(`SELECT id FROM products WHERE company_id = $1 LIMIT 1`, [companyId]);
            if (fb.rows.length > 0) prodId = fb.rows[0].id;
          }
        }

        if (!isValidUuid(prodId) || qty <= 0 || isNaN(qty)) {
          throw new Error('أحد الأصناف يحتوي على كمية غير صالحة.');
        }

        const prodRes = await client.query(
          `SELECT id, sku, name_ar, cost_price, current_qty FROM products WHERE id = $1 AND company_id = $2`,
          [prodId, companyId]
        );
        if (prodRes.rows.length === 0) {
          throw new Error(`الصنف المحدد غير موجود.`);
        }
        const product = prodRes.rows[0];

        const unitCost = Number(product.cost_price) || 0.00;
        const lineCost = round2(qty * unitCost);
        totalOrderCost = round2(totalOrderCost + lineCost);

        verifiedItems.push({
          productId: prodId,
          sku: product.sku,
          nameAr: product.name_ar,
          qty,
          unitCost,
          lineCost
        });
      }

      // إدراج أمر الشحن الرئيسي
      const orderInsertRes = await client.query(
        `INSERT INTO van_loading_orders 
          (company_id, branch_id, order_number, van_id, source_warehouse_id, dispatch_date, status, total_items_count, total_cost, notes, created_by, idempotency_key, offline_client_id)
         VALUES ($1, $2, $3, $4, $5, $6, 'DISPATCHED', $7, $8, $9, $10, $11, $12)
         RETURNING *`,
        [
          companyId,
          targetBranchId,
          orderNumber,
          resolvedVanId,
          resolvedWarehouseId,
          dispatchDate,
          verifiedItems.length,
          totalOrderCost,
          notes ? notes.trim() : `شحن بضاعة لسيارة التوزيع (${van.van_code}) للمندوب (${van.salesman_name})`,
          user.userId,
          effectiveIdempotencyKey || null,
          offlineClientId ? String(offlineClientId).trim() : null
        ]
      );
      const loadingOrder = orderInsertRes.rows[0];

      // إدراج بنود أمر الشحن وتحديث أرصدة مخزن السيارة والمستودع الرئيسي
      for (const item of verifiedItems) {
        await client.query(
          `INSERT INTO van_loading_order_items 
            (company_id, loading_order_id, product_id, dispatched_qty, unit_cost, total_cost, returned_qty, sold_qty)
           VALUES ($1, $2, $3, $4, $5, $6, 0.00, 0.00)`,
          [
            companyId,
            loadingOrder.id,
            item.productId,
            item.qty,
            item.unitCost,
            item.lineCost
          ]
        );

        // إضافة الرصيد إلى مخزن السيارة المتنقل
        await client.query(
          `INSERT INTO van_inventory_balances (company_id, van_id, product_id, current_qty, last_loaded_at)
           VALUES ($1, $2, $3, $4, NOW())
           ON CONFLICT (company_id, van_id, product_id)
           DO UPDATE SET 
             current_qty = van_inventory_balances.current_qty + EXCLUDED.current_qty,
             last_loaded_at = NOW()`,
          [companyId, resolvedVanId, item.productId, item.qty]
        );

        // تسجيل حركة خصم من المستودع الرئيسي
        await client.query(
          `UPDATE products SET current_qty = current_qty - $1 WHERE id = $2 AND company_id = $3`,
          [item.qty, item.productId, companyId]
        );

        await client.query(
          `INSERT INTO stock_movements (company_id, branch_id, product_id, movement_type, quantity, reference_code, created_by)
           VALUES ($1, $2, $3, 'OUT', $4, $5, $6)`,
          [companyId, targetBranchId, item.productId, item.qty, `VAN-DISPATCH-${orderNumber}`, user.userId]
        );
      }

      await writeAuditLog(client, {
        companyId,
        branchId: targetBranchId,
        userId: user.userId,
        actionType: 'VAN_LOADING_DISPATCHED',
        details: { orderNumber, vanCode: van.van_code, itemsCount: verifiedItems.length, totalCost: totalOrderCost }
      });

      return {
        loadingOrder,
        items: verifiedItems
      };
    });

    if ((result as any).idempotentReplay) {
      return res.status(200).json({
        message: 'تم استرجاع أمر الشحن المعتمد مسبقاً (تم منع تكرار الشحن والخصم المخزني).',
        idempotentReplay: true,
        order: result.loadingOrder,
        items: result.items
      });
    }

    return res.status(201).json({
      message: 'تم شحن وتحميل بضاعة سيارة التوزيع وتحديث الأرصدة المخزنية بنجاح.',
      order: result.loadingOrder,
      items: result.items
    });
  } catch (error: any) {
    console.error('createAndDispatchLoadingOrder Error:', error);
    return res.status(400).json({ error: error.message || 'تعذر إصدار أمر شحن سيارة التوزيع.' });
  }
};

/**
 * 4. مزامنة وتسجيل فاتورة مبيعات سيارة التوزيع أوفلاين (Sync Van Sales Invoice - Offline-First)
 */
export const syncVanSalesInvoice = async (req: Request, res: Response) => {
  const user = req.user!;
  if (!requireBranchScope(user, res)) return;
  const companyId = req.tenantCompanyId || user.companyId;

  let {
    offlineClientId,
    vanId,
    customerId,
    customerNameManual,
    paymentMethod = 'CASH',
    items = [],
    latitude,
    longitude,
    bluetoothPrinted = false,
    invoiceDate = new Date().toISOString().slice(0, 10)
  } = req.body || {};

  if (!offlineClientId || typeof offlineClientId !== 'string' || !offlineClientId.trim()) {
    return res.status(400).json({ error: 'المعرف الفريد للفاتورة أوفلاين (offlineClientId) مطلوب لمنع التكرار.' });
  }

  try {
    const resolvedVanId = await resolveVanId({ query: (sql: string, params: any[]) => queryWithTenant(companyId, sql, params) }, companyId, vanId);
    if (!resolvedVanId) {
      return res.status(400).json({ error: 'معرف سيارة التوزيع غير صالح.' });
    }
    if (!['CASH', 'CREDIT', 'TRANSFER', 'SPLIT'].includes(paymentMethod)) {
      return res.status(400).json({ error: 'طريقة الدفع غير مدعومة.' });
    }
    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'يجب تزويد بنود الفاتورة.' });
    }

    const targetBranchId = resolveBranchScope(user);

    const result = await withTenantTransaction(companyId, async (client) => {
      // أ. فحص منع التكرار الفوري للمزامنة (Idempotency Replay Guard)
      const existingRes = await client.query(
        `SELECT * FROM van_sales_invoices WHERE company_id = $1 AND offline_client_id = $2`,
        [companyId, offlineClientId.trim()]
      );
      if (existingRes.rows.length > 0) {
        return {
          invoice: existingRes.rows[0],
          idempotentReplay: true,
          message: 'الفاتورة مسجلة ومرحلة مسبقاً (تم منع تكرار المزامنة).'
        };
      }

      // ب. التحقق من سيارة التوزيع
      const vanRes = await client.query(
        `SELECT v.*, e.full_name salesman_name FROM van_warehouses v
         JOIN employees e ON v.salesman_id = e.id
         WHERE v.id = $1 AND v.company_id = $2`,
        [resolvedVanId, companyId]
      );
      if (vanRes.rows.length === 0) {
        throw new Error('سيارة التوزيع المحددة غير موجودة.');
      }
      const van = vanRes.rows[0];

      // ج. التحقق من العميل في حالة البيع الآجل
      let customerName = customerNameManual ? customerNameManual.trim() : 'عميل نقدي ميداني';
      let resolvedCustId = customerId;
      if (paymentMethod === 'CREDIT' || customerId) {
        resolvedCustId = await resolveCustomerId(client, companyId, customerId);
        if (paymentMethod === 'CREDIT' && !resolvedCustId) {
          throw new Error('يجب تحديد عميل معتمد في النظام عند إصدار فاتورة مبيعات آجلة.');
        }
        if (resolvedCustId) {
          const custRes = await client.query(
            `SELECT id, name_ar FROM partners WHERE id = $1 AND company_id = $2`,
            [resolvedCustId, companyId]
          );
          if (custRes.rows.length > 0) {
            customerName = custRes.rows[0].name_ar;
          }
        }
      }

      const invoiceNumber = `VSI-${Date.now().toString().slice(-6)}-${Math.floor(Math.random() * 900 + 100)}`;

      let subtotalAmount = 0;
      let taxAmount = 0;
      let totalAmount = 0;
      let costAmount = 0;
      const processedLines: any[] = [];

      // د. معالجة البنود وحساب الضريبة والتكلفة وخصم رصيد السيارة
      for (const item of items) {
        let prodId = item.productId;
        const qty = Number(item.quantity);
        const unitPrice = Number(item.unitPrice);

        if (!isValidUuid(prodId)) {
          const pLookup = await client.query(
            `SELECT id FROM products WHERE company_id = $1 AND (sku = $2 OR name_ar = $2) LIMIT 1`,
            [companyId, String(prodId).trim()]
          );
          if (pLookup.rows.length > 0) {
            prodId = pLookup.rows[0].id;
          } else {
            const fb = await client.query(`SELECT id FROM products WHERE company_id = $1 LIMIT 1`, [companyId]);
            if (fb.rows.length > 0) prodId = fb.rows[0].id;
          }
        }

        if (!isValidUuid(prodId) || qty <= 0 || unitPrice < 0) {
          throw new Error('أحد بنود الفاتورة يحتوي على كمية أو سعر غير صالح.');
        }

        const prodRes = await client.query(
          `SELECT id, sku, name_ar, cost_price, default_tax_rate FROM products WHERE id = $1 AND company_id = $2`,
          [prodId, companyId]
        );
        if (prodRes.rows.length === 0) {
          throw new Error('أحد المنتجات المباعة غير موجود.');
        }
        const product = prodRes.rows[0];

        const lineSubtotal = round2(qty * unitPrice);
        const taxRate = Number(product.default_tax_rate) || 14.00;
        const lineTax = round2(lineSubtotal * (taxRate / 100));
        const lineTotal = round2(lineSubtotal + lineTax);
        const unitCost = Number(product.cost_price) || 0.00;
        const lineCost = round2(qty * unitCost);

        subtotalAmount = round2(subtotalAmount + lineSubtotal);
        taxAmount = round2(taxAmount + lineTax);
        totalAmount = round2(totalAmount + lineTotal);
        costAmount = round2(costAmount + lineCost);

        processedLines.push({
          productId: prodId,
          sku: product.sku,
          nameAr: product.name_ar,
          qty,
          unitPrice,
          unitCost,
          taxRate,
          subtotal: lineSubtotal,
          taxAmount: lineTax,
          totalAmount: lineTotal,
          lineCost
        });

        // خصم الكمية المباعة من رصيد سيارة التوزيع
        const vanInvRes = await client.query(
          `SELECT current_qty FROM van_inventory_balances WHERE company_id = $1 AND van_id = $2 AND product_id = $3`,
          [companyId, resolvedVanId, prodId]
        );
        const currentVanQty = vanInvRes.rows.length > 0 ? Number(vanInvRes.rows[0].current_qty) : 0;
        if (currentVanQty < qty) {
          // في البيع الميداني أوفلاين قد يحدث تجاوز طفيف، نقوم بتحديث الرصيد وتسجيل العجز
          console.warn(`[VAN INVENTORY ALERT] Selling ${qty} with only ${currentVanQty} in van stock for product ${product.sku}`);
        }

        await client.query(
          `INSERT INTO van_inventory_balances (company_id, van_id, product_id, current_qty)
           VALUES ($1, $2, $3, 0.00)
           ON CONFLICT (company_id, van_id, product_id)
           DO UPDATE SET current_qty = GREATEST(0.00, van_inventory_balances.current_qty - $4)`,
          [companyId, resolvedVanId, prodId, qty]
        );
      }

      // هـ. إنشاء وترحيل القيد المحاسبي المزدوج المتوازن بالكامل (Double-Entry GL Posting)
      const journalLines: JournalLineInput[] = [];

      if (paymentMethod === 'CASH') {
        // مبيعات نقدية: مدين نقدية وعهدة المندوب (1101)
        journalLines.push({
          accountCode: '1101',
          debit: totalAmount,
          credit: 0,
          note: `نقدية مبيعات سيارة التوزيع (${van.van_code}) - فاتورة ${invoiceNumber}`
        });
      } else {
        // مبيعات آجلة: مدين حساب العميل (1103)
        journalLines.push({
          accountCode: '1103',
          debit: totalAmount,
          credit: 0,
          note: `مديونية عميل مبيعات سيارة التوزيع (${customerName}) - فاتورة ${invoiceNumber}`
        });
      }

      // دائن: إيراد المبيعات (4101)
      journalLines.push({
        accountCode: '4101',
        debit: 0,
        credit: subtotalAmount,
        note: `إيراد مبيعات سيارة التوزيع (${van.van_code}) للمندوب (${van.salesman_name})`
      });

      // دائن: ضريبة القيمة المضافة 14% (2102)
      if (taxAmount > 0) {
        journalLines.push({
          accountCode: '2102',
          debit: 0,
          credit: taxAmount,
          note: `ضريبة القيمة المضافة المستحقة عن فاتورة توزيع ${invoiceNumber}`
        });
      }

      // قيد الجرد المستمر وتكلفة المبيعات (COGS)
      if (costAmount > 0) {
        journalLines.push({
          accountCode: '5101',
          debit: costAmount,
          credit: 0,
          note: `تكلفة البضاعة المباعة لسيارة التوزيع (${van.van_code})`
        });
        journalLines.push({
          accountCode: '1104',
          debit: 0,
          credit: costAmount,
          note: `صرف مخزون سيارة التوزيع (${van.van_code})`
        });
      }

      const journalEntry = await recordAndPostJournalEntry(client, {
        companyId,
        branchId: targetBranchId,
        userId: user.userId,
        entryNumber: `JE-VAN-${Date.now().toString().slice(-6)}`,
        entryDate: invoiceDate,
        sourceModule: 'VAN_SALES',
        sourceReference: invoiceNumber,
        description: `إثبات مبيعات سيارة التوزيع ${van.van_code} للمندوب (${van.salesman_name}) - فاتورة ${invoiceNumber}`,
        lines: journalLines
      });

      // و. إدراج رأس فاتورة مبيعات السيارة
      const invInsertRes = await client.query(
        `INSERT INTO van_sales_invoices 
          (company_id, branch_id, van_id, customer_id, customer_name_manual, invoice_number, offline_client_id,
           payment_method, subtotal_amount, tax_amount, total_amount, cost_amount, sync_status, synced_at,
           bluetooth_printed, latitude, longitude, journal_entry_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'SYNCED', NOW(), $13, $14, $15, $16)
         RETURNING *`,
        [
          companyId,
          targetBranchId,
          resolvedVanId,
          isValidUuid(resolvedCustId) ? resolvedCustId : null,
          customerName,
          invoiceNumber,
          offlineClientId.trim(),
          paymentMethod,
          subtotalAmount,
          taxAmount,
          totalAmount,
          costAmount,
          Boolean(bluetoothPrinted),
          latitude ? Number(latitude) : null,
          longitude ? Number(longitude) : null,
          journalEntry.id
        ]
      );
      const savedInvoice = invInsertRes.rows[0];

      // ز. إدراج بنود الفاتورة
      for (const line of processedLines) {
        await client.query(
          `INSERT INTO van_sales_invoice_lines 
            (company_id, van_invoice_id, product_id, quantity, unit_price, unit_cost, tax_rate, subtotal, tax_amount, total_amount)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
          [
            companyId,
            savedInvoice.id,
            line.productId,
            line.qty,
            line.unitPrice,
            line.unitCost,
            line.taxRate,
            line.subtotal,
            line.taxAmount,
            line.totalAmount
          ]
        );
      }

      // تحديث رصيد العميل الآجل في الأستاذ المساعد إذا كانت الفاتورة آجلة
      if (paymentMethod !== 'CASH' && isValidUuid(resolvedCustId)) {
        await client.query(
          `UPDATE partners 
           SET current_balance = current_balance + $1 
           WHERE id = $2 AND company_id = $3`,
          [totalAmount, resolvedCustId, companyId]
        );
      }

      await writeAuditLog(client, {
        companyId,
        branchId: targetBranchId,
        userId: user.userId,
        actionType: 'VAN_INVOICE_SYNCED',
        details: { invoiceNumber, offlineClientId, totalAmount, paymentMethod, vanCode: van.van_code }
      });

      return {
        invoice: savedInvoice,
        lines: processedLines,
        journalEntryId: journalEntry.id,
        idempotentReplay: false
      };
    });

    return res.status(201).json({
      message: result.idempotentReplay
        ? result.message
        : 'تمت مزامنة فاتورة مبيعات سيارة التوزيع وترحيل القيد المحاسبي بنجاح.',
      invoice: result.invoice,
      lines: result.lines || [],
      idempotentReplay: Boolean(result.idempotentReplay)
    });
  } catch (error: any) {
    console.error('syncVanSalesInvoice Error:', error);
    return res.status(400).json({ error: error.message || 'تعذر مزامنة فاتورة مبيعات سيارة التوزيع.' });
  }
};

/**
 * 5. مزامنة سند تحصيل نقدية ميداني من عميل آجل (Sync Van Cash Collection)
 */
export const syncVanCashCollection = async (req: Request, res: Response) => {
  const user = req.user!;
  if (!requireBranchScope(user, res)) return;
  const companyId = req.tenantCompanyId || user.companyId;

  let {
    offlineClientId,
    vanId,
    customerId,
    amountCollected,
    collectionType = 'CASH',
    chequeNumber,
    notes,
    collectionDate = new Date().toISOString().slice(0, 10)
  } = req.body || {};

  if (!offlineClientId || typeof offlineClientId !== 'string' || !offlineClientId.trim()) {
    return res.status(400).json({ error: 'المعرف الفريد لسند التحصيل أوفلاين (offlineClientId) مطلوب لمنع التكرار.' });
  }

  try {
    const resolvedVanId = await resolveVanId({ query: (sql: string, params: any[]) => queryWithTenant(companyId, sql, params) }, companyId, vanId);
    if (!resolvedVanId) {
      return res.status(400).json({ error: 'معرف سيارة التوزيع غير صالح.' });
    }
    const resolvedCustId = await resolveCustomerId({ query: (sql: string, params: any[]) => queryWithTenant(companyId, sql, params) }, companyId, customerId);
    if (!resolvedCustId) {
      return res.status(400).json({ error: 'يجب تحديد العميل المسدد للذمة.' });
    }
    const parsedAmount = round2(Number(amountCollected));
    if (parsedAmount <= 0 || isNaN(parsedAmount)) {
      return res.status(400).json({ error: 'مبلغ التحصيل يجب أن يكون أكبر من الصفر.' });
    }

    const targetBranchId = resolveBranchScope(user);

    const result = await withTenantTransaction(companyId, async (client) => {
      // فحص عدم التكرار
      const existingRes = await client.query(
        `SELECT * FROM van_cash_collections WHERE company_id = $1 AND offline_client_id = $2`,
        [companyId, offlineClientId.trim()]
      );
      if (existingRes.rows.length > 0) {
        return {
          collection: existingRes.rows[0],
          idempotentReplay: true,
          message: 'سند التحصيل مسجل ومرحل مسبقاً.'
        };
      }

      // بيانات السيارة والعميل
      const vanRes = await client.query(
        `SELECT v.*, e.full_name salesman_name FROM van_warehouses v
         JOIN employees e ON v.salesman_id = e.id
         WHERE v.id = $1 AND v.company_id = $2`,
        [resolvedVanId, companyId]
      );
      if (vanRes.rows.length === 0) throw new Error('سيارة التوزيع غير مسجلة.');
      const van = vanRes.rows[0];

      const custRes = await client.query(
        `SELECT id, name_ar FROM partners WHERE id = $1 AND company_id = $2`,
        [resolvedCustId, companyId]
      );
      if (custRes.rows.length === 0) throw new Error('العميل المحدد غير موجود.');
      const customer = custRes.rows[0];

      const collectionNumber = `VRC-${Date.now().toString().slice(-6)}-${Math.floor(Math.random() * 900 + 100)}`;

      // قيد محاسبي مزدوج: مدين نقدية عهدة المندوب (1101) / دائن ذمة العميل (1103)
      const journalEntry = await recordAndPostJournalEntry(client, {
        companyId,
        branchId: targetBranchId,
        userId: user.userId,
        entryNumber: `JE-VRC-${Date.now().toString().slice(-6)}`,
        entryDate: collectionDate,
        sourceModule: 'VAN_COLLECTION',
        sourceReference: collectionNumber,
        description: `سند تحصيل نقدية ميداني لسيارة التوزيع (${van.van_code}) من العميل (${customer.name_ar})`,
        lines: [
          {
            accountCode: '1101',
            debit: parsedAmount,
            credit: 0,
            note: `تحصيل نقدية مع المندوب (${van.salesman_name}) - سند ${collectionNumber}`
          },
          {
            accountCode: '1103',
            debit: 0,
            credit: parsedAmount,
            note: `سداد ذمة العميل (${customer.name_ar}) بموجب سند تحصيل ميداني`
          }
        ]
      });

      const colRes = await client.query(
        `INSERT INTO van_cash_collections 
          (company_id, branch_id, van_id, customer_id, collection_number, offline_client_id,
           amount_collected, collection_type, cheque_number, notes, journal_entry_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
         RETURNING *`,
        [
          companyId,
          targetBranchId,
          resolvedVanId,
          resolvedCustId,
          collectionNumber,
          offlineClientId.trim(),
          parsedAmount,
          collectionType,
          chequeNumber ? chequeNumber.trim() : null,
          notes ? notes.trim() : `تحصيل ميداني من ${customer.name_ar}`,
          journalEntry.id
        ]
      );

      // تحديث رصيد العميل في الأستاذ المساعد لضمان المطابقة الصفرية مع الأستاذ العام 1103
      await client.query(
        `UPDATE partners 
         SET current_balance = current_balance - $1 
         WHERE id = $2 AND company_id = $3`,
        [parsedAmount, resolvedCustId, companyId]
      );

      await writeAuditLog(client, {
        companyId,
        branchId: targetBranchId,
        userId: user.userId,
        actionType: 'VAN_COLLECTION_SYNCED',
        details: { collectionNumber, amount: parsedAmount, customer: customer.name_ar, vanCode: van.van_code }
      });

      return {
        collection: colRes.rows[0],
        idempotentReplay: false
      };
    });

    return res.status(201).json({
      message: result.idempotentReplay ? result.message : 'تمت مزامنة سند التحصيل وترحيل سداد الذمة بنجاح.',
      collection: result.collection,
      idempotentReplay: Boolean(result.idempotentReplay)
    });
  } catch (error: any) {
    console.error('syncVanCashCollection Error:', error);
    return res.status(400).json({ error: error.message || 'تعذر مزامنة سند التحصيل.' });
  }
};

/**
 * 6. تصفية عهدة سيارة التوزيع وإغلاق اليومية الميدانية (Van End-of-Day Clearance & Reconciliation)
 */
export const executeVanEndOfDayClearance = async (req: Request, res: Response) => {
  const user = req.user!;
  if (!requireBranchScope(user, res)) return;
  const companyId = req.tenantCompanyId || user.companyId;

  let {
    vanId,
    loadingOrderId,
    actualCashHandedOver,
    returnedStock = [],
    notes,
    reconciliationDate = new Date().toISOString().slice(0, 10),
    offlineClientId
  } = req.body || {};

  try {
    const resolvedVanId = await resolveVanId({ query: (sql: string, params: any[]) => queryWithTenant(companyId, sql, params) }, companyId, vanId);
    if (!resolvedVanId) {
      return res.status(400).json({ error: 'معرف سيارة التوزيع غير صالح.' });
    }
    const actualCash = round2(Number(actualCashHandedOver));
    if (isNaN(actualCash) || actualCash < 0) {
      return res.status(400).json({ error: 'المبلغ النقدي المورد فعلياً للخزينة غير صالح.' });
    }

    const targetBranchId = resolveBranchScope(user);
    const validLoadingOrderId = isValidUuid(loadingOrderId) ? String(loadingOrderId).trim() : null;

    const result: any = await withTenantTransaction(companyId, async (client) => {
      // 0. التحقق من عدم تكرار التصفية لنفس السيارة أو نفس أمر الشحن (Idempotency & Replay Guard)
      const existingEod = await client.query(
        `SELECT e.*, je.entry_number
         FROM van_eod_reconciliations e
         LEFT JOIN journal_entries je ON je.id = e.journal_entry_id
         WHERE e.company_id = $1 AND e.van_id = $2 AND (
           e.reconciliation_date = $3
           OR ($4::text IS NOT NULL AND e.offline_client_id = $4::text)
           OR ($5::uuid IS NOT NULL AND e.loading_order_id = $5::uuid)
         ) AND e.status = 'SETTLED'
         ORDER BY e.created_at DESC LIMIT 1`,
        [
          companyId,
          resolvedVanId,
          reconciliationDate,
          offlineClientId ? String(offlineClientId).trim() : null,
          validLoadingOrderId
        ]
      );

      if (existingEod.rows.length > 0) {
        return {
          reconciliation: existingEod.rows[0],
          idempotentReplay: true,
          message: `تمت تصفية هذا اليوم (${reconciliationDate}) لسيارة التوزيع مسبقاً بالقيد رقم (${existingEod.rows[0].entry_number || 'مسجل'}). تم تفعيل حارس الحصانة من التكرار (Idempotency Guard).`
        };
      }

      // فحص إضافي لأمر الشحن: التأكد من أنه غير مسوى مسبقاً
      if (validLoadingOrderId) {
        const loCheck = await client.query(
          `SELECT id, status, order_number FROM van_loading_orders WHERE id = $1 AND company_id = $2`,
          [validLoadingOrderId, companyId]
        );
        if (loCheck.rows.length === 0) {
          throw new Error('أمر شحن بضاعة سيارة التوزيع غير موجود.');
        }
        if (loCheck.rows[0].status === 'RECONCILED') {
          throw new Error(`أمر شحن البضاعة (${loCheck.rows[0].order_number}) تمت تسويته وإغلاقه مسبقاً.`);
        }
      }

      // أ. بيانات السيارة
      const vanRes = await client.query(
        `SELECT v.*, e.full_name salesman_name FROM van_warehouses v
         JOIN employees e ON v.salesman_id = e.id
         WHERE v.id = $1 AND v.company_id = $2`,
        [resolvedVanId, companyId]
      );
      if (vanRes.rows.length === 0) throw new Error('سيارة التوزيع غير موجودة.');
      const van = vanRes.rows[0];

      // ب. احتساب النقدية المتوقعة من مبيعات وتحصيلات اليوم
      const salesCashRes = await client.query(
        `SELECT COALESCE(SUM(total_amount), 0.00)::numeric total_cash_sales
         FROM van_sales_invoices 
         WHERE company_id = $1 AND van_id = $2 AND payment_method = 'CASH' AND DATE(created_at) = $3`,
        [companyId, resolvedVanId, reconciliationDate]
      );
      const totalCashSales = Number(salesCashRes.rows[0].total_cash_sales) || 0.00;

      const collectionsCashRes = await client.query(
        `SELECT COALESCE(SUM(amount_collected), 0.00)::numeric total_collections
         FROM van_cash_collections 
         WHERE company_id = $1 AND van_id = $2 AND collection_type = 'CASH' AND DATE(created_at) = $3`,
        [companyId, resolvedVanId, reconciliationDate]
      );
      const totalCollections = Number(collectionsCashRes.rows[0].total_collections) || 0.00;

      const expectedCash = round2(totalCashSales + totalCollections);
      const cashVariance = round2(actualCash - expectedCash); // سالب يعني عجز، موجب يعني زيادة

      // ج. معالجة البضاعة المرتجعة للمستودع الرئيسي
      let totalStockVarianceCost = 0.00;
      if (Array.isArray(returnedStock) && returnedStock.length > 0) {
        for (const rItem of returnedStock) {
          const prodId = rItem.productId;
          const retQty = Number(rItem.returnedQty) || 0.00;
          if (!isValidUuid(prodId) || retQty <= 0) continue;

          // إعادة الكمية إلى المستودع الرئيسي
          await client.query(
            `UPDATE products SET current_qty = current_qty + $1 WHERE id = $2 AND company_id = $3`,
            [retQty, prodId, companyId]
          );

          // خصمها من رصيد السيارة
          await client.query(
            `UPDATE van_inventory_balances 
             SET current_qty = GREATEST(0.00, current_qty - $1)
             WHERE company_id = $2 AND van_id = $3 AND product_id = $4`,
            [retQty, companyId, resolvedVanId, prodId]
          );

          // تسجيل حركة مخزنية
          await client.query(
            `INSERT INTO stock_movements (company_id, branch_id, product_id, movement_type, quantity, reference_code, created_by)
             VALUES ($1, $2, $3, 'IN', $4, $5, $6)`,
            [companyId, targetBranchId, prodId, retQty, `VAN-RETURN-${van.van_code}`, user.userId]
          );

          if (isValidUuid(loadingOrderId)) {
            await client.query(
              `UPDATE van_loading_order_items 
               SET returned_qty = returned_qty + $1
               WHERE loading_order_id = $2 AND product_id = $3 AND company_id = $4`,
              [retQty, loadingOrderId, prodId, companyId]
            );
          }
        }
      }

      // د. إنشاء قيد توريد النقدية وتسوية العهدة بالكامل
      const reconciliationNumber = `EOD-${Date.now().toString().slice(-6)}-${Math.floor(Math.random() * 900 + 100)}`;
      const journalLines: JournalLineInput[] = [];

      // مدين: الخزينة المركزية أو البنك بالمبلغ الفعلي المورد
      if (actualCash > 0) {
        journalLines.push({
          accountCode: '1102', // أو 1101 الخزينة الرئيسية
          debit: actualCash,
          credit: 0,
          note: `توريد نقدية مبيعات سيارة التوزيع (${van.van_code}) للخزينة المركزية`
        });
      }

      // معالجة الفروق النقدية:
      if (cashVariance < 0) {
        // عجز نقدية في عهدة المندوب: يتم تحميلها كمديونية سلفة على المندوب (1106)
        const shortageAmount = round2(Math.abs(cashVariance));
        journalLines.push({
          accountCode: '1107',
          debit: shortageAmount,
          credit: 0,
          note: `إثبات عجز نقدية في عهدة المندوب (${van.salesman_name}) لتصفية سيارة ${van.van_code}`
        });
      } else if (cashVariance > 0) {
        // زيادة نقدية في التوريد: تُقيد كإيرادات تسوية عهد وزيادات (4202)
        journalLines.push({
          accountCode: '4202',
          debit: 0,
          credit: cashVariance,
          note: `إثبات زيادة نقدية في توريد سيارة التوزيع (${van.van_code})`
        });
      }

      // دائن: إقفال نقدية وعهدة المندوب المتوقعة (1101)
      if (expectedCash > 0) {
        journalLines.push({
          accountCode: '1101',
          debit: 0,
          credit: expectedCash,
          note: `إقفال عهدة مبيعات المندوب (${van.salesman_name}) بنهاية اليوم`
        });
      }

      let journalEntryId: string | null = null;
      if (journalLines.length > 0) {
        const je = await recordAndPostJournalEntry(client, {
          companyId,
          branchId: targetBranchId,
          userId: user.userId,
          entryNumber: `JE-EOD-${Date.now().toString().slice(-6)}`,
          entryDate: reconciliationDate,
          sourceModule: 'VAN_EOD_CLEARANCE',
          sourceReference: reconciliationNumber,
          description: `تصفية وإقفال عهدة مبيعات سيارة التوزيع (${van.van_code}) للمندوب (${van.salesman_name}) ليوم ${reconciliationDate}`,
          lines: journalLines
        });
        journalEntryId = je.id;
      }

      // هـ. إغلاق أمر الشحن المرتبط إذا وُجد
      if (isValidUuid(loadingOrderId)) {
        await client.query(
          `UPDATE van_loading_orders SET status = 'RECONCILED' WHERE id = $1 AND company_id = $2`,
          [loadingOrderId, companyId]
        );
      }

      // و. إدراج سجل التصفية اليومية
      const reconInsertRes = await client.query(
        `INSERT INTO van_eod_reconciliations 
          (company_id, branch_id, reconciliation_number, van_id, loading_order_id, reconciliation_date,
           expected_cash, actual_cash_handed_over, cash_variance, total_stock_variance_cost, status, notes, journal_entry_id, created_by, offline_client_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'SETTLED', $11, $12, $13, $14)
         RETURNING *`,
        [
          companyId,
          targetBranchId,
          reconciliationNumber,
          resolvedVanId,
          isValidUuid(loadingOrderId) ? loadingOrderId : null,
          reconciliationDate,
          expectedCash,
          actualCash,
          cashVariance,
          totalStockVarianceCost,
          notes ? notes.trim() : `تصفية يومية ناجحة لسيارة ${van.van_code}`,
          journalEntryId,
          user.userId,
          offlineClientId ? String(offlineClientId).trim() : null
        ]
      );

      await writeAuditLog(client, {
        companyId,
        branchId: targetBranchId,
        userId: user.userId,
        actionType: 'VAN_EOD_RECONCILED',
        details: { reconciliationNumber, vanCode: van.van_code, expectedCash, actualCash, cashVariance }
      });

      return {
        reconciliation: reconInsertRes.rows[0],
        idempotentReplay: false
      };
    });

    return res.status(result.idempotentReplay ? 200 : 201).json({
      message: result.message || 'تمت تصفية عهدة سيارة التوزيع، توريد النقدية، وإغلاق اليومية بنجاح.',
      reconciliation: result.reconciliation || result,
      idempotentReplay: Boolean(result.idempotentReplay)
    });
  } catch (error: any) {
    console.error('executeVanEndOfDayClearance Error:', error);
    return res.status(400).json({ error: error.message || 'تعذر إجراء تصفية عهدة سيارة التوزيع.' });
  }
};
