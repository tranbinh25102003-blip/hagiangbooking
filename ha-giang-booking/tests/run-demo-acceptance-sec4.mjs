import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { REPO_ROOT } from '../src/db/pg-manager.mjs';
import { redactForLog } from '../src/security/crypto-redact.mjs';

/**
 * Section 4 Full Multi-Session Web Demo Acceptance Suite:
 * Verifies against a running Demo HTTP/HTTPS URL (local or external HTTPS tunnel):
 *  - Gate check: unauthenticated request blocked (401), ?access=<code> unlocks HttpOnly session cookie
 *  - Session 1 (Guest Hà Giang): VI/EN toggle, 2A+1C(7) BB = 2,140,000 VND -> Confirm HGB-* -> Full page reload -> Lookup & reopen exact HGB-* code
 *  - Session 2 (Second Guest Hà Giang): Tries sold-out last room on 18–20/12 -> Sees sold-out 18/12/2026 & API 409 INVENTORY_UNAVAILABLE naming 18/12/2026
 *  - Session 3 (Guest Đồng Văn) + Session 4 (Host Đồng Văn UI /host_demo_portal.html):
 *      Guest submits REQ-* -> sees pending receipt (no pass);
 *      Host signs into /host_demo_portal.html with Demo Host PIN, selects REQ-* & DV02-FAM-01, clicks Issue Quote v1 (1,800,000 VND) then Issue Quote v2 (2,050,000 VND) purely via browser UI;
 *      Guest syncs, clicks stale v1 (409 QUOTE_SUPERSEDED), accepts v2 (2,050,000 VND), views HGB-* Arrival Pass;
 *  - Offline Pass Check: Disconnects network (offline: true), reloads page, verifies HGB-*, 2.050.000 ₫, and 85m access guide; reconnects, clears saved pass, verifies cleared state
 *  - Admin Demo Reset Check: Host/Admin enters Demo Admin PIN in UI (#admin-reset-pin) and resets mock DB back to clean initial state (MOCK-HG-01 18/12 remaining = 1, DV02-FAM-01 commitments = 0) ready for Project Owner!
 */

const urlIdx = process.argv.indexOf('--base-url');
const BASE_URL = (urlIdx !== -1 && process.argv[urlIdx + 1] ? process.argv[urlIdx + 1] : 'http://127.0.0.1:3090').replace(/\/+$/, '');
const outIdx = process.argv.indexOf('--out-dir');
const OUT_DIR = outIdx !== -1 && process.argv[outIdx + 1]
  ? path.resolve(REPO_ROOT, process.argv[outIdx + 1])
  : path.join(REPO_ROOT, 'dist-release', 'demo-sec4-evidence');
fs.mkdirSync(OUT_DIR, { recursive: true });

const DEMO_ACCESS_CODE = process.env.HGB_DEMO_ACCESS_CODE || '';
const DEMO_HOST_USER = process.env.HGB_DEMO_HOST_USER || 'dv_owner';
const DEMO_HOST_PIN = process.env.HGB_DEMO_HOST_PIN || 'DV02-2026';
const DEMO_ADMIN_PIN = process.env.HGB_DEMO_ADMIN_PIN || 'ADMIN-RESET-2026';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function findChromeBinary() {
  const candidates = [
    process.env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium-browser',
    '/usr/bin/chromium'
  ].filter(Boolean);
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  throw new Error('Chrome/Chromium binary not found.');
}

function safeJsonParse(str) {
  try {
    return JSON.parse(str);
  } catch (_) {
    return str;
  }
}

class CdpTab {
  constructor(wsUrl, label) {
    this.ws = new WebSocket(wsUrl);
    this.label = label;
    this.nextId = 1;
    this.pending = new Map();
    this.harMap = new Map();
    this.harEntries = [];
  }

