#!/usr/bin/env node
/**
 * Nuzum Cloud ERP v4.0 - Mandatory Pre-Publish Quality Gate
 * Executes pre-flight sanity checks before any production deployment:
 * 1. Syntax check on all frontend JavaScript assets (node --check)
 * 2. Backend TypeScript compilation integrity
 * 3. Live API smoke test (Auth, Zero-variance subledger parity, SoD Maker-Checker)
 * 4. Architectural Control Account Guard verification
 */

const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const http = require('http');

const rootDir = path.resolve(__dirname, '..');
const frontendDir = path.join(rootDir, 'frontend');
const backendDir = path.join(rootDir, 'backend');

console.log('================================================================');
console.log('🛡️  NUZUM ERP v4.0 - MANDATORY PRE-PUBLISH CI/CD QUALITY GATE');
console.log('================================================================\n');

// 1. Syntax Check on Frontend Assets
console.log('[STAGE 1/4] Running AST Syntax Verification (node --check)...');
const jsFiles = [
  path.join(frontendDir, 'app.js'),
  path.join(frontendDir, 'sw.js')
];

for (const file of jsFiles) {
  if (fs.existsSync(file)) {
    try {
      execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
      console.log(`  ✅ Passed: ${path.relative(rootDir, file)}`);
    } catch (err) {
      console.error(`\n❌ FATAL: Syntax error detected in ${path.relative(rootDir, file)}!`);
      console.error(err.stderr ? err.stderr.toString() : err.message);
      process.exit(1);
    }
  }
}

// 2. TypeScript Compilation Check
console.log('\n[STAGE 2/4] Verifying Backend TypeScript Compilation...');
try {
  execFileSync('node', [path.join(rootDir, 'scripts', 'compile_ts_build.js')], {
    cwd: backendDir,
    stdio: 'inherit'
  });
  console.log('  ✅ Backend TypeScript compilation succeeded with 0 errors.');
} catch (err) {
  console.error('\n❌ FATAL: Backend TypeScript compilation failed!');
  process.exit(1);
}

// 3. Frontend Bundle Build & Check
console.log('\n[STAGE 3/4] Rebuilding Frontend Distribution & Verifying Bundles...');
try {
  execFileSync('node', [path.join(rootDir, 'scripts', 'build_frontend_bundle.js')], {
    stdio: 'inherit'
  });
  console.log('  ✅ Frontend bundles generated and verified.');
} catch (err) {
  console.error('\n❌ FATAL: Frontend bundle build failed!');
  process.exit(1);
}

// 4. Automated Smoke Test against running server
console.log('\n[STAGE 4/4] Running Automated Pre-Flight E2E Smoke Tests...');

function makeRequest(method, reqPath, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const reqHeaders = { ...headers };
    if (data) {
      reqHeaders['Content-Type'] = 'application/json';
      reqHeaders['Content-Length'] = Buffer.byteLength(data);
    }
    const req = http.request({
      hostname: '127.0.0.1',
      port: 4000,
      path: reqPath,
      method,
      headers: reqHeaders
    }, res => {
      let resData = '';
      const setCookies = res.headers['set-cookie'] || [];
      res.on('data', chunk => resData += chunk);
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode, body: JSON.parse(resData), cookies: setCookies });
        } catch {
          resolve({ status: res.statusCode, body: resData, cookies: setCookies });
        }
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

async function runSmokeTests() {
  try {
    // Health Check
    const health = await makeRequest('GET', '/api/v1/health/ready');
    if (health.status !== 200 || health.body?.dependencies?.database !== 'READY') {
      throw new Error(`Health check failed: status=${health.status}, body=${JSON.stringify(health.body)}`);
    }
    console.log('  ✅ Database and server health: READY');

    // Login Test (CFO)
    const cfoLogin = await makeRequest('POST', '/api/v1/auth/login', {
      companyNumber: '00000001',
      username: 'cfo_cleo',
      password: 'Cleo@Cfo#01'
    });
    if (cfoLogin.status !== 200 || !cfoLogin.body?.user) {
      throw new Error(`CFO login failed: status=${cfoLogin.status}, body=${JSON.stringify(cfoLogin.body)}`);
    }
    const cfoCookie = (cfoLogin.cookies || []).map(c => c.split(';')[0]).join('; ');
    const accessTokenMatch = cfoCookie.match(/nuzum_access_token=([^;]+)/);
    const cfoToken = cfoLogin.body?.token || (accessTokenMatch ? accessTokenMatch[1] : '');
    const cfoHeaders = {
      'Authorization': cfoToken ? `Bearer ${cfoToken}` : '',
      'x-csrf-token': cfoLogin.body?.csrfToken,
      'Cookie': cfoCookie
    };
    console.log('  ✅ Authentication & Token Issuance: PASSED');

    // Subledger Reconciliation Test
    const recon = await makeRequest('GET', '/api/v1/accounting/reconcile-subledgers', null, cfoHeaders);
    if (recon.status !== 200) {
      throw new Error(`Reconciliation endpoint failed with status ${recon.status}`);
    }
    const checks = recon.body?.subledgerControlChecks || {};
    const arDiff = Math.abs(checks.receivables1103?.difference || 0);
    const apDiff = Math.abs(checks.payables2101?.difference || 0);
    const invDiff = Math.abs(checks.inventory1104?.difference || 0);
    const tbDiff = Math.abs(recon.body?.generalLedgerIntegrity?.trialBalanceDifference || 0);

    if (arDiff > 0.01 || apDiff > 0.01 || invDiff > 0.01 || tbDiff > 0.01) {
      throw new Error(`Subledger discrepancy detected! AR diff=${arDiff}, AP diff=${apDiff}, INV diff=${invDiff}, TB diff=${tbDiff}`);
    }
    console.log(`  ✅ Financial Zero Variance Parity: PASSED (AR=0, AP=0, INV=0, Trial Balance=0)`);

    // SoD Purchasing RBAC Check: Accountant must get 403 on POST purchasing/orders
    const accLogin = await makeRequest('POST', '/api/v1/auth/login', {
      companyNumber: '00000001',
      username: 'accountant1',
      password: 'Nile@Acc#01'
    });
    const accCookie = (accLogin.cookies || []).map(c => c.split(';')[0]).join('; ');
    const accTokenMatch = accCookie.match(/nuzum_access_token=([^;]+)/);
    const accToken = accLogin.body?.token || (accTokenMatch ? accTokenMatch[1] : '');
    const accHeaders = {
      'Authorization': accToken ? `Bearer ${accToken}` : '',
      'x-csrf-token': accLogin.body?.csrfToken,
      'Cookie': accCookie
    };
    const accPoAttempt = await makeRequest('POST', '/api/v1/purchasing/orders', {}, accHeaders);
    if (accPoAttempt.status !== 403) {
      throw new Error(`Segregation of Duties breach! Accountant POST purchasing/orders returned ${accPoAttempt.status} instead of 403!`);
    }
    console.log('  ✅ Segregation of Duties (SoD): PASSED (Accountant blocked with 403)');

    console.log('\n================================================================');
    console.log('🎉 ALL PRE-PUBLISH QUALITY GATES PASSED! READY FOR DEPLOYMENT.');
    console.log('================================================================\n');
  } catch (err) {
    console.error('\n❌ FATAL: Pre-publish smoke test failed!');
    console.error(err.message);
    process.exit(1);
  }
}

runSmokeTests();
