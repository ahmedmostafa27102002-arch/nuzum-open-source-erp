import crypto from 'crypto';
import { Request, Response } from 'express';
import { queryWithTenant, withTenantTransaction, writeAuditLog } from '../config/db';
import { isValidUuid, maskSensitiveProductCost, requireBranchScope, resolveBranchScope } from '../middleware/rbac';
import { recordAndPostJournalEntry, round2 } from '../services/ledgerService';

export const listProductsAndAlerts = async (req: Request, res: Response) => {
  const user = req.user!;
  if (!requireBranchScope(user, res)) return;
  const companyId = req.tenantCompanyId || user.companyId;
  const branchScope = resolveBranchScope(user, req.query.branchId as string);

  try {
    const params: any[] = [companyId];
    let branchSql = '';
    if (branchScope) {
      params.push(branchScope);
      branchSql = ` AND branch_id = $2`;
    }

    const movementParams: any[] = [companyId];
    let movementBranchSql = '';
    if (branchScope) {
      movementParams.push(branchScope);
      movementBranchSql = ` AND sm.branch_id = $2`;
    }

    const [prodRes, movRes] = await Promise.all([
      queryWithTenant(
        companyId,
        `SELECT id, company_id, branch_id, sku, barcode, eta_code_type, eta_item_code, eta_unit_type,
                name_ar, category, unit, cost_price, selling_price, default_tax_rate, current_qty, reorder_level,
                primary_uom, secondary_uom, uom_factor, attributes,
                ROUND(selling_price - cost_price, 2) AS profit_margin
         FROM products
         WHERE company_id = $1 ${branchSql}
         ORDER BY sku ASC`,
        params
      ),
      queryWithTenant(
        companyId,
        `SELECT sm.id, sm.product_id, p.sku, p.name_ar, sm.movement_type, sm.quantity, sm.reference_code, sm.created_at
         FROM stock_movements sm
         JOIN products p ON p.id = sm.product_id
         WHERE sm.company_id = $1 ${movementBranchSql}
         ORDER BY sm.created_at DESC
         LIMIT 50`,
        movementParams
      )
    ]);

    const lowStockAlerts = prodRes.rows.filter((p: any) => Number(p.current_qty) <= Number(p.reorder_level));
    const safeProducts = maskSensitiveProductCost(user, prodRes.rows);

    res.json({
      companyScope: companyId,
      branchScope: branchScope || 'ALL_BRANCHES',
      totalProducts: safeProducts.length,
      lowStockCount: lowStockAlerts.length,
      products: safeProducts,
      lowStockAlerts: maskSensitiveProductCost(user, lowStockAlerts),
      recentMovements: movRes.rows
    });
  } catch (err: any) {
    res.status(500).json({ error: 'تعذر جلب أرصدة المخزون: ' + err.message, message: err.message });
  }
};

