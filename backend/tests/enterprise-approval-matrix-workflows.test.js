'use strict';

const assert = require('node:assert/strict');
const { test, afterEach } = require('node:test');

const database = require('../dist/config/db');
const ledgerService = require('../dist/services/ledgerService');
const approvalService = require('../dist/services/enterpriseApprovalService');

const controllerPath = require.resolve('../dist/controllers/enterpriseApprovalController');

function loadController() {
  delete require.cache[controllerPath];
  return require(controllerPath);
}

function createResponse() {
  return {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    }
  };
}

const originalQueryWithTenant = database.queryWithTenant;
const originalWithTenantTransaction = database.withTenantTransaction;
const originalRecordAndPostJournalEntry = ledgerService.recordAndPostJournalEntry;

afterEach(() => {
  database.queryWithTenant = originalQueryWithTenant;
  database.withTenantTransaction = originalWithTenantTransaction;
  ledgerService.recordAndPostJournalEntry = originalRecordAndPostJournalEntry;
  delete require.cache[controllerPath];
});

// ============================================================================
// 1. اختبارات المحرك الحسابي للصلاحيات (DOA Matrix Unit Tests)
// ============================================================================

test('DOA Matrix: dynamically resolves tiers based on document amount and document type', () => {
  const { resolveRequiredApprovalTiers } = approvalService;

  // مستوى 1: مبلغ صغير (30,000 ج.م) لأمر شراء
  const small = resolveRequiredApprovalTiers('PURCHASE_ORDER', 30000);
  assert.equal(small.requiredLevelsCount, 1);
  assert.equal(small.highestTier.tierLevel, 1);
  assert.equal(small.highestTier.approverRole, 'BRANCH_MANAGER');

  // مستوى 2: مبلغ متوسط (120,000 ج.م) لأمر شراء
  const medium = resolveRequiredApprovalTiers('PURCHASE_ORDER', 120000);
  assert.equal(medium.requiredLevelsCount, 2);
  assert.equal(medium.highestTier.tierLevel, 2);
  assert.equal(medium.highestTier.approverRole, 'FIN_DIRECTOR');

  // مستوى 3: مبلغ استراتيجي ضخم (850,000 ج.م) لمستخلص مقاولات
  const large = resolveRequiredApprovalTiers('CONTRACT_CLAIM', 850000);
  assert.equal(large.requiredLevelsCount, 3);
  assert.equal(large.highestTier.tierLevel, 3);
  assert.equal(large.highestTier.approverRole, 'EXECUTIVE_DIRECTOR');
});

test('Digital Signature: generates deterministic SHA-256 cryptographic sign-off hash', () => {
  const { generateDigitalApprovalSignature } = approvalService;

  const sig1 = generateDigitalApprovalSignature({
    requestId: 'req-1',
    tierLevel: 1,
    approverUserId: 'user-1',
    approverRole: 'BRANCH_MANAGER',
    action: 'APPROVED',
    payloadHash: 'hash-abc',
    timestamp: '2026-11-03T01:00:00Z'
  });

  const sig2 = generateDigitalApprovalSignature({
    requestId: 'req-1',
    tierLevel: 1,
    approverUserId: 'user-1',
    approverRole: 'BRANCH_MANAGER',
    action: 'APPROVED',
    payloadHash: 'hash-abc',
    timestamp: '2026-11-03T01:00:00Z'
  });

  assert.equal(sig1.length, 64);
  assert.equal(sig1, sig2, 'Identical inputs must yield identical cryptographic signature');
});

test('Role Authorization: verifies role hierarchy and executive override', () => {
  const { isRoleAuthorizedForTier } = approvalService;

  // Branch manager can approve Level 1
  assert.equal(isRoleAuthorizedForTier('BRANCH_MANAGER', 'BRANCH_MANAGER'), true);

  // Branch manager cannot approve Level 2 (Financial Director)
  assert.equal(isRoleAuthorizedForTier('BRANCH_MANAGER', 'FIN_DIRECTOR'), false);

  // Financial Director can approve Level 1 and Level 2
  assert.equal(isRoleAuthorizedForTier('FIN_DIRECTOR', 'BRANCH_MANAGER'), true);
  assert.equal(isRoleAuthorizedForTier('FIN_DIRECTOR', 'FIN_DIRECTOR'), true);

  // Executive Director / CEO can approve all levels
  assert.equal(isRoleAuthorizedForTier('EXECUTIVE_DIRECTOR', 'FIN_DIRECTOR'), true);
  assert.equal(isRoleAuthorizedForTier('CEO', 'EXECUTIVE_DIRECTOR'), true);
});

