import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const execFileAsync = promisify(execFile);
import {
  REPO_ROOT,
  ensureDatabaseReady,
  runMigrations,
  createIndependentClient,
  shutdownDatabase
} from '../src/db/pg-manager.mjs';
import { resetAndSeedDatabase, SANDBOX_STAFF_KEYS } from '../src/db/seed.mjs';
import { createAppServer } from '../src/http/app.mjs';
import { createFinanceHttpHandlers } from '../src/services/reconciliation-service.mjs';
import {
  createInstantBooking,
  issueOrReissueQuote,
  acceptQuote,
  evaluateExpiryBoundary
} from '../src/services/booking-service.mjs';
import {
  sweepSingleRequestHolds,
  runExpiredHoldsSweeper
} from '../src/worker/sweeper.mjs';
import { MockSmtpSink } from '../src/smtp/mock-smtp-sink.mjs';
import { dispatchPendingOutboxMessages } from '../src/worker/outbox-dispatcher.mjs';
import { backupAndRestoreToSeparateSandboxDb } from '../src/db/backup-restore.mjs';

const outDirArgIdx = process.argv.indexOf('--out-dir');
const EVIDENCE_DIR = outDirArgIdx !== -1 && process.argv[outDirArgIdx + 1]
  ? path.resolve(REPO_ROOT, process.argv[outDirArgIdx + 1])
  : path.join(REPO_ROOT, 'evidence');
fs.mkdirSync(EVIDENCE_DIR, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitForBackendLockWait(pool, targetPid, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const r = await pool.query(
      `SELECT pid, state, wait_event_type, wait_event
         FROM pg_stat_activity
        WHERE pid = $1`,
      [targetPid]
    );
    if (r.rowCount > 0 && r.rows[0].wait_event_type === 'Lock') {
      return {
        observed_lock_wait: true,
        wait_event_type: r.rows[0].wait_event_type,
        wait_event: r.rows[0].wait_event,
        observed_at: new Date().toISOString()
      };
    }
    await sleep(15);
  }
  return { observed_lock_wait: false };
}

