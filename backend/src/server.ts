import './config/db';
import express, { Request, Response, NextFunction } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { pool, migrationPool, queryWithTenant, registerTenantCacheInvalidator } from './config/db';
import { getSystemMigrationsEndpoint, runPendingMigrations } from './config/migrator';
import { helmetSecurityHeaders, buildCspHeader, xssSanitizerMiddleware, resolveClientIp } from './middleware/security';
import {
  login,
  mobileLogin,
  refreshSession,
  logoutSession,
  registerSaasTenant,
  revokeUserSessions,
  getSessionUser,
  authenticateJWT,
  optionalAuthenticateJWT,
  verifyCsrfProtection,
  scopeByCompany,
  adminUnlockUser,
} from './middleware/auth';
import { requireRole, requirePermission, requireAnyPermission, requirePartnerPaymentPermission, getRoleMatrix, updateRolePermissions, getJwtSecret } from './middleware/rbac';
import { requireValidLicense, startCompanyFreeTrial, checkMaxInvoices } from './middleware/licenseGuard';
import {
  postBalancedJournalEntry,
  reversePostedJournalEntry,
  getSubledgerReconciliation,
  getJournalEntries,
  getTrialBalance,
  getInvoices,
  getInvoiceById,
  getChartOfAccounts,
  createSalesOrPurchaseInvoice,
  listFinancialPeriods,
  lockFinancialPeriod,
  unlockFinancialPeriod,
} from './controllers/accountingController';
import {
  listManualJournalApprovals,
  approveManualJournalApproval,
  rejectManualJournalApproval
} from './controllers/manualJournalApprovalController';
import {
  listApprovalMatrixRules,
  listApprovalInbox,
  submitEnterpriseApprovalRequest,
  decideEnterpriseApprovalStep,
  getApprovalRequestHistory
} from './controllers/enterpriseApprovalController';
import {
  listBinLocations,
  upsertBinLocationEndpoint,
  listPutawayTasks,
  createPutawayTask,
  completePutawayTask,
  listPickingOrders,
  createPickingOrder,
  scanAndPickItem,
  listCycleCounts,
  createCycleCount,
  reconcileCycleCount,
  getWmsOverview
} from './controllers/advancedWmsController';
import { createPartnerPayment } from './controllers/partnerPaymentsController';
import {
  listPurchaseOrders,
  createPurchaseOrder,
  decidePurchaseOrder,
  receivePurchaseOrder,
  submitSupplierInvoiceMatch,
  decideSupplierInvoiceMatch
} from './controllers/purchasingController';
import { getCompanyAndBranches, createBranch } from './controllers/companyBranchController';
import { listProductsAndAlerts, recordStockMovement, createProduct } from './controllers/inventoryController';
import { runMonthlyPayroll, listSectorEntities, bulkCreateEmployees } from './controllers/posHrController';
import {
  previewStatutoryMonthlyPayroll,
  approveAndPostStatutoryMonthlyPayroll,
  exportWpsSifFile,
  getStatutoryTaxConfig
} from './controllers/statutoryPayrollController';
import {
  listEmployeeLoans,
  getEmployeeLoanSchedule,
  createEmployeeLoan,
  previewMonthlyPayroll,
  approveAndPostMonthlyPayroll
} from './controllers/employeeLoansController';
import {
  importBiometricPunches,
  computeDailyAttendanceAndPenalties,
  submitAndApproveLeaveRequest,
  calculateAndPostEosbMonthlyProvision,
  settleEmployeeEndOfService,
  getBioTimeAndHrSummary
} from './controllers/bioTimeAttendanceLeavesController';
import {
  listPdcCheques,
  createPdcCheque,
  collectOrClearPdcCheque,
  bouncePdcCheque,
  cancelPdcCheque
} from './controllers/commercialChecksController';
import {
  listFixedAssets,
  registerFixedAsset,
  previewMonthlyDepreciation,
  runAndPostMonthlyDepreciation,
  listCostCenters,
  createEnterpriseCostCenter
} from './controllers/fixedAssetsController';
import {
  disposeOrScrapFixedAsset,
  transferFixedAsset,
  listMaintenanceOrders,
  createMaintenanceOrder,
  completeMaintenanceOrderAndPostCost,
  getAssetLifecycleHistory
} from './controllers/enterpriseFixedAssetsController';
import {
  listEnterpriseBoms,
  upsertEnterpriseBomItem,
  deleteEnterpriseBomItem,
  listEnterpriseWorkOrders,
  createEnterpriseWorkOrder,
  cancelEnterpriseWorkOrder,
  executeWorkOrderBackflushAndCosting
} from './controllers/manufacturingEngineController';
import { checkoutPOS, openPosShift, closePosShift, getCurrentPosShift } from './controllers/posController';
import { issueContractingClaim, runFixedAssetsDepreciation } from './controllers/sectorsController';
import {
  submitElectronicInvoices,
  listEinvoices,
  issueSalesReturnCreditNote,
  askAiCopilot,
  getTenantTaxCredentials,
  saveTenantTaxCredentials
} from './controllers/einvoiceAiController';
import {
  getExecutiveFinancialStatements,
  getIncomeStatementReport,
  getBalanceSheetReport,
  getTrialBalanceReport
} from './controllers/reportsController';
import {
  listChequesPortfolio,
  clearChequeAndPostJournal,
  approveManagementRequest,
  exportCompanySnapshot,
} from './controllers/treasuryWorkflowController';
import {
  listManufacturingAndCostCenters,
  completeWorkOrderAndPostCost,
  handleExternalWebhook,
} from './controllers/manufacturingCostWebhookController';
import {
  handleMoyasarWebhook,
  handleStripeWebhook,
  handlePaymobWebhook,
} from './controllers/saasWebhookController';
import {
  getSaasPlansAndMetrics,
  subscribeNewTenantPlan,
  listAndApproveSelfService,
  syncOfflinePwaBatch,
} from './controllers/saasPortalController';
import {
  getCrmPipelineAndLogistics,
  convertQuotationToInvoice,
  confirmShipmentDeliveryPod,
  approveQualityOrSlaTicket,
} from './controllers/crmLogisticsQualityController';
import {
  getMultiCurrencyAndRfqState,
  revalueForeignCurrenciesAndPostJournal,
  awardRfqAndGeneratePurchase,
  closeFiscalPeriodAndTransferProfit,
} from './controllers/fxRfqClosingController';
import {
  listEnterpriseCurrenciesAndRates,
  upsertCurrencyExchangeRate,
  previewEnterpriseFxRevaluation,
  executeEnterpriseFxRevaluationBatch,
  recordAndPostRealizedFxSettlement,
  listFxRevaluationHistory,
} from './controllers/multiCurrencyFxEngineController';
import {
  getVanSalesDashboardSummary,
  createVanWarehouse,
  createAndDispatchLoadingOrder,
  syncVanSalesInvoice,
  syncVanCashCollection,
  executeVanEndOfDayClearance
} from './controllers/vanSalesDistributionController';
import {
  listFleetVehicles,
  updateFleetVehicleDetails,
  getFleetComplianceAlerts,
  startDriverTrip,
  completeDriverTrip,
  syncDriverExpense,
  approveDriverExpense,
  logFleetFuel,
  recordFleetMaintenance,
  logGpsPing,
  listDriverTrips,
  getTripGpsRoute,
  listDriverExpenses,
  listFleetFuelLogs,
  listFleetMaintenance,
  getFleetDashboardSummary,
  archiveFleetTrip,
  archiveFleetFuelLog
} from './controllers/fleetLogisticsController';
import {
  getPartnerPortalSummary,
  getPartnerStatementOfAccount,
  submitSupplierInvoice,
  reviewAndApproveSupplierInvoice,
  submitPartnerBalanceConfirmation,
  submitCustomerOrderRequest,
  provisionPartnerPortalAccess,
  getPublicDemoPartnerPortalSummary
} from './controllers/b2bPortalController';
import {
  generateCashFlowForecast,
  getLatestCashFlowForecast,
  runFinancialAnomalyAudit,
  listDetectedAnomalies,
  updateAnomalyStatus,
  getAiExecutiveSafetyMetrics
} from './controllers/predictiveAiFraudController';
import {
  createProjectContract,
  createProgressiveClaim,
  executeProductionTransformationWithScrap,
  getProjectDetailedProfitAndLoss,
  compareSubcontractorBackToBack,
  executeCleopatraCeramicsBenchmark,
  getProjectBudgetVsActual
  , upsertProjectBudgetLine
} from './controllers/enterpriseContractingCoreController';
import {
  getWmsReconAndDmsState,
  adjustWmsCycleCountVariance,
  reconcileBankStatementLine,
  archiveDocumentWithSmartOcr,
} from './controllers/wmsBankReconDmsController';
import {
  getFpaRecurringAndBiState,
  simulateFpaCashFlowScenario,
  billRecurringContractAndPostJournal,
} from './controllers/fpaRecurringBiController';
import {
  listEnterpriseRecurringContracts,
  getEnterpriseRecurringContractDetails,
  createEnterpriseRecurringContract,
  updateEnterpriseRecurringContractStatus,
  previewEnterpriseDueContracts,
  executeAutomatedRecurringBillingBatch,
  billSingleEnterpriseRecurringContract
} from './controllers/recurringBillingEngineController';
import {
  getLoansLcAndGrcState,
  payLoanInstallmentAndPostJournal,
  clearLcAndCapitalizeLandedCost,
  approveGrcControlMitigation,
} from './controllers/loansLcGrcController';
import {
  listBankGuarantees,
  issueBankGuarantee,
  releaseBankGuarantee,
  liquidateBankGuarantee,
  listLettersOfCredit,
  issueLetterOfCredit,
  landAndCloseLetterOfCredit,
  getTradeFinanceSummary
} from './controllers/tradeFinanceController';
import {
  getExecutiveBiCockpit,
  getWorkingCapitalAnalytics,
  simulateFinancialScenario,
  captureBiSnapshot,
  listBiSnapshots,
  listCovenantsAndAlerts,
  resolveAlert
} from './controllers/executiveBiController';
import {
  getConsolidationWhtAndNotifState,
  eliminateIntercompanyTransaction,
  remitWithholdingTaxForm41,
  sendOmnichannelNotification,
} from './controllers/consolidationWhtNotificationController';
import {
  getAccrualsEosbAndThreeWayState,
  amortizeAccrualOrDeferralSchedule,
  postEosbGratuityProvision,
  approveThreeWayMatchAndPayVendor,
} from './controllers/accrualsEosbThreeWayController';
import {
  getLgLegalLoyaltyAndEsgState,
  releaseLetterOfGuaranteeMargin,
  collectLegalCaseJudgment,
  redeemCustomerLoyaltyPoints,
} from './controllers/lgLegalLoyaltyEsgController';
import {
  getOkrFieldServiceAndInvestState,
  collectTreasuryInvestmentReturn,
  disburseOkrPerformanceBonus,
  billFieldServiceMission,
} from './controllers/okrFieldServiceTreasuryInvestController';
import {
  getMasterCommandCenterStatus,
  executeDataMigrationBatch,
  getMigrationTemplate,
} from './controllers/commandCenterMigrationController';
import {
  getDaftraParitySuiteState,
  collectCustomerInstallment,
  disburseSalesRepCommission,
  settleInsuranceBookingClaim,
  saveCustomPrintTemplate,
} from './controllers/daftraParityController';
import {
  listPartners,
  createPartner,
  updatePartner,
  deletePartner,
  listEmployees,
  getEmployeeById,
  createEmployee,
  createCostCenter,
  createFixedAsset,
  createAccountInChart,
  listCompanyUsers,
  createCompanyUser,
  updateCompanyUser,
  deleteOrDeactivateCompanyUser,
  upsertBomItem,
} from './controllers/masterDataController';
import {
  listProductBatches,
  createProductBatch,
  listCommercialChecks,
  recordCommercialCheck,
  updateCommercialCheckStatus,
  listDeliveryOrders,
  createDeliveryOrder,
  listCustomerPriceLists,
} from './controllers/enterpriseMarketController';
import {
  listPlatformTenants,
  updateTenantStatusAndTrial,
  generateActivationCode,
  activateLicenseByCode,
  resetDemoCompanyData
} from './controllers/platformSuperAdminController';

