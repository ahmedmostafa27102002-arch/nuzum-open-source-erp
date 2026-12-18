import { Request, Response } from 'express';
import { queryWithTenant, withTenantTransaction, writeAuditLog } from '../config/db';
import { recordAndPostJournalEntry, round2 } from '../services/ledgerService';
import { isValidUuid } from '../middleware/rbac';

// 1. استعراض سجل الأصول الثابتة ومؤشرات القيمة الدفترية ومجمع الإهلاك
export const listFixedAssets = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const status = req.query.status as string;
  const category = req.query.category as string;
  const costCenterId = req.query.costCenterId as string;

  try {
    let sql = `
      SELECT 
        fa.*,
        b.name_ar AS branch_name,
        b.code AS branch_code,
        cc.name_ar AS cost_center_name,
        cc.code AS cost_center_code
      FROM fixed_assets fa
      LEFT JOIN branches b ON b.id = fa.branch_id
      LEFT JOIN cost_centers cc ON cc.id = fa.cost_center_id
      WHERE fa.company_id = $1
    `;
    const params: any[] = [companyId];
    let paramIndex = 2;

    if (status) {
      sql += ` AND fa.status = $${paramIndex++}`;
      params.push(status);
    }
    if (category) {
      sql += ` AND fa.category = $${paramIndex++}`;
      params.push(category);
    }
    if (costCenterId) {
      sql += ` AND fa.cost_center_id = $${paramIndex++}`;
      params.push(costCenterId);
    }

    sql += ` ORDER BY fa.created_at DESC`;

    const result = await queryWithTenant(companyId, sql, params);
    const assets = result.rows;

    let totalPurchaseCost = 0;
    let totalAccumulatedDepreciation = 0;
    let totalNetBookValue = 0;
    let activeAssetsCount = 0;
    let fullyDepreciatedCount = 0;
    let monthlyRunRate = 0;

    for (let i = 0; i < assets.length; i++) {
      const a = assets[i];
      const cost = Number(a.purchase_cost || 0);
      const acc = Number(a.accumulated_depreciation || 0);
      const net = Number(a.net_book_value || 0);
      const rate = Number(a.depreciation_rate || 0);
      const salvage = Number(a.salvage_value || 0);

      totalPurchaseCost += cost;
      totalAccumulatedDepreciation += acc;
      totalNetBookValue += net;

      if (a.status === 'ACTIVE') {
        activeAssetsCount++;
        const depreciable = Math.max(0, cost - salvage);
        const monthly = (depreciable * (rate / 100)) / 12;
        monthlyRunRate += monthly;
      } else if (a.status === 'FULLY_DEPRECIATED') {
        fullyDepreciatedCount++;
      }
    }

    res.json({
      success: true,
      assets,
      kpis: {
        totalAssetsCount: assets.length,
        activeAssetsCount,
        fullyDepreciatedCount,
        totalPurchaseCost: round2(totalPurchaseCost),
        totalAccumulatedDepreciation: round2(totalAccumulatedDepreciation),
        totalNetBookValue: round2(totalNetBookValue),
        monthlyRunRate: round2(monthlyRunRate)
      }
    });
  } catch (err: any) {
    res.status(500).json({ error: 'تعذر جلب سجل الأصول الثابتة: ' + err.message });
  }
};