function buildJUnitXml(suiteName, cases, totalDurationSec) {
  const failures = cases.filter((c) => c.status === 'FAIL').length;
  const skipped = cases.filter((c) => c.status === 'DEFERRED').length;
  const esc = (s) =>
    String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');

  const lines = [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<testsuites>`,
    `  <testsuite name="${esc(suiteName)}" tests="${cases.length}" failures="${failures}" skipped="${skipped}" time="${totalDurationSec.toFixed(3)}">`
  ];
  for (const c of cases) {
    lines.push(`    <testcase classname="HaGiangBooking.Package02A" name="${esc(c.id + ' - ' + c.title)}" time="${(c.duration_ms / 1000).toFixed(3)}">`);
    if (c.status === 'DEFERRED') {
      lines.push(`      <skipped message="${esc(c.observed_summary)}" />`);
    } else if (c.status === 'FAIL') {
      lines.push(`      <failure message="${esc(c.error || 'Assertion failed')}">${esc(c.stack || '')}</failure>`);
    }
    lines.push(`    </testcase>`);
  }
  lines.push(`  </testsuite>`, `</testsuites>`);
  return lines.join('\n') + '\n';
}

const { pool } = await ensureDatabaseReady();
await runMigrations(pool);

const pgMetaRes = await pool.query(
  `SELECT version() AS pg_version, current_setting('server_version') AS server_ver, current_setting('TimeZone') AS tz`
);
const pgMeta = pgMetaRes.rows[0];
console.log(`[02A-TEST] Connected to ${pgMeta.pg_version} (TZ=${pgMeta.tz})`);

const logFilePath = path.join(REPO_ROOT, '.pg-data', 'http-audit-02a.jsonl');
if (fs.existsSync(logFilePath)) fs.unlinkSync(logFilePath);

const financeHandlers = createFinanceHttpHandlers(pool);
const server = createAppServer({ pool, financeHandlers, logSink: logFilePath });
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const baseUrl = `http://127.0.0.1:${port}`;

async function apiCall(method, urlPath, {
  headers = {},
  body = undefined
} = {}) {
  const opts = {
    method,
    headers: {
      'Accept': 'application/json',
      ...headers
    }
  };
  if (body !== undefined) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  const resp = await fetch(`${baseUrl}${urlPath}`, opts);
  const json = await resp.json();
  return { status: resp.status, headers: resp.headers, data: json };
}

const caseResults = [];
const twoSessionTraces = {
  postgresql_version: pgMeta.pg_version,
  server_version: pgMeta.server_ver,
  timezone: pgMeta.tz,
  executed_at: new Date().toISOString(),
  at03_rounds: [],
  at04_lock_wait_expiry: null,
  at04_worker_vs_accept_race: null,
  at06_manual_unit_overlap: null
};
let reconciliationDump = null;
let dongVanRestoreAudit = null;

async function runCase(id, title, expectedSummary, fn) {
  const t0 = performance.now();
  try {
    const res = await fn();
    const duration_ms = Math.round(performance.now() - t0);
    const entry = {
      id,
      title,
      status: res?.status || 'PASS',
      duration_ms,
      expected_summary: expectedSummary,
      observed_summary: res?.summary || 'All assertions passed',
      evidence: res?.evidence || {}
    };
    caseResults.push(entry);
    console.log(`  [${entry.status}] ${id} (${duration_ms}ms): ${entry.observed_summary}`);
  } catch (err) {
    const duration_ms = Math.round(performance.now() - t0);
    caseResults.push({
      id,
      title,
      status: 'FAIL',
      duration_ms,
      expected_summary: expectedSummary,
      observed_summary: String(err.message),
      error: String(err.message),
      stack: String(err.stack || '')
    });
    console.error(`  [FAIL] ${id}: ${err.message}\n${err.stack}`);
  }
}

const suiteStart = performance.now();

try {
  // =========================================================================
  // AT-01: Pricing by Guest Party & VI/EN + Client Timezone Invariance
  // =========================================================================
  await runCase(
    'AT-01',
    'Giá theo thành phần khách & bất biến VI/EN, múi giờ máy khách (UTC+7, UTC, UTC-8)',
    '18-20/12: 2A -> RO 1.800.000 / BB 2.040.000; 2A+1C(7) -> RO 1.900.000 / BB 2.140.000 across VI/EN & 3 TZs',
    async () => {
      await resetAndSeedDatabase(pool);

      const s2a = await apiCall(
        'GET',
        '/api/v1/stays?destination=ha-giang-city&room_type_code=RM-HG01-DLX&check_in=2026-12-18&check_out=2026-12-20&adults=2',
        { headers: { 'X-Test-Clock-Ict': '2026-12-15T10:00', 'Accept-Language': 'vi' } }
      );
      assert.equal(s2a.status, 200);
      const hg2a = s2a.data.stays[0];
      const ro2a = hg2a.rate_plans.find((p) => p.rate_plan_code === 'RO');
      const bb2a = hg2a.rate_plans.find((p) => p.rate_plan_code === 'BB');
      assert.equal(ro2a.mandatory_total_vnd, 1800000);
      assert.equal(bb2a.mandatory_total_vnd, 2040000);

      // 2 adults + 1 child age 7 across client timezones UTC+7, UTC, UTC-8 and VI/EN
      const tzs = ['Asia/Ho_Chi_Minh', 'UTC', 'America/Los_Angeles'];
      const tzChecks = [];
      for (const tz of tzs) {
        for (const lang of ['vi', 'en']) {
          const { stdout: outRaw } = await execFileAsync(
            process.execPath,
            [
              '-e',
              `fetch("${baseUrl}/api/v1/stays?destination=ha-giang-city&room_type_code=RM-HG01-DLX&check_in=2026-12-18&check_out=2026-12-20&adults=2&children_ages=7", { headers: { "Accept-Language": "${lang}", "X-Test-Clock-Ict": "2026-12-15T10:00" } }).then(r=>r.json()).then(j=>process.stdout.write(JSON.stringify(j)))`
            ],
            { env: { ...process.env, TZ: tz }, encoding: 'utf8' }
          );
          const parsed = JSON.parse(outRaw);
          const plans = parsed.stays[0].rate_plans;
          const ro = plans.find((p) => p.rate_plan_code === 'RO').mandatory_total_vnd;
          const bb = plans.find((p) => p.rate_plan_code === 'BB').mandatory_total_vnd;
          assert.equal(parsed.nights, 2);
          assert.equal(parsed.check_in_date, '2026-12-18');
          assert.equal(parsed.check_out_date, '2026-12-20');
          assert.equal(ro, 1900000);
          assert.equal(bb, 2140000);
          tzChecks.push({ tz, lang, nights: parsed.nights, ro, bb });
        }
      }

      return {
        summary: '2A = 1.80M/2.04M VND; 2A+1C(7) = 1.90M/2.14M VND invariant across VI/EN and UTC+7, UTC, UTC-8',
        evidence: { ro_2a: 1800000, bb_2a: 2040000, tz_locale_matrix: tzChecks }
      };
    }
  );

  // =========================================================================
  // AT-02: Server-Side Capacity (1+2, 2+2, 3+0), Dates, Out-of-Pilot, Price vs Stock
  // =========================================================================
  await runCase(
    'AT-02',
    'Chặn vượt sức chứa (gồm cả 1+2, 2+2, 3+0), ngày sai/đã qua, ngoài cụm và tách thiếu giá (422) khỏi thiếu tồn (409)',
    'Rejects 1+2/2+2/3+0 (422 CAPACITY_EXCEEDED), reversed/past dates (422 INVALID_DATE_RANGE), Pả Vi (422 OUTSIDE_PILOT_CLUSTER), 26/12 (422 PRICE_MISSING), 10/01 (409 INVENTORY_UNAVAILABLE); 0 new bookings',
    async () => {
      await resetAndSeedDatabase(pool);
      const beforeCnt = Number((await pool.query(`SELECT COUNT(*)::int AS c FROM bookings`)).rows[0].c);
      const guestSess = crypto.randomUUID();

      // 1) Capacity checks: 1+2 (Fix 3.1!), 2+2, 3+0 on BOTH search and instant write
      const badParties = [
        { label: '1A+2C', adults: 1, children: [4, 7] },
        { label: '2A+2C', adults: 2, children: [4, 9] },
        { label: '3A+0C', adults: 3, children: [] }
      ];
      for (const bp of badParties) {
        const s = await apiCall(
          'GET',
          `/api/v1/stays?destination=ha-giang-city&room_type_code=RM-HG01-DLX&check_in=2026-12-18&check_out=2026-12-20&adults=${bp.adults}&children_ages=${bp.children.join(',')}`,
          { headers: { 'X-Test-Clock-Ict': '2026-12-15T10:00' } }
        );
        assert.equal(s.status, 422);
        assert.equal(s.data.error.code, 'CAPACITY_EXCEEDED');

        const w = await apiCall('POST', '/api/v1/bookings/instant', {
          headers: {
            'Idempotency-Key': crypto.randomUUID(),
            'X-Guest-Session-Id': guestSess,
            'X-Test-Clock-Ict': '2026-12-15T10:00'
          },
          body: {
            room_type_code: 'RM-HG01-DLX',
            rate_plan_code: 'BB',
            check_in_date: '2026-12-18',
            check_out_date: '2026-12-20',
            adults: bp.adults,
            children_ages: bp.children,
            guest_name: 'Test Guest',
            guest_email: 'guest.cap@sandbox.local',
            guest_phone: '0911222333'
          }
        });
        assert.equal(w.status, 422);
        assert.equal(w.data.error.code, 'CAPACITY_EXCEEDED');
      }

      // 2) Reversed dates & past check-in date -> unified 422 INVALID_DATE_RANGE (Fix 3.6)
      const rev = await apiCall(
        'GET',
        '/api/v1/stays?destination=ha-giang-city&check_in=2026-12-20&check_out=2026-12-18&adults=2',
        { headers: { 'X-Test-Clock-Ict': '2026-12-15T10:00' } }
      );
      assert.equal(rev.status, 422);
      assert.equal(rev.data.error.code, 'INVALID_DATE_RANGE');

      const past = await apiCall('POST', '/api/v1/bookings/instant', {
        headers: {
          'Idempotency-Key': crypto.randomUUID(),
          'X-Guest-Session-Id': guestSess,
          'X-Test-Clock-Ict': '2026-12-18T10:00'
        },
        body: {
          room_type_code: 'RM-HG01-DLX',
          rate_plan_code: 'RO',
          check_in_date: '2026-12-15',
          check_out_date: '2026-12-17',
          adults: 2,
          children_ages: [],
          guest_name: 'Test Guest',
          guest_email: 'guest.past@sandbox.local',
          guest_phone: '0911222333'
        }
      });
      assert.equal(past.status, 422);
      assert.equal(past.data.error.code, 'INVALID_DATE_RANGE');

      // 3) Out-of-pilot Pả Vi / Mèo Vạc -> 422 OUTSIDE_PILOT_CLUSTER
      const pavi = await apiCall(
        'GET',
        '/api/v1/stays?destination=P%E1%BA%A3%20Vi&check_in=2026-12-18&check_out=2026-12-20&adults=2',
        { headers: { 'X-Test-Clock-Ict': '2026-12-15T10:00' } }
      );
      assert.equal(pavi.status, 422);
      assert.equal(pavi.data.error.code, 'OUTSIDE_PILOT_CLUSTER');

      // 4) Missing price on 2026-12-26 (inventory exists!) -> 422 PRICE_MISSING with exact missing_dates
      const missPrice = await apiCall('POST', '/api/v1/bookings/instant', {
        headers: {
          'Idempotency-Key': crypto.randomUUID(),
          'X-Guest-Session-Id': guestSess,
          'X-Test-Clock-Ict': '2026-12-15T10:00'
        },
        body: {
          room_type_code: 'RM-HG01-DLX',
          rate_plan_code: 'RO',
          check_in_date: '2026-12-25',
          check_out_date: '2026-12-27',
          adults: 2,
          children_ages: [],
          guest_name: 'Test Guest',
          guest_email: 'guest.mp@sandbox.local',
          guest_phone: '0911222333'
        }
      });
      assert.equal(missPrice.status, 422);
      assert.equal(missPrice.data.error.code, 'PRICE_MISSING');
      assert.deepEqual(missPrice.data.error.missing_dates, ['2026-12-26']);

      // 5) Missing inventory row on 2027-01-10 (rate_days IS priced!) -> 409 INVENTORY_UNAVAILABLE (Fix 3.1)
      const missInv = await apiCall('POST', '/api/v1/bookings/instant', {
        headers: {
          'Idempotency-Key': crypto.randomUUID(),
          'X-Guest-Session-Id': guestSess,
          'X-Test-Clock-Ict': '2026-12-15T10:00'
        },
        body: {
          room_type_code: 'RM-HG01-DLX',
          rate_plan_code: 'RO',
          check_in_date: '2027-01-10',
          check_out_date: '2027-01-11',
          adults: 2,
          children_ages: [],
          guest_name: 'Test Guest',
          guest_email: 'guest.mi@sandbox.local',
          guest_phone: '0911222333'
        }
      });
      assert.equal(missInv.status, 409);
      assert.equal(missInv.data.error.code, 'INVENTORY_UNAVAILABLE');
      assert.deepEqual(missInv.data.error.unavailable_dates, ['2027-01-10']);

      // 6) Concurrent price fingerprint conflict -> 409 PRICING_VERSION_CONFLICT
      const staleFp = await apiCall('POST', '/api/v1/bookings/instant', {
        headers: {
          'Idempotency-Key': crypto.randomUUID(),
          'X-Guest-Session-Id': guestSess,
          'X-Test-Clock-Ict': '2026-12-15T10:00'
        },
        body: {
          room_type_code: 'RM-HG01-DLX',
          rate_plan_code: 'BB',
          check_in_date: '2026-12-18',
          check_out_date: '2026-12-20',
          adults: 2,
          children_ages: [7],
          expected_pricing_fingerprint: 'sha256:stale_old_fingerprint',
          guest_name: 'Test Guest',
          guest_email: 'guest.fp@sandbox.local',
          guest_phone: '0911222333'
        }
      });
      assert.equal(staleFp.status, 409);
      assert.equal(staleFp.data.error.code, 'PRICING_VERSION_CONFLICT');

      const afterCnt = Number((await pool.query(`SELECT COUNT(*)::int AS c FROM bookings`)).rows[0].c);
      assert.equal(afterCnt - beforeCnt, 0);

      return {
        summary: 'All invalid capacities (1+2, 2+2, 3+0), reversed/past dates, Pả Vi, missing-price 26/12 (422), missing-stock 10/01 (409), and stale fingerprint (409) rejected with 0 new bookings',
        evidence: {
          missing_price_dates: missPrice.data.error.missing_dates,
          missing_inventory_dates: missInv.data.error.unavailable_dates,
          new_bookings_created: afterCnt - beforeCnt
        }
      };
    }
  );

  // =========================================================================
  // AT-03: 20 Rounds Two-Connection Race RO vs BB on Last Room + Mid-Tx Fault
  // =========================================================================
  await runCase(
    'AT-03',
    'Hai gói RO & BB tranh căn phân bổ cuối cùng: 20 vòng trên 2 kết nối PostgreSQL thật + lỗi giữa giao dịch',
    '20 rounds alternating RO & BB lock winner (10 BB wins, 10 RO wins): 1 CONFIRMED + 1 409 INVENTORY_UNAVAILABLE per round; dates 17/20 & other rooms untouched; mid-tx fault leaves 0 artifacts',
    async () => {
      let bbWins = 0;
      let roWins = 0;

      for (let round = 1; round <= 20; round++) {
        await resetAndSeedDatabase(pool);
        const seededBookingsCount = Number((await pool.query(`SELECT COUNT(*)::int AS c FROM bookings`)).rows[0].c);

        const connA = await createIndependentClient();
        const connB = await createIndependentClient();
        try {
          const pidA = (await connA.query('SELECT pg_backend_pid() AS p')).rows[0].p;
          const pidB = (await connB.query('SELECT pg_backend_pid() AS p')).rows[0].p;
          assert.notEqual(pidA, pidB);

          const winnerPlan = round % 2 === 1 ? 'BB' : 'RO';
          const loserPlan = winnerPlan === 'BB' ? 'RO' : 'BB';

          const winnerLockedBarrier = createDeferred();
          const allowWinnerCommitBarrier = createDeferred();
          const traceWinner = { role: 'LOCK_FIRST', plan: winnerPlan };
          const traceLoser = { role: 'LOCK_SECOND', plan: loserPlan };

          const winnerPromise = createInstantBooking(connA, {
            idempotencyKey: crypto.randomUUID(),
            guestSessionId: crypto.randomUUID(),
            clockHeader: '2026-12-15T10:00',
            trace: traceWinner,
            hooks: {
              onAfterInventoryLock: async () => {
                winnerLockedBarrier.resolve();
                await allowWinnerCommitBarrier.promise;
              }
            },
            body: {
              room_type_code: 'RM-HG01-DLX',
              rate_plan_code: winnerPlan,
              check_in_date: '2026-12-18',
              check_out_date: '2026-12-20',
              adults: 2,
              children_ages: [7],
              guest_name: `Guest ${winnerPlan} R${round}`,
              guest_email: `winner.r${round}@sandbox.local`,
              guest_phone: '0912111222'
            }
          });

          await winnerLockedBarrier.promise;

          // Launch loser on connB while connA holds FOR UPDATE lock on 18/12 & 19/12
          const loserPromise = createInstantBooking(connB, {
            idempotencyKey: crypto.randomUUID(),
            guestSessionId: crypto.randomUUID(),
            clockHeader: '2026-12-15T10:00',
            trace: traceLoser,
            body: {
              room_type_code: 'RM-HG01-DLX',
              rate_plan_code: loserPlan,
              check_in_date: '2026-12-18',
              check_out_date: '2026-12-20',
              adults: 2,
              children_ages: [7],
              guest_name: `Guest ${loserPlan} R${round}`,
              guest_email: `loser.r${round}@sandbox.local`,
              guest_phone: '0912333444'
            }
          }).then(
            (res) => ({ ok: true, res }),
            (err) => ({ ok: false, err })
          );

          // Wait until PostgreSQL pg_stat_activity confirms connB is blocked on Lock!
          const lockObs = await waitForBackendLockWait(pool, pidB);
          assert.equal(lockObs.observed_lock_wait, true, `Round ${round}: Expected pidB=${pidB} to wait on PG row lock`);

          allowWinnerCommitBarrier.resolve();

          const [winOut, loseOut] = await Promise.all([winnerPromise, loserPromise]);
          assert.equal(winOut.httpStatus, 201);
          assert.equal(winOut.body.status, 'CONFIRMED');
          assert.equal(loseOut.ok, false);
          assert.equal(loseOut.err.httpStatus, 409);
          assert.equal(loseOut.err.code, 'INVENTORY_UNAVAILABLE');

          if (winnerPlan === 'BB') {
            bbWins += 1;
            assert.equal(winOut.body.mandatory_total_vnd, 2140000);
            assert.equal(winOut.body.booking_code, 'HGB-261218-HG01');
          } else {
            roWins += 1;
            assert.equal(winOut.body.mandatory_total_vnd, 1900000);
            assert.notEqual(winOut.body.booking_code, 'HGB-261218-HG01');
          }

          // Verify inventory & version isolation across dates 17, 18, 19, 20 and other rooms!
          const invCheck = await pool.query(
            `SELECT rt.code, iday.stay_date, iday.allocated_units, iday.held_units, iday.confirmed_units, iday.version
               FROM inventory_days iday
               JOIN room_types rt ON rt.id = iday.room_type_id
              WHERE (rt.code = 'RM-HG01-DLX' AND iday.stay_date IN ('2026-12-17','2026-12-18','2026-12-19','2026-12-20'))
                 OR (rt.code IN ('RM-HG01-SUITE','RM-DV02-FAM') AND iday.stay_date IN ('2026-12-18','2026-12-19'))
              ORDER BY rt.code ASC, iday.stay_date ASC`
          );
          const m = new Map(invCheck.rows.map((r) => [`${r.code}:${r.stay_date}`, r]));

          assert.deepEqual(
            [m.get('RM-HG01-DLX:2026-12-17').confirmed_units, m.get('RM-HG01-DLX:2026-12-17').version],
            [1, 4]
          );
          assert.deepEqual(
            [m.get('RM-HG01-DLX:2026-12-18').confirmed_units, m.get('RM-HG01-DLX:2026-12-18').version],
            [3, 9]
          );
          assert.deepEqual(
            [m.get('RM-HG01-DLX:2026-12-19').confirmed_units, m.get('RM-HG01-DLX:2026-12-19').version],
            [2, 6]
          );
          assert.deepEqual(
            [m.get('RM-HG01-DLX:2026-12-20').confirmed_units, m.get('RM-HG01-DLX:2026-12-20').version],
            [1, 4]
          );
          assert.deepEqual(
            [m.get('RM-HG01-SUITE:2026-12-18').confirmed_units, m.get('RM-HG01-SUITE:2026-12-18').version],
            [0, 1]
          );
          assert.deepEqual(
            [m.get('RM-DV02-FAM:2026-12-18').confirmed_units, m.get('RM-DV02-FAM:2026-12-18').version],
            [0, 1]
          );

          const postBookingsCount = Number((await pool.query(`SELECT COUNT(*)::int AS c FROM bookings`)).rows[0].c);
          assert.equal(postBookingsCount - seededBookingsCount, 1);

          twoSessionTraces.at03_rounds.push({
            round,
            winner_plan: winnerPlan,
            winner_booking_code: winOut.body.booking_code,
            loser_plan: loserPlan,
            loser_error_code: loseOut.err.code,
            pg_lock_wait_verification: lockObs,
            conn_a_trace: traceWinner,
            conn_b_trace: traceLoser
          });
        } finally {
          await connA.end();
          await connB.end();
        }
      }

      assert.equal(bbWins, 10);
      assert.equal(roWins, 10);

      // Sub-case: Mid-transaction fault injection -> full rollback with 0 dangling rows!
      await resetAndSeedDatabase(pool);
      const baseCounts = (
        await pool.query(
          `SELECT (SELECT COUNT(*)::int FROM bookings) AS b,
                  (SELECT COUNT(*)::int FROM booking_requests) AS br,
                  (SELECT COUNT(*)::int FROM quotes) AS q,
                  (SELECT COUNT(*)::int FROM guest_access_tokens) AS t,
                  (SELECT COUNT(*)::int FROM booking_events) AS e,
                  (SELECT COUNT(*)::int FROM outbox_messages) AS o`
        )
      ).rows[0];

      const faultResp = await apiCall('POST', '/api/v1/bookings/instant', {
        headers: {
          'Idempotency-Key': crypto.randomUUID(),
          'X-Guest-Session-Id': crypto.randomUUID(),
          'X-Test-Clock-Ict': '2026-12-15T10:00'
        },
        body: {
          room_type_code: 'RM-HG01-DLX',
          rate_plan_code: 'BB',
          check_in_date: '2026-12-18',
          check_out_date: '2026-12-20',
          adults: 2,
          children_ages: [7],
          guest_name: 'Mid-Tx Fault Guest',
          guest_email: 'fault@sandbox.local',
          guest_phone: '0912999888',
          _test_fault_mid_tx: true
        }
      });
      assert.equal(faultResp.status, 500);

      const postFaultCounts = (
        await pool.query(
          `SELECT (SELECT COUNT(*)::int FROM bookings) AS b,
                  (SELECT COUNT(*)::int FROM booking_requests) AS br,
                  (SELECT COUNT(*)::int FROM quotes) AS q,
                  (SELECT COUNT(*)::int FROM guest_access_tokens) AS t,
                  (SELECT COUNT(*)::int FROM booking_events) AS e,
                  (SELECT COUNT(*)::int FROM outbox_messages) AS o`
        )
      ).rows[0];
      assert.deepEqual(postFaultCounts, baseCounts);

      return {
        summary: `20/20 two-connection PG16 race rounds passed (10 BB wins, 10 RO wins) with verified pg_stat_activity row-lock waits, adjacent-day isolation, and 100% mid-tx rollback atomicity`,
        evidence: { rounds: 20, bb_wins: bbWins, ro_wins: roWins, mid_tx_rollback_verified: true }
      };
    }
  );

  // =========================================================================
  // AT-04: Post-Lock clock_timestamp() Expiry, Worker Race, Boundary & Quote v2
  // =========================================================================
  await runCase(
    'AT-04',
    'Hạn thật sau khóa bằng clock_timestamp() trên 2 kết nối, đua với Worker Sweeper, biên </==/> và Quote v2 bảo vệ giữ chỗ',
    'Lock-wait across expiry returns 410 QUOTE_EXPIRED & durably releases once; worker race releases once; < passes, == & > return 410; Quote v1 returns 409 QUOTE_SUPERSEDED while Sweeper protects v2; v2 mints HGB-261218-DV12 (2.050.000 VND)',
    async () => {
      await resetAndSeedDatabase(pool);

      // 4A: Two-connection lock-wait past expiry (Conn A holds lock across deadline, Conn B starts BEFORE deadline!)
      const reqResp = await apiCall('POST', '/api/v1/requests', {
        headers: {
          'Idempotency-Key': crypto.randomUUID(),
          'X-Guest-Session-Id': crypto.randomUUID(),
          'X-Test-Clock-Ict': '2026-12-18T14:00'
        },
        body: {
          room_type_code: 'RM-DV02-FAM',
          check_in_date: '2026-12-18',
          check_out_date: '2026-12-20',
          adults: 2,
          children_ages: [],
          guest_name: 'Guest Lock Expiry',
          guest_email: 'lock.exp@sandbox.local',
          guest_phone: '0988111222'
        }
      });
      assert.equal(reqResp.status, 201);
      const guestTok4A = reqResp.data.scoped_token;
      const reqId4A = reqResp.data.request_id;

      // Issue Quote with 0.40s relative DB TTL
      const q4A = await apiCall('POST', `/api/v1/requests/${reqId4A}/quotes`, {
        headers: {
          'X-Api-Key': SANDBOX_STAFF_KEYS.dv_owner,
          'Idempotency-Key': crypto.randomUUID(),
          'X-Test-Clock-Ict': '2026-12-18T14:10'
        },
        body: {
          physical_unit_code: 'DV02-FAM-01',
          hold_ttl_seconds: 0.4
        }
      });
      assert.equal(q4A.status, 201);
      const quoteId4A = q4A.data.quote_id;
      const holdId4A = q4A.data.hold_id;

      const connA = await createIndependentClient();
      const connB = await createIndependentClient();
      try {
        const pidA = (await connA.query('SELECT pg_backend_pid() AS p')).rows[0].p;
        const pidB = (await connB.query('SELECT pg_backend_pid() AS p')).rows[0].p;
        assert.notEqual(pidA, pidB);

        // Conn A locks booking_request BEFORE deadline
        await connA.query('BEGIN');
        const aLockTs = (await connA.query('SELECT clock_timestamp() AS ts')).rows[0].ts;
        await connA.query('SELECT id FROM booking_requests WHERE id = $1 FOR UPDATE', [reqId4A]);

        // Conn B starts acceptQuote BEFORE deadline (so transaction NOW() is < expires_at!), blocks on Conn A
        const traceB = {};
        const acceptPromise = acceptQuote(connB, {
          guestToken: guestTok4A,
          idempotencyKey: crypto.randomUUID(),
          quoteId: quoteId4A,
          trace: traceB
        }).then(
          (res) => ({ ok: true, res }),
          (err) => ({ ok: false, err })
        );

        const lockObs4A = await waitForBackendLockWait(pool, pidB);
        assert.equal(lockObs4A.observed_lock_wait, true);

        // Hold lock on Conn A until AFTER the 0.40s deadline passes!
        await connA.query('SELECT pg_sleep(0.5)');
        const aReleaseTs = (await connA.query('SELECT clock_timestamp() AS ts')).rows[0].ts;
        await connA.query('ROLLBACK');

        const bResult = await acceptPromise;
        assert.equal(bResult.ok, false);
        assert.equal(bResult.err.httpStatus, 410);
        assert.equal(bResult.err.code, 'QUOTE_EXPIRED');

        // Verify transaction NOW() started BEFORE deadline while post-lock clock_timestamp() was AFTER deadline!
        assert.equal(new Date(traceB.tx_start_now).getTime() < new Date(traceB.effective_deadline).getTime(), true);
        assert.equal(new Date(traceB.post_lock_clock_timestamp).getTime() >= new Date(traceB.effective_deadline).getTime(), true);

        // Verify durable commit of hold release & zero bookings created
        const hAfter = (await pool.query('SELECT status FROM holds WHERE id = $1', [holdId4A])).rows[0];
        assert.equal(hAfter.status, 'RELEASED_EXPIRED');
        const bkgAfter = await pool.query('SELECT 1 FROM bookings WHERE booking_request_id = $1', [reqId4A]);
        assert.equal(bkgAfter.rowCount, 0);

        // Worker sweeper arrives afterwards -> sees already released, exits with 0 releases!
        const sweepAfter = await sweepSingleRequestHolds(pool, reqId4A);
        assert.equal(sweepAfter.released_holds.length, 0);
        assert.equal(sweepAfter.skipped_already_released.includes(holdId4A), true);

        twoSessionTraces.at04_lock_wait_expiry = {
          conn_a_pid: pidA,
          conn_b_pid: pidB,
          conn_a_lock_acquired_at: aLockTs,
          conn_a_lock_released_at: aReleaseTs,
          pg_lock_wait_verification: lockObs4A,
          conn_b_trace: traceB,
          http_status: 410,
          error_code: 'QUOTE_EXPIRED',
          sweeper_followup: sweepAfter
        };
      } finally {
        await connA.end();
        await connB.end();
      }

      // 4B: Concurrent Worker Sweeper vs Guest acceptQuote race right after expiry -> released strictly ONCE!
      const q4B = await apiCall('POST', `/api/v1/requests/${reqId4A}/quotes`, {
        headers: {
          'X-Api-Key': SANDBOX_STAFF_KEYS.dv_owner,
          'Idempotency-Key': crypto.randomUUID(),
          'X-Test-Clock-Ict': '2026-12-18T14:20'
        },
        body: { physical_unit_code: 'DV02-FAM-01', hold_ttl_seconds: 0.12 }
      });
      assert.equal(q4B.status, 201);
      await sleep(180);

      const cSweep = await createIndependentClient();
      const cAcc = await createIndependentClient();
      try {
        const traceSw = {};
        const traceAc = {};
        const [swOut, acOut] = await Promise.all([
          sweepSingleRequestHolds(cSweep, reqId4A, { trace: traceSw }),
          acceptQuote(cAcc, {
            guestToken: guestTok4A,
            idempotencyKey: crypto.randomUUID(),
            quoteId: q4B.data.quote_id,
            trace: traceAc
          }).then(
            (res) => ({ ok: true, res }),
            (err) => ({ ok: false, err })
          )
        ]);
        assert.equal(acOut.ok, false);
        assert.equal(acOut.err.httpStatus, 410);

        const evCnt = await pool.query(
          `SELECT COUNT(*)::int AS cnt FROM booking_events WHERE dedup_key = $1`,
          [`hold:expired:${q4B.data.hold_id}`]
        );
        assert.equal(Number(evCnt.rows[0].cnt), 1);

        twoSessionTraces.at04_worker_vs_accept_race = {
          sweeper_trace: traceSw,
          accept_trace: traceAc,
          sweeper_result: swOut,
          single_release_event_count: Number(evCnt.rows[0].cnt)
        };
      } finally {
        await cSweep.end();
        await cAcc.end();
      }

      // 4C: Microsecond exact boundary check (<, ===, >)
      const exactTs = '2026-12-18T17:00:00.000+07:00';
      assert.equal(evaluateExpiryBoundary('2026-12-18T16:59:59.999+07:00', exactTs, exactTs).isExpired, false);
      assert.equal(evaluateExpiryBoundary('2026-12-18T17:00:00.000+07:00', exactTs, exactTs).isExpired, true);
      assert.equal(evaluateExpiryBoundary('2026-12-18T17:00:00.001+07:00', exactTs, exactTs).isExpired, true);

      // Also verify exact === boundary through SQL inside acceptQuote!
      const q4Eq = await apiCall('POST', `/api/v1/requests/${reqId4A}/quotes`, {
        headers: {
          'X-Api-Key': SANDBOX_STAFF_KEYS.dv_owner,
          'Idempotency-Key': crypto.randomUUID(),
          'X-Test-Clock-Ict': '2026-12-18T14:30'
        },
        body: { physical_unit_code: 'DV02-FAM-01', hold_ttl_seconds: 600 }
      });
      assert.equal(q4Eq.status, 201);
      const eqResp = await apiCall('POST', `/api/v1/quotes/${q4Eq.data.quote_id}/accept`, {
        headers: {
          'X-Guest-Token': guestTok4A,
          'Idempotency-Key': crypto.randomUUID()
        },
        body: { _test_exact_decision_ts: q4Eq.data.expires_at }
      });
      assert.equal(eqResp.status, 410);
      assert.equal(eqResp.data.error.code, 'QUOTE_EXPIRED');

      // 4D: Quote v1 (1.8M) -> Re-issue Quote v2 (2.05M) -> Sweeper protects v2 -> Stale v1 returns 409 QUOTE_SUPERSEDED -> Valid v2 mints HGB-261218-DV12!
      const reqDv2 = await apiCall('POST', '/api/v1/requests', {
        headers: {
          'Idempotency-Key': crypto.randomUUID(),
          'X-Guest-Session-Id': crypto.randomUUID(),
          'X-Test-Clock-Ict': '2026-12-18T14:00'
        },
        body: {
          room_type_code: 'RM-DV02-FAM',
          check_in_date: '2026-12-18',
          check_out_date: '2026-12-20',
          adults: 2,
          children_ages: [],
          guest_name: 'Khách Đồng Văn Quote v2',
          guest_email: 'dv.v2@sandbox.local',
          guest_phone: '0988777666'
        }
      });
      assert.equal(reqDv2.status, 201);
      const tokDv2 = reqDv2.data.scoped_token;
      const reqIdDv2 = reqDv2.data.request_id;

      // Issue Quote v1 (1,800,000 VND) with short 0.15s TTL
      const qV1 = await apiCall('POST', `/api/v1/requests/${reqIdDv2}/quotes`, {
        headers: {
          'X-Api-Key': SANDBOX_STAFF_KEYS.dv_owner,
          'Idempotency-Key': crypto.randomUUID(),
          'X-Test-Clock-Ict': '2026-12-18T14:05'
        },
        body: { physical_unit_code: 'DV02-FAM-01', hold_ttl_seconds: 0.15 }
      });
      assert.equal(qV1.status, 201);
      assert.equal(qV1.data.version, 1);
      assert.equal(qV1.data.mandatory_total_vnd, 1800000);

      // Invalid capacity re-issue (1 adult + 2 children) rejected without breaking v1
      const badReissue = await apiCall('POST', `/api/v1/requests/${reqIdDv2}/quotes`, {
        headers: {
          'X-Api-Key': SANDBOX_STAFF_KEYS.dv_owner,
          'Idempotency-Key': crypto.randomUUID(),
          'X-Test-Clock-Ict': '2026-12-18T14:06'
        },
        body: { adults: 1, children_ages: [4, 7], physical_unit_code: 'DV02-FAM-01' }
      });
      assert.equal(badReissue.status, 422);
      assert.equal(badReissue.data.error.code, 'CAPACITY_EXCEEDED');

      // Valid Quote v2 re-issue: 2 adults + 1 child (7) + EARLY_CHECKIN_11AM = 2,050,000 VND, TTL 1800s!
      const qV2 = await apiCall('POST', `/api/v1/requests/${reqIdDv2}/quotes`, {
        headers: {
          'X-Api-Key': SANDBOX_STAFF_KEYS.dv_owner,
          'Idempotency-Key': crypto.randomUUID(),
          'X-Test-Clock-Ict': '2026-12-18T14:07'
        },
        body: {
          adults: 2,
          children_ages: [7],
          opt_in_fee_codes: ['EARLY_CHECKIN_11AM'],
          physical_unit_code: 'DV02-FAM-01',
          hold_ttl_seconds: 1800
        }
      });
      assert.equal(qV2.status, 201);
      assert.equal(qV2.data.version, 2);
      assert.equal(qV2.data.mandatory_total_vnd, 2050000);

      // Wait 200ms so Quote v1's original 0.15s timestamp is in the past, then run Sweeper!
      await sleep(200);
      const swV2Check = await runExpiredHoldsSweeper(pool);
      assert.equal(swV2Check.released_total, 0, 'Sweeper MUST NOT release hold owned by active Quote v2!');
      assert.equal(swV2Check.protected_by_active_quote_total >= 1, true);

      // Clicking stale Quote v1 returns 409 QUOTE_SUPERSEDED while preserving Quote v2's hold!
      const clickV1 = await apiCall('POST', `/api/v1/quotes/${qV1.data.quote_id}/accept`, {
        headers: { 'X-Guest-Token': tokDv2, 'Idempotency-Key': crypto.randomUUID() }
      });
      assert.equal(clickV1.status, 409);
      assert.equal(clickV1.data.error.code, 'QUOTE_SUPERSEDED');
      assert.equal(clickV1.data.error.active_quote_version, 2);

      // Clicking active Quote v2 succeeds -> HGB-261218-DV12 (2,050,000 VND)
      const clickV2 = await apiCall('POST', `/api/v1/quotes/${qV2.data.quote_id}/accept`, {
        headers: { 'X-Guest-Token': tokDv2, 'Idempotency-Key': crypto.randomUUID() }
      });
      assert.equal(clickV2.status, 201);
      assert.equal(clickV2.data.booking_code, 'HGB-261218-DV12');
      assert.equal(clickV2.data.mandatory_total_vnd, 2050000);
      assert.equal(clickV2.data.quote_version, 2);

      const passDv = await apiCall('GET', '/api/v1/bookings/HGB-261218-DV12/arrival-pass', {
        headers: { 'X-Guest-Token': tokDv2 }
      });
      assert.equal(passDv.status, 200);
      assert.equal(passDv.data.payment_summary.mandatory_total_vnd, 2050000);
      assert.equal(passDv.data.version_badge, 'Quote v2 · Rev 0');

      return {
        summary: 'Two-session lock-wait expiry (410), worker race single-release, < / == / > microsecond boundary, Sweeper Quote v2 guard, 409 QUOTE_SUPERSEDED, and HGB-261218-DV12 (2,050,000 VND) verified',
        evidence: {
          confirmed_dv_code: clickV2.data.booking_code,
          confirmed_dv_total_vnd: clickV2.data.mandatory_total_vnd,
          sweeper_protected_v2: swV2Check.protected_by_active_quote_total
        }
      };
    }
  );

  // =========================================================================
  // AT-05: In-Tx Idempotency, Auth Pre-Check, IP Switch & SMTP Outage/Crash
  // =========================================================================
  await runCase(
    'AT-05',
    'Chống gửi lặp trong giao dịch (đồng thời, đổi Wi-Fi->4G, 2 khách chung IP, kiểm quyền trước replay) & Outbox SMTP lỗi/dừng tiến trình',
    'Concurrent duplicate click replays identical booking & decrypted token; Wi-Fi->4G stable; same-IP guests isolated; payload/URL mismatch -> 422; 2nd key -> 409; unauthorized blocked before replay; SMTP crash/retry keeps 1 logical booking/event',
    async () => {
      await resetAndSeedDatabase(pool);

      const idemKey1 = crypto.randomUUID();
      const guestSess1 = crypto.randomUUID();
      const guestSess2 = crypto.randomUUID();

      const payload1 = {
        room_type_code: 'RM-HG01-DLX',
        rate_plan_code: 'BB',
        check_in_date: '2026-12-18',
        check_out_date: '2026-12-20',
        adults: 2,
        children_ages: [7],
        guest_name: 'Khách Idempotency 1',
        guest_email: 'idem1@sandbox.local',
        guest_phone: '0913000111'
      };

      // 5A: Two simultaneous HTTP POSTs with identical Idempotency-Key & X-Guest-Session-Id
      const [c1, c2] = await Promise.all([
        apiCall('POST', '/api/v1/bookings/instant', {
          headers: {
            'Idempotency-Key': idemKey1,
            'X-Guest-Session-Id': guestSess1,
            'X-Forwarded-For': '113.160.10.25',
            'X-Test-Clock-Ict': '2026-12-15T10:00'
          },
          body: payload1
        }),
        apiCall('POST', '/api/v1/bookings/instant', {
          headers: {
            'Idempotency-Key': idemKey1,
            'X-Guest-Session-Id': guestSess1,
            'X-Forwarded-For': '113.160.10.25',
            'X-Test-Clock-Ict': '2026-12-15T10:00'
          },
          body: payload1
        })
      ]);
      assert.equal(c1.status, 201);
      assert.equal(c2.status, 201);
      assert.equal(c1.data.booking_code, 'HGB-261218-HG01');
      assert.equal(c2.data.booking_code, 'HGB-261218-HG01');
      assert.equal(c1.data.scoped_token, c2.data.scoped_token);
      assert.equal(
        [c1.headers.get('x-idempotent-replay'), c2.headers.get('x-idempotent-replay')].sort().join(','),
        'false,true'
      );

      // Replay after switching network from Wi-Fi (113.160.10.25) to 4G (27.72.88.14) -> exact replay!
      const c4g = await apiCall('POST', '/api/v1/bookings/instant', {
        headers: {
          'Idempotency-Key': idemKey1,
          'X-Guest-Session-Id': guestSess1,
          'X-Forwarded-For': '27.72.88.14',
          'X-Test-Clock-Ict': '2026-12-15T10:01'
        },
        body: payload1
      });
      assert.equal(c4g.status, 201);
      assert.equal(c4g.headers.get('x-idempotent-replay'), 'true');
      assert.equal(c4g.data.booking_code, 'HGB-261218-HG01');
      assert.equal(c4g.data.scoped_token, c1.data.scoped_token);

      // Verify DB response_body_json NEVER stored cleartext token!
      const rawIdemDb = await pool.query(
        `SELECT response_body_json::text AS txt, encrypted_token_envelope FROM idempotency_records WHERE idempotency_key = $1`,
        [idemKey1]
      );
      assert.equal(rawIdemDb.rows[0].txt.includes('hgb_tok_'), false);
      assert.equal(Boolean(rawIdemDb.rows[0].encrypted_token_envelope), true);

      // Two DIFFERENT guests sharing the SAME IP (113.160.10.25) using same UUID key -> isolated!
      const guest2SameIp = await apiCall('POST', '/api/v1/bookings/instant', {
        headers: {
          'Idempotency-Key': idemKey1,
          'X-Guest-Session-Id': guestSess2,
          'X-Forwarded-For': '113.160.10.25',
          'X-Test-Clock-Ict': '2026-12-15T10:02'
        },
        body: {
          ...payload1,
          check_in_date: '2026-12-21',
          check_out_date: '2026-12-22',
          guest_name: 'Khách Idempotency 2'
        }
      });
      assert.equal(guest2SameIp.status, 201);
      assert.notEqual(guest2SameIp.data.booking_code, 'HGB-261218-HG01');
      assert.notEqual(guest2SameIp.data.scoped_token, c1.data.scoped_token);

      // 5B: Same Idempotency-Key + mutated payload -> 422 IDEMPOTENCY_PAYLOAD_MISMATCH
      const mismatch = await apiCall('POST', '/api/v1/bookings/instant', {
        headers: {
          'Idempotency-Key': idemKey1,
          'X-Guest-Session-Id': guestSess1,
          'X-Test-Clock-Ict': '2026-12-15T10:03'
        },
        body: { ...payload1, rate_plan_code: 'RO' }
      });
      assert.equal(mismatch.status, 422);
      assert.equal(mismatch.data.error.code, 'IDEMPOTENCY_PAYLOAD_MISMATCH');

      // 5C & 5D: Quote accept pre-replay auth check & 2nd Idempotency-Key -> 409 REQUEST_ALREADY_CONFIRMED
      const req5 = await apiCall('POST', '/api/v1/requests', {
        headers: {
          'Idempotency-Key': crypto.randomUUID(),
          'X-Guest-Session-Id': crypto.randomUUID(),
          'X-Test-Clock-Ict': '2026-12-18T10:00'
        },
        body: {
          room_type_code: 'RM-DV02-FAM',
          check_in_date: '2026-12-18',
          check_out_date: '2026-12-20',
          adults: 2,
          children_ages: [],
          guest_name: 'Guest Auth Replay',
          guest_email: 'auth.rep@sandbox.local',
          guest_phone: '0988555444'
        }
      });
      const tok5 = req5.data.scoped_token;
      const q5 = await apiCall('POST', `/api/v1/requests/${req5.data.request_id}/quotes`, {
        headers: {
          'X-Api-Key': SANDBOX_STAFF_KEYS.dv_owner,
          'Idempotency-Key': crypto.randomUUID(),
          'X-Test-Clock-Ict': '2026-12-18T10:05'
        },
        body: { physical_unit_code: 'DV02-FAM-01', hold_ttl_seconds: 1800 }
      });

      const acceptKey = crypto.randomUUID();
      const accOk = await apiCall('POST', `/api/v1/quotes/${q5.data.quote_id}/accept`, {
        headers: { 'X-Guest-Token': tok5, 'Idempotency-Key': acceptKey }
      });
      assert.equal(accOk.status, 201);

      // Unauthorized / wrong-guest / missing-scope attempts using the EXACT SAME acceptKey MUST fail BEFORE replay!
      const noTok = await apiCall('POST', `/api/v1/quotes/${q5.data.quote_id}/accept`, {
        headers: { 'Idempotency-Key': acceptKey }
      });
      assert.equal(noTok.status, 401);

      const otherGuestTok = c1.data.scoped_token;
      const crossTok = await apiCall('POST', `/api/v1/quotes/${q5.data.quote_id}/accept`, {
        headers: { 'X-Guest-Token': otherGuestTok, 'Idempotency-Key': acceptKey }
      });
      assert.equal(crossTok.status, 403);
      assert.equal(crossTok.data.error.code, 'FORBIDDEN_CROSS_TENANT');

      // Revoke scope QUOTE_ACCEPT temporarily on a test token to prove 403 FORBIDDEN_ROLE before replay
      await pool.query(
        `UPDATE guest_access_tokens SET scopes = ARRAY['REQUEST_READ'] WHERE booking_request_id = $1`,
        [req5.data.request_id]
      );
      const missingScope = await apiCall('POST', `/api/v1/quotes/${q5.data.quote_id}/accept`, {
        headers: { 'X-Guest-Token': tok5, 'Idempotency-Key': acceptKey }
      });
      assert.equal(missingScope.status, 403);
      assert.equal(missingScope.data.error.code, 'FORBIDDEN_ROLE');

      // Restore scope and test 2nd distinct Idempotency-Key -> 409 REQUEST_ALREADY_CONFIRMED
      await pool.query(
        `UPDATE guest_access_tokens SET scopes = ARRAY['REQUEST_READ','QUOTE_ACCEPT','BOOKING_READ_PASS'] WHERE booking_request_id = $1`,
        [req5.data.request_id]
      );
      const secondKeyAcc = await apiCall('POST', `/api/v1/quotes/${q5.data.quote_id}/accept`, {
        headers: { 'X-Guest-Token': tok5, 'Idempotency-Key': crypto.randomUUID() }
      });
      assert.equal(secondKeyAcc.status, 409);
      assert.equal(secondKeyAcc.data.error.code, 'REQUEST_ALREADY_CONFIRMED');

      // 5E: SMTP Sink Failure -> Retry Backoff -> Worker Crash After SMTP Accept Before DB Ack -> Resume
      await pool.query(`DELETE FROM outbox_messages WHERE aggregate_id <> $1`, [c1.data.booking_id]);
      const sinkFile = path.join(REPO_ROOT, '.pg-data', 'smtp-sink-at05.jsonl');
      const smtpSink = new MockSmtpSink({ sinkFilePath: sinkFile });
      smtpSink.clear();

      // Step 1: SMTP outage (421) -> FAILED_RETRYING while booking stays CONFIRMED
      smtpSink.injectFailures(1);
      const run1 = await dispatchPendingOutboxMessages(pool, smtpSink, { retryDelaySeconds: 0.05 });
      assert.equal(run1.failed_retrying, 1);
      const bkgStillConfirmed = (await pool.query(`SELECT status FROM bookings WHERE id = $1`, [c1.data.booking_id])).rows[0];
      assert.equal(bkgStillConfirmed.status, 'CONFIRMED');

      // Step 2: Worker crashes right AFTER SMTP accepts message and BEFORE PostgreSQL commits SENT!
      await sleep(80);
      await assert.rejects(
        () =>
          dispatchPendingOutboxMessages(pool, smtpSink, {
            simulateCrashAfterSmtpAcceptBeforeDbAck: true
          }),
        /SIMULATED_WORKER_CRASH_AFTER_SMTP_BEFORE_DB_ACK/
      );

      // Step 3: Resumed worker delivers & marks SENT; verify 1 logical booking/event and 2 physical SMTP receipts sharing X-Outbox-Message-Id!
      const run3 = await dispatchPendingOutboxMessages(pool, smtpSink);
      assert.equal(run3.sent, 1);

      const sinkStats = smtpSink.getStats();
      assert.equal(sinkStats.unique_logical_messages, 1);
      assert.equal(sinkStats.total_physical_deliveries, 2);
      assert.equal(sinkStats.redelivered_after_unacked_crash_count, 1);

      const evLogicalCnt = await pool.query(
        `SELECT COUNT(*)::int AS cnt FROM booking_events WHERE booking_id = $1`,
        [c1.data.booking_id]
      );
      assert.equal(Number(evLogicalCnt.rows[0].cnt), 1);

      return {
        summary: 'Concurrent replay, Wi-Fi->4G switch, same-IP guest isolation, pre-replay 401/403 guard, 422 payload mismatch, 409 2nd-key guard, and SMTP outage + crash-before-ack recovery verified',
        evidence: { smtp_sink_stats: sinkStats, logical_booking_events: Number(evLogicalCnt.rows[0].cnt) }
      };
    }
  );

  // =========================================================================
  // AT-06: Manual Unit DV02-FAM-01 at allocated_units = 0, Overlap Race & Release
  // =========================================================================
  await runCase(
    'AT-06',
    'Giữ & xác nhận căn vật lý DV02-FAM-01 ở allocated=0, tranh chấp chồng đêm 19/12 trên 2 kết nối và nhả/đặt lại',
    'inventory_days remains 0/0/0; 18-20 vs 19-21 overlap race yields 1 winner + 1 409 HOLD_CONFLICT with 0 dangling nights; release replayable & unit re-bookable',
    async () => {
      await resetAndSeedDatabase(pool);

      const mkReq = async (ci, co, label) => {
        const r = await apiCall('POST', '/api/v1/requests', {
          headers: {
            'Idempotency-Key': crypto.randomUUID(),
            'X-Guest-Session-Id': crypto.randomUUID(),
            'X-Test-Clock-Ict': '2026-12-18T09:00'
          },
          body: {
            room_type_code: 'RM-DV02-FAM',
            check_in_date: ci,
            check_out_date: co,
            adults: 2,
            children_ages: [],
            guest_name: label,
            guest_email: `${label.toLowerCase().replace(/\s+/g, '.')}@sandbox.local`,
            guest_phone: '0988222333'
          }
        });
        assert.equal(r.status, 201);
        return r.data;
      };

      const reqA = await mkReq('2026-12-18', '2026-12-20', 'ReqA 18-20');
      const reqB = await mkReq('2026-12-19', '2026-12-21', 'ReqB 19-21');

      const connA = await createIndependentClient();
      const connB = await createIndependentClient();
      let winHoldId;
      try {
        const pidA = (await connA.query('SELECT pg_backend_pid() AS p')).rows[0].p;
        const pidB = (await connB.query('SELECT pg_backend_pid() AS p')).rows[0].p;
        assert.notEqual(pidA, pidB);

        const aInsertedBarrier = createDeferred();
        const allowACommitBarrier = createDeferred();
        const traceA = {};
        const traceB = {};

        const pA = issueOrReissueQuote(connA, {
          staffApiKey: SANDBOX_STAFF_KEYS.dv_owner,
          idempotencyKey: crypto.randomUUID(),
          requestIdOrCode: reqA.request_id,
          clockHeader: '2026-12-18T09:10',
          trace: traceA,
          hooks: {
            beforeCommit: async () => {
              aInsertedBarrier.resolve();
              await allowACommitBarrier.promise;
            }
          },
          body: { physical_unit_code: 'DV02-FAM-01', hold_ttl_seconds: 1800 }
        });

        await aInsertedBarrier.promise;

        // Conn B tries to hold 19/12 & 20/12 on DV02-FAM-01 -> physically blocks on uq_active_manual_unit_night at 19/12!
        const pB = issueOrReissueQuote(connB, {
          staffApiKey: SANDBOX_STAFF_KEYS.dv_reception,
          idempotencyKey: crypto.randomUUID(),
          requestIdOrCode: reqB.request_id,
          clockHeader: '2026-12-18T09:10',
          trace: traceB,
          body: { physical_unit_code: 'DV02-FAM-01', hold_ttl_seconds: 1800 }
        }).then(
          (res) => ({ ok: true, res }),
          (err) => ({ ok: false, err })
        );

        const lockObs6 = await waitForBackendLockWait(pool, pidB);
        assert.equal(lockObs6.observed_lock_wait, true);

        allowACommitBarrier.resolve();

        const [outA, outB] = await Promise.all([pA, pB]);
        assert.equal(outA.httpStatus, 201);
        winHoldId = outA.body.hold_id;
        assert.equal(outB.ok, false);
        assert.equal(outB.err.httpStatus, 409);
        assert.equal(outB.err.code, 'HOLD_CONFLICT');

        // Assert zero dangling partial night on 2026-12-20 from loser ReqB!
        const mucRes = await pool.query(
          `SELECT stay_date, state FROM manual_unit_commitments WHERE state IN ('HELD','CONFIRMED') ORDER BY stay_date ASC`
        );
        assert.deepEqual(
          mucRes.rows.map((r) => r.stay_date),
          ['2026-12-18', '2026-12-19']
        );

        twoSessionTraces.at06_manual_unit_overlap = {
          conn_a_pid: pidA,
          conn_b_pid: pidB,
          pg_lock_wait_verification: lockObs6,
          conn_a_trace: traceA,
          conn_b_trace: traceB,
          active_committed_nights_after_race: mucRes.rows
        };
      } finally {
        await connA.end();
        await connB.end();
      }

      // Test idempotent release command (sent twice with distinct keys) + re-booking ReqB (19-21/12) + confirming while inventory_days stays 0/0/0!
      const rel1 = await apiCall('POST', `/api/v1/holds/${winHoldId}/release`, {
        headers: { 'X-Api-Key': SANDBOX_STAFF_KEYS.dv_owner, 'Idempotency-Key': crypto.randomUUID() }
      });
      assert.equal(rel1.status, 200);
      assert.equal(rel1.data.already_released, false);

      const rel2 = await apiCall('POST', `/api/v1/holds/${winHoldId}/release`, {
        headers: { 'X-Api-Key': SANDBOX_STAFF_KEYS.dv_owner, 'Idempotency-Key': crypto.randomUUID() }
      });
      assert.equal(rel2.status, 200);
      assert.equal(rel2.data.already_released, true);

      const rebookB = await apiCall('POST', `/api/v1/requests/${reqB.request_id}/quotes`, {
        headers: {
          'X-Api-Key': SANDBOX_STAFF_KEYS.dv_owner,
          'Idempotency-Key': crypto.randomUUID(),
          'X-Test-Clock-Ict': '2026-12-18T09:15'
        },
        body: { physical_unit_code: 'DV02-FAM-01', hold_ttl_seconds: 1800 }
      });
      assert.equal(rebookB.status, 201);

      const accB = await apiCall('POST', `/api/v1/quotes/${rebookB.data.quote_id}/accept`, {
        headers: { 'X-Guest-Token': reqB.scoped_token, 'Idempotency-Key': crypto.randomUUID() }
      });
      assert.equal(accB.status, 201);

      // Verify RM-DV02-FAM inventory_days counters remained 0/0/0 throughout!
      const dvInv = await pool.query(
        `SELECT SUM(allocated_units)::int AS a, SUM(held_units)::int AS h, SUM(confirmed_units)::int AS c
           FROM inventory_days iday
           JOIN room_types rt ON rt.id = iday.room_type_id
          WHERE rt.code = 'RM-DV02-FAM'`
      );
      assert.deepEqual(dvInv.rows[0], { a: 0, h: 0, c: 0 });

      return {
        summary: 'DV02-FAM-01 overlap race on night 19/12 blocked loser with 409 HOLD_CONFLICT & 0 dangling nights; release replayable; re-book & confirm succeeded with inventory_days = 0/0/0',
        evidence: { dv_inventory_counters: dvInv.rows[0], rebooked_code: accB.data.booking_code }
      };
    }
  );

  // =========================================================================
  // AT-07: Partner Calendar Version Conflict & HGB-261217-HG05 Amendments
  // =========================================================================
  await runCase(
    'AT-07',
    'Xung đột sửa lịch expected_version, chặn hạ phân bổ dưới cam kết & đổi lịch đơn HGB-261217-HG05 (nhánh lỗi + nhánh thành công + RBAC)',
    'Concurrent calendar edit -> 1 200 + 1 409 PRICING_VERSION_CONFLICT; lowering below confirmed -> 409 HOLD_EXCEEDED_ALLOCATION; failed/expired amend keeps HG05 17-19/12 1.6M rev 0; valid amend swaps +19/-17 keeping 18 -> rev 1; Ops cannot accept',
    async () => {
      await resetAndSeedDatabase(pool);

      // 7A: Lowering allocation below confirmed (confirmed=2 on 18/12) -> 409 HOLD_EXCEEDED_ALLOCATION
      const lowAlloc = await apiCall('PUT', '/api/v1/partner/calendar', {
        headers: { 'X-Api-Key': SANDBOX_STAFF_KEYS.hg_owner, 'Idempotency-Key': crypto.randomUUID() },
        body: { room_type_code: 'RM-HG01-DLX', stay_date: '2026-12-18', expected_version: 8, allocated_units: 1 }
      });
      assert.equal(lowAlloc.status, 409);
      assert.equal(lowAlloc.data.error.code, 'HOLD_EXCEEDED_ALLOCATION');

      // Concurrent edit with same expected_version = 8
      const [cal1, cal2] = await Promise.all([
        apiCall('PUT', '/api/v1/partner/calendar', {
          headers: { 'X-Api-Key': SANDBOX_STAFF_KEYS.hg_owner, 'Idempotency-Key': crypto.randomUUID() },
          body: { room_type_code: 'RM-HG01-DLX', stay_date: '2026-12-18', expected_version: 8, allocated_units: 4 }
        }),
        apiCall('PUT', '/api/v1/partner/calendar', {
          headers: { 'X-Api-Key': SANDBOX_STAFF_KEYS.hg_reception, 'Idempotency-Key': crypto.randomUUID() },
          body: { room_type_code: 'RM-HG01-DLX', stay_date: '2026-12-18', expected_version: 8, allocated_units: 5 }
        })
      ]);
      const statuses = [cal1.status, cal2.status].sort();
      assert.deepEqual(statuses, [200, 409]);

      // Reset seed to test HGB-261217-HG05 (17-19/12, 1,600,000 VND, rev 0) cleanly
      await resetAndSeedDatabase(pool);
      const guestTokHg05 = 'hgb_tok_seed_hg05_guest_amend';

      // 7B-1: Sold-out night 19/12 (stop_sell=true) -> 409 AMENDMENT_INVENTORY_UNAVAILABLE, original untouched
      await apiCall('PUT', '/api/v1/partner/calendar', {
        headers: { 'X-Api-Key': SANDBOX_STAFF_KEYS.hg_owner, 'Idempotency-Key': crypto.randomUUID() },
        body: { room_type_code: 'RM-HG01-DLX', stay_date: '2026-12-19', expected_version: 5, stop_sell: true }
      });

      const failSoldOut = await apiCall('POST', '/api/v1/bookings/HGB-261217-HG05/amendments/propose', {
        headers: {
          'X-Api-Key': SANDBOX_STAFF_KEYS.ops_agent,
          'Idempotency-Key': crypto.randomUUID(),
          'X-Test-Clock-Ict': '2026-12-15T10:00'
        },
        body: { new_check_in_date: '2026-12-18', new_check_out_date: '2026-12-20' }
      });
      assert.equal(failSoldOut.status, 409);
      assert.equal(failSoldOut.data.error.code, 'AMENDMENT_INVENTORY_UNAVAILABLE');

      // Re-open 19/12
      await apiCall('PUT', '/api/v1/partner/calendar', {
        headers: { 'X-Api-Key': SANDBOX_STAFF_KEYS.hg_owner, 'Idempotency-Key': crypto.randomUUID() },
        body: { room_type_code: 'RM-HG01-DLX', stay_date: '2026-12-19', expected_version: 6, stop_sell: false }
      });

      // 7B-2: Expired amendment -> 410 QUOTE_EXPIRED, temp hold on 19/12 released, original HG05 1.6M rev 0 intact!
      const propExp = await apiCall('POST', '/api/v1/bookings/HGB-261217-HG05/amendments/propose', {
        headers: {
          'X-Api-Key': SANDBOX_STAFF_KEYS.ops_agent,
          'Idempotency-Key': crypto.randomUUID(),
          'X-Test-Clock-Ict': '2026-12-15T10:00'
        },
        body: { new_check_in_date: '2026-12-18', new_check_out_date: '2026-12-20', hold_ttl_seconds: 0.12 }
      });
      assert.equal(propExp.status, 201);
      await sleep(180);

      const accExp = await apiCall(
        'POST',
        `/api/v1/bookings/HGB-261217-HG05/amendments/${propExp.data.amendment_id}/accept`,
        { headers: { 'X-Guest-Token': guestTokHg05, 'Idempotency-Key': crypto.randomUUID() } }
      );
      assert.equal(accExp.status, 410);

      const passStillOrig = await apiCall('GET', '/api/v1/bookings/HGB-261217-HG05/arrival-pass', {
        headers: { 'X-Guest-Token': guestTokHg05 }
      });
      assert.equal(passStillOrig.data.check_in_date, '2026-12-17');
      assert.equal(passStillOrig.data.check_out_date, '2026-12-19');
      assert.equal(passStillOrig.data.payment_summary.mandatory_total_vnd, 1600000);
      assert.equal(passStillOrig.data.amendment_revision, 0);

      // 7C: Valid amendment proposed by Ops; Ops blocked from accepting (403); Guest accepts -> rev 1 (1,900,000 VND)
      const propValid = await apiCall('POST', '/api/v1/bookings/HGB-261217-HG05/amendments/propose', {
        headers: {
          'X-Api-Key': SANDBOX_STAFF_KEYS.ops_agent,
          'Idempotency-Key': crypto.randomUUID(),
          'X-Test-Clock-Ict': '2026-12-15T10:05'
        },
        body: { new_check_in_date: '2026-12-18', new_check_out_date: '2026-12-20', hold_ttl_seconds: 1800 }
      });
      assert.equal(propValid.status, 201);
      assert.deepEqual(propValid.data.added_nights, ['2026-12-19']);
      assert.deepEqual(propValid.data.removed_nights, ['2026-12-17']);
      assert.equal(propValid.data.delta_vnd, 300000);

      const opsTryAccept = await apiCall(
        'POST',
        `/api/v1/bookings/HGB-261217-HG05/amendments/${propValid.data.amendment_id}/accept`,
        { headers: { 'X-Api-Key': SANDBOX_STAFF_KEYS.ops_agent, 'Idempotency-Key': crypto.randomUUID() } }
      );
      assert.equal(opsTryAccept.status, 403);
      assert.equal(opsTryAccept.data.error.code, 'FORBIDDEN_ROLE');

      const guestAccept = await apiCall(
        'POST',
        `/api/v1/bookings/HGB-261217-HG05/amendments/${propValid.data.amendment_id}/accept`,
        { headers: { 'X-Guest-Token': guestTokHg05, 'Idempotency-Key': crypto.randomUUID() } }
      );
      assert.equal(guestAccept.status, 200);
      assert.equal(guestAccept.data.amendment_revision, 1);
      assert.equal(guestAccept.data.mandatory_total_vnd, 1900000);

      const invAfter7 = await pool.query(
        `SELECT stay_date, held_units, confirmed_units
           FROM inventory_days iday
           JOIN room_types rt ON rt.id = iday.room_type_id
          WHERE rt.code = 'RM-HG01-DLX' AND stay_date IN ('2026-12-17','2026-12-18','2026-12-19')
          ORDER BY stay_date ASC`
      );
      // 17/12 released (1 -> 0), 18/12 intersection kept (2 -> 2), 19/12 added (1 -> 2, held 0)!
      assert.deepEqual(invAfter7.rows, [
        { stay_date: '2026-12-17', held_units: 0, confirmed_units: 0 },
        { stay_date: '2026-12-18', held_units: 0, confirmed_units: 2 },
        { stay_date: '2026-12-19', held_units: 0, confirmed_units: 2 }
      ]);

      return {
        summary: 'Calendar expected_version conflict (409), allocation floor guard (409), failed/expired amendment preservation, Ops 403 guard, and atomic +19/-17 night swap to Rev 1 (1,900,000 VND) verified',
        evidence: { post_amendment_inventory: invAfter7.rows, final_revision: 1 }
      };
    }
  );

  // =========================================================================
  // AT-10 (Upgraded for 02A.1 Task 4C): Two Adjacent ISO Weeks (2026-W50 & 2026-W51),
  // ICT Sunday/Monday Midnight Boundary, Single-Fee-Line Rule & Fix 3.4 Trace
  // =========================================================================
  await runCase(
    'AT-10',
    'Sổ đối soát PROPERTY_COLLECT theo tuần ISO (2026-W50 & 2026-W51 ICT), biên 23:59:59/00:00:00+07, 1 dòng phí duy nhất & tra cứu Phiếu -> Bảng kê',
    'W50 (07-13/12 ICT): No-shows 0/48k/96k, Free cancel 0, FIN-FIX-02 (DV08) 216k/16k, DV99 UNMATCHED_PARTNER_ONLY; W51 (14-20/12 ICT): FIN-FIX-01 (HG02) 228k/28k & HG01 256.8k; ICT midnight boundary splits W50 vs W51; 1 line/booking; re-run AR stable',
    async () => {
      await resetAndSeedDatabase(pool);

      // 1) Create two boundary bookings on RM-HG01-SUITE (check-in 12/12 -> check-out 13/12, 1,500,000 VND Saturday night):
      // - bndSun completed at 2026-12-13T23:59:59+07:00 (2026-12-13T16:59:59Z UTC -> Sunday in ICT -> 2026-W50!)
      // - bndMon completed at 2026-12-14T00:00:00+07:00 (2026-12-13T17:00:00Z UTC -> STILL Sunday in UTC, but Monday 00:00 in ICT -> 2026-W51!)
      const mkBoundaryBooking = async (label, completedAtIct) => {
        const b = await apiCall('POST', '/api/v1/bookings/instant', {
          headers: {
            'Idempotency-Key': crypto.randomUUID(),
            'X-Guest-Session-Id': crypto.randomUUID(),
            'X-Test-Clock-Ict': '2026-12-10T10:00'
          },
          body: {
            room_type_code: 'RM-HG01-SUITE',
            rate_plan_code: 'RO',
            check_in_date: '2026-12-12',
            check_out_date: '2026-12-13',
            adults: 2,
            children_ages: [],
            guest_name: label,
            guest_email: `${label.toLowerCase()}@sandbox.local`,
            guest_phone: '0916123456'
          }
        });
        assert.equal(b.status, 201);
        const comp = await apiCall('POST', `/api/v1/finance/bookings/${b.data.booking_code}/complete`, {
          headers: { 'X-Api-Key': SANDBOX_STAFF_KEYS.finance_admin_1, 'Idempotency-Key': crypto.randomUUID() },
          body: { completed_at_ict: completedAtIct }
        });
        assert.equal(comp.status, 200);
        return { booking_code: b.data.booking_code, mandatory_total_vnd: b.data.mandatory_total_vnd, completion: comp.data };
      };

      const bndSun = await mkBoundaryBooking('BoundarySunW50', '2026-12-13T23:59:59+07:00');
      const bndMon = await mkBoundaryBooking('BoundaryMonW51', '2026-12-14T00:00:00+07:00');
      assert.equal(bndSun.completion.recognized_iso_period, '2026-W50');
      assert.equal(bndMon.completion.recognized_iso_period, '2026-W51');

      // 2) Book canonical HGB-261218-HG01 (BB 2,140,000 VND, stay 18-20/12) & complete on 2026-12-20T11:45:00+07:00 -> 2026-W51
      const bkgHg01 = await apiCall('POST', '/api/v1/bookings/instant', {
        headers: {
          'Idempotency-Key': crypto.randomUUID(),
          'X-Guest-Session-Id': crypto.randomUUID(),
          'X-Test-Clock-Ict': '2026-12-15T10:00'
        },
        body: {
          room_type_code: 'RM-HG01-DLX',
          rate_plan_code: 'BB',
          check_in_date: '2026-12-18',
          check_out_date: '2026-12-20',
          adults: 2,
          children_ages: [7],
          guest_name: 'Khách Hành Trình BB Chuẩn',
          guest_email: 'bb.std@sandbox.local',
          guest_phone: '0915888999'
        }
      });
      assert.equal(bkgHg01.status, 201);
      assert.equal(bkgHg01.data.booking_code, 'HGB-261218-HG01');
      assert.equal(bkgHg01.data.mandatory_total_vnd, 2140000);

      const passHg01 = await apiCall('GET', '/api/v1/bookings/HGB-261218-HG01/arrival-pass', {
        headers: { 'X-Guest-Token': bkgHg01.data.scoped_token }
      });
      assert.equal(passHg01.status, 200);
      assert.equal(passHg01.data.payment_summary.mandatory_total_vnd, 2140000);

      const compHg01 = await apiCall('POST', '/api/v1/finance/bookings/HGB-261218-HG01/complete', {
        headers: { 'X-Api-Key': SANDBOX_STAFF_KEYS.finance_admin_1, 'Idempotency-Key': crypto.randomUUID() },
        body: { completed_at_ict: '2026-12-20T11:45:00+07:00' }
      });
      assert.equal(compHg01.data.recognized_iso_period, '2026-W51');

      // 3) Generate two adjacent ISO weeks (2026-W50 and 2026-W51) for BOTH clusters
      const genStmt = async (propCode, pCode) => {
        const r = await apiCall('POST', `/api/v1/finance/statements/${propCode}/${pCode}/generate`, {
          headers: { 'X-Api-Key': SANDBOX_STAFF_KEYS.finance_admin_1, 'Idempotency-Key': crypto.randomUUID() },
          body: {}
        });
        assert.equal(r.status, 200);
        return r.data;
      };

      const hgW50 = await genStmt('MOCK-HG-01', '2026-W50');
      const hgW51 = await genStmt('MOCK-HG-01', '2026-W51');
      const dvW50 = await genStmt('MOCK-DV-02', '2026-W50');
      const dvW51 = await genStmt('MOCK-DV-02', '2026-W51');

      assert.equal(hgW50.period_start, '2026-12-07');
      assert.equal(hgW50.period_end, '2026-12-13');
      assert.equal(hgW51.period_start, '2026-12-14');
      assert.equal(hgW51.period_end, '2026-12-20');

      const hgW50ByCode = new Map(hgW50.lines.map((l) => [l.booking_code, l]));
      const hgW51ByCode = new Map(hgW51.lines.map((l) => [l.booking_code, l]));
      const dvW50ByTag = new Map(dvW50.lines.map((l) => [l.fixture_tag, l]));

      // Verify W50 lines on MOCK-HG-01: 3 No-shows + 1 Free cancel + bndSun (23:59:59+07), and NO W51 bookings!
      assert.equal(hgW50ByCode.get('HGB-261211-HG03').commission_accrued_vnd, 0);
      assert.equal(hgW50ByCode.get('HGB-261211-HG04').commission_accrued_vnd, 48000);
      assert.equal(hgW50ByCode.get('HGB-261211-HG06').commission_accrued_vnd, 96000);
      assert.equal(hgW50ByCode.get('HGB-261212-HG07').commission_accrued_vnd, 0);
      assert.equal(hgW50ByCode.get(bndSun.booking_code).commission_accrued_vnd, 180000); // 12% of 1,500,000
      assert.equal(hgW50ByCode.has(bndMon.booking_code), false);
      assert.equal(hgW50ByCode.has('HGB-261218-HG02'), false);

      // Verify W51 lines on MOCK-HG-01: FIN-FIX-01 (HG02), HG01 (BB), and bndMon (00:00:00+07)!
      const fix01 = hgW51ByCode.get('HGB-261218-HG02');
      assert.equal(fix01.fixture_tag, 'FIN-FIX-01');
      assert.equal(fix01.recognition_at_ict, '2026-12-20T11:30:00+07:00');
      assert.equal(fix01.commissionable_base_vnd, 1900000);
      assert.equal(fix01.commission_accrued_vnd, 228000);
      assert.equal(fix01.commission_collected_vnd, 200000);
      assert.equal(fix01.commission_outstanding_vnd, 28000);

      assert.equal(hgW51ByCode.get('HGB-261218-HG01').commission_accrued_vnd, 256800);
      assert.equal(hgW51ByCode.get(bndMon.booking_code).commission_accrued_vnd, 180000);
      assert.equal(hgW51ByCode.has(bndSun.booking_code), false);

      // Verify W50 vs W51 on MOCK-DV-02: FIN-FIX-02 (11-13/12, completed 13/12 11:30 ICT) + DV99 in W50; 0 lines in W51!
      const fix02 = dvW50ByTag.get('FIN-FIX-02');
      assert.equal(fix02.booking_code, 'HGB-261218-DV08');
      assert.equal(fix02.recognition_at_ict, '2026-12-13T11:30:00+07:00');
      assert.equal(fix02.gross_stay_vnd, 1900000);
      assert.equal(fix02.excluded_optional_vnd, 100000);
      assert.equal(fix02.commissionable_base_vnd, 1800000);
      assert.equal(fix02.commission_accrued_vnd, 216000);
      assert.equal(fix02.commission_collected_vnd, 200000);
      assert.equal(fix02.commission_outstanding_vnd, 16000);

      const fix05 = dvW50ByTag.get('FIN-FIX-05');
      assert.equal(fix05.match_status, 'UNMATCHED_PARTNER_ONLY');
      assert.equal(fix05.commission_accrued_vnd, 0);
      assert.equal(dvW50.totals.unmatched_count, 1);
      assert.equal(dvW51.lines.length, 0);
      assert.equal(dvW51.totals.total_commission_accrued_vnd, 0);

      // 4) Re-run all 4 statements with fresh Idempotency-Keys -> AR MUST NOT double & 0 duplicate booking lines!
      const arBefore = (
        await pool.query(
          `SELECT SUM(invoiced_vnd)::int AS inv, SUM(collected_vnd)::int AS col, SUM(outstanding_vnd)::int AS out_sum
             FROM receivable_ledgers`
        )
      ).rows[0];

      await genStmt('MOCK-HG-01', '2026-W50');
      await genStmt('MOCK-HG-01', '2026-W51');
      await genStmt('MOCK-DV-02', '2026-W50');
      await genStmt('MOCK-DV-02', '2026-W51');

      const arAfter = (
        await pool.query(
          `SELECT SUM(invoiced_vnd)::int AS inv, SUM(collected_vnd)::int AS col, SUM(outstanding_vnd)::int AS out_sum
             FROM receivable_ledgers`
        )
      ).rows[0];
      assert.deepEqual(arAfter, arBefore);

      const dupLines = await pool.query(
        `SELECT booking_id, COUNT(*)::int AS cnt
           FROM commission_statement_lines
          WHERE booking_id IS NOT NULL
          GROUP BY booking_id
         HAVING COUNT(*) > 1`
      );
      assert.equal(dupLines.rowCount, 0);

      // 5) Fix 3.4 Pass-to-Statement trace check
      const trace01 = await apiCall('GET', '/api/v1/finance/trace/HGB-261218-HG01', {
        headers: { 'X-Api-Key': SANDBOX_STAFF_KEYS.finance_admin_1 }
      });
      const trace02 = await apiCall('GET', '/api/v1/finance/trace/HGB-261218-HG02', {
        headers: { 'X-Api-Key': SANDBOX_STAFF_KEYS.finance_admin_1 }
      });
      assert.equal(trace01.data.pass_to_statement_consistent, true);
      assert.equal(trace01.data.statement_lines_count, 1);
      assert.equal(trace01.data.statement_line.period_code, '2026-W51');
      assert.equal(trace02.data.pass_to_statement_consistent, true);
      assert.equal(trace02.data.statement_lines_count, 1);
      assert.equal(trace02.data.statement_line.period_code, '2026-W51');

      reconciliationDump = {
        period_rule: 'ISO_WEEK_ASIA_HO_CHI_MINH_RECOGNITION_TS ([Monday 00:00:00+07:00, Next Monday 00:00:00+07:00))',
        ict_midnight_boundary_proof: {
          sunday_235959_ict: bndSun,
          monday_000000_ict: bndMon
        },
        statements_by_period: {
          'MOCK-HG-01:2026-W50': hgW50,
          'MOCK-HG-01:2026-W51': hgW51,
          'MOCK-DV-02:2026-W50': dvW50,
          'MOCK-DV-02:2026-W51': dvW51
        },
        receivable_totals_after_rerun: arAfter,
        duplicate_booking_fee_lines_count: dupLines.rowCount,
        single_code_traces: {
          HGB_261218_HG01: trace01.data,
          HGB_261218_HG02: trace02.data
        }
      };

      return {
        summary: 'Adjacent ISO weeks 2026-W50 (07-13/12) & 2026-W51 (14-20/12) verified with ICT 23:59:59/00:00:00 boundary split, 1 unique fee line/booking, idempotent AR re-run, and Pass->Statement traces',
        evidence: {
          hg_w50_accrued_vnd: hgW50.totals.total_commission_accrued_vnd,
          hg_w51_accrued_vnd: hgW51.totals.total_commission_accrued_vnd,
          dv_w50_accrued_vnd: dvW50.totals.total_commission_accrued_vnd,
          dv_w51_accrued_vnd: dvW51.totals.total_commission_accrued_vnd,
          duplicate_booking_fee_lines: dupLines.rowCount
        }
      };
    }
  );

  // =========================================================================
  // AT-08 (Upgraded for 02A.1 Task 4B): RBAC, Log Scan & 3-State Đồng Văn Restore
  // =========================================================================
  await runCase(
    'AT-08',
    'Phân quyền cô lập 2 đối tác, quét PII/Token trong log & phục hồi sổ tay Đồng Văn đủ 3 trạng thái (CONFIRMED/HELD/RELEASED) kèm gọi API sau restore',
    'Cross-tenant/role -> 403; 0 cleartext leaks in logs; Đồng Văn manual ledger restored with 0 diff rows across CONFIRMED/HELD/RELEASED (allocation 0/0/0) + post-restore API proves conflict, re-hold, confirm & single-expiry',
    async () => {
      // 8A: Cross-tenant partner read/write & reception finance read
      const dvReadHgFin = await apiCall('GET', '/api/v1/finance/statements/MOCK-HG-01/2026-W51', {
        headers: { 'X-Api-Key': SANDBOX_STAFF_KEYS.dv_owner }
      });
      assert.equal(dvReadHgFin.status, 403);
      assert.equal(dvReadHgFin.data.error.code, 'FORBIDDEN_CROSS_TENANT');

      const hgWriteDvCal = await apiCall('PUT', '/api/v1/partner/calendar', {
        headers: { 'X-Api-Key': SANDBOX_STAFF_KEYS.hg_owner, 'Idempotency-Key': crypto.randomUUID() },
        body: { room_type_code: 'RM-DV02-FAM', stay_date: '2026-12-18', expected_version: 1, stop_sell: true }
      });
      assert.equal(hgWriteDvCal.status, 403);
      assert.equal(hgWriteDvCal.data.error.code, 'FORBIDDEN_CROSS_TENANT');

      const dvReadHgPass = await apiCall('GET', '/api/v1/bookings/HGB-261218-HG01/arrival-pass', {
        headers: { 'X-Api-Key': SANDBOX_STAFF_KEYS.dv_owner }
      });
      assert.equal(dvReadHgPass.status, 403);
      assert.equal(dvReadHgPass.data.error.code, 'FORBIDDEN_CROSS_TENANT');

      const recReadFin = await apiCall('GET', '/api/v1/finance/statements/MOCK-HG-01/2026-W51', {
        headers: { 'X-Api-Key': SANDBOX_STAFF_KEYS.hg_reception }
      });
      assert.equal(recReadFin.status, 403);
      assert.equal(recReadFin.data.error.code, 'FORBIDDEN_ROLE');

      const hgFinReadOwn = await apiCall('GET', '/api/v1/finance/statements/MOCK-HG-01/2026-W51', {
        headers: { 'X-Api-Key': SANDBOX_STAFF_KEYS.hg_finance }
      });
      assert.equal(hgFinReadOwn.status, 200);

      // 8B (Task 4B): Populate Đồng Văn manual commitments in ALL 3 states before backup!
      // State 1 — CONFIRMED (18-20/12 on DV02-FAM-01 -> HGB-261218-DV12)
      const mkDvReq = async (ci, co, label) => {
        const r = await apiCall('POST', '/api/v1/requests', {
          headers: {
            'Idempotency-Key': crypto.randomUUID(),
            'X-Guest-Session-Id': crypto.randomUUID(),
            'X-Test-Clock-Ict': '2026-12-18T10:00'
          },
          body: {
            room_type_code: 'RM-DV02-FAM',
            check_in_date: ci,
            check_out_date: co,
            adults: 2,
            children_ages: [],
            guest_name: label,
            guest_email: `${label.toLowerCase().replace(/[^a-z0-9]/g, '.')}@sandbox.local`,
            guest_phone: '0988666777'
          }
        });
        assert.equal(r.status, 201);
        return r.data;
      };

      const reqConf = await mkDvReq('2026-12-18', '2026-12-20', 'DV Restore Confirmed');
      await apiCall('POST', `/api/v1/requests/${reqConf.request_id}/quotes`, {
        headers: { 'X-Api-Key': SANDBOX_STAFF_KEYS.dv_owner, 'Idempotency-Key': crypto.randomUUID(), 'X-Test-Clock-Ict': '2026-12-18T10:05' },
        body: { physical_unit_code: 'DV02-FAM-01', hold_ttl_seconds: 1800 }
      });
      const qConfV2 = await apiCall('POST', `/api/v1/requests/${reqConf.request_id}/quotes`, {
        headers: { 'X-Api-Key': SANDBOX_STAFF_KEYS.dv_owner, 'Idempotency-Key': crypto.randomUUID(), 'X-Test-Clock-Ict': '2026-12-18T10:06' },
        body: { adults: 2, children_ages: [7], opt_in_fee_codes: ['EARLY_CHECKIN_11AM'], physical_unit_code: 'DV02-FAM-01', hold_ttl_seconds: 1800 }
      });
      const accConf = await apiCall('POST', `/api/v1/quotes/${qConfV2.data.quote_id}/accept`, {
        headers: { 'X-Guest-Token': reqConf.scoped_token, 'Idempotency-Key': crypto.randomUUID() }
      });
      assert.equal(accConf.status, 201);

      // State 2 — RELEASED (20-22/12 on DV02-FAM-01, held then explicitly released)
      const reqRel = await mkDvReq('2026-12-20', '2026-12-22', 'DV Restore Released');
      const qRel = await apiCall('POST', `/api/v1/requests/${reqRel.request_id}/quotes`, {
        headers: { 'X-Api-Key': SANDBOX_STAFF_KEYS.dv_owner, 'Idempotency-Key': crypto.randomUUID(), 'X-Test-Clock-Ict': '2026-12-18T10:10' },
        body: { physical_unit_code: 'DV02-FAM-01', hold_ttl_seconds: 1800 }
      });
      const relOut = await apiCall('POST', `/api/v1/holds/${qRel.data.hold_id}/release`, {
        headers: { 'X-Api-Key': SANDBOX_STAFF_KEYS.dv_owner, 'Idempotency-Key': crypto.randomUUID() }
      });
      assert.equal(relOut.status, 200);

      // State 3A — HELD active long-TTL (22-24/12 on DV02-FAM-01, TTL=1800s -> will be CONFIRMED after restore!)
      const reqHeldConfirm = await mkDvReq('2026-12-22', '2026-12-24', 'DV Restore Active Confirm');
      const qHeldConfirm = await apiCall('POST', `/api/v1/requests/${reqHeldConfirm.request_id}/quotes`, {
        headers: { 'X-Api-Key': SANDBOX_STAFF_KEYS.dv_owner, 'Idempotency-Key': crypto.randomUUID(), 'X-Test-Clock-Ict': '2026-12-18T10:15' },
        body: { physical_unit_code: 'DV02-FAM-01', hold_ttl_seconds: 1800 }
      });
      assert.equal(qHeldConfirm.status, 201);

      // State 3B — HELD active controllable TTL (24-25/12 on DV02-FAM-01, TTL=2.2s -> survives restore as HELD, then expires once on restored DB!)
      const reqHeldExpire = await mkDvReq('2026-12-24', '2026-12-25', 'DV Restore Active Expire');
      const qHeldExpire = await apiCall('POST', `/api/v1/requests/${reqHeldExpire.request_id}/quotes`, {
        headers: { 'X-Api-Key': SANDBOX_STAFF_KEYS.dv_owner, 'Idempotency-Key': crypto.randomUUID(), 'X-Test-Clock-Ict': '2026-12-18T10:16' },
        body: { physical_unit_code: 'DV02-FAM-01', hold_ttl_seconds: 2.2 }
      });
      assert.equal(qHeldExpire.status, 201);

      // 8C: Scan HTTP audit log file for cleartext tokens, staff keys, emails, and phones!
      const logContent = fs.readFileSync(logFilePath, 'utf8');
      const tokenLeaks = (logContent.match(/hgb_tok_[A-Za-z0-9_-]+/g) || []).length;
      const staffKeyLeaks = (logContent.match(/hgb_staff_[A-Za-z0-9_-]+/g) || []).length;
      const emailLeaks = (logContent.match(/[A-Za-z0-9._%+-]+@sandbox\.local/g) || []).length;
      const phoneLeaks = (logContent.match(/09\d{8}/g) || []).length;
      assert.equal(tokenLeaks, 0);
      assert.equal(staffKeyLeaks, 0);
      assert.equal(emailLeaks, 0);
      assert.equal(phoneLeaks, 0);

      // 8D: Full backup & restore to separate PostgreSQL 16 database hgb_restore_verify + Post-Restore Live HTTP API Verification!
      const restoreReport = await backupAndRestoreToSeparateSandboxDb({
        sourcePool: pool,
        targetDbName: 'hgb_restore_verify',
        onAfterRestoreVerify: async ({ restorePool, collectSnapshot }) => {
          const restFinHandlers = createFinanceHttpHandlers(restorePool);
          const restServer = createAppServer({ pool: restorePool, financeHandlers: restFinHandlers });
          await new Promise((res) => restServer.listen(0, '127.0.0.1', res));
          const rPort = restServer.address().port;
          const rBase = `http://127.0.0.1:${rPort}`;

          const rCall = async (m, p, { headers = {}, body = undefined } = {}) => {
            const o = { method: m, headers: { Accept: 'application/json', ...headers } };
            if (body !== undefined) {
              o.headers['Content-Type'] = 'application/json';
              o.body = JSON.stringify(body);
            }
            const resp = await fetch(`${rBase}${p}`, o);
            return { status: resp.status, data: await resp.json() };
          };

          try {
            // (i) Confirmed unit on restored DB (18-20/12) MUST block overlapping hold (19-21/12) with 409 HOLD_CONFLICT!
            const ovReq = await rCall('POST', '/api/v1/requests', {
              headers: { 'Idempotency-Key': crypto.randomUUID(), 'X-Guest-Session-Id': crypto.randomUUID(), 'X-Test-Clock-Ict': '2026-12-18T11:00' },
              body: { room_type_code: 'RM-DV02-FAM', check_in_date: '2026-12-19', check_out_date: '2026-12-21', adults: 2, children_ages: [], guest_name: 'PostRestore Overlap', guest_email: 'ov@sandbox.local', guest_phone: '0988121212' }
            });
            const ovHold = await rCall('POST', `/api/v1/requests/${ovReq.data.request_id}/quotes`, {
              headers: { 'X-Api-Key': SANDBOX_STAFF_KEYS.dv_owner, 'Idempotency-Key': crypto.randomUUID(), 'X-Test-Clock-Ict': '2026-12-18T11:01' },
              body: { physical_unit_code: 'DV02-FAM-01', hold_ttl_seconds: 600 }
            });
            assert.equal(ovHold.status, 409);
            assert.equal(ovHold.data.error.code, 'HOLD_CONFLICT');

            // (ii) Released unit nights on restored DB (20-22/12) MUST allow re-holding!
            const rehReq = await rCall('POST', '/api/v1/requests', {
              headers: { 'Idempotency-Key': crypto.randomUUID(), 'X-Guest-Session-Id': crypto.randomUUID(), 'X-Test-Clock-Ict': '2026-12-18T11:02' },
              body: { room_type_code: 'RM-DV02-FAM', check_in_date: '2026-12-20', check_out_date: '2026-12-22', adults: 2, children_ages: [], guest_name: 'PostRestore Rehold', guest_email: 'reh@sandbox.local', guest_phone: '0988131313' }
            });
            const rehHold = await rCall('POST', `/api/v1/requests/${rehReq.data.request_id}/quotes`, {
              headers: { 'X-Api-Key': SANDBOX_STAFF_KEYS.dv_owner, 'Idempotency-Key': crypto.randomUUID(), 'X-Test-Clock-Ict': '2026-12-18T11:03' },
              body: { physical_unit_code: 'DV02-FAM-01', hold_ttl_seconds: 600 }
            });
            assert.equal(rehHold.status, 201);

            // (iii) Restored active hold #1 (22-24/12, TTL 1800s) MUST succeed on guest accept!
            const confHeld = await rCall('POST', `/api/v1/quotes/${qHeldConfirm.data.quote_id}/accept`, {
              headers: { 'X-Guest-Token': reqHeldConfirm.scoped_token, 'Idempotency-Key': crypto.randomUUID() }
            });
            assert.equal(confHeld.status, 201);
            assert.equal(confHeld.data.status, 'CONFIRMED');

            // (iv) Restored active hold #2 (24-25/12, TTL 2.2s) -> wait past deadline, verify 410 + sweeper single release!
            await sleep(2300);
            const expHeld = await rCall('POST', `/api/v1/quotes/${qHeldExpire.data.quote_id}/accept`, {
              headers: { 'X-Guest-Token': reqHeldExpire.scoped_token, 'Idempotency-Key': crypto.randomUUID() }
            });
            assert.equal(expHeld.status, 410);
            assert.equal(expHeld.data.error.code, 'QUOTE_EXPIRED');

            const swRest = await runExpiredHoldsSweeper(restorePool);
            const relEvCnt = await restorePool.query(
              `SELECT COUNT(*)::int AS cnt FROM booking_events WHERE dedup_key = $1`,
              [`hold:expired:${qHeldExpire.data.hold_id}`]
            );
            assert.equal(Number(relEvCnt.rows[0].cnt), 1);

            const postOpsSnap = await collectSnapshot();
            assert.deepEqual(postOpsSnap.dong_van_allocation_ledger, {
              allocated_sum: 0,
              held_sum: 0,
              confirmed_sum: 0
            });
            assert.equal(postOpsSnap.non_sink_outbox_rows, 0);

            return {
              confirmed_night_overlap_blocked_409: { status: ovHold.status, error_code: ovHold.data.error.code },
              released_night_rehold_201: { status: rehHold.status, hold_id: rehHold.data.hold_id },
              active_hold_accepted_201: { status: confHeld.status, booking_code: confHeld.data.booking_code },
              active_hold_expired_once_410: {
                status: expHeld.status,
                error_code: expHeld.data.error.code,
                sweeper_followup_released: swRest.released_total,
                single_release_event_count: Number(relEvCnt.rows[0].cnt)
              },
              post_actions_dong_van_allocation_counters: postOpsSnap.dong_van_allocation_ledger,
              post_actions_non_sink_outbox_rows: postOpsSnap.non_sink_outbox_rows
            };
          } finally {
            restServer.closeAllConnections?.();
            restServer.close();
          }
        }
      });

      assert.equal(restoreReport.parity_passed, true);
      assert.equal(restoreReport.manual_ledger_diff_row_count, 0);
      assert.equal(restoreReport.restored_snapshot.manual_unit_ledger.confirmed_count, 2);
      assert.equal(restoreReport.restored_snapshot.manual_unit_ledger.released_count, 2);
      assert.equal(restoreReport.restored_snapshot.manual_unit_ledger.held_count, 3);
      assert.equal(restoreReport.sink_lock_constraint_enforced, true);
      assert.equal(restoreReport.booking_events_immutability_enforced, true);

      dongVanRestoreAudit = restoreReport;

      return {
        summary: 'Cross-tenant/role 403, 0 log leaks, Đồng Văn 3-state restore parity (CONFIRMED=2, RELEASED=2, HELD=3, diff_rows=0, allocation=0/0/0) & post-restore API (409 overlap, 201 re-hold, 201 confirm, 410 single-expiry) verified',
        evidence: {
          cleartext_leaks: { tokenLeaks, staffKeyLeaks, emailLeaks, phoneLeaks },
          manual_unit_ledger_restored: restoreReport.restored_snapshot.manual_unit_ledger,
          manual_ledger_diff_row_count: restoreReport.manual_ledger_diff_row_count,
          post_restore_api: restoreReport.post_restore_behavioral_verification
        }
      };
    }
  );

  // =========================================================================
  // AT-09 (Backend API portion): Pending REQ Hides Pass & Relocation Drill
  // =========================================================================
  await runCase(
    'AT-09-API',
    'Chặn xuất Phiếu đến nơi khi đơn còn ở trạng thái REQ (409) & diễn tập đổi chỗ sự cố có sự đồng ý của khách + trần Trưởng ca 0 ₫',
    'REQ-* pass fetch -> 409 PASS_NOT_AVAILABLE_UNTIL_CONFIRMED; relocation without consent -> 422 GUEST_CONSENT_REQUIRED; platform-borne diff > 0 gated to AWAITING_OWNER_CAP_APPROVAL; consented partner-fault -> RESOLVED_RELOCATED',
    async () => {
      const req9 = await apiCall('POST', '/api/v1/requests', {
        headers: {
          'Idempotency-Key': crypto.randomUUID(),
          'X-Guest-Session-Id': crypto.randomUUID(),
          'X-Test-Clock-Ict': '2026-12-18T10:00'
        },
        body: {
          room_type_code: 'RM-DV02-FAM',
          check_in_date: '2026-12-22',
          check_out_date: '2026-12-24',
          adults: 2,
          children_ages: [],
          guest_name: 'Khách REQ Chưa Có Phiếu',
          guest_email: 'req9@sandbox.local',
          guest_phone: '0988000999'
        }
      });
      assert.equal(req9.status, 201);
      assert.equal(req9.data.arrival_pass_issued, false);

      const tryPass = await apiCall('GET', `/api/v1/bookings/${req9.data.request_code}/arrival-pass`, {
        headers: { 'X-Guest-Token': req9.data.scoped_token }
      });
      assert.equal(tryPass.status, 409);
      assert.equal(tryPass.data.error.code, 'PASS_NOT_AVAILABLE_UNTIL_CONFIRMED');

      // Relocation without guest consent -> 422 GUEST_CONSENT_REQUIRED
      const relNoConsent = await apiCall('POST', '/api/v1/ops/cases', {
        headers: { 'X-Api-Key': SANDBOX_STAFF_KEYS.shift_lead, 'Idempotency-Key': crypto.randomUUID() },
        body: {
          booking_code: 'HGB-261217-HG05',
          case_type: 'OVERBOOKING_RELOCATION',
          relocation_target_property_code: 'MOCK-DV-02',
          guest_consent_recorded: false,
          execute_relocation: true
        }
      });
      assert.equal(relNoConsent.status, 422);
      assert.equal(relNoConsent.data.error.code, 'GUEST_CONSENT_REQUIRED');

      // Relocation with consent + platform reserve > 0 VND by SHIFT_LEAD -> AWAITING_OWNER_CAP_APPROVAL (0 VND sandbox cap!)
      const relCapGate = await apiCall('POST', '/api/v1/ops/cases', {
        headers: { 'X-Api-Key': SANDBOX_STAFF_KEYS.shift_lead, 'Idempotency-Key': crypto.randomUUID() },
        body: {
          booking_code: 'HGB-261217-HG05',
          case_type: 'OVERBOOKING_RELOCATION',
          relocation_target_property_code: 'MOCK-DV-02',
          guest_consent_recorded: true,
          price_diff_vnd: 150000,
          cost_bearer: 'PLATFORM_RESERVE_PENDING_APPROVAL',
          execute_relocation: true
        }
      });
      assert.equal(relCapGate.status, 201);
      assert.equal(relCapGate.data.status, 'AWAITING_OWNER_CAP_APPROVAL');
      assert.equal(relCapGate.data.shift_lead_auto_cap_vnd, 0);

      // Relocation with explicit guest consent + PARTNER_FAULT -> RESOLVED_RELOCATED
      const relExec = await apiCall('POST', '/api/v1/ops/cases', {
        headers: { 'X-Api-Key': SANDBOX_STAFF_KEYS.shift_lead, 'Idempotency-Key': crypto.randomUUID() },
        body: {
          booking_code: 'HGB-261217-HG05',
          case_type: 'OVERBOOKING_RELOCATION',
          relocation_target_property_code: 'MOCK-DV-02',
          guest_consent_recorded: true,
          price_diff_vnd: 150000,
          cost_bearer: 'PARTNER_FAULT',
          execute_relocation: true
        }
      });
      assert.equal(relExec.status, 201);
      assert.equal(relExec.data.status, 'RESOLVED_RELOCATED');

      return {
        summary: 'Pending REQ blocked from Arrival Pass (409); relocation enforces guest consent (422), Shift Lead 0 VND cap gate (AWAITING_OWNER_CAP_APPROVAL), and consented relocation execution',
        evidence: {
          req_pass_blocked_code: tryPass.data.error.code,
          cap_gated_status: relCapGate.data.status,
          executed_status: relExec.data.status
        }
      };
    }
  );

  // =========================================================================
  // AT-11: Shift Clock Matrix (06:59, 07:00, 21:14, 21:15, 22:20 ICT)
  // =========================================================================
  await runCase(
    'AT-11',
    'Ma trận ca trực tại 06:59, 07:00, 21:14, 21:15, 22:20 ICT (cùng đêm, hôm sau, có/khuyết ca & điều kiện đón đêm hạng phân bổ)',
    '06:59 promises 08:30 same day; 07:00/21:14 +45m when staffed, unstaffed blocks same-night; >=21:15 blocks same-night manual (422 OUTSIDE_OPERATING_HOURS); 22:20 on 18/12 for 19/12 promises 08:30 on 19/12; night-reception room open vs non-night room closed',
    async () => {
      await resetAndSeedDatabase(pool);
      const observations = [];

      // 1) 06:59 ICT on 18/12 -> promises 08:30 TODAY (2026-12-18T08:30:00+07:00)
      const r0659 = await apiCall('POST', '/api/v1/requests', {
        headers: {
          'Idempotency-Key': crypto.randomUUID(),
          'X-Guest-Session-Id': crypto.randomUUID(),
          'X-Test-Clock-Ict': '2026-12-18T06:59'
        },
        body: {
          room_type_code: 'RM-DV02-FAM',
          check_in_date: '2026-12-18',
          check_out_date: '2026-12-20',
          adults: 2,
          children_ages: [],
          guest_name: 'Clock 0659',
          guest_email: 'c0659@sandbox.local',
          guest_phone: '0988000659'
        }
      });
      assert.equal(r0659.status, 201);
      assert.equal(r0659.data.sla_respond_by, '2026-12-18T08:30:00+07:00');
      observations.push({ clock: '06:59', check_in: '2026-12-18', status: 201, sla: r0659.data.sla_respond_by });

      // 2) 07:00 ICT staffed -> 07:45; unstaffed -> blocks same-night (422), queues next-day (08:30 19/12)
      const r0700Staffed = await apiCall('POST', '/api/v1/requests', {
        headers: {
          'Idempotency-Key': crypto.randomUUID(),
          'X-Guest-Session-Id': crypto.randomUUID(),
          'X-Test-Clock-Ict': '2026-12-18T07:00',
          'X-Test-Shift-Active': 'true'
        },
        body: {
          room_type_code: 'RM-DV02-FAM',
          check_in_date: '2026-12-18',
          check_out_date: '2026-12-20',
          adults: 2,
          children_ages: [],
          guest_name: 'Clock 0700',
          guest_email: 'c0700@sandbox.local',
          guest_phone: '0988000700'
        }
      });
      assert.equal(r0700Staffed.status, 201);
      assert.equal(r0700Staffed.data.sla_respond_by, '2026-12-18T07:45:00+07:00');
      observations.push({ clock: '07:00 (staffed)', check_in: '2026-12-18', status: 201, sla: r0700Staffed.data.sla_respond_by });

      const r0700UnstaffedSame = await apiCall('POST', '/api/v1/requests', {
        headers: {
          'Idempotency-Key': crypto.randomUUID(),
          'X-Guest-Session-Id': crypto.randomUUID(),
          'X-Test-Clock-Ict': '2026-12-18T07:00',
          'X-Test-Shift-Active': 'false'
        },
        body: {
          room_type_code: 'RM-DV02-FAM',
          check_in_date: '2026-12-18',
          check_out_date: '2026-12-20',
          adults: 2,
          children_ages: [],
          guest_name: 'Clock 0700 NoShift',
          guest_email: 'c0700ns@sandbox.local',
          guest_phone: '0988000701'
        }
      });
      assert.equal(r0700UnstaffedSame.status, 422);
      assert.equal(r0700UnstaffedSame.data.error.code, 'OUTSIDE_OPERATING_HOURS');

      const r0700UnstaffedNext = await apiCall('POST', '/api/v1/requests', {
        headers: {
          'Idempotency-Key': crypto.randomUUID(),
          'X-Guest-Session-Id': crypto.randomUUID(),
          'X-Test-Clock-Ict': '2026-12-18T07:00',
          'X-Test-Shift-Active': 'false'
        },
        body: {
          room_type_code: 'RM-DV02-FAM',
          check_in_date: '2026-12-19',
          check_out_date: '2026-12-21',
          adults: 2,
          children_ages: [],
          guest_name: 'Clock 0700 NoShift Next',
          guest_email: 'c0700nx@sandbox.local',
          guest_phone: '0988000702'
        }
      });
      assert.equal(r0700UnstaffedNext.status, 201);
      assert.equal(r0700UnstaffedNext.data.sla_respond_by, '2026-12-19T08:30:00+07:00');

      // 3) 21:14 ICT -> last minute before cutoff (allowed, promises 21:59)
      const r2114 = await apiCall('POST', '/api/v1/requests', {
        headers: {
          'Idempotency-Key': crypto.randomUUID(),
          'X-Guest-Session-Id': crypto.randomUUID(),
          'X-Test-Clock-Ict': '2026-12-18T21:14'
        },
        body: {
          room_type_code: 'RM-DV02-FAM',
          check_in_date: '2026-12-18',
          check_out_date: '2026-12-20',
          adults: 2,
          children_ages: [],
          guest_name: 'Clock 2114',
          guest_email: 'c2114@sandbox.local',
          guest_phone: '0988002114'
        }
      });
      assert.equal(r2114.status, 201);
      assert.equal(r2114.data.sla_respond_by, '2026-12-18T21:59:00+07:00');
      observations.push({ clock: '21:14', check_in: '2026-12-18', status: 201, sla: r2114.data.sla_respond_by });

      // 4) 21:15 ICT -> same-night blocked with 422 OUTSIDE_OPERATING_HOURS
      const r2115 = await apiCall('POST', '/api/v1/requests', {
        headers: {
          'Idempotency-Key': crypto.randomUUID(),
          'X-Guest-Session-Id': crypto.randomUUID(),
          'X-Test-Clock-Ict': '2026-12-18T21:15'
        },
        body: {
          room_type_code: 'RM-DV02-FAM',
          check_in_date: '2026-12-18',
          check_out_date: '2026-12-20',
          adults: 2,
          children_ages: [],
          guest_name: 'Clock 2115',
          guest_email: 'c2115@sandbox.local',
          guest_phone: '0988002115'
        }
      });
      assert.equal(r2115.status, 422);
      assert.equal(r2115.data.error.code, 'OUTSIDE_OPERATING_HOURS');
      observations.push({ clock: '21:15', check_in: '2026-12-18', status: 422, error: 'OUTSIDE_OPERATING_HOURS' });

      // 5) 22:20 ICT on 18/12: same-night manual -> 422; next-day 19/12 manual -> 201 (08:30 19/12);
      // allocated RM-HG01-DLX (night_reception_allowed=true) -> open (200); RM-HG01-SUITE (night_reception_allowed=false) -> 422!
      const r2220Same = await apiCall('POST', '/api/v1/requests', {
        headers: {
          'Idempotency-Key': crypto.randomUUID(),
          'X-Guest-Session-Id': crypto.randomUUID(),
          'X-Test-Clock-Ict': '2026-12-18T22:20'
        },
        body: {
          room_type_code: 'RM-DV02-FAM',
          check_in_date: '2026-12-18',
          check_out_date: '2026-12-20',
          adults: 2,
          children_ages: [],
          guest_name: 'Clock 2220 Same',
          guest_email: 'c2220s@sandbox.local',
          guest_phone: '0988002220'
        }
      });
      assert.equal(r2220Same.status, 422);
      assert.equal(r2220Same.data.error.code, 'OUTSIDE_OPERATING_HOURS');

      const r2220Next = await apiCall('POST', '/api/v1/requests', {
        headers: {
          'Idempotency-Key': crypto.randomUUID(),
          'X-Guest-Session-Id': crypto.randomUUID(),
          'X-Test-Clock-Ict': '2026-12-18T22:20'
        },
        body: {
          room_type_code: 'RM-DV02-FAM',
          check_in_date: '2026-12-19',
          check_out_date: '2026-12-21',
          adults: 2,
          children_ages: [],
          guest_name: 'Clock 2220 Next',
          guest_email: 'c2220n@sandbox.local',
          guest_phone: '0988002221'
        }
      });
      assert.equal(r2220Next.status, 201);
      assert.equal(r2220Next.data.sla_respond_by, '2026-12-19T08:30:00+07:00');
      observations.push({ clock: '22:20', check_in: '2026-12-19', status: 201, sla: r2220Next.data.sla_respond_by });

      const dlxNightOpen = await apiCall(
        'GET',
        '/api/v1/stays?destination=ha-giang-city&room_type_code=RM-HG01-DLX&check_in=2026-12-18&check_out=2026-12-20&adults=2',
        { headers: { 'X-Test-Clock-Ict': '2026-12-18T22:20' } }
      );
      assert.equal(dlxNightOpen.status, 200);
      assert.equal(dlxNightOpen.data.stays[0].availability.available, true);

      const suiteNightClosed = await apiCall(
        'GET',
        '/api/v1/stays?destination=ha-giang-city&room_type_code=RM-HG01-SUITE&check_in=2026-12-18&check_out=2026-12-20&adults=2',
        { headers: { 'X-Test-Clock-Ict': '2026-12-18T22:20' } }
      );
      assert.equal(suiteNightClosed.status, 422);
      assert.equal(suiteNightClosed.data.error.code, 'OUTSIDE_OPERATING_HOURS');

      return {
        summary: 'All 5 ICT timestamps (06:59, 07:00, 21:14, 21:15, 22:20), staffed/unstaffed shifts, next-day 08:30 promise, and allocated night-reception gating verified',
        evidence: { clock_matrix: observations }
      };
    }
  );

  // =========================================================================
  // AT-12: Phase 2 Expansion Scope Boundary (Explicitly DEFERRED)
  // =========================================================================
  await runCase(
    'AT-12',
    'Pha mở rộng (Cổng thanh toán thu cọc, PMS hai chiều & Channel Manager)',
    'Recorded as DEFERRED per approved RC2 / Package 02A pilot scope boundary',
    async () => ({
      status: 'DEFERRED',
      summary: 'DEFERRED theo đúng phạm vi Gói 02A — Cổng thu cọc, PMS và Channel Manager thuộc đợt nghiệm thu riêng khi Chủ dự án mở rộng sản phẩm'
    })
  );
} finally {
  // Leave DB in clean repeatable seeded state at end of suite
  await resetAndSeedDatabase(pool).catch(() => {});
  server.closeAllConnections?.();
  server.close();
  await shutdownDatabase();
}

const totalDurationSec = (performance.now() - suiteStart) / 1000;
const failedCases = caseResults.filter((c) => c.status === 'FAIL');

const backendJsonReport = {
  package: 'Hà Giang Booking v3.0 — Package 02A Backend & Two-Connection PostgreSQL 16 Acceptance',
  executed_at: new Date().toISOString(),
  postgresql_version: pgMeta.pg_version,
  timezone: pgMeta.tz,
  total_cases: caseResults.length,
  passed_cases: caseResults.filter((c) => c.status === 'PASS').length,
  deferred_cases: caseResults.filter((c) => c.status === 'DEFERRED').length,
  failed_cases: failedCases.length,
  duration_seconds: Number(totalDurationSec.toFixed(3)),
  cases: caseResults
};

fs.writeFileSync(
  path.join(EVIDENCE_DIR, '02a1_backend_results.json'),
  JSON.stringify(backendJsonReport, null, 2) + '\n',
  'utf8'
);
fs.writeFileSync(
  path.join(EVIDENCE_DIR, '02a1_junit.xml'),
  buildJUnitXml('HaGiangBooking_Package02A1', caseResults, totalDurationSec),
  'utf8'
);
fs.writeFileSync(
  path.join(EVIDENCE_DIR, '02a1_two_session_traces.json'),
  JSON.stringify(twoSessionTraces, null, 2) + '\n',
  'utf8'
);
fs.writeFileSync(
  path.join(EVIDENCE_DIR, '02a1_reconciliation_dump.json'),
  JSON.stringify(reconciliationDump, null, 2) + '\n',
  'utf8'
);
fs.writeFileSync(
  path.join(EVIDENCE_DIR, '02a1_dong_van_restore_audit.json'),
  JSON.stringify(dongVanRestoreAudit, null, 2) + '\n',
  'utf8'
);

console.log(
  `\n[02A-SUMMARY] Passed: ${backendJsonReport.passed_cases} | Deferred: ${backendJsonReport.deferred_cases} | Failed: ${backendJsonReport.failed_cases} | Time: ${totalDurationSec.toFixed(2)}s`
);

if (failedCases.length > 0) {
  process.exitCode = 1;
}