function loadEnvFile() {
  const envCandidates = [
    path.resolve(process.cwd(), '.env.local'),
    path.resolve(process.cwd(), '.env'),
    path.resolve(process.cwd(), '../.env.local'),
    path.resolve(process.cwd(), '../.env'),
  ];
  for (const envPath of envCandidates) {
    if (fs.existsSync(envPath)) {
      const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const eqIdx = trimmed.indexOf('=');
        if (eqIdx > 0) {
          const key = trimmed.slice(0, eqIdx).trim();
          const val = trimmed.slice(eqIdx + 1).trim().replace(/^['"]|['"]$/g, '');
          if (!process.env[key]) process.env[key] = val;
        }
      }
    }
  }
}
loadEnvFile();

const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');

// Express 4 Async Error Boundary Wrapper: automatically forwards rejected promises from any async route/middleware to next(err)
function wrapExpressHandler(fn: any): any {
  if (typeof fn !== 'function' || fn.length === 4) return fn;
  return function asyncBoundedHandler(req: Request, res: Response, next: NextFunction) {
    try {
      const maybePromise = fn(req, res, next);
      if (maybePromise && typeof maybePromise.catch === 'function') {
        maybePromise.catch(next);
      }
    } catch (syncErr) {
      next(syncErr);
    }
  };
}

for (const method of ['get', 'post', 'put', 'patch', 'delete'] as const) {
  const originalMethod = (app as any)[method].bind(app);
  (app as any)[method] = (routePath: any, ...handlers: any[]) => {
    return originalMethod(routePath, ...handlers.map(wrapExpressHandler));
  };
}

// ============================================================================
// Observability Telemetry & Tenant-Isolated In-Memory TTL Cache (v4.0)
// ============================================================================
export const telemetryMetrics = {
  startedAtMs: Date.now(),
  totalRequests: 0,
  totalErrors: 0,
  rateLimitDrops: 0,
  cacheHits: 0,
  cacheMisses: 0,
  cacheInvalidations: 0,
};

const tenantCache = new Map<string, { payload: any; expiresAt: number }>();
const MAX_CACHE_ENTRIES = 2000;

export function invalidateTenantCache(companyId?: string) {
  if (!companyId) {
    telemetryMetrics.cacheInvalidations += tenantCache.size;
    tenantCache.clear();
    return;
  }
  const prefix = `${companyId}:`;
  for (const key of tenantCache.keys()) {
    if (key.startsWith(prefix)) {
      tenantCache.delete(key);
      telemetryMetrics.cacheInvalidations++;
    }
  }
}
registerTenantCacheInvalidator(invalidateTenantCache);

function withTenantReadCache(ttlMs = 8000) {
  return (req: Request, res: Response, next: NextFunction) => {
    const companyId = (req as any).tenantCompanyId || (req as any).user?.companyId;
    if (!companyId || req.method !== 'GET') return next();
    const user = (req as any).user;
    const cacheKey = [
      companyId,
      user?.userId || 'unknown-user',
      user?.branchId || 'unknown-branch',
      user?.roleCode || 'unknown-role',
      req.originalUrl,
    ].join(':');
    const now = Date.now();
    const hit = tenantCache.get(cacheKey);
    if (hit && hit.expiresAt > now) {
      telemetryMetrics.cacheHits++;
      res.setHeader('X-Nuzum-Cache', 'HIT');
      return res.json(hit.payload);
    }
    telemetryMetrics.cacheMisses++;
    res.setHeader('X-Nuzum-Cache', 'MISS');
    const origJson = res.json.bind(res);
    res.json = (body: any) => {
      if (res.statusCode >= 200 && res.statusCode < 300) {
        if (tenantCache.size >= MAX_CACHE_ENTRIES) {
          const oldestKey = tenantCache.keys().next().value;
          if (oldestKey) tenantCache.delete(oldestKey);
        }
        tenantCache.set(cacheKey, { payload: body, expiresAt: Date.now() + ttlMs });
      }
      return origJson(body);
    };
    next();
  };
}

const rateBuckets = new Map<string, { count: number; resetAt: number }>();
const MAX_RATE_BUCKETS = 10000;

export function createMemoryRateLimiter(maxRequests: number, windowMs: number) {
  return (req: Request, res: Response, next: NextFunction) => {
    let rawIp = '';
    try {
      rawIp = resolveClientIp(req);
    } catch (e: any) {
      return res.status(400).json({
        code: 'CLIENT_IP_RESOLUTION_REJECTED',
        error: 'تعذر استخلاص عنوان IP الخاص بالاتصال بشكل آمن أو أن المقبس غير صالح.'
      });
    }
    const key = `${rawIp}:${req.baseUrl || req.path}`;
    const now = Date.now();
    if (rateBuckets.size > MAX_RATE_BUCKETS) {
      for (const [k, v] of rateBuckets.entries()) {
        if (now > v.resetAt) rateBuckets.delete(k);
      }
    }
    let bucket = rateBuckets.get(key);
    if (!bucket || now > bucket.resetAt) {
      bucket = { count: 1, resetAt: now + windowMs };
      rateBuckets.set(key, bucket);
    } else {
      bucket.count += 1;
    }
    const remaining = Math.max(0, maxRequests - bucket.count);
    const resetSec = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
    res.setHeader('RateLimit-Limit', String(maxRequests));
    res.setHeader('RateLimit-Remaining', String(remaining));
    res.setHeader('RateLimit-Reset', String(resetSec));
    if (bucket.count > maxRequests) {
      telemetryMetrics.rateLimitDrops++;
      return res.status(429).json({
        code: 'RATE_LIMIT_EXCEEDED',
        error: 'تم تجاوز الحد الأقصى للطلبات المسموح بها في الدقيقة. يرجى الانتظار قليلاً ثم المحاولة.'
      });
    }
    next();
  };
}

export function createRateLimiter(maxRequests: number, windowMs: number, keyResolver?: any) {
  if (typeof rateLimit === 'function' && process.env.USE_EXPRESS_RATE_LIMIT === 'true') {
    return rateLimit({
      windowMs,
      max: maxRequests,
      ...(keyResolver ? { keyGenerator: keyResolver } : {}),
      standardHeaders: true,
      legacyHeaders: false,
      message: {
        code: 'RATE_LIMIT_EXCEEDED',
        error: 'تم تجاوز الحد الأقصى للطلبات المسموح بها في الدقيقة. يرجى الانتظار قليلاً ثم المحاولة.'
      }
    });
  }
  return async (req: Request, res: Response, next: NextFunction) => {
    let rawKey = '';
    try {
      rawKey = keyResolver
        ? keyResolver(req)
        : `${resolveClientIp(req)}:${req.path}`;
    } catch (ipErr: any) {
      return res.status(400).json({
        code: 'CLIENT_IP_RESOLUTION_REJECTED',
        error: 'تعذر استخلاص عنوان IP الخاص بالاتصال بشكل آمن أو أن المقبس غير صالح.'
      });
    }
    // Hash key with SHA-256 (64 hex characters) to protect PII and ensure deterministic DB bucket keys
    const key = crypto.createHash('sha256').update(rawKey).digest('hex').slice(0, 64);
    try {
      const qRes = await pool.query(
        `SELECT count, reset_sec FROM consume_rate_limit_bucket($1, $2)`,
        [key, windowMs]
      );
      const row = qRes.rows[0];
      const count = Number(row?.count || 1);
      const resetSec = Math.max(1, Number(row?.reset_sec || Math.ceil(windowMs / 1000)));
      const remaining = Math.max(0, maxRequests - count);

      res.setHeader('RateLimit-Limit', String(maxRequests));
      res.setHeader('RateLimit-Remaining', String(remaining));
      res.setHeader('RateLimit-Reset', String(resetSec));
      res.setHeader('X-RateLimit-Limit', String(maxRequests));
      res.setHeader('X-RateLimit-Remaining', String(remaining));

      const windowDesc = windowMs >= 3600_000 ? 'في الساعة' : 'في الدقيقة';
      if (count > maxRequests) {
        telemetryMetrics.rateLimitDrops++;
        return res.status(429).json({
          code: 'RATE_LIMIT_EXCEEDED',
          error: `تم تجاوز الحد الأقصى للطلبات المسموح بها ${windowDesc}. يرجى الانتظار قليلاً ثم المحاولة.`
        });
      }
      return next();
    } catch {
      // In-memory fallback if DB pool is unavailable during bootstrapping
      const now = Date.now();
      if (rateBuckets.size > MAX_RATE_BUCKETS) {
        for (const [k, v] of rateBuckets.entries()) {
          if (now > v.resetAt) rateBuckets.delete(k);
        }
      }
      let bucket = rateBuckets.get(key);
      if (!bucket || now > bucket.resetAt) {
        bucket = { count: 1, resetAt: now + windowMs };
        rateBuckets.set(key, bucket);
      } else {
        bucket.count += 1;
      }
      const remaining = Math.max(0, maxRequests - bucket.count);
      const resetSec = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
      res.setHeader('RateLimit-Limit', String(maxRequests));
      res.setHeader('RateLimit-Remaining', String(remaining));
      res.setHeader('RateLimit-Reset', String(resetSec));
      res.setHeader('X-RateLimit-Limit', String(maxRequests));
      res.setHeader('X-RateLimit-Remaining', String(remaining));

      const windowDesc = windowMs >= 3600_000 ? 'في الساعة' : 'في الدقيقة';
      if (bucket.count > maxRequests) {
        telemetryMetrics.rateLimitDrops++;
        return res.status(429).json({
          code: 'RATE_LIMIT_EXCEEDED',
          error: `تم تجاوز الحد الأقصى للطلبات المسموح بها ${windowDesc}. يرجى الانتظار قليلاً ثم المحاولة.`
        });
      }
      return next();
    }
  };
}

// 1. Helmet Security Headers (CSP unified with backend/vercel.json — hardened connect-src)
if (typeof helmet === 'function') {
  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'", 'https:', 'data:', 'blob:', "'unsafe-inline'"],
          scriptSrc: ["'self'", "'unsafe-inline'", "'unsafe-eval'", 'https://fonts.googleapis.com'],
          styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
          fontSrc: ["'self'", 'https://fonts.gstatic.com', 'data:'],
          imgSrc: ["'self'", 'data:', 'blob:', 'https:'],
          connectSrc: ["'self'", 'https://*.trycloudflare.com'],
          frameAncestors: ["'self'"],
          objectSrc: ["'none'"],
          baseUri: ["'self'"],
        },
      },
      crossOriginEmbedderPolicy: false,
    })
  );
}
app.use(helmetSecurityHeaders());

// 1.5. Unified Request ID Tracker (X-Request-Id)
app.use((req: Request, res: Response, next: NextFunction) => {
  const incoming = req.headers['x-request-id'];
  const reqId = typeof incoming === 'string' && incoming.trim() ? incoming.trim() : crypto.randomUUID();
  (res.locals as any).requestId = reqId;
  res.setHeader('X-Request-Id', reqId);
  next();
});

// 2. Telemetry Counter
app.use((_req: Request, _res: Response, next: NextFunction) => {
  telemetryMetrics.totalRequests++;
  next();
});

// 3. Strict CORS Configuration
const allowedOrigins = (process.env.FRONTEND_ORIGIN || 'http://localhost:8080,http://127.0.0.1:8080,http://localhost:4000,http://127.0.0.1:4000,https://erp.example.com')
  .split(',')
  .map((o) => o.trim())
  .filter(Boolean);