// 2. تسجيل أصل ثابت جديد وتخصيص مركز التكلفة
export const registerFixedAsset = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const branchId = req.body.branchId || user.branchId;

  const {
    assetCode,
    assetName,
    category = 'EQUIPMENT',
    costCenterId,
    purchaseDate = new Date().toISOString().slice(0, 10),
    purchaseCost,
    salvageValue = 0,
    depreciationRate = 10,
    usefulLifeMonths = 60,
    postAcquisitionJournal = false,
    creditAccountCode = '1102'
  } = req.body;

  if (!assetCode || !assetName || !purchaseCost) {
    return res.status(400).json({ error: 'بيانات الأصل غير مكتملة (كود الأصل، اسم الأصل، وتكلفة الشراء حقول مطلوبة).' });
  }

  const numCost = round2(Number(purchaseCost));
  const numSalvage = round2(Number(salvageValue || 0));
  const numRate = Number(depreciationRate);

  if (numCost <= 0) {
    return res.status(400).json({ error: 'تكلفة شراء الأصل يجب أن تكون أكبر من صفر.' });
  }
  if (numSalvage < 0 || numSalvage >= numCost) {
    return res.status(400).json({ error: 'القيمة التخريدية يجب أن تكون موجبة وأقل من تكلفة الشراء.' });
  }
  if (numRate <= 0 || numRate > 100) {
    return res.status(400).json({ error: 'نسبة الإهلاك السنوية يجب أن تكون بين 1% و 100%.' });
  }

  try {
    const dupCheck = await queryWithTenant(
      companyId,
      `SELECT id FROM fixed_assets WHERE company_id = $1 AND asset_code = $2`,
      [companyId, String(assetCode).trim()]
    );
    if (dupCheck.rows.length > 0) {
      return res.status(400).json({ error: `كود الأصل (${assetCode}) مسجل مسبقاً في الشركة.` });
    }

    let resolvedCostCenterId: string | null = null;
    if (costCenterId) {
      if (isValidUuid(costCenterId)) {
        resolvedCostCenterId = costCenterId;
      } else {
        const ccLookup = await queryWithTenant(
          companyId,
          `SELECT id FROM cost_centers WHERE company_id = $1 AND (code = $2 OR name_ar = $2) LIMIT 1`,
          [companyId, String(costCenterId).trim()]
        );
        if (ccLookup.rows.length > 0) {
          resolvedCostCenterId = ccLookup.rows[0].id;
        }
      }
    }

    const result = await withTenantTransaction(companyId, async (client) => {
      let je = null;

      // قيد شراء وحيازة الأصل اختياري: مدين 1201 (أصول ثابتة) / دائن 1102 (البنك) أو 2101 (الموردين)
      if (postAcquisitionJournal) {
        const jeNumber = `JE-AST-${Date.now().toString().slice(-6)}`;
        je = await recordAndPostJournalEntry(client, {
          companyId,
          branchId,
          userId: user.userId,
          entryNumber: jeNumber,
          sourceModule: 'FIXED_ASSETS',
          sourceReference: String(assetCode),
          description: `إثبات حيازة وشراء أصل ثابت (${assetName}) - كود (${assetCode})`,
          lines: [
            { accountCode: '1201', debit: numCost, credit: 0, note: `شراء أصل ثابت جديد (${assetName})` },
            { accountCode: creditAccountCode, debit: 0, credit: numCost, note: `سداد قيمة شراء الأصل الثابت (${assetCode})` }
          ]
        });
      }

      const insRes = await client.query(
        `INSERT INTO fixed_assets 
         (company_id, branch_id, asset_code, asset_name, category, cost_center_id, purchase_date, purchase_cost, salvage_value, depreciation_rate, useful_life_months, accumulated_depreciation, net_book_value, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 0.00, $8, 'ACTIVE')
         RETURNING *`,
        [
          companyId,
          branchId,
          String(assetCode).trim(),
          String(assetName).trim(),
          category,
          resolvedCostCenterId,
          purchaseDate,
          numCost,
          numSalvage,
          numRate,
          usefulLifeMonths
        ]
      );

      const savedAsset = insRes.rows[0];

      await writeAuditLog(client, {
        companyId,
        branchId,
        userId: user.userId,
        userName: user.fullName || 'محاسب الأصول',
        roleName: user.roleCode || 'USER',
        actionType: 'FIXED_ASSET_REGISTERED',
        moduleName: 'الأصول الثابتة',
        entityReference: String(savedAsset.id),
        details: JSON.stringify({
          assetCode,
          assetName,
          cost: numCost,
          rate: numRate,
          costCenterId
        })
      });

      return { asset: savedAsset, journalEntry: je };
    });

    res.status(201).json({
      success: true,
      message: 'تم تسجيل الأصل الثابت بنجاح.',
      asset: result.asset,
      journalEntry: result.journalEntry
    });
  } catch (err: any) {
    res.status(500).json({ error: 'تعذر تسجيل الأصل الثابت: ' + err.message });
  }
};

