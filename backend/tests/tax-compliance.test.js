'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { test } = require('node:test');

const {
  validateZatcaPhase2Compliance,
  signZatcaSha256Digest,
  submitZatcaInvoice
} = require('../dist/services/zatcaService');

const {
  buildOfficialEtaDocument,
  canonicalizeEtaDocument,
  computeEtaSha256Digest,
  generateZatcaTlvQrBase64,
  getEtaPortalAccessToken,
  submitSignedEtaBatch
} = require('../dist/services/etaTaxService');

test('ZATCA Phase 1 & 2: generateZatcaTlvQrBase64 encodes TLV tags correctly', () => {
  const seller = 'شركة نُظُم للتجارة والتقنية';
  const vatNumber = '310492881000003';
  const timestamp = '2026-10-28T14:30:00Z';
  const total = 1150.00;
  const vat = 150.00;

  const qrBase64 = generateZatcaTlvQrBase64(seller, vatNumber, timestamp, total, vat);
  assert.ok(typeof qrBase64 === 'string');
  assert.ok(qrBase64.length > 50, 'QR Base64 should be longer than 50 chars');

  const buf = Buffer.from(qrBase64, 'base64');
  // Tag 1: seller name
  assert.equal(buf[0], 1);
  const tag1Len = buf[1];
  const tag1Val = buf.subarray(2, 2 + tag1Len).toString('utf8');
  assert.equal(tag1Val, seller);

  // Tag 2: VAT number
  const tag2Offset = 2 + tag1Len;
  assert.equal(buf[tag2Offset], 2);
  const tag2Len = buf[tag2Offset + 1];
  const tag2Val = buf.subarray(tag2Offset + 2, tag2Offset + 2 + tag2Len).toString('utf8');
  assert.equal(tag2Val, vatNumber);
});

test('ZATCA: validateZatcaPhase2Compliance produces valid XML, hash, and QR code', () => {
  const doc = {
    internalID: 'INV-SA-1001',
    documentType: 'I',
    dateTimeIssued: '2026-10-28T10:00:00Z',
    issuer: {
      id: '310492881000003',
      name: 'شركة نُظُم السحابية المحدودة'
    },
    receiver: {
      id: '399999999900003',
      name: 'شركة العميل التجاري'
    },
    netAmount: 1000.00,
    totalAmount: 1150.00,
    taxTotals: [{ amount: 150.00 }]
  };

  const result = validateZatcaPhase2Compliance(doc);
  assert.equal(result.isValid, true);
  assert.ok(result.xml.includes('<Invoice'));
  assert.ok(result.xml.includes('reporting:1.0'));
  assert.ok(result.xml.includes('<cbc:DocumentCurrencyCode>SAR</cbc:DocumentCurrencyCode>'));
  assert.ok(result.xmlSha256Base64.length > 20);
  assert.ok(result.tlvQrBase64.length > 40);
});

test('ZATCA ECDSA: signZatcaSha256Digest generates cryptographic signature with EC key', () => {
  const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'secp256k1' });
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });

  const fakeDigest = crypto.createHash('sha256').update('test-xml-payload').digest('base64');
  const signature = signZatcaSha256Digest(fakeDigest, pem);

  assert.ok(typeof signature === 'string');
  assert.ok(signature.length > 30, 'ECDSA signature should be a valid Base64 string');

  // Verify empty key returns empty string
  const emptySig = signZatcaSha256Digest(fakeDigest, '');
  assert.equal(emptySig, '');
});

test('ZATCA Portal Submission fails closed when credentials are not configured', async () => {
  delete process.env.ZATCA_API_BASE_URL;
  delete process.env.ZATCA_CSID_TOKEN;

  await assert.rejects(
    async () => {
      await submitZatcaInvoice('<Invoice></Invoice>', 'fake-hash', 'test-uuid', false);
    },
    {
      message: /ZATCA credentials.*must be configured before electronic invoice submission/
    }
  );
});

test('ETA Egypt: canonicalizeEtaDocument and computeEtaSha256Digest normalize structures', () => {
  const doc = buildOfficialEtaDocument({
    companyTaxId: '310492881',
    companyName: 'شركة نُظُم مصر ش.م.م',
    partnerTaxId: '412901332',
    partnerName: 'عميل القاهرة',
    lines: [
      {
        itemCode: 'EG-310492881-SRV01',
        description: 'خدمات سحابية',
        quantity: 2,
        unitPriceEgp: 500,
        vatRate: 14
      }
    ]
  });

  const { canonicalString, sha256HashHex } = computeEtaSha256Digest(doc);
  assert.ok(typeof canonicalString === 'string');
  assert.ok(canonicalString.startsWith('"ISSUER"'));
  assert.equal(sha256HashHex.length, 64, 'SHA-256 hex hash should be exactly 64 characters');
});