// ============================================================================
// 2. اختبار تقديم طلب اعتماد جديد (Submit Approval Request)
// ============================================================================

test('submitEnterpriseApprovalRequest determines tiers, stores hash, and prevents duplicate approved docs', async () => {
  const companyId = '22222222-2222-4222-8222-222222222222';
  let insertedData = null;

  database.withTenantTransaction = async (cId, callback) => {
    const fakeClient = {
      query: async (sql, params) => {
        if (sql.includes('FROM approval_policy_rules')) {
          return { rowCount: 0, rows: [] }; // use standard defaults
        }
        if (sql.includes('FROM enterprise_approval_requests') && sql.includes('LIMIT 1')) {
          return { rowCount: 0, rows: [] }; // no duplicate
        }
        if (sql.includes('INSERT INTO enterprise_approval_requests')) {
          insertedData = params;
          return {
            rowCount: 1,
            rows: [{
              id: 'req-uuid-1',
              request_code: params[2],
              document_type: params[3],
              document_reference: params[4],
              total_amount: params[5],
              status: 'PENDING'
            }]
          };
        }
        if (sql.includes('audit_logs')) {
          return { rowCount: 1, rows: [] };
        }
        return { rowCount: 0, rows: [] };
      }
    };
    return callback(fakeClient);
  };

  const { submitEnterpriseApprovalRequest } = loadController();
  const req = {
    user: { userId: '11111111-1111-4111-8111-111111111111', companyId, roleCode: 'ACCOUNTANT' },
    body: {
      documentType: 'MANUAL_JOURNAL',
      documentReference: 'JE-2026-9099',
      totalAmount: 180000, // Requires 2 levels (CHIEF_ACCOUNTANT + FIN_DIRECTOR)
      payload: {
        entryDate: '2026-11-03',
        description: 'تسوية مخصصات استثنائية',
        lines: [
          { accountCode: '5102', debit: 180000, credit: 0 },
          { accountCode: '1102', debit: 0, credit: 180000 }
        ]
      }
    }
  };
  const res = createResponse();
  await submitEnterpriseApprovalRequest(req, res);

  assert.equal(res.statusCode, 201);
  assert.equal(res.body.documentType, 'MANUAL_JOURNAL');
  assert.equal(res.body.documentReference, 'JE-2026-9099');
  assert.equal(res.body.requiredLevelsCount, 2);
  assert.equal(res.body.currentLevel, 1);
  assert.equal(res.body.status, 'PENDING');
  assert.ok(insertedData, 'Must insert approval request');
});

// ============================================================================
// 3. اختبار اتخاذ القرار ومبدأ الفصل بين المنشئ والمعتمد (Maker-Checker)
// ============================================================================

test('decideEnterpriseApprovalStep enforces Maker-Checker separation (403 Forbidden)', async () => {
  const companyId = '22222222-2222-4222-8222-222222222222';
  const makerUserId = '11111111-1111-4111-8111-111111111111';

  database.withTenantTransaction = async (cId, callback) => {
    const fakeClient = {
      query: async (sql, params) => {
        if (sql.includes('FROM enterprise_approval_requests') && sql.includes('FOR UPDATE')) {
          return {
            rowCount: 1,
            rows: [{
              id: 'req-1',
              company_id: companyId,
              request_code: 'APR-001',
              document_type: 'PURCHASE_ORDER',
              maker_user_id: makerUserId, // Maker is the same user attempting approval
              current_level: 1,
              required_levels_count: 2,
              status: 'PENDING'
            }]
          };
        }
        return { rowCount: 0, rows: [] };
      }
    };
    return callback(fakeClient);
  };

  const { decideEnterpriseApprovalStep } = loadController();
  const req = {
    params: { id: '33333333-3333-4333-8333-333333333333' },
    user: { userId: makerUserId, companyId, roleCode: 'BRANCH_MANAGER' },
    body: { action: 'APPROVED', decisionNotes: 'معتمد' }
  };
  const res = createResponse();
  await decideEnterpriseApprovalStep(req, res);

  assert.equal(res.statusCode, 403);
  assert.match(res.body.error, /MAKER_CANNOT_APPROVE/);
});

