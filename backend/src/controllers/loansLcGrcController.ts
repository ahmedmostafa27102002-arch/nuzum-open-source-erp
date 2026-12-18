import { Request, Response } from 'express';
import { queryWithTenant, withTenantTransaction, writeAuditLog } from '../config/db';
import { recordAndPostJournalEntry, round2 } from '../services/ledgerService';

export const getLoansLcAndGrcState = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  try {
    const [loans, lcs, grc] = await Promise.all([
      queryWithTenant(companyId, 'SELECT * FROM corporate_loans WHERE company_id = $1 ORDER BY created_at DESC', [companyId]),
      queryWithTenant(companyId, 'SELECT * FROM letters_of_credit WHERE company_id = $1 ORDER BY created_at DESC', [companyId]),
      queryWithTenant(companyId, 'SELECT * FROM grc_controls WHERE company_id = $1 ORDER BY control_code ASC', [companyId])
    ]);
    res.json({
      companyScope: companyId,
      corporateLoans: loans.rows,
      lettersOfCredit: lcs.rows,
      grcControls: grc.rows
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message, message: err.message });
  }
};

export const payLoanInstallmentAndPostJournal = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const {
    loanCode = 'LN-2026-01',
    lenderBank = 'البنك التجاري الدولي',
    facilityType = 'تمويل رأسمالي وتسهيل ائتماني',
    principalAmount,
    principalPart = 50000,
    interestPart = 8500
  } = req.body;

  const prin = round2(principalPart);
  const intr = round2(interestPart);
  const totalPay = round2(prin + intr);

  if (prin <= 0 || intr < 0) {
    return res.status(400).json({ error: 'قيمة أصل القسط يجب أن تكون أكبر من صفر' });
  }

  try {
    const result = await withTenantTransaction(companyId, async (client) => {
      const initPrincipal = round2(principalAmount || prin * 12);
      const loanRes = await client.query(
        `INSERT INTO corporate_loans
         (company_id, branch_id, loan_code, lender_bank, facility_type, principal_amount, remaining_balance, installment_principal, installment_interest, status)
         VALUES ($1, $2, $3, $4, $5, $6::numeric, GREATEST(0::numeric, $6::numeric - $7::numeric), $7::numeric, $8::numeric, 'ACTIVE')
         ON CONFLICT (company_id, loan_code)
         DO UPDATE SET remaining_balance = GREATEST(0::numeric, corporate_loans.remaining_balance - $7::numeric),
                       installment_principal = $7::numeric,
                       installment_interest = $8::numeric
         RETURNING *`,
        [companyId, user.branchId, loanCode, lenderBank, facilityType, initPrincipal, prin, intr]
      );

      const je = await recordAndPostJournalEntry(client, {
        companyId,
        branchId: user.branchId,
        userId: user.userId,
        entryNumber: `JE-LOAN-${Date.now().toString().slice(-6)}`,
        sourceModule: 'CORPORATE_LOANS',
        sourceReference: loanCode,
        description: `سداد قسط التمويل البنكي (${loanCode} - ${lenderBank}) بفصل أصل القرض عن الفوائد التمويلية`,
        lines: [
          { accountCode: '2201', debit: prin, credit: 0, note: `تخفيض أصل القرض البنكي (${loanCode})` },
          ...(intr > 0 ? [{ accountCode: '5103', debit: intr, credit: 0, note: `مصروفات الفوائد والأعباء التمويلية للقسط` }] : []),
          { accountCode: '1102', debit: 0, credit: totalPay, note: `خصم إجمالي القسط من الحساب الجاري بالبنك` }
        ]
      });

      await writeAuditLog(client, {
        companyId,
        branchId: user.branchId,
        userId: user.userId,
        userName: user.fullName || 'مدير التمويل والخزينة',
        roleName: user.roleCode,
        actionType: 'LOAN_INSTALLMENT_PAID',
        moduleName: 'القروض والتمويل البنكي',
        entityReference: loanCode,
        details: `سداد قسط القرض (${loanCode}) بإجمالي ${totalPay} (أصل ${prin} + فوائد ${intr})`
      });

      return { loan: loanRes.rows[0], loanCode, totalPaid: totalPay, journalEntry: je };
    });

    res.status(201).json({ status: 'INSTALLMENT_POSTED', ...result });
  } catch (err: any) {
    res.status(500).json({ error: err.message, message: err.message });
  }
};

