import crypto from 'crypto';
import {
  buildOfficialEtaDocument,
  buildZatcaUbl21Xml,
  generateZatcaTlvQrBase64,
  removeZatcaExcludedElements,
  computeZatcaInvoiceHash,
  round2
} from './etaTaxService';

export {
  buildOfficialEtaDocument,
  buildZatcaUbl21Xml,
  generateZatcaTlvQrBase64,
  removeZatcaExcludedElements,
  computeZatcaInvoiceHash,
  round2
};

/**
 * تنظيف السجلات وحذف أي بيانات سرية أو مفاتيح تشفير أو كلمات مرور من الردود قبل التخزين (Data Sanitization)
 */
export function sanitizeLogPayload(data: any): any {
  if (!data || typeof data !== 'object') return data;
  if (Array.isArray(data)) return data.map(sanitizeLogPayload);
  const copy: Record<string, any> = {};
  for (const [k, v] of Object.entries(data)) {
    const lk = k.toLowerCase();
    if (
      lk.includes('secret') ||
      lk.includes('token') ||
      lk.includes('password') ||
      lk.includes('pin') ||
      lk.includes('privatekey') ||
      lk.includes('authorization') ||
      lk === 'clearedinvoice' // large raw payload
    ) {
      copy[k] = '[REDACTED]';
    } else if (typeof v === 'object' && v !== null) {
      copy[k] = sanitizeLogPayload(v);
    } else {
      copy[k] = v;
    }
  }
  return copy;
}

/**
 * التحقق الرياضي والقانوني من صحة شهادة CSID X.509 ومطابقتها للمفتاح الخاص ECDSA (Cryptographic Pair Verification)
 */
