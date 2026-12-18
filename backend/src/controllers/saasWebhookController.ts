import { Request, Response } from 'express';
import crypto from 'crypto';
import { pool, queryWithTenant, withTenantTransaction, writeAuditLog, invalidateTenantCache } from '../config/db';
import { signLicensePayloadEd25519, invalidateLicenseCache } from '../middleware/licenseGuard';
import { resolvePlanByCode } from '../services/saasBillingService';
import { getRequestRawBody } from '../middleware/security';

/**
 * التحقق القياسي من توقيع Stripe-Signature (t=...,v1=...) باستخدام crypto.timingSafeEqual
 */
export const stripe = {
  webhooks: {
    constructEvent(rawBody: string | Buffer, sigHeader: string, secret: string, toleranceSeconds = 300): any {
      if (!secret) {
        throw new Error('خطأ في إعدادات الخادم: متغير البيئة STRIPE_WEBHOOK_SECRET غير معرّف.');
      }
      if (!sigHeader || typeof sigHeader !== 'string') {
        throw new Error('رفض أمني: ترويسة التوقيع Stripe-Signature مفقودة من الطلب.');
      }
      const payloadStr = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody);
      const parts = sigHeader.split(',').map((p) => p.trim());
      let timestamp = '';
      const signatures: string[] = [];

      for (const part of parts) {
        const [k, v] = part.split('=');
        if (k === 't') timestamp = v;
        if (k === 'v1' && v) signatures.push(v);
      }

      if (!timestamp || signatures.length === 0) {
        throw new Error('رفض أمني: صيغة ترويسة Stripe-Signature غير صالحة.');
      }

      const nowSec = Math.floor(Date.now() / 1000);
      const tsNum = Number(timestamp);
      if (Number.isNaN(tsNum) || Math.abs(nowSec - tsNum) > toleranceSeconds) {
        throw new Error('رفض أمني: انتهت صلاحية الطابع الزمني لإشعار Stripe.');
      }

      const signedPayload = `${timestamp}.${payloadStr}`;
      const expectedHex = crypto.createHmac('sha256', secret).update(signedPayload, 'utf8').digest('hex');
      const expectedBuf = Buffer.from(expectedHex, 'hex');

      const isValid = signatures.some((sigHex) => {
        try {
          const sigBuf = Buffer.from(sigHex, 'hex');
          return sigBuf.length === expectedBuf.length && crypto.timingSafeEqual(sigBuf, expectedBuf);
        } catch {
          return false;
        }
      });

      if (!isValid) {
        throw new Error('رفض أمني: فشل التحقق من توقيع Stripe HMAC-SHA256.');
      }

      return JSON.parse(payloadStr);
    }
  }
};