// 3. معاينة قسط الإهلاك الشهري التقديري لكل أصل ومركز تكلفة قبل الترحيل
export const previewMonthlyDepreciation = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const month = (req.query.month as string || new Date().toISOString().slice(0, 7)).trim(); // YYYY-MM

  try {
    // 1. التحقق إن كان هذا الشهر تم ترحيل إهلاكه مسبقاً
    const existingRun = await queryWithTenant(
      companyId,
      `SELECT r.*, je.entry_number, je.entry_number as journal_entry_number
       FROM asset_depreciation_runs r
       LEFT JOIN journal_entries je ON je.id = r.journal_entry_id
       WHERE r.company_id = $1 AND r.month_label = $2`,
      [companyId, month]
    );

    if (existingRun.rows.length > 0) {
      const run = existingRun.rows[0];
      const entryNum = run.entry_number || run.journal_entry_number || 'مسجل مسبقاً';
      return res.json({
        success: true,
        alreadyRun: true,
        month,
        message: `تم اعتماد وترحيل إهلاك شهر (${month}) مسبقاً بالقيد رقم (${entryNum}).`,
        entryNumber: entryNum,
        journal_entry_number: entryNum,
        run
      });
    }

    // 2. جلب الأصول القابلة للإهلاك
    const assetsRes = await queryWithTenant(
      companyId,
      `SELECT 
        fa.*,
        cc.name_ar as cost_center_name,
        cc.code as cost_center_code
       FROM fixed_assets fa
       LEFT JOIN cost_centers cc ON (cc.id = fa.cost_center_id OR cc.code = fa.cost_center_id::text)
       WHERE fa.company_id = $1 AND fa.status = 'ACTIVE' AND fa.net_book_value > COALESCE(fa.salvage_value, 0)
       ORDER BY fa.asset_code ASC`,
      [companyId]
    );

    let totalDepreciation = 0;
    const previewItems: any[] = [];
    const costCenterMap: Record<string, { code: string; name: string; amount: number }> = {};

    for (let i = 0; i < assetsRes.rows.length; i++) {
      const a = assetsRes.rows[i];
      const cost = Number(a.purchase_cost);
      const salvage = Number(a.salvage_value || 0);
      const rate = Number(a.depreciation_rate);
      const net = Number(a.net_book_value);

      const depreciableBase = Math.max(0, cost - salvage);
      const standardMonthly = round2((depreciableBase * (rate / 100)) / 12);
      const maxPossible = round2(Math.max(0, net - salvage));
      const actualDep = round2(Math.min(standardMonthly, maxPossible));

      if (actualDep > 0) {
        totalDepreciation = round2(totalDepreciation + actualDep);
        previewItems.push({
          assetId: a.id,
          assetCode: a.asset_code,
          assetName: a.asset_name,
          category: a.category,
          purchaseCost: cost,
          salvageValue: salvage,
          currentNetValue: net,
          depreciationRate: rate,
          monthlyDepreciation: actualDep,
          newNetValue: round2(net - actualDep),
          willFullyDepreciate: round2(net - actualDep) <= salvage,
          costCenterCode: a.cost_center_code || 'CC-GENERAL',
          costCenterName: a.cost_center_name || 'إدارة عامة'
        });

        const ccKey = a.cost_center_code || 'CC-GENERAL';
        if (!costCenterMap[ccKey]) {
          costCenterMap[ccKey] = {
            code: ccKey,
            name: a.cost_center_name || 'إدارة عامة',
            amount: 0
          };
        }
        costCenterMap[ccKey].amount = round2(costCenterMap[ccKey].amount + actualDep);
      }
    }

    res.json({
      success: true,
      alreadyRun: false,
      month,
      totalDepreciation: round2(totalDepreciation),
      assetsCount: previewItems.length,
      assets: previewItems,
      costCenterBreakdown: Object.values(costCenterMap)
    });
  } catch (err: any) {
    res.status(500).json({ error: 'تعذر معاينة إهلاك الأصول: ' + err.message });
  }
};

