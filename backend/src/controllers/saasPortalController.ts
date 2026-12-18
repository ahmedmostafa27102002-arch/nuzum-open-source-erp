import { Request, Response } from 'express';
import { queryWithTenant, withTenantTransaction, writeAuditLog } from '../config/db';
import { round2 } from '../services/ledgerService';
import {
  SAAS_PRICING_MATRIX,
  resolvePlanByCode,
  resolveCurrencyByCountry,
  calculateSubscriptionQuote,
  createPendingCheckoutSession
} from '../services/saasBillingService';

export const getSaasPlansAndMetrics = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const requestedCurrency = req.query.currency as string | undefined;

  try {
    const [licRes, compRes, leavesRes, usageCounts] = await Promise.all([
      queryWithTenant(companyId, `SELECT * FROM tenant_licenses WHERE company_id = $1`, [companyId]),
      queryWithTenant(companyId, `SELECT * FROM companies WHERE id = $1`, [companyId]),
      queryWithTenant(companyId, `SELECT * FROM hr_attendance_leaves WHERE company_id = $1 ORDER BY created_at DESC`, [companyId]),
      Promise.all([
        queryWithTenant(companyId, `SELECT COUNT(*)::int AS cnt FROM users WHERE company_id = $1 AND is_active = TRUE`, [companyId]),
        queryWithTenant(companyId, `SELECT COUNT(*)::int AS cnt FROM branches WHERE company_id = $1 AND is_active = TRUE`, [companyId]),
        queryWithTenant(companyId, `SELECT COUNT(*)::int AS cnt FROM invoices WHERE company_id = $1`, [companyId])
      ])
    ]);

    const company = compRes.rows[0] || {};
    const license = licRes.rows[0] || {};
    const activeCurrency = resolveCurrencyByCountry(requestedCurrency, company.country_code);

    const activeUsersCount = usageCounts[0]?.rows[0]?.cnt || 1;
    const activeBranchesCount = usageCounts[1]?.rows[0]?.cnt || 1;
    const issuedInvoicesCount = usageCounts[2]?.rows[0]?.cnt || 0;

    const currentPlan = resolvePlanByCode(license.edition);
    const maxUsers = Number(license.max_active_users || currentPlan.quotas.maxUsers);
    const maxBranches = Number(license.max_branches || currentPlan.quotas.maxBranches);
    const maxInvoices = Number(license.max_trial_invoices || currentPlan.quotas.maxMonthlyInvoices);

    const availablePlans = Object.values(SAAS_PRICING_MATRIX).map((plan) => ({
      code: plan.code,
      legacyAlias: plan.legacyAlias,
      nameAr: plan.nameAr,
      nameEn: plan.nameEn,
      taglineAr: plan.taglineAr,
      taglineEn: plan.taglineEn,
      isPopular: Boolean(plan.isPopular),
      quotas: plan.quotas,
      enabledModulesCount: plan.enabledModules.length,
      activeCurrencyPricing: plan.pricing[activeCurrency],
      allCurrencies: plan.pricing,
      monthlyEgp: plan.pricing.EGP.monthly,
      monthlySar: plan.pricing.SAR.monthly,
      monthlyAed: plan.pricing.AED.monthly,
      monthlyUsd: plan.pricing.USD.monthly,
      maxUsers: plan.quotas.maxUsers,
      maxBranches: plan.quotas.maxBranches
    }));

    res.json({
      companyScope: companyId,
      company,
      license,
      activeBillingCurrency: activeCurrency,
      supportedCurrencies: ['SAR', 'AED', 'USD', 'EGP'],
      annualIncentive: 'Pay 10 months, get 2 months FREE (17% savings) + Free ZATCA/ETA Onboarding & Opening Balance Migration',
      usageMetering: {
        activeUsers: { used: activeUsersCount, limit: maxUsers, utilizationPct: round2((activeUsersCount / maxUsers) * 100) },
        activeBranches: { used: activeBranchesCount, limit: maxBranches, utilizationPct: round2((activeBranchesCount / maxBranches) * 100) },
        monthlyInvoices: { used: issuedInvoicesCount, limit: maxInvoices, utilizationPct: round2((issuedInvoicesCount / maxInvoices) * 100) }
      },
      selfServiceRequests: leavesRes.rows,
      availablePlans
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message, message: err.message });
  }
};