app.use(
  cors({
    origin: (origin, callback) => {
      if (!origin) {
        return callback(null, false);
      }
      const allowWildcard = process.env.NODE_ENV !== 'production' && allowedOrigins.includes('*');
      if (allowedOrigins.includes(origin) || allowWildcard) {
        return callback(null, origin);
      }
      return callback(null, false);
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-CSRF-Token', 'X-Idempotency-Key', 'X-Webhook-Signature', 'X-Token-Pin', 'X-Company-Id', 'X-Tenant-Scope', 'X-Tenant-Id'],
    exposedHeaders: ['X-Nuzum-Cache', 'X-Tenant-Scope', 'RateLimit-Limit', 'RateLimit-Remaining', 'RateLimit-Reset'],
  })
);

// 4. Body Parser (raw body for payment webhooks) & Deep XSS/Prototype-Pollution Sanitizer
app.use((req, res, next) => {
  const isWebhook =
    req.originalUrl.startsWith('/api/v1/saas/webhooks/') || req.originalUrl.startsWith('/api/v1/webhooks/');
  if (isWebhook && typeof express.raw === 'function') {
    return express.raw({ type: '*/*', limit: '2mb' })(req, res, (err) => {
      if (err) return next(err);
      const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.from('');
      (req as any).rawBody = buf.toString('utf8');
      try {
        req.body = JSON.parse((req as any).rawBody || '{}');
      } catch {
        req.body = {};
      }
      next();
    });
  }
  return express.json({ limit: '2mb' })(req, res, next);
});
app.use(xssSanitizerMiddleware);

// Transparent normalization: rewrite unprefixed API paths to /api/v1
app.use((req, _res, next) => {
  const unprefixedPrefixes = [
    '/einvoice', '/eta', '/tax', '/accounting', '/sales', '/inventory',
    '/pos', '/hr', '/treasury', '/sectors', '/reports',
    '/vansales', '/van-sales', '/fleet', '/contracting',
    '/command-center', '/workflow', '/auth'
  ];
  if (!req.url.startsWith('/api/v1') && !req.url.startsWith('/public') && !req.url.startsWith('/static') && !req.url.endsWith('.html') && !req.url.endsWith('.js') && !req.url.endsWith('.css')) {
    for (const prefix of unprefixedPrefixes) {
      if (req.url === prefix || req.url.startsWith(prefix + '/') || req.url.startsWith(prefix + '?')) {
        req.url = '/api/v1' + req.url;
        break;
      }
    }
  }
  next();
});

// 4.9. Enforce strict Cache-Control on all API endpoints (P0 Security Standard)
app.use(['/api', '/api/v1'], (_req: Request, res: Response, next: NextFunction) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.setHeader('Pragma', 'no-cache');
  next();
});

// 5. Global API In-Memory Rate Limiter (240 requests/minute per IP+route)
app.use('/api/v1', createMemoryRateLimiter(240, 60_000));

// ============================================================================
// 1. Public, Observability & SaaS Self-Service Endpoints (Before License Guard)
// ============================================================================
app.get('/api/v1/health', (_req, res) => {
  res.json({
    status: 'ALIVE',
    version: '4.0.0',
    uptimeSeconds: Math.floor((Date.now() - telemetryMetrics.startedAtMs) / 1000),
  });
});

let cachedMigrationCheck: any = {
  time: 0,
  status: 'APPLIED'
};

app.get('/api/v1/health/ready', async (_req, res) => {
  const isProd = process.env.NODE_ENV === 'production';
  const dependencies: Record<string, any> = { database: 'UNKNOWN', migrations: 'UNKNOWN' };
  let allReady = true;
  try {
    await pool.query('SELECT 1');
    dependencies.database = 'READY';
  } catch {
    dependencies.database = 'UNAVAILABLE';
    allReady = false;
  }
  try {
    const now = Date.now();
    if (now - cachedMigrationCheck.time < 60000 && cachedMigrationCheck.status === 'APPLIED') {
      dependencies.migrations = 'APPLIED';
    } else {
      const { inspectMigrations, runPendingMigrations } = require('./config/migrator');
      let migrationStatuses = await inspectMigrations();
      let pending = migrationStatuses.filter((m: any) => m.status !== 'APPLIED');

      // Only auto-apply pending migrations on health probes outside production (or when explicitly enabled for serverless)
      if (pending.length > 0 && (!isProd || process.env.ALLOW_HEALTH_AUTO_MIGRATE === 'true')) {
        try {
          await runPendingMigrations();
          migrationStatuses = await inspectMigrations();
          pending = migrationStatuses.filter((m: any) => m.status !== 'APPLIED');
        } catch (migErr: any) {
          console.error('[AUTO_MIGRATE_ON_HEALTH_CHECK_ERROR]', migErr);
        }
      }

      if (pending.length > 0) {
        dependencies.migrations = isProd ? 'PENDING' : `PENDING (${pending.length} remaining)`;
        if (!isProd) {
          dependencies.pendingDetails = pending.map((p: any) => ({ file: p.filename, status: p.status }));
        }
        cachedMigrationCheck = { time: now, status: dependencies.migrations };
        allReady = false;
      } else {
        dependencies.migrations = 'APPLIED';
        cachedMigrationCheck = { time: now, status: 'APPLIED' };
      }
    }
  } catch (err: any) {
    console.error('[HEALTH_READY_MIGRATION_CHECK_ERROR]', err);
    if (cachedMigrationCheck.status === 'APPLIED' && Date.now() - cachedMigrationCheck.time < 300000) {
      dependencies.migrations = 'APPLIED';
    } else {
      dependencies.migrations = 'CHECK_FAILED';
      if (!isProd) {
        dependencies.migrationError = String(err?.message || err);
      }
      allReady = false;
    }
  }
  const status = allReady ? 'READY' : 'NOT_READY';
  res.status(allReady ? 200 : 503).json({
    status,
    dependencies,
    uptimeSeconds: Math.floor((Date.now() - telemetryMetrics.startedAtMs) / 1000),
  });
});

app.post('/api/v1/internal/clear-lockouts', (req, res) => {
  const socketIp = req.socket?.remoteAddress;
  const isLoopback = socketIp === '127.0.0.1' || socketIp === '::1' || socketIp === '::ffff:127.0.0.1';
  if (!isLoopback) {
    return res.status(403).json({ error: 'FORBIDDEN_INTERNAL_ONLY' });
  }
  const { clearAllLockoutCaches } = require('./controllers/authController');
  clearAllLockoutCaches();
  res.json({ success: true, message: 'All in-memory lockout and rate-limiting caches cleared successfully.' });
});

app.get('/api/v1/system/metrics', authenticateJWT, requireRole(['OWNER', 'ADMIN', 'SUPER_ADMIN']), (_req, res) => {
  const mem = process.memoryUsage();
  res.json({
    service: 'nuzum-cloud-erp-backend',
    version: '4.0.0',
    uptimeSeconds: Math.floor((Date.now() - telemetryMetrics.startedAtMs) / 1000),
    http: {
      totalRequests: telemetryMetrics.totalRequests,
      totalErrors: telemetryMetrics.totalErrors,
      rateLimitDrops: telemetryMetrics.rateLimitDrops,
    },
    tenantCache: {
      activeKeys: tenantCache.size,
      hits: telemetryMetrics.cacheHits,
      misses: telemetryMetrics.cacheMisses,
      invalidations: telemetryMetrics.cacheInvalidations,
    },
    dbPool: {
      totalCount: pool.totalCount,
      idleCount: pool.idleCount,
      waitingCount: pool.waitingCount,
    },
    memoryMb: {
      rss: Math.round(mem.rss / 1024 / 1024),
      heapUsed: Math.round(mem.heapUsed / 1024 / 1024),
      heapTotal: Math.round(mem.heapTotal / 1024 / 1024),
    },
  });
});

app.get('/api/v1/system/migrations', authenticateJWT, requireRole(['OWNER', 'ADMIN', 'SUPER_ADMIN']), getSystemMigrationsEndpoint);

app.post(
  '/api/v1/auth/register',
  createRateLimiter(3, 3600_000, (req: Request) => `reg:${resolveClientIp(req)}`),
  registerSaasTenant
);
app.post(
  '/api/v1/auth/login',
  createRateLimiter(10, 60_000, (req: Request) => {
    const body = req.body || {};
    const identity = String(body.username || body.email || 'anonymous').trim().toLowerCase();
    const company = String(body.companyNumber || body.companyTaxNumber || body.companyId || 'unknown').trim();
    return `${resolveClientIp(req)}:${company}:${identity}:/api/v1/auth/login`;
  }),
  login
);
app.post(
  '/api/v1/auth/mobile/login',
  createRateLimiter(10, 60_000, (req: Request) => {
    const body = req.body || {};
    const identity = String(body.username || body.email || 'anonymous').trim().toLowerCase();
    const company = String(body.companyNumber || body.companyTaxNumber || body.companyId || 'unknown').trim();
    return `${resolveClientIp(req)}:${company}:${identity}:/api/v1/auth/mobile/login`;
  }),
  mobileLogin
);
app.post('/api/v1/auth/refresh', createRateLimiter(120, 60_000), refreshSession);
app.post('/api/v1/auth/logout', logoutSession);
app.get('/api/v1/auth/me', authenticateJWT, getSessionUser);

app.get(['/.well-known/security.txt', '/security.txt'], (_req: Request, res: Response) => {
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.send(
    `Contact: mailto:security@nuzum-erp.com
Expires: 2027-12-31T23:59:59.000Z
Preferred-Languages: ar, en
Policy: https://app.nuzum-erp.com/security
`
  );
});
app.post('/api/v1/webhooks/external', createRateLimiter(120, 60_000), handleExternalWebhook);
app.post('/api/v1/saas/webhooks/moyasar', createRateLimiter(120, 60_000), handleMoyasarWebhook);
app.post('/api/v1/saas/webhooks/stripe', createRateLimiter(120, 60_000), handleStripeWebhook);
app.post('/api/v1/saas/webhooks/paymob', createRateLimiter(120, 60_000), handlePaymobWebhook);

app.get('/api/v1/system/license-status', authenticateJWT, requireValidLicense, (req, res) => {
  res.json({
    status: 'VALID',
    securityMode: 'httpOnly Cookie + Stateful Refresh Rotation + CSRF Strict + PostgreSQL RLS + Open-Source MIT Edition',
    license: (req as any).license,
  });
});

app.post('/api/v1/system/start-trial', authenticateJWT, verifyCsrfProtection, startCompanyFreeTrial);
app.post(
  '/api/v1/system/demo-reset',
  createRateLimiter(60, 60_000),
  authenticateJWT,
  verifyCsrfProtection,
  scopeByCompany,
  resetDemoCompanyData
);

// Platform Super Admin Governance (Owner Command Center - Rate Limited 5 req/min)
const platformRateLimiter = createRateLimiter(5, 60_000);
app.get('/api/v1/platform/tenants', platformRateLimiter, listPlatformTenants);
app.post('/api/v1/platform/tenants/:id/status', platformRateLimiter, updateTenantStatusAndTrial);
app.post('/api/v1/platform/generate-activation-code', platformRateLimiter, generateActivationCode);

function routeMatches(appInstance: any, reqMethod: string, reqPath: string): boolean {
  const stack = appInstance?._router?.stack || [];
  for (const layer of stack) {
    if (layer.route) {
      if (layer.match(reqPath)) {
        if (!reqMethod || layer.route.methods[reqMethod.toLowerCase()]) {
          return true;
        }
      }
    }
  }
  return false;
}

