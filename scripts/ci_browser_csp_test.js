/**
 * CI Browser E2E Test Suite (Chrome CDP / Playwright Equivalent)
 * Automatically launches headless Chrome, logs in, navigates through core screens,
 * tests modal interactions, captures screenshots, and verifies 0 CSP violations and 0 JS runtime errors.
 */

const { spawn } = require('child_process');
const http = require('http');
const https = require('https');
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');

const CHROME_PATHS = [
  process.env.CHROME_BIN,
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium-browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].filter(Boolean);

// Public Cloudflare tunnel URL as default
const BASE_URL = process.env.BASE_URL || 'https://damaged-modes-february-qualify.trycloudflare.com';
const CDP_PORT = 9222;
const SCREENSHOTS_DIR = path.resolve(__dirname, '../erp_e2e_results');
if (!fs.existsSync(SCREENSHOTS_DIR)) {
  fs.mkdirSync(SCREENSHOTS_DIR, { recursive: true });
}

function findChromePath() {
  for (const p of CHROME_PATHS) {
    if (fs.existsSync(p)) return p;
  }
  throw new Error('Chrome/Chromium executable not found in standard paths.');
}

function httpGetJson(url) {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => {
        try {
          resolve(JSON.parse(data));
        } catch (e) {
          resolve(data);
        }
      });
    }).on('error', reject);
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

class CdpClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.ws = null;
    this.id = 1;
    this.callbacks = new Map();
    this.events = [];
    this.consoleErrors = [];
    this.cspViolations = [];
  }

  connect() {
    return new Promise((resolve, reject) => {
      this.ws = new WebSocket(this.wsUrl);
      this.ws.onopen = () => resolve();
      this.ws.onerror = (err) => reject(err);
      this.ws.onmessage = (msg) => {
        const payload = JSON.parse(msg.data);
        if (payload.id && this.callbacks.has(payload.id)) {
          const cb = this.callbacks.get(payload.id);
          this.callbacks.delete(payload.id);
          if (payload.error) cb.reject(new Error(payload.error.message));
          else cb.resolve(payload.result);
        } else if (payload.method) {
          this.handleEvent(payload.method, payload.params);
        }
      };
    });
  }

  handleEvent(method, params) {
    const isIgnoredError = (t) => {
      return (
        t.includes('401') ||
        t.includes('Unauthorized') ||
        t.includes('ERR_CERT_AUTHORITY_INVALID') ||
        t.includes('favicon.ico') ||
        t.includes('ERR_CONNECTION_RESET') ||
        t.includes('ERR_ABORTED')
      );
    };

    if (method === 'Runtime.consoleAPICalled') {
      if (params.type === 'error') {
        const text = params.args.map((a) => a.value || a.description || '').join(' ');
        if (text.includes('Content Security Policy') || text.includes('CSP') || text.includes('violates')) {
          this.cspViolations.push(text);
        } else if (!isIgnoredError(text)) {
          this.consoleErrors.push(text);
        }
      }
    } else if (method === 'Runtime.exceptionThrown') {
      const desc = params.exceptionDetails?.exception?.description || params.exceptionDetails?.text || 'Uncaught error';
      if (!isIgnoredError(desc)) {
        this.consoleErrors.push(desc);
      }
    } else if (method === 'Log.entryAdded') {
      const entry = params.entry || {};
      const text = entry.text || '';
      if (text.includes('Content Security Policy') || text.includes('violates the following Content Security Policy') || text.includes('Refused to')) {
        this.cspViolations.push(text);
      } else if (entry.level === 'error') {
        if (!isIgnoredError(text)) {
          this.consoleErrors.push(text);
        }
      }
    }
  }

  send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const reqId = this.id++;
      this.callbacks.set(reqId, { resolve, reject });
      this.ws.send(JSON.stringify({ id: reqId, method, params }));
    });
  }

  async eval(expression) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    return res.result?.value;
  }

  async waitForPageReady(timeoutMs = 15000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const ready = await this.eval(`Boolean(document.readyState === 'complete' && document.body && document.body.innerHTML.length > 5000)`);
      if (ready) return true;
      await sleep(350);
    }
    return false;
  }

  async waitForSelector(selector, timeoutMs = 15000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const found = await this.eval(`Boolean(document.querySelector(${JSON.stringify(selector)}))`);
      if (found) return true;
      await sleep(350);
    }
    throw new Error(`Timeout waiting for selector: ${selector}`);
  }

  async waitForFunction(fnBodyStr, timeoutMs = 15000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const res = await this.eval(`Boolean((${fnBodyStr})())`);
      if (res) return true;
      await sleep(350);
    }
    throw new Error(`Timeout waiting for condition: ${fnBodyStr}`);
  }

  async takeScreenshot(filename) {
    const res = await this.send('Page.captureScreenshot', { format: 'png' });
    const fullPath = path.join(SCREENSHOTS_DIR, filename);
    fs.writeFileSync(fullPath, Buffer.from(res.data, 'base64'));
    return fullPath;
  }
}