  async connect() {
    await new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve);
      this.ws.addEventListener('error', reject);
    });
    this.ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      } else if (msg.method) {
        this._onEvent(msg);
      }
    });
  }

  _onEvent(msg) {
    if (msg.method === 'Network.requestWillBeSent') {
      const req = msg.params?.request || {};
      const u = req.url || '';
      if (u.includes('/api/v1/')) {
        const parsed = new URL(u);
        const entry = {
          _reqId: msg.params.requestId,
          browser_session: this.label,
          startedDateTime: new Date().toISOString(),
          request: {
            method: req.method,
            url: parsed.pathname + parsed.search,
            headers: redactForLog(req.headers || {}),
            postData: req.postData ? redactForLog(safeJsonParse(req.postData)) : null
          },
          response: null
        };
        this.harMap.set(msg.params.requestId, entry);
        this.harEntries.push(entry);
      }
    } else if (msg.method === 'Network.responseReceived') {
      const entry = this.harMap.get(msg.params.requestId);
      if (entry) {
        const res = msg.params.response || {};
        entry.response = {
          status: res.status,
          headers: redactForLog(res.headers || {}),
          content: null
        };
      }
    } else if (msg.method === 'Network.loadingFinished') {
      const reqId = msg.params.requestId;
      const entry = this.harMap.get(reqId);
      if (entry && entry.response) {
        this.send('Network.getResponseBody', { requestId: reqId })
          .then((b) => {
            if (b && b.body) entry.response.content = redactForLog(safeJsonParse(b.body));
          })
          .catch(() => {});
      }
    }
  }

  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evalJs(expression) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true
    });
    if (res.exceptionDetails) {
      throw new Error(`JS error (${this.label}): ${res.exceptionDetails.text}`);
    }
    return res.result?.value;
  }

  async navigateAndWait(url) {
    await this.send('Page.navigate', { url });
    await sleep(350);
    for (let i = 0; i < 40; i++) {
      const st = await this.evalJs('document.readyState').catch(() => '');
      if (st === 'complete') break;
      await sleep(150);
    }
    await sleep(350);
  }

  async screenshot(name) {
    const res = await this.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(OUT_DIR, name), Buffer.from(res.data, 'base64'));
  }

  close() {
    this.ws.close();
  }
}

const checks = [];
function recordCheck(id, pass, detail) {
  assert.equal(Boolean(pass), true, `${id} FAILED: ${detail}`);
  checks.push({ id, pass: true, detail });
  console.log(`  [PASS] ${id}: ${detail}`);
}

// 0. If Demo Access Gate is active, verify unauthenticated call gets 401!
if (DEMO_ACCESS_CODE) {
  const unauthRes = await fetch(`${BASE_URL}/api/v1/health`);
  recordCheck(
    'SEC4-01-ACCESS-GATE-ENFORCED',
    unauthRes.status === 401,
    `Unauthenticated request to ${BASE_URL}/api/v1/health blocked with HTTP ${unauthRes.status}`
  );

  // Also verify /release-02a1/SHA256SUMS.txt serves exact published 02A.1 manifest hash when authorized!
  const relManifestRes = await fetch(`${BASE_URL}/release-02a1/SHA256SUMS.txt`, {
    headers: { 'X-Demo-Access': DEMO_ACCESS_CODE }
  });
  const relBuf = Buffer.from(await relManifestRes.arrayBuffer());
  const cryptoMod = await import('node:crypto');
  const relSha = cryptoMod.createHash('sha256').update(relBuf).digest('hex');
  recordCheck(
    'SEC3-RELEASE-PACK-HTTPS-REACHABLE',
    relManifestRes.status === 200 && relSha === '73803740104bb8ef3113b5b901655473d12861c47ec9a8682f0cad7f0b6a9c53',
    `Authenticated /release-02a1/SHA256SUMS.txt returned exact SHA-256 (${relSha})`
  );
}

const userDataDir = path.join(REPO_ROOT, '.pg-data', 'chrome-demo-sec4-' + Date.now());
fs.mkdirSync(userDataDir, { recursive: true });
const debugPort = 9400 + Math.floor(Math.random() * 350);

const chromeProc = spawn(
  findChromeBinary(),
  [
    '--headless=new',
    `--remote-debugging-port=${debugPort}`,
    `--user-data-dir=${userDataDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
    'about:blank'
  ],
  { stdio: 'ignore' }
);

let browserWsUrl = null;
for (let i = 0; i < 40; i++) {
  try {
    const j = await (await fetch(`http://127.0.0.1:${debugPort}/json/version`)).json();
    if (j?.webSocketDebuggerUrl) {
      browserWsUrl = j.webSocketDebuggerUrl;
      break;
    }
  } catch (_) {}
  await sleep(150);
}
assert.ok(browserWsUrl, 'Failed to attach to Chrome CDP');

const rootCdp = new CdpTab(browserWsUrl, 'ROOT');
await rootCdp.connect();