// ============================================================================
// 2. Global Security & Tenant Isolation Pipeline for Protected ERP Routes
// ============================================================================
app.use('/api/v1', (req, res, next) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.setHeader('Pragma', 'no-cache');
  if (req.method !== 'OPTIONS') {
    const cleanPath = req.originalUrl.split('?')[0].replace(/\/+$/, '') || '/';
    if (!routeMatches(app, req.method, cleanPath)) {
      const reqId = (res.locals as any).requestId || crypto.randomUUID();
      return res.status(404).json({
        code: 'NOT_FOUND',
        field: null,
        message: 'المسار المطلوب غير موجود في واجهة برمجة التطبيقات (API).',
        requestId: reqId
      });
    }
  }

  const isPublicAuth =
    req.path === '/auth/login' ||
    req.path === '/auth/mobile/login' ||
    req.path === '/auth/register' ||
    req.path === '/auth/refresh' ||
    req.path === '/auth/logout';

  const isPublicB2B = req.path === '/b2b-portal/summary';

  if (
    isPublicAuth ||
    isPublicB2B ||
    req.path.startsWith('/webhooks/') ||
    req.path.startsWith('/saas/webhooks/') ||
    req.path.startsWith('/platform/') ||
    req.path === '/health'
  ) {
    return next();
  }
  authenticateJWT(req as any, res, (err?: any) => {
    if (err) return next(err);
    // Hardened Cache-Control on all authenticated API responses (P0 Security Standard)
    res.setHeader('Cache-Control', 'no-store, private');
    res.setHeader('Pragma', 'no-cache');
    verifyCsrfProtection(req as any, res, (csrfErr?: any) => {
      if (csrfErr) return next(csrfErr);
      scopeByCompany(req as any, res, (scopeErr?: any) => {
        if (scopeErr) return next(scopeErr);
        if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS') {
          invalidateTenantCache((req as any).tenantCompanyId || (req as any).user?.companyId);
        }
        requireValidLicense(req as any, res, next);
      });
    });
  });
});

// Companies, Branches, Users & Session Management
app.get('/api/v1/companies', getCompanyAndBranches);
app.get('/api/v1/companies/branches', getCompanyAndBranches);
app.post('/api/v1/companies/branches', requirePermission('companies', 'create'), createBranch);
app.get('/api/v1/companies/users', requirePermission('companies', 'view'), listCompanyUsers);
app.get('/api/v1/users', requirePermission('companies', 'view'), listCompanyUsers);
app.post('/api/v1/companies/users', requirePermission('companies', 'create'), createCompanyUser);
app.put('/api/v1/companies/users/:id', requirePermission('companies', 'edit'), updateCompanyUser);
app.delete('/api/v1/companies/users/:id', requirePermission('companies', 'delete'), deleteOrDeactivateCompanyUser);
app.post('/api/v1/auth/revoke-sessions', requirePermission('rbac', 'approve'), revokeUserSessions);
app.post(['/api/v1/auth/users/:userId/unlock', '/api/v1/admin/users/:userId/unlock'], requirePermission('companies', 'edit'), adminUnlockUser);

// RBAC Role Matrix Management
app.get('/api/v1/rbac/roles', requirePermission('rbac', 'view'), getRoleMatrix);
app.put('/api/v1/rbac/roles/permissions', requirePermission('rbac', 'approve'), updateRolePermissions);

// Accounting, Balanced Journal Engine, Reversal, Reconciliation & Multi-Line Invoices
app.get('/api/v1/accounting/trial-balance', requirePermission('accounting', 'view'), withTenantReadCache(6000), getTrialBalance);
app.get('/api/v1/accounting/reports/trial-balance', requirePermission('statements', 'view'), withTenantReadCache(6000), getExecutiveFinancialStatements);
app.get('/api/v1/accounting/reconcile-subledgers', requirePermission('accounting', 'view'), getSubledgerReconciliation);
app.post('/api/v1/accounting/accounts', requirePermission('accounting', 'create'), createAccountInChart);
app.get('/api/v1/accounting/journal-entries', requirePermission('accounting', 'view'), getJournalEntries);
app.post('/api/v1/accounting/journal-entries', requirePermission('accounting', 'post'), postBalancedJournalEntry);
app.get('/api/v1/accounting/journal-approvals', requirePermission('accounting', 'approve'), listManualJournalApprovals);
app.post('/api/v1/accounting/journal-approvals/:id/approve', requirePermission('accounting', 'approve'), approveManualJournalApproval);
app.post('/api/v1/accounting/journal-approvals/:id/reject', requirePermission('accounting', 'approve'), rejectManualJournalApproval);

// Enterprise Multi-Tier Approval Matrix & Delegation of Authority (DOA)
app.get('/api/v1/approvals/matrix', requirePermission('rbac', 'view'), listApprovalMatrixRules);
app.get('/api/v1/approvals/inbox', requirePermission('dashboard', 'view'), listApprovalInbox);
app.post('/api/v1/approvals/requests', requirePermission('accounting', 'create'), submitEnterpriseApprovalRequest);
app.post('/api/v1/approvals/requests/:id/decide', requirePermission('accounting', 'approve'), decideEnterpriseApprovalStep);
app.get('/api/v1/approvals/requests/:id/history', requirePermission('dashboard', 'view'), getApprovalRequestHistory);
app.post('/api/v1/accounting/journal-entries/:id/reverse', requirePermission('accounting', 'post'), reversePostedJournalEntry);
app.post('/api/v1/accounting/close-year', requirePermission('accounting', 'post'), closeFiscalPeriodAndTransferProfit);
app.get('/api/v1/accounting/periods', requirePermission('accounting', 'view'), listFinancialPeriods);
app.post('/api/v1/accounting/periods/lock', requirePermission('accounting', 'approve'), lockFinancialPeriod);
app.post('/api/v1/accounting/financial-periods/lock', requirePermission('accounting', 'approve'), lockFinancialPeriod);
app.post('/api/v1/accounting/periods/unlock', requirePermission('accounting', 'approve'), unlockFinancialPeriod);
app.post('/api/v1/accounting/financial-periods/unlock', requirePermission('accounting', 'approve'), unlockFinancialPeriod);
app.get('/api/v1/sales/invoices', requirePermission('sales', 'view'), getInvoices);
app.get('/api/v1/sales/invoices/:id', requirePermission('sales', 'view'), getInvoiceById);
app.post('/api/v1/sales/invoices', requirePermission('sales', 'create'), createSalesOrPurchaseInvoice);
app.post('/api/v1/accounting/partner-payments', requirePartnerPaymentPermission, createPartnerPayment);

// Purchase orders, controlled receipts, and independently verified supplier invoice matching.
app.get('/api/v1/purchasing/orders', requirePermission('purchasing', 'view'), listPurchaseOrders);
app.post('/api/v1/purchasing/orders', requirePermission('purchasing', 'post'), createPurchaseOrder);
app.post('/api/v1/purchasing/orders/:id/decision', requirePermission('purchasing', 'approve'), decidePurchaseOrder);
app.post('/api/v1/purchasing/orders/:id/receipts', requirePermission('inventory', 'edit'), receivePurchaseOrder);
app.post(
  '/api/v1/purchasing/receipts/:receiptId/invoice-matches',
  (req, res, next) => {
    const user = req.user;
    if (!user) return res.status(401).json({ error: 'غير مصرح' });
    if (user.roleCode === 'ADMIN' || user.roleCode === 'OWNER') return next();
    if (user.roleCode === 'AUDITOR') {
      return res.status(403).json({ error: 'منع الوصول: دور المراجع مقيد بالعرض فقط.' });
    }
    const hasPurchasingPost = user.permissions?.purchasing?.includes('post');
    const hasAccountingPost = user.permissions?.accounting?.includes('post');
    if (hasPurchasingPost || hasAccountingPost) {
      return next();
    }
    return res.status(403).json({
      error: `منع الوصول (RBAC): دورك الحالي (${user.roleCode}) لا يملك صلاحية تقديم مطابقة فواتير الموردين.`
    });
  },
  submitSupplierInvoiceMatch
);
app.post('/api/v1/purchasing/invoice-matches/:id/decision', requirePermission('purchasing', 'approve'), decideSupplierInvoiceMatch);
app.get('/api/v1/purchasing/suppliers', requirePermission('purchasing', 'view'), (req, res) => {
  req.query.partnerType = 'SUPPLIER';
  return listPartners(req, res);
});

// Partners (Customers & Suppliers CRUD)
app.get('/api/v1/partners', requirePermission('sales', 'view'), listPartners);
app.post('/api/v1/partners', requirePermission('sales', 'create'), createPartner);
app.put('/api/v1/partners/:id', requirePermission('sales', 'edit'), updatePartner);
app.delete('/api/v1/partners/:id', requirePermission('sales', 'delete'), deletePartner);
app.get('/api/v1/crm/customers', requirePermission('sales', 'view'), listPartners);
app.post('/api/v1/crm/customers', requirePermission('sales', 'create'), createPartner);
app.put('/api/v1/crm/customers/:id', requirePermission('sales', 'edit'), updatePartner);
app.delete('/api/v1/crm/customers/:id', requirePermission('sales', 'delete'), deletePartner);

// Inventory & Warehouses
app.get('/api/v1/inventory/products', requirePermission('inventory', 'view'), listProductsAndAlerts);
app.post('/api/v1/inventory/products', requirePermission('inventory', 'create'), createProduct);
app.post('/api/v1/inventory/movements', requirePermission('inventory', 'edit'), recordStockMovement);

// Advanced WMS & Multi-Bin Spatial Locations, Directed Put-Away, Wave Picking & Cycle Counts
app.get('/api/v1/wms/bins', requirePermission('inventory', 'view'), listBinLocations);
app.post('/api/v1/wms/bins', requirePermission('inventory', 'create'), upsertBinLocationEndpoint);
app.get('/api/v1/wms/putaway/tasks', requirePermission('inventory', 'view'), listPutawayTasks);
app.post('/api/v1/wms/putaway/create', requirePermission('inventory', 'create'), createPutawayTask);
app.post('/api/v1/wms/putaway/:id/complete', requirePermission('inventory', 'edit'), completePutawayTask);
app.get('/api/v1/wms/picking/orders', requirePermission('inventory', 'view'), listPickingOrders);
app.post('/api/v1/wms/picking/create', requirePermission('inventory', 'create'), createPickingOrder);
app.post('/api/v1/wms/picking/items/:id/scan', requirePermission('inventory', 'edit'), scanAndPickItem);
app.get('/api/v1/wms/cycle-counts', requirePermission('inventory', 'view'), listCycleCounts);
app.post('/api/v1/wms/cycle-counts/create', requirePermission('inventory', 'create'), createCycleCount);
app.post('/api/v1/wms/cycle-counts/reconcile', requirePermission('inventory', 'edit'), reconcileCycleCount);
app.get('/api/v1/wms/overview', requirePermission('inventory', 'view'), getWmsOverview);

// Cloud POS, HR Payroll, Employees & Specialized Sectors
app.post('/api/v1/pos/checkout', requirePermission('pos', 'create'), checkoutPOS);
app.post('/api/v1/pos/shifts/open', requirePermission('pos', 'create'), openPosShift);
app.post('/api/v1/pos/shifts/close', requirePermission('pos', 'create'), closePosShift);
app.get('/api/v1/pos/shifts/current', requirePermission('pos', 'view'), getCurrentPosShift);
app.get('/api/v1/hr/employees', requirePermission('hr', 'view'), listEmployees);
app.get('/api/v1/hr/employees/:id', requirePermission('hr', 'view'), getEmployeeById);
app.post('/api/v1/hr/employees', requirePermission('hr', 'create'), createEmployee);
app.post('/api/v1/hr/employees/bulk', requirePermission('hr', 'create'), bulkCreateEmployees);
app.post('/api/v1/hr/payroll/run', requirePermission('hr', 'post'), runMonthlyPayroll);
app.get('/api/v1/hr/loans', requirePermission('hr', 'view'), listEmployeeLoans);
app.get('/api/v1/hr/loans/:id/schedule', requirePermission('hr', 'view'), getEmployeeLoanSchedule);
app.post('/api/v1/hr/loans', requirePermission('hr', 'create'), createEmployeeLoan);
app.post('/api/v1/hr/payroll/preview', requirePermission('hr', 'view'), previewMonthlyPayroll);
app.post('/api/v1/hr/payroll/approve-and-post', requirePermission('hr', 'post'), approveAndPostMonthlyPayroll);

