import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { DomainError } from '../domain/errors.mjs';
import { REPO_ROOT } from '../db/pg-manager.mjs';
import { redactForLog } from '../security/crypto-redact.mjs';
import {
  searchStays,
  createInstantBooking,
  createManualRequest,
  issueOrReissueQuote,
  acceptQuote,
  releaseManualHold,
  proposeAmendment,
  acceptAmendment,
  getRequestDetails,
  getArrivalPass,
  updatePartnerCalendar,
  getOpsQueue,
  createOpsCase
} from '../services/booking-service.mjs';
import {
  createDemoGateCookieValue,
  verifyDemoGateToken,
  partnerDemoLogin,
  getPartnerPortalDashboard,
  lookupGuestTransaction,
  adminResetDemoDatabase
} from '../services/demo-portal-service.mjs';
import {
  listPartnerProperties,
  getPropertyCalendar,
  getPropertyRequests,
  getPropertyBookings,
  putPropertyCalendar,
  setRoomTypeSellingMode,
  registerPhysicalUnit
} from '../services/partner-core-service.mjs';

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.md': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.zip': 'application/zip',
  '.bundle': 'application/octet-stream'
};

const RELEASE_02A1_MAP = {
  'hgb-02a1-release-handoff.zip': ['dist-release', 'hgb-02a1-release-handoff.zip'],
  'hgb-package-02a1.bundle': ['dist-release', '02a1-handoff', 'hgb-package-02a1.bundle'],
  'SHA256SUMS.txt': ['dist-release', '02a1-handoff', 'SHA256SUMS.txt'],
  'RELEASE_RECORD_02A1.json': ['dist-release', '02a1-handoff', 'RELEASE_RECORD_02A1.json'],
  'RECEIVING_QA_VERIFY_02A1.md': ['dist-release', '02a1-handoff', 'RECEIVING_QA_VERIFY_02A1.md'],
  'qa_results.json': ['dist-release', '02a1-handoff', 'clean-repro-20261208024334', 'qa-evidence', 'qa_results.json']
};

function parseCookies(cookieHeader) {
  const out = {};
  if (!cookieHeader) return out;
  for (const part of String(cookieHeader).split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) {
      const k = part.slice(0, idx).trim();
      const v = part.slice(idx + 1).trim();
      out[k] = decodeURIComponent(v);
    }
  }
  return out;
}

function parseAuthHeaders(headers) {
  let staffApiKey = headers['x-api-key'] || null;
  let guestToken = headers['x-guest-token'] || null;
  const auth = headers['authorization'] || '';
  if (auth.startsWith('Bearer ')) {
    const tok = auth.slice(7).trim();
    if (tok.startsWith('hgb_staff_')) staffApiKey = tok;
    else guestToken = tok;
  } else if (auth.startsWith('ApiKey ')) {
    staffApiKey = auth.slice(7).trim();
  }
  return { staffApiKey, guestToken };
}

function resolveLocale(urlObj, headers, body) {
  const qLoc = urlObj.searchParams.get('locale');
  if (qLoc === 'en' || qLoc === 'vi') return qLoc;
  if (body?.locale === 'en' || body?.locale === 'vi') return body.locale;
  const al = String(headers['accept-language'] || '').toLowerCase();
  return al.startsWith('en') ? 'en' : 'vi';
}

async function readRawBody(req) {
  const chunks = [];
  for await (const ch of req) {
    chunks.push(ch);
  }
  return Buffer.concat(chunks).toString('utf8').trim();
}

async function readJsonBody(req) {
  const raw = await readRawBody(req);
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch (_) {
    throw new DomainError('INVALID_REQUEST', {
      message_vi: 'Nội dung JSON gửi lên không hợp lệ.',
      message_en: 'Malformed JSON request body.'
    });
  }
}