export const recordStockMovement = async (req: Request, res: Response) => {
  const reqBody = req.body || {};
  const rawIdempotencyKey = String(reqBody.idempotencyKey || '').trim();
  const rawSourceRef = String(reqBody.sourceReference || reqBody.referenceCode || '').trim();

  if (!rawIdempotencyKey || !rawSourceRef) {
    return res.status(501).json({
      error: 'تسجيل الحركة المخزنية اليدوية معطل؛ يلزم مستند مصدر معتمد ومنع تكرار وربط صحيح بحسابات المخزون.',
      code: 'STOCK_MOVEMENT_VALIDATION_NOT_IMPLEMENTED'
    });
  }

  if (rawIdempotencyKey.length > 128) {
    return res.status(400).json({ error: 'مفتاح منع التكرار طويل جداً (الحد الأقصى 128 محرفاً).' });
  }

  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const {
    productId,
    branchId: requestedBranchId,
    sku,
    nameAr,
    etaItemCode,
    etaCodeType = 'EGS',
    etaUnitType = 'EA',
    category = 'عام',
    costPrice = 0,
    unitCost: rawUnitCost,
    sellingPrice = 0,
    movementType = 'IN',
    quantity = 1,
    referenceCode,
    postLedgerAdjustment = true
  } = req.body;
  if (!requireBranchScope(user, res)) return;
  if (requestedBranchId && !isValidUuid(String(requestedBranchId))) {
    return res.status(400).json({ error: 'معرّف الفرع غير صالح.' });
  }
  const targetBranchId = resolveBranchScope(
    user,
    requestedBranchId ? String(requestedBranchId) : undefined
  ) || user.branchId;
  if (!isValidUuid(targetBranchId)) {
    return res.status(403).json({
      code: 'BRANCH_SCOPE_REQUIRED',
      error: 'يجب تعيين المستخدم أو حركة المخزون على فرع معتمد.'
    });
  }
  const qty = round2(Number(quantity));

  if (qty <= 0) {
    return res.status(400).json({ error: 'الكمية يجب أن تكون أكبر من صفر', message: 'الكمية يجب أن تكون أكبر من صفر' });
  }

  const effectiveCostPrice = rawUnitCost !== undefined && rawUnitCost !== null && !isNaN(Number(rawUnitCost))
    ? round2(Number(rawUnitCost))
    : (costPrice !== undefined && costPrice !== null && !isNaN(Number(costPrice)) ? round2(Number(costPrice)) : 0);

  const normalizedType = String(movementType || 'IN').toUpperCase();
  const validTypes = ['IN', 'OUT', 'OPENING_BALANCE', 'ADJUSTMENT', 'TRANSFER_IN', 'TRANSFER_OUT'];
  if (!validTypes.includes(normalizedType)) {
    return res.status(400).json({
      error: `نوع الحركة المخزنية غير صالح؛ الأنواع المتاحة: ${validTypes.join(', ')}`
    });
  }

  const isDeduction = ['OUT', 'TRANSFER_OUT'].includes(normalizedType);
  const isOpening = normalizedType === 'OPENING_BALANCE';

  // بصمة حمولة العمليات التجارية المطبعة (Canonical Business Payload Fingerprint)
  const canonicalPayload = {
    branchId: targetBranchId,
    productId: productId ? String(productId).trim() : null,
    sku: sku ? String(sku).trim().toUpperCase() : null,
    movementType: normalizedType,
    quantity: qty,
    unitCost: effectiveCostPrice > 0 ? effectiveCostPrice : null,
    sourceReference: rawSourceRef,
    postLedgerAdjustment: Boolean(postLedgerAdjustment)
  };
  const payloadHash = crypto.createHash('sha256').update(JSON.stringify(canonicalPayload)).digest('hex');

  try {
    const result = await withTenantTransaction(companyId, async (client) => {
      // 1. قفل استشاري معاملاتي لمنع أي سباق متزامن على نفس المفتاح داخل المستأجر
      await client.query(
        'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [`${companyId}:STOCK_MOVEMENT:${rawIdempotencyKey}`]
      );

      // 2. التحقق من وجود حركة سابقة بنفس مفتاح منع التكرار للشركة
      const existingMovRes = await client.query(
        `SELECT sm.id, sm.company_id, sm.branch_id, sm.product_id, sm.movement_type, sm.quantity,
                sm.reference_code, sm.idempotency_key, sm.payload_hash, sm.journal_entry_id, sm.created_at,
                p.id AS p_id, p.sku AS p_sku, p.name_ar AS p_name_ar, p.current_qty AS p_current_qty, p.cost_price AS p_cost_price,
                je.id AS je_id, je.entry_number AS je_entry_number
         FROM stock_movements sm
         JOIN products p ON p.id = sm.product_id
         LEFT JOIN journal_entries je ON je.id = sm.journal_entry_id
         WHERE sm.company_id = $1 AND sm.idempotency_key = $2 AND sm.idempotency_key IS NOT NULL
         FOR UPDATE OF sm`,
        [companyId, rawIdempotencyKey]
      );

      if (existingMovRes.rowCount && existingMovRes.rowCount > 0) {
        const existing = existingMovRes.rows[0];
        if (existing.payload_hash && existing.payload_hash !== payloadHash) {
          throw new Error('IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_PAYLOAD: مفتاح حركة المخزون مستخدم سابقاً لحمولة مختلفة.');
        }
        return {
          isDuplicate: true,
          message: 'تم استرجاع الحركة المخزنية المسجلة سابقاً بنجاح (Idempotent Replay)',
          product: {
            id: existing.p_id,
            sku: existing.p_sku,
            name_ar: existing.p_name_ar,
            current_qty: existing.p_current_qty,
            cost_price: existing.p_cost_price
          },
          movement: {
            id: existing.id,
            company_id: existing.company_id,
            branch_id: existing.branch_id,
            product_id: existing.product_id,
            movement_type: existing.movement_type,
            quantity: existing.quantity,
            reference_code: existing.reference_code,
            idempotency_key: existing.idempotency_key,
            created_at: existing.created_at
          },
          journalEntry: existing.je_id ? { id: existing.je_id, journalEntryId: existing.je_id, entryNumber: existing.je_entry_number } : null
        };
      }

      const branchRes = await client.query(
        `SELECT id FROM branches WHERE id = $1 AND company_id = $2 LIMIT 1`,
        [targetBranchId, companyId]
      );
      if (branchRes.rowCount === 0) {
        throw new Error('BRANCH_NOT_FOUND: الفرع غير مرتبط بالشركة الحالية.');
      }

      let targetProduct: any = null;

      if (productId) {
        const pRes = await client.query(
          `SELECT * FROM products WHERE id = $1 AND company_id = $2 AND branch_id = $3 FOR UPDATE`,
          [productId, companyId, targetBranchId]
        );
        targetProduct = pRes.rows[0];
      } else if (sku) {
        const pRes = await client.query(
          `SELECT * FROM products WHERE sku = $1 AND company_id = $2 AND branch_id = $3 FOR UPDATE`,
          [sku, companyId, targetBranchId]
        );
        targetProduct = pRes.rows[0];
      }

      if (!targetProduct && nameAr) {
        const itemCode = String(etaItemCode || sku || `ITEM-${Date.now().toString().slice(-4)}`).trim();
        const codeType = String(etaCodeType || 'EGS').trim();
        const unitType = String(etaUnitType || 'EA').trim();
        const finalSku = sku || `SKU-${Date.now().toString().slice(-5)}`;
        const insProd = await client.query(
          `INSERT INTO products (company_id, branch_id, sku, eta_code_type, eta_item_code, eta_unit_type, name_ar, category, cost_price, selling_price, current_qty)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 0)
           RETURNING *`,
          [companyId, targetBranchId, finalSku, codeType, itemCode, unitType, nameAr, category, round2(effectiveCostPrice), round2(sellingPrice)]
        );
        targetProduct = insProd.rows[0];
      }

      if (!targetProduct) {
        throw new Error('PRODUCT_NOT_FOUND: الصنف غير موجود في مستودعات هذه الشركة.');
      }

      if (isDeduction && Number(targetProduct.current_qty) < qty) {
        throw new Error(`INSUFFICIENT_STOCK: الرصيد المتاح للصنف (${targetProduct.name_ar}) هو ${targetProduct.current_qty} فقط.`);
      }

      const delta = isDeduction ? -qty : qty;
      const updProd = await client.query(
        `UPDATE products SET current_qty = current_qty + $1 WHERE id = $2 AND company_id = $3 AND branch_id = $4 RETURNING *`,
        [delta, targetProduct.id, companyId, targetBranchId]
      );

      if (updProd.rowCount === 0) {
        throw new Error('STOCK_UPDATE_FAILED: تعذر تحديث كمية الصنف.');
      }

      const ref = rawSourceRef;

      // ربط حركة المخزن بالأستاذ العام (Sub-ledger to GL Sync) عند وجود تكلفة للصنف
      const unitCost = round2(Number(targetProduct.cost_price || effectiveCostPrice || 0));
      const totalMovementValue = round2(qty * unitCost);
      let journalEntry: any = null;

      if (postLedgerAdjustment && totalMovementValue > 0) {
        const offsetAccount = isOpening ? '3101' : '5101';
        const offsetNote = isOpening ? `مقابل الأرصدة الافتتاحية ورأس المال (${ref})` : `مقابل تسوية/إضافة مخزنية (${ref})`;
        const jeLines = isDeduction
          ? [
              { accountCode: '5101', debit: totalMovementValue, credit: 0, note: `صرف مخزني وتكلفة بضاعة (${ref})` },
              { accountCode: '1104', debit: 0, credit: totalMovementValue, note: `تخفيض رصيد المخزون للصنف (${targetProduct.sku})` }
            ]
          : [
              { accountCode: '1104', debit: totalMovementValue, credit: 0, note: isOpening ? `رصيد مخزون افتتاحي للصنف (${targetProduct.sku})` : `إضافة/تسوية مخزنية موجبة للصنف (${targetProduct.sku})` },
              { accountCode: offsetAccount, debit: 0, credit: totalMovementValue, note: offsetNote }
            ];

        journalEntry = await recordAndPostJournalEntry(client, {
          companyId,
          branchId: targetBranchId,
          userId: user.userId,
          entryNumber: `JE-${ref}`,
          sourceModule: isOpening ? 'OPENING_INVENTORY' : 'INVENTORY_MOVEMENT',
          sourceReference: ref,
          description: isOpening
            ? `قيد رصيد افتتاحي للمخزون للصنف (${targetProduct.name_ar}) بكمية ${qty}`
            : `قيد حركة مخزنية (${normalizedType}) للصنف (${targetProduct.name_ar}) بكمية ${qty}`,
          lines: jeLines
        });
      }

      // 3. إدراج الحركة مع قيد المفتاح والبصمة ومعرف القيد المالي
      const movRes = await client.query(
        `INSERT INTO stock_movements (company_id, branch_id, product_id, movement_type, quantity, reference_code, created_by, idempotency_key, payload_hash, journal_entry_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         RETURNING *`,
        [
          companyId,
          targetBranchId,
          targetProduct.id,
          normalizedType,
          qty,
          ref,
          user.userId,
          rawIdempotencyKey,
          payloadHash,
          journalEntry?.journalEntryId || journalEntry?.id || null
        ]
      );

      await writeAuditLog(client, {
        companyId,
        branchId: targetBranchId,
        userId: user.userId,
        userName: user.fullName || 'مسؤول المخزون',
        roleName: user.roleCode,
        actionType: `STOCK_${normalizedType}`,
        moduleName: 'المخزون والمستودعات',
        entityReference: ref,
        details: `حركة مخزنية (${normalizedType}) للصنف (${targetProduct.name_ar}) بكمية ${qty}`
      });

      const unifiedJe = journalEntry
        ? {
            id: journalEntry.journalEntryId,
            journalEntryId: journalEntry.journalEntryId,
            entryNumber: journalEntry.entryNumber,
            totalDebit: journalEntry.totalDebit,
            totalCredit: journalEntry.totalCredit
          }
        : null;

      return { product: updProd.rows[0], movement: movRes.rows[0], journalEntry: unifiedJe, isDuplicate: false };
    });

    const statusCode = result.isDuplicate ? 200 : 201;
    res.status(statusCode).json({
      message: result.message || 'تم تسجيل حركة المخزون وتحديث الرصيد الفعلي بنجاح',
      ...result
    });
  } catch (err: any) {
    const errMsg = String(err.message || '');
    if (errMsg.startsWith('IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_PAYLOAD')) {
      return res.status(409).json({
        code: 'IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_PAYLOAD',
        error: errMsg
      });
    }
    if (err.code === '23505' && String(err.detail || '').includes('idx_stock_movements_tenant_idempotency')) {
      return res.status(409).json({
        code: 'IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_PAYLOAD',
        error: 'تعارض في مفتاح العملية بالتزامن. يرجى إعادة المحاولة.'
      });
    }
    res.status(400).json({ error: err.message, message: err.message });
  }
};