export const clearLcAndCapitalizeLandedCost = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const {
    lcNumber = 'LC-2026-101',
    foreignSupplier = 'مورد دولي',
    issuingBank = 'البنك التجاري الدولي',
    productSku = 'PRD-101',
    quantity = 10,
    fobValue = 200000,
    freightInsurance = 25000,
    customsDuty = 35000
  } = req.body;

  const landedTotal = round2(Number(fobValue) + Number(freightInsurance) + Number(customsDuty));
  if (landedTotal <= 0) {
    return res.status(400).json({ error: 'إجمالي التكلفة الاستيرادية (Landed Cost) يجب أن يكون أكبر من صفر' });
  }

  try {
    const result = await withTenantTransaction(companyId, async (client) => {
      const lcRes = await client.query(
        `INSERT INTO letters_of_credit
         (company_id, branch_id, lc_number, foreign_supplier, issuing_bank, product_sku, quantity, fob_value, freight_insurance, customs_duty, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'CAPITALIZED_IN_WAREHOUSE')
         ON CONFLICT (company_id, lc_number)
         DO UPDATE SET status = 'CAPITALIZED_IN_WAREHOUSE',
                       fob_value = EXCLUDED.fob_value,
                       freight_insurance = EXCLUDED.freight_insurance,
                       customs_duty = EXCLUDED.customs_duty
         RETURNING *`,
        [companyId, user.branchId, lcNumber, foreignSupplier, issuingBank, productSku, Math.max(1, Number(quantity || 1)), round2(fobValue), round2(freightInsurance), round2(customsDuty)]
      );

      const je = await recordAndPostJournalEntry(client, {
        companyId,
        branchId: user.branchId,
        userId: user.userId,
        entryNumber: `JE-LC-${Date.now().toString().slice(-6)}`,
        sourceModule: 'LETTERS_OF_CREDIT',
        sourceReference: lcNumber,
        description: `إقفال الاعتماد المستندي (${lcNumber} - ${foreignSupplier}) ورسملة تكلفة الاستيراد الكلية (Landed Cost) على المخزون`,
        lines: [
          { accountCode: '1104', debit: landedTotal, credit: 0, note: `رسملة (FOB + شحن وتأمين + جمارك) في تكلفة المخزون` },
          { accountCode: '1102', debit: 0, credit: landedTotal, note: `تسوية غطاء الاعتماد المستندي والرسوم الجمركية البنكية` }
        ]
      });

      // مزامنة المخزون السلعي الفرعي لضمان التطابق الصفري التام مع الأستاذ العام
      const prdRes = await client.query(
        `SELECT id, current_qty, cost_price FROM products WHERE company_id = $1 AND sku = $2 FOR UPDATE`,
        [companyId, productSku]
      );
      if (prdRes.rows.length > 0) {
        const prd = prdRes.rows[0];
        const oldQty = Number(prd.current_qty) || 0;
        const oldCost = Number(prd.cost_price) || 0;
        const addedQty = Math.max(1, Number(quantity || 1));
        const newQty = round2(oldQty + addedQty);
        const newCost = round2(((oldQty * oldCost) + landedTotal) / (newQty > 0 ? newQty : 1));
        await client.query(
          `UPDATE products SET current_qty = $1, cost_price = $2 WHERE id = $3`,
          [newQty, newCost, prd.id]
        );
        await client.query(
          `INSERT INTO stock_movements
           (company_id, branch_id, product_id, movement_type, quantity, unit_cost, total_cost, reference_code, notes, created_by)
           VALUES ($1, $2, $3, 'IN', $4, $5, $6, $7, $8, $9)`,
          [companyId, user.branchId, prd.id, addedQty, round2(landedTotal / addedQty), landedTotal, lcNumber, `رسملة تكلفة استيراد اعتماد ${lcNumber}`, user.userId]
        );
      }

      await writeAuditLog(client, {
        companyId,
        branchId: user.branchId,
        userId: user.userId,
        userName: user.fullName || 'محاسب الاستيراد والاعتمادات',
        roleName: user.roleCode,
        actionType: 'LC_LANDED_COST_CAPITALIZED',
        moduleName: 'الاعتمادات المستندية والاستيراد LC',
        entityReference: lcNumber,
        details: `رسملة تكلفة الاستيراد الكلية للاعتماد (${lcNumber}) بقيمة ${landedTotal} وترحيل القيد (${je.entryNumber})`
      });

      return { lc: lcRes.rows[0], lcNumber, totalLandedCost: landedTotal, journalEntry: je };
    });

    res.status(201).json({ status: 'CAPITALIZED', ...result });
  } catch (err: any) {
    res.status(500).json({ error: err.message, message: err.message });
  }
};

export const approveGrcControlMitigation = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const { controlCode = 'GRC-01', category = 'الرقابة المالية وفصل المهام', title = 'ضوابط الرقابة الداخلية وفصل المهام SoD' } = req.body;

  try {
    await withTenantTransaction(companyId, async (client) => {
      const upd = await client.query(
        `UPDATE grc_controls SET status = 'COMPLIANT', compliance_score = 100 WHERE company_id = $1 AND control_code = $2`,
        [companyId, controlCode]
      );
      if (upd.rowCount === 0) {
        await client.query(
          `INSERT INTO grc_controls (company_id, control_code, category, title, risk_level, compliance_score, status)
           VALUES ($1, $2, $3, $4, 'LOW', 100, 'COMPLIANT')`,
          [companyId, controlCode, category, title]
        );
      }
      await writeAuditLog(client, {
        companyId,
        branchId: user.branchId,
        userId: user.userId,
        userName: user.fullName || 'مراقب الامتثال الداخلي',
        roleName: user.roleCode,
        actionType: 'GRC_CONTROL_VERIFIED',
        moduleName: 'الحوكمة والمخاطر والامتثال GRC',
        entityReference: controlCode,
        details: `اعتماد ضابط الرقابة الداخلية (${controlCode} - ${title}) بنسبة امتثال 100%`
      });
    });
    res.json({ status: 'COMPLIANT', controlCode });
  } catch (err: any) {
    res.status(500).json({ error: err.message, message: err.message });
  }
};