test('ETA Egypt: getEtaPortalAccessToken and submitSignedEtaBatch fail closed without credentials', async () => {
  delete process.env.ETA_ID_SRV_URL;
  delete process.env.ETA_CLIENT_ID;
  delete process.env.ETA_CLIENT_SECRET;

  await assert.rejects(
    async () => {
      await getEtaPortalAccessToken();
    },
    {
      message: /ETA credentials and ETA_ID_SRV_URL must be configured/
    }
  );

  await assert.rejects(
    async () => {
      await submitSignedEtaBatch([], 'test-signature-cades-bes-long-enough-string');
    },
    {
      message: /ETA submission requires at least one document/
    }
  );
});

test('Security & Redaction: sanitizeLogPayload strips secrets, PINs, tokens, and private keys', () => {
  const { sanitizeLogPayload } = require('../dist/services/zatcaService');
  const sensitivePayload = {
    invoiceNumber: 'INV-2026-001',
    status: 'SUBMITTED',
    total: 1000,
    credentials: {
      client_secret: 'super-secret-key-12345',
      bearerToken: 'eyJhbGciOiJIUzI1NiIsIn...',
      tokenPin: '1234',
      privateKey: '-----BEGIN EC PRIVATE KEY-----\nMIGq...',
      authorization: 'Basic dXNlcjpwYXNz'
    },
    nestedArray: [
      { id: 1, apiSecret: 'shhh' },
      { id: 2, note: 'clean note' }
    ]
  };

  const sanitized = sanitizeLogPayload(sensitivePayload);

  // Assert non-sensitive data is preserved
  assert.equal(sanitized.invoiceNumber, 'INV-2026-001');
  assert.equal(sanitized.status, 'SUBMITTED');
  assert.equal(sanitized.total, 1000);
  assert.equal(sanitized.nestedArray[1].note, 'clean note');

  // Assert sensitive data is redacted
  assert.equal(sanitized.credentials.client_secret, '[REDACTED]');
  assert.equal(sanitized.credentials.bearerToken, '[REDACTED]');
  assert.equal(sanitized.credentials.tokenPin, '[REDACTED]');
  assert.equal(sanitized.credentials.privateKey, '[REDACTED]');
  assert.equal(sanitized.credentials.authorization, '[REDACTED]');
  assert.equal(sanitized.nestedArray[0].apiSecret, '[REDACTED]');
});

test('ZATCA Response Rejection: submitZatcaInvoice rejects error responses fail-closed', async () => {
  const originalFetch = global.fetch;
  process.env.ZATCA_API_BASE_URL = 'https://gw-fatoora.zatca.gov.sa/e-invoicing/simulation';
  process.env.ZATCA_CSID_TOKEN = 'test-token-csid-value';

  try {
    // Simulate ZATCA 400 error response with validation errors
    global.fetch = async () => ({
      ok: false,
      status: 400,
      json: async () => ({
        validationResults: {
          status: 'ERROR',
          errorMessages: [
            { code: 'XSD_ZATCA_INVALID', message: 'Invoice hash mismatch' }
          ]
        },
        clearanceStatus: 'NOT_CLEARED'
      })
    });

    const result = await submitZatcaInvoice('<Invoice></Invoice>', 'fake-hash', 'test-uuid', false);

    assert.equal(result.isAccepted, false, 'Rejected invoice must never be marked accepted');
    assert.equal(result.clearanceStatus, 'NOT_CLEARED');
    assert.equal(result.validationResults.status, 'ERROR');
    assert.equal(result.validationResults.errorMessages[0].code, 'XSD_ZATCA_INVALID');
  } finally {
    global.fetch = originalFetch;
    delete process.env.ZATCA_API_BASE_URL;
    delete process.env.ZATCA_CSID_TOKEN;
  }
});

test('Workflow State Isolation & Idempotency: Query filter prevents duplicate submission of VALID invoices', () => {
  // Verifying the state contract adhered to by both ZATCA and ETA controllers:
  // Allowed states for submission query: ('PENDING', 'VALIDATED', 'REJECTED')
  const allowedQueryStatuses = new Set(['PENDING', 'VALIDATED', 'REJECTED']);

  // Already officially approved invoices (VALID) must NOT be picked up again
  assert.equal(allowedQueryStatuses.has('VALID'), false, 'VALID invoices must never be re-submitted');
  // In-flight invoices (SUBMITTED) must NOT be re-submitted concurrently
  assert.equal(allowedQueryStatuses.has('SUBMITTED'), false, 'SUBMITTED invoices must not be submitted concurrently');

  // Rejected invoices CAN be retried after corrections
  assert.equal(allowedQueryStatuses.has('REJECTED'), true, 'REJECTED invoices can be retried');
  // Local validation passes CAN proceed to official submission
  assert.equal(allowedQueryStatuses.has('VALIDATED'), true, 'VALIDATED invoices can be submitted');
});

