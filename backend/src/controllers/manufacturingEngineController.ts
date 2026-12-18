import { Request, Response } from 'express';
import { queryWithTenant, withTenantTransaction, writeAuditLog } from '../config/db';
import { recordAndPostJournalEntry, round2 } from '../services/ledgerService';

/**
 * استعراض قوائم وشجرة المواد (BOM Recipes) مجمعة حسب الصنف التام الصنع
 */
export const listEnterpriseBoms = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;

  try {
    const bomRes = await queryWithTenant(
      companyId,
      `SELECT 
        b.id AS "bomItemId",
        b.finished_product_id AS "finishedProductId",
        fp.sku AS "finishedSku",
        fp.name_ar AS "finishedName",
        fp.cost_price AS "finishedCostPrice",
        fp.selling_price AS "finishedSalePrice",
        fp.current_qty AS "finishedStock",
        b.component_product_id AS "componentProductId",
        cp.sku AS "componentSku",
        cp.name_ar AS "componentName",
        cp.cost_price AS "componentUnitCost",
        cp.current_qty AS "componentStock",
        b.qty_per_unit AS "qtyPerUnit",
        b.scrap_pct AS "scrapPct",
        b.routing_stage AS "routingStage",
        COALESCE(b.unit_of_measure, 'UNIT') AS "unitOfMeasure",
        COALESCE(b.notes, '') AS "notes",
        b.created_at AS "createdAt",
        ROUND((b.qty_per_unit * (1 + b.scrap_pct / 100) * cp.cost_price)::numeric, 2) AS "estimatedLineCost"
       FROM manufacturing_bom_items b
       JOIN products fp ON fp.id = b.finished_product_id
       JOIN products cp ON cp.id = b.component_product_id
       WHERE b.company_id = $1
       ORDER BY fp.name_ar, b.created_at ASC`,
      [companyId]
    );

    // تجميع المكونات لكل منتج تام لحساب تكلفة الوحدة المعيارية
    const groupedMap = new Map<string, any>();

    for (const row of bomRes.rows) {
      if (!groupedMap.has(row.finishedProductId)) {
        groupedMap.set(row.finishedProductId, {
          finishedProductId: row.finishedProductId,
          finishedSku: row.finishedSku,
          finishedName: row.finishedName,
          finishedCostPrice: Number(row.finishedCostPrice || 0),
          finishedSalePrice: Number(row.finishedSalePrice || 0),
          finishedStock: Number(row.finishedStock || 0),
          totalEstimatedMaterialCost: 0,
          componentsCount: 0,
          components: []
        });
      }

      const grp = groupedMap.get(row.finishedProductId);
      const lineCost = Number(row.estimatedLineCost || 0);
      grp.totalEstimatedMaterialCost = round2(grp.totalEstimatedMaterialCost + lineCost);
      grp.componentsCount += 1;
      grp.components.push({
        bomItemId: row.bomItemId,
        componentProductId: row.componentProductId,
        componentSku: row.componentSku,
        componentName: row.componentName,
        componentUnitCost: Number(row.componentUnitCost || 0),
        componentStock: Number(row.componentStock || 0),
        qtyPerUnit: Number(row.qtyPerUnit || 1),
        scrapPct: Number(row.scrapPct || 0),
        routingStage: row.routingStage,
        unitOfMeasure: row.unitOfMeasure,
        notes: row.notes,
        estimatedLineCost: lineCost
      });
    }

    res.json({
      boms: Array.from(groupedMap.values()),
      rawItems: bomRes.rows
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message, message: err.message });
  }
};

/**
 * إضافة أو تحديث مكون داخل شجرة المواد (BOM Item)
 */