export const createProduct = async (req: Request, res: Response) => {
  const user = req.user!;
  if (!requireBranchScope(user, res)) return;
  const companyId = req.tenantCompanyId || user.companyId;
  const {
    sku,
    nameAr,
    category = 'عام',
    unit = 'EA',
    primaryUom = 'طرد / كرتونة',
    secondaryUom = 'متر مربع / كجم',
    uomFactor = 1.0,
    costPrice = 0,
    sellingPrice = 0,
    currentQty = 0,
    initialQty = 0,
    reorderLevel = 10,
    defaultTaxRate = 14,
    etaCodeType = 'EGS',
    etaItemCode,
    etaUnitType = 'EA',
    branchId: requestedBranchId,
    attributes = {}
  } = req.body || {};

  if (!nameAr || !String(nameAr).trim()) {
    return res.status(400).json({ error: 'اسم الصنف باللغة العربية مطلوب.' });
  }

  if (requestedBranchId && !isValidUuid(String(requestedBranchId))) {
    return res.status(400).json({ error: 'معرّف الفرع غير صالح.' });
  }

  const targetBranchId = resolveBranchScope(user, requestedBranchId ? String(requestedBranchId) : undefined) || user.branchId;
  if (!isValidUuid(targetBranchId)) {
    return res.status(403).json({ code: 'BRANCH_SCOPE_REQUIRED', error: 'يجب تعيين المستخدم أو الصنف على فرع معتمد.' });
  }

  const finalSku = String(sku || `SKU-${Date.now().toString().slice(-6)}`).trim();
  const finalItemCode = String(etaItemCode || finalSku).trim();
  const qty = round2(Number(initialQty || currentQty || 0));

  try {
    const result = await withTenantTransaction(companyId, async (client) => {
      const existing = await client.query(
        `SELECT id FROM products WHERE sku = $1 AND company_id = $2`,
        [finalSku, companyId]
      );
      if (existing.rowCount && existing.rowCount > 0) {
        throw new Error('DUPLICATE_SKU: كود الصنف (SKU) مسجل مسبقاً لهذه الشركة.');
      }

      const ins = await client.query(
        `INSERT INTO products (
          company_id, branch_id, sku, barcode, eta_code_type, eta_item_code, eta_unit_type,
          name_ar, category, unit, cost_price, selling_price, default_tax_rate, current_qty, reorder_level,
          primary_uom, secondary_uom, uom_factor, attributes
        ) VALUES (
          $1, $2, $3, $4, $5, $6, $7,
          $8, $9, $10, $11, $12, $13, $14, $15,
          $16, $17, $18, $19
        ) RETURNING *`,
        [
          companyId,
          targetBranchId,
          finalSku,
          finalSku,
          etaCodeType,
          finalItemCode,
          etaUnitType,
          String(nameAr).trim(),
          String(category || 'عام').trim(),
          String(unit || 'EA').trim(),
          round2(Number(costPrice) || 0),
          round2(Number(sellingPrice) || 0),
          round2(Number(defaultTaxRate) || 14),
          qty,
          round2(Number(reorderLevel) || 10),
          String(primaryUom || 'طرد / كرتونة').trim(),
          String(secondaryUom || 'متر مربع / كجم').trim(),
          Number(uomFactor) || 1.0,
          typeof attributes === 'object' && attributes !== null ? JSON.stringify(attributes) : '{}'
        ]
      );

      const product = ins.rows[0];

      if (qty > 0) {
        const unitCost = round2(Number(costPrice) || 0);
        const totalVal = round2(qty * unitCost);
        let journalEntry: any = null;
        const ref = `OPENING-${product.sku}`;
        if (totalVal > 0) {
          journalEntry = await recordAndPostJournalEntry(client, {
            companyId,
            branchId: targetBranchId,
            userId: user.userId,
            entryNumber: `JE-${ref}`,
            sourceModule: 'OPENING_INVENTORY',
            sourceReference: ref,
            description: `قيد رصيد افتتاحي للصنف الجديد (${product.name_ar}) بكمية ${qty}`,
            lines: [
              { accountCode: '1104', debit: totalVal, credit: 0, note: `رصيد مخزون افتتاحي للصنف (${product.sku})` },
              { accountCode: '3101', debit: 0, credit: totalVal, note: `مقابل رأس المال والأرصدة الافتتاحية (${ref})` }
            ]
          });
        }

        await client.query(
          `INSERT INTO stock_movements (company_id, branch_id, product_id, movement_type, quantity, reference_code, created_by, idempotency_key, journal_entry_id)
           VALUES ($1, $2, $3, 'OPENING_BALANCE', $4, $5, $6, $7, $8)`,
          [
            companyId,
            targetBranchId,
            product.id,
            qty,
            ref,
            user.userId,
            `AUTO-OPEN-${product.id}`,
            journalEntry?.journalEntryId || journalEntry?.id || null
          ]
        );
      }

      await writeAuditLog(client, {
        companyId,
        branchId: targetBranchId,
        userId: user.userId,
        userName: user.fullName || 'مسؤول المخزون',
        roleName: user.roleCode,
        actionType: 'CREATE_PRODUCT',
        moduleName: 'المخزون والمستودعات',
        entityReference: product.sku,
        details: `إنشاء صنف جديد (${product.name_ar}) مع وحدات قياس متعددة (${product.primary_uom} / ${product.secondary_uom})`
      });

      return product;
    });

    res.status(201).json({
      message: 'تم إضافة الصنف وحفظ وحدات القياس والخصائص في قاعدة البيانات بنجاح',
      product: result
    });
  } catch (err: any) {
    if (err.message?.startsWith('DUPLICATE_SKU')) {
      return res.status(409).json({ code: 'DUPLICATE_SKU', error: err.message });
    }
    res.status(400).json({ error: err.message, message: err.message });
  }
};

export const listStockMovements = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  try {
    const result = await queryWithTenant(
      companyId,
      `SELECT sm.*, p.sku, p.name_ar as product_name
       FROM stock_movements sm
       LEFT JOIN products p ON p.id = sm.product_id
       WHERE sm.company_id = $1
       ORDER BY sm.created_at DESC LIMIT 100`,
      [companyId]
    );
    res.json({ movements: result.rows, total: result.rowCount });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
};

export const listWarehouses = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  try {
    const result = await queryWithTenant(
      companyId,
      `SELECT b.id, b.code AS branch_code, b.code, b.name_ar, b.city, b.address, b.is_active,
              COUNT(p.id)::int as products_count
       FROM branches b
       LEFT JOIN products p ON p.branch_id = b.id AND p.company_id = b.company_id
       WHERE b.company_id = $1
       GROUP BY b.id, b.code, b.name_ar, b.city, b.address, b.is_active, b.created_at
       ORDER BY b.created_at ASC`,
      [companyId]
    );
    res.json({ warehouses: result.rows, total: result.rowCount });
  } catch (err: any) {
    res.status(500).json({ error: 'تعذر جلب المستودعات والفروع', message: err.message });
  }
};