export function verifyCsidCertificateAndKey(
  privateKeyPem?: string,
  certPemOrBase64?: string,
  trustedCaPemOrCert?: string
): {
  isValid: boolean;
  reason?: string;
  cryptographicStatus: string;
  trustChainVerified: boolean;
  publicKeyPem?: string;
  certificateDetails?: { subject: string; issuer: string; validFrom: string; validTo: string; keyAlgorithm?: string };
} {
  if (!privateKeyPem || !certPemOrBase64) {
    return {
      isValid: false,
      cryptographicStatus: 'PENDING_ONBOARDED_CSID',
      trustChainVerified: false,
      reason: 'المفتاح الخاص أو شهادة CSID غير متوفرة؛ لم يكتمل الربط التشفيري الرسمي (Onboarding).'
    };
  }

  try {
    let cleanCert = certPemOrBase64.trim();
    if (!cleanCert.includes('-----BEGIN CERTIFICATE-----')) {
      cleanCert = `-----BEGIN CERTIFICATE-----\n${cleanCert}\n-----END CERTIFICATE-----`;
    }

    const x509 = new crypto.X509Certificate(cleanCert);

    // 1. التحقق من سريان تاريخ الشهادة
    const now = new Date();
    if (now < new Date(x509.validFrom) || now > new Date(x509.validTo)) {
      return {
        isValid: false,
        cryptographicStatus: 'EXPIRED_CERTIFICATE',
        trustChainVerified: false,
        reason: `شهادة CSID منتهية الصلاحية أو غير سارية بعد (${x509.validFrom} إلى ${x509.validTo}).`
      };
    }

    // 2. التحقق من سلسلة الثقة وجهة الإصدار ومنع الشهادات الموقعة ذاتياً
    if (x509.issuer === x509.subject) {
      return {
        isValid: false,
        cryptographicStatus: 'SELF_SIGNED_REJECTED',
        trustChainVerified: false,
        reason: 'الشهادة موقعة ذاتياً (Self-Signed) وليست صادرة عن البنية التحتية لهيئة الزكاة والضريبة والجمارك (ZATCA Trust CA).'
      };
    }

    const issuerUpper = x509.issuer.toUpperCase();
    const isZatcaCa = issuerUpper.includes('ZATCA') || issuerUpper.includes('GAZT') || issuerUpper.includes('FAATOORA') || issuerUpper.includes('TAX AUTHORITY');
    if (!isZatcaCa) {
      return {
        isValid: false,
        cryptographicStatus: 'UNAUTHORIZED_ISSUER',
        trustChainVerified: false,
        reason: `جهة إصدار الشهادة (${x509.issuer}) غير معتمدة؛ يجب أن تصدر شهادة CSID عن سلطة التصديق التابعة لهيئة الزكاة والضريبة والجمارك.`
      };
    }

    // 3. التحقق من الدولة في Subject
    if (!x509.subject.toUpperCase().includes('C=SA')) {
      return {
        isValid: false,
        cryptographicStatus: 'INVALID_SUBJECT_COUNTRY',
        trustChainVerified: false,
        reason: `شهادة CSID يجب أن تنتمي للمملكة العربية السعودية (C=SA) في حقل Subject (${x509.subject}).`
      };
    }

    // 4. التحقق من نوع المفتاح (يجب أن يكون EC وليس RSA)
    const pubKeyFromCert = crypto.createPublicKey(cleanCert);
    const pubKeyFromPriv = crypto.createPublicKey(privateKeyPem);

    if (pubKeyFromCert.asymmetricKeyType !== 'ec') {
      return {
        isValid: false,
        cryptographicStatus: 'NON_EC_KEY_REJECTED',
        trustChainVerified: false,
        reason: `نوع مفتاح الشهادة هو (${pubKeyFromCert.asymmetricKeyType}) في حين تشترط هيئة الزكاة مفاتيح المنحنيات الإهليلجية ECDSA (secp256k1 أو prime256v1).`
      };
    }

    // 5. التحقق الرياضي من تطابق المفتاح الخاص مع المفتاح العام المستخرج من الشهادة
    const pem1 = pubKeyFromCert.export({ type: 'spki', format: 'pem' }).toString();
    const pem2 = pubKeyFromPriv.export({ type: 'spki', format: 'pem' }).toString();

    if (pem1 !== pem2) {
      return {
        isValid: false,
        cryptographicStatus: 'KEY_PAIR_MISMATCH',
        trustChainVerified: false,
        reason: 'المفتاح الخاص لا يطابق المفتاح العام المعتمد في شهادة CSID.'
      };
    }

    // 6. التحقق التشفيري الرياضي من توقيع سلطة التصديق (Cryptographic CA Signature Verification)
    let trustChainVerified = false;
    const caInput = trustedCaPemOrCert || process.env.ZATCA_TRUSTED_CA_PEM;
    if (caInput) {
      let cleanCa = caInput.trim();
      if (!cleanCa.includes('-----BEGIN CERTIFICATE-----')) {
        cleanCa = `-----BEGIN CERTIFICATE-----\n${cleanCa}\n-----END CERTIFICATE-----`;
      }
      const caCert = new crypto.X509Certificate(cleanCa);
      const isSignatureValid = x509.verify(caCert.publicKey);
      if (!isSignatureValid) {
        return {
          isValid: false,
          cryptographicStatus: 'INVALID_CA_SIGNATURE',
          trustChainVerified: false,
          reason: 'التوقيع الرقمي للشهادة غير صالح أو لم يُوقع بواسطة المفتاح العام لسلطة التصديق (CA) المحددة.'
        };
      }
      trustChainVerified = true;
    }

    return {
      isValid: true,
      cryptographicStatus: 'CSID_SIGNED',
      trustChainVerified,
      publicKeyPem: pem1,
      certificateDetails: {
        subject: x509.subject,
        issuer: x509.issuer,
        validFrom: x509.validFrom,
        validTo: x509.validTo,
        keyAlgorithm: pubKeyFromCert.asymmetricKeyType
      }
    };
  } catch (err: any) {
    return {
      isValid: false,
      cryptographicStatus: 'INVALID_CERTIFICATE_PAYLOAD',
      trustChainVerified: false,
      reason: `فشل التحقق التشفيري من شهادة CSID: ${err.message}`
    };
  }
}

/**
 * توقيع بصمة الفاتورة الضريبية رقمياً باستخدام مفتاح ECDSA (ZATCA Phase 2 ECDSA Signature)
 */
export function signZatcaSha256Digest(xmlSha256Base64Digest: string, privateKeyPem?: string): string {
  const key = privateKeyPem || process.env.ZATCA_PRIVATE_KEY_PEM;
  if (!key) return '';
  try {
    const sign = crypto.createSign('SHA256');
    sign.update(Buffer.from(xmlSha256Base64Digest, 'base64'));
    return sign.sign(key, 'base64');
  } catch {
    return '';
  }
}

/**
 * التحقق من مطابقة الفاتورة الضريبية لمعايير وقواعد هيئة الزكاة والضريبة والجمارك السعودية (ZATCA Phase 2 - Fatoora)
 * يتحقق هيكلياً من:
 * 1. صحة الرقم الضريبي للمورد (15 رقماً تبدأ وتنتهي بـ 3).
 * 2. إلزامية بيانات وعنوان المشتري ورقم التعريف الضريبي في فواتير B2B القياسية.
 * 3. وجود بنود فعلية وتطابق مبالغ الصافي والضريبة والإجمالي حسابياً.
 * 4. توليد بصمة C14N 1.1 SHA-256 وباركود TLV بالوسوم 1-9 المعتمدة.
 * 5. التحقق الرياضي من مطابقة المفتاح الخاص لشهادة CSID قبل ادعاء حالة CSID_SIGNED.
 */
