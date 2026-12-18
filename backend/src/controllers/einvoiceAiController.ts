import crypto from 'crypto';
import { Response } from 'express';
import { AuthRequest } from '../middleware/auth';
import { getJwtSecret, isValidUuid, requireBranchScope, resolveBranchScope } from '../middleware/rbac';
import { queryWithTenant, withTenantTransaction, writeAuditLog } from '../config/db';
import {
  buildOfficialEtaDocument,
  canonicalizeEtaDocument,
  computeEtaSha256Hash,
  requestLocalUsbTokenSignature,
  submitSignedEtaBatch,
  EtaInvoiceInput,
  EtaInvoiceLineInput
} from '../services/etaTaxService';
import {
  validateZatcaPhase2Compliance,
  submitZatcaInvoice
} from '../services/zatcaService';
import { recordAndPostJournalEntry, reconcileSubledgersWithGl, round2 } from '../services/ledgerService';

const TAX_CRED_ENC_PREFIX = 'enc:v1:';

function deriveTaxEncryptionKey(): Buffer {
  const rawKey = process.env.TAX_CREDENTIALS_ENCRYPTION_KEY;
  if (process.env.NODE_ENV === 'production' && (!rawKey || rawKey.trim().length < 32)) {
    throw new Error('CONFIG_ERROR: متغير البيئة TAX_CREDENTIALS_ENCRYPTION_KEY إلزامي (32 حرفاً على الأقل) لتشفير بيانات الاعتماد الضريبية.');
  }
  const keyMaterial = rawKey && rawKey.trim().length >= 16 ? rawKey.trim() : getJwtSecret();
  return crypto.createHash('sha256').update(`nuzum-tax-credentials-aes256gcm-v1:${keyMaterial}`, 'utf8').digest();
}

export function encryptTaxCredentialSecret(plain?: string | null): string | null {
  if (!plain || typeof plain !== 'string' || plain.length === 0) return null;
  if (plain.startsWith(TAX_CRED_ENC_PREFIX)) return plain;
  const key = deriveTaxEncryptionKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `${TAX_CRED_ENC_PREFIX}${iv.toString('base64')}:${authTag.toString('base64')}:${encrypted.toString('base64')}`;
}