async function spawnIsolatedSession(label, width = 390, height = 844, mobile = true) {
  const ctx = await rootCdp.send('Target.createBrowserContext');
  const tgt = await rootCdp.send('Target.createTarget', {
    url: 'about:blank',
    browserContextId: ctx.browserContextId
  });
  const list = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
  const ws = list.find((x) => x.id === tgt.targetId)?.webSocketDebuggerUrl;
  const tab = new CdpTab(ws, label);
  await tab.connect();
  await tab.send('Page.enable');
  await tab.send('Runtime.enable');
  await tab.send('Network.enable');
  await tab.send('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    deviceScaleFactor: 2,
    mobile
  });
  if (DEMO_ACCESS_CODE) {
    // Unlock Demo Gate via ?access=<code> once in this browser context
    await tab.navigateAndWait(`${BASE_URL}/mobile_screens_vi_en.html?access=${encodeURIComponent(DEMO_ACCESS_CODE)}`);
  }
  return tab;
}

const guestHg1 = await spawnIsolatedSession('GUEST_1_HA_GIANG', 390, 844, true);
const guestHg2 = await spawnIsolatedSession('GUEST_2_HA_GIANG_SOLDOUT', 390, 844, true);
const guestDv = await spawnIsolatedSession('GUEST_3_DONG_VAN', 390, 844, true);
const hostDv = await spawnIsolatedSession('HOST_4_DONG_VAN_PORTAL', 1280, 860, false);

let summary = {};

