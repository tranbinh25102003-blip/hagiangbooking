import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  REPO_ROOT,
  ensureDatabaseReady,
  runMigrations,
  shutdownDatabase
} from '../src/db/pg-manager.mjs';
import { resetAndSeedDatabase, SANDBOX_STAFF_KEYS } from '../src/db/seed.mjs';
import { createAppServer } from '../src/http/app.mjs';
import { createFinanceHttpHandlers } from '../src/services/reconciliation-service.mjs';
import { redactForLog } from '../src/security/crypto-redact.mjs';

const outDirIdx = process.argv.indexOf('--out-dir');
const EVIDENCE_DIR = outDirIdx !== -1 && process.argv[outDirIdx + 1]
  ? path.resolve(REPO_ROOT, process.argv[outDirIdx + 1])
  : path.join(REPO_ROOT, 'evidence');
const QA_IMG_DIR = outDirIdx !== -1 && process.argv[outDirIdx + 1]
  ? path.resolve(REPO_ROOT, process.argv[outDirIdx + 1], 'screenshots')
  : path.join(REPO_ROOT, 'qa-evidence');
fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
fs.mkdirSync(QA_IMG_DIR, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function findChromeBinary() {
  const candidates = [
    process.env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium-browser',
    '/usr/bin/chromium',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  ].filter(Boolean);
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  throw new Error('Could not locate Chrome/Chromium binary. Set CHROME_PATH env variable.');
}

class CdpConnection {
  constructor(wsUrl, sessionLabel) {
    this.ws = new WebSocket(wsUrl);
    this.sessionLabel = sessionLabel;
    this.nextId = 1;
    this.pending = new Map();
    this.harReqMap = new Map();
    this.harEntries = [];
    this.externalRequests = [];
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
      if (
        (u.startsWith('http://') || u.startsWith('https://')) &&
        !u.startsWith('http://127.0.0.1:') &&
        !u.startsWith('http://localhost:')
      ) {
        this.externalRequests.push(u);
      }
      if (u.includes('/api/v1/')) {
        const entry = {
          _requestId: msg.params.requestId,
          browser_session: this.sessionLabel,
          startedDateTime: new Date().toISOString(),
          request: {
            method: req.method,
            url: new URL(u).pathname + new URL(u).search,
            headers: redactForLog(req.headers || {}),
            postData: req.postData ? redactForLog(safeJsonParse(req.postData)) : null
          },
          response: null
        };
        this.harReqMap.set(msg.params.requestId, entry);
        this.harEntries.push(entry);
      }
    } else if (msg.method === 'Network.responseReceived') {
      const entry = this.harReqMap.get(msg.params.requestId);
      if (entry) {
        const res = msg.params.response || {};
        entry.response = {
          status: res.status,
          statusText: res.statusText,
          headers: redactForLog(res.headers || {}),
          content: null
        };
      }
    } else if (msg.method === 'Network.loadingFinished') {
      const reqId = msg.params.requestId;
      const entry = this.harReqMap.get(reqId);
      if (entry && entry.response) {
        this.send('Network.getResponseBody', { requestId: reqId })
          .then((b) => {
            if (b && b.body) {
              entry.response.content = redactForLog(safeJsonParse(b.body));
            }
          })
          .catch(() => {});
      }
    } else if (msg.method === 'Network.loadingFailed') {
      const entry = this.harReqMap.get(msg.params.requestId);
      if (entry) {
        entry.response = {
          status: 0,
          errorText: msg.params.errorText || 'NETWORK_FAILED',
          canceled: Boolean(msg.params.canceled)
        };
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
      throw new Error(`Browser JS error (${this.sessionLabel}): ${res.exceptionDetails.text}`);
    }
    return res.result?.value;
  }

  async setViewport(width, height) {
    await this.send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: 2,
      mobile: true
    });
  }

  async navigateAndWait(url) {
    await this.send('Page.navigate', { url });
    await sleep(300);
    for (let i = 0; i < 30; i++) {
      const state = await this.evalJs('document.readyState').catch(() => '');
      if (state === 'complete') break;
      await sleep(100);
    }
    await sleep(200);
  }

  async screenshot(fileName) {
    const res = await this.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(QA_IMG_DIR, fileName), Buffer.from(res.data, 'base64'));
  }

  close() {
    this.ws.close();
  }
}

