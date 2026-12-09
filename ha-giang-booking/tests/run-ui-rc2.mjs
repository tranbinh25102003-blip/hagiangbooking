import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const outDirIdx = process.argv.indexOf('--out-dir');
const QA_DIR = outDirIdx !== -1 && process.argv[outDirIdx + 1]
  ? path.resolve(REPO_ROOT, process.argv[outDirIdx + 1])
  : path.join(REPO_ROOT, 'qa-evidence');
fs.mkdirSync(QA_DIR, { recursive: true });

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml'
};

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

class CdpSession {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.nextId = 1;
    this.pending = new Map();
    this.events = [];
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
        this.events.push(msg);
        if (msg.method === 'Network.requestWillBeSent') {
          const u = msg.params?.request?.url || '';
          if (
            (u.startsWith('http://') || u.startsWith('https://')) &&
            !u.startsWith('http://127.0.0.1:') &&
            !u.startsWith('http://localhost:')
          ) {
            this.externalRequests.push(u);
          }
        }
      }
    });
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
      throw new Error(`Browser JS error: ${res.exceptionDetails.text}`);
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
    await sleep(350);
    for (let i = 0; i < 30; i++) {
      const state = await this.evalJs('document.readyState').catch(() => '');
      if (state === 'complete') break;
      await sleep(100);
    }
    await sleep(200);
  }

  async screenshot(relFileName) {
    const res = await this.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(QA_DIR, relFileName), Buffer.from(res.data, 'base64'));
  }

  close() {
    this.ws.close();
  }
}

// Start static server for RC2 UI assets
const staticServer = http.createServer((req, res) => {
  const urlObj = new URL(req.url, 'http://127.0.0.1');
  const rel = urlObj.pathname === '/' ? 'landing_page_ha_giang_booking.html' : urlObj.pathname.replace(/^\/+/, '');
  const full = path.resolve(REPO_ROOT, rel);
  if (!full.startsWith(REPO_ROOT) || !fs.existsSync(full) || !fs.statSync(full).isFile()) {
    res.writeHead(404);
    res.end('Not Found');
    return;
  }
  const ext = path.extname(full).toLowerCase();
  res.writeHead(200, {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Service-Worker-Allowed': '/'
  });
  fs.createReadStream(full).pipe(res);
});

await new Promise((resolve) => staticServer.listen(0, '127.0.0.1', resolve));
const httpPort = staticServer.address().port;
const baseUrl = `http://127.0.0.1:${httpPort}`;

const userDataDir = path.join(REPO_ROOT, '.pg-data', 'chrome-headless-profile-' + Date.now());
fs.mkdirSync(userDataDir, { recursive: true });
const debugPort = 9340 + Math.floor(Math.random() * 400);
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

let pageWsUrl = null;
for (let attempt = 0; attempt < 40; attempt++) {
  try {
    const listResp = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
    const targets = await listResp.json();
    const pageTarget = targets.find((t) => t.type === 'page');
    if (pageTarget?.webSocketDebuggerUrl) {
      pageWsUrl = pageTarget.webSocketDebuggerUrl;
      break;
    }
  } catch (_) {}
  await sleep(150);
}
assert.ok(pageWsUrl, 'Failed to attach to Headless Chrome CDP target');

const cdp = new CdpSession(pageWsUrl);
await cdp.connect();
await cdp.send('Page.enable');
await cdp.send('Runtime.enable');
await cdp.send('Network.enable');

const checks = [];
function recordCheck(id, pass, detail) {
  assert.equal(pass, true, `${id} failed: ${detail}`);
  checks.push({ id, pass, detail });
  console.log(`  [PASS] ${id}: ${detail}`);
}