function escapeHtml(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderDemoGateHtml({ nextPath = '/', invalidAttempt = false }) {
  return `<!DOCTYPE html>
<html lang="vi">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Hà Giang Booking — Cổng Truy Cập Web Demo Nội Bộ [DỮ LIỆU GIẢ]</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; background: #F5F2EB; color: #1C231F; margin: 0; padding: 24px 16px; display: flex; justify-content: center; }
    .card { max-width: 440px; width: 100%; background: #FFFFFF; border: 2px solid #1E5631; border-radius: 14px; padding: 22px; box-sizing: border-box; box-shadow: 0 8px 24px rgba(0,0,0,0.08); }
    .badge { display: inline-block; background: #FEF3C7; color: #78350F; border: 1px solid #F59E0B; font-size: 12px; font-weight: 700; padding: 4px 10px; border-radius: 999px; margin-bottom: 12px; }
    h1 { font-size: 18px; margin: 0 0 8px; line-height: 1.35; }
    p { font-size: 13px; line-height: 1.5; color: #3F4A43; margin: 0 0 14px; }
    label { display: block; font-size: 13px; font-weight: 700; margin-bottom: 6px; }
    input[type="password"] { width: 100%; min-height: 44px; padding: 10px 12px; font-size: 15px; border: 1.5px solid #94A39B; border-radius: 8px; box-sizing: border-box; font-family: ui-monospace, monospace; }
    button { width: 100%; min-height: 46px; margin-top: 14px; background: #1E5631; color: #FFFFFF; font-weight: 700; font-size: 14px; border: none; border-radius: 8px; cursor: pointer; }
    .err { background: #FEE2E2; border: 1px solid #DC2626; color: #7F1D1D; padding: 10px 12px; border-radius: 8px; font-size: 13px; font-weight: 600; margin-bottom: 12px; }
  </style>
</head>
<body>
  <main class="card">
    <span class="badge">[DỮ LIỆU GIẢ / DEMO SANDBOX · CÓ GIỚI HẠN TRUY CẬP]</span>
    <h1>Hà Giang Booking — Cổng Demo Nội Bộ<br/><span style="font-size:14px;font-weight:500;color:#3F4A43;">Private Interactive Demo Gate (PostgreSQL 16)</span></h1>
    <p>Môi trường thử nghiệm dành riêng cho Chủ dự án và QA. Thanh toán thật, email thật, PMS và OTA đang <strong>TẮT</strong> (SMTP khóa tại <code>@sandbox.local</code>).</p>
    ${invalidAttempt ? '<div role="alert" class="err">Mã truy cập Demo không đúng. Vui lòng kiểm tra lại thông tin đăng nhập thử được gửi kèm. / Invalid Demo Access Code.</div>' : ''}
    <form method="POST" action="/demo-gate-unlock">
      <input type="hidden" name="next" value="${escapeHtml(nextPath)}" />
      <label for="passcode">Mã truy cập Cổng Demo (Demo Access Code)</label>
      <input id="passcode" name="passcode" type="password" autocomplete="current-password" required autofocus placeholder="Nhập mã truy cập..." />
      <button type="submit">Mở bản Web Demo / Enter Demo →</button>
    </form>
  </main>
</body>
</html>`;
}

function renderRelease02a1IndexHtml() {
  return `<!DOCTYPE html>
<html lang="vi">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Bộ Phát Hành Gói 02A.1 — Hà Giang Booking (Mục 3)</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; background: #F5F2EB; color: #1C231F; margin: 0; padding: 24px 16px; }
    .wrap { max-width: 860px; margin: 0 auto; background: #FFFFFF; border: 1px solid #CBD5CE; border-radius: 14px; padding: 24px; }
    h1 { font-size: 20px; margin: 0 0 8px; }
    p, li { font-size: 13.5px; line-height: 1.55; }
    code { font-family: ui-monospace, monospace; background: #EEF2EF; padding: 2px 6px; border-radius: 4px; font-size: 12.5px; word-break: break-all; }
    table { width: 100%; border-collapse: collapse; margin-top: 16px; font-size: 13px; }
    th, td { border: 1px solid #CBD5CE; padding: 10px 12px; text-align: left; vertical-align: top; }
    th { background: #EEF2EF; }
    a.dl { display: inline-block; background: #1E5631; color: #FFFFFF; text-decoration: none; padding: 7px 12px; border-radius: 6px; font-weight: 600; font-size: 12.5px; }
  </style>
</head>
<body>
  <main class="wrap">
    <h1>Bộ Phát Hành Nghiệm Thu Gói 02A.1 (Dành cho QA Phía Nhận · Mục 3)</h1>
    <p>Commit gốc bất biến: <code>cf970112a3ff8fa618221dbefc32c64db2e4435a</code> (tag <code>v3.0.1-02a1</code>). Mọi sửa đổi phục vụ bản Web Demo được ghi ở commit riêng phía sau để truy ngược độc lập.</p>
    <table>
      <thead>
        <tr>
          <th>Tệp bàn giao</th>
          <th>Mục đích & Mã băm công bố</th>
          <th>Tải trực tiếp</th>
        </tr>
      </thead>
      <tbody>
        <tr>
          <td><code>hgb-02a1-release-handoff.zip</code></td>
          <td>Trọn bộ đóng gói: Git bundle, <code>SHA256SUMS.txt</code>, <code>RELEASE_RECORD_02A1.json</code>, hướng dẫn kiểm định và toàn bộ thư mục <code>clean-repro-20261208024334/</code>.</td>
          <td><a class="dl" href="/release-02a1/hgb-02a1-release-handoff.zip">Tải trọn gói (.zip)</a></td>
        </tr>
        <tr>
          <td><code>hgb-package-02a1.bundle</code></td>
          <td>SHA-256 công bố: <code>3e38926e67400042d68cc599ba016990a7c31e717c5fa52b37ef003cdcf9c7e5</code></td>
          <td><a class="dl" href="/release-02a1/hgb-package-02a1.bundle">Tải Bundle</a></td>
        </tr>
        <tr>
          <td><code>SHA256SUMS.txt</code></td>
          <td>Manifest 72 mục · SHA-256 công bố: <code>73803740104bb8ef3113b5b901655473d12861c47ec9a8682f0cad7f0b6a9c53</code></td>
          <td><a class="dl" href="/release-02a1/SHA256SUMS.txt">Tải Manifest</a></td>
        </tr>
        <tr>
          <td><code>RELEASE_RECORD_02A1.json</code></td>
          <td>Biên bản phát hành máy đọc (<code>clean-repro-20261208024334</code>).</td>
          <td><a class="dl" href="/release-02a1/RELEASE_RECORD_02A1.json">Tải JSON</a></td>
        </tr>
        <tr>
          <td><code>qa_results.json</code></td>
          <td>Log kết quả 21/21 ca UI tĩnh của đợt chạy <code>clean-repro-20261208024334</code>.</td>
          <td><a class="dl" href="/release-02a1/qa_results.json">Tải Log 21 ca UI</a></td>
        </tr>
        <tr>
          <td><code>RECEIVING_QA_VERIFY_02A1.md</code></td>
          <td>Quy trình 4 bước kiểm hash, clone sạch, đối chiếu 72 tệp trước khi chạy lại QA với <code>--out-dir</code> riêng.</td>
          <td><a class="dl" href="/release-02a1/RECEIVING_QA_VERIFY_02A1.md">Tải Hướng dẫn</a></td>
        </tr>
      </tbody>
    </table>
  </main>
</body>
</html>`;
}

export function createAppServer({ pool, financeHandlers = null, logSink = null }) {
  const redactedAuditEntries = [];

  function writeAuditLog(entry) {
    const safeEntry = redactForLog({
      ts: new Date().toISOString(),
      ...entry
    });
    redactedAuditEntries.push(safeEntry);
    if (logSink) {
      fs.appendFileSync(logSink, JSON.stringify(safeEntry) + '\n', 'utf8');
    }
  }

  const server = http.createServer(async (req, res) => {
    const urlObj = new URL(req.url, 'http://127.0.0.1');
    const pathname = urlObj.pathname;
    const method = req.method.toUpperCase();
    let body = {};
    let locale = resolveLocale(urlObj, req.headers, null);

    const correlationId = req.headers['x-correlation-id']
      ? String(req.headers['x-correlation-id']).replace(/[^A-Za-z0-9_.:-]/g, '').slice(0, 80)
      : null;

    const sendJson = (status, payload, extraHeaders = {}) => {
      writeAuditLog({
        correlation_id: correlationId,
        method,
        pathname,
        client_ip: req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '127.0.0.1',
        headers: req.headers,
        request_body: body,
        status,
        response_body: payload
      });
      if (req.headers['x-test-drop-response-after-commit'] === '1' && status >= 200 && status < 300) {
        req.socket.destroy();
        return;
      }
      const hdrs = {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        ...extraHeaders
      };
      if (correlationId) hdrs['X-Correlation-Id'] = correlationId;
      res.writeHead(status, hdrs);
      res.end(JSON.stringify(payload));
    };

    try {
      // Optional Access Control Gate when HGB_DEMO_ACCESS_CODE is enabled for external HTTPS Demo
      const demoAccessCode = process.env.HGB_DEMO_ACCESS_CODE
        ? String(process.env.HGB_DEMO_ACCESS_CODE).trim()
        : '';

      if (demoAccessCode) {
        const isHttps = String(req.headers['x-forwarded-proto'] || '').toLowerCase() === 'https';
        const buildGateCookieHeader = () => {
          const val = createDemoGateCookieValue(demoAccessCode);
          return `hgb_demo_gate=${val}; Path=/; HttpOnly; SameSite=Lax; Max-Age=86400${isHttps ? '; Secure' : ''}`;
        };

        if (method === 'POST' && pathname === '/demo-gate-unlock') {
          const rawForm = await readRawBody(req);
          let submittedCode = '';
          let nextTarget = '/';
          if (String(req.headers['content-type'] || '').includes('application/json')) {
            const parsed = rawForm ? JSON.parse(rawForm) : {};
            submittedCode = String(parsed.passcode || '').trim();
            nextTarget = String(parsed.next || '/');
          } else {
            const formParams = new URLSearchParams(rawForm);
            submittedCode = String(formParams.get('passcode') || '').trim();
            nextTarget = String(formParams.get('next') || '/');
          }
          if (!nextTarget.startsWith('/') || nextTarget.startsWith('//')) nextTarget = '/';

          if (verifyDemoGateToken(createDemoGateCookieValue(submittedCode), demoAccessCode) && submittedCode === demoAccessCode) {
            res.writeHead(302, {
              'Set-Cookie': buildGateCookieHeader(),
              'Location': nextTarget,
              'Cache-Control': 'no-store'
            });
            res.end();
            return;
          }
          res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(renderDemoGateHtml({ nextPath: nextTarget, invalidAttempt: true }));
          return;
        }

        // Check URL query unlock (?access=...) -> sets HttpOnly cookie and redirects to clean URL
        const queryAccess = urlObj.searchParams.get('access');
        if (queryAccess && queryAccess.trim() === demoAccessCode) {
          const cleanParams = new URLSearchParams(urlObj.searchParams);
          cleanParams.delete('access');
          const qs = cleanParams.toString();
          const cleanLocation = pathname + (qs ? `?${qs}` : '');
          res.writeHead(302, {
            'Set-Cookie': buildGateCookieHeader(),
            'Location': cleanLocation,
            'Cache-Control': 'no-store'
          });
          res.end();
          return;
        }

        const cookies = parseCookies(req.headers['cookie']);
        const headerAccess = String(req.headers['x-demo-access'] || '').trim();
        const cookieAuthorized = verifyDemoGateToken(cookies.hgb_demo_gate, demoAccessCode);
        const headerAuthorized = headerAccess === demoAccessCode;

        if (!cookieAuthorized && !headerAuthorized) {
          if (pathname.startsWith('/api/')) {
            sendJson(401, {
              error: {
                code: 'DEMO_ACCESS_REQUIRED',
                message: locale === 'en'
                  ? 'Private demo access code is required.'
                  : 'Cần mã truy cập cổng demo nội bộ để gọi API này.',
                message_vi: 'Cần mã truy cập cổng demo nội bộ để gọi API này.',
                message_en: 'Private demo access code is required.'
              }
            });
            return;
          }
          res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(renderDemoGateHtml({ nextPath: pathname + (urlObj.search || ''), invalidAttempt: Boolean(queryAccess) }));
          return;
        }
      }

      // Parallel 02A.1 Release Verification Handoff Portal (/release-02a1/*)
      if (method === 'GET' && (pathname === '/release-02a1' || pathname === '/release-02a1/')) {
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store'
        });
        res.end(renderRelease02a1IndexHtml());
        return;
      }
      if (method === 'GET' && pathname.startsWith('/release-02a1/')) {
        const key = decodeURIComponent(pathname.slice('/release-02a1/'.length));
        const segments = RELEASE_02A1_MAP[key];
        if (!segments) {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Release artifact not found');
          return;
        }
        const absFile = path.join(REPO_ROOT, ...segments);
        if (!fs.existsSync(absFile)) {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Release artifact file not staged on server');
          return;
        }
        const stat = fs.statSync(absFile);
        const ext = path.extname(absFile).toLowerCase();
        res.writeHead(200, {
          'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
          'Content-Length': String(stat.size),
          'Content-Disposition': `attachment; filename="${key}"`,
          'Cache-Control': 'no-store'
        });
        fs.createReadStream(absFile).pipe(res);
        return;
      }

      // Serve static prototype assets from repo root for UI RC2 / Demo testing
      if (method === 'GET' && !pathname.startsWith('/api/')) {
        let relPath = pathname === '/' ? 'landing_page_ha_giang_booking.html' : pathname.replace(/^\/+/, '');
        if (relPath === 'host' || relPath === 'partner') {
          relPath = 'host_demo_portal.html';
        } else if (relPath === 'guest' || relPath === 'mobile') {
          relPath = 'mobile_screens_vi_en.html';
        }
        const safeResolved = path.resolve(REPO_ROOT, relPath);
        if (!safeResolved.startsWith(REPO_ROOT) || relPath.startsWith('.')) {
          res.writeHead(403);
          res.end('Forbidden');
          return;
        }
        if (fs.existsSync(safeResolved) && fs.statSync(safeResolved).isFile()) {
          const ext = path.extname(safeResolved).toLowerCase();
          res.writeHead(200, {
            'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
            'Service-Worker-Allowed': '/'
          });
          fs.createReadStream(safeResolved).pipe(res);
          return;
        }
        res.writeHead(404);
        res.end('Not Found');
        return;
      }

      if (method === 'POST' || method === 'PUT' || method === 'PATCH') {
        body = await readJsonBody(req);
        locale = resolveLocale(urlObj, req.headers, body);
      }

      const { staffApiKey, guestToken } = parseAuthHeaders(req.headers);
      const idempotencyKey = req.headers['idempotency-key'] || null;
      const guestSessionId = req.headers['x-guest-session-id'] || null;
      const clockHeader = req.headers['x-test-clock-ict'] || null;
      const shiftActiveHeader = req.headers['x-test-shift-active'] ?? null;

      if (req.headers['x-test-fault-before-commit'] === '1') {
        sendJson(503, {
          error: {
            code: 'SERVICE_INTERRUPTED_BEFORE_COMMIT',
            message: locale === 'en'
              ? 'Network/API interrupted before booking commitment. Room has NOT been confirmed or charged.'
              : 'Kết nối API bị gián đoạn trước khi ghi nhận giao dịch. Đơn CHƯA được xác nhận và chưa giữ phòng.',
            confirmed: false,
            next_action: 'RETRY_SAFELY_WITH_SAME_IDEMPOTENCY_KEY'
          }
        });
        return;
      }

      // Health check
      if (method === 'GET' && pathname === '/api/v1/health') {
        const pgRes = await pool.query(`SELECT version() AS pg_version, current_setting('TimeZone') AS tz`);
        sendJson(200, {
          ok: true,
          pg_version: pgRes.rows[0].pg_version,
          timezone: pgRes.rows[0].tz,
          demo_mode: Boolean(demoAccessCode)
        });
        return;
      }

      // Demo Partner Login & Dashboard & Guest Lookup & Admin Reset
      // Partner core (multi-property) API used by /doi-tac
      if (method === 'GET' && pathname === '/api/v1/partner/properties') {
        sendJson(200, await listPartnerProperties(pool, { staffApiKey }));
        return;
      }
      const ppMatch = pathname.match(/^\/api\/v1\/partner\/properties\/([^/]+)\/(calendar|requests|bookings|physical-units)$/);
      if (ppMatch) {
        const propertyCode = decodeURIComponent(ppMatch[1]);
        const what = ppMatch[2];
        if (method === 'GET' && what === 'calendar') {
          sendJson(200, await getPropertyCalendar(pool, {
            staffApiKey, propertyCode, from: urlObj.searchParams.get('from'), to: urlObj.searchParams.get('to')
          }));
          return;
        }
        if (method === 'GET' && what === 'requests') {
          sendJson(200, await getPropertyRequests(pool, { staffApiKey, propertyCode }));
          return;
        }
        if (method === 'GET' && what === 'bookings') {
          sendJson(200, await getPropertyBookings(pool, { staffApiKey, propertyCode }));
          return;
        }
        if (method === 'PUT' && what === 'calendar') {
          const out = await putPropertyCalendar(pool, { staffApiKey, propertyCode, idempotencyKey, body });
          sendJson(out.httpStatus, out.body, { 'X-Idempotent-Replay': String(out.replayed) });
          return;
        }
        if (method === 'POST' && what === 'physical-units') {
          sendJson(201, await registerPhysicalUnit(pool, {
            staffApiKey, propertyCode, roomTypeCode: body?.room_type_code, unitCode: body?.unit_code
          }));
          return;
        }
      }
      const smMatch = pathname.match(/^\/api\/v1\/partner\/properties\/([^/]+)\/room-types\/([^/]+)\/selling-mode$/);
      if (method === 'PUT' && smMatch) {
        sendJson(200, await setRoomTypeSellingMode(pool, {
          staffApiKey,
          propertyCode: decodeURIComponent(smMatch[1]),
          roomTypeCode: decodeURIComponent(smMatch[2]),
          sellingMode: body?.selling_mode
        }));
        return;
      }

      if (method === 'POST' && pathname === '/api/v1/partner/demo-login') {
        const out = partnerDemoLogin({ username: body?.username, pin: body?.pin });
        sendJson(200, out);
        return;
      }

      if (method === 'GET' && pathname === '/api/v1/partner/dashboard') {
        const data = await getPartnerPortalDashboard(pool, {
          staffApiKey,
          propertyCode: urlObj.searchParams.get('property_code') || 'MOCK-DV-02'
        });
        sendJson(200, data);
        return;
      }

      if (method === 'POST' && pathname === '/api/v1/bookings/lookup') {
        const data = await lookupGuestTransaction(pool, {
          code: body?.code,
          contactVerifier: body?.contact_verifier,
          guestToken
        });
        sendJson(200, data);
        return;
      }

      if (method === 'POST' && pathname === '/api/v1/demo/reset') {
        const adminPin = req.headers['x-demo-admin-pin'] || body?.admin_pin || '';
        const out = await adminResetDemoDatabase(pool, { adminPin });
        sendJson(200, out);
        return;
      }

      // 1. GET /api/v1/stays
      if (method === 'GET' && pathname === '/api/v1/stays') {
        const childrenParam = urlObj.searchParams.get('children_ages');
        const children_ages = childrenParam
          ? childrenParam.split(',').filter((x) => x.trim() !== '').map(Number)
          : [];
        const optInParam = urlObj.searchParams.get('opt_in_fees');
        const opt_in_fee_codes = optInParam ? optInParam.split(',').filter(Boolean) : [];

        const data = await searchStays(pool, {
          destination: urlObj.searchParams.get('destination') || 'all',
          room_type_code: urlObj.searchParams.get('room_type_code') || null,
          check_in: urlObj.searchParams.get('check_in'),
          check_out: urlObj.searchParams.get('check_out'),
          adults: urlObj.searchParams.get('adults') || 2,
          children_ages,
          opt_in_fee_codes,
          locale,
          clockHeader,
          shiftActiveHeader
        });
        sendJson(200, data);
        return;
      }

      // 2. POST /api/v1/bookings/instant
      if (method === 'POST' && pathname === '/api/v1/bookings/instant') {
        const out = await createInstantBooking(pool, {
          idempotencyKey,
          guestSessionId,
          correlationId,
          body: { ...body, locale },
          clockHeader,
          shiftActiveHeader
        });
        sendJson(out.httpStatus, out.body, { 'X-Idempotent-Replay': String(out.replayed) });
        return;
      }

      // 3. POST /api/v1/requests
      if (method === 'POST' && pathname === '/api/v1/requests') {
        const out = await createManualRequest(pool, {
          idempotencyKey,
          guestSessionId,
          correlationId,
          body: { ...body, locale },
          clockHeader,
          shiftActiveHeader
        });
        sendJson(out.httpStatus, out.body, { 'X-Idempotent-Replay': String(out.replayed) });
        return;
      }

      // 4. POST /api/v1/requests/:id/quotes
      const issueQuoteMatch = pathname.match(/^\/api\/v1\/requests\/([^/]+)\/quotes$/);
      if (method === 'POST' && issueQuoteMatch) {
        const out = await issueOrReissueQuote(pool, {
          staffApiKey,
          idempotencyKey,
          correlationId,
          requestIdOrCode: decodeURIComponent(issueQuoteMatch[1]),
          body,
          clockHeader
        });
        sendJson(out.httpStatus, out.body, { 'X-Idempotent-Replay': String(out.replayed) });
        return;
      }

      // 5. GET /api/v1/requests/:id
      const getReqMatch = pathname.match(/^\/api\/v1\/requests\/([^/]+)$/);
      if (method === 'GET' && getReqMatch) {
        const data = await getRequestDetails(pool, {
          requestIdOrCode: decodeURIComponent(getReqMatch[1]),
          guestToken,
          staffApiKey
        });
        sendJson(200, data);
        return;
      }

      // 6. POST /api/v1/quotes/:id/accept
      const acceptQuoteMatch = pathname.match(/^\/api\/v1\/quotes\/([^/]+)\/accept$/);
      if (method === 'POST' && acceptQuoteMatch) {
        const out = await acceptQuote(pool, {
          guestToken,
          staffApiKey,
          idempotencyKey,
          correlationId,
          quoteId: decodeURIComponent(acceptQuoteMatch[1]),
          body
        });
        sendJson(out.httpStatus, out.body, { 'X-Idempotent-Replay': String(out.replayed) });
        return;
      }

      // 7. POST /api/v1/holds/:id/release
      const relHoldMatch = pathname.match(/^\/api\/v1\/holds\/([^/]+)\/release$/);
      if (method === 'POST' && relHoldMatch) {
        const out = await releaseManualHold(pool, {
          staffApiKey,
          idempotencyKey,
          holdId: decodeURIComponent(relHoldMatch[1]),
          body
        });
        sendJson(out.httpStatus, out.body, { 'X-Idempotent-Replay': String(out.replayed) });
        return;
      }

      // 8. POST /api/v1/bookings/:id/amendments/propose
      const propAmendMatch = pathname.match(/^\/api\/v1\/bookings\/([^/]+)\/amendments\/propose$/);
      if (method === 'POST' && propAmendMatch) {
        const out = await proposeAmendment(pool, {
          staffApiKey,
          guestToken,
          idempotencyKey,
          bookingIdOrCode: decodeURIComponent(propAmendMatch[1]),
          body,
          clockHeader
        });
        sendJson(out.httpStatus, out.body, { 'X-Idempotent-Replay': String(out.replayed) });
        return;
      }

      // 9. POST /api/v1/bookings/:id/amendments/:aid/accept
      const accAmendMatch = pathname.match(/^\/api\/v1\/bookings\/([^/]+)\/amendments\/([^/]+)\/accept$/);
      if (method === 'POST' && accAmendMatch) {
        const out = await acceptAmendment(pool, {
          guestToken,
          staffApiKey,
          idempotencyKey,
          bookingIdOrCode: decodeURIComponent(accAmendMatch[1]),
          amendmentId: decodeURIComponent(accAmendMatch[2]),
          body
        });
        sendJson(out.httpStatus, out.body, { 'X-Idempotent-Replay': String(out.replayed) });
        return;
      }

      // 10. GET /api/v1/bookings/:code/arrival-pass
      const passMatch = pathname.match(/^\/api\/v1\/bookings\/([^/]+)\/arrival-pass$/);
      if (method === 'GET' && passMatch) {
        const data = await getArrivalPass(pool, {
          bookingCode: decodeURIComponent(passMatch[1]),
          guestToken,
          staffApiKey
        });
        sendJson(200, data);
        return;
      }

      // 11. PUT /api/v1/partner/calendar
      if (method === 'PUT' && pathname === '/api/v1/partner/calendar') {
        const out = await updatePartnerCalendar(pool, {
          staffApiKey,
          idempotencyKey,
          body
        });
        sendJson(out.httpStatus, out.body, { 'X-Idempotent-Replay': String(out.replayed) });
        return;
      }

      // 12. GET /api/v1/ops/queue & POST /api/v1/ops/cases
      if (method === 'GET' && pathname === '/api/v1/ops/queue') {
        const data = await getOpsQueue(pool, { staffApiKey });
        sendJson(200, data);
        return;
      }
      if (method === 'POST' && pathname === '/api/v1/ops/cases') {
        const out = await createOpsCase(pool, {
          staffApiKey,
          idempotencyKey,
          body
        });
        sendJson(out.httpStatus, out.body, { 'X-Idempotent-Replay': String(out.replayed) });
        return;
      }

      // 13. Pluggable Finance / Reconciliation routes (PR 3)
      if (financeHandlers && pathname.startsWith('/api/v1/finance/')) {
        const handled = await financeHandlers({
          method,
          pathname,
          urlObj,
          body,
          staffApiKey,
          idempotencyKey,
          sendJson
        });
        if (handled) return;
      }

      throw new DomainError('NOT_FOUND');
    } catch (err) {
      if (err instanceof DomainError) {
        sendJson(err.httpStatus, err.toJSON(locale));
      } else {
        sendJson(500, {
          error: {
            code: 'INTERNAL_SERVER_ERROR',
            message: locale === 'en' ? 'Internal sandbox error.' : 'Lỗi hệ thống nội bộ sandbox.',
            detail: redactForLog(String(err?.message || err))
          }
        });
      }
    }
  });

  server.getRedactedAuditEntries = () => redactedAuditEntries;
  return server;
}