// Enterprise Statutory Payroll, Tax Brackets, Social Insurance & WPS (Wage Protection System)
app.get('/api/v1/hr/payroll/statutory/config', requirePermission('hr', 'view'), getStatutoryTaxConfig);
app.post('/api/v1/hr/payroll/statutory/preview', requirePermission('hr', 'view'), previewStatutoryMonthlyPayroll);
app.post('/api/v1/payroll/statutory/preview', requirePermission('hr', 'view'), previewStatutoryMonthlyPayroll);
app.post('/api/v1/hr/payroll/statutory/approve-and-post', requirePermission('hr', 'post'), approveAndPostStatutoryMonthlyPayroll);
app.post('/api/v1/payroll/statutory/approve-and-post', requirePermission('hr', 'post'), approveAndPostStatutoryMonthlyPayroll);
app.get('/api/v1/hr/payroll/wps-export', requirePermission('hr', 'view'), exportWpsSifFile);
app.get('/api/v1/payroll/wps-export', requirePermission('hr', 'view'), exportWpsSifFile);
app.post('/api/v1/hr/payroll/wps-export', requirePermission('hr', 'view'), exportWpsSifFile);
app.post('/api/v1/payroll/wps-export', requirePermission('hr', 'view'), exportWpsSifFile);

// HR Bio-Time Attendance, Leave Balances & End-of-Service Benefits (Phase 7)
app.post('/api/v1/hr/biometric/punches', requirePermission('hr', 'create'), importBiometricPunches);
app.post('/api/v1/hr/attendance/compute-daily', requirePermission('hr', 'edit'), computeDailyAttendanceAndPenalties);
app.post('/api/v1/hr/leaves/request', requirePermission('hr', 'create'), submitAndApproveLeaveRequest);
app.post('/api/v1/hr/eosb/provision-monthly', requirePermission('hr', 'post'), calculateAndPostEosbMonthlyProvision);
app.post('/api/v1/hr/eosb/settle', requirePermission('hr', 'post'), settleEmployeeEndOfService);
app.get('/api/v1/hr/biotime/summary', requirePermission('hr', 'view'), getBioTimeAndHrSummary);
app.get('/api/v1/sectors/overview', requirePermission('sectors', 'view'), listSectorEntities);
app.post('/api/v1/sectors/claim', requirePermission('sectors', 'create'), issueContractingClaim);
app.post('/api/v1/sectors/fixed-assets', requirePermission('sectors', 'create'), createFixedAsset);
app.post('/api/v1/sectors/depreciation', requirePermission('sectors', 'post'), runFixedAssetsDepreciation);

// Official E-Invoicing (ETA v1.0 / ZATCA), Credit Notes & AI Copilot
const etaListRoutes = [
  '/api/v1/einvoice/invoices',
  '/api/v1/tax/eta/invoices',
  '/api/v1/tax/eta/documents',
  '/einvoice/invoices',
  '/tax/eta/invoices',
  '/tax/eta/documents'
];
etaListRoutes.forEach(r => app.get(r, requirePermission('einvoice', 'view'), listEinvoices));

const etaSubmitRoutes = [
  '/api/v1/einvoice/submit',
  '/api/v1/tax/eta/submit',
  '/api/v1/tax/eta/invoices',
  '/api/v1/tax/eta/submit-invoices',
  '/api/v1/eta/submit',
  '/einvoice/submit',
  '/tax/eta/submit',
  '/tax/eta/invoices',
  '/tax/eta/submit-invoices',
  '/eta/submit'
];
etaSubmitRoutes.forEach(r => app.post(r, requirePermission('einvoice', 'approve'), submitElectronicInvoices));

app.post('/api/v1/einvoice/credit-note', requirePermission('sales', 'create'), issueSalesReturnCreditNote);
app.get(['/api/v1/tax/credentials', '/tax/credentials'], requireRole(['OWNER', 'ADMIN', 'CFO']), getTenantTaxCredentials);
app.post(['/api/v1/tax/credentials', '/tax/credentials'], requireRole(['OWNER', 'ADMIN', 'CFO']), saveTenantTaxCredentials);
app.post('/api/v1/ai/copilot', requireRole(['OWNER', 'ADMIN', 'CFO', 'ACCOUNTANT']), requirePermission('accounting', 'view'), askAiCopilot);

// Financial Statements, IAS 7 Cash Flow, AR/AP Aging & Form 10/41 Tax Return
app.get('/api/v1/reports/financial-statements', requirePermission('statements', 'view'), withTenantReadCache(6000), getExecutiveFinancialStatements);
app.get('/api/v1/reports/income-statement', requirePermission('statements', 'view'), withTenantReadCache(6000), getIncomeStatementReport);
app.get('/api/v1/reports/balance-sheet', requirePermission('statements', 'view'), withTenantReadCache(6000), getBalanceSheetReport);
app.get('/api/v1/reports/trial-balance', requirePermission('statements', 'view'), withTenantReadCache(6000), getTrialBalanceReport);
app.get('/api/v1/reports/general-ledger', requirePermission('accounting', 'view'), getJournalEntries);

// Treasury, Cheques Portfolio, Approval Workflows & Snapshot Backup
app.get('/api/v1/treasury/accounts', requirePermission('treasury', 'view'), getChartOfAccounts);
app.get('/api/v1/treasury/cheques', requirePermission('treasury', 'view'), listChequesPortfolio);
app.post('/api/v1/treasury/cheques/clear', requirePermission('treasury', 'post'), clearChequeAndPostJournal);
app.post('/api/v1/workflows/approve', requirePermission('treasury', 'approve'), approveManagementRequest);
app.get('/api/v1/treasury/backup-snapshot', requirePermission('treasury', 'view'), exportCompanySnapshot);

// PDC Commercial Cheques Portfolio Lifecycle (Onyx IX Parity)
app.get('/api/v1/treasury/pdc-checks', requirePermission('treasury', 'view'), listPdcCheques);
app.post('/api/v1/treasury/pdc-checks', requirePermission('treasury', 'create'), createPdcCheque);
app.post('/api/v1/treasury/pdc-checks/:id/collect', requirePermission('treasury', 'post'), collectOrClearPdcCheque);
app.post('/api/v1/treasury/pdc-checks/:id/bounce', requirePermission('treasury', 'post'), bouncePdcCheque);
app.post('/api/v1/treasury/pdc-checks/:id/cancel', requirePermission('treasury', 'post'), cancelPdcCheque);

// Fixed Assets & Automated Depreciation Engine (Onyx IX Parity)
app.get('/api/v1/assets', requirePermission('sectors', 'view'), listFixedAssets);
app.post('/api/v1/assets', requirePermission('sectors', 'create'), registerFixedAsset);
app.get('/api/v1/assets/depreciation/preview', requirePermission('sectors', 'view'), previewMonthlyDepreciation);
app.post('/api/v1/assets/depreciation/run', requirePermission('sectors', 'post'), runAndPostMonthlyDepreciation);
app.get('/api/v1/assets/cost-centers', requirePermission('sectors', 'view'), listCostCenters);
app.post('/api/v1/assets/cost-centers', requirePermission('sectors', 'create'), createEnterpriseCostCenter);

// Enterprise Fixed Assets Lifecycle, Disposal & Maintenance Work Orders
app.post('/api/v1/assets/fixed/:id/dispose', requirePermission('sectors', 'edit'), disposeOrScrapFixedAsset);
app.post('/api/v1/assets/fixed/:id/transfer', requirePermission('sectors', 'edit'), transferFixedAsset);
app.get('/api/v1/assets/maintenance/orders', requirePermission('sectors', 'view'), listMaintenanceOrders);
app.post('/api/v1/assets/maintenance/orders', requirePermission('sectors', 'create'), createMaintenanceOrder);
app.post('/api/v1/assets/maintenance/orders/:id/complete', requirePermission('sectors', 'post'), completeMaintenanceOrderAndPostCost);
app.get('/api/v1/assets/fixed/:id/lifecycle-history', requirePermission('sectors', 'view'), getAssetLifecycleHistory);

// Manufacturing Engine (Multi-Level BOM + Backflushing + Work Orders & Scrap Parity - Onyx IX)
app.get('/api/v1/manufacturing/overview', requirePermission('manufacturing', 'view'), listManufacturingAndCostCenters);
app.get('/api/v1/manufacturing/boms', requirePermission('manufacturing', 'view'), listEnterpriseBoms);
app.post('/api/v1/manufacturing/boms', requirePermission('manufacturing', 'create'), upsertEnterpriseBomItem);
app.post('/api/v1/manufacturing/bom-items', requirePermission('manufacturing', 'create'), upsertEnterpriseBomItem);
app.delete('/api/v1/manufacturing/boms/:id', requirePermission('manufacturing', 'delete'), deleteEnterpriseBomItem);
app.get('/api/v1/manufacturing/work-orders', requirePermission('manufacturing', 'view'), listEnterpriseWorkOrders);
app.post('/api/v1/manufacturing/work-orders', requirePermission('manufacturing', 'create'), createEnterpriseWorkOrder);
app.post('/api/v1/manufacturing/work-orders/:id/cancel', requirePermission('manufacturing', 'edit'), cancelEnterpriseWorkOrder);
app.post('/api/v1/manufacturing/work-orders/execute', requirePermission('manufacturing', 'create'), executeWorkOrderBackflushAndCosting);
app.post('/api/v1/manufacturing/work-orders/complete', requirePermission('manufacturing', 'create'), executeWorkOrderBackflushAndCosting);
app.post('/api/v1/manufacturing/cost-centers', requirePermission('manufacturing', 'create'), createEnterpriseCostCenter);

// SaaS Subscriptions, Self-Service Portals & Offline PWA Sync
app.get('/api/v1/saas/plans', requirePermission('saas_portal', 'view'), getSaasPlansAndMetrics);
app.post('/api/v1/saas/subscribe', requirePermission('saas_portal', 'create'), subscribeNewTenantPlan);
app.post('/api/v1/saas/activate-by-code', activateLicenseByCode);
app.post('/api/v1/portal/self-service', requirePermission('saas_portal', 'approve'), listAndApproveSelfService);
app.post('/api/v1/pwa/sync-offline', requirePermission('pos', 'create'), syncOfflinePwaBatch);

// CRM Quotations, Fleet Logistics & Quality/SLA
app.get('/api/v1/crm-logistics/overview', requirePermission('crm_logistics', 'view'), getCrmPipelineAndLogistics);
app.post('/api/v1/crm/deals/convert', requirePermission('crm_logistics', 'create'), convertQuotationToInvoice);
app.post('/api/v1/logistics/shipments/deliver', requirePermission('crm_logistics', 'edit'), confirmShipmentDeliveryPod);
app.post('/api/v1/quality/tickets/approve', requirePermission('crm_logistics', 'approve'), approveQualityOrSlaTicket);

// Multi-Currency FX, Procurement RFQ & Fiscal Period Closing
app.get('/api/v1/fx-rfq-closing/overview', requirePermission('fx_rfq_closing', 'view'), getMultiCurrencyAndRfqState);
app.post('/api/v1/fx/revalue', requirePermission('fx_rfq_closing', 'post'), revalueForeignCurrenciesAndPostJournal);
app.post('/api/v1/rfq/award', requirePermission('fx_rfq_closing', 'approve'), awardRfqAndGeneratePurchase);
app.post('/api/v1/fiscal-periods/close', requirePermission('fx_rfq_closing', 'approve'), closeFiscalPeriodAndTransferProfit);

// Enterprise Multi-Currency FX Engine (Phase 6)
app.get('/api/v1/fx/currencies', requirePermission('fx_rfq_closing', 'view'), listEnterpriseCurrenciesAndRates);
app.post('/api/v1/fx/rates', requirePermission('fx_rfq_closing', 'edit'), upsertCurrencyExchangeRate);
app.get('/api/v1/fx/preview', requirePermission('fx_rfq_closing', 'view'), previewEnterpriseFxRevaluation);
app.post('/api/v1/fx/revaluation/execute', requirePermission('fx_rfq_closing', 'post'), executeEnterpriseFxRevaluationBatch);
app.post('/api/v1/fx/realized-settlement', requirePermission('fx_rfq_closing', 'post'), recordAndPostRealizedFxSettlement);
app.get('/api/v1/fx/revaluation/history', requirePermission('fx_rfq_closing', 'view'), listFxRevaluationHistory);