export const upsertEnterpriseBomItem = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const {
    finishedProductId,
    componentProductId,
    qtyPerUnit = 1,
    scrapPct = 0,
    routingStage = 'STAGE_1_PREPARATION',
    unitOfMeasure = 'UNIT',
    notes = ''
  } = req.body;

  if (!finishedProductId || !componentProductId) {
    return res.status(400).json({
      error: 'يجب تحديد المنتج التام المستهدف (finishedProductId) والمادة الخام المكونة (componentProductId).'
    });
  }

  if (finishedProductId === componentProductId) {
    return res.status(400).json({
      error: 'لا يمكن أن يكون المنتج التام مكوناً لنفسه (دائرية شجرة المواد Circular BOM مرفوضة).'
    });
  }

  const numQty = round2(Number(qtyPerUnit));
  const numScrap = round2(Number(scrapPct));

  if (numQty <= 0) {
    return res.status(400).json({ error: 'الكمية المطلوبة للوحدة (qtyPerUnit) يجب أن تكون أكبر من صفر.' });
  }

  if (numScrap < 0 || numScrap >= 100) {
    return res.status(400).json({ error: 'نسبة الهالك المعياري (scrapPct) يجب أن تكون بين 0% و99.99%.' });
  }

  try {
    const item = await withTenantTransaction(companyId, async (client) => {
      // التحقق من وجود المنتجين
      const [finProd, compProd] = await Promise.all([
        client.query(`SELECT id, sku, name_ar FROM products WHERE id = $1 AND company_id = $2`, [finishedProductId, companyId]),
        client.query(`SELECT id, sku, name_ar, cost_price FROM products WHERE id = $1 AND company_id = $2`, [componentProductId, companyId])
      ]);

      if (finProd.rowCount === 0) {
        throw new Error('FINISHED_PRODUCT_NOT_FOUND: المنتج التام غير موجود.');
      }
      if (compProd.rowCount === 0) {
        throw new Error('COMPONENT_PRODUCT_NOT_FOUND: المادة الخام غير موجودة.');
      }

      const ins = await client.query(
        `INSERT INTO manufacturing_bom_items
         (company_id, finished_product_id, component_product_id, qty_per_unit, scrap_pct, routing_stage, unit_of_measure, notes)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (company_id, finished_product_id, component_product_id)
         DO UPDATE SET 
           qty_per_unit = EXCLUDED.qty_per_unit,
           scrap_pct = EXCLUDED.scrap_pct,
           routing_stage = EXCLUDED.routing_stage,
           unit_of_measure = EXCLUDED.unit_of_measure,
           notes = EXCLUDED.notes
         RETURNING *`,
        [companyId, finishedProductId, componentProductId, numQty, numScrap, routingStage, unitOfMeasure, notes]
      );

      await writeAuditLog(client, {
        companyId,
        branchId: user.branchId,
        userId: user.userId,
        userName: user.fullName || 'مسؤول الإنتاج',
        roleName: user.roleCode,
        actionType: 'UPSERT_BOM_ITEM',
        moduleName: 'إدارة التصنيع وشجرة المواد BOM',
        entityReference: finProd.rows[0].sku,
        details: `تحديث مكون (${compProd.rows[0].name_ar}) بالكمية ${numQty} وهالك ${numScrap}% للمنتج (${finProd.rows[0].name_ar})`
      });

      return {
        ...ins.rows[0],
        finishedSku: finProd.rows[0].sku,
        finishedName: finProd.rows[0].name_ar,
        componentSku: compProd.rows[0].sku,
        componentName: compProd.rows[0].name_ar,
        componentCostPrice: Number(compProd.rows[0].cost_price || 0)
      };
    });

    res.status(201).json({
      message: 'تم حفظ وتحديث مكون شجرة المواد بنجاح',
      bomItem: item
    });
  } catch (err: any) {
    res.status(400).json({ error: err.message, message: err.message });
  }
};

/**
 * حذف مكون من شجرة المواد
 */