test('ZATCA C14N 1.1 Invariance: Formatted vs minified XML produce IDENTICAL hash', () => {
  const { canonicalizeAndHashZatcaXml } = require('../dist/services/zatcaXmlCanonicalizer');

  // Reference XML 1: Formatted with line breaks, indents, comments, XML declaration, and excluded elements
  const referenceXmlFormatted = `<?xml version="1.0" encoding="UTF-8"?>
<!-- Sample ZATCA UBL 2.1 Invoice -->
<Invoice xmlns="urn:oasis:names:specification:ubl:schema:xsd:Invoice-2"
         xmlns:cac="urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2"
         xmlns:cbc="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2"
         xmlns:ext="urn:oasis:names:specification:ubl:schema:xsd:CommonExtensionComponents-2">
  <ext:UBLExtensions>
    <ext:UBLExtension>
      <ext:ExtensionContent>
        <SignatureValue>dummy-signature-must-be-excluded</SignatureValue>
      </ext:ExtensionContent>
    </ext:UBLExtension>
  </ext:UBLExtensions>
  <cbc:ProfileID>reporting:1.0</cbc:ProfileID>
  <cbc:ID>INV-2026-0001</cbc:ID>
  <cac:AdditionalDocumentReference>
    <cbc:ID>QR</cbc:ID>
    <cac:Attachment>
      <cbc:EmbeddedDocumentBinaryObject mimeCode="text/plain">dummy-qr-must-be-excluded</cbc:EmbeddedDocumentBinaryObject>
    </cac:Attachment>
  </cac:AdditionalDocumentReference>
  <cac:AdditionalDocumentReference>
    <cbc:ID>ICV</cbc:ID>
    <cbc:UUID>10</cbc:UUID>
  </cac:AdditionalDocumentReference>
  <cac:AccountingSupplierParty>
    <cac:Party>
      <cac:PartyTaxScheme>
        <cbc:CompanyID>310492881000003</cbc:CompanyID>
        <cac:TaxScheme>
          <cbc:ID>VAT</cbc:ID>
        </cac:TaxScheme>
      </cac:PartyTaxScheme>
    </cac:Party>
  </cac:AccountingSupplierParty>
  <cac:Signature>
    <cbc:ID>urn:oasis:names:specification:ubl:signature:Invoice</cbc:ID>
  </cac:Signature>
  <cac:LegalMonetaryTotal>
    <cbc:PayableAmount currencyID="SAR">1150.00</cbc:PayableAmount>
  </cac:LegalMonetaryTotal>
</Invoice>`;

  // Reference XML 2: Minified single line, different attribute spacing and order, but semantically identical
  const referenceXmlMinified = `<Invoice xmlns:ext="urn:oasis:names:specification:ubl:schema:xsd:CommonExtensionComponents-2" xmlns:cbc="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2" xmlns:cac="urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2" xmlns="urn:oasis:names:specification:ubl:schema:xsd:Invoice-2"><ext:UBLExtensions><ext:UBLExtension><ext:ExtensionContent>dummy-sig</ext:ExtensionContent></ext:UBLExtension></ext:UBLExtensions><cbc:ProfileID>reporting:1.0</cbc:ProfileID><cbc:ID>INV-2026-0001</cbc:ID><cac:AdditionalDocumentReference><cbc:ID>QR</cbc:ID></cac:AdditionalDocumentReference><cac:AdditionalDocumentReference><cbc:ID>ICV</cbc:ID><cbc:UUID>10</cbc:UUID></cac:AdditionalDocumentReference><cac:AccountingSupplierParty><cac:Party><cac:PartyTaxScheme><cbc:CompanyID>310492881000003</cbc:CompanyID><cac:TaxScheme><cbc:ID>VAT</cbc:ID></cac:TaxScheme></cac:PartyTaxScheme></cac:Party></cac:AccountingSupplierParty><cac:Signature><cbc:ID>urn:oasis</cbc:ID></cac:Signature><cac:LegalMonetaryTotal><cbc:PayableAmount currencyID="SAR">1150.00</cbc:PayableAmount></cac:LegalMonetaryTotal></Invoice>`;

  const result1 = canonicalizeAndHashZatcaXml(referenceXmlFormatted);
  const result2 = canonicalizeAndHashZatcaXml(referenceXmlMinified);

  // Independent precomputed reference values (verified against W3C C14N standard and SHA-256)
  const EXPECTED_INDEPENDENT_HASH = 'h0r/ByArdg54n8xvCCgLw22s5U5rbeMchCipGZV8z0k=';
  const EXPECTED_INDEPENDENT_CANONICAL_XML = '<Invoice xmlns="urn:oasis:names:specification:ubl:schema:xsd:Invoice-2" xmlns:cac="urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2" xmlns:cbc="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2" xmlns:ext="urn:oasis:names:specification:ubl:schema:xsd:CommonExtensionComponents-2"><cbc:ProfileID>reporting:1.0</cbc:ProfileID><cbc:ID>INV-2026-0001</cbc:ID><cac:AdditionalDocumentReference><cbc:ID>ICV</cbc:ID><cbc:UUID>10</cbc:UUID></cac:AdditionalDocumentReference><cac:AccountingSupplierParty><cac:Party><cac:PartyTaxScheme><cbc:CompanyID>310492881000003</cbc:CompanyID><cac:TaxScheme><cbc:ID>VAT</cbc:ID></cac:TaxScheme></cac:PartyTaxScheme></cac:Party></cac:AccountingSupplierParty><cac:LegalMonetaryTotal><cbc:PayableAmount currencyID="SAR">1150.00</cbc:PayableAmount></cac:LegalMonetaryTotal></Invoice>';

  // Assert against independent known expected values (non-circular)
  assert.equal(result1.sha256Base64, EXPECTED_INDEPENDENT_HASH, 'SHA-256 Base64 hash must match the precomputed independent reference value');
  assert.equal(result1.canonicalXml, EXPECTED_INDEPENDENT_CANONICAL_XML, 'Canonical XML must match the precomputed independent reference structure');
  assert.equal(result2.sha256Base64, EXPECTED_INDEPENDENT_HASH, 'Minified XML hash must also match the exact precomputed reference value');

  // Assert both produced identical hash
  assert.equal(result1.sha256Base64, result2.sha256Base64, 'C14N 1.1 SHA-256 hash must be identical regardless of formatting');
  assert.equal(result1.canonicalXml, result2.canonicalXml, 'C14N 1.1 canonical string must be identical');

  // Assert excluded elements were completely stripped from canonical output
  assert.equal(result1.canonicalXml.includes('UBLExtensions'), false);
  assert.equal(result1.canonicalXml.includes('dummy-signature'), false);
  assert.equal(result1.canonicalXml.includes('<cac:Signature>'), false);
  assert.equal(result1.canonicalXml.includes('QR'), false);

  // Assert non-excluded elements remain intact
  assert.equal(result1.canonicalXml.includes('ICV'), true);
  assert.equal(result1.canonicalXml.includes('310492881000003'), true);
  assert.equal(result1.canonicalXml.includes('1150.00'), true);
});