test('decideEnterpriseApprovalStep advances tier from Level 1 to Level 2 (IN_PROGRESS)', async () => {
  const companyId = '22222222-2222-4222-8222-222222222222';
  const makerUserId = '11111111-1111-4111-8111-111111111111';
  const approverUserId = '22222222-2222-4222-8222-222222222222';

  let stepInserted = false;
  let requestUpdated = false;

  database.withTenantTransaction = async (cId, callback) => {
    const fakeClient = {
      query: async (sql, params) => {
        if (sql.includes('FROM enterprise_approval_requests') && sql.includes('FOR UPDATE')) {
          return {
            rowCount: 1,
            rows: [{
              id: '33333333-3333-4333-8333-333333333333',
              company_id: companyId,
              request_code: 'APR-001',
              document_type: 'PURCHASE_ORDER',
              maker_user_id: makerUserId,
              current_level: 1,
              required_levels_count: 2,
              status: 'PENDING',
              payload_hash: 'hash-xyz'
            }]
          };
        }
        if (sql.includes('FROM approval_policy_rules')) {
          return { rowCount: 1, rows: [{ approver_role: 'BRANCH_MANAGER' }] };
        }
        if (sql.includes('INSERT INTO enterprise_approval_steps')) {
          stepInserted = true;
          return { rowCount: 1, rows: [] };
        }
        if (sql.includes('UPDATE enterprise_approval_requests') && sql.includes('current_level = $1')) {
          requestUpdated = true;
          return { rowCount: 1, rows: [] };
        }
        if (sql.includes('audit_logs')) {
          return { rowCount: 1, rows: [] };
        }
        return { rowCount: 0, rows: [] };
      }
    };
    return callback(fakeClient);
  };

  const { decideEnterpriseApprovalStep } = loadController();
  const req = {
    params: { id: '33333333-3333-4333-8333-333333333333' },
    user: { userId: approverUserId, companyId, roleCode: 'BRANCH_MANAGER' },
    body: { action: 'APPROVED', decisionNotes: 'موافق على الكميات والأسعار' }
  };
  const res = createResponse();
  await decideEnterpriseApprovalStep(req, res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.status, 'IN_PROGRESS');
  assert.equal(res.body.approvedLevel, 1);
  assert.equal(res.body.nextLevel, 2);
  assert.ok(stepInserted, 'Step must be persisted');
  assert.ok(requestUpdated, 'Request current level must be advanced');
  assert.ok(res.body.digitalSignature, 'Digital signature must be returned');
});

test('decideEnterpriseApprovalStep rejection freezes request and marks REJECTED', async () => {
  const companyId = '22222222-2222-4222-8222-222222222222';
  let requestMarkedRejected = false;

  database.withTenantTransaction = async (cId, callback) => {
    const fakeClient = {
      query: async (sql, params) => {
        if (sql.includes('FROM enterprise_approval_requests') && sql.includes('FOR UPDATE')) {
          return {
            rowCount: 1,
            rows: [{
              id: '33333333-3333-4333-8333-333333333333',
              company_id: companyId,
              request_code: 'APR-002',
              document_type: 'PURCHASE_ORDER',
              maker_user_id: 'maker-1',
              current_level: 1,
              required_levels_count: 2,
              status: 'PENDING',
              payload_hash: 'hash-xyz'
            }]
          };
        }
        if (sql.includes('FROM approval_policy_rules')) {
          return { rowCount: 1, rows: [{ approver_role: 'BRANCH_MANAGER' }] };
        }
        if (sql.includes('INSERT INTO enterprise_approval_steps')) {
          return { rowCount: 1, rows: [] };
        }
        if (sql.includes('UPDATE enterprise_approval_requests') && sql.includes("status = 'REJECTED'")) {
          requestMarkedRejected = true;
          return { rowCount: 1, rows: [] };
        }
        if (sql.includes('audit_logs')) {
          return { rowCount: 1, rows: [] };
        }
        return { rowCount: 0, rows: [] };
      }
    };
    return callback(fakeClient);
  };

  const { decideEnterpriseApprovalStep } = loadController();
  const req = {
    params: { id: '33333333-3333-4333-8333-333333333333' },
    user: { userId: 'approver-1', companyId, roleCode: 'BRANCH_MANAGER' },
    body: { action: 'REJECTED', decisionNotes: 'الأسعار تتجاوز الموازنة المعتمدة للفرع' }
  };
  const res = createResponse();
  await decideEnterpriseApprovalStep(req, res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.status, 'REJECTED');
  assert.equal(res.body.rejectionReason, 'الأسعار تتجاوز الموازنة المعتمدة للفرع');
  assert.ok(requestMarkedRejected, 'Request must be updated to REJECTED');
});