function safeJsonParse(str) {
  try {
    return JSON.parse(str);
  } catch (_) {
    return str;
  }
}

const { pool } = await ensureDatabaseReady();
await runMigrations(pool);
await resetAndSeedDatabase(pool);

const financeHandlers = createFinanceHttpHandlers(pool);
const appServer = createAppServer({ pool, financeHandlers });
await new Promise((resolve) => appServer.listen(0, '127.0.0.1', resolve));
const apiPort = appServer.address().port;
const baseUrl = `http://127.0.0.1:${apiPort}`;

const userDataDir = path.join(REPO_ROOT, '.pg-data', 'chrome-e2e-02a1-' + Date.now());
fs.mkdirSync(userDataDir, { recursive: true });
const debugPort = 9500 + Math.floor(Math.random() * 350);
const chromeBin = findChromeBinary();

const chromeProc = spawn(
  chromeBin,
  [
    '--headless=new',
    `--remote-debugging-port=${debugPort}`,
    `--user-data-dir=${userDataDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
    '--disable-background-networking',
    'about:blank'
  ],
  { stdio: 'ignore' }
);

let browserWsUrl = null;
for (let attempt = 0; attempt < 40; attempt++) {
  try {
    const vResp = await fetch(`http://127.0.0.1:${debugPort}/json/version`);
    const vJson = await vResp.json();
    if (vJson?.webSocketDebuggerUrl) {
      browserWsUrl = vJson.webSocketDebuggerUrl;
      break;
    }
  } catch (_) {}
  await sleep(150);
}
assert.ok(browserWsUrl, 'Failed to connect to Chrome browser CDP endpoint');

const browserCtrl = new CdpConnection(browserWsUrl, 'browser-root');
await browserCtrl.connect();

// Create TWO isolated incognito BrowserContexts (Session A for Hà Giang, Session B for Đồng Văn)
const ctxARes = await browserCtrl.send('Target.createBrowserContext');
const ctxBRes = await browserCtrl.send('Target.createBrowserContext');
const tARes = await browserCtrl.send('Target.createTarget', {
  url: 'about:blank',
  browserContextId: ctxARes.browserContextId
});
const tBRes = await browserCtrl.send('Target.createTarget', {
  url: 'about:blank',
  browserContextId: ctxBRes.browserContextId
});

const targetsList = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
const wsUrlA = targetsList.find((t) => t.id === tARes.targetId)?.webSocketDebuggerUrl;
const wsUrlB = targetsList.find((t) => t.id === tBRes.targetId)?.webSocketDebuggerUrl;
assert.ok(wsUrlA && wsUrlB, 'Failed to obtain target WebSocket URLs for two isolated browser contexts');

const sessionA = new CdpConnection(wsUrlA, 'SESSION_A_HA_GIANG');
const sessionB = new CdpConnection(wsUrlB, 'SESSION_B_DONG_VAN');
await sessionA.connect();
await sessionB.connect();

for (const s of [sessionA, sessionB]) {
  await s.send('Page.enable');
  await s.send('Runtime.enable');
  await s.send('Network.enable');
  await s.setViewport(360, 820);
}

const e2eChecks = [];
function assertE2E(id, cond, detail) {
  assert.equal(Boolean(cond), true, `${id} failed: ${detail}`);
  e2eChecks.push({ id, pass: true, detail });
  console.log(`  [PASS] ${id}: ${detail}`);
}

const CORR_HG = 'corr-02a1-hg-session-a';
const CORR_DV = 'corr-02a1-dv-session-b';
let traceSummary = {};

