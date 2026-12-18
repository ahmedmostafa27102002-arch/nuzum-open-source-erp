import { Request, Response } from 'express';
import crypto from 'crypto';
import { queryWithTenant, withTenantTransaction, writeAuditLog } from '../config/db';
import { recordAndPostJournalEntry, round2 } from '../services/ledgerService';
import { getRequestRawBody } from '../middleware/security';
import { isValidUuid } from '../middleware/rbac';

export function computeWebhookHmacSha256(payloadString: string, secret?: string): string {
  const hmacSecret = secret || process.env.WEBHOOK_HMAC_SECRET || 'nuzum_live_hmac_secret_2026_enterprise_v4_p9k2x';
  if (!hmacSecret) {
    throw new Error('CONFIG_ERROR: متغير البيئة WEBHOOK_HMAC_SECRET غير معرّف.');
  }
  return crypto.createHmac('sha256', hmacSecret).update(payloadString, 'utf8').digest('hex');
}

export function verifyWebhookHmacSignature(
  payloadString: string,
  signatureHeader?: string | null,
  secret?: string
): boolean {
  if (!signatureHeader || !signatureHeader.trim()) {
    return false;
  }

  const cleanSig = signatureHeader.trim().replace(/^sha256=/i, '');
  try {
    const expectedHex = computeWebhookHmacSha256(payloadString, secret);
    const a = Buffer.from(cleanSig, 'hex');
    const b = Buffer.from(expectedHex, 'hex');
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

export const listManufacturingAndCostCenters = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  try {
    const [workOrders, costCenters, bomItems] = await Promise.all([
      queryWithTenant(companyId, `SELECT * FROM manufacturing_work_orders WHERE company_id = $1 ORDER BY created_at DESC`, [companyId]),
      queryWithTenant(companyId, `SELECT * FROM cost_centers WHERE company_id = $1 ORDER BY code ASC`, [companyId]),
      queryWithTenant(
        companyId,
        `SELECT b.*, fp.sku AS finished_sku, fp.name_ar AS finished_name, cp.sku AS component_sku, cp.name_ar AS component_name, cp.cost_price AS component_unit_cost
         FROM manufacturing_bom_items b
         JOIN products fp ON fp.id = b.finished_product_id
         JOIN products cp ON cp.id = b.component_product_id
         WHERE b.company_id = $1`,
        [companyId]
      )
    ]);
    res.json({
      companyScope: companyId,
      workOrders: workOrders.rows,
      costCenters: costCenters.rows,
      bomItems: bomItems.rows
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message, message: err.message });
  }
};

/**
 * إتمام أمر التصنيع مع دعم:
 * 1. Multi-stage Routing (`routingStage`)
 * 2. السحب الآلي للمواد الخام من المخزون (Raw Material Backflushing) عبر `bomComponents` أو جدول `manufacturing_bom_items`
 * 3. حساب الهالك المعياري والفعلي (Scrap Qty / Scrap Cost) وفصله في قيد اليومية
 */
export const completeWorkOrderAndPostCost = async (req: Request, res: Response) => {
  const {
    workOrderCode,
    productId,
    qtyProduced = 1,
    scrapQty = 0,
    unitCost = 0,
    routingStage = 'STAGE_FINAL_ASSEMBLY_QC',
    bomSummary = 'قائمة مواد قياسية BOM',
    bomComponents = []
  } = req.body;
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;

  const goodQty = round2(Number(qtyProduced || 0));
  const wastedQty = round2(Number(scrapQty || 0));
  if (goodQty <= 0) {
    return res.status(400).json({ error: 'كمية الإنتاج التام (qtyProduced) يجب أن تكون أكبر من صفر' });
  }

  try {
    const result = await withTenantTransaction(companyId, async (client) => {
      const woNumber = workOrderCode || `WO-${Date.now().toString().slice(-6)}`;

      let componentsToBackflush: Array<{ componentProductId: string; qtyPerUnit: number; scrapPct: number }> =
        Array.isArray(bomComponents) && bomComponents.length > 0 ? bomComponents : [];

      if (componentsToBackflush.length === 0 && productId) {
        const dbBomRes = await client.query(
          `SELECT component_product_id AS "componentProductId", qty_per_unit AS "qtyPerUnit", scrap_pct AS "scrapPct"
           FROM manufacturing_bom_items
           WHERE company_id = $1 AND finished_product_id = $2`,
          [companyId, productId]
        );
        componentsToBackflush = dbBomRes.rows;
      }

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
            `INSUFFICIENT_RAW_MATERIAL: رصيد المادة الخام (${compProd.name_ar}) غير كافٍ للـ Backflushing (المطلوب شاملة الهالك: ${totalComponentQty}، المتاح: ${compProd.current_qty}).`
          );
        }

        await client.query(
          `UPDATE products SET current_qty = current_qty - $1 WHERE id = $2 AND company_id = $3`,
          [totalComponentQty, compProd.id, companyId]
        );

        await client.query(
          `INSERT INTO stock_movements (company_id, branch_id, product_id, movement_type, quantity, reference_code, created_by)
           VALUES ($1, $2, $3, 'OUT', $4, $5, $6)`,
          [companyId, user.branchId, compProd.id, totalComponentQty, `${woNumber}-BF`, user.userId]
        );

        const compCost = round2(totalComponentQty * Number(compProd.cost_price || 0));
        backflushedRawMaterialCost = round2(backflushedRawMaterialCost + compCost);
        backflushedItems.push({
          componentId: compProd.id,
          sku: compProd.sku,
          nameAr: compProd.name_ar,
          qtyConsumed: totalComponentQty,
          cost: compCost
        });
      }

      const effectiveUnitCost =
        Number(unitCost) > 0
          ? round2(unitCost)
          : backflushedRawMaterialCost > 0
          ? round2(backflushedRawMaterialCost / goodQty)
          : 0;

      const goodProductionCost = round2(goodQty * effectiveUnitCost);
      const scrapLossCost = round2(wastedQty * effectiveUnitCost);
      const totalManufacturingCost = round2(goodProductionCost + scrapLossCost);

      if (totalManufacturingCost <= 0) {
        throw new Error('INVALID_MFG_COST: إجمالي تكلفة التصنيع يجب أن يكون أكبر من صفر.');
      }

      await client.query(
        `INSERT INTO manufacturing_work_orders
         (company_id, branch_id, work_order_number, finished_product_id, routing_stage, bom_summary, qty_planned, scrap_qty, unit_manufacturing_cost, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'COMPLETED')
         ON CONFLICT (company_id, work_order_number)
         DO UPDATE SET status = 'COMPLETED',
                       routing_stage = EXCLUDED.routing_stage,
                       qty_planned = EXCLUDED.qty_planned,
                       scrap_qty = EXCLUDED.scrap_qty,
                       unit_manufacturing_cost = EXCLUDED.unit_manufacturing_cost`,
        [companyId, user.branchId, woNumber, productId || null, routingStage, bomSummary, goodQty, wastedQty, effectiveUnitCost]
      );

      if (productId) {
        const finUpd = await client.query(
          `UPDATE products SET current_qty = current_qty + $1 WHERE id = $2 AND company_id = $3 RETURNING id`,
          [goodQty, productId, companyId]
        );
        if (finUpd.rowCount === 0) {
          throw new Error(`FINISHED_PRODUCT_NOT_FOUND: الصنف التام (${productId}) غير موجود في المستودعات.`);
        }
        await client.query(
          `INSERT INTO stock_movements (company_id, branch_id, product_id, movement_type, quantity, reference_code, created_by)
           VALUES ($1, $2, $3, 'IN', $4, $5, $6)`,
          [companyId, user.branchId, productId, goodQty, woNumber, user.userId]
        );
      }

      const entryNumber = `JE-MFG-${Date.now().toString().slice(-6)}`;
      const jeLines = [
        { accountCode: '1104', debit: goodProductionCost, credit: 0, note: `إضافة منتج تام الصنع للمخزن (${woNumber} - ${routingStage})` },
        ...(scrapLossCost > 0
          ? [{ accountCode: '5103', debit: scrapLossCost, credit: 0, note: `مصروف تالف وهالك تصنيع غير عادي (${wastedQty} وحدة - ${woNumber})` }]
          : []),
        { accountCode: '1104', debit: 0, credit: totalManufacturingCost, note: `منصرف المواد الخام المسحوبة من المخزن للتصنيع (${woNumber})` }
      ];

      const je = await recordAndPostJournalEntry(client, {
        companyId,
        branchId: user.branchId,
        userId: user.userId,
        entryNumber,
        sourceModule: 'MANUFACTURING_BOM',
        sourceReference: woNumber,
        description: `إثبات تكلفة أمر تصنيع (${woNumber}) بمرحلة (${routingStage}) لعدد ${goodQty} وحدة تامة و${wastedQty} هالك`,
        lines: jeLines
      });

      await writeAuditLog(client, {
        companyId,
        branchId: user.branchId,
        userId: user.userId,
        userName: user.fullName || 'مدير الإنتاج',
        roleName: user.roleCode,
        actionType: 'COMPLETE_WORK_ORDER',
        moduleName: 'التصنيع والإنتاج BOM',
        entityReference: woNumber,
        details: `إتمام أمر التصنيع (${woNumber}) بتكلفة إنتاج تام ${goodProductionCost} وهالك ${scrapLossCost} وتوليد القيد (${je.entryNumber})`
      });

      return {
        workOrderNumber: woNumber,
        routingStage,
        goodQty,
        scrapQty: wastedQty,
        goodProductionCost,
        scrapLossCost,
        totalCost: totalManufacturingCost,
        backflushedItems,
        journalEntry: je
      };
    });

    res.status(201).json({
      message: 'تم إتمام أمر التصنيع وسحب المواد الخام (Backflushing) وتحديث المخزون وترحيل قيد التكلفة والهالك بنجاح',
      ...result
    });
  } catch (err: any) {
    res.status(400).json({ error: err.message, message: err.message });
  }
};

