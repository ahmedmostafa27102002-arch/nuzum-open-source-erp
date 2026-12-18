import crypto from 'crypto';
import { round2 } from './etaTaxService';

export type SupportedCurrency = 'EGP' | 'SAR' | 'AED' | 'USD';
export type BillingCycle = 'MONTHLY' | 'ANNUAL';
export type SaasTierCode = 'GROWTH_CORE' | 'BUSINESS_PRO' | 'ENTERPRISE_HOLDING';

export interface TierCurrencyPrice {
  monthly: number;
  annual: number;
  extraSeatMonthly: number;
  extraBranchMonthly: number;
  symbol: string;
  vatRatePct: number;
  gateway: 'PAYMOB_EG' | 'MOYASAR_KSA_MADA' | 'STRIPE_UAE_AED' | 'STRIPE_GLOBAL_USD';
}

export interface SaasPlanDefinition {
  code: SaasTierCode;
  legacyAlias: string;
  nameAr: string;
  nameEn: string;
  taglineEn: string;
  taglineAr: string;
  isPopular?: boolean;
  quotas: {
    maxUsers: number;
    maxConcurrentSessions: number;
    maxBranches: number;
    maxMonthlyInvoices: number;
  };
  enabledModules: string[];
  pricing: Record<SupportedCurrency, TierCurrencyPrice>;
}

/**
 * Auditor-Approved Multi-Currency SaaS Pricing Matrix (EGP / SAR / AED / USD)
 * - Annual billing grants 2 months FREE (pay 10 months, get 12) + Free Opening Balance Migration
 */
