// ============================================================================
// Nuzum Cloud ERP v4.0 - Enterprise Fixed Assets Controller
// Asset Disposal, Transfers, Maintenance Work Orders & Lifecycle History
// ============================================================================

import { Response } from 'express';
import { AuthRequest } from '../middleware/auth';
import { queryWithTenant, withTenantTransaction, writeAuditLog } from '../config/db';
import { recordAndPostJournalEntry, round2 } from '../services/ledgerService';
import {
  calculateDisposalGainOrLoss,
  buildMaintenanceJournalLines
} from '../services/enterpriseFixedAssetsService';

/**
 * بيع أو استبعاد أو تكهين أصل ثابت وترحيل الأرباح/الخسائر الرأسمالية آلياً
 */
export async function disposeOrScrapFixedAsset(req: AuthRequest, res: Response) {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const { id } = req.params;
  const {
    disposalDate = new Date().toISOString().slice(0, 10),
    disposalType = 'SOLD', // SOLD, SCRAPPED, DONATED
    proceeds = 0,
    paymentAccountCode = '1102',
    notes = ''
  } = req.body;

  try {
    const result = await withTenantTransaction(companyId, async (client) => {
      // 1. فحص وجود الأصل وحالته الحالية
      const assetRes = await client.query(
        `SELECT * FROM fixed_assets WHERE id = $1 AND company_id = $2 FOR UPDATE`,
        [id, companyId]
      );

      if (assetRes.rows.length === 0) {
        throw new Error('الأصل الثابت المطلوب غير مسجل.');
      }

      const asset = assetRes.rows[0];
      if (asset.status === 'DISPOSED') {
        throw new Error('تم استبعاد هذا الأصل مسبقاً ولا يمكن استبعاده مرة أخرى.');
      }

      const cost = Number(asset.purchase_cost);
      const accDep = Number(asset.accumulated_depreciation);
      const numProceeds = round2(Number(proceeds || 0));

      if (disposalType === 'SCRAPPED' && numProceeds > 0) {
        throw new Error('تكهين الأصل لا يمكن أن يحتوي على متحصلات بيع نقدية (استخدم نوع البيع SOLD بدلاً من التكهين).');
      }

      // 2. احتساب الأرباح/الخسائر وتوليد بنود القيد المتوازن
      const calc = calculateDisposalGainOrLoss(
        cost,
        accDep,
        numProceeds,
        paymentAccountCode,
        asset.asset_code,
        asset.asset_name
      );

      // 3. ترحيل القيد المحاسبي المتوازن في دفتر اليومية
      const jeNumber = `JE-DISP-${Date.now().toString().slice(-6)}`;
      const je = await recordAndPostJournalEntry(client, {
        companyId,
        branchId: asset.branch_id || user.branchId,
        userId: user.userId,
        entryNumber: jeNumber,
        sourceModule: 'FIXED_ASSETS_DISPOSAL',
        sourceReference: String(asset.asset_code),
        description: `استبعاد وتصفية الأصل الثابت (${asset.asset_name}) - كود (${asset.asset_code}) بنوع (${disposalType}) ${calc.isGain ? `[ربح رأسمالي: ${calc.gainOrLoss}]` : calc.isLoss ? `[خسارة رأسمالية: ${Math.abs(calc.gainOrLoss)}]` : ''}`,
        lines: calc.journalLines
      });

      // 4. تحديث حالة الأصل إلى مستبعد DISPOSED
      const updRes = await client.query(
        `UPDATE fixed_assets
         SET status = 'DISPOSED',
             disposal_date = $1,
             disposal_type = $2,
             disposal_proceeds = $3,
             disposal_journal_entry_id = $4,
             net_book_value = 0.00
         WHERE id = $5 AND company_id = $6
         RETURNING *`,
        [disposalDate, disposalType, numProceeds, je.id, id, companyId]
      );

      // 5. تسجيل حركة التدقيق الأمني
      await writeAuditLog(client, {
        companyId,
        branchId: asset.branch_id,
        userId: user.userId,
        userName: user.fullName || 'مسؤول الأصول',
        roleName: user.roleCode || 'USER',
        actionType: 'FIXED_ASSET_DISPOSED',
        moduleName: 'الأصول الثابتة',
        entityReference: String(asset.id),
        details: JSON.stringify({
          disposalType,
          purchaseCost: cost,
          accumulatedDepreciation: accDep,
          proceeds: numProceeds,
          gainOrLoss: calc.gainOrLoss,
          journalEntryId: je.id
        })
      });

      return {
        asset: updRes.rows[0],
        calculation: calc,
        journalEntry: je
      };
    });

    return res.status(200).json({
      success: true,
      message: `تم بنجاح استبعاد الأصل الثابت (${result.asset.asset_name}) وترحيل القيد المحاسبي المتوازن بالدفاتر.`,
      data: result
    });
  } catch (err: any) {
    return res.status(400).json({ success: false, error: err.message || 'فشل في استبعاد الأصل الثابت.' });
  }
}

