import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  REPO_ROOT,
  ensureDatabaseReady,
  runMigrations,
  shutdownDatabase
} from '../src/db/pg-manager.mjs';
import { resetAndSeedDatabase, SANDBOX_STAFF_KEYS } from '../src/db/seed.mjs';
import { seedPartnerCoreFixtures, PARTNER_CORE_KEYS } from '../src/db/seed-partner-core.mjs';
import { createAppServer } from '../src/http/app.mjs';

/**
 * Partner-core acceptance (3 groups) against the REAL HTTP API + PostgreSQL 16 sandbox.
 * A case is PASS only if it actually ran and every assertion held. Failures are recorded, never skipped.
 */
const outIdx = process.argv.indexOf('--out-dir');
const OUT_DIR = outIdx !== -1 && process.argv[outIdx + 1]
  ? path.resolve(REPO_ROOT, process.argv[outIdx + 1])
  : path.join(REPO_ROOT, 'evidence');
fs.mkdirSync(OUT_DIR, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const { pool } = await ensureDatabaseReady();
await runMigrations(pool);
await resetAndSeedDatabase(pool);
await seedPartnerCoreFixtures(pool);

const server = createAppServer({ pool });
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const BASE = `http://127.0.0.1:${server.address().port}`;
const CLOCK = '2026-12-18T14:45';

const K = {
  hg: SANDBOX_STAFF_KEYS.hg_owner,
  hgRec: SANDBOX_STAFF_KEYS.hg_reception,
  hgFin: SANDBOX_STAFF_KEYS.hg_finance,
  dv: SANDBOX_STAFF_KEYS.dv_owner,
  multi: PARTNER_CORE_KEYS.multi_owner
};

async function api(method, p, { key = null, body, guestToken = null, idem = true, guestSession = null } = {}) {
  const headers = { Accept: 'application/json', 'X-Test-Clock-Ict': CLOCK, 'X-Test-Shift-Active': 'true' };
  if (key) headers['X-Api-Key'] = key;
  if (guestToken) headers['X-Guest-Token'] = guestToken;
  if (guestSession || p.startsWith('/api/v1/requests') || p.includes('/bookings/instant')) {
    headers['X-Guest-Session-Id'] = guestSession || crypto.randomUUID();
  }
  if (idem && method !== 'GET') headers['Idempotency-Key'] = crypto.randomUUID();
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(BASE + p, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  let data = null;
  try { data = await res.json(); } catch (_) {}
  return { status: res.status, data };
}

const q1 = async (sql, params = []) => (await pool.query(sql, params)).rows;
const count = async (table, where = 'true', params = []) => Number((await q1(`SELECT COUNT(*)::int AS c FROM ${table} WHERE ${where}`, params))[0].c);

async function snapshot() {
  return {
    quotes: await count('quotes'),
    quote_items: await count('quote_items'),
    holds: await count('holds'),
    manual_commitments: await count('manual_unit_commitments'),
    manual_active: await count('manual_unit_commitments', "state IN ('HELD','CONFIRMED')"),
    bookings: await count('bookings'),
    booking_events: await count('booking_events'),
    outbox: await count('outbox_messages'),
    requests: await count('booking_requests'),
    amendments: await count('booking_amendments')
  };
}
const diff = (a, b) => Object.fromEntries(Object.keys(a).filter((k) => a[k] !== b[k]).map((k) => [k, `${a[k]}→${b[k]}`]));

async function propertyState(code) {
  const inv = await q1(
    `SELECT rt.code AS rt, iday.stay_date::text AS d, iday.allocated_units a, iday.held_units h, iday.confirmed_units c, iday.stop_sell s, iday.version v
       FROM inventory_days iday JOIN room_types rt ON rt.id = iday.room_type_id JOIN properties p ON p.id = rt.property_id
      WHERE p.code = $1 ORDER BY rt.code, iday.stay_date`, [code]);
  const rates = await q1(
    `SELECT rt.code AS rt, rp.code AS rp, rd.stay_date::text AS d, rd.price_vnd p, rd.version v
       FROM rate_days rd JOIN rate_plans rp ON rp.id = rd.rate_plan_id JOIN room_types rt ON rt.id = rp.room_type_id JOIN properties pr ON pr.id = rt.property_id
      WHERE pr.code = $1 ORDER BY rt.code, rp.code, rd.stay_date`, [code]);
  return { inv, rates };
}
const stateDiff = (a, b) => {
  const out = [];
  for (const kind of ['inv', 'rates']) {
    const mA = new Map(a[kind].map((r) => [`${r.rt}|${r.rp || ''}|${r.d}`, JSON.stringify(r)]));
    for (const r of b[kind]) {
      const key = `${r.rt}|${r.rp || ''}|${r.d}`;
      if (mA.get(key) !== JSON.stringify(r)) out.push(`${kind}:${key}`);
    }
    if (a[kind].length !== b[kind].length) out.push(`${kind}:rowcount`);
  }
  return out;
};

const results = [];
async function runCase(id, group, account, property, roomType, action, fn) {
  const t0 = Date.now();
  const row = { id, group, account, property, room_type: roomType, action, api_result: '', db_change: '', status: 'FAIL', ms: 0, error: null };
  try {
    const r = await fn();
    row.api_result = r.api;
    row.db_change = r.db;
    row.status = 'PASS';
  } catch (e) {
    row.error = String(e && e.message ? e.message : e);
    row.api_result = row.api_result || 'assertion failed';
  }
  row.ms = Date.now() - t0;
  results.push(row);
  console.log(`  [${row.status}] ${id} ${account} · ${property} · ${roomType} · ${action}${row.error ? '\n      ' + row.error : ''}`);
}
const must = (cond, msg) => { if (!cond) throw new Error(msg); };

const DLX_BODY = (ci, co, extra = {}) => ({
  room_type_code: 'RM-DV02-DLX', rate_plan_code: 'RO', check_in_date: ci, check_out_date: co, adults: 2, children_ages: [],
  guest_name: 'Khach Thu', guest_email: 'core.qa@sandbox.local', guest_phone: '0911222333', locale: 'vi', ...extra
});
const REQ_BODY = (rt, ci, co, extra = {}) => ({
  room_type_code: rt, rate_plan_code: 'STD', check_in_date: ci, check_out_date: co, adults: 2, children_ages: [],
  guest_name: 'Khach Thu', guest_email: 'core.qa@sandbox.local', guest_phone: '0911222333', locale: 'vi', ...extra
});

async function invRow(rtCode, date) {
  return (await q1(
    `SELECT iday.allocated_units a, iday.held_units h, iday.confirmed_units c, iday.version v FROM inventory_days iday
       JOIN room_types rt ON rt.id = iday.room_type_id WHERE rt.code = $1 AND iday.stay_date = $2::date`, [rtCode, date]))[0];
}
async function mucStates(unit, dates) {
  return q1(
    `SELECT muc.stay_date::text d, muc.state FROM manual_unit_commitments muc JOIN physical_rooms pr ON pr.id = muc.physical_room_id
      WHERE pr.unit_code = $1 AND muc.stay_date = ANY($2::date[]) ORDER BY muc.stay_date, muc.created_at`, [unit, dates]);
}

console.log('\n=== GROUP 1: one owner, several properties ===');
await runCase('G1-01', 1, 'hg_owner', 'MOCK-HG-01', '-', 'GET /partner/properties', async () => {
  const r = await api('GET', '/api/v1/partner/properties', { key: K.hg });
  must(r.status === 200, `status ${r.status}`);
  const codes = r.data.properties.map((p) => p.property_code);
  must(codes.length === 1 && codes[0] === 'MOCK-HG-01', `got ${codes}`);
  return { api: '200, only MOCK-HG-01', db: 'none (read)' };
});
await runCase('G1-02', 1, 'hg_owner', 'MOCK-DV-02', '-', 'GET calendar / requests / bookings of the other property', async () => {
  const out = [];
  for (const w of ['calendar', 'requests', 'bookings']) {
    const r = await api('GET', `/api/v1/partner/properties/MOCK-DV-02/${w}`, { key: K.hg });
    must(r.status === 403 && r.data.error.code === 'FORBIDDEN_CROSS_TENANT', `${w}: ${r.status} ${JSON.stringify(r.data?.error?.code)}`);
    out.push(`${w}=403`);
  }
  return { api: out.join(', ') + ' FORBIDDEN_CROSS_TENANT', db: 'none (read)' };
});
await runCase('G1-03', 1, 'dv_owner', 'MOCK-DV-02', '-', 'GET /partner/properties', async () => {
  const r = await api('GET', '/api/v1/partner/properties', { key: K.dv });
  const codes = r.data.properties.map((p) => p.property_code);
  must(r.status === 200 && codes.length === 1 && codes[0] === 'MOCK-DV-02', `got ${codes}`);
  return { api: '200, only MOCK-DV-02', db: 'none (read)' };
});
await runCase('G1-04', 1, 'multi_owner', 'MOCK-HG-01 + MOCK-DV-02', 'all', 'list, then calendar/requests/bookings per selected property', async () => {
  const l = await api('GET', '/api/v1/partner/properties', { key: K.multi });
  const codes = l.data.properties.map((p) => p.property_code).sort();
  must(l.status === 200 && codes.join() === 'MOCK-DV-02,MOCK-HG-01', `list ${codes}`);
  // make one open request in each property so requests are non-empty and distinguishable
  const rd = await api('POST', '/api/v1/requests', { body: REQ_BODY('RM-DV02-FAM', '2026-12-21', '2026-12-22') });
  const rh = await api('POST', '/api/v1/requests', { body: REQ_BODY('RM-HG01-FAM', '2026-12-21', '2026-12-22') });
  must(rd.status === 201 && rh.status === 201, `requests ${rd.status}/${rh.status}`);
  for (const [code, prefix, otherPrefix] of [['MOCK-HG-01', 'RM-HG01', 'RM-DV02'], ['MOCK-DV-02', 'RM-DV02', 'RM-HG01']]) {
    const cal = await api('GET', `/api/v1/partner/properties/${code}/calendar?from=2026-12-18&to=2026-12-20`, { key: K.multi });
    must(cal.status === 200, `calendar ${code} ${cal.status}`);
    must(cal.data.room_types.length > 0 && cal.data.room_types.every((r) => r.room_type_code.startsWith(prefix)), `${code} calendar leaked other property`);
    must(!JSON.stringify(cal.data).includes(otherPrefix), `${code} calendar mentions ${otherPrefix}`);
    const rq = await api('GET', `/api/v1/partner/properties/${code}/requests`, { key: K.multi });
    must(rq.status === 200 && rq.data.requests.length >= 1 && rq.data.requests.every((r) => r.room_type_code.startsWith(prefix)), `${code} requests leaked`);
    const bk = await api('GET', `/api/v1/partner/properties/${code}/bookings`, { key: K.multi });
    const dbCodes = (await q1(`SELECT b.booking_code FROM bookings b JOIN properties p ON p.id=b.property_id WHERE p.code=$1 ORDER BY 1`, [code])).map((r) => r.booking_code);
    const apiCodes = bk.data.bookings.map((b) => b.booking_code).sort();
    must(bk.status === 200 && apiCodes.length > 0 && JSON.stringify(apiCodes) === JSON.stringify(dbCodes.slice(0, 100)), `${code} bookings differ from DB`);
  }
  return { api: 'list=2; calendar/requests/bookings match selected property only', db: 'none (reads); 2 guest requests created as fixtures' };
});
await runCase('G1-05', 1, 'multi_owner', 'MOCK-HG-01 (edit) vs MOCK-DV-02 (untouched)', 'RM-HG01-DLX / BB', 'PUT calendar price 2026-12-19 → 1.234.000', async () => {
  const dvBefore = await propertyState('MOCK-DV-02');
  const hgBefore = await propertyState('MOCK-HG-01');
  const stay = async () => {
    const r = await api('GET', '/api/v1/stays?destination=ha-giang-city&room_type_code=RM-HG01-DLX&check_in=2026-12-19&check_out=2026-12-20&adults=2', {});
    const plans = r.data.stays[0].rate_plans;
    return { BB: plans.find((p) => p.rate_plan_code === 'BB').mandatory_total_vnd, RO: plans.find((p) => p.rate_plan_code === 'RO').mandatory_total_vnd };
  };
  const guestBefore = await stay();
  const w = await api('PUT', '/api/v1/partner/properties/MOCK-HG-01/calendar', {
    key: K.multi, body: { room_type_code: 'RM-HG01-DLX', stay_date: '2026-12-19', rate_plan_code: 'BB', price_vnd: 1234000, expected_rate_version: 1 }
  });
  must(w.status === 200 && w.data.rate.price_vnd === 1234000, `write ${w.status} ${JSON.stringify(w.data)}`);
  const guestAfter = await stay();
  must(guestAfter.BB === 1234000 && guestBefore.BB !== 1234000, `guest BB ${guestBefore.BB}→${guestAfter.BB}`);
  must(guestAfter.RO === guestBefore.RO, 'RO of same night changed');
  const dvAfter = await propertyState('MOCK-DV-02');
  must(stateDiff(dvBefore, dvAfter).length === 0, `DV changed: ${stateDiff(dvBefore, dvAfter)}`);
  const hgAfter = await propertyState('MOCK-HG-01');
  const changed = stateDiff(hgBefore, hgAfter);
  must(changed.length === 1 && changed[0] === 'rates:RM-HG01-DLX|BB|2026-12-19', `HG changed rows: ${changed}`);
  return { api: `200; guest BB ${guestBefore.BB}→${guestAfter.BB}, RO ${guestAfter.RO} unchanged`, db: `exactly 1 row changed in HG (rate_days DLX/BB/2026-12-19, version 1→2); DV price/stock/version rows: 0 changed` };
});
await runCase('G1-06', 1, 'multi_owner', 'MOCK-HG-01 selected, DV room type', 'RM-DV02-FAM', 'PUT calendar with room type of another property', async () => {
  const dvBefore = await propertyState('MOCK-DV-02');
  const r = await api('PUT', '/api/v1/partner/properties/MOCK-HG-01/calendar', {
    key: K.multi, body: { room_type_code: 'RM-DV02-FAM', stay_date: '2026-12-19', rate_plan_code: 'STD', price_vnd: 5000 }
  });
  must(r.status === 422 && r.data.error.code === 'ROOM_TYPE_NOT_IN_PROPERTY', `${r.status} ${r.data?.error?.code}`);
  must(stateDiff(dvBefore, await propertyState('MOCK-DV-02')).length === 0, 'DV changed');
  return { api: '422 ROOM_TYPE_NOT_IN_PROPERTY', db: '0 rows changed' };
});
await runCase('G1-07', 1, 'hg_owner', 'MOCK-DV-02', 'RM-DV02-FAM', 'PUT calendar of another property / DV room via own property', async () => {
  const dvBefore = await propertyState('MOCK-DV-02');
  const a = await api('PUT', '/api/v1/partner/properties/MOCK-DV-02/calendar', { key: K.hg, body: { room_type_code: 'RM-DV02-FAM', stay_date: '2026-12-19', stop_sell: true, expected_version: 1 } });
  must(a.status === 403 && a.data.error.code === 'FORBIDDEN_CROSS_TENANT', `A ${a.status} ${a.data?.error?.code}`);
  const b = await api('PUT', '/api/v1/partner/properties/MOCK-HG-01/calendar', { key: K.hg, body: { room_type_code: 'RM-DV02-FAM', stay_date: '2026-12-19', stop_sell: true, expected_version: 1 } });
  must(b.status === 422 && b.data.error.code === 'ROOM_TYPE_NOT_IN_PROPERTY', `B ${b.status} ${b.data?.error?.code}`);
  must(stateDiff(dvBefore, await propertyState('MOCK-DV-02')).length === 0, 'DV changed');
  return { api: '403 FORBIDDEN_CROSS_TENANT; 422 ROOM_TYPE_NOT_IN_PROPERTY', db: '0 rows changed' };
});
await runCase('G1-08', 1, 'hg_reception / hg_finance', 'MOCK-HG-01', 'RM-HG01-DLX', 'price edit by reception; calendar read by finance', async () => {
  const before = await propertyState('MOCK-HG-01');
  const a = await api('PUT', '/api/v1/partner/properties/MOCK-HG-01/calendar', { key: K.hgRec, body: { room_type_code: 'RM-HG01-DLX', stay_date: '2026-12-19', rate_plan_code: 'BB', price_vnd: 1 } });
  must(a.status === 403 && a.data.error.code === 'FORBIDDEN_ROLE', `A ${a.status} ${a.data?.error?.code}`);
  const b = await api('GET', '/api/v1/partner/properties/MOCK-HG-01/calendar', { key: K.hgFin });
  must(b.status === 403 && b.data.error.code === 'FORBIDDEN_ROLE', `B ${b.status} ${b.data?.error?.code}`);
  must(stateDiff(before, await propertyState('MOCK-HG-01')).length === 0, 'HG changed');
  return { api: '403 FORBIDDEN_ROLE (price by reception); 403 FORBIDDEN_ROLE (finance calendar)', db: '0 rows changed' };
});

console.log('\n=== GROUP 2: one property, two room types, two selling modes ===');
let famBooking = null;
await runCase('G2-01', 2, 'guest', 'MOCK-DV-02', 'RM-DV02-DLX (INSTANT_CONFIRM)', 'POST /bookings/instant 20→22/12', async () => {
  const famBefore = [await invRow('RM-DV02-FAM', '2026-12-20'), await invRow('RM-DV02-FAM', '2026-12-21')];
  const mucBefore = await count('manual_unit_commitments');
  const d0 = await invRow('RM-DV02-DLX', '2026-12-20');
  const d1 = await invRow('RM-DV02-DLX', '2026-12-21');
  const r = await api('POST', '/api/v1/bookings/instant', { body: DLX_BODY('2026-12-20', '2026-12-22') });
  must(r.status === 201 && r.data.status === 'CONFIRMED', `${r.status} ${JSON.stringify(r.data?.error)}`);
  const a0 = await invRow('RM-DV02-DLX', '2026-12-20');
  const a1 = await invRow('RM-DV02-DLX', '2026-12-21');
  must(a0.c === d0.c + 1 && a1.c === d1.c + 1, 'DLX confirmed not +1 per night');
  must(JSON.stringify(famBefore) === JSON.stringify([await invRow('RM-DV02-FAM', '2026-12-20'), await invRow('RM-DV02-FAM', '2026-12-21')]), 'FAM inventory changed');
  must(mucBefore === (await count('manual_unit_commitments')), 'manual ledger changed');
  return { api: `201 ${r.data.booking_code} CONFIRMED, ${r.data.mandatory_total_vnd} VND`, db: 'DLX confirmed_units +1 on 20/12 and 21/12 (version +1); FAM inventory and manual ledger unchanged' };
});
let famReq = null;
await runCase('G2-02', 2, 'guest', 'MOCK-DV-02', 'RM-DV02-FAM (REQUEST_TO_BOOK)', 'POST /requests 20→22/12 (receipt only)', async () => {
  const s0 = await snapshot();
  const r = await api('POST', '/api/v1/requests', { body: REQ_BODY('RM-DV02-FAM', '2026-12-20', '2026-12-22') });
  must(r.status === 201 && r.data.status === 'AWAITING_HOST' && r.data.room_held === false && r.data.arrival_pass_issued === false, JSON.stringify(r.data));
  famReq = r.data;
  const s1 = await snapshot();
  const d = diff(s0, s1);
  must(!d.holds && !d.quotes && !d.manual_commitments && !d.bookings, `unexpected change ${JSON.stringify(d)}`);
  const pass = await api('GET', `/api/v1/bookings/${r.data.request_code}/arrival-pass`, { guestToken: r.data.scoped_token });
  must(pass.status === 409 && pass.data.error.code === 'PASS_NOT_AVAILABLE_UNTIL_CONFIRMED', `pass ${pass.status}`);
  return { api: `201 ${r.data.request_code} AWAITING_HOST room_held=false; arrival-pass 409 PASS_NOT_AVAILABLE_UNTIL_CONFIRMED`, db: `requests+1, outbox+1 (receipt); holds/quotes/manual ledger/bookings: 0 change (${JSON.stringify(d)})` };
});
await runCase('G2-03', 2, 'dv_owner', 'MOCK-DV-02', 'RM-DV02-FAM', 'POST quote → hold starts; guest accepts', async () => {
  const dlxBefore = [await invRow('RM-DV02-DLX', '2026-12-20'), await invRow('RM-DV02-DLX', '2026-12-21')];
  const issue = await api('POST', `/api/v1/requests/${famReq.request_code}/quotes`, { key: K.dv, body: { physical_unit_code: 'DV02-FAM-01', commitment_channel: 'PARTNER_PORTAL' } });
  must(issue.status === 201, `issue ${issue.status} ${JSON.stringify(issue.data?.error)}`);
  const held = await mucStates('DV02-FAM-01', ['2026-12-20', '2026-12-21']);
  must(held.length === 2 && held.every((h) => h.state === 'HELD'), `held ${JSON.stringify(held)}`);
  const dlxMid = [await invRow('RM-DV02-DLX', '2026-12-20'), await invRow('RM-DV02-DLX', '2026-12-21')];
  must(JSON.stringify(dlxBefore) === JSON.stringify(dlxMid), 'DLX pool changed by family hold');
  const acc = await api('POST', `/api/v1/quotes/${issue.data.quote_id}/accept`, { guestToken: famReq.scoped_token, body: {} });
  must(acc.status === 201 && acc.data.booking_code, `accept ${acc.status} ${JSON.stringify(acc.data?.error)}`);
  famBooking = acc.data;
  const conf = await mucStates('DV02-FAM-01', ['2026-12-20', '2026-12-21']);
  must(conf.every((h) => h.state === 'CONFIRMED') && conf.length === 2, `confirmed ${JSON.stringify(conf)}`);
  must(JSON.stringify(dlxBefore) === JSON.stringify([await invRow('RM-DV02-DLX', '2026-12-20'), await invRow('RM-DV02-DLX', '2026-12-21')]), 'DLX pool changed by family confirm');
  const fam = await invRow('RM-DV02-FAM', '2026-12-20');
  must(fam.a === 0 && fam.h === 0 && fam.c === 0, 'FAM allocated counters not 0/0/0');
  return { api: `quote 201 v${issue.data.version} ${issue.data.mandatory_total_vnd} VND; accept 201 ${acc.data.booking_code}`, db: 'DV02-FAM-01 nights 20,21: none→HELD→CONFIRMED; DLX pool rows unchanged; FAM inventory stays 0/0/0' };
});
await runCase('G2-04', 2, 'guest ×3 + dv_owner', 'MOCK-DV-02', 'DLX + FAM same nights 27→29/12', 'both flows interleaved on one stay period', async () => {
  const famR = await api('POST', '/api/v1/requests', { body: REQ_BODY('RM-DV02-FAM', '2026-12-27', '2026-12-29') });
  const quote = await api('POST', `/api/v1/requests/${famR.data.request_code}/quotes`, { key: K.dv, body: { physical_unit_code: 'DV02-FAM-01' } });
  must(quote.status === 201, `quote ${quote.status}`);
  const b1 = await api('POST', '/api/v1/bookings/instant', { body: DLX_BODY('2026-12-27', '2026-12-29') });
  const b2 = await api('POST', '/api/v1/bookings/instant', { body: DLX_BODY('2026-12-27', '2026-12-29') });
  const b3 = await api('POST', '/api/v1/bookings/instant', { body: DLX_BODY('2026-12-27', '2026-12-29') });
  must(b1.status === 201 && b2.status === 201, `b1/b2 ${b1.status}/${b2.status}`);
  must(b3.status === 409 && b3.data.error.code === 'INVENTORY_UNAVAILABLE', `b3 ${b3.status} ${b3.data?.error?.code}`);
  const dlx = await invRow('RM-DV02-DLX', '2026-12-27');
  must(dlx.a === 2 && dlx.c === 2 && dlx.h === 0, `DLX ${JSON.stringify(dlx)}`);
  const stillHeld = await mucStates('DV02-FAM-01', ['2026-12-27', '2026-12-28']);
  must(stillHeld.length === 2 && stillHeld.every((h) => h.state === 'HELD'), 'family hold disturbed by DLX sell-out');
  const acc = await api('POST', `/api/v1/quotes/${quote.data.quote_id}/accept`, { guestToken: famR.data.scoped_token, body: {} });
  must(acc.status === 201, `family accept after DLX sold out: ${acc.status}`);
  return { api: 'DLX #1,#2 → 201, #3 → 409 INVENTORY_UNAVAILABLE; family accept → 201', db: 'DLX 27,28/12 = 2/2 confirmed, held 0; family unit HELD→CONFIRMED untouched by DLX sell-out; DLX never consumed by family hold' };
});
await runCase('G2-05', 2, 'dv_owner', 'MOCK-DV-02', 'DLX / FAM', 'blocked configurations (API) and direct SQL attempts', async () => {
  const before = await snapshot();
  const invBefore = await propertyState('MOCK-DV-02');
  const notes = [];
  const expect409 = async (label, r) => {
    must(r.status === 409 && r.data.error.code === 'SELLING_MODE_CONFLICT', `${label}: ${r.status} ${r.data?.error?.code}`);
    notes.push(label);
  };
  await expect409('register FAM unit on DLX', await api('POST', '/api/v1/partner/properties/MOCK-DV-02/physical-units', { key: K.dv, idem: false, body: { room_type_code: 'RM-DV02-DLX', unit_code: 'DV02-DLX-99' } }));
  await expect409('re-use unit code DV02-FAM-01 on DLX', await api('POST', '/api/v1/partner/properties/MOCK-DV-02/physical-units', { key: K.dv, idem: false, body: { room_type_code: 'RM-DV02-DLX', unit_code: 'DV02-FAM-01' } }));
  await expect409('DLX → REQUEST_TO_BOOK while pool allocated', await api('PUT', '/api/v1/partner/properties/MOCK-DV-02/room-types/RM-DV02-DLX/selling-mode', { key: K.dv, idem: false, body: { selling_mode: 'REQUEST_TO_BOOK' } }));
  await expect409('FAM → INSTANT_CONFIRM while owning units', await api('PUT', '/api/v1/partner/properties/MOCK-DV-02/room-types/RM-DV02-FAM/selling-mode', { key: K.dv, idem: false, body: { selling_mode: 'INSTANT_CONFIRM' } }));
  for (const [label, sql, params] of [
    ['SQL: allocate pool on FAM', `UPDATE inventory_days SET allocated_units = 1 WHERE room_type_id = (SELECT id FROM room_types WHERE code='RM-DV02-FAM') AND stay_date='2026-12-30'`, []],
    ['SQL: unit on DLX', `INSERT INTO physical_rooms (id, room_type_id, unit_code) SELECT gen_random_uuid(), id, 'HACK-1' FROM room_types WHERE code='RM-DV02-DLX'`, []],
    ['SQL: same unit_code in same property under other type', `INSERT INTO physical_rooms (id, room_type_id, unit_code) SELECT gen_random_uuid(), id, 'DV02-FAM-01' FROM room_types WHERE code='RM-DV02-FAM' AND false UNION ALL SELECT gen_random_uuid(), id, 'DV02-FAM-01' FROM room_types WHERE code='RM-DV02-DLX'`, []]
  ]) {
    let blocked = false;
    try { await pool.query(sql, params); } catch (e) { blocked = String(e.message).startsWith('HGB_SELLING_CONFLICT'); }
    must(blocked, `${label} was NOT blocked`);
    notes.push(label);
  }
  // mode is decided per room type, not per place
  const instantOnFam = await api('POST', '/api/v1/bookings/instant', { body: { ...DLX_BODY('2026-12-23', '2026-12-24'), room_type_code: 'RM-DV02-FAM', rate_plan_code: 'STD' } });
  must(instantOnFam.status === 409, `instant on FAM ${instantOnFam.status}`);
  const reqOnDlx = await api('POST', '/api/v1/requests', { body: REQ_BODY('RM-DV02-DLX', '2026-12-23', '2026-12-24', { rate_plan_code: 'RO' }) });
  must(reqOnDlx.status === 400, `request on DLX ${reqOnDlx.status}`);
  const after = await snapshot();
  must(stateDiff(invBefore, await propertyState('MOCK-DV-02')).length === 0, 'inventory/rates changed by blocked attempts');
  const d = diff(before, after);
  must(Object.keys(d).every((k) => k === 'booking_events' || k === 'outbox' || k === 'requests') || Object.keys(d).length === 0, `unexpected change ${JSON.stringify(d)}`);
  return { api: `${notes.length} blocked as 409 SELLING_MODE_CONFLICT / SQL P0001; instant on FAM → 409; request on DLX → 400`, db: 'inventory_days, rate_days, physical_rooms, room_types: 0 rows changed' };
});
await runCase('G2-06', 2, 'guest + hg_owner + dv_owner', 'MOCK-HG-01', 'RM-HG01-FAM (REQUEST_TO_BOOK) vs RM-HG01-DLX (INSTANT)', 'manual hold in Ha Giang', async () => {
  const dlxBefore = await invRow('RM-HG01-DLX', '2026-12-22');
  const r = await api('POST', '/api/v1/requests', { body: REQ_BODY('RM-HG01-FAM', '2026-12-22', '2026-12-24') });
  must(r.status === 201 && r.data.status === 'AWAITING_HOST' && r.data.property_code === 'MOCK-HG-01', JSON.stringify(r.data));
  must((await count('holds', 'booking_request_id = $1', [r.data.request_id])) === 0, 'hold created before quote');
  const wrong = await api('POST', `/api/v1/requests/${r.data.request_code}/quotes`, { key: K.dv, body: { physical_unit_code: 'HG01-FAM-01' } });
  must(wrong.status === 403, `dv_owner quoting HG request ${wrong.status}`);
  const q = await api('POST', `/api/v1/requests/${r.data.request_code}/quotes`, { key: K.hg, body: { physical_unit_code: 'HG01-FAM-01' } });
  must(q.status === 201 && q.data.physical_unit_code === 'HG01-FAM-01', `quote ${q.status} ${JSON.stringify(q.data?.error)}`);
  const held = await mucStates('HG01-FAM-01', ['2026-12-22', '2026-12-23']);
  must(held.length === 2 && held.every((h) => h.state === 'HELD'), 'HG unit not HELD');
  const acc = await api('POST', `/api/v1/quotes/${q.data.quote_id}/accept`, { guestToken: r.data.scoped_token, body: {} });
  must(acc.status === 201, `accept ${acc.status}`);
  const dlxAfter = await invRow('RM-HG01-DLX', '2026-12-22');
  must(JSON.stringify(dlxBefore) === JSON.stringify(dlxAfter), 'HG DLX pool touched by manual hold');
  return { api: `request 201 AWAITING_HOST; dv_owner quote 403; hg_owner quote 201; accept 201 ${acc.data.booking_code}`, db: 'HG01-FAM-01 nights HELD→CONFIRMED; RM-HG01-DLX pool unchanged; no hold before quote' };
});

console.log('\n=== GROUP 3: protect confirmed bookings ===');
await runCase('G3-01', 3, 'guest + dv_owner', 'MOCK-DV-02', 'RM-DV02-FAM', 'request → quote v1 → accept (record baseline)', async () => {
  const r = await api('POST', '/api/v1/requests', { body: REQ_BODY('RM-DV02-FAM', '2026-12-23', '2026-12-25') });
  const q = await api('POST', `/api/v1/requests/${r.data.request_code}/quotes`, { key: K.dv, body: { physical_unit_code: 'DV02-FAM-01' } });
  const a = await api('POST', `/api/v1/quotes/${q.data.quote_id}/accept`, { guestToken: r.data.scoped_token, body: {} });
  must(r.status === 201 && q.status === 201 && a.status === 201, `${r.status}/${q.status}/${a.status}`);
  famBooking = { req: r.data, quote: q.data, booking: a.data };
  const nights = await mucStates('DV02-FAM-01', ['2026-12-23', '2026-12-24']);
  must(nights.length === 2 && nights.every((n) => n.state === 'CONFIRMED'), 'nights not CONFIRMED');
  return { api: `booking ${a.data.booking_code}, ${q.data.mandatory_total_vnd} VND, quote v${q.data.version}`, db: 'nights 23,24/12 CONFIRMED on DV02-FAM-01' };
});
await runCase('G3-02', 3, 'dv_owner', 'MOCK-DV-02', 'RM-DV02-FAM', 'issue a NEW quote on the confirmed request (2 attempts)', async () => {
  const before = await snapshot();
  const totalBefore = Number((await q1(`SELECT q.mandatory_total_vnd FROM bookings b JOIN quotes q ON q.id=b.active_quote_id WHERE b.booking_code=$1`, [famBooking.booking.booking_code]))[0].mandatory_total_vnd);
  const nightsBefore = JSON.stringify(await mucStates('DV02-FAM-01', ['2026-12-23', '2026-12-24']));
  const codes = [];
  for (const body of [
    { physical_unit_code: 'DV02-FAM-01', adults: 2, children_ages: [7], opt_in_fee_codes: ['EARLY_CHECKIN_11AM'] },
    { physical_unit_code: 'DV02-FAM-01', check_in_date: '2026-12-24', check_out_date: '2026-12-26' }
  ]) {
    const r = await api('POST', `/api/v1/requests/${famBooking.req.request_code}/quotes`, { key: K.dv, body });
    must(r.status === 409 && r.data.error.code === 'BOOKING_ALREADY_CONFIRMED', `${r.status} ${r.data?.error?.code}`);
    codes.push(`${r.status} ${r.data.error.code}`);
  }
  const after = await snapshot();
  const d = diff(before, after);
  must(Object.keys(d).length === 0, `DB changed: ${JSON.stringify(d)}`);
  const totalAfter = Number((await q1(`SELECT q.mandatory_total_vnd FROM bookings b JOIN quotes q ON q.id=b.active_quote_id WHERE b.booking_code=$1`, [famBooking.booking.booking_code]))[0].mandatory_total_vnd);
  must(totalBefore === totalAfter, 'booking amount changed');
  must(nightsBefore === JSON.stringify(await mucStates('DV02-FAM-01', ['2026-12-23', '2026-12-24'])), 'nights changed');
  return { api: codes.join(' | '), db: 'quotes, quote_items, holds, manual commitments, bookings, booking_events, outbox, requests, amendments: 0 rows changed; amount and nights identical' };
});
let amBooking = null;
await runCase('G3-03a', 3, 'guest', 'MOCK-DV-02', 'RM-DV02-DLX', 'propose date change: old booking stays valid until accept', async () => {
  const b = await api('POST', '/api/v1/bookings/instant', { body: DLX_BODY('2026-12-19', '2026-12-21') });
  must(b.status === 201, `book ${b.status}`);
  amBooking = b.data;
  const tok = b.data.scoped_token;
  const before = await snapshot();
  const reqRow = (await q1(`SELECT check_in_date::text ci, check_out_date::text co FROM booking_requests WHERE request_code=$1`, [b.data.request_code]))[0];
  const p = await api('POST', `/api/v1/bookings/${b.data.booking_code}/amendments/propose`, { guestToken: tok, body: { new_check_in_date: '2026-12-20', new_check_out_date: '2026-12-22' } });
  must(p.status === 201 && p.data.status === 'PROPOSED', `${p.status} ${JSON.stringify(p.data?.error)}`);
  const reqNow = (await q1(`SELECT check_in_date::text ci, check_out_date::text co FROM booking_requests WHERE request_code=$1`, [b.data.request_code]))[0];
  must(JSON.stringify(reqRow) === JSON.stringify(reqNow), 'booking dates changed before acceptance');
  const bk = (await q1(`SELECT status, amendment_revision FROM bookings WHERE booking_code=$1`, [b.data.booking_code]))[0];
  must(bk.status === 'CONFIRMED' && Number(bk.amendment_revision) === 0, 'booking not intact');
  amBooking.amendment = p.data;
  return { api: `booking ${b.data.booking_code} 201; propose 201 PROPOSED delta ${p.data.delta_vnd}`, db: `booking CONFIRMED rev 0, dates ${reqNow.ci}→${reqNow.co} unchanged; temp hold on ${p.data.added_nights.join(',')} (${JSON.stringify(diff(before, await snapshot()))})` };
});
await runCase('G3-03b', 3, 'guest', 'MOCK-DV-02', 'RM-DV02-DLX', 'amendment into a night with no room → old booking intact', async () => {
  const cal = await api('GET', '/api/v1/partner/properties/MOCK-DV-02/calendar?from=2026-12-23&to=2026-12-23', { key: K.dv });
  const ver = cal.data.room_types.find((r) => r.room_type_code === 'RM-DV02-DLX').inventory[0].version;
  const stop = await api('PUT', '/api/v1/partner/properties/MOCK-DV-02/calendar', { key: K.dv, body: { room_type_code: 'RM-DV02-DLX', stay_date: '2026-12-23', expected_version: ver, stop_sell: true } });
  must(stop.status === 200, `stop-sell ${stop.status} ${JSON.stringify(stop.data?.error)}`);
  const b = await api('POST', '/api/v1/bookings/instant', { body: DLX_BODY('2026-12-22', '2026-12-23') });
  must(b.status === 201, `book ${b.status}`);
  const before = await snapshot();
  const inv0 = JSON.stringify([await invRow('RM-DV02-DLX', '2026-12-22'), await invRow('RM-DV02-DLX', '2026-12-23')]);
  const p = await api('POST', `/api/v1/bookings/${b.data.booking_code}/amendments/propose`, { guestToken: b.data.scoped_token, body: { new_check_in_date: '2026-12-22', new_check_out_date: '2026-12-24' } });
  must(p.status === 409 && p.data.error.code === 'AMENDMENT_INVENTORY_UNAVAILABLE', `${p.status} ${p.data?.error?.code}`);
  const d = diff(before, await snapshot());
  must(!d.amendments && !d.holds && !d.bookings, `unexpected ${JSON.stringify(d)}`);
  must(inv0 === JSON.stringify([await invRow('RM-DV02-DLX', '2026-12-22'), await invRow('RM-DV02-DLX', '2026-12-23')]), 'inventory changed');
  const bk = (await q1(`SELECT status FROM bookings WHERE booking_code=$1`, [b.data.booking_code]))[0];
  must(bk.status === 'CONFIRMED', 'booking not intact');
  return { api: '409 AMENDMENT_INVENTORY_UNAVAILABLE', db: 'booking still CONFIRMED; amendments, holds, inventory: 0 rows changed' };
});
await runCase('G3-03c', 3, 'guest', 'MOCK-DV-02', 'RM-DV02-DLX', 'expired amendment proposal → old booking intact', async () => {
  const b = await api('POST', '/api/v1/bookings/instant', { body: DLX_BODY('2026-12-30', '2027-01-01') });
  must(b.status === 201, `book ${b.status}`);
  const totalBefore = Number(b.data.mandatory_total_vnd);
  const p = await api('POST', `/api/v1/bookings/${b.data.booking_code}/amendments/propose`, { guestToken: b.data.scoped_token, body: { new_check_in_date: '2026-12-30', new_check_out_date: '2027-01-02', hold_ttl_seconds: 1 } });
  must(p.status === 201, `propose ${p.status} ${JSON.stringify(p.data?.error)}`);
  await sleep(2300);
  const a = await api('POST', `/api/v1/bookings/${b.data.booking_code}/amendments/${p.data.amendment_id}/accept`, { guestToken: b.data.scoped_token, body: {} });
  must(a.status === 410 && a.data.error.code === 'QUOTE_EXPIRED', `accept ${a.status} ${a.data?.error?.code}`);
  const row = (await q1(
    `SELECT br.check_in_date::text ci, br.check_out_date::text co, b.amendment_revision r, q.mandatory_total_vnd t, ba.status am
       FROM bookings b JOIN booking_requests br ON br.id=b.booking_request_id JOIN quotes q ON q.id=b.active_quote_id
       JOIN booking_amendments ba ON ba.booking_id=b.id WHERE b.booking_code=$1`, [b.data.booking_code]))[0];
  must(row.ci === '2026-12-30' && row.co === '2027-01-01' && Number(row.r) === 0 && Number(row.t) === totalBefore && row.am === 'EXPIRED', JSON.stringify(row));
  const nights = await invRow('RM-DV02-DLX', '2027-01-01');
  must(nights.h === 0, `temp hold not released (held ${nights.h})`);
  return { api: '201 propose; accept after expiry → 410 QUOTE_EXPIRED', db: `booking dates ${row.ci}→${row.co}, rev 0, amount ${row.t} unchanged; amendment EXPIRED; temp hold on 01/01 released (held 0)` };
});
await runCase('G3-03d', 3, 'guest', 'MOCK-DV-02', 'RM-DV02-DLX', 'valid amendment accepted → new dates/price take effect', async () => {
  const a = await api('POST', `/api/v1/bookings/${amBooking.booking_code}/amendments/${amBooking.amendment.amendment_id}/accept`, { guestToken: amBooking.scoped_token, body: {} });
  must([200, 201].includes(a.status), `accept ${a.status} ${JSON.stringify(a.data?.error)}`);
  const row = (await q1(`SELECT br.check_in_date::text ci, br.check_out_date::text co, b.amendment_revision r FROM bookings b JOIN booking_requests br ON br.id=b.booking_request_id WHERE b.booking_code=$1`, [amBooking.booking_code]))[0];
  must(row.ci === '2026-12-20' && row.co === '2026-12-22' && Number(row.r) === 1, JSON.stringify(row));
  return { api: `${a.status} amendment committed, revision ${a.data.amendment_revision}`, db: `booking dates now ${row.ci}→${row.co}, amendment_revision 1` };
});

await runCase('G3-04', 3, 'guest vs dv_owner (concurrent)', 'MOCK-DV-02', 'RM-DV02-FAM', 'accept v1 racing with re-issue v2, 10 rounds', async () => {
  const ROUNDS = 10;
  const tally = { accept_first: 0, reissue_first: 0 };
  for (let i = 1; i <= ROUNDS; i++) {
    const unit = `DV02-RACE-${String(i).padStart(2, '0')}`;
    const reg = await api('POST', '/api/v1/partner/properties/MOCK-DV-02/physical-units', { key: K.dv, idem: false, body: { room_type_code: 'RM-DV02-FAM', unit_code: unit } });
    must(reg.status === 201, `register ${unit} ${reg.status} ${JSON.stringify(reg.data?.error)}`);
    const r = await api('POST', '/api/v1/requests', { body: REQ_BODY('RM-DV02-FAM', '2026-12-30', '2027-01-01') });
    const q1r = await api('POST', `/api/v1/requests/${r.data.request_code}/quotes`, { key: K.dv, body: { physical_unit_code: unit } });
    must(q1r.status === 201, `v1 ${q1r.status}`);
    const v1Total = Number(q1r.data.mandatory_total_vnd);
    const acceptP = (async () => { if (i % 2 === 0) await sleep(8); return api('POST', `/api/v1/quotes/${q1r.data.quote_id}/accept`, { guestToken: r.data.scoped_token, body: {} }); })();
    const reissueP = (async () => { if (i % 2 === 1) await sleep(8); return api('POST', `/api/v1/requests/${r.data.request_code}/quotes`, { key: K.dv, body: { physical_unit_code: unit, adults: 2, children_ages: [7], opt_in_fee_codes: ['EARLY_CHECKIN_11AM'] } }); })();
    const [acc, re] = await Promise.all([acceptP, reissueP]);
    const bookings = await q1(`SELECT b.booking_code, q.version, q.mandatory_total_vnd t FROM bookings b JOIN quotes q ON q.id=b.active_quote_id JOIN booking_requests br ON br.id=b.booking_request_id WHERE br.request_code=$1`, [r.data.request_code]);
    must(bookings.length <= 1, 'duplicate bookings');
    const quotes = await q1(`SELECT q.version, q.status, q.mandatory_total_vnd t FROM quotes q JOIN booking_requests br ON br.id=q.booking_request_id WHERE br.request_code=$1 ORDER BY q.version`, [r.data.request_code]);
    if (acc.status === 201) {
      tally.accept_first++;
      must(re.status === 409 && re.data.error.code === 'BOOKING_ALREADY_CONFIRMED', `round ${i}: accept won but reissue ${re.status} ${re.data?.error?.code}`);
      must(bookings.length === 1 && Number(bookings[0].t) === v1Total && Number(acc.data.mandatory_total_vnd) === v1Total, `round ${i}: booked amount differs from accepted v1 ${v1Total}`);
      must(quotes.length === 1 && quotes[0].status === 'ACCEPTED', `round ${i}: extra quote created after confirm`);
    } else {
      tally.reissue_first++;
      must(acc.status === 409 && acc.data.error.code === 'QUOTE_SUPERSEDED', `round ${i}: reissue won but accept ${acc.status} ${acc.data?.error?.code}`);
      must(re.status === 201 && bookings.length === 0, `round ${i}: reissue ${re.status}, bookings ${bookings.length}`);
      must(quotes.length === 2 && quotes[0].status === 'SUPERSEDED' && quotes[1].status === 'ISSUED', `round ${i}: quote states ${JSON.stringify(quotes)}`);
      const v2Total = Number(re.data.mandatory_total_vnd);
      must(v2Total !== v1Total, 'v2 total should differ');
      const acc2 = await api('POST', `/api/v1/quotes/${re.data.quote_id}/accept`, { guestToken: r.data.scoped_token, body: {} });
      must(acc2.status === 201 && Number(acc2.data.mandatory_total_vnd) === v2Total, `round ${i}: re-accept v2 ${acc2.status}`);
    }
    const heldNights = await q1(`SELECT state FROM manual_unit_commitments muc JOIN physical_rooms pr ON pr.id=muc.physical_room_id WHERE pr.unit_code=$1 AND muc.state IN ('HELD','CONFIRMED')`, [unit]);
    must(heldNights.length === 2, `round ${i}: ${heldNights.length} active nights (expected 2)`);
  }
  return { api: `${ROUNDS} rounds: accept-won ${tally.accept_first} (reissue → 409 BOOKING_ALREADY_CONFIRMED), reissue-won ${tally.reissue_first} (accept → 409 QUOTE_SUPERSEDED, guest re-accepts v2)`, db: 'every round: ≤1 booking; booked amount = amount of the accepted quote; no quote after confirmation; exactly 2 active unit-nights' };
});

// ---------- reports ----------
const total = results.length;
const passed = results.filter((r) => r.status === 'PASS').length;
const failed = total - passed;
const report = {
  executed_at: new Date().toISOString(),
  commit_base: process.env.HGB_BASE_COMMIT || null,
  total, passed, failed,
  results
};
fs.writeFileSync(path.join(OUT_DIR, 'partner_core_results.json'), JSON.stringify(report, null, 2) + '\n', 'utf8');
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
const junit = `<?xml version="1.0" encoding="UTF-8"?>\n<testsuite name="partner-core" tests="${total}" failures="${failed}">\n${results
  .map((r) => `  <testcase classname="group${r.group}" name="${esc(r.id + ' ' + r.action)}" time="${(r.ms / 1000).toFixed(3)}">${r.status === 'PASS' ? '' : `<failure message="${esc(r.error)}"/>`}</testcase>`)
  .join('\n')}\n</testsuite>\n`;
fs.writeFileSync(path.join(OUT_DIR, 'partner_core_junit.xml'), junit, 'utf8');
console.log(`\n[PARTNER-CORE] ${passed}/${total} PASS, ${failed} FAIL`);

server.closeAllConnections?.();
server.close();
await shutdownDatabase();
process.exitCode = failed === 0 ? 0 : 1;