export const deleteEnterpriseBomItem = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const { id } = req.params;

  try {
    const delRes = await queryWithTenant(
      companyId,
      `DELETE FROM manufacturing_bom_items WHERE id = $1 AND company_id = $2 RETURNING id`,
      [id, companyId]
    );

    if (delRes.rowCount === 0) {
      return res.status(404).json({ error: 'مكون شجرة المواد غير موجود أو تم حذفه مسبقاً.' });
    }

    res.json({ message: 'تم حذف مكون شجرة المواد بنجاح', deletedId: id });
  } catch (err: any) {
    res.status(500).json({ error: err.message, message: err.message });
  }
};

/**
 * استعراض أوامر التشغيل والإنتاج (Work Orders) مع خيارات الفرز
 */
export const listEnterpriseWorkOrders = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const { status, finishedProductId, costCenterId } = req.query;

  try {
    let query = `
      SELECT 
        wo.id,
        wo.company_id AS "companyId",
        wo.branch_id AS "branchId",
        wo.work_order_number AS "workOrderNumber",
        wo.finished_product_id AS "finishedProductId",
        wo.cost_center_id AS "costCenterId",
        wo.routing_stage AS "routingStage",
        wo.bom_summary AS "bomSummary",
        wo.qty_planned AS "qtyPlanned",
        wo.scrap_qty AS "scrapQty",
        wo.unit_manufacturing_cost AS "unitManufacturingCost",
        wo.direct_labor_cost AS "directLaborCost",
        wo.overhead_cost AS "overheadCost",
        wo.total_cost AS "totalCost",
        wo.status,
        wo.start_date AS "startDate",
        wo.due_date AS "dueDate",
        wo.actual_completion_date AS "actualCompletionDate",
        wo.journal_entry_id AS "journalEntryId",
        wo.notes,
        wo.created_at AS "createdAt",
        fp.sku AS "finishedSku",
        fp.name_ar AS "finishedName",
        cc.code AS "costCenterCode",
        cc.name_ar AS "costCenterName",
        je.entry_number AS "journalEntryNumber"
      FROM manufacturing_work_orders wo
      LEFT JOIN products fp ON fp.id = wo.finished_product_id
      LEFT JOIN cost_centers cc ON cc.id = wo.cost_center_id
      LEFT JOIN journal_entries je ON je.id = wo.journal_entry_id
      WHERE wo.company_id = $1
    `;
    const params: any[] = [companyId];

    if (status) {
      params.push(status);
      query += ` AND wo.status = $${params.length}`;
    }
    if (finishedProductId) {
      params.push(finishedProductId);
      query += ` AND wo.finished_product_id = $${params.length}`;
    }
    if (costCenterId) {
      params.push(costCenterId);
      query += ` AND wo.cost_center_id = $${params.length}`;
    }

    query += ` ORDER BY wo.created_at DESC`;

    const resWOs = await queryWithTenant(companyId, query, params);
    res.json({ workOrders: resWOs.rows });
  } catch (err: any) {
    res.status(500).json({ error: err.message, message: err.message });
  }
};

/**
 * إصدار أمر تشغيل وإنتاج جديد (Create Work Order)
 */