// Van Sales & Field Distribution Offline-First Engine (Phase 8) - Dual Route Aliases (/vansales & /van-sales)
app.get(['/api/v1/vansales/summary', '/api/v1/van-sales/summary'], requirePermission('sales', 'view'), getVanSalesDashboardSummary);
app.post(['/api/v1/vansales/vans', '/api/v1/van-sales/vans'], requirePermission('sales', 'create'), createVanWarehouse);
app.post(['/api/v1/vansales/loading/dispatch', '/api/v1/van-sales/loading/dispatch'], requirePermission('sales', 'create'), createAndDispatchLoadingOrder);
app.post(['/api/v1/vansales/invoices/sync', '/api/v1/van-sales/invoices/sync'], requirePermission('sales', 'create'), syncVanSalesInvoice);
app.post(['/api/v1/vansales/collections/sync', '/api/v1/van-sales/collections/sync'], requirePermission('sales', 'create'), syncVanCashCollection);
app.post(['/api/v1/vansales/eod/clearance', '/api/v1/van-sales/eod/clearance'], requirePermission('sales', 'post'), executeVanEndOfDayClearance);

// Fleet & Drivers Logistics Management (Phase 9 - Fleet, Odometer, Fuel, Maintenance, GPS & Driver Custody)
app.get('/api/v1/fleet/summary', requireAnyPermission(['crm_logistics', 'sales', 'inventory'], 'view'), getFleetDashboardSummary);
app.get('/api/v1/fleet/vehicles', requireAnyPermission(['crm_logistics', 'sales', 'inventory'], 'view'), listFleetVehicles);
app.put('/api/v1/fleet/vehicles/:vanId', requireAnyPermission(['crm_logistics', 'sales', 'inventory'], 'edit'), updateFleetVehicleDetails);
app.get('/api/v1/fleet/alerts', requireAnyPermission(['crm_logistics', 'sales', 'inventory'], 'view'), getFleetComplianceAlerts);
app.get('/api/v1/fleet/trips', requireAnyPermission(['crm_logistics', 'sales', 'inventory'], 'view'), listDriverTrips);
app.get('/api/v1/fleet/trips/:tripId/route', requireAnyPermission(['crm_logistics', 'sales', 'inventory'], 'view'), getTripGpsRoute);
app.post('/api/v1/fleet/trips/start', requireAnyPermission(['crm_logistics', 'sales', 'inventory'], 'create'), startDriverTrip);
app.post('/api/v1/fleet/trips/:tripId/complete', requireAnyPermission(['crm_logistics', 'sales', 'inventory'], 'edit'), completeDriverTrip);
app.post('/api/v1/fleet/trips/:tripId/end', requireAnyPermission(['crm_logistics', 'sales', 'inventory'], 'edit'), completeDriverTrip);
app.post('/api/v1/fleet/trips/end', requireAnyPermission(['crm_logistics', 'sales', 'inventory'], 'edit'), (req, res) => {
  const tripId = req.body?.tripId;
  if (!tripId) return res.status(400).json({ error: 'معرّف الرحلة (tripId) مطلوب لإغلاق الرحلة.' });
  req.params.tripId = tripId;
  completeDriverTrip(req, res);
});
app.get('/api/v1/fleet/expenses', requireAnyPermission(['crm_logistics', 'sales', 'inventory', 'accounting'], 'view'), listDriverExpenses);
app.post('/api/v1/fleet/expenses/sync', requireAnyPermission(['crm_logistics', 'sales', 'inventory'], 'create'), syncDriverExpense);
app.post('/api/v1/fleet/expenses/:expenseId/approve', requireAnyPermission(['crm_logistics', 'accounting'], 'approve'), approveDriverExpense);
app.get('/api/v1/fleet/fuel', requireAnyPermission(['crm_logistics', 'sales', 'inventory'], 'view'), listFleetFuelLogs);
app.post('/api/v1/fleet/fuel', requireAnyPermission(['crm_logistics', 'sales', 'inventory'], 'create'), logFleetFuel);
app.get('/api/v1/fleet/maintenance', requireAnyPermission(['crm_logistics', 'sales', 'inventory'], 'view'), listFleetMaintenance);
app.post('/api/v1/fleet/maintenance', requireAnyPermission(['crm_logistics', 'sales', 'inventory'], 'create'), recordFleetMaintenance);
app.post('/api/v1/fleet/gps/ping', requireAnyPermission(['crm_logistics', 'sales', 'inventory'], 'create'), logGpsPing);
app.delete(['/api/v1/fleet/trips/:tripId', '/api/v1/fleet/trips/:tripId/archive'], requireAnyPermission(['crm_logistics', 'sales'], 'delete'), archiveFleetTrip);
app.post('/api/v1/fleet/trips/:tripId/archive', requireAnyPermission(['crm_logistics', 'sales'], 'delete'), archiveFleetTrip);
app.delete(['/api/v1/fleet/fuel/:fuelId', '/api/v1/fleet/fuel/:fuelId/archive'], requireAnyPermission(['crm_logistics', 'sales'], 'delete'), archiveFleetFuelLog);
app.post('/api/v1/fleet/fuel/:fuelId/archive', requireAnyPermission(['crm_logistics', 'sales'], 'delete'), archiveFleetFuelLog);

// B2B Partner Self-Service Portal (Phase 9 & Public Evaluation Route)
app.get('/api/v1/b2b-portal/summary', (req, res, next) => {
  if (req.headers.authorization) {
    return requirePermission('partners', 'view')(req, res, () => getPartnerPortalSummary(req, res));
  }
  return getPublicDemoPartnerPortalSummary(req, res);
});
app.get('/b2b-portal', getPublicDemoPartnerPortalSummary);
app.get('/api/v1/portal/summary', requirePermission('partners', 'view'), getPartnerPortalSummary);
app.get('/api/v1/b2b-portal/statement', requirePermission('partners', 'view'), getPartnerStatementOfAccount);
app.get('/api/v1/portal/statement', requirePermission('partners', 'view'), getPartnerStatementOfAccount);
app.post('/api/v1/portal/supplier/invoices', requirePermission('partners', 'create'), submitSupplierInvoice);
app.post('/api/v1/b2b-portal/supplier/invoices', requirePermission('partners', 'create'), submitSupplierInvoice);
app.post('/api/v1/portal/supplier/invoices/:id/review', requirePermission('partners', 'approve'), reviewAndApproveSupplierInvoice);
app.post('/api/v1/portal/statement/reconcile', requirePermission('partners', 'create'), submitPartnerBalanceConfirmation);
app.post('/api/v1/portal/customer/orders', requirePermission('partners', 'create'), submitCustomerOrderRequest);
app.post('/api/v1/portal/access/provision', requirePermission('partners', 'edit'), provisionPartnerPortalAccess);

// AI Cash Flow Forecasting, Forensic Anomaly & Fraud Detection Engine (Phase 10)
app.post('/api/v1/ai-fraud/cashflow/forecast', requirePermission('accounting', 'view'), generateCashFlowForecast);
app.get('/api/v1/ai-fraud/cashflow/latest', requirePermission('accounting', 'view'), getLatestCashFlowForecast);
app.post('/api/v1/ai-fraud/audit/run', requirePermission('audit', 'view'), runFinancialAnomalyAudit);
app.get('/api/v1/ai-fraud/anomalies', requirePermission('audit', 'view'), listDetectedAnomalies);
app.put('/api/v1/ai-fraud/anomalies/:id/status', requirePermission('audit', 'approve'), updateAnomalyStatus);
app.get('/api/v1/ai-fraud/executive/metrics', requirePermission('accounting', 'view'), getAiExecutiveSafetyMetrics);

// Immutable Compliance & Security Audit Logs (Enterprise Invariant)
app.get('/api/v1/audit/logs', requirePermission('audit', 'view'), async (req: Request, res: Response) => {
  const user = (req as any).user!;
  if (user.roleCode === 'VIEWER') {
    return res.status(403).json({
      code: 'FORBIDDEN_INSUFFICIENT_PRIVILEGES',
      error: 'غير مصرح: سجلات التدقيق الأمني والرقابي مقيدة بالإدارة والمراجع المالي فقط.'
    });
  }
  const companyId = (req as any).tenantCompanyId || user.companyId;
  const requestedLimit = parseInt(String(req.query.limit || '50'), 10);
  const limit = Math.max(1, Math.min(Number.isFinite(requestedLimit) ? requestedLimit : 50, 100));
  try {
    const r = await queryWithTenant(
      companyId,
      `SELECT id, created_at, user_name, role_name, branch_id, module_name, action_type, details, ip_address
       FROM audit_logs
       WHERE company_id = $1
       ORDER BY created_at DESC
       LIMIT $2`,
      [companyId, limit]
    );
    res.json({
      success: true,
      count: r.rows.length,
      logs: r.rows.map((row: any) => ({
        id: row.id,
        timestamp: row.created_at ? new Date(row.created_at).toISOString() : new Date().toISOString(),
        time: new Date(row.created_at).toLocaleString('ar-EG'),
        user: row.user_name || 'مستخدم النظام',
        role: row.role_name || 'SYSTEM',
        branch: row.branch_id || 'الفرع الرئيسي',
        module: row.module_name || 'عام',
        action: row.action_type,
        details: typeof row.details === 'object' ? JSON.stringify(row.details) : String(row.details || ''),
        ip: row.ip_address || '127.0.0.1'
      }))
    });
  } catch (err: any) {
    res.status(500).json({ error: 'تعذر جلب سجلات التدقيق: ' + err.message });
  }
});

// Enterprise Contracting & Industrial Transformation Engine (RFP Verification Benchmark)
app.post('/api/v1/contracting/contracts', requirePermission('sectors', 'create'), createProjectContract);
app.post('/api/v1/contracting/claims', requirePermission('sectors', 'create'), createProgressiveClaim);
app.post('/api/v1/contracting/transformation/orders', requirePermission('manufacturing', 'create'), executeProductionTransformationWithScrap);
app.get('/api/v1/contracting/projects/:id/pl', requirePermission('sectors', 'view'), getProjectDetailedProfitAndLoss);
app.get('/api/v1/contracting/projects/:id/budget-vs-actual', requirePermission('sectors', 'view'), getProjectBudgetVsActual);
app.post('/api/v1/contracting/projects/:id/budget-lines', requirePermission('sectors', 'edit'), upsertProjectBudgetLine);
app.get('/api/v1/contracting/subcontractors/back-to-back', requirePermission('sectors', 'view'), compareSubcontractorBackToBack);
app.post('/api/v1/contracting/cleopatra-benchmark/verify', requirePermission('manufacturing', 'create'), executeCleopatraCeramicsBenchmark);

// Advanced WMS, Automated Bank Reconciliation & Smart DMS/OCR
app.get('/api/v1/wms-recon-dms/overview', requirePermission('wms_recon_dms', 'view'), getWmsReconAndDmsState);
app.post('/api/v1/wms/cycle-count/adjust', requirePermission('wms_recon_dms', 'edit'), adjustWmsCycleCountVariance);
app.post('/api/v1/bank-recon/reconcile', requirePermission('wms_recon_dms', 'post'), reconcileBankStatementLine);
app.post('/api/v1/dms/archive-ocr', requirePermission('wms_recon_dms', 'create'), archiveDocumentWithSmartOcr);

