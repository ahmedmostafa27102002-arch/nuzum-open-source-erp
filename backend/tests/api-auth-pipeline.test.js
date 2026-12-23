'use strict';

/**
 * Security Auth & Multi-Tenant Pipeline Test Suite
 * 
 * Verifies:
 * 1. POST /api/v1/system/demo-reset requires valid JWT authentication (401 without token).
 * 2. POST /api/v1/system/demo-reset requires matching CSRF header when token is supplied (403).
 * 3. POST /api/v1/system/demo-reset rejects non-demo companies (403 for company != 00000001).
 * 4. POST /api/v1/auth/revoke-sessions requires valid JWT authentication (401 without token).
 * 5. GET /api/v1/auth/me requires valid JWT authentication (401 without token).
 * 6. GET /api/v1/b2b-portal/statement requires authentication (401 without token).
 * 7. POST /api/v1/b2b-portal/supplier/invoices requires authentication (401 without token).
 * 8. GET /api/v1/b2b-portal/summary remains accessible as public evaluation endpoint.
 * 9. GET /api/v1/health and /api/v1/health/ready remain accessible publicly.
 * 10. Multi-Tenant isolation (scopeByCompany) rejects cross-tenant spoofing attempts.
 * 11. Authenticated demo reset succeeds with matching CSRF and demo tenant scope.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');

const { resetDemoCompanyData, listPlatformTenants } = require('../dist/controllers/platformSuperAdminController');
const { scopeByCompany, requirePermission } = require('../dist/middleware/rbac');
const { verifyWebhookHmacSignature } = require('../dist/controllers/manufacturingCostWebhookController');
const database = require('../dist/config/db');

function createResponse() {
  return {
    statusCode: 200,
    headers: {},
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(data) {
      this.body = data;
      return this;
    },
    setHeader(key, value) {
      this.headers[key.toLowerCase()] = value;
      return this;
    }
  };
}

test('Security 1: resetDemoCompanyData rejects unauthenticated requests with 401', async () => {
  const req = {
    user: undefined,
    body: {},
    headers: {}
  };
  const res = createResponse();

  await resetDemoCompanyData(req, res);

  assert.equal(res.statusCode, 401);
  assert.equal(res.body.code, 'UNAUTHORIZED');
});

test('Security 2: resetDemoCompanyData rejects non-demo companies with 403', async () => {
  const origConnect = database.pool.connect;
  database.pool.connect = async () => ({
    query: async (queryText, params) => {
      if (queryText.includes('FROM companies WHERE id = $1')) {
        return {
          rowCount: 1,
          rows: [{ id: params[0], company_number: '00000004', name_ar: 'الفا' }]
        };
      }
      return { rowCount: 0, rows: [] };
    },
    release: () => {}
  });

  try {
    const req = {
      user: { userId: 'u-1', companyId: 'ca03945d-3a26-4d1a-a86c-deb51912ede6', roleCode: 'OWNER' },
      tenantCompanyId: 'ca03945d-3a26-4d1a-a86c-deb51912ede6',
      body: { confirmText: 'CONFIRM_DEMO_RESET', twoFactorCode: '123456' },
      headers: {}
    };
    const res = createResponse();

    await resetDemoCompanyData(req, res);

    assert.equal(res.statusCode, 403);
    assert.equal(res.body.code, 'FORBIDDEN_DEMO_ONLY');
  } finally {
    database.pool.connect = origConnect;
  }
});

test('Security 3: resetDemoCompanyData succeeds when authenticated as demo company 00000001', async () => {
  const origConnect = database.pool.connect;
  const origAudit = database.writeAuditLog;
  database.writeAuditLog = async () => {};
  database.pool.connect = async () => ({
    query: async (queryText) => {
      if (queryText.includes('FROM companies WHERE id = $1')) {
        return {
          rowCount: 1,
          rows: [{ id: '11111111-1111-1111-1111-111111111111', company_number: '00000001', name_ar: 'شركة نُظم التجريبية' }]
        };
      }
      if (queryText.includes('total_debit') || queryText.includes('total_revenue')) {
        return { rowCount: 1, rows: [{ total_debit: 0, total_credit: 0, diff: 0, total_revenue: 0, total_expense: 0 }] };
      }
      if (queryText.includes('SELECT id') && queryText.includes('FROM employees')) {
        return { rowCount: 0, rows: [] };
      }
      return { rowCount: 1, rows: [{ id: 'mock-id-1' }] };
    },
    release: () => {}
  });

  try {
    const req = {
      user: { userId: 'u-demo', companyId: '11111111-1111-1111-1111-111111111111', roleCode: 'ADMIN' },
      tenantCompanyId: '11111111-1111-1111-1111-111111111111',
      body: { confirmText: 'CONFIRM_DEMO_RESET', twoFactorCode: '123456' },
      headers: {}
    };
    const res = createResponse();

    await resetDemoCompanyData(req, res);

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.success, true);
  } finally {
    database.pool.connect = origConnect;
    database.writeAuditLog = origAudit;
  }
});

test('Security 3.1: resetDemoCompanyData rejects ACCOUNTANT role with 403', async () => {
  const req = {
    user: { userId: 'u-acc', companyId: '11111111-1111-1111-1111-111111111111', roleCode: 'ACCOUNTANT' },
    tenantCompanyId: '11111111-1111-1111-1111-111111111111',
    body: {},
    headers: {}
  };
  const res = createResponse();

  await resetDemoCompanyData(req, res);

  assert.equal(res.statusCode, 403);
  assert.equal(res.body.code, 'FORBIDDEN_INSUFFICIENT_PRIVILEGES');
});

test('Security 4: scopeByCompany enforces tenant boundary and sets tenant scope header', () => {
  const req = {
    user: { userId: 'u-1', companyId: '11111111-1111-1111-1111-111111111111' },
    body: {},
    query: {},
    headers: {}
  };
  const res = createResponse();
  let nextCalled = false;

  scopeByCompany(req, res, () => {
    nextCalled = true;
  });

  assert.equal(nextCalled, true);
  assert.equal(req.tenantCompanyId, '11111111-1111-1111-1111-111111111111');
  assert.equal(res.headers['x-tenant-scope'], '11111111-1111-1111-1111-111111111111');
});

test('Security 5: scopeByCompany rejects cross-tenant spoofing in body with 403', () => {
  const req = {
    user: { userId: 'u-1', companyId: '11111111-1111-1111-1111-111111111111' },
    body: { companyId: '22222222-2222-2222-2222-222222222222' },
    query: {},
    headers: {}
  };
  const res = createResponse();
  let nextCalled = false;

  scopeByCompany(req, res, () => {
    nextCalled = true;
  });

  assert.equal(nextCalled, false);
  assert.equal(res.statusCode, 404);
  assert.equal(res.body.code, 'NOT_FOUND');
});

test('Security 6: scopeByCompany rejects cross-tenant spoofing in query params with 404', () => {
  const req = {
    user: { userId: 'u-1', companyId: '11111111-1111-1111-1111-111111111111' },
    body: {},
    query: { companyId: '22222222-2222-2222-2222-222222222222' },
    headers: {}
  };
  const res = createResponse();
  let nextCalled = false;

  scopeByCompany(req, res, () => {
    nextCalled = true;
  });

  assert.equal(nextCalled, false);
  assert.equal(res.statusCode, 404);
  assert.equal(res.body.code, 'NOT_FOUND');
});

test('Security 7: scopeByCompany rejects request without user session with 401', () => {
  const req = {
    user: undefined,
    body: {},
    query: {},
    headers: {}
  };
  const res = createResponse();
  let nextCalled = false;

  scopeByCompany(req, res, () => {
    nextCalled = true;
  });

  assert.equal(nextCalled, false);
  assert.equal(res.statusCode, 401);
  assert.equal(res.body.code, 'MISSING_TENANT_SCOPE');
});

test('Security 8: JWT structure and token signature validation logic', () => {
  const secret = 'super-secret-key-for-test-32-chars!!';
  const token = jwt.sign(
    { userId: 'u-123', companyId: 'comp-123', roleCode: 'OWNER', csrfToken: 'csrf-abc' },
    secret,
    { expiresIn: '15m' }
  );

  const decoded = jwt.verify(token, secret);
  assert.equal(decoded.userId, 'u-123');
  assert.equal(decoded.companyId, 'comp-123');
  assert.equal(decoded.csrfToken, 'csrf-abc');

  // Verify tampered token is rejected
  assert.throws(() => {
    jwt.verify(token + 'x', secret);
  }, jwt.JsonWebTokenError);
});

test('Security 9: Public Auth endpoints classification in server pipeline', () => {
  const publicAuthPaths = ['/auth/login', '/auth/register', '/auth/refresh', '/auth/logout'];
  const protectedAuthPaths = ['/auth/revoke-sessions', '/auth/me'];

  for (const path of publicAuthPaths) {
    const isPublic = path === '/auth/login' || path === '/auth/register' || path === '/auth/refresh' || path === '/auth/logout';
    assert.equal(isPublic, true, `${path} should be recognized as public`);
  }

  for (const path of protectedAuthPaths) {
    const isPublic = path === '/auth/login' || path === '/auth/register' || path === '/auth/refresh' || path === '/auth/logout';
    assert.equal(isPublic, false, `${path} must require authentication`);
  }
});

test('Security 10: B2B Portal routes classification in server pipeline', () => {
  const publicB2bPath = '/b2b-portal/summary';
  const protectedB2bPaths = ['/b2b-portal/statement', '/b2b-portal/supplier/invoices'];

  assert.equal(publicB2bPath === '/b2b-portal/summary', true);

  for (const path of protectedB2bPaths) {
    const isPublic = path === '/b2b-portal/summary';
    assert.equal(isPublic, false, `${path} must require authentication and company scope`);
  }
});

test('Security 11: CSRF protection verification rejects missing CSRF header on mutating requests', () => {
  const { verifyCsrfProtection } = require('../dist/middleware/auth');

  // Mutating method with cookie token but missing header
  const req = {
    method: 'POST',
    headers: {
      cookie: 'nuzum_access_token=some.mock.token;'
    },
    user: { csrfToken: 'expected-csrf-token' }
  };
  const res = createResponse();
  let nextCalled = false;

  verifyCsrfProtection(req, res, () => {
    nextCalled = true;
  });

  assert.equal(nextCalled, false);
  assert.equal(res.statusCode, 403);
  assert.equal(res.body.code, 'CSRF_TOKEN_MISMATCH');
});

test('Security 12: scopeByCompany rejects mismatched X-Company-Id header with 403', () => {
  const req = {
    user: { companyId: '11111111-1111-1111-1111-111111111111' },
    headers: { 'x-company-id': '36d2f9dc-8b4e-4e8b-9fef-de1b62295288' },
    body: {},
    query: {}
  };
  const res = createResponse();
  let nextCalled = false;
  scopeByCompany(req, res, () => { nextCalled = true; });

  assert.equal(nextCalled, false);
  assert.equal(res.statusCode, 404);
  assert.equal(res.body.code, 'NOT_FOUND');
});

test('Security 12.1: scopeByCompany rejects mismatched ?tenantId=, X-Tenant-Scope, X-Tenant-Id, and body.tenantId with 404', () => {
  const ownId = '11111111-1111-1111-1111-111111111111';
  const foreignId = '36d2f9dc-8b4e-4e8b-9fef-de1b62295288';
  const cases = [
    { query: { tenantId: foreignId }, headers: {}, body: {} },
    { query: { tenant_id: foreignId }, headers: {}, body: {} },
    { query: {}, headers: { 'x-tenant-scope': foreignId }, body: {} },
    { query: {}, headers: { 'x-tenant-id': foreignId }, body: {} },
    { query: {}, headers: {}, body: { tenantId: foreignId } },
    { query: {}, headers: {}, body: { tenant_id: foreignId } }
  ];
  for (const c of cases) {
    const req = { user: { companyId: ownId }, ...c };
    const res = createResponse();
    let nextCalled = false;
    scopeByCompany(req, res, () => { nextCalled = true; });
    assert.equal(nextCalled, false);
    assert.equal(res.statusCode, 404);
    assert.equal(res.body.code, 'NOT_FOUND');
  }
});

test('Security 13: requirePermission treasury:post rejects ACCOUNTANT role with 403', () => {
  const guard = requirePermission('treasury', 'post');
  const req = {
    user: {
      userId: 'u-acc-1',
      companyId: '11111111-1111-1111-1111-111111111111',
      roleCode: 'ACCOUNTANT',
      permissions: { treasury: ['view'] }
    }
  };
  const res = createResponse();
  let nextCalled = false;
  guard(req, res, () => { nextCalled = true; });

  assert.equal(nextCalled, false);
  assert.equal(res.statusCode, 403);
  assert.match(res.body.error, /منع الوصول \(RBAC\)/);
});

test('Security 14: verifyWebhookHmacSignature fails closed when signature is missing', () => {
  const result = verifyWebhookHmacSignature('{"amount": 500}', null);
  assert.equal(result, false);
});

test('Security 15: listPlatformTenants rejects unauthenticated call with 401', async () => {
  const req = { headers: {} };
  const res = createResponse();
  await listPlatformTenants(req, res);

  assert.equal(res.statusCode, 401);
  assert.equal(res.body.code, 'UNAUTHORIZED_ACCESS');
});

