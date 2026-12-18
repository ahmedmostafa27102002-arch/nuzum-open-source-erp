import { Request, Response } from 'express';
import { queryWithTenant, withTenantTransaction, writeAuditLog } from '../config/db';
import { recordAndPostJournalEntry, round2 } from '../services/ledgerService';

export const getOkrFieldServiceAndInvestState = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  try {
    const [okrs, missions, investments] = await Promise.all([
      queryWithTenant(companyId, 'SELECT * FROM employee_okr_reviews WHERE company_id = $1 ORDER BY kpi_score DESC', [companyId]),
      queryWithTenant(companyId, 'SELECT * FROM field_service_missions WHERE company_id = $1 ORDER BY mission_code ASC', [companyId]),
      queryWithTenant(companyId, 'SELECT * FROM treasury_investments WHERE company_id = $1 ORDER BY investment_code ASC', [companyId])
    ]);
    res.json({
      companyScope: companyId,
      okrReviews: okrs.rows,
      fieldServiceMissions: missions.rows,
      treasuryInvestments: investments.rows
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message, message: err.message });
  }
};

export const collectTreasuryInvestmentReturn = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const { investmentCode = 'INV-TB-01', instrumentName = 'أذون خزانة وودائع بنكية', principalAmount = 500000, annualYieldPct = 22.5, yieldAmount = 42000 } = req.body;
  const amt = round2(yieldAmount);

  if (amt <= 0) {
    return res.status(400).json({ error: 'قيمة العائد الاستثماري المحصل يجب أن تكون أكبر من صفر' });
  }

  try {
    const result = await withTenantTransaction(companyId, async (client) => {
      const invRes = await client.query(
        `INSERT INTO treasury_investments
         (company_id, investment_code, instrument_name, principal_amount, annual_yield_pct, accrued_return, maturity_date, status)
         VALUES ($1, $2, $3, $4, $5, $6, '2026-12-31', 'YIELD_COLLECTED')
         ON CONFLICT (company_id, investment_code)
         DO UPDATE SET status = 'YIELD_COLLECTED', accrued_return = EXCLUDED.accrued_return
         RETURNING *`,
        [companyId, investmentCode, instrumentName, round2(principalAmount), round2(annualYieldPct), amt]
      );

      const je = await recordAndPostJournalEntry(client, {
        companyId,
        branchId: user.branchId,
        userId: user.userId,
        entryNumber: `JE-YLD-${Date.now().toString().slice(-6)}`,
        sourceModule: 'TREASURY_INVESTMENTS',
        sourceReference: investmentCode,
        description: `تحصيل عوائد استثمارات الخزينة والودائع (${instrumentName} - ${investmentCode})`,
        lines: [
          { accountCode: '1102', debit: amt, credit: 0, note: `إيداع عوائد الاستثمار البنكي (${investmentCode})` },
          { accountCode: '4102', debit: 0, credit: amt, note: `إيرادات عوائد أذون الخزانة والودائع الاستثمارية` }
        ]
      });

      await writeAuditLog(client, {
        companyId,
        branchId: user.branchId,
        userId: user.userId,
        userName: user.fullName || 'مدير الاستثمار والخزينة',
        roleName: user.roleCode,
        actionType: 'INVESTMENT_YIELD_COLLECTED',
        moduleName: 'استثمارات الخزينة وأذون الخزانة',
        entityReference: investmentCode,
        details: `تحصيل عوائد الاستثمار (${investmentCode}) بقيمة ${amt}`
      });

      return { investment: invRes.rows[0], investmentCode, yieldAmount: amt, journalEntry: je };
    });

    res.status(201).json({ status: 'YIELD_COLLECTED', ...result });
  } catch (err: any) {
    res.status(500).json({ error: err.message, message: err.message });
  }
};