/**
 * نقل عهدة وموقع الأصل الثابت بين الفروع ومراكز التكلفة
 */
export async function transferFixedAsset(req: AuthRequest, res: Response) {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const { id } = req.params;
  const {
    toBranchId,
    toCostCenterId,
    toCustodianId,
    transferDate = new Date().toISOString().slice(0, 10),
    reason = ''
  } = req.body;

  if (!toBranchId) {
    return res.status(400).json({ success: false, error: 'الفرع المحول إليه حقل إلزامي.' });
  }

  try {
    const result = await withTenantTransaction(companyId, async (client) => {
      const assetRes = await client.query(
        `SELECT * FROM fixed_assets WHERE id = $1 AND company_id = $2 FOR UPDATE`,
        [id, companyId]
      );

      if (assetRes.rows.length === 0) {
        throw new Error('الأصل الثابت المطلوب غير موجود.');
      }

      const asset = assetRes.rows[0];
      if (asset.status === 'DISPOSED') {
        throw new Error('لا يمكن نقل أصل مستبعد من الخدمة.');
      }

      const transferNum = `TRF-${Date.now().toString().slice(-6)}`;

      // 1. تسجيل وثيقة النقل
      const trfRes = await client.query(
        `INSERT INTO asset_transfers
          (company_id, asset_id, transfer_number, from_branch_id, to_branch_id,
           from_cost_center_id, to_cost_center_id, from_custodian_id, to_custodian_id,
           transfer_date, reason, transferred_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
         RETURNING *`,
        [
          companyId, asset.id, transferNum,
          asset.branch_id, toBranchId,
          asset.cost_center_id, toCostCenterId || null,
          asset.custodian_employee_id, toCustodianId || null,
          transferDate, reason, user.userId
        ]
      );

      // 2. تحديث بيانات الأصل الثابت
      const updRes = await client.query(
        `UPDATE fixed_assets
         SET branch_id = $1,
             cost_center_id = $2,
             custodian_employee_id = $3
         WHERE id = $4 AND company_id = $5
         RETURNING *`,
        [toBranchId, toCostCenterId || asset.cost_center_id, toCustodianId || asset.custodian_employee_id, id, companyId]
      );

      return {
        transfer: trfRes.rows[0],
        asset: updRes.rows[0]
      };
    });

    return res.status(200).json({
      success: true,
      message: `تم بنجاح نقل الأصل (${result.asset.asset_name}) وتسجيل حركة التحويل رقم (${result.transfer.transfer_number}).`,
      data: result
    });
  } catch (err: any) {
    return res.status(400).json({ success: false, error: err.message || 'فشل في نقل الأصل الثابت.' });
  }
}

/**
 * استعراض أوامر الصيانة للأصول الثابتة
 */
export async function listMaintenanceOrders(req: AuthRequest, res: Response) {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const { assetId, status, maintenanceType } = req.query;

  try {
    let sql = `
      SELECT mo.*,
             fa.asset_code, fa.asset_name, fa.category as asset_category,
             b.name_ar as branch_name,
             u.full_name as created_by_name
      FROM asset_maintenance_orders mo
      JOIN fixed_assets fa ON fa.id = mo.asset_id
      LEFT JOIN branches b ON b.id = mo.branch_id
      LEFT JOIN users u ON u.id = mo.created_by
      WHERE mo.company_id = $1
    `;
    const params: any[] = [companyId];

    if (assetId) {
      params.push(assetId);
      sql += ` AND mo.asset_id = $${params.length}`;
    }
    if (status) {
      params.push(status);
      sql += ` AND mo.status = $${params.length}`;
    }
    if (maintenanceType) {
      params.push(maintenanceType);
      sql += ` AND mo.maintenance_type = $${params.length}`;
    }

    sql += ` ORDER BY mo.scheduled_date DESC, mo.created_at DESC`;

    const r = await queryWithTenant(companyId, sql, params);
    return res.status(200).json({ success: true, count: r.rows.length, data: r.rows });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message || 'خطأ في جلب أوامر الصيانة.' });
  }
}

