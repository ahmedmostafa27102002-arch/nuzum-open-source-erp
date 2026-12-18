import { Request, Response } from 'express';
import { queryWithTenant, withTenantTransaction, writeAuditLog } from '../config/db';
import { recordAndPostJournalEntry, round2 } from '../services/ledgerService';

/**
 * وحدة التكافؤ الكامل مع دفترة (Daftra SaaS Commercial Parity Suite)
 * 1. إدارة الأقساط وتحصيل الدفعات مع جدولة المواعيد
 * 2. المبيعات المستهدفة وعمولات المندوبين الآلية
 * 3. الحضور والانصراف والورديات والإجازات والسلف
 * 4. الحجوزات ومطالبات شركات التأمين (نسب التحمل Co-pay)
 * 5. تخصيص قوالب طباعة الفواتير (A4 / كاشير حراري 80mm) والحقول المخصصة
 */
export const getDaftraParitySuiteState = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  try {
    const [installments, commissions, attendance, bookings, templates] = await Promise.all([
      queryWithTenant(companyId, 'SELECT * FROM customer_installment_plans WHERE company_id = $1 ORDER BY next_due_date ASC', [companyId]),
      queryWithTenant(companyId, 'SELECT * FROM sales_targets_commissions WHERE company_id = $1 ORDER BY achieved_amount DESC', [companyId]),
      queryWithTenant(companyId, 'SELECT * FROM hr_attendance_leaves WHERE company_id = $1 ORDER BY work_date DESC', [companyId]),
      queryWithTenant(companyId, 'SELECT * FROM bookings_and_insurance_claims WHERE company_id = $1 ORDER BY booking_date DESC', [companyId]),
      queryWithTenant(companyId, 'SELECT * FROM custom_templates_and_fields WHERE company_id = $1 ORDER BY updated_at DESC', [companyId])
    ]);

    res.json({
      companyScope: companyId,
      installmentPlans: installments.rows,
      salesCommissions: commissions.rows,
      attendanceAndLeaves: attendance.rows,
      bookingsAndInsurance: bookings.rows,
      customTemplates: templates.rows
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
};

export const collectCustomerInstallment = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const { planCode, invoiceNumber = 'INV-901', customerName = 'عميل تقسيط', installmentAmount = 15000 } = req.body;
  const amt = round2(installmentAmount);

  try {
    const result = await withTenantTransaction(companyId, async (client) => {
      const code = planCode || `INST-${Date.now().toString().slice(-5)}`;
      const upRes = await client.query(
        `INSERT INTO customer_installment_plans
         (company_id, branch_id, plan_code, invoice_number, customer_name, total_financed_amount, installment_amount, paid_installments, remaining_balance, next_due_date, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 1, $8, CURRENT_DATE + INTERVAL '30 days', 'ACTIVE')
         ON CONFLICT (company_id, plan_code)
         DO UPDATE SET paid_installments = customer_installment_plans.paid_installments + 1,
                       remaining_balance = GREATEST(0, customer_installment_plans.remaining_balance - $7),
                       next_due_date = CURRENT_DATE + INTERVAL '30 days',
                       status = CASE WHEN customer_installment_plans.remaining_balance - $7 <= 0 THEN 'COMPLETED' ELSE 'ACTIVE' END
         RETURNING *`,
        [companyId, user.branchId, code, invoiceNumber, customerName, amt * 6, amt, amt * 5]
      );

      const je = await recordAndPostJournalEntry(client, {
        companyId,
        branchId: user.branchId,
        userId: user.userId,
        entryNumber: `JE-INST-${Date.now().toString().slice(-6)}`,
        sourceModule: 'INSTALLMENTS_MGMT',
        sourceReference: code,
        description: `تحصيل قسط مستحق من العميل (${customerName}) عن خطة التقسيط (${code})`,
        lines: [
          { accountCode: '1101', debit: amt, credit: 0, note: `تحصيل نقدي لقسط العميل (${customerName})` },
          { accountCode: '1103', debit: 0, credit: amt, note: `تخفيض مديونية الأقساط على العميل (${code})` }
        ]
      });

      await writeAuditLog(client, {
        companyId,
        branchId: user.branchId,
        userId: user.userId,
        userName: user.fullName || 'محاسب الأقساط والتحصيل',
        roleName: user.roleCode,
        actionType: 'INSTALLMENT_COLLECTED',
        moduleName: 'إدارة الأقساط والتحصيل',
        entityReference: code,
        details: `تحصيل قسط بقيمة ${amt} للعميل (${customerName}) وترحيل القيد (${je.entryNumber})`
      });

      return { plan: upRes.rows[0], journalEntry: je };
    });

    res.status(201).json({ status: 'INSTALLMENT_COLLECTED', ...result });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
};

export const disburseSalesRepCommission = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const { targetCode, salesRepName = 'مندوب مبيعات', achievedAmount = 400000, commissionRatePct = 3.0 } = req.body;
  const commAmt = round2(Number(achievedAmount) * (Number(commissionRatePct) / 100));

  try {
    const result = await withTenantTransaction(companyId, async (client) => {
      const code = targetCode || `COM-${Date.now().toString().slice(-5)}`;
      const upRes = await client.query(
        `INSERT INTO sales_targets_commissions
         (company_id, branch_id, target_code, sales_rep_name, target_amount, achieved_amount, commission_rate_pct, accrued_commission, status)
         VALUES ($1, $2, $3, $4, $5, $5, $6, $7, 'PAID')
         ON CONFLICT (company_id, target_code)
         DO UPDATE SET status = 'PAID', accrued_commission = $7
         RETURNING *`,
        [companyId, user.branchId, code, salesRepName, round2(achievedAmount), round2(commissionRatePct), commAmt]
      );

      const je = await recordAndPostJournalEntry(client, {
        companyId,
        branchId: user.branchId,
        userId: user.userId,
        entryNumber: `JE-COM-${Date.now().toString().slice(-6)}`,
        sourceModule: 'SALES_COMMISSIONS',
        sourceReference: code,
        description: `صرف عمولة المبيعات المستهدفة للمندوب (${salesRepName} - ${code}) بنسبة ${commissionRatePct}%`,
        lines: [
          { accountCode: '5102', debit: commAmt, credit: 0, note: `مصروف عمولات وحوافز فريق المبيعات (${salesRepName})` },
          { accountCode: '1101', debit: 0, credit: commAmt, note: `صرف العمولة المستحقة للمندوب (${code})` }
        ]
      });

      return { commissionRecord: upRes.rows[0], journalEntry: je };
    });

    res.status(201).json({ status: 'COMMISSION_PAID', ...result });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
};

export const settleInsuranceBookingClaim = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const { bookingCode, clientName = 'عميل مؤمّن عليه', serviceName = 'خدمة/توريد مغطى بالتأمين', insuranceProvider = 'شركة بوبا / أكسا للتأمين', grossAmount = 10000, copayPct = 20 } = req.body;

  const gross = round2(grossAmount);
  const clientShare = round2(gross * (Number(copayPct) / 100));
  const insClaim = round2(gross - clientShare);

  try {
    const result = await withTenantTransaction(companyId, async (client) => {
      const code = bookingCode || `BKG-${Date.now().toString().slice(-5)}`;
      const bkgRes = await client.query(
        `INSERT INTO bookings_and_insurance_claims
         (company_id, branch_id, booking_code, client_name, service_or_unit_name, insurance_provider, gross_amount, copay_pct, client_share, insurance_claim_amount, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'CLAIMED')
         ON CONFLICT (company_id, booking_code)
         DO UPDATE SET status = 'CLAIMED'
         RETURNING *`,
        [companyId, user.branchId, code, clientName, serviceName, insuranceProvider, gross, copayPct, clientShare, insClaim]
      );

      const je = await recordAndPostJournalEntry(client, {
        companyId,
        branchId: user.branchId,
        userId: user.userId,
        entryNumber: `JE-INS-${Date.now().toString().slice(-6)}`,
        sourceModule: 'BOOKINGS_INSURANCE',
        sourceReference: code,
        description: `إثبات حجز ومطالبة شركة التأمين (${insuranceProvider}) وفصل نسبة تحمل العميل (${copayPct}%)`,
        lines: [
          ...(clientShare > 0 ? [{ accountCode: '1101', debit: clientShare, credit: 0, note: `تحصيل نسبة تحمل العميل نقداً (${clientName})` }] : []),
          ...(insClaim > 0 ? [{ accountCode: '1103', debit: insClaim, credit: 0, note: `مطالبة مستحقة على شركة التأمين (${insuranceProvider})` }] : []),
          { accountCode: '4102', debit: 0, credit: gross, note: `إجمالي إيراد الحجز والخدمة (${serviceName})` }
        ]
      });

      return { booking: bkgRes.rows[0], journalEntry: je };
    });

    res.status(201).json({ status: 'INSURANCE_CLAIM_POSTED', ...result });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
};

export const saveCustomPrintTemplate = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const { templateCode = 'TPL-DEFAULT-A4', templateName = 'قالب الفاتورة الضريبية المعتمد A4 + QR', paperFormat = 'A4_TAX_INVOICE', customFields = [] } = req.body;

  try {
    const tpl = await withTenantTransaction(companyId, async (client) => {
      const resTpl = await client.query(
        `INSERT INTO custom_templates_and_fields
         (company_id, template_code, template_name, paper_format, custom_fields_schema, is_default, updated_at)
         VALUES ($1, $2, $3, $4, $5::jsonb, TRUE, NOW())
         ON CONFLICT (company_id, template_code)
         DO UPDATE SET template_name = EXCLUDED.template_name,
                       paper_format = EXCLUDED.paper_format,
                       custom_fields_schema = EXCLUDED.custom_fields_schema,
                       updated_at = NOW()
         RETURNING *`,
        [companyId, templateCode, templateName, paperFormat, JSON.stringify(customFields)]
      );
      return resTpl.rows[0];
    });
    res.status(201).json({ status: 'TEMPLATE_SAVED', template: tpl });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
};