export const SAAS_PRICING_MATRIX: Record<SaasTierCode, SaasPlanDefinition> = {
  GROWTH_CORE: {
    code: 'GROWTH_CORE',
    legacyAlias: 'STARTER_CLOUD',
    nameAr: 'باقة النمو التجاري (Growth Core)',
    nameEn: 'Nuzum Growth Core',
    taglineEn: 'Fast self-serve cloud accounting, POS & inventory for retail and trading SMEs',
    taglineAr: 'محاسبة سحابية ومبيعات ومخزون ونقاط بيع فورية للشركات الصغيرة والمتاجر',
    quotas: {
      maxUsers: 3,
      maxConcurrentSessions: 3,
      maxBranches: 1,
      maxMonthlyInvoices: 300
    },
    enabledModules: [
      'dashboard', 'companies', 'accounting', 'sales', 'inventory', 'pos', 'statements'
    ],
    pricing: {
      EGP: { monthly: 990, annual: 9900, extraSeatMonthly: 120, extraBranchMonthly: 250, symbol: 'EGP', vatRatePct: 14, gateway: 'PAYMOB_EG' },
      SAR: { monthly: 99, annual: 990, extraSeatMonthly: 29, extraBranchMonthly: 59, symbol: 'SAR', vatRatePct: 15, gateway: 'MOYASAR_KSA_MADA' },
      AED: { monthly: 99, annual: 990, extraSeatMonthly: 29, extraBranchMonthly: 59, symbol: 'AED', vatRatePct: 5, gateway: 'STRIPE_UAE_AED' },
      USD: { monthly: 29, annual: 290, extraSeatMonthly: 9, extraBranchMonthly: 19, symbol: 'USD', vatRatePct: 0, gateway: 'STRIPE_GLOBAL_USD' }
    }
  },
  BUSINESS_PRO: {
    code: 'BUSINESS_PRO',
    legacyAlias: 'BUSINESS_PRO_TAX',
    nameAr: 'باقة الأعمال والامتثال الضريبي (Business Pro + ZATCA/ETA)',
    nameEn: 'Nuzum Business Pro (ZATCA Phase 2 & ETA v1.0)',
    taglineEn: 'Full tax compliance (KSA ZATCA Phase 2 & Egypt ETA), HR Payroll, BOM Manufacturing & Contracting',
    taglineAr: 'الربط الضريبي الرسمي (فاتورة السعودية المرحلة 2 والضرائب المصرية ETA) والتصنيع والمقاولات والرواتب',
    isPopular: true,
    quotas: {
      maxUsers: 15,
      maxConcurrentSessions: 15,
      maxBranches: 5,
      maxMonthlyInvoices: 7000
    },
    enabledModules: [
      'dashboard', 'companies', 'rbac', 'accounting', 'sales', 'inventory', 'pos', 'hr',
      'sectors', 'einvoice', 'statements', 'treasury', 'manufacturing', 'saas_portal',
      'crm_logistics', 'fx_rfq_closing', 'wms_recon_dms'
    ],
    pricing: {
      EGP: { monthly: 1990, annual: 19900, extraSeatMonthly: 220, extraBranchMonthly: 450, symbol: 'EGP', vatRatePct: 14, gateway: 'PAYMOB_EG' },
      SAR: { monthly: 199, annual: 1990, extraSeatMonthly: 39, extraBranchMonthly: 79, symbol: 'SAR', vatRatePct: 15, gateway: 'MOYASAR_KSA_MADA' },
      AED: { monthly: 199, annual: 1990, extraSeatMonthly: 39, extraBranchMonthly: 79, symbol: 'AED', vatRatePct: 5, gateway: 'STRIPE_UAE_AED' },
      USD: { monthly: 59, annual: 590, extraSeatMonthly: 15, extraBranchMonthly: 25, symbol: 'USD', vatRatePct: 0, gateway: 'STRIPE_GLOBAL_USD' }
    }
  },
  ENTERPRISE_HOLDING: {
    code: 'ENTERPRISE_HOLDING',
    legacyAlias: 'ENTERPRISE_HOLDING',
    nameAr: 'الباقة المؤسسية والشركات القابضة (Enterprise & IFRS 10)',
    nameEn: 'Nuzum Enterprise Holding (All 32 Modules + IFRS 10)',
    taglineEn: 'Multi-entity group consolidation (IFRS 10), LC/LG trade finance, FP&A & AI Copilot',
    taglineAr: 'القوائم المالية الموحدة للشركات القابضة (IFRS 10) والاعتمادات المستندية وخطابات الضمان والذكاء المالي',
    quotas: {
      maxUsers: 50,
      maxConcurrentSessions: 50,
      maxBranches: 25,
      maxMonthlyInvoices: 25000
    },
    enabledModules: [
      'dashboard', 'companies', 'rbac', 'accounting', 'sales', 'inventory', 'pos', 'hr',
      'sectors', 'einvoice', 'statements', 'treasury', 'manufacturing', 'saas_portal',
      'crm_logistics', 'fx_rfq_closing', 'wms_recon_dms', 'fpa_recurring_bi',
      'loans_lc_grc', 'consolidation_wht_notif', 'accruals_eosb_3way',
      'esg_legal_loyalty', 'lms_fieldservice_treasury_invest', 'command_center_launch'
    ],
    pricing: {
      EGP: { monthly: 3500, annual: 35000, extraSeatMonthly: 350, extraBranchMonthly: 600, symbol: 'EGP', vatRatePct: 14, gateway: 'PAYMOB_EG' },
      SAR: { monthly: 599, annual: 5990, extraSeatMonthly: 59, extraBranchMonthly: 120, symbol: 'SAR', vatRatePct: 15, gateway: 'MOYASAR_KSA_MADA' },
      AED: { monthly: 599, annual: 5990, extraSeatMonthly: 59, extraBranchMonthly: 120, symbol: 'AED', vatRatePct: 5, gateway: 'STRIPE_UAE_AED' },
      USD: { monthly: 159, annual: 1590, extraSeatMonthly: 19, extraBranchMonthly: 39, symbol: 'USD', vatRatePct: 0, gateway: 'STRIPE_GLOBAL_USD' }
    }
  }
};