// FP&A Cash Flow Forecasting, Recurring Contracts & Executive BI (Onyx IX Parity)
app.get('/api/v1/fpa-recurring-bi/overview', requirePermission('fpa_recurring_bi', 'view'), getFpaRecurringAndBiState);
app.post('/api/v1/fpa/simulate', requirePermission('fpa_recurring_bi', 'view'), simulateFpaCashFlowScenario);
app.get('/api/v1/recurring/contracts', requirePermission('fpa_recurring_bi', 'view'), listEnterpriseRecurringContracts);
app.get('/api/v1/recurring/contracts/:id', requirePermission('fpa_recurring_bi', 'view'), getEnterpriseRecurringContractDetails);
app.post('/api/v1/recurring/contracts', requirePermission('fpa_recurring_bi', 'create'), createEnterpriseRecurringContract);
app.patch('/api/v1/recurring/contracts/:id/status', requirePermission('fpa_recurring_bi', 'edit'), updateEnterpriseRecurringContractStatus);
app.get('/api/v1/recurring/preview', requirePermission('fpa_recurring_bi', 'view'), previewEnterpriseDueContracts);
app.post('/api/v1/recurring/run-batch', requirePermission('fpa_recurring_bi', 'create'), executeAutomatedRecurringBillingBatch);
app.post('/api/v1/recurring/bill-single', requirePermission('fpa_recurring_bi', 'create'), billSingleEnterpriseRecurringContract);
app.post('/api/v1/recurring/bill', requirePermission('fpa_recurring_bi', 'create'), billSingleEnterpriseRecurringContract);

// Corporate Loans, Letters of Credit (LC & Landed Cost) & GRC
app.get('/api/v1/loans-lc-grc/overview', requirePermission('loans_lc_grc', 'view'), getLoansLcAndGrcState);
app.post('/api/v1/loans/pay-installment', requirePermission('loans_lc_grc', 'post'), payLoanInstallmentAndPostJournal);
app.post('/api/v1/lc/clear-landed-cost', requirePermission('loans_lc_grc', 'post'), clearLcAndCapitalizeLandedCost);
app.post('/api/v1/grc/approve-control', requirePermission('loans_lc_grc', 'approve'), approveGrcControlMitigation);

// Enterprise Trade Finance, Bank Guarantees (LG) & Letters of Credit (LC)
app.get('/api/v1/trade-finance/summary', requirePermission('loans_lc_grc', 'view'), getTradeFinanceSummary);
app.get('/api/v1/trade-finance/bank-guarantees', requirePermission('loans_lc_grc', 'view'), listBankGuarantees);
app.post('/api/v1/trade-finance/bank-guarantees', requirePermission('loans_lc_grc', 'create'), issueBankGuarantee);
app.post('/api/v1/trade-finance/bank-guarantees/:id/release', requirePermission('loans_lc_grc', 'post'), releaseBankGuarantee);
app.post('/api/v1/trade-finance/bank-guarantees/:id/liquidate', requirePermission('loans_lc_grc', 'post'), liquidateBankGuarantee);
app.get('/api/v1/trade-finance/letters-of-credit', requirePermission('loans_lc_grc', 'view'), listLettersOfCredit);
app.post('/api/v1/trade-finance/letters-of-credit', requirePermission('loans_lc_grc', 'create'), issueLetterOfCredit);
app.post('/api/v1/trade-finance/letters-of-credit/:id/land-and-close', requirePermission('loans_lc_grc', 'post'), landAndCloseLetterOfCredit);

// Enterprise Executive Financial BI Cockpit & Advanced Analytics
app.get('/api/v1/bi/executive-cockpit', requirePermission('fpa_recurring_bi', 'view'), getExecutiveBiCockpit);
app.get('/api/v1/bi/working-capital', requirePermission('fpa_recurring_bi', 'view'), getWorkingCapitalAnalytics);
app.post('/api/v1/bi/simulate-scenario', requirePermission('fpa_recurring_bi', 'view'), simulateFinancialScenario);
app.get('/api/v1/bi/snapshots', requirePermission('fpa_recurring_bi', 'view'), listBiSnapshots);
app.post('/api/v1/bi/snapshots', requirePermission('fpa_recurring_bi', 'create'), captureBiSnapshot);
app.get('/api/v1/bi/covenants', requirePermission('fpa_recurring_bi', 'view'), listCovenantsAndAlerts);
app.post('/api/v1/bi/alerts/:id/resolve', requirePermission('fpa_recurring_bi', 'post'), resolveAlert);

// Group Consolidation (IFRS 10), Egyptian Form 41 WHT & WhatsApp Notifications
app.get('/api/v1/consolidation-wht-notif/overview', requirePermission('consolidation_wht_notif', 'view'), getConsolidationWhtAndNotifState);
app.post('/api/v1/consolidation/eliminate', requirePermission('consolidation_wht_notif', 'post'), eliminateIntercompanyTransaction);
app.post('/api/v1/wht/remit-form41', requirePermission('consolidation_wht_notif', 'post'), remitWithholdingTaxForm41);
app.post('/api/v1/notifications/send', requirePermission('consolidation_wht_notif', 'create'), sendOmnichannelNotification);

// Accruals & Deferrals (IFRS 15), End-of-Service Gratuity (EOSB) & 3-Way Matching
app.get('/api/v1/accruals-eosb-3way/overview', requirePermission('accruals_eosb_3way', 'view'), getAccrualsEosbAndThreeWayState);
app.post('/api/v1/accruals/amortize', requirePermission('accruals_eosb_3way', 'post'), amortizeAccrualOrDeferralSchedule);
app.post('/api/v1/eosb/post-provision', requirePermission('accruals_eosb_3way', 'post'), postEosbGratuityProvision);
app.post('/api/v1/three-way-match/approve', requirePermission('accruals_eosb_3way', 'approve'), approveThreeWayMatchAndPayVendor);

// Letters of Guarantee (LG), Legal Cases, Customer Loyalty & ESG
app.get('/api/v1/lg-legal-loyalty-esg/overview', requirePermission('esg_legal_loyalty', 'view'), getLgLegalLoyaltyAndEsgState);
app.post('/api/v1/lg/release-margin', requirePermission('esg_legal_loyalty', 'post'), releaseLetterOfGuaranteeMargin);
app.post('/api/v1/legal/collect-judgment', requirePermission('esg_legal_loyalty', 'post'), collectLegalCaseJudgment);
app.post('/api/v1/loyalty/redeem', requirePermission('esg_legal_loyalty', 'post'), redeemCustomerLoyaltyPoints);

// OKR Performance & LMS, Field Service (FSM) & Treasury Investments
app.get('/api/v1/okr-fsm-invest/overview', requirePermission('lms_fieldservice_treasury_invest', 'view'), getOkrFieldServiceAndInvestState);
app.post('/api/v1/investments/collect-yield', requirePermission('lms_fieldservice_treasury_invest', 'post'), collectTreasuryInvestmentReturn);
app.post('/api/v1/okr/disburse-bonus', requirePermission('lms_fieldservice_treasury_invest', 'post'), disburseOkrPerformanceBonus);
app.post('/api/v1/fsm/bill-mission', requirePermission('lms_fieldservice_treasury_invest', 'create'), billFieldServiceMission);

// Master Go-Live Command Center & Data Migration Wizard
app.get('/api/v1/command-center/status', requirePermission('command_center_launch', 'view'), getMasterCommandCenterStatus);
app.get('/api/v1/command-center/templates/:type?', requirePermission('command_center_launch', 'view'), getMigrationTemplate);
app.post('/api/v1/command-center/migrate', requirePermission('command_center_launch', 'create'), executeDataMigrationBatch);

// Daftra Commercial SaaS Parity Suite
app.get('/api/v1/daftra-suite/overview', requirePermission('sales', 'view'), getDaftraParitySuiteState);
app.post('/api/v1/daftra-suite/installments/collect', requirePermission('sales', 'create'), collectCustomerInstallment);
app.post('/api/v1/daftra-suite/commissions/disburse', requirePermission('sales', 'approve'), disburseSalesRepCommission);
app.post('/api/v1/daftra-suite/insurance/claim', requirePermission('sales', 'create'), settleInsuranceBookingClaim);
app.post('/api/v1/daftra-suite/templates/save', requirePermission('sales', 'edit'), saveCustomPrintTemplate);

// Enterprise 95% Market Expansion (Multi-UOM, Batches & Shades, Checks Portfolio, Partial Deliveries)
app.get('/api/v1/enterprise/batches', requirePermission('inventory', 'view'), listProductBatches);
app.post('/api/v1/enterprise/batches', requirePermission('inventory', 'create'), createProductBatch);
app.get('/api/v1/enterprise/checks', requirePermission('treasury', 'view'), listCommercialChecks);
app.post('/api/v1/enterprise/checks', requirePermission('treasury', 'create'), recordCommercialCheck);
app.patch('/api/v1/enterprise/checks/:id/status', requirePermission('treasury', 'post'), updateCommercialCheckStatus);
app.get('/api/v1/enterprise/dispatch-orders', requirePermission('inventory', 'view'), listDeliveryOrders);
app.post('/api/v1/enterprise/dispatch-orders', requirePermission('inventory', 'create'), createDeliveryOrder);
app.get('/api/v1/enterprise/price-lists', requirePermission('sales', 'view'), listCustomerPriceLists);

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.woff2': 'font/woff2',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

const frontendDistCandidates = [
  path.resolve(process.cwd(), 'public'),
  path.resolve(process.cwd(), 'frontend/dist'),
  path.resolve(process.cwd(), '../frontend/dist'),
  path.resolve(__dirname, '../public'),
  path.resolve(__dirname, '../../frontend/dist'),
  path.resolve(__dirname, '../frontend/dist'),
  path.resolve(__dirname, '../../../frontend/dist'),
  '/usr/share/nginx/html',
];
const frontendDist = frontendDistCandidates.find((dir) => fs.existsSync(path.join(dir, 'index.html')));
if (frontendDist) {
  const resolvedFrontendDist = path.resolve(frontendDist);
  app.use(async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (req.path.startsWith('/api/')) return next();
      if (req.method !== 'GET' && req.method !== 'HEAD') return next();
      const safeRel = path.normalize(req.path).replace(/^(\.\.(\/|\\|$))+/, '').replace(/^[/\\]+/, '');
      const cleanRouteAliases: Record<string, string> = {
        'b2b-portal': 'b2b-portal.html'
      };
      const aliasedRel = cleanRouteAliases[safeRel] || safeRel;
      let candidatePath = path.resolve(resolvedFrontendDist, aliasedRel || 'index.html');
      const isWithinDist = (target: string) =>
        target === resolvedFrontendDist || target.startsWith(resolvedFrontendDist + path.sep);

      if (!isWithinDist(candidatePath)) {
        return res.status(403).json({ error: 'Forbidden path' });
      }

      let candidateStat = await fs.promises.stat(candidatePath).catch(() => null);
      if (!candidateStat) {
        const htmlCandidate = candidatePath + '.html';
        if (isWithinDist(htmlCandidate)) {
          const htmlStat = await fs.promises.stat(htmlCandidate).catch(() => null);
          if (htmlStat && htmlStat.isFile()) {
            candidatePath = htmlCandidate;
            candidateStat = htmlStat;
          }
        }
      }

      if (candidateStat && candidateStat.isFile()) {
        const ext = path.extname(candidatePath).toLowerCase();
        if (process.env.NODE_ENV === 'production' && (ext === '.map' || ext === '.md' || path.basename(candidatePath).startsWith('.env'))) {
          return res.status(404).json({ error: 'Asset not found' });
        }
        res.setHeader('Content-Type', MIME_TYPES[ext] || 'application/octet-stream');
        if (ext === '.html') {
          const nonce = (res.locals as any).cspNonce || crypto.randomBytes(16).toString('base64');
          res.setHeader('Cache-Control', 'no-cache, must-revalidate');
          res.setHeader('Pragma', 'no-cache');
          res.setHeader('X-Frame-Options', 'SAMEORIGIN');
          res.setHeader('X-Content-Type-Options', 'nosniff');
          res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
          res.setHeader('Content-Security-Policy', buildCspHeader(nonce));
          let html = await fs.promises.readFile(candidatePath, 'utf8');
          html = html.replace(/<script(?![^>]*\bnonce=)/gi, `<script nonce="${nonce}"`);
          html = html.replace(/<style(?![^>]*\bnonce=)/gi, `<style nonce="${nonce}"`);
          return res.end(html);
        }
        res.setHeader('Cache-Control', 'public, max-age=604800');
        const assetBuf = await fs.promises.readFile(candidatePath);
        return res.end(assetBuf);
      }

      // If requesting a specific static asset/file that does not exist, return a strict 404 instead of SPA HTML fallback
      const reqExt = path.extname(req.path).toLowerCase();
      if (reqExt && reqExt !== '.html') {
        return res.status(404).json({ error: 'Asset not found' });
      }

      const indexPath = path.join(resolvedFrontendDist, 'index.html');
      const indexStat = await fs.promises.stat(indexPath).catch(() => null);
      if (indexStat && indexStat.isFile()) {
        const nonce = (res.locals as any).cspNonce || crypto.randomBytes(16).toString('base64');
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache, must-revalidate');
        res.setHeader('Pragma', 'no-cache');
        res.setHeader('X-Frame-Options', 'SAMEORIGIN');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
        res.setHeader('Content-Security-Policy', buildCspHeader(nonce));
        let html = await fs.promises.readFile(indexPath, 'utf8');
        html = html.replace(/<script(?![^>]*\bnonce=)/gi, `<script nonce="${nonce}"`);
        html = html.replace(/<style(?![^>]*\bnonce=)/gi, `<style nonce="${nonce}"`);
        return res.end(html);
      }
      return next();
    } catch (staticErr) {
      return next(staticErr);
    }
  });
}