export const createEnterpriseWorkOrder = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const {
    finishedProductId,
    workOrderNumber,
    qtyPlanned = 1,
    costCenterId,
    routingStage = 'STAGE_ASSEMBLY_QC',
    bomSummary = '',
    startDate = new Date().toISOString().slice(0, 10),
    dueDate,
    directLaborCost = 0,
    overheadCost = 0,
    notes = ''
  } = req.body;

  const targetQty = round2(Number(qtyPlanned));
  if (targetQty <= 0) {
    return res.status(400).json({ error: 'الكمية المخطط إنتاجها (qtyPlanned) يجب أن تكون أكبر من صفر.' });
  }

  try {
    const wo = await withTenantTransaction(companyId, async (client) => {
      let finProdName = 'منتج تصنيعي';
      let finProdSku = '';

      if (finishedProductId) {
        const pRes = await client.query(
          `SELECT id, sku, name_ar FROM products WHERE id = $1 AND company_id = $2`,
          [finishedProductId, companyId]
        );
        if (pRes.rowCount === 0) {
          throw new Error('FINISHED_PRODUCT_NOT_FOUND: الصنف التام المراد تصنيعه غير مسجل بالنظام.');
        }
        finProdName = pRes.rows[0].name_ar;
        finProdSku = pRes.rows[0].sku;
      }

      const finalWoNumber =
        workOrderNumber && workOrderNumber.trim()
          ? workOrderNumber.trim()
          : `WO-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${Math.floor(1000 + Math.random() * 9000)}`;

      // التحقق من عدم تكرار كود أمر التشغيل لنفس الشركة
      const dup = await client.query(
        `SELECT id FROM manufacturing_work_orders WHERE company_id = $1 AND work_order_number = $2`,
        [companyId, finalWoNumber]
      );
      if (dup.rowCount && dup.rowCount > 0) {
        throw new Error(`DUPLICATE_WORK_ORDER_CODE: كود أمر التشغيل (${finalWoNumber}) مسجل مسبقاً.`);
      }

      // حساب ملخص شجرة المواد التلقائي إذا لم يتم تمريره
      let resolvedBomSummary = bomSummary;
      if (!resolvedBomSummary && finishedProductId) {
        const bRes = await client.query(
          `SELECT cp.name_ar, b.qty_per_unit
           FROM manufacturing_bom_items b
           JOIN products cp ON cp.id = b.component_product_id
           WHERE b.company_id = $1 AND b.finished_product_id = $2`,
          [companyId, finishedProductId]
        );
        if (bRes.rowCount && bRes.rowCount > 0) {
          resolvedBomSummary = bRes.rows.map((r: any) => `${r.name_ar} (×${r.qty_per_unit})`).join(' + ');
        } else {
          resolvedBomSummary = 'مكونات تصنيع قياسية';
        }
      }

      const ins = await client.query(
        `INSERT INTO manufacturing_work_orders
         (company_id, branch_id, work_order_number, finished_product_id, cost_center_id, routing_stage, bom_summary,
          qty_planned, scrap_qty, unit_manufacturing_cost, direct_labor_cost, overhead_cost, total_cost,
          status, start_date, due_date, created_by, notes)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 0, 0, $9, $10, 0, 'IN_PROGRESS', $11, $12, $13, $14)
         RETURNING *`,
        [
          companyId,
          user.branchId,
          finalWoNumber,
          finishedProductId || null,
          costCenterId || null,
          routingStage,
          resolvedBomSummary || 'قائمة مواد معيارية',
          targetQty,
          round2(Number(directLaborCost || 0)),
          round2(Number(overheadCost || 0)),
          startDate,
          dueDate || null,
          user.userId,
          notes
        ]
      );

      await writeAuditLog(client, {
        companyId,
        branchId: user.branchId,
        userId: user.userId,
        userName: user.fullName || 'مسؤول الإنتاج',
        roleName: user.roleCode,
        actionType: 'CREATE_WORK_ORDER',
        moduleName: 'إدارة أوامر التشغيل والإنتاج',
        entityReference: finalWoNumber,
        details: `إصدار أمر تشغيل (${finalWoNumber}) لإنتاج ${targetQty} وحدة من (${finProdName} - ${finProdSku})`
      });

      return {
        ...ins.rows[0],
        finishedProductName: finProdName,
        finishedProductSku: finProdSku
      };
    });

    res.status(201).json({
      message: 'تم إصدار أمر التشغيل والإنتاج بنجاح وبدء دورة التصنيع',
      workOrder: wo
    });
  } catch (err: any) {
    res.status(400).json({ error: err.message, message: err.message });
  }
};

/**
 * إلغاء أمر تشغيل (فقط إن كان قيد التشغيل ولم يتم تنفيذه)
 */
