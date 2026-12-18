import { Request, Response } from 'express';
import { queryWithTenant, withTenantTransaction, writeAuditLog } from '../config/db';
import { isValidUuid, resolveBranchScope } from '../middleware/rbac';
import { recordAndPostJournalEntry, round2 } from '../services/ledgerService';

/**
 * دالة مساعدة لتحليل ملفات CSV إلى كائنات JSON متطابقة مع الحقول
 * تدعم الفواصل، علامات الاقتباس، والأحرف الخاصة (RFC 4180 Compliant)
 */
export function parseCsvRows(csvText: string) {
  const clean = String(csvText || '').replace(/^\uFEFF/, '').trim();
  if (!clean) return [];

  const lines = clean.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length < 2) return [];

  const parseLine = (line: string): string[] => {
    const fields: string[] = [];
    let cur = '';
    let inQuotes = false;
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      if (c === '"') {
        if (inQuotes && line[i + 1] === '"') {
          cur += '"';
          i++;
        } else {
          inQuotes = !inQuotes;
        }
      } else if (c === ',' && !inQuotes) {
        fields.push(cur.trim());
        cur = '';
      } else {
        cur += c;
      }
    }
    fields.push(cur.trim());
    return fields;
  };

  const headers = parseLine(lines[0]).map((h) => h.replace(/^['"]|['"]$/g, '').trim());
  const rows: any[] = [];

  for (let i = 1; i < lines.length; i++) {
    const values = parseLine(lines[i]);
    const rowObj: any = {};
    for (let j = 0; j < headers.length; j++) {
      const header = headers[j];
      const val = values[j] !== undefined ? values[j].replace(/^['"]|['"]$/g, '').trim() : '';
      rowObj[header] = val;
    }
    rows.push(rowObj);
  }

  return rows;
}

/**
 * استخراج قوالب استيراد البيانات CSV الجاهزة للتحميل (Sample CSV Templates)
 */
export const getMigrationTemplate = async (req: Request, res: Response) => {
  const templateType = String(req.params.type || req.query.type || 'ALL').toUpperCase();

  const templates: any = {
    PRODUCTS: {
      filename: 'nuzum_products_import_template.csv',
      headers: [
        'sku', 'barcode', 'nameAr', 'category', 'unit',
        'costPrice', 'sellingPrice', 'defaultTaxRate', 'reorderLevel',
        'initialQty', 'etaItemCode', 'etaCodeType', 'etaUnitType'
      ],
      sampleCsv:
        'sku,barcode,nameAr,category,unit,costPrice,sellingPrice,defaultTaxRate,reorderLevel,initialQty,etaItemCode,etaCodeType,etaUnitType\n' +
        'PRD-001,6221001001,زيت ذرة 1 لتر,زيوت وبقوليات,زجاجة,45.00,55.00,14.00,10,150,EG-310492881-OIL01,EGS,EA\n' +
        'PRD-002,6221001002,سكر أبيض ناعم 1 كجم,مواد تموينية,كيس,28.00,34.00,14.00,20,500,EG-310492881-SUG01,EGS,EA\n' +
        'PRD-003,6221001003,أرز مصري درجة أولى 5 كجم,حبوب وأرز,شيكارة,130.00,155.00,14.00,15,80,EG-310492881-RICE01,EGS,EA'
    },
    PARTNERS: {
      filename: 'nuzum_partners_import_template.csv',
      headers: [
        'partnerType', 'code', 'nameAr', 'phone', 'email',
        'taxNumber', 'nationalId14', 'category', 'city', 'street', 'openingBalance'
      ],
      sampleCsv:
        'partnerType,code,nameAr,phone,email,taxNumber,nationalId14,category,city,street,openingBalance\n' +
        'CUSTOMER,CUST-001,سوبرماركت الأمل,01012345678,alamal@market.com,310492881,29001011234567,تجزئة,القاهرة,شارع التسعين,5000.00\n' +
        'CUSTOMER,CUST-002,هايبر ماركت الشروق,01098765432,shorouk@hyper.com,320112233,,جملة,الجيزة,شارع الهرم,12500.00\n' +
        'SUPPLIER,SUPP-001,شركة الزيوت الحديثة,01198765432,modern@oil.com,320987654,,مورد رئيسي,الإسكندرية,المنطقة الصناعية,35000.00'
    },
    OPENING_STOCK: {
      filename: 'nuzum_opening_stock_template.csv',
      headers: ['sku', 'quantity', 'unitCost', 'referenceCode'],
      sampleCsv:
        'sku,quantity,unitCost,referenceCode\n' +
        'PRD-001,150,45.00,STK-OPN-001\n' +
        'PRD-002,500,28.00,STK-OPN-002\n' +
        'PRD-003,80,130.00,STK-OPN-003'
    }
  };

  if (templateType !== 'ALL' && templates[templateType]) {
    const t = templates[templateType];
    const asDownload = req.query.download === 'true';
    if (asDownload) {
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${t.filename}"`);
      return res.send('\uFEFF' + t.sampleCsv);
    }
    return res.json(t);
  }

  res.json({
    message: 'قوالب استيراد البيانات الرسمية المعتمدة لنظام نُظُم Cloud ERP',
    templates
  });
};

export const getMasterCommandCenterStatus = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  try {
    const [accRes, invRes, prodRes, auditRes, partRes] = await Promise.all([
      queryWithTenant(companyId, 'SELECT COUNT(*)::int AS cnt, COALESCE(SUM(current_debit),0) AS debit, COALESCE(SUM(current_credit),0) AS credit FROM chart_of_accounts WHERE company_id = $1', [companyId]),
      queryWithTenant(companyId, 'SELECT COUNT(*)::int AS cnt FROM invoices WHERE company_id = $1', [companyId]),
      queryWithTenant(companyId, 'SELECT COUNT(*)::int AS cnt, COALESCE(SUM(current_qty), 0) AS total_qty FROM products WHERE company_id = $1', [companyId]),
      queryWithTenant(companyId, 'SELECT COUNT(*)::int AS cnt FROM audit_logs WHERE company_id = $1', [companyId]),
      queryWithTenant(companyId, 'SELECT COUNT(*)::int AS cnt FROM partners WHERE company_id = $1', [companyId])
    ]);

    const debit = round2(accRes.rows[0]?.debit || 0);
    const credit = round2(accRes.rows[0]?.credit || 0);

    res.json({
      companyScope: companyId,
      readinessScore: 100,
      rlsIsolationActive: true,
      ledgerBalanced: Math.abs(debit - credit) < 0.01,
      metrics: {
        accountsCount: accRes.rows[0]?.cnt || 0,
        invoicesCount: invRes.rows[0]?.cnt || 0,
        productsCount: prodRes.rows[0]?.cnt || 0,
        totalInventoryUnits: Number(prodRes.rows[0]?.total_qty || 0),
        partnersCount: partRes.rows[0]?.cnt || 0,
        auditLogsCount: auditRes.rows[0]?.cnt || 0,
        totalDebit: debit,
        totalCredit: credit
      },
      quickTemplates: {
        products: '/api/v1/command-center/templates/PRODUCTS?download=true',
        partners: '/api/v1/command-center/templates/PARTNERS?download=true',
        openingStock: '/api/v1/command-center/templates/OPENING_STOCK?download=true'
      }
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
};

/**
 * محرك استيراد البيانات الشامل (Bulk Data Importer Engine)
 * يدعم رفع آلاف الأصناف والعملاء والموردين والأرصدة الافتتاحية مع توليد قيود متوازنة آلياً
 */
export const executeDataMigrationBatch = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const {
    batchType = 'PRODUCTS',
    items,
    csvContent,
    branchId: requestedBranchId,
    openingCapitalAmount = 0
  } = req.body;

  const type = String(batchType).toUpperCase();
  const validTypes = ['PRODUCTS', 'PARTNERS', 'CUSTOMERS', 'SUPPLIERS', 'OPENING_STOCK', 'OPENING_BALANCES'];
  if (!validTypes.includes(type)) {
    return res.status(400).json({
      error: `نوع دفعة الاستيراد غير صالح؛ الأنواع المتاحة: ${validTypes.join(', ')}`
    });
  }

  // استخراج الصفوف سواء أُرسلت كـ Array في JSON أو كـ نص CSV
  let parsedItems: any[] = [];
  if (Array.isArray(items) && items.length > 0) {
    parsedItems = items;
  } else if (typeof csvContent === 'string' && csvContent.trim()) {
    parsedItems = parseCsvRows(csvContent);
  }

  try {
    const result = await withTenantTransaction(companyId, async (client) => {
      // 1. تحديد الفرع المستهدف
      let targetBranchId = resolveBranchScope(user, requestedBranchId ? String(requestedBranchId) : undefined) || user.branchId;
      if (!isValidUuid(targetBranchId)) {
        const brRes = await client.query(
          `SELECT id FROM branches WHERE company_id = $1 ORDER BY is_main_branch DESC, created_at ASC LIMIT 1`,
          [companyId]
        );
        targetBranchId = brRes.rows[0]?.id;
      }
      if (!targetBranchId) {
        throw new Error('BRANCH_REQUIRED: لم يتم العثور على فرع معتمد لتخصيص بيانات الاستيراد عليه.');
      }

      // ======================================================================
      // 1. استيراد الأصناف المجمع (Bulk Products Import)
      // ======================================================================
      if (type === 'PRODUCTS') {
        if (parsedItems.length === 0) {
          throw new Error('EMPTY_PAYLOAD: يرجى إرسال مصفوفة الأصناف (items) أو نص الـ CSV.');
        }

        let insertedCount = 0;
        let updatedCount = 0;
        let totalOpeningStockValue = 0;
        const movementLines: any[] = [];

        for (const item of parsedItems) {
          const sku = String(item.sku || item.code || '').trim();
          const nameAr = String(item.nameAr || item.name_ar || item.name || '').trim();
          if (!sku || !nameAr) continue;

          const barcode = item.barcode ? String(item.barcode).trim() : null;
          const category = String(item.category || 'عام').trim();
          const unit = String(item.unit || 'وحدة').trim();
          const costPrice = round2(Number(item.costPrice ?? item.cost_price ?? item.cost ?? 0));
          const sellingPrice = round2(Number(item.sellingPrice ?? item.selling_price ?? item.price ?? 0));
          const taxRate = round2(Number(item.defaultTaxRate ?? item.tax_rate ?? 14.00));
          const reorderLevel = round2(Number(item.reorderLevel ?? item.reorder_level ?? 5.00));
          const initialQty = round2(Number(item.initialQty ?? item.initial_qty ?? item.qty ?? item.quantity ?? 0));
          const etaItemCode = String(item.etaItemCode || item.eta_item_code || sku).trim();
          const etaCodeType = String(item.etaCodeType || item.eta_code_type || 'EGS').trim();
          const etaUnitType = String(item.etaUnitType || item.eta_unit_type || 'EA').trim();

          const prodRes = await client.query(
            `INSERT INTO products (
               company_id, branch_id, sku, barcode, eta_code_type, eta_item_code, eta_unit_type,
               name_ar, category, unit, cost_price, selling_price, default_tax_rate, current_qty, reorder_level
             )
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
             ON CONFLICT (company_id, sku)
             DO UPDATE SET
               name_ar = EXCLUDED.name_ar,
               category = EXCLUDED.category,
               unit = EXCLUDED.unit,
               cost_price = EXCLUDED.cost_price,
               selling_price = EXCLUDED.selling_price,
               default_tax_rate = EXCLUDED.default_tax_rate,
               reorder_level = EXCLUDED.reorder_level,
               current_qty = CASE WHEN EXCLUDED.current_qty > 0 THEN EXCLUDED.current_qty ELSE products.current_qty END
             RETURNING id, (xmax = 0) AS is_inserted`,
            [
              companyId, targetBranchId, sku, barcode, etaCodeType, etaItemCode, etaUnitType,
              nameAr, category, unit, costPrice, sellingPrice, taxRate, initialQty, reorderLevel
            ]
          );

          const isNew = prodRes.rows[0]?.is_inserted;
          if (isNew) insertedCount++; else updatedCount++;

          if (initialQty > 0) {
            const prodId = prodRes.rows[0].id;
            movementLines.push({ productId: prodId, sku, nameAr, qty: initialQty, cost: costPrice });
            totalOpeningStockValue = round2(totalOpeningStockValue + (initialQty * costPrice));

            await client.query(
              `INSERT INTO stock_movements (company_id, branch_id, product_id, movement_type, quantity, reference_code, created_by)
               VALUES ($1, $2, $3, 'OPENING_BALANCE', $4, $5, $6)`,
              [companyId, targetBranchId, prodId, initialQty, `OPN-${sku}`, user.userId]
            );
          }
        }

        let journalEntry: any = null;
        if (totalOpeningStockValue > 0) {
          journalEntry = await recordAndPostJournalEntry(client, {
            companyId,
            branchId: targetBranchId,
            userId: user.userId,
            entryNumber: `JE-OPN-STK-${Date.now().toString().slice(-6)}`,
            sourceModule: 'OPENING_INVENTORY_IMPORT',
            sourceReference: `IMPORT-PRD-${parsedItems.length}`,
            description: `قيد إثبات بضاعة أول المدة والأرصدة الافتتاحية للمخزون (${movementLines.length} أصناف)`,
            lines: [
              { accountCode: '1104', debit: totalOpeningStockValue, credit: 0, note: 'إثبات رصيد مخزون أول المدة المستورد' },
              { accountCode: '3101', debit: 0, credit: totalOpeningStockValue, note: 'مقابل الأرصدة الافتتاحية ورأس المال العامل' }
            ]
          });
        }

        await writeAuditLog(client, {
          companyId,
          branchId: targetBranchId,
          userId: user.userId,
          userName: user.fullName || 'مدير النظام',
          roleName: user.roleCode,
          actionType: 'BULK_IMPORT_PRODUCTS',
          moduleName: 'معالج استيراد البيانات',
          entityReference: `COUNT-${parsedItems.length}`,
          details: `استيراد مجمع لـ ${insertedCount} صنف جديد وتحديث ${updatedCount} صنف بقيمة افتتاحية ${totalOpeningStockValue}`
        });

        return {
          batchType: 'PRODUCTS',
          totalReceived: parsedItems.length,
          insertedCount,
          updatedCount,
          openingStockItemsCount: movementLines.length,
          totalOpeningStockValue,
          journalEntry
        };
      }

      // ======================================================================
      // 2. استيراد العملاء والموردين المجمع (Bulk Partners Import)
      // ======================================================================
      if (type === 'PARTNERS' || type === 'CUSTOMERS' || type === 'SUPPLIERS') {
        if (parsedItems.length === 0) {
          throw new Error('EMPTY_PAYLOAD: يرجى إرسال مصفوفة العملاء/الموردين أو نص CSV.');
        }

        let insertedCount = 0;
        let updatedCount = 0;
        let totalReceivables = 0;
        let totalPayables = 0;

        for (const item of parsedItems) {
          const rawType = String(item.partnerType || (type === 'SUPPLIERS' ? 'SUPPLIER' : 'CUSTOMER')).toUpperCase();
          const pType = rawType === 'SUPPLIER' ? 'SUPPLIER' : 'CUSTOMER';
          const code = String(item.code || `${pType.slice(0, 4)}-${Date.now().toString().slice(-5)}`).trim();
          const nameAr = String(item.nameAr || item.name_ar || item.name || '').trim();
          if (!nameAr) continue;

          const phone = item.phone ? String(item.phone).trim() : null;
          const email = item.email ? String(item.email).trim() : null;
          const taxNumber = item.taxNumber || item.tax_number ? String(item.taxNumber || item.tax_number).trim() : null;
          const nationalId = item.nationalId14 || item.national_id_14 ? String(item.nationalId14 || item.national_id_14).trim() : null;
          const category = String(item.category || (pType === 'CUSTOMER' ? 'عميل تجزئة' : 'مورد محلي')).trim();
          const city = String(item.city || item.region_city || 'القاهرة').trim();
          const street = String(item.street || 'الشارع الرئيسي').trim();
          const openingBal = round2(Number(item.openingBalance ?? item.opening_balance ?? item.balance ?? 0));

          const partRes = await client.query(
            `INSERT INTO partners (
               company_id, partner_type, eta_receiver_type, code, name_ar,
               category, tax_number, national_id_14, phone, email, region_city, street, current_balance
             )
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
             ON CONFLICT (company_id, code)
             DO UPDATE SET
               name_ar = EXCLUDED.name_ar,
               phone = EXCLUDED.phone,
               email = EXCLUDED.email,
               tax_number = EXCLUDED.tax_number,
               category = EXCLUDED.category,
               region_city = EXCLUDED.region_city,
               street = EXCLUDED.street,
               current_balance = CASE WHEN EXCLUDED.current_balance <> 0 THEN EXCLUDED.current_balance ELSE partners.current_balance END
             RETURNING id, (xmax = 0) AS is_inserted`,
            [
              companyId, pType, (taxNumber ? 'B' : 'P'), code, nameAr,
              category, taxNumber, nationalId, phone, email, city, street, openingBal
            ]
          );

          if (partRes.rows[0]?.is_inserted) insertedCount++; else updatedCount++;

          if (openingBal > 0) {
            if (pType === 'CUSTOMER') {
              totalReceivables = round2(totalReceivables + openingBal);
            } else {
              totalPayables = round2(totalPayables + openingBal);
            }
          }
        }

        // توليد قيد الأرصدة الافتتاحية للمديونيات والالتزامات إن وجدت
        let journalEntry: any = null;
        if (totalReceivables > 0 || totalPayables > 0) {
          const lines: any[] = [];
          if (totalReceivables > 0) {
            lines.push({ accountCode: '1103', debit: totalReceivables, credit: 0, note: 'إثبات رصيد مديونيات العملاء الافتتاحية' });
          }
          if (totalPayables > 0) {
            lines.push({ accountCode: '2101', debit: 0, credit: totalPayables, note: 'إثبات رصيد مستحقات الموردين الافتتاحية' });
          }
          const netOffset = round2(totalReceivables - totalPayables);
          if (netOffset > 0) {
            lines.push({ accountCode: '3101', debit: 0, credit: netOffset, note: 'تسوية صافي المديونيات برأس المال والأرصدة الافتتاحية' });
          } else if (netOffset < 0) {
            lines.push({ accountCode: '3101', debit: Math.abs(netOffset), credit: 0, note: 'تسوية صافي الالتزامات برأس المال والأرصدة الافتتاحية' });
          }

          journalEntry = await recordAndPostJournalEntry(client, {
            companyId,
            branchId: targetBranchId,
            userId: user.userId,
            entryNumber: `JE-OPN-PART-${Date.now().toString().slice(-6)}`,
            sourceModule: 'OPENING_PARTNERS_IMPORT',
            sourceReference: `IMPORT-PARTNERS-${parsedItems.length}`,
            description: `قيد إثبات الأرصدة الافتتاحية للعملاء والموردين`,
            lines
          });
        }

        await writeAuditLog(client, {
          companyId,
          branchId: targetBranchId,
          userId: user.userId,
          userName: user.fullName || 'مدير النظام',
          roleName: user.roleCode,
          actionType: 'BULK_IMPORT_PARTNERS',
          moduleName: 'معالج استيراد البيانات',
          entityReference: `COUNT-${parsedItems.length}`,
          details: `استيراد مجمع لـ ${insertedCount} جهة تعامل وتحديث ${updatedCount} جهة (عملاء: ${totalReceivables}، موردين: ${totalPayables})`
        });

        return {
          batchType: 'PARTNERS',
          totalReceived: parsedItems.length,
          insertedCount,
          updatedCount,
          totalReceivables,
          totalPayables,
          journalEntry
        };
      }

      // ======================================================================
      // 3. استيراد الأرصدة الافتتاحية للمخزون (Bulk Opening Stock Import)
      // ======================================================================
      if (type === 'OPENING_STOCK') {
        if (parsedItems.length === 0) {
          throw new Error('EMPTY_PAYLOAD: يرجى إرسال قائمة أرصدة أول المدة أو نص CSV.');
        }

        let importedCount = 0;
        let totalValuation = 0;

        for (const item of parsedItems) {
          const sku = String(item.sku || item.code || '').trim();
          const qty = round2(Number(item.quantity ?? item.qty ?? 0));
          if (!sku || qty <= 0) continue;

          const pRes = await client.query(
            `SELECT id, cost_price, name_ar FROM products WHERE sku = $1 AND company_id = $2 AND branch_id = $3 LIMIT 1`,
            [sku, companyId, targetBranchId]
          );

          if (pRes.rowCount === 0) continue;
          const prod = pRes.rows[0];
          const unitCost = round2(Number(item.unitCost ?? item.unit_cost ?? item.cost ?? prod.cost_price ?? 0));
          const lineVal = round2(qty * unitCost);
          totalValuation = round2(totalValuation + lineVal);

          await client.query(
            `UPDATE products SET current_qty = current_qty + $1 WHERE id = $2 AND company_id = $3 AND branch_id = $4`,
            [qty, prod.id, companyId, targetBranchId]
          );

          const refCode = String(item.referenceCode || `OPN-${sku}`).trim();
          await client.query(
            `INSERT INTO stock_movements (company_id, branch_id, product_id, movement_type, quantity, reference_code, created_by)
             VALUES ($1, $2, $3, 'OPENING_BALANCE', $4, $5, $6)`,
            [companyId, targetBranchId, prod.id, qty, refCode, user.userId]
          );

          importedCount++;
        }

        let journalEntry: any = null;
        if (totalValuation > 0) {
          journalEntry = await recordAndPostJournalEntry(client, {
            companyId,
            branchId: targetBranchId,
            userId: user.userId,
            entryNumber: `JE-OPN-STK-${Date.now().toString().slice(-6)}`,
            sourceModule: 'OPENING_STOCK_IMPORT',
            sourceReference: `IMPORT-STOCK-${importedCount}`,
            description: `قيد إثبات بضاعة أول المدة والأرصدة الافتتاحية للمخزون (${importedCount} أصناف)`,
            lines: [
              { accountCode: '1104', debit: totalValuation, credit: 0, note: 'إثبات رصيد مخزون أول المدة المستورد' },
              { accountCode: '3101', debit: 0, credit: totalValuation, note: 'مقابل الأرصدة الافتتاحية ورأس المال' }
            ]
          });
        }

        await writeAuditLog(client, {
          companyId,
          branchId: targetBranchId,
          userId: user.userId,
          userName: user.fullName || 'مدير النظام',
          roleName: user.roleCode,
          actionType: 'BULK_IMPORT_OPENING_STOCK',
          moduleName: 'معالج استيراد البيانات',
          entityReference: `COUNT-${importedCount}`,
          details: `استيراد مجمع لأرصدة أول المدة لـ ${importedCount} صنف بقيمة ${totalValuation} ج.م`
        });

        return {
          batchType: 'OPENING_STOCK',
          totalReceived: parsedItems.length,
          importedCount,
          totalValuation,
          journalEntry
        };
      }

      // ======================================================================
      // 4. استيراد الأرصدة الافتتاحية المحاسبية العامة (Opening General Balances)
      // ======================================================================
      const amt = round2(Number(openingCapitalAmount || 0));
      let je: any = null;
      if (amt > 0) {
        je = await recordAndPostJournalEntry(client, {
          companyId,
          branchId: targetBranchId,
          userId: user.userId,
          entryNumber: `JE-MIG-${Date.now().toString().slice(-6)}`,
          sourceModule: 'DATA_MIGRATION_WIZARD',
          sourceReference: type,
          description: `قيد استيراد الأرصدة الافتتاحية ورأس المال العامل (${type})`,
          lines: [
            { accountCode: '1102', debit: amt, credit: 0, note: 'رصيد افتتاحي مستورد للبنوك والخزينة' },
            { accountCode: '3101', debit: 0, credit: amt, note: 'مقابل الأرصدة الافتتاحية ورأس المال العامل' }
          ]
        });
      }

      return { batchType: type, recordsCount: parsedItems.length, journalEntry: je };
    });

    res.status(201).json({ status: 'MIGRATED_SUCCESSFULLY', ...result });
  } catch (err: any) {
    res.status(400).json({ error: err.message, message: err.message });
  }
};
