import { Request, Response } from 'express';
import { withTenantTransaction, writeAuditLog } from '../config/db';
import { recordAndPostJournalEntry, round2 } from '../services/ledgerService';

// ============================================================================
// الأولوية 3 (الجزء الثاني): المقاولات والمستخلصات، العقارات، والأصول الثابتة والإهلاك
// تم الإصلاح: استخدام withTenantTransaction (RLS) + recordAndPostJournalEntry (سطور القيد) + round2
// ============================================================================

export const issueContractingClaim = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const { projectId, projectCode, projectName, clientName, contractValue, claimAmount, newCompletionPct } = req.body;
  const amt = round2(claimAmount);

  if (amt <= 0) {
    return res.status(400).json({ error: 'قيمة المستخلص يجب أن تكون أكبر من صفر', message: 'قيمة المستخلص يجب أن تكون أكبر من صفر' });
  }

  try {
    const result = await withTenantTransaction(companyId, async (client) => {
      let prjRes;
      if (projectId) {
        prjRes = await client.query(
          `UPDATE contracting_projects
           SET billed_amount = ROUND(billed_amount + $1, 2),
               completion_pct = LEAST(100, COALESCE($2, completion_pct + 5))
           WHERE id = $3 AND company_id = $4
           RETURNING *`,
          [amt, newCompletionPct ?? null, projectId, companyId]
        );
      } else {
        const code = projectCode || 'PRJ-2026-01';
        prjRes = await client.query(
          `INSERT INTO contracting_projects
           (company_id, branch_id, project_code, project_name, client_name, contract_value, billed_amount, completion_pct, status)
           VALUES ($1, $2, $3, $4, $5, $6, $7, COALESCE($8, 25), 'IN_PROGRESS')
           ON CONFLICT (company_id, project_code)
           DO UPDATE SET billed_amount = ROUND(contracting_projects.billed_amount + $7, 2),
                         completion_pct = LEAST(100, COALESCE($8, contracting_projects.completion_pct + 5))
           RETURNING *`,
          [
            companyId,
            user.branchId,
            code,
            projectName || 'مشروع مقاولات معتمد',
            clientName || 'جهة إسناد مشاريع',
            round2(contractValue || amt * 4),
            amt,
            newCompletionPct ?? null
          ]
        );
      }

      if (prjRes.rowCount === 0) {
        throw new Error('PROJECT_NOT_FOUND: المشروع غير موجود ضمن بيانات هذه الشركة');
      }

      const project = prjRes.rows[0];
      const entryNumber = `JE-CLM-${Date.now().toString().slice(-6)}`;

      // مزامنة دفتر مساعد العملاء (AR Subledger Parity 1103 === partners.current_balance)
      const targetClientName = String(project.client_name || clientName || 'جهة إسناد مشاريع').trim();
      let partnerRes = await client.query(
        `SELECT id FROM partners
         WHERE company_id = $1 AND partner_type = 'CUSTOMER' AND name_ar = $2
         ORDER BY created_at ASC LIMIT 1 FOR UPDATE`,
        [companyId, targetClientName]
      );
      let resolvedPartnerId = partnerRes.rows[0]?.id;
      if (!resolvedPartnerId) {
        const pCode = `CUST-PRJ-${String(project.project_code || Date.now()).slice(-8).toUpperCase()}`;
        const insPartner = await client.query(
          `INSERT INTO partners (company_id, partner_type, eta_receiver_type, code, name_ar, category, current_balance)
           VALUES ($1, 'CUSTOMER', 'B', $2, $3, 'قطاع المقاولات', 0)
           ON CONFLICT (company_id, code) DO UPDATE SET name_ar = partners.name_ar
           RETURNING id`,
          [companyId, pCode, targetClientName]
        );
        resolvedPartnerId = insPartner.rows[0]?.id;
      }

      const je = await recordAndPostJournalEntry(client, {
        companyId,
        branchId: user.branchId,
        userId: user.userId,
        entryNumber,
        sourceModule: 'CONTRACTING_CLAIM',
        sourceReference: project.project_code,
        description: `اعتماد مستخلص جاري لمشروع (${project.project_name})`,
        lines: [
          { accountCode: '1103', debit: amt, credit: 0, note: `استحقاق مستخلص أعمال مشروع (${project.project_code})` },
          { accountCode: '4102', debit: 0, credit: amt, note: `إيرادات مستخلصات المقاولات المعتمدة (${project.project_name})` }
        ]
      });

      if (resolvedPartnerId) {
        await client.query(
          `UPDATE partners SET current_balance = ROUND(current_balance + $1, 2) WHERE id = $2 AND company_id = $3`,
          [amt, resolvedPartnerId, companyId]
        );
      }

      await writeAuditLog(client, {
        companyId,
        branchId: user.branchId,
        userId: user.userId,
        userName: user.fullName || 'مدير المشروعات والحسابات',
        roleName: user.roleCode,
        actionType: 'PROJECT_CLAIM',
        moduleName: 'المشاريع والمقاولات',
        entityReference: project.project_code,
        details: `إصدار مستخلص أعمال بقيمة ${amt} وترحيل القيد المتوازن (${je.entryNumber})`
      });

      return { project, entryNumber: je.entryNumber, journalEntry: je };
    });

    res.status(201).json(result);
  } catch (err: any) {
    const status = err.message?.startsWith('PROJECT_NOT_FOUND') ? 404 : 500;
    res.status(status).json({ error: err.message, message: err.message });
  }
};