export function validateZatcaPhase2Compliance(doc: any, privateKeyPem?: string): {
  isValid: boolean;
  errors: string[];
  xml: string;
  xmlSha256Base64: string;
  ecdsaSignatureBase64: string;
  tlvQrBase64: string;
  cryptographicStatus: string;
  certificateVerification?: { isValid: boolean; reason?: string };
} {
  const errors: string[] = [];

  // 1. التحقق من الرقم الضريبي للمورد
  const supplierTaxId = String(doc.issuer?.id || '').replace(/[^0-9]/g, '');
  if (!/^3\d{13}3$/.test(supplierTaxId)) {
    errors.push('الرقم الضريبي للمورد يجب أن يتكون من 15 رقماً ويبدأ وينتهي بالرقم 3 وفق متطلبات هيئة الزكاة.');
  }

  // 2. التحقق من فواتير B2B القياسية
  const isSimplified = Boolean(doc.isSimplified || doc.subTypeCode === '0200000');
  if (!isSimplified) {
    const buyerTaxId = String(doc.receiver?.id || '').replace(/[^0-9]/g, '');
    if (!buyerTaxId && !doc.receiver?.crn) {
      errors.push('الفاتورة الضريبية القياسية (B2B) تتطلب وجود الرقم الضريبي للمشتري أو السجل التجاري.');
    }
    if (!doc.receiver?.name) {
      errors.push('الفاتورة الضريبية القياسية (B2B) تتطلب اسم المنشأة المشترية.');
    }
  }

  // 3. التحقق المالي والحسابي
  const net = Number(doc.netAmount || 0);
  const total = Number(doc.totalAmount || 0);
  const vatTotal = Array.isArray(doc.taxTotals)
    ? doc.taxTotals.reduce((s: number, t: any) => s + Number(t.amount || 0), 0)
    : Number(total - net);

  if (net <= 0) {
    errors.push('صافي الفاتورة يجب أن يكون أكبر من الصفر.');
  }
  if (total < net) {
    errors.push('إجمالي الفاتورة شاملاً الضريبة لا يمكن أن يكون أقل من صافي الفاتورة.');
  }
  if (Math.abs(round2(net + vatTotal) - round2(total)) > 0.05) {
    errors.push(`عدم تطابق حسابي: الصافي (${net}) + الضريبة (${vatTotal}) لا يساوي الإجمالي (${total}).`);
  }

  const { xml, xmlSha256Base64 } = buildZatcaUbl21Xml(doc);

  // 4. التحقق التشفيري الرياضي من الشهادة ومطابقتها للمفتاح الخاص
  const key = privateKeyPem || doc.privateKeyPem || process.env.ZATCA_PRIVATE_KEY_PEM;
  const csidCert = doc.csidCertificatePem || doc.certificateStampBase64 || process.env.ZATCA_CSID_CERTIFICATE;
  const certVerification = verifyCsidCertificateAndKey(key, csidCert);

  const ecdsaSignatureBase64 = (key && certVerification.isValid)
    ? signZatcaSha256Digest(xmlSha256Base64, key)
    : '';

  const cryptographicStatus = certVerification.cryptographicStatus;

  const tlvQrBase64 = doc.issuer?.name && supplierTaxId
    ? generateZatcaTlvQrBase64(
        doc.issuer.name,
        supplierTaxId,
        doc.dateTimeIssued || new Date().toISOString(),
        round2(total),
        round2(vatTotal),
        xmlSha256Base64,
        ecdsaSignatureBase64 || undefined,
        doc.publicKeyBase64 || undefined,
        doc.certificateStampBase64 || undefined
      )
    : '';

  const isValid = errors.length === 0 &&
    xml.includes('<Invoice') &&
    xml.includes('reporting:1.0') &&
    xml.includes('<cbc:DocumentCurrencyCode>SAR</cbc:DocumentCurrencyCode>') &&
    xmlSha256Base64.length > 20 &&
    tlvQrBase64.length > 40;

  return {
    isValid,
    errors,
    xml,
    xmlSha256Base64,
    ecdsaSignatureBase64,
    tlvQrBase64,
    cryptographicStatus
  };
}

export interface ZatcaSubmissionResult {
  mode: 'ZATCA_PORTAL';
  isAccepted: boolean;
  isIndeterminate?: boolean;
  httpStatus?: number;
  unresolvedReason?: string;
  validationResults: {
    status: 'PASS' | 'WARNING' | 'ERROR';
    infoMessages?: any[];
    warningMessages?: any[];
    errorMessages?: any[];
  };
  clearanceStatus?: string;
  reportingStatus?: string;
  invoiceHash: string;
  clearedInvoice?: string;
  rawResponse: any;
}