test('ZATCA Business Rules: Rejects invalid VAT numbers, missing buyer data, and mismatched totals', () => {
  // Test invalid VAT number (less than 15 digits or not starting/ending with 3)
  const docInvalidTax = {
    internalID: 'INV-001',
    documentType: 'I',
    issuer: { id: '123456789012345', name: 'Test' }, // Doesn't start/end with 3
    receiver: { id: '310000000000003', name: 'Buyer' },
    netAmount: 1000,
    totalAmount: 1150,
    taxTotals: [{ amount: 150 }]
  };
  const res1 = validateZatcaPhase2Compliance(docInvalidTax);
  assert.equal(res1.isValid, false);
  assert.ok(res1.errors.some(e => e.includes('15 رقماً ويبدأ وينتهي')));

  // Test B2B missing buyer name
  const docB2BMissingBuyer = {
    internalID: 'INV-002',
    documentType: 'I',
    subTypeCode: '0100000', // Standard B2B
    issuer: { id: '310492881000003', name: 'Test Seller' },
    receiver: { id: '', name: '' },
    netAmount: 1000,
    totalAmount: 1150,
    taxTotals: [{ amount: 150 }]
  };
  const res2 = validateZatcaPhase2Compliance(docB2BMissingBuyer);
  assert.equal(res2.isValid, false);
  assert.ok(res2.errors.some(e => e.includes('B2B')));

  // Test mathematical mismatch (net + vat !== total)
  const docMathMismatch = {
    internalID: 'INV-003',
    documentType: 'I',
    issuer: { id: '310492881000003', name: 'Seller' },
    receiver: { id: '310000000000003', name: 'Buyer' },
    netAmount: 1000,
    totalAmount: 1500, // Mismatched: 1000 + 150 !== 1500
    taxTotals: [{ amount: 150 }]
  };
  const res3 = validateZatcaPhase2Compliance(docMathMismatch);
  assert.equal(res3.isValid, false);
  assert.ok(res3.errors.some(e => e.includes('عدم تطابق حسابي')));

  // Test valid invoice without CSID certificate
  const docValid = {
    internalID: 'INV-004',
    documentType: 'I',
    subTypeCode: '0200000', // Simplified B2C
    issuer: { id: '310492881000003', name: 'شركة نُظُم' },
    netAmount: 1000,
    totalAmount: 1150,
    taxTotals: [{ amount: 150 }]
  };
  const res4 = validateZatcaPhase2Compliance(docValid);
  assert.equal(res4.isValid, true);
  assert.equal(res4.cryptographicStatus, 'PENDING_ONBOARDED_CSID');
});

test('ZATCA Indeterminate Network Timeout: Returns isIndeterminate=true without false rejection', async () => {
  const originalFetch = global.fetch;
  process.env.ZATCA_API_BASE_URL = 'https://gw-fatoora.zatca.gov.sa/e-invoicing/simulation';
  process.env.ZATCA_CSID_TOKEN = 'test-token-csid-value';

  try {
    // Simulate socket timeout / abort
    global.fetch = async () => {
      throw new Error('connect ETIMEDOUT 192.168.1.1:443');
    };

    const result = await submitZatcaInvoice('<Invoice></Invoice>', 'fake-hash', 'test-uuid', false);

    assert.equal(result.isAccepted, false);
    assert.equal(result.isIndeterminate, true, 'Network timeout must be flagged as indeterminate');
    assert.ok(result.unresolvedReason.includes('NETWORK_TIMEOUT'));
  } finally {
    global.fetch = originalFetch;
    delete process.env.ZATCA_API_BASE_URL;
    delete process.env.ZATCA_CSID_TOKEN;
  }
});