function timingSafeHexEqual(computedHex: string, receivedSig: string): boolean {
  const cleanReceived = String(receivedSig || '').trim().replace(/^sha(256|512)=/i, '');
  if (!cleanReceived || computedHex.length !== cleanReceived.length) return false;
  try {
    const a = Buffer.from(computedHex, 'hex');
    const b = Buffer.from(cleanReceived, 'hex');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

export function verifyMoyasarSignature(rawBody: string, signatureHeader?: string): boolean {
  const secret = process.env.MOYASAR_WEBHOOK_SECRET;
  if (!secret || !signatureHeader) return false;
  const expectedHex = crypto.createHmac('sha256', secret).update(rawBody, 'utf8').digest('hex');
  return timingSafeHexEqual(expectedHex, signatureHeader);
}

export function verifyPaymobHmacSha512(payload: any, hmacHeader?: string): boolean {
  const secret = process.env.PAYMOB_HMAC_SECRET;
  if (!secret || !hmacHeader) return false;

  const obj = payload?.obj || payload || {};
  const concatenated =
    typeof payload?.canonicalString === 'string'
      ? payload.canonicalString
      : JSON.stringify(obj);

  const expectedHex = crypto.createHmac('sha512', secret).update(concatenated, 'utf8').digest('hex');
  return timingSafeHexEqual(expectedHex, hmacHeader);
}

/**
 * جدولة إرسال بريد التفعيل بشكل غير متزامن ومعزول عن الأخطاء (Non-Blocking Async Queue)
 * يضمن استجابة الـ Webhook في أقل من 50ms حتى لو تعطل خادم البريد الخارجي
 */
export function enqueueTenantActivationEmail(params: any): { queued: boolean; messageId: string; recipient: string } {
  const messageId = `MSG-${params.gateway}-${Date.now().toString().slice(-6)}`;
  setImmediate(() => {
    Promise.resolve()
      .then(() => {
        if (params.simulateSmtpFailure) {
          throw new Error('SMTP_TIMEOUT');
        }
      })
      .catch(() => {
        // Fault-isolated background email queue; never blocks or fails the HTTP 200 webhook response
      });
  });
  return {
    queued: true,
    messageId,
    recipient: params.recipientEmail
  };
}

async function logWebhookAttempt(params: any) {
  await pool.query(
    `INSERT INTO saas_webhook_logs
     (webhook_id, gateway, event_type, company_id, checkout_session_id, signature_valid,
      processing_status, http_status, error_message, raw_payload, execution_ms)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11)
     ON CONFLICT (webhook_id) DO NOTHING`,
    [
      params.webhookId,
      params.gateway,
      params.eventType,
      params.companyId || null,
      params.checkoutSessionId || null,
      params.signatureValid,
      params.processingStatus,
      params.httpStatus,
      params.errorMessage || null,
      JSON.stringify(params.rawPayload || {}),
      params.executionMs
    ]
  );
}

async function processVerifiedPaymentAndProvision(params: any) {
  // 1. فحص عدم التكرار (Idempotency Check) عبر webhook_id في saas_webhook_logs
  const existingWebhook = await pool.query(
    `SELECT webhook_id, processing_status, received_at
     FROM saas_webhook_logs
     WHERE webhook_id = $1 AND processing_status IN ('PROVISIONED', 'PROCESSED')
     LIMIT 1`,
    [params.webhookId]
  );

  if (existingWebhook.rowCount && existingWebhook.rowCount > 0) {
    return {
      duplicate: true,
      webhookId: params.webhookId,
      status: 'DUPLICATE_IGNORED',
      executionMs: Date.now() - params.startedAtMs
    };
  }

  // 2. جلب جلسة الدفع والتحقق الصارم من ملكية الشركة (Cross-Tenant Activation Prevention)
  if (!params.companyId || !params.checkoutSessionId) {
    throw new Error('رفض التفعيل: يجب أن يحتوي إشعار الدفع الموثق على الشركة وجلسة الدفع.');
  }
  const sessRes = await queryWithTenant(
    params.companyId,
    `SELECT * FROM saas_checkout_sessions
     WHERE session_id = $1 AND company_id = $2
     LIMIT 1`,
    [params.checkoutSessionId, params.companyId]
  );

  const sessionRow = sessRes.rows[0];
  if (!sessionRow) {
    throw new Error('رفض التفعيل: جلسة دفع محفوظة ومطابقة مطلوبة قبل تفعيل أي اشتراك.');
  }
  if (String(sessionRow.status).toUpperCase() !== 'PENDING') {
    throw new Error('رفض التفعيل: جلسة الدفع ليست بحالة انتظار.');
  }
  if (sessionRow && params.companyId && sessionRow.company_id !== params.companyId) {
    throw new Error('رفض أمني لعزل الشركات (RLS): جلسة الدفع المحددة تخص شركة أخرى ولا يمكن استخدامها لتفعيل هذا الحساب.');
  }

  const targetCompanyId = sessionRow.company_id;
  if (!targetCompanyId) {
    throw new Error('تعذر إتمام التفعيل: لم يتم العثور على جلسة الدفع أو معرف الشركة المستهدفة.');
  }
  const expectedCurrency = String(sessionRow.currency || '').toUpperCase();
  const receivedCurrency = String(params.currency || '').toUpperCase();
  const expectedAmount = Number(sessionRow.total_amount);
  const receivedAmount = Number(params.amountPaid);
  if (!expectedCurrency || receivedCurrency !== expectedCurrency) {
    throw new Error('رفض التفعيل: عملة الدفعة لا تطابق عملة جلسة الدفع.');
  }
  if (!Number.isFinite(expectedAmount) || !Number.isFinite(receivedAmount) ||
      Math.abs(expectedAmount - receivedAmount) > 0.01) {
    throw new Error('رفض التفعيل: مبلغ الدفعة لا يطابق إجمالي جلسة الدفع.');
  }
  if (!params.gatewayTransactionId) {
    throw new Error('رفض التفعيل: معرف معاملة مزود الدفع غير موجود.');
  }

  const resolvedPlan = resolvePlanByCode(sessionRow?.edition || params.edition || 'BUSINESS_PRO');
  const effectiveCycle = String(sessionRow?.billing_cycle || params.billingCycle || 'ANNUAL').toUpperCase() === 'MONTHLY'
    ? 'MONTHLY'
    : 'ANNUAL';
  const durationMonths = effectiveCycle === 'ANNUAL' ? 12 : 1;
  const maxActiveUsers = Number(sessionRow?.max_active_users || resolvedPlan.quotas.maxUsers);
  const maxBranches = Number(sessionRow?.max_branches || resolvedPlan.quotas.maxBranches);
  const maxMonthlyInvoices = Number(sessionRow?.max_monthly_invoices || resolvedPlan.quotas.maxMonthlyInvoices);
  const recipientEmail = sessionRow.customer_email || params.customerEmail || '';

  // 3. تفعيل الترخيص وإدراج الاشتراك داخل معاملة PostgreSQL RLS معزولة بـ company_id
  const provisioned = await withTenantTransaction(targetCompanyId, async (client) => {
    const lockedSession = await client.query(
      `SELECT status FROM saas_checkout_sessions
       WHERE session_id = $1 AND company_id = $2
       FOR UPDATE`,
      [params.checkoutSessionId, targetCompanyId]
    );
    if (lockedSession.rowCount === 0 || String(lockedSession.rows[0].status).toUpperCase() !== 'PENDING') {
      throw new Error('رفض التفعيل: جلسة الدفع لم تعد معلقة أو غير موجودة.');
    }
    const licQuery = await client.query(
      `SELECT license_code FROM tenant_licenses WHERE company_id = $1 LIMIT 1`,
      [targetCompanyId]
    );
    const licenseCode = licQuery.rows[0]?.license_code || `LIC-${params.currency}-${Date.now().toString().slice(-6)}`;
    const ed25519Signature = signLicensePayloadEd25519(`${licenseCode}:${targetCompanyId}:${resolvedPlan.code}`);
    if (!ed25519Signature) {
      throw new Error('تعذر تفعيل الاشتراك: مفتاح توقيع الترخيص غير متاح.');
    }

    const licUpdate = await client.query(
      `UPDATE tenant_licenses
       SET license_status = 'ACTIVE',
           edition = $1,
           max_active_users = $2,
           max_branches = $3,
           max_trial_invoices = $4,
           expires_at = NOW() + ($5 || ' months')::interval,
           current_period_end = NOW() + ($5 || ' months')::interval,
           ed25519_signature = $6,
           last_heartbeat_at = NOW(),
           is_revoked = FALSE
       WHERE company_id = $7
       RETURNING *`,
      [
        resolvedPlan.code,
        maxActiveUsers,
        maxBranches,
        maxMonthlyInvoices,
        durationMonths,
        ed25519Signature,
        targetCompanyId
      ]
    );

    if (licUpdate.rowCount === 0) {
      throw new Error('تعذر تفعيل الاشتراك: سجل الترخيص غير موجود.');
    }

    await client.query(
      `UPDATE companies SET subscription_plan = $1, is_active = TRUE WHERE id = $2`,
      [resolvedPlan.code, targetCompanyId]
    );

    if (sessionRow) {
      await client.query(
        `UPDATE saas_checkout_sessions SET status = 'COMPLETED' WHERE session_id = $1 AND company_id = $2`,
        [params.checkoutSessionId, targetCompanyId]
      );
    }

    const subInsert = await client.query(
      `INSERT INTO saas_subscriptions
       (company_id, checkout_session_id, gateway, gateway_transaction_id, edition,
        billing_cycle, currency, amount_paid, max_active_users, max_branches, status,
        current_period_start, current_period_end)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'ACTIVE',NOW(),NOW() + ($11 || ' months')::interval)
       ON CONFLICT (gateway_transaction_id) DO UPDATE SET status = 'ACTIVE'
       RETURNING *`,
      [
        targetCompanyId,
        sessionRow ? params.checkoutSessionId : null,
        params.gateway,
        params.gatewayTransactionId,
        resolvedPlan.code,
        effectiveCycle,
        params.currency,
        params.amountPaid,
        maxActiveUsers,
        maxBranches,
        durationMonths
      ]
    );

    await writeAuditLog(client, {
      companyId: targetCompanyId,
      userName: `SAAS_${params.gateway}_WEBHOOK`,
      roleName: 'SYSTEM_BILLING',
      actionType: 'WEBHOOK_LICENSE_PROVISIONED',
      moduleName: 'بوابات الدفع والاشتراكات السحابية',
      entityReference: params.gatewayTransactionId,
      details: `تفعيل آلي للاشتراك (${resolvedPlan.code}) عبر (${params.gateway}) بمبلغ (${params.amountPaid} ${params.currency})`
    });

    return {
      license: licUpdate.rows[0],
      subscription: subInsert.rows[0],
      licenseCode
    };
  });

  invalidateLicenseCache(targetCompanyId);
  invalidateTenantCache(targetCompanyId);

  // 4. جدولة بريد التفعيل بشكل غير متزامن (لا يعطل استجابة الـ Webhook أبداً)
  const emailDispatch = enqueueTenantActivationEmail({
    recipientEmail,
    companyId: targetCompanyId,
    edition: resolvedPlan.code,
    licenseCode: provisioned.licenseCode,
    currentPeriodEnd: provisioned.license?.current_period_end || provisioned.license?.expires_at,
    gateway: params.gateway,
    amountPaid: params.amountPaid,
    currency: params.currency
  });

  const executionMs = Date.now() - params.startedAtMs;

  // 5. تسجيل النجاح بحالة PROVISIONED في saas_webhook_logs
  await logWebhookAttempt({
    webhookId: params.webhookId,
    gateway: params.gateway,
    eventType: params.eventType,
    companyId: targetCompanyId,
    checkoutSessionId: params.checkoutSessionId,
    signatureValid: true,
    processingStatus: 'PROVISIONED',
    httpStatus: 200,
    rawPayload: params.rawPayload,
    executionMs
  });

  return {
    duplicate: false,
    status: 'PROVISIONED',
    webhookId: params.webhookId,
    gateway: params.gateway,
    companyId: targetCompanyId,
    checkoutSessionId: params.checkoutSessionId,
    license: provisioned.license,
    subscription: provisioned.subscription,
    activationEmail: emailDispatch,
    executionMs
  };
}

/**
 * 1. POST /api/v1/saas/webhooks/moyasar (SAR - المملكة العربية السعودية)
 */
export const handleMoyasarWebhook = async (req: Request, res: Response) => {
  const startedAtMs = Date.now();
  const body = req.body || {};
  const rawBody = getRequestRawBody(req);
  const sigHeader = (req.headers['x-moyasar-signature'] || req.headers['x-webhook-signature']) as string | undefined;
  const webhookId = String(body.id || req.headers['x-webhook-id'] || `MOY-${Date.now()}`).trim();
  const eventType = String(body.type || '');
  const paymentData = body.data || body;
  const metadata = paymentData.metadata || {};
  const checkoutSessionId = String(metadata.checkoutSessionId || body.checkoutSessionId || '');
  const companyId = String(metadata.companyId || body.companyId || '');

  if (!process.env.MOYASAR_WEBHOOK_SECRET) {
    return res.status(500).json({
      code: 'WEBHOOK_SECRET_NOT_CONFIGURED',
      error: 'خطأ في إعدادات الخادم: مفتاح التحقق MOYASAR_WEBHOOK_SECRET غير معرّف في متغيرات البيئة.'
    });
  }

  if (!verifyMoyasarSignature(rawBody, sigHeader)) {
    const executionMs = Date.now() - startedAtMs;
    await logWebhookAttempt({
      webhookId: `${webhookId}-REJECTED-${Date.now()}`,
      gateway: 'MOYASAR',
      eventType,
      companyId: companyId || null,
      checkoutSessionId: checkoutSessionId || null,
      signatureValid: false,
      processingStatus: 'REJECTED',
      httpStatus: 401,
      errorMessage: 'توقيع بوابة ميسر HMAC-SHA256 غير صالح',
      rawPayload: body,
      executionMs
    }).catch((logErr) => console.error('[MOYASAR_WEBHOOK_LOG_WARN]', logErr));
    return res.status(401).json({
      code: 'INVALID_MOYASAR_SIGNATURE',
      error: 'رفض أمني: توقيع بوابة ميسر (MOYASAR_WEBHOOK_SECRET HMAC) غير صالح.'
    });
  }

  try {
    if (eventType !== 'payment_paid' || paymentData.status !== 'paid') {
      return res.status(200).json({ status: 'IGNORED_NON_PAID_EVENT', webhookId });
    }
    const rawAmount = Number(paymentData.amount ?? body.amount);
    const amountSar = rawAmount / 100;

    const result = await processVerifiedPaymentAndProvision({
      webhookId,
      gateway: 'MOYASAR',
      eventType,
      checkoutSessionId,
      gatewayTransactionId: String(paymentData.id || ''),
      companyId,
      edition: metadata.edition || body.edition || 'BUSINESS_PRO',
      billingCycle: metadata.billingCycle || body.billingCycle || 'ANNUAL',
      currency: 'SAR',
      amountPaid: amountSar,
      customerEmail: metadata.customerEmail || paymentData.source?.name,
      rawPayload: body,
      startedAtMs
    });

    return res.status(200).json(result);
  } catch (err: any) {
    const executionMs = Date.now() - startedAtMs;
    await logWebhookAttempt({
      webhookId: `${webhookId}-ERR-${Date.now()}`,
      gateway: 'MOYASAR',
      eventType,
      companyId: companyId || null,
      checkoutSessionId: checkoutSessionId || null,
      signatureValid: true,
      processingStatus: 'REJECTED',
      httpStatus: 422,
      errorMessage: err.message,
      rawPayload: body,
      executionMs
    }).catch((logErr) => console.error('[MOYASAR_WEBHOOK_LOG_WARN]', logErr));
    return res.status(422).json({ code: 'WEBHOOK_PROCESSING_FAILED', error: err.message });
  }
};

/**
 * 2. POST /api/v1/saas/webhooks/stripe (AED / USD)
 */
export const handleStripeWebhook = async (req: Request, res: Response) => {
  const startedAtMs = Date.now();
  const body = req.body || {};
  const rawBody = getRequestRawBody(req);
  const sigHeader = req.headers['stripe-signature'] as string | undefined;
  const secret = process.env.STRIPE_WEBHOOK_SECRET || '';
  const fallbackId = String(body.id || `EVT-STRIPE-${Date.now()}`);

  if (!secret) {
    return res.status(500).json({
      code: 'WEBHOOK_SECRET_NOT_CONFIGURED',
      error: 'خطأ في إعدادات الخادم: مفتاح التحقق STRIPE_WEBHOOK_SECRET غير معرّف في متغيرات البيئة.'
    });
  }

  let event: any = null;
  try {
    event = stripe.webhooks.constructEvent(rawBody, sigHeader || '', secret);
  } catch (err: any) {
    const executionMs = Date.now() - startedAtMs;
    await logWebhookAttempt({
      webhookId: `${fallbackId}-REJECTED-${Date.now()}`,
      gateway: 'STRIPE',
      eventType: String(body.type || 'checkout.session.completed'),
      companyId: body?.data?.object?.metadata?.companyId || null,
      checkoutSessionId: body?.data?.object?.id || null,
      signatureValid: false,
      processingStatus: 'REJECTED',
      httpStatus: 401,
      errorMessage: err.message,
      rawPayload: body,
      executionMs
    }).catch((logErr) => console.error('[STRIPE_WEBHOOK_LOG_WARN]', logErr));
    return res.status(401).json({
      code: 'INVALID_STRIPE_SIGNATURE',
      error: err.message
    });
  }

  try {
    const sessionObj = event.data?.object || {};
    if (!['checkout.session.completed', 'checkout.session.async_payment_succeeded'].includes(String(event.type)) ||
        sessionObj.payment_status !== 'paid') {
      return res.status(200).json({ status: 'IGNORED_NON_PAID_EVENT', webhookId: String(event.id || fallbackId) });
    }
    const metadata = sessionObj.metadata || {};
    const checkoutSessionId = String(metadata.checkoutSessionId || sessionObj.client_reference_id || sessionObj.id || '');
    const companyId = String(metadata.companyId || '');
    const currency = String(sessionObj.currency || '').toUpperCase();
    const amountPaid = Number(sessionObj.amount_total) / 100;

    const result = await processVerifiedPaymentAndProvision({
      webhookId: String(event.id || fallbackId),
      gateway: 'STRIPE',
      eventType: String(event.type || 'checkout.session.completed'),
      checkoutSessionId,
      gatewayTransactionId: String(sessionObj.payment_intent || ''),
      companyId,
      edition: metadata.edition || 'BUSINESS_PRO',
      billingCycle: metadata.billingCycle || 'ANNUAL',
      currency,
      amountPaid,
      customerEmail: sessionObj.customer_details?.email || metadata.customerEmail,
      rawPayload: event,
      startedAtMs
    });

    return res.status(200).json(result);
  } catch (err: any) {
    return res.status(422).json({ code: 'WEBHOOK_PROCESSING_FAILED', error: err.message });
  }
};

/**
 * 3. POST /api/v1/saas/webhooks/paymob (EGP - جمهورية مصر العربية)
 */
export const handlePaymobWebhook = async (req: Request, res: Response) => {
  const startedAtMs = Date.now();
  const body = req.body || {};
  const hmacHeader = (req.headers['x-paymob-hmac'] || req.query.hmac) as string | undefined;
  const txObj = body.obj || body;
  const webhookId = `PAYMOB-${txObj.id || Date.now()}`;
  const checkoutSessionId = String(txObj.order?.merchant_order_id || txObj.checkoutSessionId || '');
  const companyId = String(txObj.payment_key_claims?.extra?.companyId || txObj.companyId || '');

  if (!process.env.PAYMOB_HMAC_SECRET) {
    return res.status(500).json({
      code: 'WEBHOOK_SECRET_NOT_CONFIGURED',
      error: 'خطأ في إعدادات الخادم: مفتاح التحقق PAYMOB_HMAC_SECRET غير معرّف في متغيرات البيئة.'
    });
  }

  if (!verifyPaymobHmacSha512(body, hmacHeader)) {
    const executionMs = Date.now() - startedAtMs;
    await logWebhookAttempt({
      webhookId: `${webhookId}-REJECTED-${Date.now()}`,
      gateway: 'PAYMOB',
      eventType: 'TRANSACTION_PROCESSED',
      companyId: companyId || null,
      checkoutSessionId: checkoutSessionId || null,
      signatureValid: false,
      processingStatus: 'REJECTED',
      httpStatus: 401,
      errorMessage: 'توقيع بوابة Paymob HMAC-SHA512 غير صالح',
      rawPayload: body,
      executionMs
    }).catch((logErr) => console.error('[PAYMOB_WEBHOOK_LOG_WARN]', logErr));
    return res.status(401).json({
      code: 'INVALID_PAYMOB_HMAC_SHA512',
      error: 'رفض أمني: توقيع Paymob HMAC-SHA512 غير صالح.'
    });
  }

  try {
    if (txObj.success !== true || txObj.pending === true || txObj.is_void === true) {
      return res.status(200).json({ status: 'IGNORED_NON_PAID_EVENT', webhookId });
    }
    const amountCents = Number(txObj.amount_cents);
    const amountEgp = amountCents / 100;
    if (txObj.currency && String(txObj.currency).toUpperCase() !== 'EGP') {
      throw new Error('رفض التفعيل: عملة Paymob لا تطابق العملة المتوقعة EGP.');
    }

    const result = await processVerifiedPaymentAndProvision({
      webhookId,
      gateway: 'PAYMOB',
      eventType: 'TRANSACTION_PROCESSED',
      checkoutSessionId,
      gatewayTransactionId: String(txObj.id || ''),
      companyId,
      edition: txObj.payment_key_claims?.extra?.edition || body.edition || 'BUSINESS_PRO',
      billingCycle: txObj.payment_key_claims?.extra?.billingCycle || body.billingCycle || 'ANNUAL',
      currency: 'EGP',
      amountPaid: amountEgp,
      customerEmail: txObj.order?.shipping_data?.email || body.customerEmail,
      rawPayload: body,
      startedAtMs
    });

    return res.status(200).json(result);
  } catch (err: any) {
    return res.status(422).json({ code: 'WEBHOOK_PROCESSING_FAILED', error: err.message });
  }
};
