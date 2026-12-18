const http = require('http');
const path = require('path');
const fs = require('fs');
const assert = require('assert');
const { Pool } = require('pg');
const bcrypt = require('bcryptjs');

const BASE_URL = 'http://127.0.0.1:4000';
const COMPANY_REF = '00000001';

// Read database URL
const envCandidates = [
  path.resolve(__dirname, '../.env.local'),
  path.resolve(__dirname, '../backend/.env.local'),
  path.resolve(__dirname, '../.env'),
];
for (const envPath of envCandidates) {
  if (fs.existsSync(envPath)) {
    const envContent = fs.readFileSync(envPath, 'utf8');
    envContent.split('\n').forEach((line) => {
      const match = line.match(/^\s*([\w.-]+)\s*=\s*(.*)?\s*$/);
      if (match) {
        let val = (match[2] || '').trim();
        if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
          val = val.slice(1, -1);
        }
        process.env[match[1]] = val;
      }
    });
  }
}

function request(method, reqPath, body = null, headers = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(reqPath, BASE_URL);
    const reqHeaders = { ...headers };
    let postData = null;
    if (body) {
      postData = typeof body === 'string' ? body : JSON.stringify(body);
      reqHeaders['Content-Type'] = 'application/json';
      reqHeaders['Content-Length'] = Buffer.byteLength(postData);
    }
    const req = http.request(
      url,
      {
        method,
        headers: reqHeaders,
      },
      (res) => {
        let data = '';
        res.on('data', (chunk) => (data += chunk));
        res.on('end', () => {
          let json = null;
          try {
            json = JSON.parse(data);
          } catch (e) {
            json = data;
          }
          resolve({ status: res.statusCode, headers: res.headers, body: json });
        });
      }
    );
    req.on('error', reject);
    if (postData) req.write(postData);
    req.end();
  });
}

async function login(username, password) {
  const res = await request('POST', '/api/v1/auth/mobile/login', {
    companyNumber: COMPANY_REF,
    username: username,
    password: password,
    deviceId: 'audit-runner-test-device-1234',
  });
  if (res.status !== 200 || !res.body.token) {
    throw new Error(`Login failed for ${username} (${res.status}): ${JSON.stringify(res.body)}`);
  }
  return res.body.token;
}