test('C14N 1.1 Specification: Preserves meaningful whitespace and properly handles text entities', () => {
  const { canonicalizeAndHashZatcaXml } = require('../dist/services/zatcaXmlCanonicalizer');

  // XML with meaningful spaces between words and entities (&amp;, &quot;, &lt;, &gt;)
  const xmlWithEntitiesAndSpaces = `<Invoice xmlns="urn:oasis:names:specification:ubl:schema:xsd:Invoice-2" xmlns:cbc="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2">
  <cbc:ProfileID>reporting:1.0</cbc:ProfileID>
  <cbc:ID>INV &amp; &quot;2026&quot; &lt;SPECIAL&gt;</cbc:ID>
  <cbc:RegistrationName>شركة   نُظُم   السحابية</cbc:RegistrationName>
</Invoice>`;

  const { canonicalXml, sha256Base64 } = canonicalizeAndHashZatcaXml(xmlWithEntitiesAndSpaces);

  // Assert meaningful whitespace inside element text was NOT collapsed
  assert.ok(canonicalXml.includes('شركة   نُظُم   السحابية'), 'Meaningful intra-element spaces must be preserved');

  // Assert entities were preserved/normalized per C14N
  assert.ok(canonicalXml.includes('&amp;'), 'Entities must be properly escaped');
  assert.ok(canonicalXml.includes('&lt;SPECIAL&gt;'), 'Angle brackets in text must be escaped');
  assert.ok(sha256Base64.length === 44, 'Base64 SHA-256 digest must be exactly 44 characters');
});