export const subscribeNewTenantPlan = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const {
    edition = 'BUSINESS_PRO',
    billingCycle = 'ANNUAL',
    currency = 'SAR',
    extraSeats = 0,
    extraBranches = 0,
    durationMonths
  } = req.body;

  const effectiveCycle = Number(durationMonths) === 1 ? 'MONTHLY' : billingCycle;
  const quote = calculateSubscriptionQuote({
    planCode: edition,
    currency,
    billingCycle: effectiveCycle,
    extraSeats: Number(extraSeats || 0),
    extraBranches: Number(extraBranches || 0)
  });

  const checkoutSession = createPendingCheckoutSession(quote);

  try {
    await withTenantTransaction(companyId, async (client) => {
      await client.query(
        `INSERT INTO saas_checkout_sessions
         (session_id, company_id, edition, billing_cycle, currency, total_amount, max_active_users, max_branches, max_monthly_invoices, status)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'PENDING')
         ON CONFLICT (session_id) DO NOTHING`,
        [
          checkoutSession.checkoutSessionId,
          companyId,
          quote.planCode,
          quote.billingCycle,
          quote.currency,
          quote.totalPayable,
          quote.provisionedQuotas.maxUsers,
          quote.provisionedQuotas.maxBranches,
          quote.provisionedQuotas.maxMonthlyInvoices
        ]
      );
    });
  } catch (err: any) {
    return res.status(503).json({
      code: 'CHECKOUT_SESSION_NOT_PERSISTED',
      error: 'تعذر حفظ جلسة الدفع. لم يتم تغيير حالة الاشتراك.',
      message: err.message
    });
  }

  return res.status(202).json({
    status: 'PAYMENT_PENDING',
    message: 'تم حفظ جلسة الدفع. لا يتم تفعيل الاشتراك إلا بعد التحقق من إشعار مزود الدفع.',
    checkoutSession,
    quote
  });
};
export const listAndApproveSelfService = async (req: Request, res: Response) => {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const { recordCode, employeeName = 'موظف بالشركة', recordType = 'ANNUAL_LEAVE', title = 'طلب إجازة اعتيادية', daysOrHours = 2 } = req.body;

  try {
    const result = await withTenantTransaction(companyId, async (client) => {
      const code = recordCode || `ESS-${Date.now().toString().slice(-6)}`;
      const upsert = await client.query(
        `INSERT INTO hr_attendance_leaves
         (company_id, branch_id, record_code, employee_name, record_type, shift_or_leave_title, hours_or_days, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'APPROVED')
         ON CONFLICT (company_id, record_code)
         DO UPDATE SET status = 'APPROVED'
         RETURNING *`,
        [companyId, user.branchId, code, employeeName, recordType, title, daysOrHours]
      );

      await writeAuditLog(client, {
        companyId,
        branchId: user.branchId,
        userId: user.userId,
        userName: user.fullName || 'مدير الموارد البشرية',
        roleName: user.roleCode,
        actionType: 'ESS_REQUEST_APPROVED',
        moduleName: 'بوابة الخدمة الذاتية للموظفين ESS',
        entityReference: code,
        details: `اعتماد طلب خدمة ذاتية (${title}) للموظف (${employeeName})`
      });

      return upsert.rows[0];
    });

    res.status(200).json({ status: 'APPROVED', request: result });
  } catch (err: any) {
    res.status(500).json({ error: err.message, message: err.message });
  }
};

export const syncOfflinePwaBatch = async (req: Request, res: Response) => {
  return res.status(501).json({
    code: 'OFFLINE_SYNC_NOT_IMPLEMENTED',
    error: 'مزامنة العمليات دون اتصال معطلة حتى اعتماد هوية الجهاز ومصدر العمليات والتحقق من المستندات والمبالغ والضرائب والمخزون ومنع التكرار.'
  });
};

export const syncOfflineTransactions = syncOfflinePwaBatch;