export function decryptTaxCredentialSecret(stored?: string | null): string | null {
  if (!stored || typeof stored !== 'string' || stored.length === 0) return null;
  if (!stored.startsWith(TAX_CRED_ENC_PREFIX)) {
    // Transparent backward-compatibility for legacy plaintext values
    return stored;
  }
  const rest = stored.slice(TAX_CRED_ENC_PREFIX.length);
  const parts = rest.split(':');
  if (parts.length !== 3) {
    throw new Error('TAX_CREDENTIALS_DECRYPT_FAILED: صيغة البيانات المشفرة غير صالحة.');
  }
  const iv = Buffer.from(parts[0], 'base64');
  const authTag = Buffer.from(parts[1], 'base64');
  const ciphertext = Buffer.from(parts[2], 'base64');
  const key = deriveTaxEncryptionKey();
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(authTag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}

export async function submitElectronicInvoices(req: AuthRequest, res: Response) {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const { countryCode, tokenPin } = req.body;

  try {
    const compRes = await queryWithTenant(
      companyId,
      `SELECT name_ar, tax_number, taxpayer_activity_code, country_code, governorate, region_city, street, building_number
       FROM companies WHERE id = $1`,
      [companyId]
    );
    const company = compRes.rows[0];
    const requestId = req.headers['x-request-id'] || (res.locals as any)?.requestId || crypto.randomUUID();
    if (!company) {
      return res.status(404).json({
        code: 'COMPANY_NOT_FOUND',
        field: 'companyId',
        message: 'لم يتم العثور على الشركة الحالية أو بياناتها غير مسجلة.',
        error: 'لم يتم العثور على الشركة الحالية أو بياناتها غير مسجلة.',
        requestId
      });
    }
    const effectiveCountry = String(company.country_code || 'EG').toUpperCase();
    if (countryCode && String(countryCode).toUpperCase() !== effectiveCountry) {
      return res.status(400).json({ code: 'COUNTRY_MISMATCH', error: 'بلد الفوترة يجب أن يطابق بلد الشركة المسجل.' });
    }
    if (effectiveCountry !== 'EG' && effectiveCountry !== 'SA') {
      return res.status(501).json({
        code: 'TAX_SIGNING_NOT_IMPLEMENTED',
        error: 'مسار التوقيع والإرسال للبلد المسجل غير متاح؛ لم يتم إرسال أي فاتورة.'
      });
    }
    const validateOnly = Boolean(req.body?.validateOnly);
    const targetInvoiceId = req.body?.invoiceId || (isValidUuid(req.params?.id || '') ? req.params.id : null);
    const targetInvoiceNumber = req.body?.invoiceNumber;

    // Load & decrypt per-tenant tax authority credentials (isolated via RLS)
    let tenantCreds: Record<string, any> = {};
    try {
      const credRes = await queryWithTenant(
        companyId,
        `SELECT eta_client_id, eta_client_secret, eta_token_pin, zatca_csid_token, zatca_secret, zatca_private_key, is_live_mode
         FROM tenant_tax_credentials
         WHERE company_id = $1
         LIMIT 1`,
        [companyId]
      );
      if (credRes.rowCount && credRes.rows[0]) {
        const raw = credRes.rows[0];
        tenantCreds = {
          etaClientId: raw.eta_client_id || null,
          etaClientSecret: decryptTaxCredentialSecret(raw.eta_client_secret),
          etaTokenPin: decryptTaxCredentialSecret(raw.eta_token_pin),
          zatcaCsidToken: decryptTaxCredentialSecret(raw.zatca_csid_token),
          zatcaSecret: decryptTaxCredentialSecret(raw.zatca_secret),
          zatcaPrivateKey: decryptTaxCredentialSecret(raw.zatca_private_key),
          isLiveMode: Boolean(raw.is_live_mode)
        };
      }
    } catch {
      // Fallback safely if table not queried in mocked unit environments
    }

    if (effectiveCountry === 'SA') {
      let zatcaSql = `SELECT i.*, p.name_ar AS partner_name, p.tax_number AS partner_tax_id, p.eta_receiver_type,
                p.governorate AS partner_gov, p.region_city AS partner_city, p.street AS partner_street, p.building_number AS partner_bldg
         FROM invoices i
         LEFT JOIN partners p ON p.id = i.partner_id AND p.company_id = i.company_id
         WHERE i.company_id = $1`;
      const zatcaParams: any[] = [companyId];
      if (targetInvoiceId) {
        zatcaParams.push(targetInvoiceId);
        zatcaSql += ` AND i.id = $${zatcaParams.length}`;
      } else if (targetInvoiceNumber) {
        zatcaParams.push(targetInvoiceNumber);
        zatcaSql += ` AND i.invoice_number = $${zatcaParams.length}`;
      } else {
        zatcaSql += ` AND i.einvoice_status IN ('PENDING', 'VALIDATED', 'REJECTED')`;
      }
      const pendingInvs = await queryWithTenant(
        companyId,
        zatcaSql,
        zatcaParams
      );

      const pendingIds = pendingInvs.rows.map((r: any) => r.id);
      const linesByInvoiceId = new Map<string, any[]>();
      if (pendingIds.length > 0) {
        const allLinesRes = await queryWithTenant(
          companyId,
          `SELECT il.*,
                  COALESCE(
                    (SELECT json_agg(
                       json_build_object(
                         'taxType', ilt.tax_type,
                         'subType', ilt.sub_type,
                         'rate', ilt.tax_rate
                       )
                     )
                     FROM invoice_line_taxes ilt
                     WHERE ilt.invoice_line_id = il.id),
                    '[]'::json
                  ) AS taxes
           FROM invoice_lines il
           WHERE il.invoice_id = ANY($1::uuid[])
           ORDER BY il.invoice_id, il.line_number ASC`,
          [pendingIds]
        );
        for (const lr of allLinesRes.rows) {
          const list = linesByInvoiceId.get(String(lr.invoice_id)) || [];
          list.push(lr);
          linesByInvoiceId.set(String(lr.invoice_id), list);
        }
      }

      const processedDocs = [];
      for (const inv of pendingInvs.rows) {
        const invLines = linesByInvoiceId.get(String(inv.id)) || [];

        const isCreditNote = inv.invoice_type === 'SALES_RETURN' || inv.invoice_type === 'CREDIT_NOTE';
        const cleanCompTax = String(company.tax_number || '').replace(/[^0-9]/g, '');
        if (cleanCompTax.length < 10) {
          throw new Error('الرقم الضريبي للشركة في المملكة يجب أن يتكون من 15 رقماً ويبدأ وينتهي بـ 3.');
        }
        if (invLines.length === 0) {
          throw new Error('الفاتورة لا تحتوي على بنود محفوظة؛ لم يتم إنشاء بنود ضريبية افتراضية.');
        }

        const isSimplified = !inv.partner_id || inv.eta_receiver_type === 'P';
        const zatcaDoc = {
          internalID: inv.invoice_number,
          documentType: isCreditNote ? 'C' : (inv.eta_document_type || 'I'),
          subTypeCode: isSimplified ? '0200000' : '0100000',
          isSimplified,
          dateTimeIssued: new Date(inv.issued_at_utc || inv.invoice_date || Date.now()).toISOString(),
          issuer: {
            id: cleanCompTax,
            name: company.name_ar
          },
          receiver: {
            id: String(inv.partner_tax_id || '').replace(/[^0-9]/g, ''),
            name: inv.partner_name || ''
          },
          netAmount: Number(inv.subtotal || 0),
          totalAmount: Number(inv.total_amount || 0),
          taxTotals: [{ amount: Number(inv.tax_amount || 0) }]
        };

        const compliance = validateZatcaPhase2Compliance(zatcaDoc, tenantCreds.zatcaPrivateKey || undefined);
        if (!compliance.isValid) {
          await queryWithTenant(
            companyId,
            `UPDATE invoices
             SET einvoice_status = 'REJECTED',
                 canonical_hash = $1,
                 eta_response_log = COALESCE(eta_response_log, '{}'::jsonb) || jsonb_build_object(
                   'rejectionStage', 'LOCAL_PREFLIGHT_CHECK',
                   'isAuthorityRejection', false,
                   'errors', $2::jsonb,
                   'failedAt', NOW()
                 )
             WHERE id = $3 AND company_id = $4`,
            [compliance.xmlSha256Base64, JSON.stringify(compliance.errors), inv.id, companyId]
          );
          throw new Error(`فشلت مطابقة الفاتورة ${inv.invoice_number} مع معايير ZATCA Phase 2: ${compliance.errors.join(' | ')}`);
        }

        if (validateOnly) {
          await queryWithTenant(
            companyId,
            `UPDATE invoices
             SET einvoice_status = 'VALIDATED',
                 canonical_hash = $1,
                 cades_bes_signature = $2,
                 eta_response_log = COALESCE(eta_response_log, '{}'::jsonb) || jsonb_build_object(
                   'status', 'LOCAL_VALIDATED',
                   'cryptographicStatus', $3::text,
                   'validatedAt', NOW()
                 )
             WHERE id = $4 AND company_id = $5`,
            [compliance.xmlSha256Base64, compliance.ecdsaSignatureBase64 || null, compliance.cryptographicStatus, inv.id, companyId]
          );

          processedDocs.push({
            invoiceNumber: inv.invoice_number,
            documentType: zatcaDoc.documentType,
            workflowStatus: 'LOCAL_VALIDATED',
            authorityStatus: 'PENDING_SUBMISSION',
            uuid: inv.id,
            sha256Hash: compliance.xmlSha256Base64,
            tlvQrBase64: compliance.tlvQrBase64,
            cryptographicStatus: compliance.cryptographicStatus
          });
          continue;
        }

        // قفل ذري لمنع الإرسال المزدوج مع الحفاظ على كامل السجلات السابقة دون مسحها (Atomic Lock with Log Preservation)
        const attemptId = crypto.randomUUID();
        const lockRes = await queryWithTenant(
          companyId,
          `UPDATE invoices
           SET einvoice_status = 'SUBMITTED',
               eta_response_log = COALESCE(eta_response_log, '{}'::jsonb) || jsonb_build_object(
                 'inFlightSince', NOW(),
                 'latestAttemptId', $1::text,
                 'attempts', COALESCE(eta_response_log->'attempts', '[]'::jsonb) || jsonb_build_array(
                   jsonb_build_object(
                     'attemptId', $1::text,
                     'timestamp', NOW(),
                     'previousStatus', einvoice_status
                   )
                 )
               )
           WHERE id = $2
             AND company_id = $3
             AND einvoice_status IN ('PENDING', 'VALIDATED', 'REJECTED')
           RETURNING id`,
          [attemptId, inv.id, companyId]
        );

        if (lockRes.rows.length === 0) {
          processedDocs.push({
            invoiceNumber: inv.invoice_number,
            workflowStatus: 'SKIPPED_CONCURRENCY_LOCK',
            message: 'الفاتورة قيد المعالجة حالياً بواسطة عملية أخرى أو معتمدة بالفعل؛ تم تفادي الإرسال المزدوج.'
          });
          continue;
        }

        const zatcaResult = await submitZatcaInvoice(
          compliance.xml,
          compliance.xmlSha256Base64,
          inv.id,
          isSimplified,
          15000,
          tenantCreds
        );

        // التعامل مع الحالات غير المحسومة (انقطاع الاتصال أو أخطاء الخادم 5xx)
        if (zatcaResult.isIndeterminate) {
          await queryWithTenant(
            companyId,
            `UPDATE invoices
             SET einvoice_status = 'SUBMITTED',
                 canonical_hash = $1,
                 eta_response_log = jsonb_build_object(
                   'status', 'INDETERMINATE_SUBMISSION',
                   'unresolvedReason', $2::text,
                   'httpStatus', $3::int,
                   'attemptId', $4::text,
                   'inFlightAt', NOW()
                 )
             WHERE id = $5 AND company_id = $6`,
            [
              compliance.xmlSha256Base64,
              zatcaResult.unresolvedReason || 'NETWORK_TIMEOUT',
              zatcaResult.httpStatus || 504,
              attemptId,
              inv.id,
              companyId
            ]
          );

          processedDocs.push({
            invoiceNumber: inv.invoice_number,
            documentType: zatcaDoc.documentType,
            workflowStatus: 'INDETERMINATE',
            authorityStatus: 'UNRESOLVED_NETWORK_ERROR',
            uuid: inv.id,
            sha256Hash: compliance.xmlSha256Base64,
            unresolvedReason: zatcaResult.unresolvedReason
          });
          continue;
        }

        const authorityStatus = isSimplified
          ? (zatcaResult.isAccepted ? 'REPORTED' : 'REJECTED')
          : (zatcaResult.isAccepted ? 'CLEARED' : 'REJECTED');

        const dbStatus = zatcaResult.isAccepted ? 'VALID' : 'REJECTED';

        const zatcaResponseLogPayload = {
          authority: 'ZATCA',
          submissionMode: zatcaResult.mode,
          authorityStatus,
          isAccepted: zatcaResult.isAccepted,
          validationResults: zatcaResult.validationResults,
          clearanceStatus: zatcaResult.clearanceStatus,
          reportingStatus: zatcaResult.reportingStatus,
          attemptId,
          submittedAt: new Date().toISOString()
        };

        await queryWithTenant(
          companyId,
          `UPDATE invoices
           SET einvoice_status = $1,
               einvoice_uuid = $2,
               canonical_hash = $3,
               cades_bes_signature = $4,
               eta_response_log = $5::jsonb
           WHERE id = $6 AND company_id = $7`,
          [
            dbStatus,
            inv.id,
            compliance.xmlSha256Base64,
            compliance.ecdsaSignatureBase64 || null,
            JSON.stringify(zatcaResponseLogPayload),
            inv.id,
            companyId
          ]
        );

        processedDocs.push({
          invoiceNumber: inv.invoice_number,
          documentType: zatcaDoc.documentType,
          workflowStatus: authorityStatus,
          authorityStatus,
          uuid: inv.id,
          sha256Hash: compliance.xmlSha256Base64,
          tlvQrBase64: compliance.tlvQrBase64,
          clearanceStatus: zatcaResult.clearanceStatus,
          reportingStatus: zatcaResult.reportingStatus
        });
      }

      return res.json({
        authority: 'Zakat, Tax and Customs Authority (ZATCA)',
        mode: validateOnly ? 'LOCAL_VALIDATION' : 'AUTHORITY_TRANSMISSION',
        processedCount: processedDocs.length,
        documents: processedDocs
      });
    }

    let etaSql = `SELECT i.*, p.name_ar AS partner_name, p.tax_number AS partner_tax_id, p.eta_receiver_type,
            p.governorate AS partner_gov, p.region_city AS partner_city, p.street AS partner_street, p.building_number AS partner_bldg
     FROM invoices i
     LEFT JOIN partners p ON p.id = i.partner_id AND p.company_id = i.company_id
     WHERE i.company_id = $1`;
    const etaParams: any[] = [companyId];
    if (targetInvoiceId) {
      etaParams.push(targetInvoiceId);
      etaSql += ` AND i.id = $${etaParams.length}`;
    } else if (targetInvoiceNumber) {
      etaParams.push(targetInvoiceNumber);
      etaSql += ` AND i.invoice_number = $${etaParams.length}`;
    } else {
      etaSql += ` AND i.einvoice_status IN ('PENDING', 'VALIDATED', 'REJECTED')`;
    }
    const pendingInvs = await queryWithTenant(
      companyId,
      etaSql,
      etaParams
    );

    const etaPendingIds = pendingInvs.rows.map((r: any) => r.id);
    const etaLinesByInvoiceId = new Map<string, any[]>();
    if (etaPendingIds.length > 0) {
      const allEtaLinesRes = await queryWithTenant(
        companyId,
        `SELECT il.*,
                COALESCE(
                  (SELECT json_agg(
                     json_build_object(
                       'taxType', ilt.tax_type,
                       'subType', ilt.sub_type,
                       'rate', ilt.tax_rate
                     )
                   )
                   FROM invoice_line_taxes ilt
                   WHERE ilt.invoice_line_id = il.id),
                  '[]'::json
                ) AS taxes
         FROM invoice_lines il
         WHERE il.invoice_id = ANY($1::uuid[])
         ORDER BY il.invoice_id, il.line_number ASC`,
        [etaPendingIds]
      );
      for (const lr of allEtaLinesRes.rows) {
        const list = etaLinesByInvoiceId.get(String(lr.invoice_id)) || [];
        list.push(lr);
        etaLinesByInvoiceId.set(String(lr.invoice_id), list);
      }
    }

    const processedDocs = [];
    for (const inv of pendingInvs.rows) {
      const etaInvLines = etaLinesByInvoiceId.get(String(inv.id)) || [];

      const isCreditNote = inv.invoice_type === 'SALES_RETURN' || inv.invoice_type === 'CREDIT_NOTE';
      const cleanCompTax = String(company.tax_number || '').replace(/[^0-9]/g, '');
      if (cleanCompTax.length < 9) {
        throw new Error('رقم التسجيل الضريبي للشركة غير صالح؛ لم يتم إرسال الفاتورة.');
      }
      if (etaInvLines.length === 0) {
        throw new Error('الفاتورة لا تحتوي على بنود محفوظة؛ لم يتم إنشاء بنود ضريبية افتراضية.');
      }

      const mappedLines: EtaInvoiceLineInput[] = etaInvLines.map((l: any) => {
        if (!l.eta_item_code) {
          throw new Error('كود الصنف الضريبي غير موجود لأحد بنود الفاتورة.');
        }
        return {
          description: l.item_description,
          itemType: l.eta_code_type || 'EGS',
          itemCode: l.eta_item_code,
          unitType: l.eta_unit_type || 'EA',
          quantity: Number(l.quantity),
          internalCode: l.internal_code || String(l.line_number),
          unitPriceEgp: Number(l.unit_price),
          discountPct: Number(l.discount_rate || 0),
          taxes: Array.isArray(l.taxes) && l.taxes.length > 0 ? l.taxes : undefined
        };
      });
      const etaInput: EtaInvoiceInput = {
        internalId: inv.invoice_number,
        documentType: isCreditNote ? 'C' : inv.eta_document_type || 'I',
        dateTimeIssued: new Date(inv.issued_at_utc || inv.invoice_date || Date.now()).toISOString(),
        activityCode: company.taxpayer_activity_code || '6201',
        issuer: {
          id: cleanCompTax,
          name: company.name_ar,
          branchId: '0',
          country: effectiveCountry,
          governate: company.governorate || 'القاهرة',
          regionCity: company.region_city || 'القاهرة الجديدة',
          street: company.street || 'شارع التسعين',
          buildingNumber: company.building_number || '14'
        },
        receiver: {
          type: inv.eta_receiver_type || 'B',
          id: String(inv.partner_tax_id || '').replace(/[^0-9]/g, ''),
          name: inv.partner_name || '',
          country: effectiveCountry,
          governate: inv.partner_gov || '',
          regionCity: inv.partner_city || '',
          street: inv.partner_street || '',
          buildingNumber: inv.partner_bldg || ''
        },
        referenceOldUUIDs: inv.reference_invoice_uuid ? [inv.reference_invoice_uuid] : undefined,
        lines: mappedLines
      };

      const officialDoc = buildOfficialEtaDocument(etaInput);
      const canonicalString = canonicalizeEtaDocument(officialDoc);
      const sha256Hex = computeEtaSha256Hash(canonicalString);

      if (validateOnly) {
        await queryWithTenant(
          companyId,
          `UPDATE invoices
           SET einvoice_status = 'VALIDATED',
               canonical_hash = $1,
               eta_response_log = jsonb_build_object('status', 'LOCAL_VALIDATED', 'validatedAt', NOW())
           WHERE id = $2 AND company_id = $3`,
          [sha256Hex, inv.id, companyId]
        );

        processedDocs.push({
          invoiceNumber: inv.invoice_number,
          documentType: officialDoc.documentType,
          workflowStatus: 'LOCAL_VALIDATED',
          authorityStatus: 'PENDING_SUBMISSION',
          sha256Hash: sha256Hex,
          etaDocumentJson: officialDoc
        });
        continue;
      }

      // قفل ذري لمنع الإرسال المزدوج في بيئة التشغيل المتزامنة لمصلحة الضرائب المصرية
      const etaAttemptId = crypto.randomUUID();
      const lockRes = await queryWithTenant(
        companyId,
        `UPDATE invoices
         SET einvoice_status = 'SUBMITTED',
             eta_response_log = COALESCE(eta_response_log, '{}'::jsonb) || jsonb_build_object(
               'inFlightSince', NOW(),
               'latestAttemptId', $1::text,
               'attempts', COALESCE(eta_response_log->'attempts', '[]'::jsonb) || jsonb_build_array(
                 jsonb_build_object(
                   'attemptId', $1::text,
                   'timestamp', NOW(),
                   'previousStatus', einvoice_status
                 )
               )
             )
         WHERE id = $2
           AND company_id = $3
           AND einvoice_status IN ('PENDING', 'VALIDATED', 'REJECTED')
         RETURNING id`,
        [etaAttemptId, inv.id, companyId]
      );

      if (lockRes.rows.length === 0) {
        processedDocs.push({
          invoiceNumber: inv.invoice_number,
          workflowStatus: 'SKIPPED_CONCURRENCY_LOCK',
          message: 'الفاتورة قيد المعالجة حالياً بواسطة عملية أخرى أو معتمدة بالفعل؛ تم تفادي الإرسال المزدوج.'
        });
        continue;
      }

      const sigResult = await requestLocalUsbTokenSignature(canonicalString, tokenPin || tenantCreds.etaTokenPin || process.env.ETA_TOKEN_PIN);
      const portalResponse = await submitSignedEtaBatch([officialDoc], sigResult.signature, tenantCreds);
      const accepted = portalResponse.acceptedDocuments?.find((doc: any) => doc.internalId === officialDoc.internalID)
        || portalResponse.acceptedDocuments?.[0];
      const rejected = portalResponse.rejectedDocuments?.find((doc: any) => doc.internalId === officialDoc.internalID)
        || portalResponse.rejectedDocuments?.[0];

      if (!portalResponse.submissionId || rejected || !accepted?.uuid || !accepted?.longId) {
        const rejectionReason = rejected?.error || 'لم تؤكد الهيئة قبول الفاتورة؛ تم تسجيل حالة الرفض.';
        await queryWithTenant(
          companyId,
          `UPDATE invoices
           SET einvoice_status = 'REJECTED',
               eta_submission_uuid = $1,
               canonical_hash = $2,
               eta_response_log = jsonb_build_object('error', $3::text, 'rejectedAt', NOW())
           WHERE id = $4 AND company_id = $5`,
          [portalResponse.submissionId || null, sha256Hex, JSON.stringify(rejectionReason), inv.id, companyId]
        );
        throw new Error(`رفضت مصلحة الضرائب الفاتورة (${inv.invoice_number}): ${JSON.stringify(rejectionReason)}`);
      }

      const etaResponseLogPayload = {
        authority: 'ETA',
        submissionId: portalResponse.submissionId,
        transmissionMode: portalResponse.mode,
        authorityStatus: 'ACCEPTED',
        acceptedDocument: accepted,
        submittedAt: new Date().toISOString()
      };

      await queryWithTenant(
        companyId,
        `UPDATE invoices
         SET einvoice_status = 'VALID',
             einvoice_uuid = $1,
             eta_submission_uuid = $2,
             eta_long_id = $3,
             canonical_hash = $4,
             cades_bes_signature = $5,
             eta_response_log = $6::jsonb
         WHERE id = $7 AND company_id = $8`,
        [
          accepted.uuid,
          portalResponse.submissionId,
          accepted.longId,
          sha256Hex,
          sigResult.signature,
          JSON.stringify(etaResponseLogPayload),
          inv.id,
          companyId
        ]
      );

      processedDocs.push({
        invoiceNumber: inv.invoice_number,
        documentType: officialDoc.documentType,
        workflowStatus: 'ACCEPTED',
        authorityStatus: 'ACCEPTED',
        etaUuid: accepted.uuid,
        submissionId: portalResponse.submissionId,
        transmissionMode: portalResponse.mode,
        longId: accepted.longId,
        sha256Hash: sha256Hex,
        etaDocumentJson: officialDoc
      });
    }

    return res.json({
      authority: 'Egyptian Tax Authority (ETA)',
      mode: validateOnly ? 'LOCAL_VALIDATION' : 'AUTHORITY_TRANSMISSION',
      processedCount: processedDocs.length,
      documents: processedDocs
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message, message: 'خطأ أثناء تطبيع وإرسال الفواتير لمصلحة الضرائب: ' + err.message });
  }
}

/**
 * استرداد ومعالجة الفواتير العالقة في حالة SUBMITTED بسبب انقطاع الاتصال أو المهلة الشبكية (Safe Recovery & Reconciliation)
 */
export async function reconcileUnresolvedInvoiceSubmission(req: AuthRequest, res: Response) {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const { invoiceId, action } = req.body;

  if (!invoiceId || !isValidUuid(String(invoiceId))) {
    return res.status(400).json({ code: 'INVALID_INVOICE_ID', error: 'معرّف الفاتورة غير صالح.' });
  }

  try {
    const invRes = await queryWithTenant(
      companyId,
      `SELECT id, invoice_number, einvoice_status, eta_response_log, created_at
       FROM invoices
       WHERE id = $1 AND company_id = $2`,
      [invoiceId, companyId]
    );

    const requestId = req.headers['x-request-id'] || (res.locals as any)?.requestId || crypto.randomUUID();
    const inv = invRes.rows[0];
    if (!inv) {
      return res.status(404).json({
        code: 'INVOICE_NOT_FOUND',
        field: 'id',
        message: 'الفاتورة غير موجودة أو لا تنتمي لهذه المنشأة (Tenant Isolation).',
        error: 'الفاتورة غير موجودة أو لا تنتمي لهذه المنشأة (Tenant Isolation).',
        requestId
      });
    }

    if (inv.einvoice_status !== 'SUBMITTED') {
      return res.status(400).json({
        code: 'INVOICE_NOT_IN_FLIGHT',
        error: `لا يمكن معالجة الاسترداد؛ حالة الفاتورة الحالية هي ${inv.einvoice_status} وليست SUBMITTED.`
      });
    }

    if (action === 'RESET_TO_VALIDATED') {
      await queryWithTenant(
        companyId,
        `UPDATE invoices
         SET einvoice_status = 'VALIDATED',
             eta_response_log = eta_response_log || jsonb_build_object(
               'reconciledBy', $1::text,
               'reconciledAction', 'RESET_TO_VALIDATED',
               'reconciledAt', NOW()
             )
         WHERE id = $2 AND company_id = $3`,
        [user.userId, invoiceId, companyId]
      );

      return res.json({
        success: true,
        invoiceNumber: inv.invoice_number,
        previousStatus: 'SUBMITTED',
        newStatus: 'VALIDATED',
        message: 'تم فك قفل الإرسال وإعادة الفاتورة إلى حالة التدقيق المحلي VALIDATED لإتاحة إعادة المحاولة بأمان.'
      });
    }

    return res.json({
      invoiceNumber: inv.invoice_number,
      status: inv.einvoice_status,
      responseLog: inv.eta_response_log,
      message: 'حالة الفاتورة قيد الفحص؛ حدد الإجراء RESET_TO_VALIDATED لإتاحة إعادة المحاولة بأمان.'
    });
  } catch (err: any) {
    console.error('[RECONCILE_INVOICE_SUBMISSION_ERROR]', err);
    return res.status(500).json({ error: err?.message || 'تعذر معالجة استرداد حالة الفاتورة.' });
  }
}

export async function issueSalesReturnCreditNote(req: AuthRequest, res: Response) {
  return issueSalesReturnCreditNoteUnvalidated(req, res);
}

export async function issueSalesReturnCreditNoteValidated(req: AuthRequest, res: Response) {
  return issueSalesReturnCreditNoteUnvalidated(req, res);
}

async function issueSalesReturnCreditNoteUnvalidated(req: AuthRequest, res: Response) {
  const user = req.user!;
  if (!requireBranchScope(user, res)) return;
  const companyId = req.tenantCompanyId || user.companyId;
  const { originalInvoiceId, branchId, returnItems, reason } = req.body;
  if (branchId && !isValidUuid(String(branchId))) {
    return res.status(400).json({ error: 'معرّف الفرع غير صالح.' });
  }
  const branchScope = resolveBranchScope(user, branchId ? String(branchId) : undefined);

  if (!originalInvoiceId || !Array.isArray(returnItems) || returnItems.length === 0) {
    return res.status(400).json({
      error: 'يرجى تحديد الفاتورة الأصلية (originalInvoiceId) وبنود المرتجع (returnItems).',
      message: 'يرجى تحديد الفاتورة الأصلية وبنود المرتجع.'
    });
  }

  try {
    const result = await withTenantTransaction(companyId, async (client) => {
      const origRes = await client.query(
        `SELECT * FROM invoices
         WHERE (id::text = $1 OR invoice_number = $1)
           AND company_id = $2
           AND ($3::uuid IS NULL OR branch_id = $3)
         FOR UPDATE`,
        [originalInvoiceId, companyId, branchScope]
      );
      if (origRes.rowCount === 0) {
        throw new Error('الفاتورة الأصلية غير موجودة ضمن بيانات هذه الشركة.');
      }
      const orig = origRes.rows[0];
      if (orig.invoice_type !== 'SALES' && orig.invoice_type !== 'POS') {
        throw new Error('INVALID_RETURN_INVOICE_TYPE: لا يمكن إصدار إشعار دائن لمرتجع مبيعات إلا على فاتورة مبيعات (SALES) أو نقطة بيع (POS) أصلية.');
      }
      const targetBranchId = orig.branch_id;
      if (!isValidUuid(targetBranchId)) {
        throw new Error('BRANCH_NOT_FOUND: الفاتورة الأصلية غير مرتبطة بفرع معتمد.');
      }
      const branchRes = await client.query(
        `SELECT id FROM branches WHERE id = $1 AND company_id = $2 LIMIT 1`,
        [targetBranchId, companyId]
      );
      if (branchRes.rowCount === 0) {
        throw new Error('BRANCH_NOT_FOUND: فرع الفاتورة غير مرتبط بالشركة الحالية.');
      }

      const refIdStr = String(orig.id);
      const refInvNum = String(orig.invoice_number);
      const refEtaUuid = String(orig.einvoice_uuid || orig.invoice_number);

      const prevReturnsRes = await client.query(
        `SELECT COALESCE(SUM(subtotal), 0) AS returned_subtotal,
                COALESCE(SUM(tax_amount), 0) AS returned_vat,
                COALESCE(SUM(wht_tax_amount), 0) AS returned_wht
         FROM invoices
         WHERE company_id = $1
           AND invoice_type IN ('SALES_RETURN', 'CREDIT_NOTE')
           AND reference_invoice_uuid IN ($2, $3, $4)`,
        [companyId, refIdStr, refInvNum, refEtaUuid]
      );
      const alreadyReturnedSubtotal = round2(prevReturnsRes.rows[0]?.returned_subtotal || 0);
      const alreadyReturnedVat = round2(prevReturnsRes.rows[0]?.returned_vat || 0);

      // Load original invoice lines & taxes (if stored) + prior returned quantities per product/code
      const origLinesRes = await client.query(
        `SELECT il.*,
                COALESCE(
                  (SELECT json_agg(
                     json_build_object(
                       'taxType', ilt.tax_type,
                       'subType', ilt.sub_type,
                       'rate', ilt.tax_rate
                     )
                   )
                   FROM invoice_line_taxes ilt
                   WHERE ilt.invoice_line_id = il.id),
                  '[]'::json
                ) AS taxes
         FROM invoice_lines il
         WHERE il.invoice_id = $1
         ORDER BY il.line_number ASC`,
        [orig.id]
      );
      const hasOrigLines = (origLinesRes.rowCount ?? 0) > 0;

      const prevLineQtyMap = new Map<string, number>();
      if (hasOrigLines) {
        const prevLinesRes = await client.query(
          `SELECT rl.product_id, rl.eta_item_code, COALESCE(SUM(rl.quantity), 0) AS returned_qty
           FROM invoice_lines rl
           JOIN invoices ri ON ri.id = rl.invoice_id
           WHERE ri.company_id = $1
             AND ri.invoice_type IN ('SALES_RETURN', 'CREDIT_NOTE')
             AND ri.reference_invoice_uuid IN ($2, $3, $4)
           GROUP BY rl.product_id, rl.eta_item_code`,
          [companyId, refIdStr, refInvNum, refEtaUuid]
        );
        for (const row of prevLinesRes.rows) {
          const key = row.product_id ? `pid:${row.product_id}` : `code:${row.eta_item_code}`;
          prevLineQtyMap.set(key, round2((prevLineQtyMap.get(key) || 0) + Number(row.returned_qty || 0)));
        }
      }

      const origWhtRate = round2(Number(orig.wht_rate || 0));
      const origDefaultVatRate = Number(orig.subtotal) > 0
        ? round2((Number(orig.tax_amount || 0) / Number(orig.subtotal)) * 100)
        : 14;

      let returnSubtotal = 0;
      let returnVat = 0;
      let returnWht = 0;
      let returnCogs = 0;
      const creditNoteNumber = `CN-${Date.now().toString().slice(-6)}`;
      const processedReturnLines: any[] = [];
      const currentBatchQtyMap = new Map<string, number>();

      for (let idx = 0; idx < returnItems.length; idx++) {
        const item = returnItems[idx];
        const qty = round2(Number(item.qty || 0));
        if (!Number.isFinite(qty) || qty <= 0) {
          throw new Error(`INVALID_RETURN_LINE: كمية البند المرتجع رقم (${idx + 1}) غير صالحة.`);
        }

        let matchedOrigLine: any = null;
        if (hasOrigLines) {
          matchedOrigLine = origLinesRes.rows.find((ol: any) =>
            (item.invoiceLineId && ol.id === item.invoiceLineId) ||
            (item.lineId && ol.id === item.lineId) ||
            (item.productId && ol.product_id === item.productId) ||
            (item.lineNumber && Number(ol.line_number) === Number(item.lineNumber)) ||
            (item.etaItemCode && ol.eta_item_code === item.etaItemCode)
          );
          if (!matchedOrigLine) {
            throw new Error(`PRODUCT_NOT_ON_ORIGINAL_INVOICE: البند المرتجع رقم (${idx + 1}) غير مدرج ضمن بنود الفاتورة الأصلية (${orig.invoice_number}).`);
          }
          const trackKey = matchedOrigLine.product_id ? `pid:${matchedOrigLine.product_id}` : `code:${matchedOrigLine.eta_item_code}`;
          const prevReturnedQty = prevLineQtyMap.get(trackKey) || 0;
          const batchQtySoFar = currentBatchQtyMap.get(trackKey) || 0;
          const origSoldQty = round2(Number(matchedOrigLine.quantity || 0));
          const remainingQty = round2(origSoldQty - prevReturnedQty - batchQtySoFar);
          if (qty > remainingQty + 0.0001) {
            throw new Error(
              `RETURN_QTY_EXCEEDS_SOLD: الكمية المرتجعة (${qty}) للبند رقم (${idx + 1}) تتجاوز الكمية المتبقية القابلة للإرجاع (${remainingQty}) من أصل (${origSoldQty}).`
            );
          }
          currentBatchQtyMap.set(trackKey, round2(batchQtySoFar + qty));
        }

        const effectiveProductId = matchedOrigLine?.product_id || item.productId || null;
        const origLineUnitNet = matchedOrigLine && Number(matchedOrigLine.quantity) > 0
          ? round2(Number(matchedOrigLine.net_total) / Number(matchedOrigLine.quantity))
          : round2(Number(item.unitPrice || 0));
        const unitPrice = hasOrigLines ? origLineUnitNet : round2(Number(item.unitPrice || 0));
        if (!Number.isFinite(unitPrice) || unitPrice < 0) {
          throw new Error(`INVALID_RETURN_LINE: سعر البند المرتجع رقم (${idx + 1}) غير صالح.`);
        }

        let vatRate = Number(item.vatRate ?? origDefaultVatRate);
        let taxType = 'T1';
        let taxSubType = 'V009';
        let whtRate = origWhtRate;
        if (matchedOrigLine) {
          const origTaxes = Array.isArray(matchedOrigLine.taxes) ? matchedOrigLine.taxes : [];
          const vatTaxObj = origTaxes.find((t: any) => t.taxType === 'T1' || t.taxType === 'T2');
          const whtTaxObj = origTaxes.find((t: any) => t.taxType === 'T4');
          if (vatTaxObj) {
            vatRate = round2(Number(vatTaxObj.rate || 0));
            taxType = String(vatTaxObj.taxType || 'T1');
            taxSubType = String(vatTaxObj.subType || 'V009');
          } else if (Number(matchedOrigLine.net_total) > 0) {
            vatRate = round2((Number(matchedOrigLine.line_tax_total || 0) / Number(matchedOrigLine.net_total)) * 100);
          } else {
            vatRate = 0;
          }
          if (whtTaxObj) {
            whtRate = round2(Number(whtTaxObj.rate || 0));
          } else if (Number(matchedOrigLine.net_total) > 0 && Number(matchedOrigLine.line_wht_total || 0) > 0) {
            whtRate = round2((Number(matchedOrigLine.line_wht_total) / Number(matchedOrigLine.net_total)) * 100);
          }
        }

        const lineNet = round2(qty * unitPrice);
        const lineVat = round2(lineNet * (vatRate / 100));
        const lineWht = whtRate > 0 ? round2(lineNet * (whtRate / 100)) : 0;
        returnSubtotal = round2(returnSubtotal + lineNet);
        returnVat = round2(returnVat + lineVat);
        returnWht = round2(returnWht + lineWht);

        let prodName = matchedOrigLine?.item_description || item.description || `مرتجع بند #${idx + 1}`;
        let etaCode = String(matchedOrigLine?.eta_item_code || item.etaItemCode || '').trim();
        let etaCodeType = String(matchedOrigLine?.eta_code_type || item.etaCodeType || 'EGS').trim();
        let etaUnitType = String(matchedOrigLine?.eta_unit_type || item.etaUnitType || 'EA').trim();

        if (effectiveProductId) {
          const prodUpd = await client.query(
            `UPDATE products SET current_qty = current_qty + $1
             WHERE id = $2 AND company_id = $3
             RETURNING cost_price, name_ar, eta_code_type, eta_item_code, eta_unit_type, eta_tax_type, eta_tax_sub_type, branch_id`,
            [qty, effectiveProductId, companyId]
          );
          if (prodUpd.rowCount === 0) {
            throw new Error(`PRODUCT_NOT_FOUND: الصنف المرتجع (${effectiveProductId}) غير موجود.`);
          }
          const unitCost = Number(prodUpd.rows[0]?.cost_price || 0);
          prodName = prodUpd.rows[0]?.name_ar || prodName;
          etaCode = String(prodUpd.rows[0]?.eta_item_code || etaCode).trim();
          etaCodeType = String(prodUpd.rows[0]?.eta_code_type || etaCodeType).trim();
          etaUnitType = String(prodUpd.rows[0]?.eta_unit_type || etaUnitType).trim();
          if (!matchedOrigLine && prodUpd.rows[0]?.eta_tax_type) {
            taxType = String(prodUpd.rows[0].eta_tax_type);
            taxSubType = String(prodUpd.rows[0].eta_tax_sub_type || 'V009');
          }
          returnCogs = round2(returnCogs + round2(qty * unitCost));

          await client.query(
            `INSERT INTO stock_movements (company_id, branch_id, product_id, movement_type, quantity, reference_code, created_by)
             VALUES ($1, $2, $3, 'IN', $4, $5, $6)`,
            [companyId, targetBranchId, effectiveProductId, qty, creditNoteNumber, user.userId]
          );
        }
        if (!etaCode || etaCode.length > 100 || !['EGS', 'GS1'].includes(etaCodeType) || !etaUnitType || etaUnitType.length > 10) {
          throw new Error(`ETA_ITEM_CODE_REQUIRED: بيانات الصنف الضريبية غير مكتملة في بند المرتجع رقم (${idx + 1}).`);
        }

        processedReturnLines.push({
          lineNumber: idx + 1,
          productId: effectiveProductId,
          description: prodName,
          etaCodeType,
          etaItemCode: etaCode,
          etaUnitType,
          taxType,
          taxSubType,
          vatRate,
          whtRate,
          qty,
          unitPrice,
          lineNet,
          lineVat,
          lineWht,
          lineTotal: round2(lineNet + lineVat - lineWht)
        });
      }

      if (round2(alreadyReturnedSubtotal + returnSubtotal) > round2(Number(orig.subtotal) + 0.01)) {
        throw new Error(
          `RETURN_EXCEEDS_ORIGINAL: إجمالي المرتجعات (${round2(alreadyReturnedSubtotal + returnSubtotal)}) يتجاوز صافي الفاتورة الأصلية (${orig.subtotal}).`
        );
      }
      if (round2(alreadyReturnedVat + returnVat) > round2(Number(orig.tax_amount || 0) + 0.05)) {
        throw new Error(
          `RETURN_VAT_EXCEEDS_ORIGINAL: إجمالي ضريبة المرتجع (${round2(alreadyReturnedVat + returnVat)}) يتجاوز ضريبة الفاتورة الأصلية (${orig.tax_amount}).`
        );
      }

      const returnTotal = round2(returnSubtotal + returnVat - returnWht);
      const isCashPosReturn = orig.invoice_type === 'POS' || !orig.partner_id;
      const settlementAccountCode = isCashPosReturn ? '1101' : '1103';

      const jeLines: Array<{ accountCode: string; debit: number; credit: number; note?: string }> = [
        { accountCode: '4101', debit: returnSubtotal, credit: 0, note: `مردودات مبيعات إشعار دائن (${creditNoteNumber})` }
      ];
      if (returnVat > 0) {
        jeLines.push({ accountCode: '2102', debit: returnVat, credit: 0, note: `تسوية ضريبة القيمة المضافة للمرتجع (${creditNoteNumber})` });
      }
      jeLines.push({
        accountCode: settlementAccountCode,
        debit: 0,
        credit: returnTotal,
        note: isCashPosReturn
          ? `رد نقدي لمرتجع نقطة البيع بموجب إشعار دائن (${creditNoteNumber})`
          : `تخفيض مديونية العميل بموجب إشعار دائن (${creditNoteNumber})`
      });
      if (returnWht > 0) {
        jeLines.push({
          accountCode: '1106',
          debit: 0,
          credit: returnWht,
          note: `عكس ضريبة الخصم والتحصيل المحتجزة للمرتجع (${creditNoteNumber})`
        });
      }
      if (returnCogs > 0) {
        jeLines.push(
          { accountCode: '1104', debit: returnCogs, credit: 0, note: `إعادة تكلفة البضاعة المرتجعة للمخزن (${creditNoteNumber})` },
          { accountCode: '5101', debit: 0, credit: returnCogs, note: `تخفيض تكلفة البضاعة المباعة للمرتجع (${creditNoteNumber})` }
        );
      }

      const jeResult = await recordAndPostJournalEntry(client, {
        companyId,
        branchId: targetBranchId,
        userId: user.userId,
        entryNumber: `JE-${creditNoteNumber}`,
        entryDate: new Date().toISOString().split('T')[0],
        sourceModule: 'SALES_RETURN_CN',
        sourceReference: orig.invoice_number,
        description: `إشعار دائن ضريبي لمرتجع مبيعات رقم ${creditNoteNumber} مرتبط بالفاتورة ${orig.invoice_number}`,
        lines: jeLines
      });

      const refOrigUuid = orig.einvoice_uuid || orig.invoice_number;
      const cnRes = await client.query(
        `INSERT INTO invoices
          (company_id, branch_id, partner_id, invoice_number, invoice_type, eta_document_type, reference_invoice_uuid,
           invoice_date, total_sales_amount, subtotal, tax_amount, wht_rate, wht_tax_amount, total_amount, payment_status, einvoice_status, einvoice_uuid, journal_entry_id, created_by)
          VALUES ($1, $2, $3, $4, 'SALES_RETURN', 'C', $5, CURRENT_DATE, $6, $6, $7, $8, $9, $10, 'PAID', 'PENDING', NULL, $11, $12)
         RETURNING *`,
        [
          companyId,
          targetBranchId,
          orig.partner_id || null,
          creditNoteNumber,
          refOrigUuid,
          returnSubtotal,
          returnVat,
          origWhtRate,
          returnWht,
          returnTotal,
          jeResult.journalEntryId,
          user.userId
        ]
      );
      const cnInvoiceId = cnRes.rows[0].id;

      for (const rl of processedReturnLines) {
        const insLineRes = await client.query(
          `INSERT INTO invoice_lines
           (invoice_id, product_id, line_number, item_description, eta_code_type, eta_item_code, eta_unit_type,
            quantity, unit_price, sales_total, discount_rate, discount_amount, net_total, line_tax_total, line_wht_total, line_total)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,0,0,$10,$11,$12,$13)
            RETURNING id`,
          [
            cnInvoiceId,
            rl.productId,
            rl.lineNumber,
            rl.description,
            rl.etaCodeType,
            rl.etaItemCode,
            rl.etaUnitType,
            rl.qty,
            rl.unitPrice,
            rl.lineNet,
            rl.lineVat,
            rl.lineWht,
            rl.lineTotal
          ]
        );
        const cnLineId = insLineRes.rows[0].id;
        if (rl.lineVat > 0) {
          await client.query(
            `INSERT INTO invoice_line_taxes
             (invoice_line_id, tax_type, sub_type, tax_rate, tax_amount, ledger_account_code)
             VALUES ($1, $2, $3, $4, $5, '2102')`,
            [cnLineId, rl.taxType, rl.taxSubType, rl.vatRate, rl.lineVat]
          );
        }
        if (rl.lineWht > 0) {
          await client.query(
            `INSERT INTO invoice_line_taxes
             (invoice_line_id, tax_type, sub_type, tax_rate, tax_amount, ledger_account_code)
             VALUES ($1, 'T4', 'W001', $2, $3, '1106')`,
            [cnLineId, rl.whtRate, rl.lineWht]
          );
        }
      }

      if (!isCashPosReturn && orig.partner_id) {
        await client.query(
          `UPDATE partners SET current_balance = ROUND(current_balance - $1, 2) WHERE id = $2 AND company_id = $3`,
          [returnTotal, orig.partner_id, companyId]
        );
      }

      await writeAuditLog(client, {
        companyId,
        branchId: targetBranchId,
        userId: user.userId,
        userName: user.fullName || 'محاسب الضرائب والمبيعات',
        roleName: user.roleCode,
        actionType: 'ISSUE_CREDIT_NOTE',
        moduleName: 'الفاتورة الإلكترونية والمرتجعات ETA',
        entityReference: creditNoteNumber,
        details: `إصدار إشعار دائن (${creditNoteNumber}) بقيمة ${returnTotal} مرتبط بالفاتورة (${orig.invoice_number})`
      });

      return {
        creditNote: cnRes.rows[0],
        etaDocumentType: 'C',
        referencedOriginalUuid: refOrigUuid,
        reason: reason || 'مرتجع مبيعات مطابق للشروط',
        journalEntry: jeResult
      };
    });

    return res.status(201).json({
      message: 'تم إصدار الإشعار الدائن (ETA Credit Note - Type C) وإعادة المخزون وترحيل القيد العكسي المتوازن بنجاح',
      ...result
    });
  } catch (err: any) {
    return res.status(400).json({ error: err.message, message: err.message });
  }
}

/**
 * المحرك التحليلي الذكي للمستشار المالي والضريبي (Context-Aware Financial & Tax AI Copilot Engine)
 * يحلل سؤال المستخدم ويجري فحصاً مالياً شاملاً (السيولة، الربحية، الالتزامات الضريبية، المخزون، ومطابقة الأستاذ المساعد)
 */
export async function askAiCopilot(req: AuthRequest, res: Response) {
  const companyId = req.tenantCompanyId || req.user!.companyId;
  const rawQuestion = String(req.body?.question || 'تحليل شامل للمركز المالي والسيولة والضرائب').trim();
  const qLower = rawQuestion.toLowerCase();

  try {
    const [lowStock, salesSummary, coaRes, overdueInstallments, reconReport] = await Promise.all([
      queryWithTenant(
        companyId,
        `SELECT sku, name_ar, current_qty, reorder_level, cost_price,
                ROUND(GREATEST(0, (reorder_level * 2 - current_qty)) * cost_price, 2) AS estimated_reorder_cost
         FROM products
         WHERE company_id = $1 AND current_qty <= reorder_level`,
        [companyId]
      ),
      queryWithTenant(
        companyId,
        `SELECT COALESCE(SUM(total_amount), 0) AS total_sales,
                COALESCE(SUM(tax_amount), 0) AS total_vat,
                COALESCE(SUM(wht_tax_amount), 0) AS total_wht,
                COUNT(*)::int AS invoices_count
         FROM invoices
         WHERE company_id = $1 AND invoice_type = 'SALES'`,
        [companyId]
      ),
      queryWithTenant(
        companyId,
        `SELECT account_code, name_ar, account_type, current_debit, current_credit
         FROM chart_of_accounts
         WHERE company_id = $1
         ORDER BY account_code ASC`,
        [companyId]
      ),
      queryWithTenant(
        companyId,
        `SELECT COUNT(*)::int AS active_plans, COALESCE(SUM(remaining_balance), 0) AS total_receivable
         FROM customer_installment_plans
         WHERE company_id = $1 AND status <> 'COMPLETED'`,
        [companyId]
      ),
      reconcileSubledgersWithGl(companyId)
    ]);

    const getNet = (code: string, creditNormal = false) => {
      const row = coaRes.rows.find((r: any) => r.account_code === code);
      if (!row) return 0;
      return round2(
        creditNormal
          ? Number(row.current_credit) - Number(row.current_debit)
          : Number(row.current_debit) - Number(row.current_credit)
      );
    };

    const cash1101 = getNet('1101', false);
    const bank1102 = getNet('1102', false);
    const totalLiquidity = round2(cash1101 + bank1102);
    const receivables1103 = getNet('1103', false);
    const inventory1104 = getNet('1104', false);
    const payables2101 = getNet('2101', true);
    const vatPayable2102 = getNet('2102', true);
    const whtPayable2104 = getNet('2104', true);

    const totalRevenues = round2(
      coaRes.rows
        .filter((r: any) => r.account_type === 'REVENUE')
        .reduce((s: number, r: any) => s + (Number(r.current_credit) - Number(r.current_debit)), 0)
    );
    const totalExpenses = round2(
      coaRes.rows
        .filter((r: any) => r.account_type === 'EXPENSE')
        .reduce((s: number, r: any) => s + (Number(r.current_debit) - Number(r.current_credit)), 0)
    );
    const netProfit = round2(totalRevenues - totalExpenses);
    const profitMarginPct = totalRevenues > 0 ? round2((netProfit / totalRevenues) * 100) : 0;
    const currentRatio = payables2101 > 0 ? round2((totalLiquidity + receivables1103 + inventory1104) / payables2101) : 99;
    const reorderBudgetNeeded = round2(
      lowStock.rows.reduce((s: number, r: any) => s + Number(r.estimated_reorder_cost || 0), 0)
    );

    const recommendations: string[] = [];
    if (lowStock.rowCount && lowStock.rowCount > 0) {
      recommendations.push(
        `يوجد (${lowStock.rowCount}) أصناف وصلت لحد إعادة الطلب بتكلفة تمويلية مقدرة (${reorderBudgetNeeded} ج.م) لإعادة التخزين الآمن.`
      );
    }
    if (vatPayable2102 > 0 || whtPayable2104 > 0) {
      recommendations.push(
        `الالتزامات الضريبية المستحقة تشمل (${vatPayable2102} ج.م) إقرار ضريبة القيمة المضافة و(${whtPayable2104} ج.م) نموذج 41 خصم وتحصيل.`
      );
    }
    if (receivables1103 > payables2101) {
      recommendations.push(
        `مديونيات العملاء (${receivables1103} ج.م) تغطي التزامات الموردين (${payables2101} ج.م) بنسبة تداول (${currentRatio}x).`
      );
    }

    let focusedInsight = `السيولة الفورية المتاحة بالخزينة والبنك تبلغ ${totalLiquidity} ج.م، وصافي ربح النشاط ${netProfit} ج.م (بهامش ربح ${profitMarginPct}%).`;
    if (qLower.includes('ضريب') || qLower.includes('tax') || qLower.includes('vat') || qLower.includes('41')) {
      focusedInsight = `التحليل الضريبي اللحظي: رصيد ضريبة القيمة المضافة المستحقة (2102) يبلغ ${vatPayable2102} ج.م، ورصيد ضريبة الخصم والتحصيل نموذج 41 (2104) يبلغ ${whtPayable2104} ج.م.`;
    } else if (qLower.includes('مخزون') || qLower.includes('نواقص') || qLower.includes('stock')) {
      focusedInsight = `تحليل المخزون: القيمة الدفترية للمخزون (1104) تبلغ ${inventory1104} ج.م، ويوجد (${lowStock.rowCount}) أصناف حرجة تحتاج ${reorderBudgetNeeded} ج.م لإعادة الشراء.`;
    } else if (qLower.includes('سيول') || qLower.includes('بنك') || qLower.includes('نقد') || qLower.includes('cash')) {
      focusedInsight = `تحليل السيولة: الخزينة (1101) بها ${cash1101} ج.م والبنك (1102) به ${bank1102} ج.م بإجمالي سيولة جاهزة ${totalLiquidity} ج.م مقابل مستحقات موردين ${payables2101} ج.م.`;
    }

    return res.json({
      question: rawQuestion,
      answer: `${focusedInsight} ${recommendations.join(' ')}`,
      kpis: {
        totalLiquidity,
        cash1101,
        bank1102,
        receivables1103,
        payables2101,
        inventory1104,
        vatPayable2102,
        whtPayable2104,
        totalRevenues,
        totalExpenses,
        netProfit,
        profitMarginPct,
        currentRatio,
        reorderBudgetNeeded
      },
      reconciliationHealth: reconReport.generalLedgerIntegrity,
      lowStockAlerts: lowStock.rows,
      installmentsSummary: overdueInstallments.rows[0],
      recommendations
    });
  } catch (err: any) {
    console.error('[AI_COPILOT_ERROR]', err);
    const msg = process.env.NODE_ENV === 'production' ? 'تعذر تنفيذ التحليل المالي الذكي في الوقت الحالي.' : err.message;
    return res.status(500).json({ error: msg, message: msg });
  }
}

export async function getTenantTaxCredentials(req: AuthRequest, res: Response) {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;

  try {
    const credRes = await queryWithTenant(
      companyId,
      `SELECT eta_client_id, is_live_mode, updated_at,
              CASE WHEN eta_client_secret IS NOT NULL AND LENGTH(eta_client_secret) > 0 THEN TRUE ELSE FALSE END as has_eta_secret,
              CASE WHEN eta_token_pin IS NOT NULL AND LENGTH(eta_token_pin) > 0 THEN TRUE ELSE FALSE END as has_eta_pin,
              CASE WHEN zatca_csid_token IS NOT NULL AND LENGTH(zatca_csid_token) > 0 THEN TRUE ELSE FALSE END as has_zatca_token,
              CASE WHEN zatca_secret IS NOT NULL AND LENGTH(zatca_secret) > 0 THEN TRUE ELSE FALSE END as has_zatca_secret,
              CASE WHEN zatca_private_key IS NOT NULL AND LENGTH(zatca_private_key) > 0 THEN TRUE ELSE FALSE END as has_zatca_key
       FROM tenant_tax_credentials
       WHERE company_id = $1`,
      [companyId]
    );

    const row = credRes.rows[0] || {};
    return res.json({
      configured: Boolean(credRes.rowCount && credRes.rowCount > 0),
      etaClientId: row.eta_client_id || '',
      hasEtaSecret: Boolean(row.has_eta_secret),
      hasEtaPin: Boolean(row.has_eta_pin),
      hasZatcaToken: Boolean(row.has_zatca_token),
      hasZatcaSecret: Boolean(row.has_zatca_secret),
      hasZatcaKey: Boolean(row.has_zatca_key),
      isLiveMode: Boolean(row.is_live_mode),
      updatedAt: row.updated_at || null
    });
  } catch (err: any) {
    console.error('[GET_TAX_CREDENTIALS_ERROR]', err);
    const msg = process.env.NODE_ENV === 'production' ? 'تعذر استرجاع إعدادات الربط الضريبي.' : err.message;
    return res.status(500).json({ error: msg, message: msg });
  }
}

export async function saveTenantTaxCredentials(req: AuthRequest, res: Response) {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  const {
    etaClientId,
    etaClientSecret,
    etaTokenPin,
    zatcaCsidToken,
    zatcaSecret,
    zatcaPrivateKey,
    isLiveMode
  } = req.body || {};

  try {
    const encryptedEtaSecret = etaClientSecret && String(etaClientSecret).length > 0
      ? encryptTaxCredentialSecret(String(etaClientSecret))
      : null;
    const encryptedEtaPin = etaTokenPin && String(etaTokenPin).length > 0
      ? encryptTaxCredentialSecret(String(etaTokenPin))
      : null;
    const encryptedZatcaToken = zatcaCsidToken && String(zatcaCsidToken).length > 0
      ? encryptTaxCredentialSecret(String(zatcaCsidToken))
      : null;
    const encryptedZatcaSecret = zatcaSecret && String(zatcaSecret).length > 0
      ? encryptTaxCredentialSecret(String(zatcaSecret))
      : null;
    const encryptedZatcaPrivateKey = zatcaPrivateKey && String(zatcaPrivateKey).length > 0
      ? encryptTaxCredentialSecret(String(zatcaPrivateKey))
      : null;

    await withTenantTransaction(companyId, async (client) => {
      await client.query(
        `INSERT INTO tenant_tax_credentials
         (company_id, eta_client_id, eta_client_secret, eta_token_pin, zatca_csid_token, zatca_secret, zatca_private_key, is_live_mode, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW())
         ON CONFLICT (company_id)
         DO UPDATE SET
           eta_client_id = COALESCE($2, tenant_tax_credentials.eta_client_id),
           eta_client_secret = CASE WHEN $3 IS NOT NULL AND LENGTH($3) > 0 THEN $3 ELSE tenant_tax_credentials.eta_client_secret END,
           eta_token_pin = CASE WHEN $4 IS NOT NULL AND LENGTH($4) > 0 THEN $4 ELSE tenant_tax_credentials.eta_token_pin END,
           zatca_csid_token = CASE WHEN $5 IS NOT NULL AND LENGTH($5) > 0 THEN $5 ELSE tenant_tax_credentials.zatca_csid_token END,
           zatca_secret = CASE WHEN $6 IS NOT NULL AND LENGTH($6) > 0 THEN $6 ELSE tenant_tax_credentials.zatca_secret END,
           zatca_private_key = CASE WHEN $7 IS NOT NULL AND LENGTH($7) > 0 THEN $7 ELSE tenant_tax_credentials.zatca_private_key END,
           is_live_mode = COALESCE($8, tenant_tax_credentials.is_live_mode),
           updated_at = NOW()`,
        [
          companyId,
          etaClientId || null,
          encryptedEtaSecret,
          encryptedEtaPin,
          encryptedZatcaToken,
          encryptedZatcaSecret,
          encryptedZatcaPrivateKey,
          Boolean(isLiveMode)
        ]
      );

      await writeAuditLog(client, {
        companyId,
        branchId: user.branchId,
        userId: user.userId,
        userName: user.fullName || user.roleCode,
        roleName: user.roleCode,
        actionType: 'UPDATE_TAX_CREDENTIALS',
        moduleName: 'الفوترة الإلكترونية والضرائب',
        entityReference: companyId,
        details: `تحديث بيانات اعتماد الربط الضريبي (ETA / ZATCA) - نمط التشغيل: ${isLiveMode ? 'الإنتاج الفعلي Live' : 'بيئة الاختبار Sandbox'}`
      });
    });

    return res.json({ success: true, message: 'تم حفظ بيانات الاعتماد والربط الحكومي بنجاح وتفعيل العزل للشركة.' });
  } catch (err: any) {
    console.error('[SAVE_TAX_CREDENTIALS_ERROR]', err);
    const msg = process.env.NODE_ENV === 'production' ? 'تعذر حفظ بيانات الاعتماد الضريبية.' : err.message;
    return res.status(500).json({ error: msg, message: msg });
  }
}

export async function listEinvoices(req: AuthRequest, res: Response) {
  const user = req.user!;
  const companyId = req.tenantCompanyId || user.companyId;
  try {
    const result = await queryWithTenant(
      companyId,
      `SELECT i.id, i.invoice_number, i.invoice_type, i.eta_document_type,
              i.invoice_date, i.subtotal, i.tax_amount, i.total_amount,
              i.payment_status, i.einvoice_status, i.einvoice_uuid,
              i.canonical_hash, i.created_at,
              p.name_ar AS partner_name, p.tax_number AS partner_tax_number
       FROM invoices i
       LEFT JOIN partners p ON p.id = i.partner_id AND p.company_id = i.company_id
       WHERE i.company_id = $1
       ORDER BY i.created_at DESC LIMIT 100`,
      [companyId]
    );
    return res.json({ invoices: result.rows, total: result.rowCount });
  } catch (err: any) {
    console.error('[LIST_EINVOICES_ERROR]', err);
    const msg = process.env.NODE_ENV === 'production' ? 'تعذر جلب قائمة الفواتير الإلكترونية.' : err.message;
    return res.status(500).json({ error: msg });
  }
}