try {
  // =========================================================================
  // JOURNEY 1 (Browser Session A): Hà Giang Instant BB (2A + 1C age 7 = 2,140,000 VND)
  // Includes Pre-Commit Interruption & Post-Commit Lost-Response Idempotent Replay!
  // =========================================================================
  const hgInvBefore = (
    await pool.query(
      `SELECT iday.stay_date, iday.allocated_units, iday.held_units, iday.confirmed_units, iday.version
         FROM inventory_days iday
         JOIN room_types rt ON rt.id = iday.room_type_id
        WHERE rt.code = 'RM-HG01-DLX' AND iday.stay_date IN ('2026-12-18','2026-12-19')
        ORDER BY iday.stay_date ASC`
    )
  ).rows;

  await sessionA.navigateAndWait(
    `${baseUrl}/mobile_screens_vi_en.html?api=1&corr=${CORR_HG}&lang=vi&cluster=ha-giang&checkIn=2026-12-18&checkOut=2026-12-20&party=2a1c7&rate=BB&screen=1`
  );
  const apiReadyA = await sessionA.evalJs(`window.HGBLiveApi.readyPromise`);
  assertE2E('E2E-01-LIVE-API-ATTACHED-A', apiReadyA === true, 'Browser Session A attached to live /api/v1/health');

  // Fault 1: API interrupted BEFORE commit -> UI shows NOT CONFIRMED & 0 new DB bookings
  const preCommitOut = await sessionA.evalJs(`(async () => {
    chooseHgRate('BB');
    window.HGBLiveApi.setNextFaultMode('before_commit');
    await confirmInstantHotel();
    return {
      alertTxt: document.getElementById('live-alert-banner')?.innerText || '',
      hasPass: Boolean(document.getElementById('pass-booking-code')),
      hasRetryBtn: Boolean(document.getElementById('btn-retry-same-key'))
    };
  })()`);

  const bkgCountAfterPreFault = Number(
    (
      await pool.query(
        `SELECT COUNT(*)::int AS c FROM booking_events WHERE payload_redacted_json->>'correlation_id' = $1`,
        [CORR_HG]
      )
    ).rows[0].c
  );
  assertE2E(
    'E2E-02-FAULT-BEFORE-COMMIT-UNCONFIRMED',
    preCommitOut.alertTxt.includes('CHƯA XÁC NHẬN') &&
      preCommitOut.hasPass === false &&
      preCommitOut.hasRetryBtn === true &&
      bkgCountAfterPreFault === 0,
    'Pre-commit API interruption displays CHƯA XÁC NHẬN in UI and creates 0 rows in PostgreSQL'
  );

  // Fault 2: Server COMMITs booking in PostgreSQL, then TCP response drops before reaching Browser Session A!
  const dropAfterCommitOut = await sessionA.evalJs(`(async () => {
    window.HGBLiveApi.setNextFaultMode('drop_after_commit');
    document.getElementById('btn-retry-same-key').click();
    await new Promise((r) => setTimeout(r, 350));
    return {
      alertTxt: document.getElementById('live-alert-banner')?.innerText || '',
      hasPass: Boolean(document.getElementById('pass-booking-code')),
      hasRetryBtn: Boolean(document.getElementById('btn-retry-same-key'))
    };
  })()`);
  assertE2E(
    'E2E-03-LOST-RESPONSE-AFTER-COMMIT-DETECTED',
    dropAfterCommitOut.alertTxt.includes('NETWORK_RESPONSE_LOST') &&
      dropAfterCommitOut.hasPass === false &&
      dropAfterCommitOut.hasRetryBtn === true,
    'Lost response after server commit leaves client unconfirmed until safe same-key retry'
  );

  // User clicks Retry with the EXACT SAME Idempotency-Key -> recovers the exact committed booking without double deduction!
  const recoveredHg = await sessionA.evalJs(`(async () => {
    document.getElementById('btn-retry-same-key').click();
    for (let i = 0; i < 30; i++) {
      if (document.getElementById('pass-booking-code')) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    return {
      bookingCode: document.getElementById('pass-booking-code')?.innerText || null,
      totalTxt: document.getElementById('pass-total-vnd')?.innerText || null,
      versionTxt: document.getElementById('pass-version')?.innerText || null,
      apiBackedAttr: document.getElementById('arrival-pass-card')?.getAttribute('data-api-backed'),
      corrAttr: document.getElementById('arrival-pass-card')?.getAttribute('data-correlation-id'),
      txState: window.HGBStore.loadState().activeTransaction,
      wireLog: window.HGBLiveApi.getWireLog()
    };
  })()`);
  assert.ok(recoveredHg.bookingCode, 'Expected confirmed booking code in Session A DOM');

  // Query PostgreSQL 16 dynamically using the EXACT booking_code returned to Browser Session A!
  const hgDbRow = (
    await pool.query(
      `SELECT b.id, b.booking_code, b.status, b.amendment_revision,
              br.request_code, br.check_in_date, br.check_out_date, br.adults, br.children_ages,
              rp.code AS rate_plan_code, q.version AS quote_version, q.mandatory_total_vnd,
              be.payload_redacted_json->>'correlation_id' AS event_correlation_id
         FROM bookings b
         JOIN booking_requests br ON br.id = b.booking_request_id
         JOIN rate_plans rp ON rp.id = br.rate_plan_id
         JOIN quotes q ON q.id = b.active_quote_id
         JOIN booking_events be ON be.booking_id = b.id
        WHERE b.booking_code = $1`,
      [recoveredHg.bookingCode]
    )
  ).rows[0];

  const hgInvAfter = (
    await pool.query(
      `SELECT iday.stay_date, iday.allocated_units, iday.held_units, iday.confirmed_units, iday.version
         FROM inventory_days iday
         JOIN room_types rt ON rt.id = iday.room_type_id
        WHERE rt.code = 'RM-HG01-DLX' AND iday.stay_date IN ('2026-12-18','2026-12-19')
        ORDER BY iday.stay_date ASC`
    )
  ).rows;

  assertE2E(
    'E2E-04-HG-BB-UI-TO-DB-EXACT-MATCH',
    Boolean(hgDbRow) &&
      hgDbRow.mandatory_total_vnd === 2140000 &&
      hgDbRow.rate_plan_code === 'BB' &&
      hgDbRow.check_in_date === '2026-12-18' &&
      hgDbRow.check_out_date === '2026-12-20' &&
      hgDbRow.event_correlation_id === CORR_HG &&
      recoveredHg.totalTxt.includes('2.140.000') &&
      recoveredHg.txState.replayedAfterDrop === true &&
      hgInvAfter[0].confirmed_units - hgInvBefore[0].confirmed_units === 1 &&
      hgInvAfter[1].confirmed_units - hgInvBefore[1].confirmed_units === 1,
    `Session A UI -> HTTP -> PG16 matched code=${recoveredHg.bookingCode}, 2,140,000 VND, 2 nights, 1x stock deduction, corr=${CORR_HG}`
  );
  await sessionA.screenshot('08_e2e_api_hg_bb_pass_360.png');

  // =========================================================================
  // JOURNEY 2 (Browser Session B): Đồng Văn REQ -> Hold -> Reject v1 -> Accept v2
  // -> Real Offline Reload -> Clear Device Pass!
  // =========================================================================
  await sessionB.navigateAndWait(
    `${baseUrl}/mobile_screens_vi_en.html?api=1&corr=${CORR_DV}&lang=vi&cluster=dong-van&checkIn=2026-12-18&checkOut=2026-12-20&party=2a&screen=1`
  );
  const apiReadyB = await sessionB.evalJs(`window.HGBLiveApi.readyPromise`);
  assertE2E('E2E-05-LIVE-API-ATTACHED-B', apiReadyB === true, 'Browser Session B (isolated context) attached to live API');

  const dvReqUi = await sessionB.evalJs(`(async () => {
    document.getElementById('sim-clock').value = '2026-12-18T14:20';
    onSimControlChange();
    await submitManualHomestayRequest();
    for (let i = 0; i < 30; i++) {
      if (window.HGBStore.loadState().activeTransaction) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    const tx = window.HGBStore.loadState().activeTransaction;
    return {
      requestCode: tx ? tx.requestCode : null,
      status: tx ? tx.status : null,
      hasPassCodeDom: Boolean(document.getElementById('pass-booking-code')),
      bodyHasGateCoords: document.body.innerText.includes('23.2804'),
      wireLog: window.HGBLiveApi.getWireLog()
    };
  })()`);
  assert.ok(dvReqUi.requestCode && dvReqUi.requestCode.startsWith('REQ-'), 'Expected live REQ-* code from API');

  const dvReqDb = (
    await pool.query(
      `SELECT br.id, br.request_code, br.status,
              (SELECT COUNT(*)::int FROM bookings b WHERE b.booking_request_id = br.id) AS booking_cnt,
              (SELECT payload_redacted_json->>'correlation_id' FROM booking_events be WHERE be.booking_request_id = br.id LIMIT 1) AS corr
         FROM booking_requests br
        WHERE br.request_code = $1`,
      [dvReqUi.requestCode]
    )
  ).rows[0];

  const pass409Observed = dvReqUi.wireLog.some(
    (w) => w.url.includes('/arrival-pass') && w.status === 409 && w.error_code === 'PASS_NOT_AVAILABLE_UNTIL_CONFIRMED'
  );
  assertE2E(
    'E2E-06-DV-REQ-NO-PASS-UI-AND-DB',
    dvReqDb.status === 'AWAITING_HOST' &&
      dvReqDb.booking_cnt === 0 &&
      dvReqDb.corr === CORR_DV &&
      dvReqUi.hasPassCodeDom === false &&
      dvReqUi.bodyHasGateCoords === false &&
      pass409Observed === true,
    `Session B recorded ${dvReqUi.requestCode} (AWAITING_HOST, 0 bookings, pass hidden in DOM & 409 on API, corr=${CORR_DV})`
  );

  // Host (dv_owner) issues Quote v1 (1,800,000 VND) then updates to Quote v2 (2,050,000 VND) on physical unit DV02-FAM-01
  const q1Resp = await fetch(`${baseUrl}/api/v1/requests/${encodeURIComponent(dvReqUi.requestCode)}/quotes`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Api-Key': SANDBOX_STAFF_KEYS.dv_owner,
      'Idempotency-Key': crypto.randomUUID(),
      'X-Correlation-Id': CORR_DV,
      'X-Test-Clock-Ict': '2026-12-18T14:25'
    },
    body: JSON.stringify({ physical_unit_code: 'DV02-FAM-01', hold_ttl_seconds: 1800 })
  });
  assert.equal(q1Resp.status, 201);

  const q2Resp = await fetch(`${baseUrl}/api/v1/requests/${encodeURIComponent(dvReqUi.requestCode)}/quotes`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Api-Key': SANDBOX_STAFF_KEYS.dv_owner,
      'Idempotency-Key': crypto.randomUUID(),
      'X-Correlation-Id': CORR_DV,
      'X-Test-Clock-Ict': '2026-12-18T14:26'
    },
    body: JSON.stringify({
      adults: 2,
      children_ages: [7],
      opt_in_fee_codes: ['EARLY_CHECKIN_11AM'],
      physical_unit_code: 'DV02-FAM-01',
      hold_ttl_seconds: 1800
    })
  });
  assert.equal(q2Resp.status, 201);

  // Browser Session B syncs quotes, clicks stale Quote v1 (gets 409 QUOTE_SUPERSEDED from API!), then accepts Quote v2!
  const dvV2Flow = await sessionB.evalJs(`(async () => {
    await simulateHostIssuesQ2FromPending();
    await triggerStaleV1Click();
    const v1Banner = document.getElementById('live-alert-banner')?.innerText || '';
    await acceptQuoteV2();
    for (let i = 0; i < 30; i++) {
      if (document.getElementById('pass-booking-code')) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    return {
      v1Banner,
      bookingCode: document.getElementById('pass-booking-code')?.innerText || null,
      totalTxt: document.getElementById('pass-total-vnd')?.innerText || null,
      versionTxt: document.getElementById('pass-version')?.innerText || null,
      corrAttr: document.getElementById('arrival-pass-card')?.getAttribute('data-correlation-id')
    };
  })()`);
  assert.ok(dvV2Flow.bookingCode, 'Expected confirmed Đồng Văn booking code in Session B DOM');

  // Query PostgreSQL 16 dynamically using the EXACT booking_code returned to Browser Session B!
  const dvDbRow = (
    await pool.query(
      `SELECT b.id, b.booking_code, b.status,
              q.version AS quote_version, q.mandatory_total_vnd,
              (SELECT COUNT(*)::int FROM manual_unit_commitments muc WHERE muc.booking_id = b.id AND muc.state = 'CONFIRMED') AS confirmed_unit_nights,
              (SELECT COALESCE(SUM(allocated_units + held_units + confirmed_units), 0)::int FROM inventory_days WHERE room_type_id = b.room_type_id) AS alloc_counter_sum,
              (SELECT payload_redacted_json->>'correlation_id' FROM booking_events be WHERE be.booking_id = b.id LIMIT 1) AS event_corr
         FROM bookings b
         JOIN quotes q ON q.id = b.active_quote_id
        WHERE b.booking_code = $1`,
      [dvV2Flow.bookingCode]
    )
  ).rows[0];

  assertE2E(
    'E2E-07-DV-V1-409-AND-V2-UI-TO-DB-MATCH',
    dvV2Flow.v1Banner.includes('409 QUOTE_SUPERSEDED') &&
      Boolean(dvDbRow) &&
      dvDbRow.mandatory_total_vnd === 2050000 &&
      dvDbRow.quote_version === 2 &&
      dvDbRow.confirmed_unit_nights === 2 &&
      dvDbRow.alloc_counter_sum === 0 &&
      dvDbRow.event_corr === CORR_DV &&
      dvV2Flow.totalTxt.includes('2.050.000') &&
      dvV2Flow.versionTxt === 'Quote v2 · Rev 0',
    `Session B rejected stale v1 (409) & confirmed v2 -> ${dvV2Flow.bookingCode} (2,050,000 VND, 2 CONFIRMED physical nights, 0/0/0 allocation, corr=${CORR_DV})`
  );

  // Prime Service Worker cache in Session B, cut network completely, close to about:blank, reload offline & verify pass!
  for (let i = 0; i < 30; i++) {
    const swReady = await sessionB.evalJs(`Boolean(navigator.serviceWorker && navigator.serviceWorker.controller) || Boolean(window.swReady)`).catch(() => false);
    if (swReady) break;
    await sleep(150);
  }
  await sessionB.navigateAndWait(`${baseUrl}/mobile_screens_vi_en.html?screen=2`);
  await sleep(350);

  await sessionB.send('Network.emulateNetworkConditions', {
    offline: true,
    latency: 0,
    downloadThroughput: 0,
    uploadThroughput: 0
  });
  await sessionB.navigateAndWait('about:blank');
  await sessionB.navigateAndWait(`${baseUrl}/mobile_screens_vi_en.html?screen=2`);

  const offlineDv = await sessionB.evalJs(`({
    onLine: navigator.onLine,
    code: document.getElementById('pass-booking-code')?.innerText,
    total: document.getElementById('pass-total-vnd')?.innerText,
    ver: document.getElementById('pass-version')?.innerText,
    apiBacked: document.getElementById('arrival-pass-card')?.getAttribute('data-api-backed'),
    corr: document.getElementById('arrival-pass-card')?.getAttribute('data-correlation-id'),
    txt: document.body.innerText
  })`);
  assertE2E(
    'E2E-08-DV-API-PASS-OFFLINE-RELOAD',
    offlineDv.onLine === false &&
      offlineDv.code === dvV2Flow.bookingCode &&
      offlineDv.total.includes('2.050.000') &&
      offlineDv.ver === 'Quote v2 · Rev 0' &&
      offlineDv.apiBacked === 'true' &&
      offlineDv.corr === CORR_DV &&
      offlineDv.txt.includes('Nhà số 02'),
    `Offline reload served API-created pass ${offlineDv.code} (2,050,000 VND, corr=${offlineDv.corr}) with zero network`
  );
  await sessionB.screenshot('09_e2e_api_dv_offline_pass_360.png');

  // Clear saved pass from device & verify cleared
  const clearedDv = await sessionB.evalJs(`(() => {
    removeDeviceSavedPass();
    return {
      hasPass: Boolean(document.getElementById('pass-booking-code')),
      storedTx: window.HGBStore.loadState().activeTransaction
    };
  })()`);
  assertE2E(
    'E2E-09-CLEAR-PASS-ON-DEVICE',
    clearedDv.hasPass === false && clearedDv.storedTx === null,
    'API-backed Arrival Pass cleared cleanly from localStorage, sessionStorage and DOM'
  );

  await sleep(250); // Allow any pending Network.getResponseBody callbacks to settle

  const combinedExternal = [...sessionA.externalRequests, ...sessionB.externalRequests];
  assertE2E('E2E-10-ZERO-EXTERNAL-NETWORK', combinedExternal.length === 0, `External requests=${combinedExternal.length}`);

  traceSummary = {
    executed_at: new Date().toISOString(),
    environment_type: 'HEADLESS_CHROMIUM_EMULATED_MOBILE_CONNECTED_TO_LIVE_PG16_API (Physical iOS/Android gated separately in Section 6)',
    browser_contexts_isolated: true,
    checks_passed: e2eChecks.length,
    checks: e2eChecks,
    journey_a_ha_giang: {
      correlation_id: CORR_HG,
      returned_booking_code: recoveredHg.bookingCode,
      db_verified_row: hgDbRow,
      inventory_before: hgInvBefore,
      inventory_after: hgInvAfter,
      fault_before_commit_verified: true,
      lost_response_after_commit_replayed: true
    },
    journey_b_dong_van: {
      correlation_id: CORR_DV,
      returned_request_code: dvReqUi.requestCode,
      returned_booking_code: dvV2Flow.bookingCode,
      db_verified_request: dvReqDb,
      db_verified_booking: dvDbRow,
      offline_reload_verified: true,
      device_pass_clear_verified: true
    }
  };
} finally {
  const sanitizedHar = {
    log: {
      version: '1.2',
      creator: { name: 'HaGiangBooking-02A1-Sanitized-CDP-HAR', version: '3.0.0-02a1' },
      entries: redactForLog(
        [...sessionA.harEntries, ...sessionB.harEntries].map(({ _requestId, ...rest }) => rest)
      )
    }
  };

  const harJsonStr = JSON.stringify(sanitizedHar, null, 2) + '\n';
  const traceJsonStr = JSON.stringify(redactForLog(traceSummary), null, 2) + '\n';

  // Verify 0 cleartext secrets/PII in both HAR and E2E trace before writing!
  for (const [lbl, content] of [['HAR', harJsonStr], ['TRACE', traceJsonStr]]) {
    assert.equal((content.match(/hgb_tok_[A-Za-z0-9_-]+/g) || []).length, 0, `Cleartext guest token leak in ${lbl}`);
    assert.equal((content.match(/hgb_staff_[A-Za-z0-9_-]+/g) || []).length, 0, `Cleartext staff key leak in ${lbl}`);
    assert.equal((content.match(/[A-Za-z0-9._%+-]+@sandbox\.local/g) || []).length, 0, `Cleartext email leak in ${lbl}`);
    assert.equal((content.match(/09\d{8}/g) || []).length, 0, `Cleartext phone leak in ${lbl}`);
  }

  fs.writeFileSync(path.join(EVIDENCE_DIR, '02a1_ui_to_db_sanitized.har.json'), harJsonStr, 'utf8');
  fs.writeFileSync(path.join(EVIDENCE_DIR, '02a1_ui_to_db_trace.json'), traceJsonStr, 'utf8');

  // Reset DB back to repeatable baseline seed
  await resetAndSeedDatabase(pool).catch(() => {});

  sessionA.close();
  sessionB.close();
  browserCtrl.close();
  chromeProc.kill();
  appServer.closeAllConnections?.();
  appServer.close();
  await shutdownDatabase();
  await sleep(300);
  fs.rmSync(userDataDir, { recursive: true, force: true });
}

console.log(`\n[E2E-UI-API-02A1] Passed ${e2eChecks.length}/${e2eChecks.length} end-to-end browser -> HTTP -> PostgreSQL 16 checks.`);