export const cancelEnterpriseWorkOrder = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const { id } = req.params;

  try {
    const result = await withTenantTransaction(companyId, async (client) => {
      const woRes = await client.query(
        `SELECT id, work_order_number, status FROM manufacturing_work_orders WHERE id = $1 AND company_id = $2 FOR UPDATE`,
        [id, companyId]
      );

      if (woRes.rowCount === 0) {
        throw new Error('WORK_ORDER_NOT_FOUND: أمر التشغيل غير موجود.');
      }

      const wo = woRes.rows[0];
      if (wo.status === 'COMPLETED') {
        throw new Error('ALREADY_COMPLETED: لا يمكن إلغاء أمر تشغيل مكتمل تم ترحيل تكاليفه ومخزونه.');
      }

      await client.query(
        `UPDATE manufacturing_work_orders SET status = 'CANCELLED' WHERE id = $1 AND company_id = $2`,
        [id, companyId]
      );

      await writeAuditLog(client, {
        companyId,
        branchId: user.branchId,
        userId: user.userId,
        userName: user.fullName || 'مسؤول الإنتاج',
        roleName: user.roleCode,
        actionType: 'CANCEL_WORK_ORDER',
        moduleName: 'إدارة أوامر التشغيل والإنتاج',
        entityReference: wo.work_order_number,
        details: `إلغاء أمر التشغيل (${wo.work_order_number})`
      });

      return wo;
    });

    res.json({ message: 'تم إلغاء أمر التشغيل بنجاح', workOrder: result });
  } catch (err: any) {
    res.status(400).json({ error: err.message, message: err.message });
  }
};

/**
 * المحرك المحاسبي والصناعي المتكامل: إتمام أمر التشغيل والسحب الآلي للمواد (Backflushing) وترحيل قيد التكلفة
 * Parity كامل مع Onyx IX:
 * 1. فحص كفاية رصيد المواد الخام قبل السحب لمنع الرصيد السالب.
 * 2. احتساب الهالك المعياري أو الفعلي وفصله في قيد اليومية.
 * 3. تحميل أجور العمالة المباشرة والمصروفات الصناعية غير المباشرة.
 * 4. توليد قيد اليومية المتوازن بالكامل (Debit 1104, 5103 = Credit 5101, 5102, 5103).
 */