export const runFixedAssetsDepreciation = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;

  try {
    const result = await withTenantTransaction(companyId, async (client) => {
      const existingMonthRun = await client.query(
        `SELECT id, entry_number
         FROM journal_entries
         WHERE company_id = $1
           AND source_module = 'DEPRECIATION'
           AND status = 'POSTED'
           AND date_trunc('month', entry_date) = date_trunc('month', CURRENT_DATE)
         LIMIT 1`,
        [companyId]
      );
      if ((existingMonthRun.rowCount ?? 0) > 0) {
        throw new Error(
          `DEPRECIATION_ALREADY_POSTED_FOR_MONTH: تم احتساب وترحيل قسط إهلاك الأصول الثابتة لهذا الشهر مسبقاً بالقيد (${existingMonthRun.rows[0].entry_number}).`
        );
      }

      const assetsRes = await client.query(
        `SELECT * FROM fixed_assets WHERE company_id = $1 AND net_book_value > 0 FOR UPDATE`,
        [companyId]
      );

      let totalDepreciation = 0;
      for (const asset of assetsRes.rows) {
        const monthlyDep = round2((Number(asset.purchase_cost) * (Number(asset.depreciation_rate) / 100)) / 12);
        const actualDep = round2(Math.min(monthlyDep, Number(asset.net_book_value)));
        if (actualDep > 0) {
          totalDepreciation = round2(totalDepreciation + actualDep);
          await client.query(
            `UPDATE fixed_assets
             SET accumulated_depreciation = ROUND(accumulated_depreciation + $1, 2),
                 net_book_value = ROUND(net_book_value - $1, 2)
             WHERE id = $2 AND company_id = $3`,
            [actualDep, asset.id, companyId]
          );
        }
      }

      if (totalDepreciation <= 0) {
        return { totalDepreciation: 0, entryNumber: null, message: 'لا توجد أصول ثابتة قابلة للإهلاك حالياً.' };
      }

      const coaCheck = await client.query(
        `SELECT account_code FROM chart_of_accounts
         WHERE company_id = $1 AND account_code IN ('5104', '5103', '1202', '1201') AND is_postable = TRUE`,
        [companyId]
      );
      const availCodes = new Set((coaCheck.rows || []).map((r: any) => String(r.account_code)));
      const depExpenseAccount = availCodes.has('5104') ? '5104' : '5103';
      const accumDepAccount = availCodes.has('1202') ? '1202' : '1201';

      const currentMonthKey = new Date().toISOString().slice(0, 7);
      const entryNumber = `JE-DEP-${currentMonthKey}-${Date.now().toString().slice(-4)}`;
      const je = await recordAndPostJournalEntry(client, {
        companyId,
        branchId: user.branchId,
        userId: user.userId,
        entryNumber,
        sourceModule: 'DEPRECIATION',
        sourceReference: `MONTHLY_DEPRECIATION_${currentMonthKey}`,
        description: `قسط إهلاك الأصول الثابتة الدوري المعتمد لشهر (${currentMonthKey})`,
        lines: [
          { accountCode: depExpenseAccount, debit: totalDepreciation, credit: 0, note: 'مصروف إهلاك الأصول الثابتة للفترة' },
          { accountCode: accumDepAccount, debit: 0, credit: totalDepreciation, note: 'مجمع إهلاك الأصول الثابتة للفترة' }
        ]
      });

      await writeAuditLog(client, {
        companyId,
        branchId: user.branchId,
        userId: user.userId,
        userName: user.fullName || 'محاسب الأصول',
        roleName: user.roleCode,
        actionType: 'ASSET_DEPRECIATION',
        moduleName: 'الأصول الثابتة',
        entityReference: je.entryNumber,
        details: `احتساب وترحيل قسط إهلاك الأصول الدوري بقيمة ${totalDepreciation}`
      });

      return { totalDepreciation, entryNumber: je.entryNumber, journalEntry: je };
    });

    res.json(result);
  } catch (err: any) {
    const status = err.message?.startsWith('DEPRECIATION_ALREADY_POSTED_FOR_MONTH') ? 409 : 500;
    res.status(status).json({ error: err.message, message: err.message });
  }
};