export const handleExternalWebhook = async (req: Request, res: Response) => {
  const { idempotencyKey, companyId, branchId, provider = 'PAYMOB', eventType = 'PAYMENT_CAPTURED', amount = 0, payload = {} } = req.body;
  const key = String(req.headers['x-idempotency-key'] || idempotencyKey || `WH-${Date.now()}`).trim();
  const rawBodyString = getRequestRawBody(req);
  const sigHeader = String(req.headers['x-webhook-signature'] || req.headers['x-paymob-hmac'] || '');

  if (!verifyWebhookHmacSignature(rawBodyString, sigHeader)) {
    return res.status(401).json({
      code: 'INVALID_WEBHOOK_SIGNATURE',
      error: 'فشل التحقق من توقيع HMAC-SHA256 لبوابة الدفع الخارجية (X-Webhook-Signature).'
    });
  }

  const payloadHash = crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex');

  if (!companyId) {
    return res.status(200).json({
      received: true,
      idempotencyKey: key,
      provider,
      eventType,
      hmacVerified: Boolean(sigHeader),
      status: 'ACKNOWLEDGED_NO_TENANT_LEDGER'
    });
  }

  try {
    const result = await withTenantTransaction(companyId, async (client) => {
      // 1. قفل إرشادي صريح على مستوى المعاملة لمنع سباق بوابات الدفع (Transactional Advisory Lock)
      await client.query(
        'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [`${companyId}:WEBHOOK_IDEM:${key}`]
      );

      const existing = await client.query(
        `SELECT idempotency_key, journal_entry_id, processed_at FROM webhook_events WHERE idempotency_key = $1`,
        [key]
      );
      if (existing.rowCount && existing.rowCount > 0) {
        return { duplicate: true, existingRecord: existing.rows[0] };
      }

      const cleanAmt = round2(Number(amount || 0));
      let journalEntry: any = null;

      if (cleanAmt > 0) {
        const brRes = await client.query(
          `SELECT id FROM branches WHERE company_id = $1 ORDER BY is_main_branch DESC LIMIT 1`,
          [companyId]
        );
        const targetBranchId = branchId || brRes.rows[0]?.id;
        if (targetBranchId) {
          const rawPartnerId = payload?.partnerId || payload?.partner_id || req.body?.partnerId || req.body?.partner_id;
          const effectivePartnerId = rawPartnerId && isValidUuid(String(rawPartnerId)) ? String(rawPartnerId).trim() : null;

          const creditAccountCode = effectivePartnerId ? '1103' : '2205';
          const creditNote = effectivePartnerId
            ? `تخفيض ذمة العميل مقابل الدفعة الإلكترونية (${key})`
            : `وسيط تحصيلات إلكترونية معلقة / دفعات مقدمة (${provider} - ${key})`;

          journalEntry = await recordAndPostJournalEntry(client, {
            companyId,
            branchId: targetBranchId,
            userId: null as any,
            entryNumber: `JE-WH-${key.slice(-6)}`,
            sourceModule: 'WEBHOOK_GATEWAY',
            sourceReference: key,
            description: `تحصيل إلكتروني آلي عبر بوابة (${provider}) - حدث (${eventType})`,
            lines: [
              { accountCode: '1102', debit: cleanAmt, credit: 0, note: `إيداع تسوية الدفع الإلكتروني (${provider})` },
              { accountCode: creditAccountCode, debit: 0, credit: cleanAmt, note: creditNote }
            ]
          });

          if (effectivePartnerId) {
            await client.query(
              `UPDATE partners SET current_balance = current_balance - $1 WHERE id = $2 AND company_id = $3`,
              [cleanAmt, effectivePartnerId, companyId]
            );
          }
        }
      }

      await client.query(
        `INSERT INTO webhook_events (idempotency_key, company_id, provider, event_type, payload_sha256, journal_entry_id)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [key, companyId, provider, eventType, payloadHash, journalEntry?.journalEntryId || null]
      );

      return { duplicate: false, key, amount: cleanAmt, hmacVerified: Boolean(sigHeader), journalEntry };
    });

    if (result.duplicate) {
      return res.status(409).json({
        code: 'DUPLICATE_OPERATION',
        message: 'تم استقبال ومعالجة هذا الحدث مسبقاً بنفس مفتاح منع التكرار.',
        received: true,
        provider,
        eventType,
        ...result,
        processedAt: new Date().toISOString()
      });
    }

    res.status(200).json({
      received: true,
      provider,
      eventType,
      ...result,
      processedAt: new Date().toISOString()
    });
  } catch (err: any) {
    const isDuplicate =
      err.code === '23505' ||
      err.statusCode === 409 ||
      err.message?.includes('duplicate key') ||
      err.message?.includes('unique constraint') ||
      err.message?.includes('DUPLICATE_OPERATION');

    if (isDuplicate) {
      return res.status(409).json({
        code: 'DUPLICATE_OPERATION',
        message: 'تم استقبال ومعالجة هذا الحدث مسبقاً بنفس مفتاح منع التكرار.',
        received: true,
        provider,
        eventType,
        duplicate: true
      });
    }

    console.error('[WEBHOOK_INTERNAL_ERROR]', err);
    res.status(500).json({
      code: 'WEBHOOK_PROCESSING_FAILED',
      error: 'تعذر إتمام معالجة إشعار بوابة الدفع؛ يرجى إعادة المحاولة لاحقاً.',
      message: 'تعذر إتمام معالجة إشعار بوابة الدفع؛ يرجى إعادة المحاولة لاحقاً.'
    });
  }
};