// 4. تنفيذ وترحيل قسط الإهلاك الشهري وتوليد القيد المحاسبي المتوازن وتحديث الأستاذ العام ومراكز التكلفة
export const runAndPostMonthlyDepreciation = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const branchId = user.branchId;
  const month = (req.body.month as string || new Date().toISOString().slice(0, 7)).trim(); // YYYY-MM

  try {
    const result = await withTenantTransaction(companyId, async (client) => {
      // 1. منع التكرار لنفس الشهر
      const chk = await client.query(
        `SELECT id FROM asset_depreciation_runs WHERE company_id = $1 AND month_label = $2 FOR UPDATE`,
        [companyId, month]
      );
      if (chk.rows.length > 0) {
        const err: any = new Error(`تم ترحيل إهلاك شهر (${month}) مسبقاً ولا يمكن تكراره.`);
        err.statusCode = 409;
        err.code = 'DEPRECIATION_ALREADY_POSTED';
        throw err;
      }

      // 2. قفل الأصول القابلة للإهلاك
      const assetsRes = await client.query(
        `SELECT 
          fa.*,
          cc.name_ar as cost_center_name,
          cc.code as cost_center_code
         FROM fixed_assets fa
         LEFT JOIN cost_centers cc ON (cc.id = fa.cost_center_id OR cc.code = fa.cost_center_id::text)
         WHERE fa.company_id = $1 AND fa.status = 'ACTIVE' AND fa.net_book_value > COALESCE(fa.salvage_value, 0)
         FOR UPDATE OF fa`,
        [companyId]
      );

      if (assetsRes.rows.length === 0) {
        throw new Error('لا توجد أصول ثابتة قابلة للإهلاك حالياً.');
      }

      let totalDepreciation = 0;
      const executedDetails: any[] = [];
      const costCenterLines: any[] = [];

      for (let i = 0; i < assetsRes.rows.length; i++) {
        const a = assetsRes.rows[i];
        const cost = Number(a.purchase_cost);
        const salvage = Number(a.salvage_value || 0);
        const rate = Number(a.depreciation_rate);
        const net = Number(a.net_book_value);

        const depreciableBase = Math.max(0, cost - salvage);
        const standardMonthly = round2((depreciableBase * (rate / 100)) / 12);
        const maxPossible = round2(Math.max(0, net - salvage));
        const actualDep = round2(Math.min(standardMonthly, maxPossible));

        if (actualDep > 0) {
          totalDepreciation = round2(totalDepreciation + actualDep);
          const newNet = round2(net - actualDep);
          const isFullyDep = newNet <= salvage;

          // تحديث الأصل
          await client.query(
            `UPDATE fixed_assets
             SET accumulated_depreciation = ROUND(accumulated_depreciation + $1, 2),
                 net_book_value = $2,
                 status = CASE WHEN $3 = true THEN 'FULLY_DEPRECIATED' ELSE status END,
                 last_depreciation_date = CURRENT_DATE
             WHERE id = $4 AND company_id = $5`,
            [actualDep, newNet, isFullyDep, a.id, companyId]
          );

          // تحديث المصروف الفعلي لمركز التكلفة
          if (a.cost_center_id) {
            await client.query(
              `UPDATE cost_centers
               SET actual_spent = ROUND(actual_spent + $1, 2)
               WHERE id = $2 AND company_id = $3`,
              [actualDep, a.cost_center_id, companyId]
            );
          }

          executedDetails.push({
            assetId: a.id,
            assetCode: a.asset_code,
            assetName: a.asset_name,
            depreciationAmount: actualDep,
            remainingNetValue: newNet,
            costCenterCode: a.cost_center_code
          });
        }
      }

      if (totalDepreciation <= 0) {
        throw new Error('إجمالي قسط الإهلاك المحسوب صفر.');
      }

      // 3. توليد القيد المحاسبي المتوازن:
      // مدين 5103 (مصروفات إهلاك الأصول الثابتة)
      // دائن 1202 (مجمع إهلاك الأصول الثابتة)
      const jeNumber = `JE-DEP-${Date.now().toString().slice(-6)}`;
      const je = await recordAndPostJournalEntry(client, {
        companyId,
        branchId,
        userId: user.userId,
        entryNumber: jeNumber,
        sourceModule: 'FIXED_ASSETS_DEPRECIATION',
        sourceReference: `DEP-${month}`,
        description: `قسط إهلاك الأصول الثابتة الدوري لشهر (${month}) وتخفيض القيمة الدفترية`,
        lines: [
          {
            accountCode: '5103',
            debit: totalDepreciation,
            credit: 0,
            note: `مصروف إهلاك أصول شهر (${month}) محمل على مراكز التكلفة`
          },
          {
            accountCode: '1202',
            debit: 0,
            credit: totalDepreciation,
            note: `مجمع إهلاك الأصول الثابتة التراكمي لشهر (${month})`
          }
        ]
      });

      // 4. تسجيل الدورة في جدول asset_depreciation_runs
      const runRes = await client.query(
        `INSERT INTO asset_depreciation_runs
         (company_id, branch_id, month_label, journal_entry_id, assets_count, total_depreciation, details_json, run_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         RETURNING *`,
        [
          companyId,
          branchId,
          month,
          je.id,
          executedDetails.length,
          totalDepreciation,
          JSON.stringify(executedDetails),
          user.userId
        ]
      );

      await writeAuditLog(client, {
        companyId,
        branchId,
        userId: user.userId,
        userName: user.fullName || 'محاسب الأصول',
        roleName: user.roleCode || 'USER',
        actionType: 'DEPRECIATION_POSTED',
        moduleName: 'الأصول الثابتة',
        entityReference: String(runRes.rows[0].id),
        details: JSON.stringify({
          month,
          totalDepreciation,
          assetsCount: executedDetails.length,
          journalEntryNumber: je.entryNumber
        })
      });

      return {
        run: runRes.rows[0],
        journalEntry: je,
        totalDepreciation,
        assetsCount: executedDetails.length
      };
    });

    res.status(201).json({
      success: true,
      message: `تم احتساب وترحيل إهلاك شهر (${month}) بنجاح وتوليد القيد المحاسبي (${result.journalEntry.entryNumber}).`,
      totalDepreciation: result.totalDepreciation,
      assetsCount: result.assetsCount,
      journalEntry: result.journalEntry,
      run: result.run
    });
  } catch (err: any) {
    if (err.statusCode === 409 || err.code === 'DEPRECIATION_ALREADY_POSTED' || (err.message && err.message.includes('مسبقاً ولا يمكن تكراره'))) {
      return res.status(409).json({ code: 'DEPRECIATION_ALREADY_POSTED', error: err.message });
    }
    res.status(500).json({ error: 'تعذر ترحيل قسط الإهلاك: ' + err.message });
  }
};