// 404 JSON Handler for unmatched /api routes (prevents default HTML error response)
app.use('/api', (_req: Request, res: Response) => {
  const reqId = (res.locals as any).requestId || crypto.randomUUID();
  res.status(404).json({
    code: 'NOT_FOUND',
    field: null,
    message: 'المسار المطلوب غير موجود في واجهة برمجة التطبيقات (API).',
    requestId: reqId
  });
});

app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
  telemetryMetrics.totalErrors++;
  const requestId = (res.locals as any).requestId || crypto.randomUUID();
  console.error(`[REQUEST ${requestId}]`, err);

  // 0. Payload Too Large (413)
  if (err.status === 413 || err.type === 'entity.too.large') {
    return res.status(413).json({
      requestId,
      code: 'PAYLOAD_TOO_LARGE',
      error: 'حجم البيانات المرسلة يتجاوز الحد الأقصى المسموح به (10MB).',
      message: 'حجم البيانات المرسلة يتجاوز الحد الأقصى المسموح به (10MB).'
    });
  }

  // 0.1 Client IP Resolution Error (400)
  if (err.message?.startsWith('CLIENT_IP_RESOLUTION_REJECTED') || err.code === 'CLIENT_IP_RESOLUTION_REJECTED') {
    return res.status(400).json({
      requestId,
      code: 'CLIENT_IP_RESOLUTION_REJECTED',
      error: 'تعذر استخلاص عنوان IP الخاص بالاتصال بشكل آمن أو أن المقبس غير صالح.',
      message: 'تعذر استخلاص عنوان IP الخاص بالاتصال بشكل آمن أو أن المقبس غير صالح.'
    });
  }

  // 1. Check Constraint Violation (23514)
  if (err.code === '23514') {
    if (
      err.constraint === 'fleet_fuel_logs_payment_method_check' ||
      String(err.message || '').includes('fleet_fuel_logs_payment_method_check') ||
      String(err.detail || '').includes('fleet_fuel_logs_payment_method_check')
    ) {
      return res.status(400).json({
        requestId,
        field: 'paymentMethod',
        code: 'INVALID_PAYMENT_METHOD',
        message: 'طريقة دفع الوقود غير صالحة',
        error: 'طريقة دفع الوقود غير صالحة'
      });
    }
    return res.status(400).json({
      requestId,
      code: 'INVALID_VALUE',
      error: 'إحدى القيم المدخلة غير متوافقة مع قواعد وضوابط النظام المحاسبي أو التشغيلي.',
      message: 'إحدى القيم المدخلة غير متوافقة مع قواعد وضوابط النظام المحاسبي أو التشغيلي.'
    });
  }

  // 2. اعتراض حالات السباق وانتهاك القيود الفرعية (Duplicate Key / Race Condition)
  if (
    err.code === '23505' ||
    String(err.message || '').includes('duplicate key') ||
    String(err.detail || '').includes('already exists')
  ) {
    return res.status(409).json({
      requestId,
      code: 'DUPLICATE_OPERATION',
      error: 'تمت معالجة هذه العملية مسبقاً أو يوجد تضارب في البيانات المدخلة.',
      message: 'تمت معالجة هذه العملية مسبقاً أو يوجد تضارب في البيانات المدخلة.'
    });
  }

  // 3. اعتراض انتهاك قيود المفاتيح الأجنبية (Foreign Key Violation)
  if (err.code === '23503') {
    return res.status(400).json({
      requestId,
      code: 'INVALID_REFERENCE',
      error: 'البيانات المشار إليها غير موجودة أو تم حذفها مسبقاً.',
      message: 'البيانات المشار إليها غير موجودة أو تم حذفها مسبقاً.'
    });
  }

  // 4. اعتراض أقفال المعاملات المتزامنة والـ Deadlocks
  if (err.code === '40P01' || err.code === '55P03') {
    return res.status(409).json({
      requestId,
      code: 'CONCURRENCY_LOCK_TIMEOUT',
      error: 'الخادم مشغول بمعالجة حركة مالية متزامنة، يرجى إعادة المحاولة.',
      message: 'الخادم مشغول بمعالجة حركة مالية متزامنة، يرجى إعادة المحاولة.'
    });
  }

  const status = typeof err.status === 'number' ? err.status : 500;
  const isProd = process.env.NODE_ENV === 'production';
  const safeMessage =
    isProd && status === 500
      ? 'حدث خطأ داخلي في الخادم. تم تسجيل الحدث للمراجعة.'
      : err.message || 'خطأ غير متوقع';

  let safeCode = err.code || 'INTERNAL_SERVER_ERROR';
  if (status === 404) safeCode = 'NOT_FOUND';
  else if (status === 403) safeCode = 'FORBIDDEN';
  else if (status === 401) safeCode = 'UNAUTHORIZED';
  else if (status === 429) safeCode = 'TOO_MANY_REQUESTS';
  else if (status === 413) safeCode = 'PAYLOAD_TOO_LARGE';
  else if (isProd && typeof err.code === 'string' && /^[0-9A-Z]{5}$/.test(err.code)) {
    safeCode = 'INTERNAL_SERVER_ERROR';
  }

  res.status(status).json({
    requestId,
    code: safeCode,
    error: safeMessage,
    message: safeMessage,
  });
});

const PORT = process.env.PORT || 4000;
async function startServer() {
  if (process.env.NODE_ENV === 'production') {
    if (!process.env.MIGRATION_DATABASE_URL) {
      process.env.MIGRATION_DATABASE_URL = process.env.DATABASE_URL_UNPOOLED || process.env.DATABASE_URL;
    }
    if (!process.env.AUTO_RUN_MIGRATIONS) {
      process.env.AUTO_RUN_MIGRATIONS = 'true';
    }
    if (process.env.COOKIE_SECURE === undefined) {
      process.env.COOKIE_SECURE = 'true';
    }

    const requiredEnvironment = [
      'DATABASE_URL',
      'MIGRATION_DATABASE_URL',
      'APP_DB_PASSWORD',
      'TAX_CREDENTIALS_ENCRYPTION_KEY'
    ];
    const missing = requiredEnvironment.filter((name) => !process.env[name]);
    if (missing.length > 0) {
      throw new Error('CONFIG_ERROR: Required production configuration is missing: ' + missing.join(', '));
    }
    if (process.env.APP_DB_PASSWORD!.length < 32) {
      throw new Error('CONFIG_ERROR: APP_DB_PASSWORD must be at least 32 characters in production.');
    }
    if (process.env.TAX_CREDENTIALS_ENCRYPTION_KEY!.trim().length < 32) {
      throw new Error('CONFIG_ERROR: TAX_CREDENTIALS_ENCRYPTION_KEY must be at least 32 characters in production.');
    }
    if (!process.env.FRONTEND_ORIGIN || process.env.FRONTEND_ORIGIN.split(',').map((s) => s.trim()).includes('*')) {
      throw new Error('CONFIG_ERROR: FRONTEND_ORIGIN must be explicitly set to your production domain(s) and must not contain "*".');
    }
    if (process.env.AUTO_RUN_MIGRATIONS !== 'true') {
      throw new Error('CONFIG_ERROR: Production startup requires AUTO_RUN_MIGRATIONS=true.');
    }
    if (String(process.env.COOKIE_SECURE).toLowerCase() !== 'true') {
      throw new Error('CONFIG_ERROR: COOKIE_SECURE=true is required in production.');
    }
  }

  getJwtSecret();
  if (process.env.AUTO_RUN_MIGRATIONS === 'true') {
    const migrationResult = await runPendingMigrations();
    const unresolved = migrationResult.migrations.filter((item) => item.status !== 'APPLIED');
    if (unresolved.length > 0) {
      throw new Error('MIGRATION_NOT_READY: ' + unresolved.map((item) => item.filename + ':' + item.status).join(', '));
    }
    console.log(`[MIGRATOR] Applied ${migrationResult.appliedCount} migrations (${migrationResult.skippedCount} up-to-date).`);
  }

  await pool.query('SELECT 1');
  const HOST = process.env.HOST || '127.0.0.1';
  const httpServer = app.listen(Number(PORT), HOST, () => {
    console.log(`Nuzum Cloud ERP API Server v4.0 running on http://${HOST}:${PORT}`);
  });

  let shuttingDown = false;
  const gracefulShutdown = (signal: string, exitCode = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[SHUTDOWN] Received ${signal}; draining HTTP connections and PostgreSQL pools...`);
    const forceTimer = setTimeout(() => {
      console.error('[SHUTDOWN] Forced exit after 10s drain timeout.');
      process.exit(exitCode || 1);
    }, 10000);
    forceTimer.unref();

    httpServer.close(async () => {
      await Promise.allSettled([pool.end(), migrationPool.end()]);
      console.log('[SHUTDOWN] Clean shutdown complete.');
      process.exit(exitCode);
    });
  };

  process.once('SIGTERM', () => gracefulShutdown('SIGTERM', 0));
  process.once('SIGINT', () => gracefulShutdown('SIGINT', 0));
  process.on('unhandledRejection', (reason: any) => {
    telemetryMetrics.totalErrors++;
    console.error('[UNHANDLED_PROMISE_REJECTION]', reason);
  });
  process.once('uncaughtException', (err: any) => {
    telemetryMetrics.totalErrors++;
    console.error('[FATAL_UNCAUGHT_EXCEPTION]', err);
    gracefulShutdown('uncaughtException', 1);
  });

  // Periodic maintenance: Purge expired and revoked user sessions every hour
  setInterval(async () => {
    try {
      const res = await pool.query('SELECT fn_cleanup_expired_sessions() AS deleted');
      const cnt = res.rows[0]?.deleted || 0;
      if (cnt > 0) {
        console.log(`[MAINTENANCE] Purged ${cnt} expired/revoked user sessions.`);
      }
    } catch (err: any) {
      console.warn('[MAINTENANCE] Session cleanup warning:', err.message);
    }
  }, 3600_000).unref();

  // Periodic maintenance: Purge expired rate limit buckets every 10 minutes
  setInterval(async () => {
    try {
      await pool.query('SELECT fn_cleanup_expired_rate_limit_buckets()');
    } catch (err: any) {
      console.error('[MAINTENANCE_ERROR] Failed to purge expired rate limit buckets:', err?.message || err);
    }
  }, 600_000).unref();
}

if (require.main === module) {
  startServer().catch((err: any) => {
    console.error('[STARTUP FAILED]', err?.stack || err?.message || err);
    process.exit(1);
  });
}

export default app;