test('decideEnterpriseApprovalStep final level completion triggers automated execution (posts journal entry)', async () => {
  const companyId = '22222222-2222-4222-8222-222222222222';
  let journalPosted = false;

  database.withTenantTransaction = async (cId, callback) => {
    const fakeClient = {
      query: async (sql, params) => {
        if (sql.includes('FROM enterprise_approval_requests') && sql.includes('FOR UPDATE')) {
          return {
            rowCount: 1,
            rows: [{
              id: '33333333-3333-4333-8333-333333333333',
              company_id: companyId,
              request_code: 'APR-003',
              document_type: 'MANUAL_JOURNAL',
              document_reference: 'JE-2026-7788',
              maker_user_id: 'maker-1',
              current_level: 2, // Final level (2 of 2)
              required_levels_count: 2,
              status: 'IN_PROGRESS',
              payload_snapshot: JSON.stringify({
                entryDate: '2026-11-03',
                description: 'قيد معتمد من المدير المالي',
                lines: [
                  { accountCode: '5102', debit: 120000, credit: 0 },
                  { accountCode: '1102', debit: 0, credit: 120000 }
                ]
              }),
              payload_hash: 'hash-xyz'
            }]
          };
        }
        if (sql.includes('FROM approval_policy_rules')) {
          return { rowCount: 1, rows: [{ approver_role: 'FIN_DIRECTOR' }] };
        }
        if (sql.includes('INSERT INTO enterprise_approval_steps')) {
          return { rowCount: 1, rows: [] };
        }
        if (sql.includes('UPDATE enterprise_approval_requests') && sql.includes("status = 'APPROVED'")) {
          return { rowCount: 1, rows: [] };
        }
        if (sql.includes('audit_logs')) {
          return { rowCount: 1, rows: [] };
        }
        return { rowCount: 0, rows: [] };
      }
    };
    return callback(fakeClient);
  };

  ledgerService.recordAndPostJournalEntry = async (client, params) => {
    journalPosted = true;
    return { journalEntryId: 'je-uuid-posted-1', entryNumber: params.entryNumber };
  };

  const { decideEnterpriseApprovalStep } = loadController();
  const req = {
    params: { id: '33333333-3333-4333-8333-333333333333' },
    user: { userId: 'cfo-user-1', companyId, roleCode: 'FIN_DIRECTOR' },
    body: { action: 'APPROVED', decisionNotes: 'اعتماد نهائي وترحيل القيد للأستاذ العام' }
  };
  const res = createResponse();
  await decideEnterpriseApprovalStep(req, res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.status, 'APPROVED');
  assert.equal(res.body.isFullyApproved, true);
  assert.ok(journalPosted, 'Journal entry must be posted automatically upon final tier completion');
  assert.equal(res.body.executionResult.entryNumber, 'JE-2026-7788');
});

// ============================================================================
// 4. استعراض سجل وسلسلة التدقيق الرقمي (Audit Trail History)
// ============================================================================

test('getApprovalRequestHistory returns request and chronological signed steps', async () => {
  const companyId = '22222222-2222-4222-8222-222222222222';
  database.queryWithTenant = async (cId, sql, params) => {
    if (sql.includes('FROM enterprise_approval_requests')) {
      return {
        rowCount: 1,
        rows: [{
          id: '33333333-3333-4333-8333-333333333333',
          request_code: 'APR-001',
          document_type: 'PURCHASE_ORDER',
          maker_name: 'أحمد محمود'
        }]
      };
    }
    if (sql.includes('FROM enterprise_approval_steps')) {
      return {
        rowCount: 2,
        rows: [
          { tier_level: 1, approver_role: 'BRANCH_MANAGER', action: 'APPROVED', digital_signature_hash: 'sig-1' },
          { tier_level: 2, approver_role: 'FIN_DIRECTOR', action: 'APPROVED', digital_signature_hash: 'sig-2' }
        ]
      };
    }
    return { rowCount: 0, rows: [] };
  };

  const { getApprovalRequestHistory } = loadController();
  const req = {
    params: { id: '33333333-3333-4333-8333-333333333333' },
    user: { userId: 'u1', companyId }
  };
  const res = createResponse();
  await getApprovalRequestHistory(req, res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.request.request_code, 'APR-001');
  assert.equal(res.body.steps.length, 2);
  assert.equal(res.body.steps[0].digital_signature_hash, 'sig-1');
  assert.equal(res.body.steps[1].digital_signature_hash, 'sig-2');
});