// 5. استعراض مراكز التكلفة وموازناتها وأصولها
export const listCostCenters = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;

  try {
    const result = await queryWithTenant(
      companyId,
      `SELECT 
        cc.*,
        (SELECT COUNT(*) FROM fixed_assets fa WHERE fa.cost_center_id = cc.id) as assigned_assets_count
       FROM cost_centers cc
       WHERE cc.company_id = $1
       ORDER BY cc.code ASC`,
      [companyId]
    );

    res.json({
      success: true,
      costCenters: result.rows
    });
  } catch (err: any) {
    res.status(500).json({ error: 'تعذر جلب مراكز التكلفة: ' + err.message });
  }
};

// 6. إنشاء مركز تكلفة جديد
export const createEnterpriseCostCenter = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const branchId = req.body.branchId || user.branchId;
  const { code, nameAr, annualBudget = 0, managerName } = req.body;

  if (!code || !nameAr) {
    return res.status(400).json({ error: 'كود مركز التكلفة واسمه مطلوبان.' });
  }

  try {
    const dup = await queryWithTenant(
      companyId,
      `SELECT id FROM cost_centers WHERE company_id = $1 AND code = $2`,
      [companyId, String(code).trim()]
    );
    if (dup.rows.length > 0) {
      return res.status(400).json({ error: `كود مركز التكلفة (${code}) مسجل مسبقاً.` });
    }

    const ins = await queryWithTenant(
      companyId,
      `INSERT INTO cost_centers (company_id, branch_id, code, name_ar, annual_budget, actual_spent, manager_name)
       VALUES ($1, $2, $3, $4, $5, 0.00, $6)
       RETURNING *`,
      [companyId, branchId, String(code).trim(), String(nameAr).trim(), round2(Number(annualBudget || 0)), managerName || null]
    );

    res.status(201).json({
      success: true,
      costCenter: ins.rows[0]
    });
  } catch (err: any) {
    res.status(500).json({ error: 'تعذر إنشاء مركز التكلفة: ' + err.message });
  }
};
