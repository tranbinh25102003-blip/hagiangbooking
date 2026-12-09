import crypto from 'node:crypto';
import { DomainError } from '../domain/errors.mjs';
import { SANDBOX_STAFF_KEYS, resetAndSeedDatabase } from '../db/seed.mjs';
import { sha256Hex } from '../security/crypto-redact.mjs';
import {
  authenticateStaffUser,
  assertStaffPermission,
  authenticateGuestScopedToken
} from './auth-and-idempotency.mjs';
import { getArrivalPass, getRequestDetails } from './booking-service.mjs';

function safeTimingEqualStr(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (bufA.length !== bufB.length || bufA.length === 0) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function createDemoGateCookieValue(accessCode) {
  return crypto
    .createHmac('sha256', 'hgb-demo-gate-v1:' + String(accessCode))
    .update('authorized-demo-viewer')
    .digest('hex');
}

export function verifyDemoGateToken(cookieVal, accessCode) {
  if (!cookieVal || !accessCode) return false;
  const expected = createDemoGateCookieValue(accessCode);
  return safeTimingEqualStr(cookieVal, expected);
}

/**
 * POST /api/v1/partner/demo-login
 * Exchanges short human-friendly Demo Partner credentials for the property-scoped sandbox staff API key.
 */
export function partnerDemoLogin({ username, pin }) {
  const u = String(username || '').trim().toLowerCase();
  const p = String(pin || '').trim();

  const dvExpectedPin = process.env.HGB_DEMO_HOST_PIN || 'DV02-2026';
  const hgExpectedPin = process.env.HGB_DEMO_HG_PIN || 'HG01-2026';

  if ((u === 'dv_owner' || u === 'mock-dv-02') && safeTimingEqualStr(p, dvExpectedPin)) {
    return {
      ok: true,
      username: 'dv_owner',
      display_name: 'Chủ nhà Vàng Mí Pó (Mẫu · MOCK-DV-02)',
      property_code: 'MOCK-DV-02',
      role: 'PARTNER_OWNER',
      staff_api_key: SANDBOX_STAFF_KEYS.dv_owner
    };
  }

  if ((u === 'hg_owner' || u === 'mock-hg-01') && safeTimingEqualStr(p, hgExpectedPin)) {
    return {
      ok: true,
      username: 'hg_owner',
      display_name: 'Giám đốc KS Sông Lô Gate (Mẫu · MOCK-HG-01)',
      property_code: 'MOCK-HG-01',
      role: 'PARTNER_OWNER',
      staff_api_key: SANDBOX_STAFF_KEYS.hg_owner
    };
  }

  throw new DomainError('UNAUTHORIZED', {
    message_vi: 'Tài khoản hoặc Mã PIN Chủ nhà Demo không đúng.',
    message_en: 'Invalid Demo Host username or PIN.'
  });
}

/**
 * GET /api/v1/partner/dashboard?property_code=MOCK-DV-02
 * Strictly enforces tenant RBAC before returning live requests, physical units, manual commitments, and sandbox outbox.
 */
export async function getPartnerPortalDashboard(pool, { staffApiKey, propertyCode = 'MOCK-DV-02' }) {
  const staffUser = await authenticateStaffUser(pool, staffApiKey);

  const propRes = await pool.query(
    `SELECT id, code, name_vi, name_en, legal_entity_name, admin_commune_ward, admin_province
       FROM properties
      WHERE code = $1`,
    [String(propertyCode || 'MOCK-DV-02').trim().toUpperCase()]
  );
  if (propRes.rowCount === 0) {
    throw new DomainError('NOT_FOUND');
  }
  const prop = propRes.rows[0];

  assertStaffPermission(staffUser, {
    allowedGlobalRoles: ['OPS_AGENT', 'SHIFT_LEAD', 'PROJECT_OWNER'],
    propertyId: prop.id,
    allowedPropertyRoles: ['PARTNER_OWNER', 'PARTNER_RECEPTION']
  });

  const unitsRes = await pool.query(
    `SELECT pr.id, pr.unit_code, pr.is_active,
            rt.code AS room_type_code, rt.name_vi AS room_name_vi, rt.name_en AS room_name_en,
            rt.max_adults, rt.max_children, rt.max_total_guests
       FROM physical_rooms pr
       JOIN room_types rt ON rt.id = pr.room_type_id
      WHERE rt.property_id = $1
      ORDER BY pr.unit_code ASC`,
    [prop.id]
  );

  const reqsRes = await pool.query(
    `SELECT br.id AS request_id,
            br.request_code,
            br.status,
            br.check_in_date,
            br.check_out_date,
            br.adults,
            br.children_ages,
            br.guest_name,
            br.estimated_arrival_window,
            br.sla_respond_by,
            br.created_at,
            rt.code AS room_type_code,
            b.booking_code,
            b.status AS booking_status
       FROM booking_requests br
       JOIN room_types rt ON rt.id = br.room_type_id
       LEFT JOIN bookings b ON b.booking_request_id = br.id
      WHERE br.property_id = $1
      ORDER BY br.created_at DESC
      LIMIT 25`,
    [prop.id]
  );

  const reqIds = reqsRes.rows.map((r) => r.request_id);
  const quotesByReq = new Map();
  if (reqIds.length > 0) {
    const qRes = await pool.query(
      `SELECT id AS quote_id,
              booking_request_id,
              version,
              status,
              mandatory_total_vnd,
              pay_at_property_vnd,
              expires_at,
              pricing_snapshot_json,
              created_at
         FROM quotes
        WHERE booking_request_id = ANY($1::uuid[])
        ORDER BY version ASC`,
      [reqIds]
    );
    for (const q of qRes.rows) {
      if (!quotesByReq.has(q.booking_request_id)) quotesByReq.set(q.booking_request_id, []);
      quotesByReq.get(q.booking_request_id).push({
        quote_id: q.quote_id,
        version: Number(q.version),
        status: q.status,
        mandatory_total_vnd: Number(q.mandatory_total_vnd),
        pay_at_property_vnd: Number(q.pay_at_property_vnd),
        expires_at: q.expires_at,
        created_at: q.created_at
      });
    }
  }

  const requests = reqsRes.rows.map((r) => ({
    request_id: r.request_id,
    request_code: r.request_code,
    status: r.status,
    room_type_code: r.room_type_code,
    check_in_date: r.check_in_date,
    check_out_date: r.check_out_date,
    adults: Number(r.adults),
    children_ages: (r.children_ages || []).map(Number),
    guest_display: r.guest_name,
    estimated_arrival_window: r.estimated_arrival_window,
    sla_respond_by: r.sla_respond_by,
    created_at: r.created_at,
    booking_code: r.booking_code || null,
    booking_status: r.booking_status || null,
    quotes: quotesByReq.get(r.request_id) || []
  }));

  const commitmentsRes = await pool.query(
    `SELECT muc.id,
            pr.unit_code,
            muc.stay_date,
            muc.state,
            muc.hold_id,
            h.status AS hold_status,
            h.expires_at AS hold_expires_at,
            br.request_code,
            b.booking_code,
            muc.created_at,
            muc.released_at
       FROM manual_unit_commitments muc
       JOIN physical_rooms pr ON pr.id = muc.physical_room_id
       JOIN room_types rt ON rt.id = pr.room_type_id
       JOIN holds h ON h.id = muc.hold_id
       JOIN booking_requests br ON br.id = h.booking_request_id
       LEFT JOIN bookings b ON b.id = muc.booking_id
      WHERE rt.property_id = $1
      ORDER BY muc.stay_date ASC, muc.created_at DESC
      LIMIT 40`,
    [prop.id]
  );

  const outboxRes = await pool.query(
    `SELECT channel,
            recipient_redacted,
            recipient_sink_mailbox,
            template_code,
            status,
            sandbox_sink_locked,
            created_at
       FROM outbox_messages
      ORDER BY created_at DESC
      LIMIT 12`
  );

  const hgInvRes = await pool.query(
    `SELECT iday.stay_date,
            iday.allocated_units,
            iday.confirmed_units,
            iday.held_units,
            (iday.allocated_units - iday.confirmed_units - iday.held_units) AS remaining_units
       FROM inventory_days iday
       JOIN room_types rt ON rt.id = iday.room_type_id
      WHERE rt.code = 'RM-HG01-DLX'
        AND iday.stay_date >= '2026-12-18'::date
        AND iday.stay_date <= '2026-12-20'::date
      ORDER BY iday.stay_date ASC`
  );

  return {
    authenticated_user: {
      username: staffUser.username,
      display_name: staffUser.display_name
    },
    property: prop,
    physical_rooms: unitsRes.rows,
    requests,
    manual_commitments: commitmentsRes.rows,
    hg_allocation_snapshot: hgInvRes.rows,
    recent_outbox: outboxRes.rows
  };
}

function normalizeDigits(s) {
  return String(s || '').replace(/\D+/g, '');
}

/**
 * POST /api/v1/bookings/lookup
 * Reopens an existing confirmed HGB-* Arrival Pass or pending/quoted REQ-* request from PostgreSQL 16.
 * Requires either a valid scoped guestToken OR matching guest email/phone used when creating the mock order.
 */
export async function lookupGuestTransaction(pool, { code, contactVerifier = '', guestToken = null }) {
  const cleanCode = String(code || '').trim().toUpperCase();
  if (!cleanCode) {
    throw new DomainError('INVALID_REQUEST', {
      message_vi: 'Vui lòng nhập mã xác nhận HGB-* hoặc mã yêu cầu REQ-*.',
      message_en: 'Please enter a valid HGB-* booking code or REQ-* request code.'
    });
  }

  const rowRes = await pool.query(
    `SELECT br.id AS request_id,
            br.request_code,
            br.status AS request_status,
            br.guest_email,
            br.guest_phone,
            br.check_in_date,
            br.check_out_date,
            br.adults,
            br.children_ages,
            p.code AS property_code,
            rp.code AS rate_plan_code,
            b.id AS booking_id,
            b.booking_code,
            b.status AS booking_status
       FROM booking_requests br
       JOIN properties p ON p.id = br.property_id
       JOIN rate_plans rp ON rp.id = br.rate_plan_id
       LEFT JOIN bookings b ON b.booking_request_id = br.id
      WHERE b.booking_code = $1 OR br.request_code = $1
      LIMIT 1`,
    [cleanCode]
  );

  if (rowRes.rowCount === 0) {
    throw new DomainError('NOT_FOUND', {
      message_vi: `Không tìm thấy mã đơn hoặc yêu cầu ${cleanCode} trong cơ sở dữ liệu PostgreSQL 16.`,
      message_en: `Booking or request code ${cleanCode} was not found in PostgreSQL 16.`
    });
  }

  const rec = rowRes.rows[0];
  let authorizedByToken = false;
  let activeScopedToken = null;

  if (guestToken) {
    try {
      await authenticateGuestScopedToken(pool, guestToken, {
        requiredScope: 'REQUEST_READ',
        expectedRequestId: rec.request_id
      });
      authorizedByToken = true;
      activeScopedToken = guestToken;
    } catch (_) {
      authorizedByToken = false;
    }
  }

  if (!authorizedByToken) {
    const verRaw = String(contactVerifier || '').trim().toLowerCase();
    const verDigits = normalizeDigits(verRaw);
    const emailMatch = verRaw && verRaw === String(rec.guest_email || '').trim().toLowerCase();
    const phoneDigits = normalizeDigits(rec.guest_phone);
    const phoneMatch = verDigits.length >= 8 && verDigits === phoneDigits;

    if (!emailMatch && !phoneMatch) {
      throw new DomainError('FORBIDDEN_ROLE', {
        httpStatus: 403,
        message_vi: 'Cần nhập đúng email hoặc số điện thoại mẫu đã dùng khi đặt đơn (ví dụ: ui.hg.guest@sandbox.local hoặc ui.dv.guest@sandbox.local) để mở lại đơn.',
        message_en: 'Please provide the matching guest email or phone used on this demo booking (e.g. ui.hg.guest@sandbox.local or ui.dv.guest@sandbox.local).'
      });
    }

    // Issue a fresh scoped guest token bound to this booking_request_id / booking_id
    activeScopedToken = 'hgb_tok_' + crypto.randomBytes(24).toString('hex');
    await pool.query(
      `INSERT INTO guest_access_tokens (id, booking_request_id, booking_id, token_sha256, scopes, expires_at)
       VALUES ($1, $2, $3, $4, ARRAY['REQUEST_READ','QUOTE_ACCEPT','BOOKING_READ_PASS','AMENDMENT_REQUEST','AMENDMENT_ACCEPT'], clock_timestamp() + interval '45 days')`,
      [crypto.randomUUID(), rec.request_id, rec.booking_id || null, sha256Hex(activeScopedToken)]
    );
  }

  if (rec.booking_code) {
    const pass = await getArrivalPass(pool, {
      bookingCode: rec.booking_code,
      guestToken: activeScopedToken
    });
    return {
      tx_kind: 'BOOKING',
      booking_code: rec.booking_code,
      request_id: rec.request_id,
      request_code: rec.request_code,
      property_code: rec.property_code,
      scoped_token: activeScopedToken,
      arrival_pass: pass
    };
  }

  const reqDetails = await getRequestDetails(pool, {
    requestIdOrCode: rec.request_id,
    guestToken: activeScopedToken
  });

  return {
    tx_kind: 'REQUEST',
    request_id: rec.request_id,
    request_code: rec.request_code,
    property_code: rec.property_code,
    scoped_token: activeScopedToken,
    request_details: reqDetails
  };
}

/**
 * POST /api/v1/demo/reset
 * Admin-only sandbox mock data reset. Strictly isolated to sandbox mock tables.
 */
export async function adminResetDemoDatabase(pool, { adminPin }) {
  const expectedAdminPin = process.env.HGB_DEMO_ADMIN_PIN || 'ADMIN-RESET-2026';
  if (!safeTimingEqualStr(String(adminPin || '').trim(), expectedAdminPin)) {
    throw new DomainError('FORBIDDEN_ROLE', {
      httpStatus: 403,
      message_vi: 'Mã PIN Quản trị Demo không hợp lệ. Chỉ người quản trị demo mới được phép đặt lại dữ liệu thử.',
      message_en: 'Invalid Demo Admin PIN. Only the Demo Administrator may reset sandbox test data.'
    });
  }

  await resetAndSeedDatabase(pool);

  const hgCheck = await pool.query(
    `SELECT iday.stay_date,
            (iday.allocated_units - iday.confirmed_units - iday.held_units) AS remaining_units
       FROM inventory_days iday
       JOIN room_types rt ON rt.id = iday.room_type_id
      WHERE rt.code = 'RM-HG01-DLX'
        AND iday.stay_date IN ('2026-12-18'::date, '2026-12-19'::date)
      ORDER BY iday.stay_date ASC`
  );
  const dvCheck = await pool.query(
    `SELECT COUNT(*)::int AS active_commitments
       FROM manual_unit_commitments
      WHERE state IN ('HELD', 'CONFIRMED')`
  );

  return {
    ok: true,
    scope: 'SANDBOX_MOCK_DATA_ONLY',
    reset_at_iso: new Date().toISOString(),
    hg_inventory_restored: hgCheck.rows,
    dv_active_commitments: dvCheck.rows[0].active_commitments
  };
}