async function runTests() {
  console.log('===============================================================');
  console.log('   ROUND 6 COMPREHENSIVE VERIFICATION & AUDIT SUITE           ');
  console.log('===============================================================\n');

  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  pool.on('error', (err) => console.warn('[POOL NOTICE]', err.message));
  const client = await pool.connect();
  client.on('error', (err) => console.warn('[CLIENT NOTICE]', err.message));
  const compId = '11111111-1111-1111-1111-111111111111';

  try {
    // Ensure salesman1 password is set to Sales@2026!
    const salesHash = await bcrypt.hash('Sales@2026!', 10);
    await client.query("UPDATE users SET password_hash = $1, is_active = true WHERE company_id = $2 AND username = 'salesman1'", [salesHash, compId]);

    // Ensure a test product ITEM-POS-001 exists for POS test with valid configuration & stock
    const branchRes = await client.query("SELECT id FROM branches WHERE company_id = $1 LIMIT 1", [compId]);
    const branchId = branchRes.rows[0].id;
    await client.query(
      `INSERT INTO products (company_id, branch_id, sku, name_ar, category, cost_price, selling_price, current_qty, eta_code_type, eta_item_code, eta_unit_type, eta_tax_type, eta_tax_sub_type, default_tax_rate)
       VALUES ($1, $2, 'ITEM-POS-001', 'منتج تجريبي كاشير', 'عام', 50, 100, 10000, 'EGS', 'EG-310492881-POS', 'EA', 'T1', 'V009', 14.00)
       ON CONFLICT (company_id, sku) DO UPDATE SET
         selling_price = 100,
         cost_price = 50,
         current_qty = 10000,
         eta_code_type = 'EGS',
         eta_item_code = 'EG-310492881-POS',
         eta_unit_type = 'EA',
         eta_tax_type = 'T1',
         eta_tax_sub_type = 'V009',
         default_tax_rate = 14.00`,
      [compId, branchId]
    );

    // --------------------------------------------------------------------------
    // TEST 1: Sensitive Employee Fields Whitelist Projection
    // --------------------------------------------------------------------------
    console.log('>>> TEST 1: Sensitive Employee Fields Whitelist Projection');
    const sensitiveKeys = [
      'base_salary',
      'allowances',
      'bank_iban',
      'bank_account_number',
      'national_id',
      'insurance_wage',
      'biometric_pin',
      'social_insurance_deduction',
    ];

    const testRoles = [
      { user: 'accountant1', pass: 'Accountant@2026!', shouldHaveSensitive: false, role: 'ACCOUNTANT' },
      { user: 'viewer1', pass: 'Viewer@2026!', shouldHaveSensitive: false, role: 'VIEWER' },
      { user: 'salesman1', pass: 'Sales@2026!', shouldHaveSensitive: false, role: 'SALESMAN' },
      { user: 'qa_xss_admin', pass: 'Admin@2026!', shouldHaveSensitive: false, role: 'ADMIN' },
      { user: 'driver1', pass: 'Driver@2026!', shouldHaveSensitive: false, role: 'DRIVER' },
      { user: 'owner1', pass: 'Owner@2026!', shouldHaveSensitive: true, role: 'OWNER' },
    ];

    for (const t of testRoles) {
      const token = await login(t.user, t.pass);
      const res = await request('GET', '/api/v1/hr/employees', null, {
        Authorization: `Bearer ${token}`,
      });

      if (t.role === 'VIEWER' || t.role === 'DRIVER' || t.role === 'SALESMAN') {
        assert.strictEqual(res.status, 403, `${t.role} must be restricted with 403`);
        console.log(`  [OK] ${t.role} (${t.user}): Access correctly restricted (status ${res.status})`);
        continue;
      }

      assert.strictEqual(res.status, 200, `${t.role} must receive status 200`);
      assert.ok(Array.isArray(res.body.employees), 'employees property must be an array');
      const emp = res.body.employees[0] || {};
      const leakedKeys = sensitiveKeys.filter((k) => Object.prototype.hasOwnProperty.call(emp, k));
      if (t.shouldHaveSensitive) {
        assert.ok(leakedKeys.length > 0, `${t.role} (${t.user}) must be authorized to view payroll fields`);
        console.log(`  [OK] ${t.role} (${t.user}): Authorized to view payroll fields (${leakedKeys.join(', ')})`);
      } else {
        assert.strictEqual(leakedKeys.length, 0, `${t.role} (${t.user}) must not expose sensitive keys: ${leakedKeys.join(', ')}`);
        console.log(`  [OK] ${t.role} (${t.user}): Zero sensitive fields exposed in JSON keys! (Public fields only: ${Object.keys(emp).join(', ')})`);
      }
    }

    // --------------------------------------------------------------------------
    // TEST 2: POS Zod Schema, Shift Enforcement & Ceilings
    // --------------------------------------------------------------------------
    console.log('\n>>> TEST 2: POS Rules & Cash Shift Enforcement');
    const ownerToken = await login('owner1', 'Owner@2026!');

    // 2a. Cash sale without shift should be rejected with 422 NO_OPEN_SHIFT
    await client.query("UPDATE pos_shifts SET status = 'CLOSED', closed_at = NOW() WHERE company_id = $1 AND cashier_id = (SELECT id FROM users WHERE company_id = $1 AND username = 'owner1') AND status = 'OPEN'", [compId]);

    const noShiftRes = await request(
      'POST',
      '/api/v1/pos/checkout',
      {
        branchId,
        idempotencyKey: 'pos-test-idempotency-no-shift-1',
        items: [{ sku: 'ITEM-POS-001', qty: 1 }],
      },
      { Authorization: `Bearer ${ownerToken}` }
    );
    console.log(`  2a. Cash checkout without open shift: status = ${noShiftRes.status}, code = ${noShiftRes.body?.code}`);
    assert.strictEqual(noShiftRes.status, 422, 'Cash checkout without shift must return 422');
    assert.strictEqual(noShiftRes.body?.code, 'NO_OPEN_SHIFT', 'Error code must be NO_OPEN_SHIFT');
    console.log('  [OK] Correctly rejected with 422 NO_OPEN_SHIFT');

    // 2b. Quantity limit (> 1000)
    const hugeQtyRes = await request(
      'POST',
      '/api/v1/pos/checkout',
      {
        branchId,
        idempotencyKey: 'pos-test-idempotency-qty-limit-1',
        items: [{ sku: 'ITEM-POS-001', qty: 1001 }],
      },
      { Authorization: `Bearer ${ownerToken}` }
    );
    console.log(`  2b. Qty = 1001 checkout: status = ${hugeQtyRes.status}, code = ${hugeQtyRes.body?.code}`);
    assert.strictEqual(hugeQtyRes.status, 400, 'Qty > 1000 must return 400');
    assert.strictEqual(hugeQtyRes.body?.code, 'VALIDATION_ERROR', 'Error code must be VALIDATION_ERROR');
    console.log('  [OK] Correctly rejected with 400 VALIDATION_ERROR (Zod max 1000 qty enforcement)');

    // 2c. Open a shift and test single transaction > 500,000 ceiling
    await client.query("UPDATE products SET selling_price = 600000 WHERE company_id = $1 AND sku = 'ITEM-POS-001'", [compId]);
    const openShiftRes = await request(
      'POST',
      '/api/v1/pos/shifts/open',
      { branchId, openingBalance: 1000 },
      { Authorization: `Bearer ${ownerToken}` }
    );
    assert.strictEqual(openShiftRes.status, 201, 'Shift must open with 201');
    const openedShiftId = openShiftRes.body?.shift?.id;
    console.log(`  Shift opened: status = 201, shiftId = ${openedShiftId}`);

    const hugeAmountRes = await request(
      'POST',
      '/api/v1/pos/checkout',
      {
        branchId,
        idempotencyKey: 'pos-test-idempotency-huge-amount-1',
        items: [{ sku: 'ITEM-POS-001', qty: 1 }],
      },
      { Authorization: `Bearer ${ownerToken}` }
    );
    console.log(`  2c. Total 600,000 transaction: status = ${hugeAmountRes.status}, code = ${hugeAmountRes.body?.code}`);
    assert.strictEqual(hugeAmountRes.status, 422, 'Total > 500k must return 422');
    assert.strictEqual(hugeAmountRes.body?.code, 'POS_TRANSACTION_LIMIT_EXCEEDED', 'Error code must be POS_TRANSACTION_LIMIT_EXCEEDED');
    console.log('  [OK] Correctly rejected with 422 POS_TRANSACTION_LIMIT_EXCEEDED');

    // 2d. Shift cumulative ceiling > 1,000,000 (POS_SHIFT_LIMIT_EXCEEDED)
    await client.query("UPDATE pos_shifts SET total_cash_sales = 950000 WHERE id = $1", [openedShiftId]);
    await client.query("UPDATE products SET selling_price = 100000 WHERE company_id = $1 AND sku = 'ITEM-POS-001'", [compId]);

    const shiftLimitRes = await request(
      'POST',
      '/api/v1/pos/checkout',
      {
        branchId,
        idempotencyKey: 'pos-test-idempotency-shift-limit-1',
        items: [{ sku: 'ITEM-POS-001', qty: 1 }],
      },
      { Authorization: `Bearer ${ownerToken}` }
    );
    console.log(`  2d. Shift cumulative ceiling (> 1,000,000): status = ${shiftLimitRes.status}, code = ${shiftLimitRes.body?.code}`);
    assert.strictEqual(shiftLimitRes.status, 422, 'Cumulative shift sales > 1M must return 422');
    assert.strictEqual(shiftLimitRes.body?.code, 'POS_SHIFT_LIMIT_EXCEEDED', 'Error code must be POS_SHIFT_LIMIT_EXCEEDED');
    console.log('  [OK] Correctly rejected with 422 POS_SHIFT_LIMIT_EXCEEDED');

    // Reset product price
    await client.query("UPDATE products SET selling_price = 100 WHERE company_id = $1 AND sku = 'ITEM-POS-001'", [compId]);

    // --------------------------------------------------------------------------
    // TEST 3: Unified 404 Error Format
    // --------------------------------------------------------------------------
    console.log('\n>>> TEST 3: Unified 404 Error Format { code, field, message, error, requestId }');
    const fakeId = '00000000-0000-0000-0000-000000000000';
    const notFoundEndpoints = [
      { name: 'Invoice', method: 'GET', path: `/api/v1/sales/invoices/${fakeId}`, body: null, expectedCode: 'INVOICE_NOT_FOUND', field: 'id' },
      { name: 'Vehicle', method: 'PUT', path: `/api/v1/fleet/vehicles/${fakeId}`, body: { licenseNumber: 'ABC-123' }, expectedCode: 'VEHICLE_NOT_FOUND', field: 'vanId' },
      { name: 'Trip', method: 'POST', path: `/api/v1/fleet/trips/${fakeId}/archive`, body: {}, expectedCode: 'TRIP_NOT_FOUND', field: 'tripId' },
      { name: 'Partner', method: 'PUT', path: `/api/v1/partners/${fakeId}`, body: { nameAr: 'تحديث شريك غير موجود' }, expectedCode: 'PARTNER_NOT_FOUND', field: 'partnerId' },
    ];

    for (const ep of notFoundEndpoints) {
      const res = await request(ep.method, ep.path, ep.body, { Authorization: `Bearer ${ownerToken}` });
      const b = res.body || {};
      const hasCode = b.code === ep.expectedCode;
      const hasField = b.field === ep.field;
      const hasMsg = typeof b.message === 'string' && b.message.length > 0;
      const hasReqId = typeof b.requestId === 'string' && b.requestId.length > 0;
      assert.strictEqual(res.status, 404, `${ep.name} must return 404`);
      assert.strictEqual(b.code, ep.expectedCode, `${ep.name} code must be ${ep.expectedCode}`);
      assert.strictEqual(b.field, ep.field, `${ep.name} field must be ${ep.field}`);
      assert.ok(hasMsg, `${ep.name} message must not be empty`);
      assert.ok(hasReqId, `${ep.name} requestId must not be empty`);
      console.log(`  [OK] ${ep.name} 404 Unified: code=${b.code}, field=${b.field}, reqId=${b.requestId.slice(0, 8)}...`);
    }

    // --------------------------------------------------------------------------
    // TEST 4: Account Lockout - Dual Counter (Account + IP) & Ghost Account
    // --------------------------------------------------------------------------
    console.log('\n>>> TEST 4: Account Lockout - Dual Counter & Ghost Timing Parity');
    const realUser = 'qa_lock_test_user_r6';
    const ghostUser = 'ghost_audit_user_r6';

    // Ensure realUser exists
    const existingLockUser = await client.query("SELECT id FROM users WHERE company_id = $1 AND username = $2", [compId, realUser]);
    if (existingLockUser.rows.length === 0) {
      await client.query(
        `INSERT INTO users (company_id, branch_id, username, full_name, email, role_id, password_hash, is_active)
         VALUES ($1, $2, $3, 'مستخدم اختبار القفل', 'locktest_r6@example.com', (SELECT id FROM roles WHERE company_id = $1 LIMIT 1), 'hash', true)`,
        [compId, branchId, realUser]
      );
    } else {
      await client.query("UPDATE users SET failed_login_attempts = 0, locked_until = NULL WHERE id = $1", [existingLockUser.rows[0].id]);
    }

    // Test 12 attempts from 12 distinct IPs against real user
    console.log('  Testing 12 attempts against REAL user from 12 distinct IPs...');
    let realLockedAttempt = null;
    for (let i = 1; i <= 12; i++) {
      const ip = `198.51.200.${i}`;
      const res = await request(
        'POST',
        '/api/v1/auth/mobile/login',
        {
          companyNumber: COMPANY_REF,
          username: realUser,
          password: 'WrongPassword123!',
          deviceId: 'device-lock-test-dual',
        },
        { 'cf-connecting-ip': ip }
      );
      if (res.status === 429 && res.body?.code === 'ACCOUNT_LOCKED') {
        if (realLockedAttempt === null) realLockedAttempt = i;
      }
    }
    console.log(`  -> Real user locked at attempt #${realLockedAttempt} with 429 ACCOUNT_LOCKED`);

    // Test 12 attempts from 12 distinct IPs against GHOST user
    console.log('  Testing 12 attempts against GHOST user from 12 distinct IPs...');
    let ghostLockedAttempt = null;
    for (let i = 1; i <= 12; i++) {
      const ip = `198.51.200.${i + 30}`;
      const res = await request(
        'POST',
        '/api/v1/auth/mobile/login',
        {
          companyNumber: COMPANY_REF,
          username: ghostUser,
          password: 'WrongPassword123!',
          deviceId: 'device-lock-test-dual',
        },
        { 'cf-connecting-ip': ip }
      );
      if (res.status === 429 && res.body?.code === 'ACCOUNT_LOCKED') {
        if (ghostLockedAttempt === null) ghostLockedAttempt = i;
      }
    }
    console.log(`  -> Ghost user locked at attempt #${ghostLockedAttempt} with 429 ACCOUNT_LOCKED`);

    assert.strictEqual(realLockedAttempt, 10, 'Real user must lock at attempt #10');
    assert.strictEqual(ghostLockedAttempt, 10, 'Ghost user must lock at attempt #10');
    console.log(`  [OK] PERFECT PARITY: Both real and ghost users locked at attempt #10!`);

    // Cleanup / Unlock test users after test
    await pool.query("UPDATE users SET failed_login_attempts = 0, locked_until = NULL WHERE company_id = $1 AND username IN ($2, 'owner1')", [compId, realUser]);

    // --------------------------------------------------------------------------
    // TEST 5: Rate Limiter Error Message Format (في الساعة)
    // --------------------------------------------------------------------------
    console.log('\n>>> TEST 5: Rate Limiter Error Message Format (في الساعة)');
    const testRateIp = '203.0.113.199';
    let rateLimitHit = false;
    let rateLimitMsg = '';
    for (let i = 1; i <= 6; i++) {
      const regRes = await request(
        'POST',
        '/api/v1/auth/register',
        {
          companyName: `Test Co ${i}`,
          companyNumber: `0000008${i}`,
          countryCode: 'EG',
          taxNumber: `12345678${i}`,
          adminEmail: `test${i}@co8${i}.com`,
          adminUsername: `admin${i}`,
          adminPassword: 'Password@2026!',
        },
        { 'cf-connecting-ip': testRateIp }
      );
      if (regRes.status === 429) {
        rateLimitHit = true;
        rateLimitMsg = regRes.body?.error || regRes.body?.message || '';
        console.log(`  Rate limit hit at attempt #${i}: status = 429, message = "${rateLimitMsg}"`);
        break;
      }
    }
    assert.ok(rateLimitHit, 'Registration rate limit must be triggered within 6 attempts');
    assert.ok(rateLimitMsg && rateLimitMsg.includes('في الساعة'), 'Rate limit message must contain "في الساعة"');
    console.log('  [OK] Rate limit message correctly states "في الساعة" (per hour)');

    console.log('\n===============================================================');
    console.log('   ALL VERIFICATION SUITE CHECKS COMPLETED SUCCESSFULLY       ');
    console.log('===============================================================\n');
  } finally {
    try { client.release(); } catch (_) {}
    try { await pool.end(); } catch (_) {}
  }
}

runTests().catch((err) => {
  console.error('Fatal test error:', err);
  process.exit(1);
});