export const disburseOkrPerformanceBonus = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const { okrCode = 'OKR-2026-01', employeeName = 'موظف متميز', objectiveTitle = 'تحقيق مستهدفات الجودة والتشغيل', kpiScore = 96, bonusAmount = 7500 } = req.body;
  const amt = round2(bonusAmount);

  if (amt <= 0) {
    return res.status(400).json({ error: 'قيمة مكافأة الأداء يجب أن تكون أكبر من صفر' });
  }

  try {
    const result = await withTenantTransaction(companyId, async (client) => {
      const okrRes = await client.query(
        `INSERT INTO employee_okr_reviews
         (company_id, okr_code, employee_name, objective_title, kpi_score, bonus_amount, status)
         VALUES ($1, $2, $3, $4, $5, $6, 'BONUS_PAID')
         ON CONFLICT (company_id, okr_code)
         DO UPDATE SET status = 'BONUS_PAID', bonus_amount = EXCLUDED.bonus_amount
         RETURNING *`,
        [companyId, okrCode, employeeName, objectiveTitle, Math.min(100, Math.max(0, Number(kpiScore || 95))), amt]
      );

      const je = await recordAndPostJournalEntry(client, {
        companyId,
        branchId: user.branchId,
        userId: user.userId,
        entryNumber: `JE-OKR-${Date.now().toString().slice(-6)}`,
        sourceModule: 'HR_OKR_BONUS',
        sourceReference: okrCode,
        description: `صرف مكافأة الأداء وتقييم الأهداف (OKRs) للموظف (${employeeName})`,
        lines: [
          { accountCode: '5102', debit: amt, credit: 0, note: `مصروف مكافآت الأداء والتميز الوظيفي (${okrCode})` },
          { accountCode: '1102', debit: 0, credit: amt, note: `تحويل بنكي لمكافأة الموظف (${employeeName})` }
        ]
      });

      await writeAuditLog(client, {
        companyId,
        branchId: user.branchId,
        userId: user.userId,
        userName: user.fullName || 'مدير الموارد البشرية',
        roleName: user.roleCode,
        actionType: 'OKR_BONUS_PAID',
        moduleName: 'تقييم الأداء والمكافآت OKR',
        entityReference: okrCode,
        details: `صرف مكافأة الأداء (${okrCode}) للموظف (${employeeName}) بقيمة ${amt}`
      });

      return { okrReview: okrRes.rows[0], okrCode, bonusPaid: amt, journalEntry: je };
    });

    res.status(201).json({ status: 'BONUS_PAID', ...result });
  } catch (err: any) {
    res.status(500).json({ error: err.message, message: err.message });
  }
};