/**
 * إنشاء أمر صيانة جديد (وقائية / طارئة / عمرة جسيمة)
 */
export async function createMaintenanceOrder(req: AuthRequest, res: Response) {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const {
    assetId,
    title,
    maintenanceType = 'PREVENTIVE',
    costTreatment = 'EXPENSED',
    maintenanceCost = 0,
    scheduledDate = new Date().toISOString().slice(0, 10),
    serviceVendor = '',
    technicianNotes = ''
  } = req.body;

  if (!assetId || !title) {
    return res.status(400).json({ success: false, error: 'الأصل وعنوان أمر الصيانة حقول إلزامية.' });
  }

  try {
    const result = await withTenantTransaction(companyId, async (client) => {
      const assetRes = await client.query(
        `SELECT id, branch_id, status FROM fixed_assets WHERE id = $1 AND company_id = $2`,
        [assetId, companyId]
      );

      if (assetRes.rows.length === 0) {
        throw new Error('الأصل الثابت المحدد غير موجود.');
      }
      if (assetRes.rows[0].status === 'DISPOSED') {
        throw new Error('لا يمكن فتح أمر صيانة لأصل مستبعد ومصفى.');
      }

      const orderNum = `MNT-${Date.now().toString().slice(-6)}`;
      const branchId = assetRes.rows[0].branch_id || user.branchId;

      const r = await client.query(
        `INSERT INTO asset_maintenance_orders
          (company_id, branch_id, asset_id, order_number, title, maintenance_type,
           cost_treatment, maintenance_cost, scheduled_date, status, service_vendor, technician_notes, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'SCHEDULED', $10, $11, $12)
         RETURNING *`,
        [
          companyId, branchId, assetId, orderNum, title, maintenanceType,
          costTreatment, round2(Number(maintenanceCost || 0)), scheduledDate,
          serviceVendor, technicianNotes, user.userId
        ]
      );

      return r.rows[0];
    });

    return res.status(201).json({
      success: true,
      message: `تم إنشاء أمر الصيانة بنجاح برقم (${result.order_number}).`,
      data: result
    });
  } catch (err: any) {
    return res.status(400).json({ success: false, error: err.message || 'فشل في إنشاء أمر الصيانة.' });
  }
}

/**
 * إتمام أمر الصيانة وترحيل التكاليف محاسبياً (تشغيلية أو رأسمالية)
 */