/**
 * إرسال الفاتورة المعتمدة إلى منصة "فاتورة" (ZATCA Fatoora Portal API)
 * يتبع المواصفة الرسمية:
 * - فحص الترويسات (Accept-Version: V2, Clearance-Status, Basic/Bearer Auth).
 * - التعامل الدقيق مع النتائج: قبول رسمي، تحذيرات، رفض هيكلي، أو أخطاء شبكة غير محسومة (Indeterminate).
 */
export async function submitZatcaInvoice(
  ublXml: string,
  invoiceHash: string,
  uuid: string,
  isSimplified = false,
  timeoutMs = 15000,
  credentials?: Record<string, any>
): Promise<ZatcaSubmissionResult> {
  const apiBaseUrl = process.env.ZATCA_API_BASE_URL;
  const csidToken = credentials?.zatcaCsidToken || process.env.ZATCA_CSID_TOKEN;
  const secret = credentials?.zatcaSecret || process.env.ZATCA_SECRET || process.env.ZATCA_CSID_SECRET;

  if (!apiBaseUrl || !csidToken || csidToken === 'replace_with_zatca_fatoora_csid_token') {
    throw new Error('ZATCA credentials (ZATCA_API_BASE_URL and ZATCA_CSID_TOKEN) must be configured before electronic invoice submission.');
  }

  const endpoint = isSimplified ? '/invoices/reporting/single' : '/invoices/clearance/single';
  const url = apiBaseUrl.replace(/\/$/, '') + endpoint;
  const encodedInvoice = Buffer.from(ublXml, 'utf8').toString('base64');

  const authHeader = secret
    ? 'Basic ' + Buffer.from(`${csidToken}:${secret}`).toString('base64')
    : 'Bearer ' + csidToken;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let resp: any = null;
  try {
    resp = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept-Language': 'ar',
        'Accept-Version': 'V2',
        'Clearance-Status': isSimplified ? '0' : '1',
        Authorization: authHeader
      },
      body: JSON.stringify({
        invoiceHash,
        uuid,
        invoice: encodedInvoice
      }),
      signal: controller.signal
    });
  } catch (err: any) {
    clearTimeout(timer);
    // حالة غير محسومة نتيجة مهلة شبكية أو انقطاع الاتصال (Indeterminate Network Error)
    return {
      mode: 'ZATCA_PORTAL',
      isAccepted: false,
      isIndeterminate: true,
      unresolvedReason: `NETWORK_TIMEOUT_OR_CONNECTION_ERROR: ${err.message}`,
      validationResults: {
        status: 'ERROR',
        errorMessages: [{ message: `انقطاع الاتصال ببوابة الزكاة أو انتهاء المهلة: ${err.message}` }]
      },
      invoiceHash,
      rawResponse: { error: err.message, indeterminate: true }
    };
  } finally {
    clearTimeout(timer);
  }

  const parsedBody: any = await resp.json().catch(() => null);

  // أخطاء خوادم البوابة 5xx (Indeterminate Gateway Errors)
  if (resp.status >= 500) {
    return {
      mode: 'ZATCA_PORTAL',
      isAccepted: false,
      isIndeterminate: true,
      httpStatus: resp.status,
      unresolvedReason: `GATEWAY_ERROR_HTTP_${resp.status}`,
      validationResults: {
        status: 'ERROR',
        errorMessages: [{ message: `بوابة الهيئة أعادت خطأ غير محسوم HTTP ${resp.status}` }]
      },
      invoiceHash,
      rawResponse: sanitizeLogPayload(parsedBody || { httpStatus: resp.status })
    };
  }

  const data = parsedBody || {};
  const validationResults = data.validationResults || {
    status: resp.ok ? 'PASS' : 'ERROR',
    errorMessages: resp.ok ? [] : [{ message: `HTTP ${resp.status}` }]
  };

  const isAccepted = resp.ok &&
    validationResults.status !== 'ERROR' &&
    (isSimplified
      ? data.reportingStatus === 'REPORTED'
      : data.clearanceStatus === 'CLEARED');

  return {
    mode: 'ZATCA_PORTAL',
    isAccepted: Boolean(isAccepted),
    isIndeterminate: false,
    httpStatus: resp.status,
    validationResults,
    clearanceStatus: data.clearanceStatus,
    reportingStatus: data.reportingStatus,
    invoiceHash,
    clearedInvoice: data.clearedInvoice,
    rawResponse: sanitizeLogPayload(data)
  };
}