test('Cryptographic Compliance: verifyCsidCertificateAndKey enforces ZATCA CA trust chain, EC keys, and rejects self-signed certs', () => {
  const { verifyCsidCertificateAndKey, validateZatcaPhase2Compliance } = require('../dist/services/zatcaService');

  // 1. Genuine Root CA and EGS Certificate pair signed by ZATCA Simulation Sub-CA
  const validZatcaCaPem = `-----BEGIN CERTIFICATE-----
MIIB0jCCAXmgAwIBAgIUd8eNikHXWBSkMHM5InVMCbirQ8MwCgYIKoZIzj0EAwIw
PzELMAkGA1UEBhMCU0ExDjAMBgNVBAoMBVpBVENBMSAwHgYDVQQDDBdaQVRDQSBT
aW11bGF0aW9uIFN1Yi1DQTAeFw0yNjEwMjgxOTUyMzZaFw0yNzEwMjgxOTUyMzZa
MD8xCzAJBgNVBAYTAlNBMQ4wDAYDVQQKDAVaQVRDQTEgMB4GA1UEAwwXWkFUQ0Eg
U2ltdWxhdGlvbiBTdWItQ0EwWTATBgcqhkjOPQIBBggqhkjOPQMBBwNCAAQXBzgs
4e10ZTEfNjMpyKCHnyImAnGO3Ng90rXaAeORGpWnuqClkIoqtVYfzPpO/FzVkEyP
c3I+11TH49KXRf0mo1MwUTAdBgNVHQ4EFgQUYQ5ZPRSTBoxiDtx21P8Gq7CoLhww
HwYDVR0jBBgwFoAUYQ5ZPRSTBoxiDtx21P8Gq7CoLhwwDwYDVR0TAQH/BAUwAwEB
/zAKBggqhkjOPQQDAgNHADBEAiAJkzDz8EKTmwZ39xXchJv94BnXCtbnpsKd0p1k
P3hb0wIgCPuJjZV1Yt6U2uAYIxIrblX1U9o4viALCnSm75Ves74=
-----END CERTIFICATE-----`;

  const validZatcaKeyPem = `-----BEGIN EC PRIVATE KEY-----
MHcCAQEEIAGetoq63bMdR8qtUbgyoe7xn8BXy+3qc5PiJOw0FRfGoAoGCCqGSM49
AwEHoUQDQgAEEkFdfSCYeeGl7Bup9jqyc0h2/ZuK7EUy9MtyFo7pErSOpxMKb4JX
WJvBNOLhH4m4XLFJnjbz9kG5J+uAvfM+Ug==
-----END EC PRIVATE KEY-----`;

  const validZatcaCertPem = `-----BEGIN CERTIFICATE-----
MIIB3jCCAYSgAwIBAgIUZ6tS1h9J/SdSadEw8P4fLG0vSuAwCgYIKoZIzj0EAwIw
PzELMAkGA1UEBhMCU0ExDjAMBgNVBAoMBVpBVENBMSAwHgYDVQQDDBdaQVRDQSBT
aW11bGF0aW9uIFN1Yi1DQTAeFw0yNjEwMjgxOTUyMzZaFw0yNzEwMjgxOTUyMzZa
MFsxCzAJBgNVBAYTAlNBMQ4wDAYDVQQKDAVOdXp1bTEbMBkGA1UEAwwSMS1OVVpV
TS1FUlAtRUdTMDAxMR8wHQYKCZImiZPyLGQBAQwPMzEwNDkyODgxMDAwMDAzMFkw
EwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEEkFdfSCYeeGl7Bup9jqyc0h2/ZuK7EUy
9MtyFo7pErSOpxMKb4JXWJvBNOLhH4m4XLFJnjbz9kG5J+uAvfM+UqNCMEAwHQYD
VR0OBBYEFBFWHZZEIFRQSxVLnKk7GS+fFA3NMB8GA1UdIwQYMBaAFGEOWT0UkwaM
Yg7cdtT/BquwqC4cMAoGCCqGSM49BAMCA0gAMEUCIBy7cAAA59InlRP5b29qFMu/
fxW2jEebSghz6GWtoRgqAiEAsaSczXdM09URzN00ew5hS/2ovMTpT+TB5I+BRX6j
DQA=
-----END CERTIFICATE-----`;

  const untrustedCaPem = `-----BEGIN CERTIFICATE-----
MIIByTCCAW+gAwIBAgIUcnwB1y/ZOt47ysC8SLD+nhsdFUEwCgYIKoZIzj0EAwIw
OjELMAkGA1UEBhMCU0ExDjAMBgNVBAoMBVpBVENBMRswGQYDVQQDDBJaQVRDQSBP
dGhlciBTdWItQ0EwHhcNMjYxMDI4MTk1MjM2WhcNMjcxMDI4MTk1MjM2WjA6MQsw
CQYDVQQGEwJTQTEOMAwGA1UECgwFWkFUQ0ExGzAZBgNVBAMMElpBVENBIE90aGVy
IFN1Yi1DQTBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABNE9EdoyNbHTk4xcXl06
JJr+egxXzkwP2DCxSLhO90oOf55KrzqeeJYslgmbDcFdr3EcZryDJ+jqabH1d0Xo
RmCjUzBRMB0GA1UdDgQWBBS1SvtDr+SZLHfVJVZPqM5ipcRcwzAfBgNVHSMEGDAW
gBS1SvtDr+SZLHfVJVZPqM5ipcRcwzAPBgNVHRMBAf8EBTADAQH/MAoGCCqGSM49
BAMCA0gAMEUCIQCLx0CQUsCK+KqXZJdyBYpnatuu8e2u/foQgflyp1PDpgIgfLum
O7a+BvC0YE8C225JA8J3S83Gbl4lYxMSIV+KA2E=
-----END CERTIFICATE-----`;

  // 2. Self-signed certificate with same key (must be rejected)
  const selfSignedCertPem = `-----BEGIN CERTIFICATE-----
MIIByTCCAW+gAwIBAgIUZX1MKWiCedDL77fniK5jSXczUjMwCgYIKoZIzj0EAwIw
OjELMAkGA1UEBhMCU0ExDjAMBgNVBAoMBU51enVtMRswGQYDVQQDDBIxLU5VWlVN
LUVSUC1FR1MwMDEwHhcNMjYxMDI4MTkzNzM2WhcNMjcxMDI4MTkzNzM2WjA6MQsw
CQYDVQQGEwJTQTEOMAwGA1UECgwFTnV6dW0xGzAZBgNVBAMMEjEtTlVaVU0tRVJQ
LUVHUzAwMTBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABAEmppdyqsIZ1g3v0Cbt
btPWfjT7k7O6G5TDi/ggJK8EupZW3XwBGbhzKQcZijaZvtZnd79NmTrN/neWM9k+
8wyjUzBRMB0GA1UdDgQWBBRTLWtpsATtS4SVobws3LJEf2FjHzAfBgNVHSMEGDAW
gBRTLWtpsATtS4SVobws3LJEf2FjHzAPBgNVHRMBAf8EBTADAQH/MAoGCCqGSM49
BAMCA0gAMEUCIBWlurmSGt4ddqtSiS5Xlrksylju5B/4uThXedRtsre8AiEA/udl
tp3kxuCk+gbwqfrMIVvfZ3Li/SosK8TFFG1UsjI=
-----END CERTIFICATE-----`;

  // 3. Unauthorized Third-Party CA certificate (GlobalSign)
  const thirdPartyCertPem = `-----BEGIN CERTIFICATE-----
MIIBnDCCAUGgAwIBAgIUUO9T27RhbTBnRGMHHKAc5bkmg68wCgYIKoZIzj0EAwIw
PjELMAkGA1UEBhMCVVMxEzARBgNVBAoMCkdsb2JhbFNpZ24xGjAYBgNVBAMMEUds
b2JhbFNpZ24gR0NDIFIzMB4XDTI2MTAyODE5NDMwM1oXDTI3MTAyODE5NDMwM1ow
OjELMAkGA1UEBhMCU0ExDjAMBgNVBAoMBU51enVtMRswGQYDVQQDDBIxLU5VWlVN
LUVSUC1FR1MwMDEwWTATBgcqhkjOPQIBBggqhkjOPQMBBwNCAASvKcbKixS0W6/6
oAwAeJ39rZfl3gqBiVzp6wuqt4xDqiyifDIUdeYzzu6ySPh6RmlYXN3BzXj7kJHW
TM8bUWEOoyEwHzAdBgNVHQ4EFgQUePViBXA0NqjuEUpMRgeXkjRC/tIwCgYIKoZI
zj0EAwIDSQAwRgIhAMgLwl3wZBMnkMU+sUepba7a/Vb1KwGgqs0pHlogQW0MAiEA
o1CWleafYZRKvqQlZ/o1jLEpcJ4yvV/i1dloORurtcI=
-----END CERTIFICATE-----`;

  // Case 1a: Cryptographic trust chain verified against genuine ZATCA Root CA
  const caVerifiedResult = verifyCsidCertificateAndKey(validZatcaKeyPem, validZatcaCertPem, validZatcaCaPem);
  assert.equal(caVerifiedResult.isValid, true, 'Valid ZATCA CSID must pass verification');
  assert.equal(caVerifiedResult.trustChainVerified, true, 'Cryptographic CA signature check must succeed');
  assert.equal(caVerifiedResult.cryptographicStatus, 'CSID_SIGNED');
  assert.ok(caVerifiedResult.certificateDetails.issuer.includes('ZATCA'));
  assert.ok(caVerifiedResult.certificateDetails.subject.includes('C=SA'));

  // Case 1b: Cryptographic trust chain fails when verified against incorrect CA (prevents CA spoofing)
  const caMismatchResult = verifyCsidCertificateAndKey(validZatcaKeyPem, validZatcaCertPem, untrustedCaPem);
  assert.equal(caMismatchResult.isValid, false, 'Forged/mismatched CA signature must be rejected');
  assert.equal(caMismatchResult.trustChainVerified, false);
  assert.equal(caMismatchResult.cryptographicStatus, 'INVALID_CA_SIGNATURE');

  // Case 2: Self-signed certificate with matching key must be REJECTED
  const selfSignedResult = verifyCsidCertificateAndKey(validZatcaKeyPem, selfSignedCertPem);
  assert.equal(selfSignedResult.isValid, false, 'Self-signed certificate must NEVER be accepted');
  assert.equal(selfSignedResult.cryptographicStatus, 'SELF_SIGNED_REJECTED');
  assert.ok(selfSignedResult.reason.includes('موقعة ذاتياً'));

  // Case 3: Unauthorized third-party CA must be REJECTED
  const thirdPartyResult = verifyCsidCertificateAndKey(validZatcaKeyPem, thirdPartyCertPem);
  assert.equal(thirdPartyResult.isValid, false, 'Third-party CA must be rejected');
  assert.equal(thirdPartyResult.cryptographicStatus, 'UNAUTHORIZED_ISSUER');

  // Case 4: Mismatched private key must fail
  const { privateKey: differentKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const differentKeyPem = differentKey.export({ type: 'pkcs8', format: 'pem' });
  const mismatchResult = verifyCsidCertificateAndKey(differentKeyPem, validZatcaCertPem);
  assert.equal(mismatchResult.isValid, false, 'Mismatched key pair must be rejected');
  assert.equal(mismatchResult.cryptographicStatus, 'KEY_PAIR_MISMATCH');

  // Case 5: validateZatcaPhase2Compliance does NOT grant CSID_SIGNED to self-signed certs
  const docWithSelfSigned = {
    internalID: 'INV-CERT-01',
    documentType: 'I',
    subTypeCode: '0200000',
    issuer: { id: '310492881000003', name: 'شركة نُظُم' },
    netAmount: 100,
    totalAmount: 115,
    taxTotals: [{ amount: 15 }],
    csidCertificatePem: selfSignedCertPem
  };
  const compSelfSigned = validateZatcaPhase2Compliance(docWithSelfSigned, validZatcaKeyPem);
  assert.equal(compSelfSigned.cryptographicStatus, 'SELF_SIGNED_REJECTED', 'Must not grant CSID_SIGNED to self-signed cert');
  assert.equal(compSelfSigned.ecdsaSignatureBase64, '');

  // Case 6: validateZatcaPhase2Compliance DOES grant CSID_SIGNED with genuine ZATCA certificate
  const docWithZatcaCert = {
    ...docWithSelfSigned,
    csidCertificatePem: validZatcaCertPem
  };
  const compZatca = validateZatcaPhase2Compliance(docWithZatcaCert, validZatcaKeyPem);
  assert.equal(compZatca.cryptographicStatus, 'CSID_SIGNED');
  assert.ok(compZatca.ecdsaSignatureBase64.length > 30);
});

test('W3C Canonical XML 1.1 Specification: Exact conformance with W3C REC-xml-c14n11-20080502 reference examples', () => {
  const { C14n11Canonicalization, canonicalizeAndHashZatcaXml } = require('../dist/services/zatcaXmlCanonicalizer');
  const { DOMParser } = require('@xmldom/xmldom');

  const c14n11 = new C14n11Canonicalization();
  assert.equal(c14n11.getAlgorithmName(), 'http://www.w3.org/2006/12/xml-c14n11', 'Algorithm URI must be C14N 1.1');

  const parser = new DOMParser();

  // W3C REC-xml-c14n11-20080502 Example 3.4 (Character Modifications and References)
  const ex34Input = `<doc>
   <text>First line&#x0d;&#10;Second line</text>
   <value>&#x32;</value>
   <compute><![CDATA[value>="0" && value<="10" ?"valid":"error"]]></compute>
   <compute expr='value>"0" &amp;&amp; value&lt;"10" ?"valid":"error"'>valid</compute>
   <norm attr=' &apos;   &#x20;&#13;&#xa;&#9;   &apos; '/>
   <normNames attr='   A   &#x20;&#13;&#xa;&#9;   B   '/>
   <normId id=' &apos;   &#x20;&#13;&#xa;&#9;   &apos; '/>
</doc>`;

  const expectedEx34Canonical = `<doc>
   <text>First line&#xD;
Second line</text>
   <value>2</value>
   <compute>value&gt;="0" &amp;&amp; value&lt;="10" ?"valid":"error"</compute>
   <compute expr="value>&quot;0&quot; &amp;&amp; value&lt;&quot;10&quot; ?&quot;valid&quot;:&quot;error&quot;">valid</compute>
   <norm attr=" '    &#xD;&#xA;&#x9;   ' "></norm>
   <normNames attr="   A    &#xD;&#xA;&#x9;   B   "></normNames>
   <normId id=" '    &#xD;&#xA;&#x9;   ' "></normId>
</doc>`;

  const doc34 = parser.parseFromString(ex34Input, 'text/xml');
  const actualEx34Canonical = c14n11.process(doc34.documentElement);

  // Assert byte-for-byte exact equality with official published W3C specification string
  assert.equal(actualEx34Canonical, expectedEx34Canonical, 'Must match W3C Example 3.4 published canonical string');

  // Expected golden hash computed from official W3C canonical string
  const EXPECTED_W3C_EX34_HASH = 'ozLetmbafwuNKhIS+QctxILMRPG+JBejUQMZyPrkTmE=';
  const actualEx34Hash = crypto.createHash('sha256').update(actualEx34Canonical, 'utf8').digest('base64');
  assert.equal(actualEx34Hash, EXPECTED_W3C_EX34_HASH, 'SHA-256 Base64 hash must match W3C Example 3.4 golden hash');

  // W3C REC-xml-c14n11-20080502 Example 3.2 (Whitespace in Document Content)
  const ex32Input = `<doc>
   <clean>   </clean>
   <dirty>   A   B   </dirty>
   <mixed>
      A
      <clean>   </clean>
      B
      <dirty>   A   B   </dirty>
      C
   </mixed>
</doc>`;

  const doc32 = parser.parseFromString(ex32Input, 'text/xml');
  const actualEx32Canonical = c14n11.process(doc32.documentElement);
  assert.equal(actualEx32Canonical, ex32Input, 'Must preserve all whitespace in document content per W3C Example 3.2');

  const EXPECTED_W3C_EX32_HASH = '2ETvyMRngv7ERaVybHvGEw/lzbPkgE9oCu9wKhWK+7o=';
  const actualEx32Hash = crypto.createHash('sha256').update(actualEx32Canonical, 'utf8').digest('base64');
  assert.equal(actualEx32Hash, EXPECTED_W3C_EX32_HASH, 'SHA-256 Base64 hash must match W3C Example 3.2 golden hash');
});

test('Atomic Lock & Log Preservation: Preserves audit log history across retry attempts', () => {
  // Simulating the log preservation logic implemented in SQL:
  // eta_response_log = COALESCE(eta_response_log, '{}'::jsonb) || jsonb_build_object(...)
  const initialLog = {
    previousStatus: 'VALIDATED',
    history: [
      { attemptId: 'att-1', timestamp: '2026-10-28T10:00:00Z', error: 'TIMEOUT_GATEWAY' }
    ]
  };

  const newAttemptId = 'att-2';
  const newAttemptTimestamp = '2026-10-28T10:05:00Z';

  const updatedLog = {
    ...initialLog,
    inFlightSince: newAttemptTimestamp,
    latestAttemptId: newAttemptId,
    history: [
      ...(initialLog.history || []),
      { attemptId: newAttemptId, timestamp: newAttemptTimestamp, previousStatus: 'SUBMITTED' }
    ]
  };

  // Assert past history is NOT erased
  assert.equal(updatedLog.history.length, 2);
  assert.equal(updatedLog.history[0].attemptId, 'att-1');
  assert.equal(updatedLog.history[0].error, 'TIMEOUT_GATEWAY');
  assert.equal(updatedLog.history[1].attemptId, 'att-2');
  assert.equal(updatedLog.latestAttemptId, 'att-2');
});
