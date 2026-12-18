import { Request, Response } from 'express';
import { queryWithTenant, withTenantTransaction, writeAuditLog } from '../config/db';
import { recordAndPostJournalEntry, round2 } from '../services/ledgerService';

export const getFpaRecurringAndBiState = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  try {
    const [scenarios, contracts] = await Promise.all([
      queryWithTenant(companyId, 'SELECT * FROM fpa_scenarios WHERE company_id = $1 ORDER BY created_at DESC', [companyId]),
      queryWithTenant(companyId, 'SELECT * FROM recurring_contracts WHERE company_id = $1 ORDER BY next_billing_date ASC', [companyId])
    ]);
    res.json({
      companyScope: companyId,
      fpaScenarios: scenarios.rows,
      recurringContracts: contracts.rows
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
};

export const simulateFpaCashFlowScenario = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const { scenarioName = 'سيناريو التوسع الإقليمي 2027', salesGrowthPct = 20, costInflationPct = 8, baseRevenue = 2500000, baseExpenses = 1400000 } = req.body;

  const projRev = round2(Number(baseRevenue) * (1 + Number(salesGrowthPct) / 100));
  const projExp = round2(Number(baseExpenses) * (1 + Number(costInflationPct) / 100));
  const netCf = round2(projRev - projExp);

  try {
    const sim = await withTenantTransaction(companyId, async (client) => {
      const ins = await client.query(
        `INSERT INTO fpa_scenarios
         (company_id, scenario_name, sales_growth_pct, cost_inflation_pct, projected_revenue, projected_expenses, projected_net_cashflow)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING *`,
        [companyId, scenarioName, salesGrowthPct, costInflationPct, projRev, projExp, netCf]
      );
      return ins.rows[0];
    });
    res.json({ status: 'SIMULATED', scenario: sim });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
};

export const billRecurringContractAndPostJournal = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const { contractCode, customerName = 'عميل عقود دورية', serviceTitle = 'اشتراك صيانة ودعم سحابي', billingCycle = 'MONTHLY', amount = 18000 } = req.body;
  const netAmt = round2(amount);
  if (netAmt <= 0) {
    return res.status(400).json({ error: 'قيمة الفاتورة الدورية يجب أن تكون أكبر من صفر.' });
  }

  try {
    const result = await withTenantTransaction(companyId, async (client) => {
      const compRes = await client.query(
        `SELECT COALESCE(default_vat_rate, 14.0) AS vat_rate FROM companies WHERE id = $1 LIMIT 1`,
        [companyId]
      );
      const vatRatePct = round2(Number(compRes.rows[0]?.vat_rate ?? 14.0));
      const vatAmt = round2(netAmt * (vatRatePct / 100));
      const totalAmt = round2(netAmt + vatAmt);

      const code = contractCode || `REC-${Date.now().toString().slice(-5)}`;
      await client.query(
        `INSERT INTO recurring_contracts
         (company_id, branch_id, contract_code, customer_name, service_title, billing_cycle, next_billing_date, recurring_amount, status)
         VALUES ($1, $2, $3, $4, $5, $6, CURRENT_DATE + INTERVAL '30 days', $7, 'BILLED_ACTIVE')
         ON CONFLICT (company_id, contract_code)
         DO UPDATE SET next_billing_date = CURRENT_DATE + INTERVAL '30 days', status = 'BILLED_ACTIVE'`,
        [companyId, user.branchId, code, customerName, serviceTitle, billingCycle, netAmt]
      );

      // مزامنة دفتر مساعد العملاء والفواتير مع حساب مراقبة العملاء (1103)
      const cleanCustomerName = String(customerName).trim();
      const partnerLookup = await client.query(
        `SELECT id FROM partners
         WHERE company_id = $1 AND partner_type = 'CUSTOMER' AND name_ar = $2
         ORDER BY created_at ASC LIMIT 1 FOR UPDATE`,
        [companyId, cleanCustomerName]
      );
      let partnerId = partnerLookup.rows[0]?.id;
      if (!partnerId) {
        const pCode = `CUST-REC-${String(code).slice(-8).toUpperCase()}`;
        const insPartner = await client.query(
          `INSERT INTO partners (company_id, partner_type, eta_receiver_type, code, name_ar, category, current_balance)
           VALUES ($1, 'CUSTOMER', 'B', $2, $3, 'عقود واشتراكات دورية', 0)
           ON CONFLICT (company_id, code) DO UPDATE SET name_ar = partners.name_ar
           RETURNING id`,
          [companyId, pCode, cleanCustomerName]
        );
        partnerId = insPartner.rows[0]?.id;
      }

      const jeLines = [
        { accountCode: '1103', debit: totalAmt, credit: 0, note: `استحقاق العميل (${cleanCustomerName}) عن العقد الدوري (${code})` },
        { accountCode: '4102', debit: 0, credit: netAmt, note: `إيرادات العقود والاشتراكات الدورية (${serviceTitle})` }
      ];
      if (vatAmt > 0) {
        jeLines.push({ accountCode: '2102', debit: 0, credit: vatAmt, note: `ضريبة القيمة المضافة ${vatRatePct}% على الفاتورة الدورية` });
      }

      const je = await recordAndPostJournalEntry(client, {
        companyId,
        branchId: user.branchId,
        userId: user.userId,
        entryNumber: `JE-REC-${Date.now().toString().slice(-6)}`,
        sourceModule: 'RECURRING_BILLING',
        sourceReference: code,
        description: `فوترة دورية آلية للعقد (${code} - ${cleanCustomerName}) شاملة ضريبة القيمة المضافة`,
        lines: jeLines
      });

      if (partnerId) {
        const invNum = `INV-${code}-${Date.now().toString().slice(-4)}`;
        await client.query(
          `INSERT INTO invoices
           (company_id, branch_id, partner_id, invoice_number, invoice_type, eta_document_type, invoice_date,
            total_sales_amount, subtotal, tax_amount, total_amount, payment_status, einvoice_status, journal_entry_id, created_by)
           VALUES ($1, $2, $3, $4, 'SALES', 'I', CURRENT_DATE, $5, $5, $6, $7, 'CREDIT', 'PENDING', $8, $9)`,
          [companyId, user.branchId, partnerId, invNum, netAmt, vatAmt, totalAmt, je.journalEntryId, user.userId]
        );
        await client.query(
          `UPDATE partners SET current_balance = ROUND(current_balance + $1, 2) WHERE id = $2 AND company_id = $3`,
          [totalAmt, partnerId, companyId]
        );
      }

      await writeAuditLog(client, {
        companyId,
        branchId: user.branchId,
        userId: user.userId,
        userName: user.fullName || 'محاسب العقود الدورية',
        roleName: user.roleCode,
        actionType: 'RECURRING_CONTRACT_BILLED',
        moduleName: 'الفوترة والعقود الدورية',
        entityReference: code,
        details: `إصدار فاتورة دورية للعقد (${code}) بقيمة إجمالية ${totalAmt} وترحيل القيد (${je.entryNumber})`
      });

      return { contractCode: code, vatRatePct, totalBilled: totalAmt, journalEntry: je };
    });

    res.status(201).json({ status: 'BILLED_AND_POSTED', ...result });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
};