export const billFieldServiceMission = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const {
    missionCode = 'FSM-2026-01',
    clientName = 'عميل صيانة ميدانية',
    siteLocation = 'القاهرة الجديدة',
    assignedEngineer = 'مهندس الدعم الميداني',
    taskDescription = 'صيانة دورية وتركيب قطع غيار',
    sparePartsValue = 4000,
    serviceFee = 3500
  } = req.body;
  const parts = round2(sparePartsValue);
  const fee = round2(serviceFee);
  const netTotal = round2(parts + fee);

  if (netTotal <= 0) {
    return res.status(400).json({ error: 'إجمالي قيمة مأمورية الصيانة الميدانية يجب أن يكون أكبر من صفر' });
  }

  try {
    const result = await withTenantTransaction(companyId, async (client) => {
      const compRes = await client.query(
        `SELECT COALESCE(default_vat_rate, 14.0) AS vat_rate FROM companies WHERE id = $1 LIMIT 1`,
        [companyId]
      );
      const vatRatePct = round2(Number(compRes.rows[0]?.vat_rate ?? 14.0));
      const vatAmt = round2(netTotal * (vatRatePct / 100));
      const grandTotal = round2(netTotal + vatAmt);

      const fsmRes = await client.query(
        `INSERT INTO field_service_missions
         (company_id, mission_code, client_name, site_location, assigned_engineer, task_description, spare_parts_value, service_fee, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'BILLED_CLOSED')
         ON CONFLICT (company_id, mission_code)
         DO UPDATE SET status = 'BILLED_CLOSED', spare_parts_value = EXCLUDED.spare_parts_value, service_fee = EXCLUDED.service_fee
         RETURNING *`,
        [companyId, missionCode, clientName, siteLocation, assignedEngineer, taskDescription, parts, fee]
      );

      // مزامنة دفتر مساعد العملاء والفواتير مع حساب مراقبة العملاء (1103)
      const cleanClientName = String(clientName).trim();
      const partnerLookup = await client.query(
        `SELECT id FROM partners
         WHERE company_id = $1 AND partner_type = 'CUSTOMER' AND name_ar = $2
         ORDER BY created_at ASC LIMIT 1 FOR UPDATE`,
        [companyId, cleanClientName]
      );
      let partnerId = partnerLookup.rows[0]?.id;
      if (!partnerId) {
        const pCode = `CUST-FSM-${String(missionCode).slice(-8).toUpperCase()}`;
        const insPartner = await client.query(
          `INSERT INTO partners (company_id, partner_type, eta_receiver_type, code, name_ar, category, current_balance)
           VALUES ($1, 'CUSTOMER', 'B', $2, $3, 'خدمات وصيانة ميدانية', 0)
           ON CONFLICT (company_id, code) DO UPDATE SET name_ar = partners.name_ar
           RETURNING id`,
          [companyId, pCode, cleanClientName]
        );
        partnerId = insPartner.rows[0]?.id;
      }

      const jeLines = [
        { accountCode: '1103', debit: grandTotal, credit: 0, note: `استحقاق العميل (${cleanClientName}) عن مأمورية (${missionCode})` },
        { accountCode: '4102', debit: 0, credit: netTotal, note: `إيراد الصيانة الميدانية وقطع الغيار المركبة` }
      ];
      if (vatAmt > 0) {
        jeLines.push({ accountCode: '2102', debit: 0, credit: vatAmt, note: `ضريبة القيمة المضافة ${vatRatePct}% على فاتورة الصيانة` });
      }

      const je = await recordAndPostJournalEntry(client, {
        companyId,
        branchId: user.branchId,
        userId: user.userId,
        entryNumber: `JE-FSM-${Date.now().toString().slice(-6)}`,
        sourceModule: 'FIELD_SERVICE_FSM',
        sourceReference: missionCode,
        description: `فوترة مأمورية الصيانة الميدانية وقطع الغيار (${missionCode} - ${cleanClientName})`,
        lines: jeLines
      });

      if (partnerId) {
        const invNum = `INV-${missionCode}-${Date.now().toString().slice(-4)}`;
        await client.query(
          `INSERT INTO invoices
           (company_id, branch_id, partner_id, invoice_number, invoice_type, eta_document_type, invoice_date,
            total_sales_amount, subtotal, tax_amount, total_amount, payment_status, einvoice_status, journal_entry_id, created_by)
           VALUES ($1, $2, $3, $4, 'SALES', 'I', CURRENT_DATE, $5, $5, $6, $7, 'CREDIT', 'PENDING', $8, $9)`,
          [companyId, user.branchId, partnerId, invNum, netTotal, vatAmt, grandTotal, je.journalEntryId, user.userId]
        );
        await client.query(
          `UPDATE partners SET current_balance = ROUND(current_balance + $1, 2) WHERE id = $2 AND company_id = $3`,
          [grandTotal, partnerId, companyId]
        );
      }

      await writeAuditLog(client, {
        companyId,
        branchId: user.branchId,
        userId: user.userId,
        userName: user.fullName || 'مدير الصيانة الميدانية',
        roleName: user.roleCode,
        actionType: 'FSM_MISSION_BILLED',
        moduleName: 'الصيانة الميدانية FSM',
        entityReference: missionCode,
        details: `فوترة مأمورية الصيانة (${missionCode}) للعميل (${cleanClientName}) بإجمالي ${grandTotal}`
      });

      return { mission: fsmRes.rows[0], missionCode, vatRatePct, totalBilled: grandTotal, journalEntry: je };
    });

    res.status(201).json({ status: 'BILLED_CLOSED', ...result });
  } catch (err: any) {
    res.status(500).json({ error: err.message, message: err.message });
  }
};