async function runBrowserCspTest() {
  console.log('===============================================================');
  console.log('   CI PLAYWRIGHT / CDP BROWSER VERIFICATION SUITE             ');
  console.log(`   TARGET ENDPOINT: ${BASE_URL}                              `);
  console.log('===============================================================\n');

  const chromeExe = findChromePath();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nuzum_chrome_ci_'));
  console.log(`[CHROME] Launching headless Chrome from: ${chromeExe}`);
  console.log(`[PROFILE] User Data Dir: ${tmpDir}`);

  const chromeProc = spawn(
    chromeExe,
    [
      '--headless=new',
      `--remote-debugging-port=${CDP_PORT}`,
      `--user-data-dir=${tmpDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-gpu',
      '--ignore-certificate-errors',
      '--allow-insecure-localhost',
      '--window-size=1440,900',
      'about:blank',
    ],
    { stdio: 'ignore' }
  );

  const cleanup = () => {
    try {
      chromeProc.kill('SIGTERM');
    } catch (e) {}
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch (e) {}
  };

  process.on('exit', cleanup);
  process.on('SIGINT', () => {
    cleanup();
    process.exit(1);
  });

  try {
    // Wait for CDP endpoint to be ready
    let target = null;
    for (let i = 0; i < 20; i++) {
      await sleep(300);
      try {
        const tabs = await httpGetJson(`http://127.0.0.1:${CDP_PORT}/json/list`);
        if (Array.isArray(tabs) && tabs.length > 0) {
          target = tabs[0];
          break;
        }
      } catch (e) {}
    }

    if (!target || !target.webSocketDebuggerUrl) {
      throw new Error('Failed to connect to Chrome DevTools Protocol.');
    }

    console.log(`[CDP] Connected to browser tab: ${target.webSocketDebuggerUrl}`);
    const client = new CdpClient(target.webSocketDebuggerUrl);
    await client.connect();

    await client.send('Page.enable');
    await client.send('Runtime.enable');
    await client.send('Log.enable');
    await client.send('Page.addScriptToEvaluateOnNewDocument', { source: 'window.__TEST__ = true;' });

    const testResults = [];

    // Helper to test a screen
    async function testScreen(screenName, url, screenshotFile, setupAction = null, postAssert = null) {
      console.log(`\n>>> Testing Screen: ${screenName}`);
      console.log(`    URL: ${url}`);
      const beforeCsp = client.cspViolations.length;
      const beforeErr = client.consoleErrors.length;

      if (url && !url.includes('#')) {
        await client.send('Page.navigate', { url });
        await client.waitForPageReady();
      } else if (url && url.includes('#')) {
        await client.eval(`window.location.href = ${JSON.stringify(url)};`);
        await sleep(1500);
      }

      if (setupAction) {
        await setupAction();
        await sleep(1000);
      }

      let customCheck = 'PASS';
      if (postAssert) {
        try {
          await postAssert();
        } catch (e) {
          customCheck = `FAIL: ${e.message}`;
        }
      }

      const screenCsp = client.cspViolations.slice(beforeCsp);
      const screenErr = client.consoleErrors.slice(beforeErr);

      let savedScreenshot = null;
      if (screenshotFile) {
        try {
          savedScreenshot = await client.takeScreenshot(screenshotFile);
          console.log(`    Screenshot saved: ${screenshotFile}`);
        } catch (e) {
          console.warn(`    Failed to take screenshot: ${e.message}`);
        }
      }

      const pass = screenCsp.length === 0 && screenErr.length === 0 && customCheck === 'PASS';
      testResults.push({
        screen: screenName,
        url,
        cspViolations: screenCsp.length,
        consoleErrors: screenErr.length,
        distinctiveElement: customCheck,
        screenshot: screenshotFile,
        pass,
      });

      console.log(`    CSP Violations: ${screenCsp.length}`);
      if (screenCsp.length > 0) console.log('      Details:', screenCsp);
      console.log(`    Console Errors: ${screenErr.length}`);
      if (screenErr.length > 0) console.log('      Details:', screenErr);
      console.log(`    Status: ${pass ? 'PASSED [OK]' : 'FAILED [X]'}`);

      assert.strictEqual(pass, true, `Screen "${screenName}" failed verification: ${customCheck}`);
    }

    // 1. Screen: Public Marketing Website
    await testScreen(
      '1. Marketing Website',
      `${BASE_URL}/website.html`,
      'screen_1_marketing_website.png',
      null,
      async () => {
        await client.waitForSelector('header');
        const title = await client.eval('document.title');
        if (!title || !title.includes('نُـظُـم')) throw new Error('Title mismatch on marketing website');
      }
    );

    // 2. Screen: Login Portal
    await testScreen(
      '2. Login Portal Screen',
      `${BASE_URL}/index.html`,
      'screen_2_login_portal.png',
      null,
      async () => {
        await client.waitForFunction(`() => Boolean(window.__nuzumAppLoaded === true)`);
        await client.waitForSelector('#authPortalOverlay');
        await client.waitForSelector('#portalLoginBtn');
        console.log('    [ASSERT] Verified #authPortalOverlay & #portalLoginBtn in DOM');
      }
    );

    // 3. Screen: Authenticated Dashboard (Login as owner1)
    await testScreen(
      '3. Authenticated Dashboard (Owner Session)',
      `${BASE_URL}/index.html#dashboard`,
      'screen_3_dashboard_owner.png',
      async () => {
        await client.waitForFunction(`() => Boolean(window.__nuzumAppLoaded === true)`);
        await client.eval(`
          (async () => {
            const compInput = document.getElementById('portalCompanyNumber');
            const userInput = document.getElementById('portalUsername');
            const passInput = document.getElementById('portalPassword');
            if (compInput) compInput.value = '00000001';
            if (userInput) userInput.value = 'owner1';
            if (passInput) passInput.value = 'Owner@2026!';
            if (typeof window.submitExternalLogin === 'function') {
              await window.submitExternalLogin();
            } else {
              const form = document.getElementById('authLoginForm');
              if (form) form.dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
            }
          })()
        `);
      },
      async () => {
        await client.waitForFunction(`() => Boolean(window.state && window.state.currentUser && window.state.currentUser.username === 'owner1')`);
        await client.waitForSelector('#sidebarButtonsContainer');
        const roleBadge = await client.eval('document.getElementById("activeRoleBadge")?.textContent');
        console.log(`    [ASSERT] Logged in as owner1. Active Role Badge: ${roleBadge}`);
      }
    );

    // 4. Screen: Partners Subsystem (Customers & Suppliers)
    await testScreen(
      '4. Partners Subsystem (Customers & Suppliers)',
      `${BASE_URL}/index.html#partners`,
      'screen_4_partners_subsystem.png',
      async () => {
        await client.eval(`
          window.location.hash = '#partners';
          if (typeof switchTab === 'function') switchTab('partners');
        `);
      },
      async () => {
        await client.waitForFunction(`() => window.state && window.state.activeTab === 'partners'`);
        await client.waitForSelector('button[data-action="openAddPartnerModal()"]');
        await client.waitForFunction(`() => document.body.innerText.includes('إدارة العملاء والموردين وكشوف الحسابات')`);
        console.log('    [ASSERT] Verified Partners Table and Add Button in DOM');
      }
    );

    // 5. Screen: Invoices Subsystem (Electronic Invoicing & AI Sandbox)
    await testScreen(
      '5. Invoices Subsystem (ETA & ZATCA Sandbox)',
      `${BASE_URL}/index.html#einvoice`,
      'screen_5_invoices_subsystem.png',
      async () => {
        await client.eval(`
          window.location.hash = '#einvoice';
          if (typeof switchTab === 'function') switchTab('einvoice');
        `);
      },
      async () => {
        await client.waitForFunction(`() => window.state && window.state.activeTab === 'einvoice'`);
        await client.waitForSelector('button[data-action="openTaxCredentialsModal()"]');
        await client.waitForFunction(`() => document.body.innerText.includes('منظومة الفاتورة الإلكترونية والمستشار الضريبي')`);
        console.log('    [ASSERT] Verified E-Invoice Lab Banner & Tax Credentials button in DOM');
      }
    );

    // 6. Screen: Fleet Logistics & CRM Subsystem
    await testScreen(
      '6. Fleet Logistics & CRM Subsystem',
      `${BASE_URL}/index.html#crm_logistics`,
      'screen_6_fleet_logistics.png',
      async () => {
        await client.eval(`
          window.location.hash = '#crm_logistics';
          if (typeof switchTab === 'function') switchTab('crm_logistics');
        `);
      },
      async () => {
        await client.waitForFunction(`() => window.state && window.state.activeTab === 'crm_logistics'`);
        await client.waitForSelector('button[data-action="openNewCrmDealModal()"]');
        await client.waitForSelector('button[data-action="openNewShipmentModal()"]');
        await client.waitForFunction(`() => document.body.innerText.includes('الأسطول والشحن اللوجستي')`);
        console.log('    [ASSERT] Verified CRM Deals, Fleet Shipments, and Logistics Header in DOM');
      }
    );

    // 7. Interactive Test: Modal Open & Close Responsiveness
    await testScreen(
      '7. Modal Open & Close Responsiveness',
      `${BASE_URL}/index.html#modal-license`,
      'screen_7_modal_responsiveness.png',
      async () => {
        await client.eval(`
          window.location.hash = '#modal-license';
          if (typeof openLicenseActivationModal === 'function') {
            openLicenseActivationModal();
          }
        `);
      },
      async () => {
        await client.waitForFunction(`() => !document.getElementById("appModal").classList.contains("hidden")`);
        const modalTitle = await client.eval('document.getElementById("modalTitle")?.textContent');
        console.log(`    [ASSERT] Modal is OPEN with Title: "${modalTitle}"`);
        await client.takeScreenshot('screen_7a_modal_open.png');

        // Click close
        await client.eval('document.getElementById("appModalCloseBtn").click();');
        await client.waitForFunction(`() => document.getElementById("appModal").classList.contains("hidden")`);
        console.log('    [ASSERT] Modal successfully CLOSED via close button click');
        await client.takeScreenshot('screen_7b_modal_closed.png');
      }
    );

    console.log('\n===============================================================');
    console.log('   CI BROWSER SUITE SUMMARY RESULTS                           ');
    console.log('===============================================================\n');
    console.table(testResults);

    const totalCsp = testResults.reduce((acc, r) => acc + r.cspViolations, 0);
    const totalErrors = testResults.reduce((acc, r) => acc + r.consoleErrors, 0);
    const allPassed = testResults.every((r) => r.pass);

    console.log(`TOTAL CSP VIOLATIONS: ${totalCsp}`);
    console.log(`TOTAL RUNTIME ERRORS: ${totalErrors}`);
    console.log(`OVERALL CI GATE: ${allPassed ? 'ALL TESTS PASSED WITH STRICT ASSERTS' : 'FAILED'}`);

    assert.strictEqual(allPassed, true, 'One or more screens failed verification');
    assert.strictEqual(totalCsp, 0, `Expected 0 CSP violations, got ${totalCsp}`);
    assert.strictEqual(totalErrors, 0, `Expected 0 runtime errors, got ${totalErrors}`);
  } finally {
    cleanup();
  }
}

runBrowserCspTest().catch((err) => {
  console.error('[FATAL ERROR]', err.message);
  process.exit(1);
});