export const executeWorkOrderBackflushAndCosting = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;

  const {
    workOrderId,
    workOrderCode,
    productId,
    qtyProduced,
    scrapQty = 0,
    unitCost = 0,
    directLaborCost = 0,
    overheadCost = 0,
    routingStage = 'STAGE_FINAL_ASSEMBLY_QC',
    bomSummary = '',
    bomComponents = []
  } = req.body;

  try {
    const result = await withTenantTransaction(companyId, async (client) => {
      let existingWo: any = null;

      // 1. استرجاع أمر التشغيل الحالي والتحقق من حالته
      if (workOrderId) {
        const woRes = await client.query(
          `SELECT * FROM manufacturing_work_orders WHERE id = $1 AND company_id = $2 FOR UPDATE`,
          [workOrderId, companyId]
        );
        if (woRes.rowCount && woRes.rowCount > 0) {
          existingWo = woRes.rows[0];
        }
      } else if (workOrderCode) {
        const woRes = await client.query(
          `SELECT * FROM manufacturing_work_orders WHERE work_order_number = $1 AND company_id = $2 FOR UPDATE`,
          [workOrderCode, companyId]
        );
        if (woRes.rowCount && woRes.rowCount > 0) {
          existingWo = woRes.rows[0];
        }
      }

      if (existingWo && existingWo.status === 'COMPLETED') {
        throw new Error('ALREADY_COMPLETED: أمر التشغيل هذا مكتمل ومورّد مسبقاً ولا يمكن تنفيذه مرتين.');
      }

      const finalWoNumber = existingWo ? existingWo.work_order_number : (workOrderCode || `WO-${Date.now().toString().slice(-6)}`);
      const targetProductId = productId || existingWo?.finished_product_id;
      const goodQty = round2(Number(qtyProduced !== undefined ? qtyProduced : (existingWo?.qty_planned || 1)));
      const wastedQty = round2(Number(scrapQty || 0));
      const laborCost = round2(Number(directLaborCost || existingWo?.direct_labor_cost || 0));
      const mfgOverheadCost = round2(Number(overheadCost || existingWo?.overhead_cost || 0));

      if (goodQty <= 0) {
        throw new Error('INVALID_QTY: كمية الإنتاج التام (qtyProduced) يجب أن تكون أكبر من صفر.');
      }

      // 2. تجميع مكونات الـ BOM المطلوب سحبها
      let componentsToBackflush: Array<{ componentProductId: string; qtyPerUnit: number; scrapPct: number }> =
        Array.isArray(bomComponents) && bomComponents.length > 0 ? bomComponents : [];

      if (componentsToBackflush.length === 0 && targetProductId) {
        const dbBomRes = await client.query(
          `SELECT component_product_id AS "componentProductId", qty_per_unit AS "qtyPerUnit", scrap_pct AS "scrapPct"
           FROM manufacturing_bom_items
           WHERE company_id = $1 AND finished_product_id = $2`,
          [companyId, targetProductId]
        );
        componentsToBackflush = dbBomRes.rows;
      }

      // 3. السحب الآلي للمواد الخام (Backflushing) وفحص كفاية الأرصدة
      let backflushedRawMaterialCost = 0;
      const backflushedItems: any[] = [];

      for (const comp of componentsToBackflush) {
        const baseReqQty = (goodQty + wastedQty) * Number(comp.qtyPerUnit || 1);
        const scrapMultiplier = 1 + Number(comp.scrapPct || 0) / 100;
        const totalComponentQty = round2(baseReqQty * scrapMultiplier);

        if (totalComponentQty <= 0) continue;

        const compProdRes = await client.query(
          `SELECT id, sku, name_ar, current_qty, cost_price
           FROM products WHERE id = $1 AND company_id = $2 FOR UPDATE`,
          [comp.componentProductId, companyId]
        );
        const compProd = compProdRes.rows[0];
        if (!compProd) {
          throw new Error(`BOM_COMPONENT_NOT_FOUND: المادة الخام (${comp.componentProductId}) غير موجودة في المستودع.`);
        }

        if (Number(compProd.current_qty) < totalComponentQty) {
          throw new Error(
            `INSUFFICIENT_RAW_MATERIAL: رصيد المادة الخام (${compProd.name_ar} - كود ${compProd.sku}) غير كافٍ للـ Backflushing (المطلوب شامل الهالك: ${totalComponentQty}، المتاح بالمخزن: ${compProd.current_qty}).`
          );
        }

        // خصم رصيد المادة الخام
        await client.query(
          `UPDATE products SET current_qty = current_qty - $1 WHERE id = $2 AND company_id = $3`,
          [totalComponentQty, compProd.id, companyId]
        );

        // تسجيل حركة مخزنية خارجة (Movement Type: OUT / WO-BF)
        await client.query(
          `INSERT INTO stock_movements (company_id, branch_id, product_id, movement_type, quantity, reference_code, created_by)
           VALUES ($1, $2, $3, 'OUT', $4, $5, $6)`,
          [companyId, user.branchId, compProd.id, totalComponentQty, `${finalWoNumber}-BF`, user.userId]
        );

        const compCost = round2(totalComponentQty * Number(compProd.cost_price || 0));
        backflushedRawMaterialCost = round2(backflushedRawMaterialCost + compCost);
        backflushedItems.push({
          componentId: compProd.id,
          sku: compProd.sku,
          nameAr: compProd.name_ar,
          qtyConsumed: totalComponentQty,
          unitCostPrice: Number(compProd.cost_price || 0),
          totalCost: compCost
        });
      }

      // 4. احتساب التكاليف الإجمالية وتكلفة الوحدة
      let totalManufacturingCost = round2(backflushedRawMaterialCost + laborCost + mfgOverheadCost);

      if (totalManufacturingCost <= 0 && Number(unitCost) > 0) {
        totalManufacturingCost = round2((goodQty + wastedQty) * Number(unitCost));
      }

      if (totalManufacturingCost <= 0) {
        throw new Error('INVALID_MFG_COST: إجمالي تكلفة التصنيع المحسوبة يجب أن يكون أكبر من صفر.');
      }

      const totalProducedUnits = goodQty + wastedQty;
      const effectiveUnitCost = round2(totalManufacturingCost / totalProducedUnits);
      const goodProductionCost = wastedQty > 0
        ? round2(goodQty * effectiveUnitCost)
        : totalManufacturingCost;
      const scrapLossCost = wastedQty > 0
        ? round2(totalManufacturingCost - goodProductionCost)
        : 0;

      // 5. إضافة المنتج التام للمخزون وتسجيل حركة واردة (Movement Type: IN)
      if (targetProductId) {
        const finUpd = await client.query(
          `UPDATE products 
           SET current_qty = current_qty + $1,
               cost_price = CASE WHEN current_qty + $1 > 0 THEN ((current_qty * cost_price) + $2) / (current_qty + $1) ELSE cost_price END
           WHERE id = $3 AND company_id = $4 RETURNING id`,
          [goodQty, goodProductionCost, targetProductId, companyId]
        );
        if (finUpd.rowCount === 0) {
          throw new Error(`FINISHED_PRODUCT_NOT_FOUND: الصنف التام (${targetProductId}) غير موجود بالمستودعات.`);
        }

        await client.query(
          `INSERT INTO stock_movements (company_id, branch_id, product_id, movement_type, quantity, reference_code, created_by)
           VALUES ($1, $2, $3, 'IN', $4, $5, $6)`,
          [companyId, user.branchId, targetProductId, goodQty, finalWoNumber, user.userId]
        );
      }

      // 6. إنشاء وترحيل قيد اليومية المتوازن (Balanced Industrial Cost Accounting Journal Entry)
      const entryNumber = `JE-MFG-${Date.now().toString().slice(-6)}`;
      const jeLines: Array<{ accountCode: string; debit: number; credit: number; note: string }> = [
        {
          accountCode: '1104',
          debit: goodProductionCost,
          credit: 0,
          note: `إضافة منتج تام الصنع للمستودع (${finalWoNumber})`
        }
      ];

      if (scrapLossCost > 0) {
        jeLines.push({
          accountCode: '5103',
          debit: scrapLossCost,
          credit: 0,
          note: `مصروف تالف وهالك تصنيع غير عادي (${wastedQty} وحدة - ${finalWoNumber})`
        });
      }

      // الجانب الدائن: توزيع التكاليف على المواد الخام والعمالة المباشرة والمصروفات غير المباشرة
      if (laborCost > 0 || mfgOverheadCost > 0) {
        jeLines.push({
          accountCode: '1104',
          debit: 0,
          credit: backflushedRawMaterialCost,
          note: `منصرف المواد الخام المستهلكة من المخزن في التصنيع (${finalWoNumber})`
        });
        if (laborCost > 0) {
          jeLines.push({
            accountCode: '5102',
            debit: 0,
            credit: laborCost,
            note: `أجور وعمالة صناعية مباشرة محملة (${finalWoNumber})`
          });
        }
        if (mfgOverheadCost > 0) {
          jeLines.push({
            accountCode: '5103',
            debit: 0,
            credit: mfgOverheadCost,
            note: `مصروفات صناعية غير مباشرة محملة (${finalWoNumber})`
          });
        }
      } else {
        jeLines.push({
          accountCode: '1104',
          debit: 0,
          credit: totalManufacturingCost,
          note: `منصرف تكلفة المواد الخام المسحوبة من المخزن للتصنيع (${finalWoNumber})`
        });
      }

      // التحقق من توازن القيد
      const sumDebit = round2(jeLines.reduce((s, l) => s + l.debit, 0));
      const sumCredit = round2(jeLines.reduce((s, l) => s + l.credit, 0));
      const diff = round2(Math.abs(sumDebit - sumCredit));
      if (diff > 0.05) {
        throw new Error(`UNBALANCED_MFG_JE: قيد تكاليف التصنيع غير متوازن (مدين: ${sumDebit}، دائن: ${sumCredit}).`);
      }

      const je = await recordAndPostJournalEntry(client, {
        companyId,
        branchId: user.branchId,
        userId: user.userId,
        entryNumber,
        sourceModule: 'MANUFACTURING_BOM',
        sourceReference: finalWoNumber,
        description: `إثبات تكاليف أمر تصنيع (${finalWoNumber}) لعدد ${goodQty} وحدة تامة و${wastedQty} هالك`,
        lines: jeLines
      });

      // 7. تحديث جدول أوامر التشغيل
      const resolvedBomSummary = bomSummary || existingWo?.bom_summary || 'قائمة مواد معيارية BOM';
      await client.query(
        `INSERT INTO manufacturing_work_orders
         (company_id, branch_id, work_order_number, finished_product_id, routing_stage, bom_summary,
          qty_planned, scrap_qty, unit_manufacturing_cost, direct_labor_cost, overhead_cost, total_cost,
          status, actual_completion_date, journal_entry_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'COMPLETED', NOW(), $13)
         ON CONFLICT (company_id, work_order_number)
         DO UPDATE SET 
           status = 'COMPLETED',
           routing_stage = EXCLUDED.routing_stage,
           qty_planned = EXCLUDED.qty_planned,
           scrap_qty = EXCLUDED.scrap_qty,
           unit_manufacturing_cost = EXCLUDED.unit_manufacturing_cost,
           direct_labor_cost = EXCLUDED.direct_labor_cost,
           overhead_cost = EXCLUDED.overhead_cost,
           total_cost = EXCLUDED.total_cost,
           actual_completion_date = NOW(),
           journal_entry_id = EXCLUDED.journal_entry_id`,
        [
          companyId,
          user.branchId,
          finalWoNumber,
          targetProductId || null,
          routingStage,
          resolvedBomSummary,
          goodQty,
          wastedQty,
          effectiveUnitCost,
          laborCost,
          mfgOverheadCost,
          totalManufacturingCost,
          je.journalEntryId
        ]
      );

      // إذا كان مرتبطاً بمركز تكلفة، تحديث المنصرف الفعلي
      if (existingWo?.cost_center_id) {
        await client.query(
          `UPDATE cost_centers SET actual_spent = actual_spent + $1 WHERE id = $2 AND company_id = $3`,
          [totalManufacturingCost, existingWo.cost_center_id, companyId]
        );
      }

      await writeAuditLog(client, {
        companyId,
        branchId: user.branchId,
        userId: user.userId,
        userName: user.fullName || 'مدير الإنتاج',
        roleName: user.roleCode,
        actionType: 'COMPLETE_WORK_ORDER',
        moduleName: 'التصنيع والإنتاج BOM',
        entityReference: finalWoNumber,
        details: `إتمام أمر التصنيع (${finalWoNumber}) وسحب المواد وتوريد المخزون بقيد رقم (${je.entryNumber})`
      });

      return {
        workOrderNumber: finalWoNumber,
        routingStage,
        goodQty,
        scrapQty: wastedQty,
        unitCost: effectiveUnitCost,
        rawMaterialsCost: backflushedRawMaterialCost,
        directLaborCost: laborCost,
        overheadCost: mfgOverheadCost,
        totalCost: totalManufacturingCost,
        backflushedItems,
        journalEntry: je
      };
    });

    res.status(201).json({
      message: 'تم إتمام أمر التصنيع وسحب المواد الخام وتوريد المنتج للمخازن وترحيل قيد التكلفة بنجاح',
      ...result
    });
  } catch (err: any) {
    res.status(400).json({ error: err.message, message: err.message });
  }
};