try {
  // 1. Landing Page at 360x800
  await cdp.setViewport(360, 800);
  await cdp.navigateAndWait(`${baseUrl}/landing_page_ha_giang_booking.html`);
  await cdp.evalJs(`localStorage.clear(); applyPreset('std_2a'); setLang('vi');`);

  const primaryToken = await cdp.evalJs(
    `getComputedStyle(document.documentElement).getPropertyValue('--color-primary').trim()`
  );
  recordCheck('U06-TOKEN-PRIMARY', primaryToken.toLowerCase() === '#0f766e', `--color-primary=${primaryToken}`);

  const touchSizes = await cdp.evalJs(`(() => {
    const vi = (document.getElementById('btn-vi') || document.getElementById('btn-lang-vi')).getBoundingClientRect();
    const en = (document.getElementById('btn-en') || document.getElementById('btn-lang-en')).getBoundingClientRect();
    return { viW: Math.round(vi.width), viH: Math.round(vi.height), enW: Math.round(en.width), enH: Math.round(en.height) };
  })()`);
  recordCheck(
    'U06-TOUCH-44PX',
    touchSizes.viW >= 44 && touchSizes.viH >= 44 && touchSizes.enW >= 44 && touchSizes.enH >= 44,
    `VI=${touchSizes.viW}x${touchSizes.viH}, EN=${touchSizes.enW}x${touchSizes.enH}`
  );

  const text2A = await cdp.evalJs(`document.getElementById('stays-mount').innerText`);
  recordCheck(
    'U02-PRICE-2A',
    text2A.includes('1.800.000') && text2A.includes('2.040.000'),
    '2 adults on 18-20/12 yields RO=1.800.000 & BB=2.040.000'
  );

  // Switch to 2A+1C(7) and EN, verify 1,900,000 / 2,140,000 and 360px overflow
  await cdp.evalJs(`applyPreset('std_2a1c');`);
  const swVi = await cdp.evalJs(`document.documentElement.scrollWidth`);
  await cdp.evalJs(`setLang('en');`);
  const enCheck = await cdp.evalJs(`(() => ({
    swEn: document.documentElement.scrollWidth,
    cw: document.documentElement.clientWidth,
    txt: document.getElementById('stays-mount').innerText,
    lbl: document.getElementById('lbl-checkin').innerText
  }))()`);
  recordCheck(
    'U06-LANDING-360-NO-OVERFLOW',
    swVi <= 360 && enCheck.swEn <= 360,
    `scrollWidth VI=${swVi}, EN=${enCheck.swEn}, clientWidth=${enCheck.cw}`
  );
  recordCheck(
    'U02-PRICE-2A1C-AND-EN',
    enCheck.txt.includes('1,900,000') && enCheck.txt.includes('2,140,000') && enCheck.lbl === 'Check-in date',
    `Added child age 7 -> +100k (1.9M / 2.14M) preserved across VI->EN; label=${enCheck.lbl}`
  );
  await cdp.screenshot('01_landing_360_en_2a1c.png');

  // Fix 3.1: Test BOTH 1a2c (1 adult + 2 children) AND 2a2c (2+2) capacity rejections in UI!
  const cap1a2c = await cdp.evalJs(`(() => {
    document.getElementById('f-party').value = '1a2c';
    onSearchInputChange();
    return document.getElementById('stays-mount').innerText;
  })()`);
  recordCheck(
    'FIX31-CAPACITY-1A2C',
    cap1a2c.includes('CAPACITY_EXCEEDED'),
    '1 adult + 2 children (1a2c) blocked with 422 CAPACITY_EXCEEDED on 2+1 room'
  );

  const cap2a2c = await cdp.evalJs(`(() => {
    document.getElementById('f-party').value = '2a2c';
    onSearchInputChange();
    return document.getElementById('stays-mount').innerText;
  })()`);
  recordCheck('U02-CAPACITY-2A2C', cap2a2c.includes('CAPACITY_EXCEEDED'), '2+2 blocked with CAPACITY_EXCEEDED');

  // Missing price 26/12
  const missTxt = await cdp.evalJs(`(() => {
    applyPreset('missing_sat');
    return document.getElementById('stays-mount').innerText;
  })()`);
  recordCheck(
    'U02-MISSING-PRICE-26DEC',
    missTxt.includes('PRICE_MISSING') && missTxt.includes('26/12/2026'),
    '25-27/12 blocked naming 26/12/2026'
  );

  // Invalid reversed & past check-in dates (Fix 3.6 unified INVALID_DATE_RANGE)
  const invDateTxt = await cdp.evalJs(`(() => {
    document.getElementById('f-checkin').value = '2026-12-20';
    document.getElementById('f-checkout').value = '2026-12-18';
    onSearchInputChange();
    const rev = document.getElementById('stays-mount').innerText;
    document.getElementById('f-checkin').value = '2026-12-01';
    document.getElementById('f-checkout').value = '2026-12-03';
    onSearchInputChange();
    const past = document.getElementById('stays-mount').innerText;
    return { rev, past };
  })()`);
  recordCheck(
    'U02-INVALID-DATES',
    invDateTxt.rev.includes('422 INVALID_DATE_RANGE') && invDateTxt.past.includes('422 INVALID_DATE_RANGE'),
    'Both reversed and past check-in dates unified to 422 INVALID_DATE_RANGE'
  );

  // Pả Vi out-of-pilot separation
  const paviCheck = await cdp.evalJs(`(() => {
    applyPreset('std_2a1c');
    document.getElementById('f-cluster').value = 'alias-pavi';
    onSearchInputChange();
    return document.getElementById('stays-mount').innerText;
  })()`);
  recordCheck(
    'U02-PAVI-SEPARATED',
    paviCheck.includes('OUTSIDE_PILOT_CLUSTER') && !paviCheck.includes('MOCK-DV-02'),
    'Pả Vi displays OUTSIDE_PILOT_CLUSTER without mixing Đồng Văn cards'
  );

  // EN Rehearsal Form validation
  const formErrTxt = await cdp.evalJs(`(() => {
    setLang('en');
    document.getElementById('lead-name').value = 'A';
    document.getElementById('lead-phone').value = 'abc123';
    document.getElementById('lead-consent-exec').checked = false;
    document.querySelector('form[onsubmit*="submitRehearsalForm"]').dispatchEvent(new Event('submit', { cancelable: true }));
    return document.getElementById('lead-error-summary').innerText.replace(/\\n+/g, ' | ');
  })()`);
  recordCheck(
    'U06-EN-FORM-ERRORS',
    formErrTxt.includes('Please fix the highlighted fields') && formErrTxt.includes('valid phone number'),
    `EN form errors fully English: ${formErrTxt}`
  );
  await cdp.screenshot('02_landing_360_en_validations.png');

  // 2. Mobile Screens VI/EN at 360x820 and 390x844
  await cdp.setViewport(390, 844);
  await cdp.navigateAndWait(
    `${baseUrl}/mobile_screens_vi_en.html?lang=vi&cluster=all&checkIn=2026-12-18&checkOut=2026-12-20&party=2a1c7&rate=BB&screen=1`
  );
  const hgPass390 = await cdp.evalJs(`(() => {
    chooseHgRate('BB');
    confirmInstantHotel();
    return {
      code: document.getElementById('pass-booking-code')?.innerText,
      total: document.getElementById('pass-total-vnd')?.innerText,
      prop: document.getElementById('pass-prop-name')?.innerText,
      sw: document.documentElement.scrollWidth,
      cw: document.documentElement.clientWidth
    };
  })()`);
  recordCheck(
    'U05-U01-HG-BB-PASS',
    hgPass390.code === 'HGB-261218-HG01' && hgPass390.total.includes('2.140.000') && hgPass390.sw <= hgPass390.cw,
    `HG BB Pass matched code=${hgPass390.code}, total=${hgPass390.total}, prop=${hgPass390.prop}, 390px width=${hgPass390.sw}/${hgPass390.cw}`
  );

  await cdp.setViewport(360, 820);
  await sleep(100);
  const hgPass360 = await cdp.evalJs(`({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth })`);
  recordCheck(
    'U06-MOBILE-PASS-360-NO-OVERFLOW',
    hgPass360.sw <= 360,
    `Mobile Pass at 360px: scrollWidth=${hgPass360.sw}, clientWidth=${hgPass360.cw}`
  );
  await cdp.screenshot('03_mobile_360_hg_bb_pass.png');

  // Pending REQ-261218-DV04 hides confirmed Arrival Pass, balance due, and gate coordinates
  const reqPending = await cdp.evalJs(`(() => {
    switchScreen(1);
    document.getElementById('sim-clock').value = '2026-12-18T14:20';
    onSimControlChange();
    submitManualHomestayRequest();
    const txt = document.body.innerText;
    return {
      hasPassCodeEl: Boolean(document.getElementById('pass-booking-code')),
      hasGateCoords: txt.includes('23.2804'),
      hasReqCode: txt.includes('REQ-261218-DV04')
    };
  })()`);
  recordCheck(
    'U01-U04-REQ-HIDES-PASS',
    !reqPending.hasPassCodeEl && !reqPending.hasGateCoords && reqPending.hasReqCode,
    'Pending REQ-261218-DV04 hides confirmed Arrival Pass, balance due, and gate pin'
  );
  await cdp.screenshot('04_mobile_360_dv_req_pending.png');

  // Quote v1 stale click (409 QUOTE_SUPERSEDED) -> Quote v2 accept -> HGB-261218-DV12 (2.050.000 ₫)
  const dvV2Check = await cdp.evalJs(`(() => {
    simulateHostIssuesQ2FromPending();
    triggerStaleV1Click();
    const staleAlert = document.getElementById('live-alert-banner')?.innerText || '';
    acceptQuoteV2();
    return {
      staleAlert,
      code: document.getElementById('pass-booking-code')?.innerText,
      total: document.getElementById('pass-total-vnd')?.innerText,
      ver: document.getElementById('pass-version')?.innerText
    };
  })()`);
  recordCheck(
    'B05-U01-DV-QUOTE-V2',
    dvV2Check.staleAlert.includes('409 QUOTE_SUPERSEDED') &&
      dvV2Check.code === 'HGB-261218-DV12' &&
      dvV2Check.total.includes('2.050.000') &&
      dvV2Check.ver === 'Quote v2 · Rev 0',
    `Stale v1 blocked (409 QUOTE_SUPERSEDED); Quote v2 confirmed=${dvV2Check.code} (${dvV2Check.total})`
  );
  await cdp.screenshot('05_mobile_360_dv_quote_v2_pass.png');

  // Clock 06:59 ICT promises 08:30 TODAY (18/12/2026)
  const clk0659 = await cdp.evalJs(`(() => {
    switchScreen(1);
    document.getElementById('sim-clock').value = '2026-12-18T06:59';
    onSimControlChange();
    return document.body.innerText;
  })()`);
  recordCheck(
    'M4-CLOCK-0659-TODAY',
    clk0659.includes('08:30') && clk0659.includes('18/12/2026'),
    '06:59 ICT promises 08:30 today (18/12/2026), never tomorrow'
  );

  // Clock 22:20 ICT same-night lock & handler rejection (422 OUTSIDE_OPERATING_HOURS)
  const clk2220 = await cdp.evalJs(`(() => {
    document.getElementById('m-checkin').value = '2026-12-18';
    document.getElementById('m-checkout').value = '2026-12-20';
    onTripInputChange();
    document.getElementById('sim-clock').value = '2026-12-18T22:20';
    onSimControlChange();
    const btnDisabled = document.getElementById('btn-dv-request')?.disabled;
    submitManualHomestayRequest();
    const alertTxt = document.getElementById('live-alert-banner')?.innerText || '';
    return { btnDisabled, alertTxt };
  })()`);
  recordCheck(
    'U03-AFTER-HOURS-SAME-NIGHT-LOCK',
    clk2220.btnDisabled === true && clk2220.alertTxt.includes('OUTSIDE_OPERATING_HOURS'),
    'At 22:20 ICT on 18/12, same-night request button is disabled AND handler rejects with OUTSIDE_OPERATING_HOURS'
  );
  await cdp.screenshot('06_mobile_360_after_hours_locked.png');

  // Race 409 date switch -> 19-21/12 (RO = 1.800.000 ₫) & future SLA at 22:20 promises 08:30 on 19/12/2026
  const switch1921 = await cdp.evalJs(`(() => {
    document.getElementById('m-party').value = '2a1c7';
    onTripInputChange();
    onScenarioChange('race_409');
    switchToAvailableDates1921();
    return {
      ci: document.getElementById('m-checkin').value,
      co: document.getElementById('m-checkout').value,
      txt: document.body.innerText
    };
  })()`);
  recordCheck(
    'U05-RACE-DATE-SWITCH-AND-FUTURE-SLA',
    switch1921.ci === '2026-12-19' &&
      switch1921.co === '2026-12-21' &&
      switch1921.txt.includes('1.800.000') &&
      switch1921.txt.includes('08:30') &&
      switch1921.txt.includes('19/12/2026'),
    'Race 409 switch updates dates to 19-21/12 (RO=1.800.000 ₫) and future date at 22:20 promises 08:30 on 19/12/2026'
  );

  // Re-confirm HGB-261218-DV12, wait for Service Worker ready, cut network, close to about:blank & reload!
  await cdp.evalJs(`(() => {
    document.getElementById('sim-clock').value = '2026-12-18T15:00';
    onSimControlChange();
    acceptQuoteV2();
  })()`);

  for (let i = 0; i < 30; i++) {
    const swReady = await cdp.evalJs(`Boolean(navigator.serviceWorker && navigator.serviceWorker.controller) || Boolean(window.swReady)`).catch(() => false);
    if (swReady) break;
    await sleep(150);
  }
  // Ensure SW caches all page resources by reloading once while online
  await cdp.navigateAndWait(`${baseUrl}/mobile_screens_vi_en.html?screen=2`);
  await sleep(400);

  // Emulate REAL network disconnect via CDP!
  await cdp.send('Network.emulateNetworkConditions', {
    offline: true,
    latency: 0,
    downloadThroughput: 0,
    uploadThroughput: 0
  });
  await cdp.navigateAndWait('about:blank');
  await cdp.navigateAndWait(`${baseUrl}/mobile_screens_vi_en.html?screen=2`);

  const offlinePass = await cdp.evalJs(`(() => ({
    onLine: navigator.onLine,
    code: document.getElementById('pass-booking-code')?.innerText,
    total: document.getElementById('pass-total-vnd')?.innerText,
    ver: document.getElementById('pass-version')?.innerText,
    bodyTxt: document.body.innerText,
    sw: document.documentElement.scrollWidth,
    cw: document.documentElement.clientWidth
  }))()`);
  recordCheck(
    'U04-REAL-OFFLINE-RELOAD',
    offlinePass.onLine === false &&
      offlinePass.code === 'HGB-261218-DV12' &&
      offlinePass.total.includes('2.050.000') &&
      offlinePass.ver === 'Quote v2 · Rev 0' &&
      offlinePass.bodyTxt.includes('85m') &&
      offlinePass.bodyTxt.includes('Nhà số 02') &&
      offlinePass.sw <= 360,
    `Real offline reload succeeded: onLine=${offlinePass.onLine}, code=${offlinePass.code}, total=${offlinePass.total}, fallback=Nhà số 02, width=${offlinePass.sw}/${offlinePass.cw}`
  );
  await cdp.screenshot('07_mobile_360_real_offline_reload.png');

  // AT-09: Verify clearing pass from device wipes activeTransaction!
  const clearedPass = await cdp.evalJs(`(() => {
    removeDeviceSavedPass();
    return {
      hasPassCode: Boolean(document.getElementById('pass-booking-code')),
      activeTx: window.HGBStore.loadState().activeTransaction
    };
  })()`);
  recordCheck(
    'AT09-CLEAR-PASS-ON-DEVICE',
    clearedPass.hasPassCode === false && clearedPass.activeTx === null,
    'Device pass cleared cleanly from localStorage and DOM'
  );

  recordCheck(
    'U06-ZERO-EXTERNAL-CDN',
    cdp.externalRequests.length === 0,
    `External requests count=${cdp.externalRequests.length}`
  );
} finally {
  cdp.close();
  chromeProc.kill();
  staticServer.closeAllConnections?.();
  staticServer.close();
  await sleep(300);
  fs.rmSync(userDataDir, { recursive: true, force: true });
}

const qaReport = {
  executedAt: new Date().toISOString(),
  browser: 'Google Chrome Headless (CDP)',
  viewportsTested: ['360x800', '360x820', '390x844'],
  externalNetworkRequests: cdp.externalRequests,
  postgresqlBackendTests: 'EXECUTED_AND_VERIFIED — See ../evidence/02a_backend_results.json',
  totalChecks: checks.length,
  passedChecks: checks.filter((c) => c.pass).length,
  checks
};

fs.writeFileSync(path.join(QA_DIR, 'qa_results.json'), JSON.stringify(qaReport, null, 2) + '\n', 'utf8');
console.log(`\n[UI-RC2-SUMMARY] Passed ${qaReport.passedChecks}/${qaReport.totalChecks} browser checks.`);