export async function completeMaintenanceOrderAndPostCost(req: AuthRequest, res: Response) {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const { id } = req.params;
  const {
    actualCost,
    creditAccountCode = '1102',
    technicianNotes = ''
  } = req.body;

  try {
    const result = await withTenantTransaction(companyId, async (client) => {
      const orderRes = await client.query(
        `SELECT mo.*, fa.asset_code, fa.asset_name, fa.purchase_cost, fa.net_book_value
         FROM asset_maintenance_orders mo
         JOIN fixed_assets fa ON fa.id = mo.asset_id
         WHERE mo.id = $1 AND mo.company_id = $2 FOR UPDATE`,
        [id, companyId]
      );

      if (orderRes.rows.length === 0) {
        throw new Error('أمر الصيانة غير موجود.');
      }

      const order = orderRes.rows[0];
      if (order.status === 'COMPLETED') {
        throw new Error('أمر الصيانة مكتمل ومرحل محاسبياً مسبقاً.');
      }

      const cost = round2(Number(actualCost !== undefined ? actualCost : order.maintenance_cost));
      if (cost <= 0) {
        throw new Error('تكلفة الصيانة يجب أن تكون أكبر من الصفر للترحيل.');
      }

      // 1. توليد وترحيل القيد المحاسبي
      const lines = buildMaintenanceJournalLines(
        order.cost_treatment,
        cost,
        order.asset_code,
        order.asset_name,
        creditAccountCode
      );

      const jeNumber = `JE-MNT-${Date.now().toString().slice(-6)}`;
      const je = await recordAndPostJournalEntry(client, {
        companyId,
        branchId: order.branch_id || user.branchId,
        userId: user.userId,
        entryNumber: jeNumber,
        sourceModule: 'FIXED_ASSETS_MAINTENANCE',
        sourceReference: String(order.order_number),
        description: `إثبات تكاليف صيانة أمر (${order.order_number}) للأصل (${order.asset_name}) - معالجة (${order.cost_treatment})`,
        lines
      });

      // 2. إذا كانت الصيانة رأسمالية (Capitalized): تضاف للقيمة الرأسمالية والدفترية للأصل
      if (order.cost_treatment === 'CAPITALIZED') {
        await client.query(
          `UPDATE fixed_assets
           SET purchase_cost = ROUND(purchase_cost + $1, 2),
               net_book_value = ROUND(net_book_value + $1, 2)
           WHERE id = $2 AND company_id = $3`,
          [cost, order.asset_id, companyId]
        );
      }

      // 3. تحديث أمر الصيانة
      const updOrder = await client.query(
        `UPDATE asset_maintenance_orders
         SET status = 'COMPLETED',
             maintenance_cost = $1,
             completed_date = CURRENT_DATE,
             journal_entry_id = $2,
             technician_notes = COALESCE($3, technician_notes)
         WHERE id = $4 AND company_id = $5
         RETURNING *`,
        [cost, je.id, technicianNotes || null, id, companyId]
      );

      return {
        order: updOrder.rows[0],
        journalEntry: je,
        isCapitalized: order.cost_treatment === 'CAPITALIZED'
      };
    });

    return res.status(200).json({
      success: true,
      message: `تم بنجاح إتمام أمر الصيانة وترحيل القيد المحاسبي بالدفاتر.`,
      data: result
    });
  } catch (err: any) {
    return res.status(400).json({ success: false, error: err.message || 'فشل في إتمام أمر الصيانة.' });
  }
}

/**
 * استعراض السجل التاريخي الكامل لدورة حياة الأصل (Lifecycle History)
 */
export async function getAssetLifecycleHistory(req: AuthRequest, res: Response) {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const { id } = req.params;

  try {
    const assetRes = await queryWithTenant(
      companyId,
      `SELECT fa.*, b.name_ar as branch_name, cc.name_ar as cost_center_name,
              e.full_name as custodian_name
       FROM fixed_assets fa
       LEFT JOIN branches b ON b.id = fa.branch_id
       LEFT JOIN cost_centers cc ON cc.id = fa.cost_center_id
       LEFT JOIN employees e ON e.id = fa.custodian_employee_id
       WHERE fa.id = $1 AND fa.company_id = $2`,
      [id, companyId]
    );

    if (assetRes.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'الأصل الثابت غير موجود.' });
    }

    const asset = assetRes.rows[0];

    // استرجاع سجلات الصيانة
    const maintenanceRes = await queryWithTenant(
      companyId,
      `SELECT mo.*, je.entry_number as journal_number
       FROM asset_maintenance_orders mo
       LEFT JOIN journal_entries je ON je.id = mo.journal_entry_id
       WHERE mo.asset_id = $1 AND mo.company_id = $2
       ORDER BY mo.scheduled_date DESC`,
      [id, companyId]
    );

    // استرجاع سجلات التحويل والنقل
    const transfersRes = await queryWithTenant(
      companyId,
      `SELECT t.*, fb.name_ar as from_branch_name, tb.name_ar as to_branch_name,
              fe.full_name as from_custodian_name, te.full_name as to_custodian_name
       FROM asset_transfers t
       LEFT JOIN branches fb ON fb.id = t.from_branch_id
       LEFT JOIN branches tb ON tb.id = t.to_branch_id
       LEFT JOIN employees fe ON fe.id = t.from_custodian_id
       LEFT JOIN employees te ON te.id = t.to_custodian_id
       WHERE t.asset_id = $1 AND t.company_id = $2
       ORDER BY t.transfer_date DESC`,
      [id, companyId]
    );

    return res.status(200).json({
      success: true,
      data: {
        asset,
        maintenanceOrders: maintenanceRes.rows,
        transfers: transfersRes.rows
      }
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message || 'خطأ في جلب السجل التاريخي للأصل.' });
  }
}

