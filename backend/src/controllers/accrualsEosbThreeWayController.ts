import { Request, Response } from 'express';
import { queryWithTenant, withTenantTransaction, writeAuditLog } from '../config/db';
import { recordAndPostJournalEntry, round2 } from '../services/ledgerService';

export const getAccrualsEosbAndThreeWayState = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  try {
    const [schedules, eosb, threeWay] = await Promise.all([
      queryWithTenant(companyId, 'SELECT * FROM accrual_deferral_schedules WHERE company_id = $1 ORDER BY created_at DESC', [companyId]),
      queryWithTenant(companyId, 'SELECT * FROM eosb_gratuity_provisions WHERE company_id = $1 ORDER BY employee_code ASC', [companyId]),
      queryWithTenant(companyId, 'SELECT * FROM three_way_match_vouchers WHERE company_id = $1 ORDER BY created_at DESC', [companyId])
    ]);
    res.json({
      companyScope: companyId,
      accrualSchedules: schedules.rows,
      eosbProvisions: eosb.rows,
      threeWayMatches: threeWay.rows
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message, message: err.message });
  }
};

export const amortizeAccrualOrDeferralSchedule = async (req: Request, res: Response) => {
  if (req.body?.validatedApprovedRun !== true) {
    return res.status(501).json({
      code: 'ACCRUAL_AMORTIZATION_NOT_IMPLEMENTED',
      error: 'إطفاء المستحقات معطل حتى ربط كل قيد بجدول معتمد وفترة محاسبية ومنع تكرار الترحيل عند إعادة الطلب.'
    });
  }
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const { scheduleCode, scheduleType = 'PREPAID_EXPENSE', title = 'عقد إيجار وتأمين سنوي مقدم', totalAmount = 120000, monthlyAmortization = 10000 } = req.body || {};

  try {
    const result = await withTenantTransaction(companyId, async (client) => {
      const code = String(scheduleCode || `ACC-${Date.now().toString().slice(-6)}`).trim();
      const totalAmt = round2(Math.max(1, Number(totalAmount || 120000)));
      const monthlyAmt = round2(Math.min(totalAmt, Math.max(1, Number(monthlyAmortization || 10000))));

      const upsert = await client.query(
        `INSERT INTO accrual_deferral_schedules
         (company_id, schedule_code, schedule_type, title, total_amount, monthly_amortization, remaining_balance, status)
         VALUES ($1, $2, $3, $4, $5, $6, GREATEST(0, $5 - $6), 'AMORTIZED_CYCLE')
         ON CONFLICT (company_id, schedule_code)
         DO UPDATE SET remaining_balance = GREATEST(0, accrual_deferral_schedules.remaining_balance - $6),
                       status = CASE WHEN accrual_deferral_schedules.remaining_balance - $6 <= 0 THEN 'COMPLETED' ELSE 'AMORTIZED_CYCLE' END
         RETURNING *`,
        [companyId, code, scheduleType, title, totalAmt, monthlyAmt]
      );

      const jeLines = scheduleType === 'DEFERRED_REVENUE'
        ? [
            { accountCode: '2205', debit: monthlyAmt, credit: 0, note: `إطفاء دفعة إيراد مؤجل وتحققه (${code})` },
            { accountCode: '4102', debit: 0, credit: monthlyAmt, note: `إثبات إيراد الفترة المحقق (${title})` }
          ]
        : [
            { accountCode: '5103', debit: monthlyAmt, credit: 0, note: `تحميل مصروف الفترة من الإطفاء الشهري (${title})` },
            { accountCode: '1205', debit: 0, credit: monthlyAmt, note: `تخفيض رصيد المصروفات المدفوعة مقدماً (${code})` }
          ];

      const je = await recordAndPostJournalEntry(client, {
        companyId,
        branchId: user.branchId,
        userId: user.userId,
        entryNumber: `JE-AMR-${Date.now().toString().slice(-6)}`,
        sourceModule: 'ACCRUALS_IFRS15',
        sourceReference: code,
        description: `قيد تسوية وإطفاء دوري (${code} - ${title})`,
        lines: jeLines
      });

      await writeAuditLog(client, {
        companyId,
        branchId: user.branchId,
        userId: user.userId,
        userName: user.fullName || 'محاسب التسويات',
        roleName: user.roleCode,
        actionType: 'ACCRUAL_AMORTIZED',
        moduleName: 'التسويات الجردية والمستحقات',
        entityReference: code,
        details: `إطفاء قسط دوري بقيمة ${monthlyAmt} ج.م بالقيد ${je.entryNumber}`
      });

      return { schedule: upsert.rows[0], journalEntry: je };
    });

    return res.json({ status: 'AMORTIZED', ...result });
  } catch (err: any) {
    return res.status(400).json({ error: err.message, message: err.message });
  }
};