export function resolvePlanByCode(rawCode?: string): SaasPlanDefinition {
  const clean = String(rawCode || 'BUSINESS_PRO').toUpperCase().trim();
  if (clean === 'GROWTH_CORE' || clean === 'STARTER_CLOUD') return SAAS_PRICING_MATRIX.GROWTH_CORE;
  if (clean === 'ENTERPRISE_HOLDING') return SAAS_PRICING_MATRIX.ENTERPRISE_HOLDING;
  return SAAS_PRICING_MATRIX.BUSINESS_PRO;
}

export function resolveCurrencyByCountry(requestedCurrency?: string, countryCode?: string): SupportedCurrency {
  const reqCur = String(requestedCurrency || '').toUpperCase().trim();
  if (reqCur === 'EGP' || reqCur === 'SAR' || reqCur === 'AED' || reqCur === 'USD') {
    return reqCur as SupportedCurrency;
  }
  const cc = String(countryCode || '').toUpperCase().trim();
  if (cc === 'SA') return 'SAR';
  if (cc === 'AE') return 'AED';
  if (cc === 'EG') return 'EGP';
  return 'USD';
}

export function calculateSubscriptionQuote(params: {
  planCode?: string;
  currency?: string;
  countryCode?: string;
  billingCycle?: string;
  extraSeats?: number;
  extraBranches?: number;
}) {
  const plan = resolvePlanByCode(params.planCode);
  const currency = resolveCurrencyByCountry(params.currency, params.countryCode);
  const isAnnual = String(params.billingCycle || 'ANNUAL').toUpperCase() !== 'MONTHLY';
  const cycle: BillingCycle = isAnnual ? 'ANNUAL' : 'MONTHLY';
  const durationMonths = isAnnual ? 12 : 1;
  const billableMonths = isAnnual ? 10 : 1; // 2 months free on annual commitment!

  const tierPrice = plan.pricing[currency];
  const baseSubscriptionAmount = isAnnual ? tierPrice.annual : tierPrice.monthly;
  const extraSeats = Math.max(0, Math.floor(Number(params.extraSeats || 0)));
  const extraBranches = Math.max(0, Math.floor(Number(params.extraBranches || 0)));

  const extraSeatsAmount = round2(extraSeats * tierPrice.extraSeatMonthly * billableMonths);
  const extraBranchesAmount = round2(extraBranches * tierPrice.extraBranchMonthly * billableMonths);
  const subtotalBeforeTax = round2(baseSubscriptionAmount + extraSeatsAmount + extraBranchesAmount);
  const annualSavingsAmount = isAnnual
    ? round2((tierPrice.monthly * 2) + (extraSeats * tierPrice.extraSeatMonthly * 2) + (extraBranches * tierPrice.extraBranchMonthly * 2))
    : 0;

  const taxAmount = round2(subtotalBeforeTax * (tierPrice.vatRatePct / 100));
  const totalPayable = round2(subtotalBeforeTax + taxAmount);

  return {
    planCode: plan.code,
    planNameAr: plan.nameAr,
    planNameEn: plan.nameEn,
    billingCycle: cycle,
    durationMonths,
    currency,
    symbol: tierPrice.symbol,
    paymentGateway: tierPrice.gateway,
    baseSubscriptionAmount,
    extraSeats,
    extraSeatsAmount,
    extraBranches,
    extraBranchesAmount,
    annualSavingsAmount,
    subtotalBeforeTax,
    vatRatePct: tierPrice.vatRatePct,
    taxAmount,
    totalPayable,
    provisionedQuotas: {
      maxUsers: plan.quotas.maxUsers + extraSeats,
      maxConcurrentSessions: plan.quotas.maxConcurrentSessions + extraSeats,
      maxBranches: plan.quotas.maxBranches + extraBranches,
      maxMonthlyInvoices: plan.quotas.maxMonthlyInvoices,
      enabledModules: plan.enabledModules
    }
  };
}

export function createPendingCheckoutSession(quote: any) {
  const sessionId = `CHK-${quote.currency}-${Date.now().toString().slice(-6)}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
  return {
    checkoutSessionId: sessionId,
    paymentGateway: quote.paymentGateway,
    checkoutUrl: null,
    status: 'PENDING_PROVIDER_CONFIGURATION',
    expiresAt: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
    quote
  };
}