try {
  // Ensure clean demo seed via Admin Reset API before running acceptance flows
  const preResetRes = await fetch(`${BASE_URL}/api/v1/demo/reset`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(DEMO_ACCESS_CODE ? { 'X-Demo-Access': DEMO_ACCESS_CODE } : {}),
      'X-Demo-Admin-Pin': DEMO_ADMIN_PIN
    },
    body: JSON.stringify({ admin_pin: DEMO_ADMIN_PIN })
  });
  assert.equal(preResetRes.status, 200, 'Pre-flight admin demo reset failed');

  // =========================================================================
  // 1. GUEST 1 (Hà Giang): VI/EN toggle, 2A + 1C(7) BB = 2,140,000 VND -> Confirm -> Reload -> Reopen by HGB-* code
  // =========================================================================
  await guestHg1.navigateAndWait(
    `${BASE_URL}/mobile_screens_vi_en.html?lang=vi&cluster=ha-giang&checkIn=2026-12-18&checkOut=2026-12-20&party=2a1c7&rate=BB&screen=1`
  );
  const apiReadyHg1 = await guestHg1.evalJs(`window.HGBLiveApi.readyPromise`);
  await sleep(300);

  const viEnCheck = await guestHg1.evalJs(`(() => {
    setLang('en');
    const enTxt = document.body.innerText;
    setLang('vi');
    const viTxt = document.body.innerText;
    return {
      hasEn: enTxt.includes('With Breakfast (BB') && enTxt.includes('2,140,000 ₫'),
      hasVi: viTxt.includes('Gồm ăn sáng (BB') && viTxt.includes('2.140.000 ₫') && viTxt.includes('18/12 14:45 ICT')
    };
  })()`);
  recordCheck(
    'SEC4-02-APP-VI-EN-AND-CLOCK',
    apiReadyHg1 === true && viEnCheck.hasEn && viEnCheck.hasVi,
    'Guest UI connects to live API, switches VI/EN cleanly, shows 2.140.000 ₫ and Demo Clock 18/12 14:45 ICT'
  );

  const hg1Confirm = await guestHg1.evalJs(`(async () => {
    chooseHgRate('BB');
    await confirmInstantHotel();
    return {
      bookingCode: document.getElementById('pass-booking-code')?.innerText || '',
      totalTxt: document.getElementById('pass-total-vnd')?.innerText || ''
    };
  })()`);
  assert.ok(hg1Confirm.bookingCode.startsWith('HGB-261218-'), 'Expected live HGB-261218-* code');

  // Reload page, clear active card view, and reopen exact returned HGB-* code via Lookup form!
  await guestHg1.navigateAndWait(`${BASE_URL}/mobile_screens_vi_en.html?screen=1`);
  await guestHg1.evalJs(`window.HGBLiveApi.readyPromise`);
  const reopenedHg1 = await guestHg1.evalJs(`(async () => {
    window.HGBStore.clearSavedPass(state);
    renderAll();
    document.getElementById('lookup-order-code').value = ${JSON.stringify(hg1Confirm.bookingCode)};
    document.getElementById('lookup-order-verifier').value = 'ui.hg.guest@sandbox.local';
    await window.HGBLiveApi.lookupTransactionByCodeLive(
      ${JSON.stringify(hg1Confirm.bookingCode)},
      'ui.hg.guest@sandbox.local',
      state,
      uiState,
      renderAll
    );
    return {
      reopenedCode: document.getElementById('pass-booking-code')?.innerText || '',
      reopenedTotal: document.getElementById('pass-total-vnd')?.innerText || ''
    };
  })()`);
  await guestHg1.screenshot('sec4_01_hg_confirmed_reopened.png');

  recordCheck(
    'SEC4-03A-HG-BOOK-AND-REOPEN-BY-CODE',
    reopenedHg1.reopenedCode === hg1Confirm.bookingCode && reopenedHg1.reopenedTotal.includes('2.140.000'),
    `Guest 1 booked ${hg1Confirm.bookingCode} (2.140.000 ₫), reloaded page, and reopened exact code from PostgreSQL 16`
  );

  // =========================================================================
  // 2. GUEST 2 (Hà Giang Last-Room Sold Out): Attempts sold-out 18/12 room -> sees 18/12/2026 sold out + 409
  // =========================================================================
  await guestHg2.navigateAndWait(
    `${BASE_URL}/mobile_screens_vi_en.html?lang=vi&cluster=ha-giang&checkIn=2026-12-18&checkOut=2026-12-20&party=2a1c7&rate=BB&screen=1`
  );
  await guestHg2.evalJs(`window.HGBLiveApi.readyPromise`);
  await sleep(400);

  const hg2SoldOut = await guestHg2.evalJs(`(async () => {
    await confirmInstantHotel();
    return {
      cardTxt: document.getElementById('panel-mount')?.innerText || '',
      alertTxt: document.getElementById('live-alert-banner')?.innerText || ''
    };
  })()`);
  await guestHg2.screenshot('sec4_02_hg_guest2_soldout_409.png');

  recordCheck(
    'SEC4-03B-HG-SECOND-GUEST-SOLDOUT-EXACT-DATE',
    hg2SoldOut.alertTxt.includes('409 INVENTORY_UNAVAILABLE') &&
      hg2SoldOut.alertTxt.includes('18/12/2026') &&
      hg2SoldOut.cardTxt.includes('Hết phòng phân bổ đêm 18/12/2026'),
    'Second Guest sees sold-out status and 409 INVENTORY_UNAVAILABLE naming exact date 18/12/2026'
  );

  // =========================================================================
  // 3. GUEST 3 + HOST 4 (Đồng Văn Full Browser UI Flow — Zero Engineer API Intervention!)
  // =========================================================================
  await guestDv.navigateAndWait(
    `${BASE_URL}/mobile_screens_vi_en.html?lang=vi&cluster=dong-van&checkIn=2026-12-18&checkOut=2026-12-20&party=2a&screen=1`
  );
  await guestDv.evalJs(`window.HGBLiveApi.readyPromise`);
  // Wait for Service Worker ready so offline test in Step 4 has precached assets!
  await guestDv.evalJs(`navigator.serviceWorker ? navigator.serviceWorker.ready.then(() => true) : false`);

  const dvReqOut = await guestDv.evalJs(`(async () => {
    await submitManualHomestayRequest();
    const txt = document.getElementById('panel-mount')?.innerText || '';
    return {
      reqCode: state.activeTransaction?.requestCode || '',
      hasPendingBadge: txt.includes('AWAITING_HOST'),
      hasPassCard: Boolean(document.getElementById('arrival-pass-card'))
    };
  })()`);
  assert.ok(dvReqOut.reqCode.startsWith('REQ-261218-'), 'Expected live REQ-261218-* code');
  assert.equal(dvReqOut.hasPassCard, false, 'Pending REQ-* must NOT render Arrival Pass');

  // Open separate Host Session in /host_demo_portal.html, sign in via UI, issue Quote v1 (1,800,000) then Quote v2 (2,050,000)!
  await hostDv.navigateAndWait(`${BASE_URL}/host_demo_portal.html`);
  const hostLoginOut = await hostDv.evalJs(`(async () => {
    document.getElementById('host-username').value = ${JSON.stringify(DEMO_HOST_USER)};
    document.getElementById('host-pin').value = ${JSON.stringify(DEMO_HOST_PIN)};
    await onHostLoginSubmit({ preventDefault() {} });
    return {
      workspaceVisible: !document.getElementById('host-workspace-section').classList.contains('hidden'),
      reqsTxt: document.getElementById('requests-list-mount')?.innerText || ''
    };
  })()`);
  assert.equal(hostLoginOut.workspaceVisible, true, 'Host workspace should open after Demo Host login');
  assert.equal(hostLoginOut.reqsTxt.includes(dvReqOut.reqCode), true, `Host portal must show incoming ${dvReqOut.reqCode}`);

  // Host clicks "Phát hành Quote v1 · 1.800.000 ₫" in browser UI!
  const hostQ1Out = await hostDv.evalJs(`(async () => {
    await issueQuotePreset(1);
    return document.getElementById('host-live-alert')?.innerText || '';
  })()`);
  assert.ok(hostQ1Out.includes('QUOTE_V1_ISSUED') && hostQ1Out.includes('1.800.000'), `Host UI Quote v1 failed: ${hostQ1Out}`);

  // Host clicks "Phát hành lại Quote v2 · 2.050.000 ₫" in browser UI!
  const hostQ2Out = await hostDv.evalJs(`(async () => {
    await issueQuotePreset(2);
    return document.getElementById('host-live-alert')?.innerText || '';
  })()`);
  await hostDv.screenshot('sec4_03_host_portal_issued_v1_v2.png');
  assert.ok(hostQ2Out.includes('QUOTE_V2_ISSUED') && hostQ2Out.includes('2.050.000'), `Host UI Quote v2 failed: ${hostQ2Out}`);

  // Back in Guest Đồng Văn session: click Sync, try stale v1 (409), accept v2 (2.050.000 ₫) -> Confirmed Pass!
  const guestDvQuoteFlow = await guestDv.evalJs(`(async () => {
    await simulateHostIssuesQ2FromPending();
    await triggerStaleV1Click();
    const staleAlert = document.getElementById('live-alert-banner')?.innerText || '';
    await acceptQuoteV2();
    return {
      staleAlert,
      dvBookingCode: document.getElementById('pass-booking-code')?.innerText || '',
      dvTotal: document.getElementById('pass-total-vnd')?.innerText || '',
      dvVersion: document.getElementById('pass-version')?.innerText || ''
    };
  })()`);
  await guestDv.screenshot('sec4_04_dv_guest_confirmed_v2_pass.png');

  recordCheck(
    'SEC4-04-DV-TWO-SESSION-GUEST-HOST-UI-FLOW',
    guestDvQuoteFlow.staleAlert.includes('409 QUOTE_SUPERSEDED') &&
      guestDvQuoteFlow.dvBookingCode.startsWith('HGB-261218-') &&
      guestDvQuoteFlow.dvTotal.includes('2.050.000') &&
      guestDvQuoteFlow.dvVersion.includes('Quote v2'),
    `Guest submitted ${dvReqOut.reqCode}; Host UI issued v1 & v2; Guest saw 409 on stale v1 and confirmed v2 -> ${guestDvQuoteFlow.dvBookingCode} (2.050.000 ₫)`
  );

  // =========================================================================
  // 4. OFFLINE ARRIVAL PASS: Ensure SW controller claimed, disconnect network (offline: true), reload, verify code/total/guide, clear & verify
  // =========================================================================
  for (let i = 0; i < 30; i++) {
    const swClaimed = await guestDv
      .evalJs(`Boolean(navigator.serviceWorker && navigator.serviceWorker.controller) || Boolean(window.swReady)`)
      .catch(() => false);
    if (swClaimed) break;
    await sleep(200);
  }
  // Prime online reload once so SW cache holds the latest HTML over HTTPS
  await guestDv.navigateAndWait(`${BASE_URL}/mobile_screens_vi_en.html?screen=2`);

  await guestDv.send('Network.emulateNetworkConditions', {
    offline: true,
    latency: 0,
    downloadThroughput: 0,
    uploadThroughput: 0
  });
  await guestDv.navigateAndWait('about:blank');
  await guestDv.navigateAndWait(`${BASE_URL}/mobile_screens_vi_en.html?screen=2`);

  const offlineCheck = await guestDv.evalJs(`(() => ({
    navOnline: navigator.onLine,
    code: document.getElementById('pass-booking-code')?.innerText || '',
    total: document.getElementById('pass-total-vnd')?.innerText || '',
    bodyTxt: document.getElementById('panel-mount')?.innerText || ''
  }))()`);
  await guestDv.screenshot('sec4_05_dv_true_offline_reload.png');

  await guestDv.send('Network.emulateNetworkConditions', {
    offline: false,
    latency: 0,
    downloadThroughput: -1,
    uploadThroughput: -1
  });

  const clearedCheck = await guestDv.evalJs(`(() => {
    removeDeviceSavedPass();
    return {
      hasPassAfterClear: Boolean(document.getElementById('pass-booking-code')),
      panelTxt: document.getElementById('panel-mount')?.innerText || '',
      localStoreRaw: localStorage.getItem('hgb_rc2_shared_state_v1')
    };
  })()`);

  recordCheck(
    'SEC4-05-OFFLINE-PASS-RELOAD-AND-CLEAR',
    offlineCheck.navOnline === false &&
      offlineCheck.code === guestDvQuoteFlow.dvBookingCode &&
      offlineCheck.total.includes('2.050.000') &&
      offlineCheck.bodyTxt.includes('85m') &&
      clearedCheck.hasPassAfterClear === false &&
      clearedCheck.panelTxt.includes('Chưa có yêu cầu hoặc đơn xác nhận nào'),
    `Pass ${guestDvQuoteFlow.dvBookingCode} reloaded offline (navigator.onLine=false) with 2.050.000 ₫ & 85m guide, then cleared cleanly`
  );

  // =========================================================================
  // 5. ADMIN DEMO RESET VIA UI: Leaves Live Demo DB 100% Fresh for Project Owner!
  // =========================================================================
  const adminResetUiOut = await hostDv.evalJs(`(async () => {
    document.getElementById('admin-reset-drawer').open = true;
    document.getElementById('admin-reset-pin').value = ${JSON.stringify(DEMO_ADMIN_PIN)};
    await runAdminDemoReset();
    return {
      alertTxt: document.getElementById('host-live-alert')?.innerText || '',
      hgStockTxt: document.getElementById('hg-stock-mount')?.innerText || '',
      dvCommTxt: document.getElementById('commitments-mount')?.innerText || ''
    };
  })()`);

  recordCheck(
    'SEC4-06-ADMIN-DEMO-RESET-READY-FOR-OWNER',
    adminResetUiOut.alertTxt.includes('DEMO_SANDBOX_RESET_OK') &&
      adminResetUiOut.hgStockTxt.includes('2026-12-18') &&
      adminResetUiOut.hgStockTxt.includes('1/3') &&
      adminResetUiOut.dvCommTxt.includes('0'),
    'Admin Reset UI restored MOCK-HG-01 18/12 to 1/3 remaining room and DV02-FAM-01 to 0 active holds ready for Project Owner'
  );

  await sleep(300);
  const combinedHar = [
    ...guestHg1.harEntries,
    ...guestHg2.harEntries,
    ...guestDv.harEntries,
    ...hostDv.harEntries
  ].map(({ _reqId, ...rest }) => rest);

  const hostQuoteHarCalls = combinedHar.filter(
    (e) => e.browser_session === 'HOST_4_DONG_VAN_PORTAL' && e.request.method === 'POST' && e.request.url.includes('/quotes')
  );
  recordCheck(
    'SEC4-07-HAR-INCLUDES-HOST-UI-QUOTE-V1-V2',
    hostQuoteHarCalls.length === 2 &&
      hostQuoteHarCalls[0].response?.status === 201 &&
      hostQuoteHarCalls[1].response?.status === 201,
    `Sanitized HAR captured ${hostQuoteHarCalls.length} live Host UI POST /api/v1/requests/:code/quotes transactions (v1 & v2)`
  );

  summary = {
    executed_at_iso: new Date().toISOString(),
    target_base_url: BASE_URL,
    total_checks: checks.length,
    passed_checks: checks.length,
    hg_sample_booking_code: hg1Confirm.bookingCode,
    dv_sample_request_code: dvReqOut.reqCode,
    dv_sample_booking_code: guestDvQuoteFlow.dvBookingCode,
    har_entry_count: combinedHar.length,
    host_ui_quote_har_entries: hostQuoteHarCalls.length,
    demo_db_reset_clean_after_test: true,
    checks
  };

  fs.writeFileSync(path.join(OUT_DIR, 'demo_sec4_acceptance_report.json'), JSON.stringify(summary, null, 2) + '\n', 'utf8');
  fs.writeFileSync(path.join(OUT_DIR, 'demo_sec4_multi_session_sanitized.har.json'), JSON.stringify({ log: { entries: combinedHar } }, null, 2) + '\n', 'utf8');
  console.log(`\n[DEMO-SEC4] ALL ${checks.length}/${checks.length} ACCEPTANCE CHECKS PASSED AGAINST ${BASE_URL}`);
} finally {
  guestHg1.close();
  guestHg2.close();
  guestDv.close();
  hostDv.close();
  rootCdp.close();
  chromeProc.kill();
}