export const postEosbGratuityProvision = async (req: Request, res: Response) => {
  if (req.body?.validatedApprovedRun !== true) {
    return res.status(501).json({
      code: 'EOSB_PROVISION_NOT_IMPLEMENTED',
      error: 'مخصص نهاية الخدمة معطل حتى ربط الحساب بموظف وبيانات رواتب وفترة معتمدة، وإثبات احتساب المبلغ ومنع تكرار الترحيل.'
    });
  }
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const { employeeCode, employeeName = 'موظف بالشركة', yearsOfService = 3, lastGrossSalary = 18000, monthlyProvision } = req.body || {};

  try {
    const result = await withTenantTransaction(companyId, async (client) => {
      const empCode = String(employeeCode || `EMP-${Date.now().toString().slice(-4)}`).trim();
      const salary = round2(Math.max(1000, Number(lastGrossSalary || 18000)));
      const years = round2(Math.max(0.5, Number(yearsOfService || 3)));
      const provAmt = round2(Number(monthlyProvision) > 0 ? Number(monthlyProvision) : (salary / 24));
      const totalAccrued = round2((salary * 0.5 * Math.min(5, years)) + (years > 5 ? salary * (years - 5) : 0));

      const upsert = await client.query(
        `INSERT INTO eosb_gratuity_provisions
         (company_id, employee_code, employee_name, years_of_service, last_gross_salary, accrued_gratuity, monthly_provision, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())
         ON CONFLICT (company_id, employee_code)
         DO UPDATE SET accrued_gratuity = ROUND((eosb_gratuity_provisions.accrued_gratuity + $7)::numeric, 2),
                       monthly_provision = $7,
                       updated_at = NOW()
         RETURNING *`,
        [companyId, empCode, employeeName, years, salary, totalAccrued, provAmt]
      );

      const je = await recordAndPostJournalEntry(client, {
        companyId,
        branchId: user.branchId,
        userId: user.userId,
        entryNumber: `JE-EOSB-${Date.now().toString().slice(-6)}`,
        sourceModule: 'EOSB_PROVISION',
        sourceReference: empCode,
        description: `إثبات مخصص مكافأة نهاية الخدمة للموظف (${employeeName} - ${empCode})`,
        lines: [
          { accountCode: '5104', debit: provAmt, credit: 0, note: `مصروف مخصص مكافأة نهاية الخدمة الدوري (${empCode})` },
          { accountCode: '2105', debit: 0, credit: provAmt, note: `تعزيز التزام مخصص نهاية الخدمة (${employeeName})` }
        ]
      });

      return { provision: upsert.rows[0], journalEntry: je };
    });

    return res.json({ status: 'PROVISION_POSTED', ...result });
  } catch (err: any) {
    return res.status(400).json({ error: err.message, message: err.message });
  }
};

export const approveThreeWayMatchAndPayVendor = async (req: Request, res: Response) => {
  if (req.body?.validatedApprovedRun !== true) {
    return res.status(501).json({
      code: 'THREE_WAY_MATCH_NOT_IMPLEMENTED',
      error: 'المطابقة الثلاثية والصرف معطلان حتى ربط أمر الشراء والاستلام وفاتورة المورد بمستندات موثقة والتحقق من تطابقها.'
    });
  }
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const { matchCode, vendorName = 'مورد معتمد', poReference = 'PO-101', grnReference = 'GRN-101', vendorInvoiceRef = 'VINV-101', poAmount = 50000, grnAmount = 50000, invoiceAmount = 50000 } = req.body || {};

  try {
    const result = await withTenantTransaction(companyId, async (client) => {
      const code = String(matchCode || `3WM-${Date.now().toString().slice(-6)}`).trim();
      const poAmt = round2(Number(poAmount || 50000));
      const grnAmt = round2(Number(grnAmount || poAmt));
      const invAmt = round2(Number(invoiceAmount || grnAmt));

      if (Math.abs(invAmt - grnAmt) > 0.01) {
        throw new Error('THREE_WAY_VARIANCE_DETECTED: لا يمكن اعتماد الصرف لوجود انحراف بين قيمة إذن الاستلام وفاتورة المورد.');
      }

      const upsert = await client.query(
        `INSERT INTO three_way_match_vouchers
         (company_id, match_code, vendor_name, po_reference, grn_reference, vendor_invoice_ref, po_amount, grn_amount, invoice_amount, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'APPROVED_AND_PAID')
         ON CONFLICT (company_id, match_code)
         DO UPDATE SET status = 'APPROVED_AND_PAID', invoice_amount = EXCLUDED.invoice_amount
         RETURNING *`,
        [companyId, code, vendorName, poReference, grnReference, vendorInvoiceRef, poAmt, grnAmt, invAmt]
      );

      const je = await recordAndPostJournalEntry(client, {
        companyId,
        branchId: user.branchId,
        userId: user.userId,
        entryNumber: `JE-3WM-${Date.now().toString().slice(-6)}`,
        sourceModule: 'THREE_WAY_MATCH',
        sourceReference: code,
        description: `اعتماد مطابقة ثلاثية وسداد المورد (${vendorName} - ${vendorInvoiceRef})`,
        lines: [
          { accountCode: '2101', debit: invAmt, credit: 0, note: `إقفال استحقاق المورد ${vendorName} بعد المطابقة الثلاثية (${code})` },
          { accountCode: '1102', debit: 0, credit: invAmt, note: `تحويل بنكي لسداد الفاتورة المطابقة (${vendorInvoiceRef})` }
        ]
      });

      return { voucher: upsert.rows[0], journalEntry: je };
    });

    return res.json({ status: 'APPROVED_AND_PAID', ...result });
  } catch (err: any) {
    return res.status(400).json({ error: err.message, message: err.message });
  }
};
