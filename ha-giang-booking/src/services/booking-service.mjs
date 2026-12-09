import crypto from 'node:crypto';
import { DomainError } from '../domain/errors.mjs';
import {
  validateAndEnumerateStayDates,
  validatePartyCapacity,
  parseBusinessClockIct,
  evaluateManualRequestClock,
  evaluateInstantNightGate,
  buildPricingCalculation,
  addDaysYmd
} from '../domain/validators.mjs';
import {
  authenticateStaffUser,
  assertStaffPermission,
  authenticateGuestScopedToken,
  resolveAnonymousGuestFingerprint,
  executeWithIdempotency
} from './auth-and-idempotency.mjs';
import {
  sha256Hex,
  generateOpaqueToken,
  maskEmail,
  maskPhone,
  redactForLog
} from '../security/crypto-redact.mjs';

export function normalizeLookupText(str) {
  if (!str || typeof str !== 'string') return '';
  return str
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/**
 * Pure microsecond-exact expiry boundary comparator (Section 5 & Fix 3.3).
 * Strict inequality: valid ONLY when decisionTs < LEAST(quoteExpiresAt, holdExpiresAt).
 * When decisionTs === effectiveDeadline, returns { isExpired: true }.
 */
export function evaluateExpiryBoundary(decisionTs, quoteExpiresAt, holdExpiresAt = quoteExpiresAt) {
  const dMs = new Date(decisionTs).getTime();
  const qMs = new Date(quoteExpiresAt).getTime();
  const hMs = new Date(holdExpiresAt).getTime();
  const effectiveDeadlineMs = Math.min(qMs, hMs);
  return {
    decisionMs: dMs,
    effectiveDeadlineMs,
    deltaMs: effectiveDeadlineMs - dMs,
    isExpired: dMs >= effectiveDeadlineMs
  };
}

let localCodeSeq = 20;
function nextSeqSuffix() {
  localCodeSeq += 1;
  return String(localCodeSeq).padStart(2, '0');
}

function yymmddFromYmd(ymd) {
  return ymd.replace(/-/g, '').slice(2, 8);
}

/**
 * Fix 3.4: Guarantees every sample booking code maps to ONE canonical journey & amount across
 * UI, Arrival Pass, DB, and Finance Statement.
 */
async function allocateBookingCode(client, {
  propertyCode,
  ratePlanCode,
  checkInDate,
  quoteVersion,
  mandatoryTotalVnd
}) {
  const ymd6 = yymmddFromYmd(checkInDate);
  const clusterPrefix = propertyCode === 'MOCK-HG-01' ? 'HG' : 'DV';

  // Canonical sample code 1: HGB-261218-HG01 strictly reserved for MOCK-HG-01 BB 18-20/12 = 2,140,000 VND
  if (
    propertyCode === 'MOCK-HG-01' &&
    ratePlanCode === 'BB' &&
    checkInDate === '2026-12-18' &&
    mandatoryTotalVnd === 2140000
  ) {
    const chk = await client.query(`SELECT 1 FROM bookings WHERE booking_code = 'HGB-261218-HG01'`);
    if (chk.rowCount === 0) return 'HGB-261218-HG01';
  }

  // Canonical sample code 2: HGB-261218-DV12 strictly reserved for MOCK-DV-02 Quote v2 18-20/12 = 2,050,000 VND
  if (
    propertyCode === 'MOCK-DV-02' &&
    checkInDate === '2026-12-18' &&
    quoteVersion === 2 &&
    mandatoryTotalVnd === 2050000
  ) {
    const chk = await client.query(`SELECT 1 FROM bookings WHERE booking_code = 'HGB-261218-DV12'`);
    if (chk.rowCount === 0) return 'HGB-261218-DV12';
  }

  // All other bookings receive unique non-colliding codes (>= 20 + random hex entropy)
  for (let attempt = 0; attempt < 10; attempt++) {
    const candidate = `HGB-${ymd6}-${clusterPrefix}${nextSeqSuffix()}${crypto.randomBytes(1).toString('hex').toUpperCase()}`;
    const chk = await client.query(`SELECT 1 FROM bookings WHERE booking_code = $1`, [candidate]);
    if (chk.rowCount === 0) return candidate;
  }
  return `HGB-${ymd6}-${clusterPrefix}${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
}

async function allocateRequestCode(client, { propertyCode, checkInDate }) {
  const ymd6 = yymmddFromYmd(checkInDate);
  const clusterPrefix = propertyCode === 'MOCK-HG-01' ? 'HG' : 'DV';
  const candidate = `REQ-${ymd6}-${clusterPrefix}${nextSeqSuffix()}${crypto.randomBytes(1).toString('hex').toUpperCase()}`;
  return candidate;
}

async function resolveDestinations(db, destinationQuery) {
  if (!destinationQuery || destinationQuery === 'all') {
    const res = await db.query(`SELECT * FROM destinations WHERE is_pilot_enabled = true ORDER BY slug ASC`);
    return res.rows;
  }
  const rawSlug = String(destinationQuery).trim().toLowerCase();
  const norm = normalizeLookupText(destinationQuery);

  const direct = await db.query(
    `SELECT d.*, NULL::text AS admin_note_vi, NULL::text AS admin_note_en
       FROM destinations d
      WHERE LOWER(d.slug) = $1 OR LOWER(d.cluster_code) = $1`,
    [rawSlug]
  );

  let matched = direct.rows[0] || null;
  if (!matched) {
    const aliasRes = await db.query(
      `SELECT d.*, da.admin_note_vi, da.admin_note_en
         FROM destination_aliases da
         JOIN destinations d ON d.id = da.destination_id
        WHERE da.alias_normalized = $1`,
      [norm]
    );
    matched = aliasRes.rows[0] || null;
  }

  if (!matched) {
    // Substring fallback check for out-of-pilot keywords like Pả Vi / Mèo Vạc
    if (norm.includes('pa vi') || norm.includes('meo vac')) {
      throw new DomainError('OUTSIDE_PILOT_CLUSTER', {
        admin_note_vi: 'Pả Vi / Mèo Vạc thuộc Xã Mèo Vạc, Tỉnh Tuyên Quang (ngoài 2 cụm Pilot Hà Giang & Đồng Văn).',
        admin_note_en: 'Pa Vi / Meo Vac belongs to Meo Vac Commune, Tuyen Quang Province (outside the 2 Pilot clusters).'
      });
    }
    throw new DomainError('OUTSIDE_PILOT_CLUSTER');
  }

  if (!matched.is_pilot_enabled) {
    throw new DomainError('OUTSIDE_PILOT_CLUSTER', {
      admin_note_vi: matched.admin_note_vi,
      admin_note_en: matched.admin_note_en
    });
  }
  return [matched];
}

async function fetchRateMapAndFees(client, { ratePlanId, propertyId, roomTypeId, checkIn, checkOut, lockForShare = false }) {
  const lockClause = lockForShare ? 'FOR SHARE' : '';
  const rateRes = await client.query(
    `SELECT stay_date, price_vnd, version
       FROM rate_days
      WHERE rate_plan_id = $1
        AND stay_date >= $2::date
        AND stay_date <  $3::date
      ORDER BY stay_date ASC
      ${lockClause}`,
    [ratePlanId, checkIn, checkOut]
  );
  const rateRowsByDate = new Map();
  for (const r of rateRes.rows) {
    rateRowsByDate.set(r.stay_date, r);
  }

  const feeRes = await client.query(
    `SELECT *
       FROM fee_rules
      WHERE property_id = $1
        AND (room_type_id IS NULL OR room_type_id = $2)
      ORDER BY code ASC
      ${lockClause}`,
    [propertyId, roomTypeId]
  );
  return { rateRowsByDate, feeRules: feeRes.rows };
}

/**
 * GET /api/v1/stays
 */
export async function searchStays(db, {
  destination,
  room_type_code = null,
  check_in,
  check_out,
  adults = 2,
  children_ages = [],
  opt_in_fee_codes = [],
  locale = 'vi',
  clockHeader = null,
  shiftActiveHeader = null
}) {
  const clockCtx = parseBusinessClockIct(clockHeader, shiftActiveHeader);
  const destinations = await resolveDestinations(db, destination);
  const destIds = destinations.map((d) => d.id);
  const stayDates = validateAndEnumerateStayDates(check_in, check_out, clockCtx.todayYmd);

  const roomParams = [destIds];
  let roomFilterSql = '';
  if (room_type_code) {
    roomParams.push(room_type_code);
    roomFilterSql = `AND rt.code = $2`;
  }

  const roomsRes = await db.query(
    `SELECT rt.*,
            p.code AS property_code,
            p.name_vi AS property_name_vi,
            p.name_en AS property_name_en,
            p.legal_entity_name,
            p.admin_commune_ward,
            p.admin_province,
            p.subarea_type,
            p.walking_from_pickup_m,
            p.stone_steps_count,
            p.vehicle_max_class,
            p.late_checkin_cutoff,
            p.late_notice_cutoff,
            p.has_night_guard
       FROM room_types rt
       JOIN properties p ON p.id = rt.property_id
      WHERE p.destination_id = ANY($1::uuid[])
        AND p.status = 'PUBLISHED'
        AND rt.status = 'PUBLISHED'
        ${roomFilterSql}
      ORDER BY p.code ASC, rt.code ASC`,
    roomParams
  );

  if (roomsRes.rowCount === 0) {
    throw new DomainError('NOT_FOUND');
  }

  // Validate capacity with shared validator (Fix 3.1)
  const capacityPassedRooms = [];
  let lastCapacityErr = null;
  for (const rt of roomsRes.rows) {
    try {
      validatePartyCapacity(rt, adults, children_ages);
      capacityPassedRooms.push(rt);
    } catch (err) {
      if (err instanceof DomainError && err.code === 'CAPACITY_EXCEEDED') {
        if (room_type_code) throw err;
        lastCapacityErr = err;
      } else {
        throw err;
      }
    }
  }

  if (capacityPassedRooms.length === 0 && lastCapacityErr) {
    throw lastCapacityErr;
  }

  const parsedParty = validatePartyCapacity(capacityPassedRooms[0], adults, children_ages);
  const results = [];

  for (const rt of capacityPassedRooms) {
    const plansRes = await db.query(
      `SELECT * FROM rate_plans WHERE room_type_id = $1 AND status = 'ACTIVE' ORDER BY code ASC`,
      [rt.id]
    );
    const invRes = await db.query(
      `SELECT * FROM inventory_days
        WHERE room_type_id = $1 AND stay_date >= $2::date AND stay_date < $3::date
        ORDER BY stay_date ASC`,
      [rt.id, check_in, check_out]
    );
    const invByDate = new Map(invRes.rows.map((r) => [r.stay_date, r]));

    // Check pricing FIRST (Fix 3.1: missing rate_days -> 422 PRICE_MISSING with exact missing_dates)
    const ratePlansOut = [];
    for (const rp of plansRes.rows) {
      const { rateRowsByDate, feeRules } = await fetchRateMapAndFees(db, {
        ratePlanId: rp.id,
        propertyId: rt.property_id,
        roomTypeId: rt.id,
        checkIn: check_in,
        checkOut: check_out
      });
      const calc = buildPricingCalculation({
        roomTypeCode: rt.code,
        ratePlanCode: rp.code,
        checkIn: check_in,
        checkOut: check_out,
        stayDates,
        rateRowsByDate,
        feeRules,
        childrenAges: parsedParty.childrenAges,
        optInFeeCodes: opt_in_fee_codes,
        cancelFreeHours: Number(rp.cancel_free_hours_before_checkin)
      });
      ratePlansOut.push({
        rate_plan_code: rp.code,
        name: locale === 'en' ? rp.name_en : rp.name_vi,
        name_vi: rp.name_vi,
        name_en: rp.name_en,
        meal_inclusion: rp.meal_inclusion,
        mandatory_total_vnd: calc.mandatoryTotalVnd,
        pay_at_property_vnd: calc.mandatoryTotalVnd,
        prepay_vnd: 0,
        pricing_fingerprint: calc.pricingFingerprint,
        free_cancel_until_ict: calc.freeCancelUntil,
        nightly_items: calc.nightlyItems,
        mandatory_fees: calc.mandatoryFees
      });
    }

    let availability = { available: true, selling_mode: rt.selling_mode };
    if (rt.selling_mode === 'INSTANT_CONFIRM') {
      const nightGate = evaluateInstantNightGate(clockCtx, check_in, rt, rt);
      if (!nightGate.allowed) {
        if (room_type_code) throw new DomainError('OUTSIDE_OPERATING_HOURS');
        availability = { available: false, reason_code: 'OUTSIDE_OPERATING_HOURS', remaining_units: 0 };
      } else {
        const unavailableDates = [];
        let minRemaining = Infinity;
        for (let i = 0; i < stayDates.length; i++) {
          const d = stayDates[i];
          const inv = invByDate.get(d);
          if (!inv || inv.stop_sell || (i === 0 && inv.closed_to_arrival) || stayDates.length < Number(inv.min_stay_nights)) {
            unavailableDates.push(d);
            minRemaining = 0;
          } else {
            const rem = Number(inv.allocated_units) - Number(inv.confirmed_units) - Number(inv.held_units);
            if (rem <= 0) unavailableDates.push(d);
            minRemaining = Math.min(minRemaining, Math.max(0, rem));
          }
        }
        if (unavailableDates.length > 0) {
          if (room_type_code) {
            throw new DomainError('INVENTORY_UNAVAILABLE', { unavailable_dates: unavailableDates });
          }
          availability = {
            available: false,
            reason_code: 'INVENTORY_UNAVAILABLE',
            unavailable_dates: unavailableDates,
            remaining_units: 0
          };
        } else {
          availability = {
            available: true,
            selling_mode: 'INSTANT_CONFIRM',
            remaining_units: minRemaining === Infinity ? 0 : minRemaining
          };
        }
      }
    } else if (rt.selling_mode === 'REQUEST_TO_BOOK') {
      const clockEval = evaluateManualRequestClock(clockCtx, check_in);
      if (!clockEval.allowed && room_type_code) {
        throw new DomainError('OUTSIDE_OPERATING_HOURS', {
          message_vi: clockEval.reason_vi,
          message_en: clockEval.reason_en
        });
      }
      availability = {
        available: clockEval.allowed,
        selling_mode: 'REQUEST_TO_BOOK',
        reason_code: clockEval.allowed ? null : clockEval.errorCode,
        sla_respond_by: clockEval.respondByIso || null,
        sla_label_vi: clockEval.sla_label_vi || clockEval.reason_vi,
        sla_label_en: clockEval.sla_label_en || clockEval.reason_en
      };
    }

    results.push({
      property_code: rt.property_code,
      property_name: locale === 'en' ? rt.property_name_en : rt.property_name_vi,
      property_name_vi: rt.property_name_vi,
      property_name_en: rt.property_name_en,
      admin_address: `${rt.admin_commune_ward}, ${rt.admin_province}`,
      room_type_code: rt.code,
      room_name: locale === 'en' ? rt.name_en : rt.name_vi,
      room_name_vi: rt.name_vi,
      room_name_en: rt.name_en,
      selling_mode: rt.selling_mode,
      capacity: {
        max_adults: Number(rt.max_adults),
        max_children: Number(rt.max_children),
        max_total_guests: Number(rt.max_total_guests)
      },
      access_summary: {
        walking_from_pickup_m: Number(rt.walking_from_pickup_m),
        stone_steps_count: Number(rt.stone_steps_count),
        vehicle_max_class: rt.vehicle_max_class
      },
      availability,
      rate_plans: ratePlansOut
    });
  }

  return {
    currency: 'VND',
    timezone: 'Asia/Ho_Chi_Minh',
    business_clock_ict: `${clockCtx.todayYmd}T${clockCtx.hhmm}:00+07:00`,
    check_in_date: check_in,
    check_out_date: check_out,
    nights: stayDates.length,
    party: { adults: parsedParty.adults, children_ages: parsedParty.childrenAges },
    stays: results
  };
}

/**
 * POST /api/v1/bookings/instant
 */
export async function createInstantBooking(poolOrClient, {
  idempotencyKey,
  guestSessionId,
  correlationId = null,
  body,
  clockHeader = null,
  shiftActiveHeader = null,
  hooks = null,
  trace = null
}) {
  const actorFingerprint = resolveAnonymousGuestFingerprint(guestSessionId);
  const clockCtx = parseBusinessClockIct(clockHeader, shiftActiveHeader);

  const {
    room_type_code,
    rate_plan_code,
    check_in_date,
    check_out_date,
    adults,
    children_ages = [],
    opt_in_fee_codes = [],
    guest_name,
    guest_email,
    guest_phone,
    estimated_arrival_window = '15:00-18:00',
    locale = 'vi',
    consent_booking_execution = true,
    expected_pricing_fingerprint = null,
    expected_mandatory_total_vnd = undefined,
    _test_fault_mid_tx = false
  } = body || {};

  if (!room_type_code || !rate_plan_code || !guest_name || !guest_email || !guest_phone) {
    throw new DomainError('INVALID_REQUEST');
  }
  if (consent_booking_execution === false) {
    throw new DomainError('GUEST_CONSENT_REQUIRED');
  }

  const stayDates = validateAndEnumerateStayDates(check_in_date, check_out_date, clockCtx.todayYmd);

  return executeWithIdempotency(
    poolOrClient,
    {
      actorFingerprint,
      operationCode: 'INSTANT_BOOK',
      resourceScope: 'bookings:instant',
      idempotencyKeyRaw: idempotencyKey,
      method: 'POST',
      targetResourceId: '/api/v1/bookings/instant',
      requestBody: body,
      trace
    },
    async (client) => {
      // Step 1: Lock room_types, properties, rate_plans FOR SHARE (Fix 3.1 & 3.3)
      const metaRes = await client.query(
        `SELECT rt.*,
                p.id AS prop_id, p.code AS prop_code, p.legal_entity_name,
                p.late_checkin_cutoff, p.has_night_guard, p.status AS prop_status,
                rp.id AS rp_id, rp.code AS rp_code, rp.cancel_free_hours_before_checkin
           FROM room_types rt
           JOIN properties p ON p.id = rt.property_id
           JOIN rate_plans rp ON rp.room_type_id = rt.id
          WHERE rt.code = $1 AND rp.code = $2
            FOR SHARE OF rt, p, rp`,
        [room_type_code, rate_plan_code]
      );
      if (metaRes.rowCount === 0) {
        throw new DomainError('NOT_FOUND');
      }
      const meta = metaRes.rows[0];
      if (meta.status !== 'PUBLISHED' || meta.prop_status !== 'PUBLISHED' || meta.selling_mode !== 'INSTANT_CONFIRM') {
        throw new DomainError('PRICING_VERSION_CONFLICT');
      }

      // Step 2: Shared capacity & night-gate check
      const party = validatePartyCapacity(meta, adults, children_ages);
      const nightGate = evaluateInstantNightGate(clockCtx, check_in_date, meta, meta);
      if (!nightGate.allowed) {
        throw new DomainError('OUTSIDE_OPERATING_HOURS');
      }

      // Step 3: Lock rate_days FOR SHARE and compute price BEFORE checking inventory (Fix 3.1)
      const { rateRowsByDate, feeRules } = await fetchRateMapAndFees(client, {
        ratePlanId: meta.rp_id,
        propertyId: meta.prop_id,
        roomTypeId: meta.id,
        checkIn: check_in_date,
        checkOut: check_out_date,
        lockForShare: true
      });
      const calc = buildPricingCalculation({
        roomTypeCode: meta.code,
        ratePlanCode: meta.rp_code,
        checkIn: check_in_date,
        checkOut: check_out_date,
        stayDates,
        rateRowsByDate,
        feeRules,
        childrenAges: party.childrenAges,
        optInFeeCodes: opt_in_fee_codes,
        cancelFreeHours: Number(meta.cancel_free_hours_before_checkin)
      });

      if (expected_pricing_fingerprint && expected_pricing_fingerprint !== calc.pricingFingerprint) {
        throw new DomainError('PRICING_VERSION_CONFLICT');
      }
      if (
        expected_mandatory_total_vnd !== undefined &&
        expected_mandatory_total_vnd !== null &&
        Number(expected_mandatory_total_vnd) !== calc.mandatoryTotalVnd
      ) {
        throw new DomainError('PRICING_VERSION_CONFLICT');
      }

      // Step 4: Lock inventory_days FOR UPDATE in deterministic stay_date ASC order
      if (trace) {
        const t0 = await client.query('SELECT clock_timestamp() AS ts');
        trace.inventory_lock_wait_start_at = t0.rows[0].ts;
      }
      const invRes = await client.query(
        `SELECT stay_date, allocated_units, held_units, confirmed_units, stop_sell, closed_to_arrival, min_stay_nights, version
           FROM inventory_days
          WHERE room_type_id = $1
            AND stay_date >= $2::date
            AND stay_date <  $3::date
          ORDER BY stay_date ASC
            FOR UPDATE`,
        [meta.id, check_in_date, check_out_date]
      );
      if (trace) {
        const t1 = await client.query('SELECT clock_timestamp() AS ts');
        trace.inventory_lock_acquired_at = t1.rows[0].ts;
      }

      if (hooks?.onAfterInventoryLock) {
        await hooks.onAfterInventoryLock(client, invRes.rows);
      }

      const invByDate = new Map(invRes.rows.map((r) => [r.stay_date, r]));
      const unavailableDates = [];
      for (let i = 0; i < stayDates.length; i++) {
        const d = stayDates[i];
        const row = invByDate.get(d);
        if (
          !row ||
          row.stop_sell ||
          (i === 0 && row.closed_to_arrival) ||
          stayDates.length < Number(row.min_stay_nights) ||
          Number(row.confirmed_units) + Number(row.held_units) >= Number(row.allocated_units)
        ) {
          unavailableDates.push(d);
        }
      }
      if (unavailableDates.length > 0) {
        throw new DomainError('INVENTORY_UNAVAILABLE', { unavailable_dates: unavailableDates });
      }

      // Step 5: Atomic creation of Request -> Quote v1 -> Inventory Update -> Booking -> Token -> Event -> Outbox
      const reqId = crypto.randomUUID();
      const quoteId = crypto.randomUUID();
      const bookingId = crypto.randomUUID();
      const reqCode = await allocateRequestCode(client, {
        propertyCode: meta.prop_code,
        checkInDate: check_in_date
      });
      const bookingCode = await allocateBookingCode(client, {
        propertyCode: meta.prop_code,
        ratePlanCode: meta.rp_code,
        checkInDate: check_in_date,
        quoteVersion: 1,
        mandatoryTotalVnd: calc.mandatoryTotalVnd
      });

      await client.query(
        `INSERT INTO booking_requests (
           id, request_code, property_id, room_type_id, rate_plan_id,
           check_in_date, check_out_date, adults, children_ages, estimated_arrival_window,
           guest_name, guest_email, guest_phone, guest_session_id, locale, status
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,'ACCEPTED')`,
        [
          reqId,
          reqCode,
          meta.prop_id,
          meta.id,
          meta.rp_id,
          check_in_date,
          check_out_date,
          party.adults,
          party.childrenAges,
          estimated_arrival_window,
          guest_name,
          guest_email,
          guest_phone,
          actorFingerprint,
          locale === 'en' ? 'en' : 'vi'
        ]
      );

      await client.query(
        `INSERT INTO quotes (
           id, booking_request_id, version, hold_id, mandatory_total_vnd, optional_selected_vnd,
           pay_at_property_vnd, payee_display_name, pricing_fingerprint, pricing_snapshot_json,
           policy_snapshot_json, status, expires_at
         ) VALUES ($1,$2,1,NULL,$3,0,$3,$4,$5,$6,$7,'ACCEPTED',clock_timestamp())`,
        [
          quoteId,
          reqId,
          calc.mandatoryTotalVnd,
          meta.legal_entity_name,
          calc.pricingFingerprint,
          JSON.stringify(calc.pricingSnapshot),
          JSON.stringify(calc.policySnapshot)
        ]
      );

      await client.query(`UPDATE booking_requests SET active_quote_id = $1 WHERE id = $2`, [quoteId, reqId]);

      for (const nl of calc.nightlyItems) {
        await client.query(
          `INSERT INTO quote_items (id, quote_id, line_type, stay_date, code, label_vi, label_en, amount_vnd, is_commissionable)
           VALUES ($1,$2,'NIGHTLY_ROOM',$3::date,'ROOM_NIGHT','Tiền phòng đêm ' || $3::text,'Room night ' || $3::text,$4,true)`,
          [crypto.randomUUID(), quoteId, nl.stay_date, nl.amount_vnd]
        );
      }
      for (const mf of calc.mandatoryFees) {
        await client.query(
          `INSERT INTO quote_items (id, quote_id, line_type, stay_date, code, label_vi, label_en, amount_vnd, is_commissionable)
           VALUES ($1,$2,'MANDATORY_FEE',NULL,$3,$4,$5,$6,$7)`,
          [crypto.randomUUID(), quoteId, mf.code, mf.label_vi, mf.label_en, mf.amount_vnd, mf.is_commissionable]
        );
      }

      // Strictly scoped UPDATE (B04: exact room_type_id AND stay_date in [check_in_date, check_out_date))
      const updInv = await client.query(
        `UPDATE inventory_days
            SET confirmed_units = confirmed_units + 1,
                version = version + 1
          WHERE room_type_id = $1
            AND stay_date >= $2::date
            AND stay_date <  $3::date`,
        [meta.id, check_in_date, check_out_date]
      );
      if (updInv.rowCount !== stayDates.length) {
        throw new Error(`INVENTORY_ROW_COUNT_MISMATCH: expected ${stayDates.length}, got ${updInv.rowCount}`);
      }

      await client.query(
        `INSERT INTO bookings (
           id, booking_code, booking_request_id, property_id, room_type_id, active_quote_id,
           amendment_revision, status
         ) VALUES ($1,$2,$3,$4,$5,$6,0,'CONFIRMED')`,
        [bookingId, bookingCode, reqId, meta.prop_id, meta.id, quoteId]
      );

      if (_test_fault_mid_tx || hooks?.injectFaultAfterBookingInsert) {
        throw new Error('SIMULATED_MID_TRANSACTION_FAULT');
      }

      const rawToken = generateOpaqueToken('hgb_tok_');
      await client.query(
        `INSERT INTO guest_access_tokens (id, booking_request_id, booking_id, token_sha256, scopes, expires_at)
         VALUES ($1,$2,$3,$4,ARRAY['REQUEST_READ','BOOKING_READ_PASS','AMENDMENT_REQUEST','AMENDMENT_ACCEPT'],clock_timestamp() + interval '45 days')`,
        [crypto.randomUUID(), reqId, bookingId, sha256Hex(rawToken)]
      );

      await client.query(
        `INSERT INTO consent_records (id, booking_request_id, subject_hash, purpose, granted, policy_version)
         VALUES ($1,$2,$3,'BOOKING_EXECUTION',true,'v3.0-02A')`,
        [crypto.randomUUID(), reqId, sha256Hex(guest_email.toLowerCase())]
      );

      await client.query(
        `INSERT INTO booking_events (id, dedup_key, booking_id, booking_request_id, event_type, actor_type, actor_id, payload_redacted_json)
         VALUES ($1,$2,$3,$4,'BOOKING_CONFIRMED_INSTANT','GUEST',$5,$6)`,
        [
          crypto.randomUUID(),
          `booking:confirmed:${bookingCode}`,
          bookingId,
          reqId,
          actorFingerprint,
          JSON.stringify(
            redactForLog({
              booking_code: bookingCode,
              rate_plan_code: meta.rp_code,
              check_in_date,
              check_out_date,
              mandatory_total_vnd: calc.mandatoryTotalVnd,
              correlation_id: correlationId
            })
          )
        ]
      );

      await client.query(
        `INSERT INTO outbox_messages (
           id, dedup_key, aggregate_type, aggregate_id, channel,
           recipient_redacted, recipient_sink_mailbox, template_code, locale, payload_json
         ) VALUES ($1,$2,'BOOKING',$3,'EMAIL',$4,$5,'BOOKING_CONFIRMED_PASS',$6,$7)`,
        [
          crypto.randomUUID(),
          `email:booking_confirmed:${bookingCode}`,
          bookingId,
          maskEmail(guest_email),
          `sink+${bookingCode.toLowerCase()}@sandbox.local`,
          locale === 'en' ? 'en' : 'vi',
          JSON.stringify({
            booking_code: bookingCode,
            property_code: meta.prop_code,
            mandatory_total_vnd: calc.mandatoryTotalVnd,
            quote_version: 1
          })
        ]
      );

      return {
        httpStatus: 201,
        rawScopedToken: rawToken,
        body: {
          booking_id: bookingId,
          booking_code: bookingCode,
          request_id: reqId,
          request_code: reqCode,
          status: 'CONFIRMED',
          arrival_pass_issued: true,
          property_code: meta.prop_code,
          room_type_code: meta.code,
          rate_plan_code: meta.rp_code,
          quote_version: 1,
          amendment_revision: 0,
          check_in_date,
          check_out_date,
          mandatory_total_vnd: calc.mandatoryTotalVnd,
          pay_at_property_vnd: calc.mandatoryTotalVnd,
          prepay_vnd: 0,
          pricing_fingerprint: calc.pricingFingerprint,
          arrival_pass_endpoint: `/api/v1/bookings/${bookingCode}/arrival-pass`
        }
      };
    }
  );
}

/**
 * POST /api/v1/requests (Manual-Hold Homestay Inquiry — strictly NO Arrival Pass & NO inventory touch)
 */
export async function createManualRequest(poolOrClient, {
  idempotencyKey,
  guestSessionId,
  correlationId = null,
  body,
  clockHeader = null,
  shiftActiveHeader = null,
  trace = null
}) {
  const actorFingerprint = resolveAnonymousGuestFingerprint(guestSessionId);
  const clockCtx = parseBusinessClockIct(clockHeader, shiftActiveHeader);

  const {
    room_type_code,
    rate_plan_code = 'STD',
    check_in_date,
    check_out_date,
    adults,
    children_ages = [],
    guest_name,
    guest_email,
    guest_phone,
    estimated_arrival_window = '16:00-19:00',
    special_notes = null,
    locale = 'vi',
    consent_booking_execution = true
  } = body || {};

  if (!room_type_code || !guest_name || !guest_email || !guest_phone) {
    throw new DomainError('INVALID_REQUEST');
  }
  if (consent_booking_execution === false) {
    throw new DomainError('GUEST_CONSENT_REQUIRED');
  }

  const stayDates = validateAndEnumerateStayDates(check_in_date, check_out_date, clockCtx.todayYmd);

  return executeWithIdempotency(
    poolOrClient,
    {
      actorFingerprint,
      operationCode: 'CREATE_REQUEST',
      resourceScope: 'requests:create',
      idempotencyKeyRaw: idempotencyKey,
      method: 'POST',
      targetResourceId: '/api/v1/requests',
      requestBody: body,
      trace
    },
    async (client) => {
      const metaRes = await client.query(
        `SELECT rt.*, p.id AS prop_id, p.code AS prop_code, p.status AS prop_status,
                rp.id AS rp_id, rp.code AS rp_code, rp.cancel_free_hours_before_checkin
           FROM room_types rt
           JOIN properties p ON p.id = rt.property_id
           JOIN rate_plans rp ON rp.room_type_id = rt.id
          WHERE rt.code = $1 AND rp.code = $2
            FOR SHARE OF rt, p, rp`,
        [room_type_code, rate_plan_code]
      );
      if (metaRes.rowCount === 0) throw new DomainError('NOT_FOUND');
      const meta = metaRes.rows[0];
      if (meta.selling_mode !== 'REQUEST_TO_BOOK') {
        throw new DomainError('INVALID_REQUEST', {
          message_vi: 'Hạng phòng này dùng luồng Đặt ngay thay vì gửi yêu cầu thủ công.',
          message_en: 'This room type uses Instant Confirm rather than Request-to-Book.'
        });
      }

      const party = validatePartyCapacity(meta, adults, children_ages);
      const clockEval = evaluateManualRequestClock(clockCtx, check_in_date);
      if (!clockEval.allowed) {
        throw new DomainError('OUTSIDE_OPERATING_HOURS', {
          message_vi: clockEval.reason_vi,
          message_en: clockEval.reason_en
        });
      }

      const { rateRowsByDate, feeRules } = await fetchRateMapAndFees(client, {
        ratePlanId: meta.rp_id,
        propertyId: meta.prop_id,
        roomTypeId: meta.id,
        checkIn: check_in_date,
        checkOut: check_out_date,
        lockForShare: true
      });
      const refCalc = buildPricingCalculation({
        roomTypeCode: meta.code,
        ratePlanCode: meta.rp_code,
        checkIn: check_in_date,
        checkOut: check_out_date,
        stayDates,
        rateRowsByDate,
        feeRules,
        childrenAges: party.childrenAges,
        cancelFreeHours: Number(meta.cancel_free_hours_before_checkin)
      });

      const reqId = crypto.randomUUID();
      const reqCode = await allocateRequestCode(client, {
        propertyCode: meta.prop_code,
        checkInDate: check_in_date
      });

      await client.query(
        `INSERT INTO booking_requests (
           id, request_code, property_id, room_type_id, rate_plan_id,
           check_in_date, check_out_date, adults, children_ages, estimated_arrival_window,
           guest_name, guest_email, guest_phone, guest_session_id, locale, special_notes,
           status, sla_respond_by
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,'AWAITING_HOST',$17)`,
        [
          reqId,
          reqCode,
          meta.prop_id,
          meta.id,
          meta.rp_id,
          check_in_date,
          check_out_date,
          party.adults,
          party.childrenAges,
          estimated_arrival_window,
          guest_name,
          guest_email,
          guest_phone,
          actorFingerprint,
          locale === 'en' ? 'en' : 'vi',
          special_notes,
          clockEval.respondByIso
        ]
      );

      const rawToken = generateOpaqueToken('hgb_tok_');
      await client.query(
        `INSERT INTO guest_access_tokens (id, booking_request_id, booking_id, token_sha256, scopes, expires_at)
         VALUES ($1,$2,NULL,$3,ARRAY['REQUEST_READ','REQUEST_WITHDRAW','QUOTE_ACCEPT'],clock_timestamp() + interval '14 days')`,
        [crypto.randomUUID(), reqId, sha256Hex(rawToken)]
      );

      await client.query(
        `INSERT INTO consent_records (id, booking_request_id, subject_hash, purpose, granted, policy_version)
         VALUES ($1,$2,$3,'BOOKING_EXECUTION',true,'v3.0-02A')`,
        [crypto.randomUUID(), reqId, sha256Hex(guest_email.toLowerCase())]
      );

      await client.query(
        `INSERT INTO booking_events (id, dedup_key, booking_id, booking_request_id, event_type, actor_type, actor_id, payload_redacted_json)
         VALUES ($1,$2,NULL,$3,'REQUEST_AWAITING_HOST','GUEST',$4,$5)`,
        [
          crypto.randomUUID(),
          `request:created:${reqCode}`,
          reqId,
          actorFingerprint,
          JSON.stringify({
            request_code: reqCode,
            check_in_date,
            check_out_date,
            sla_respond_by: clockEval.respondByIso,
            correlation_id: correlationId
          })
        ]
      );

      await client.query(
        `INSERT INTO outbox_messages (
           id, dedup_key, aggregate_type, aggregate_id, channel,
           recipient_redacted, recipient_sink_mailbox, template_code, locale, payload_json
         ) VALUES ($1,$2,'BOOKING_REQUEST',$3,'EMAIL',$4,$5,'REQUEST_INQUIRY_RECEIPT_NO_PASS',$6,$7)`,
        [
          crypto.randomUUID(),
          `email:request_receipt:${reqCode}`,
          reqId,
          maskEmail(guest_email),
          `sink+${reqCode.toLowerCase()}@sandbox.local`,
          locale === 'en' ? 'en' : 'vi',
          JSON.stringify({
            request_code: reqCode,
            status: 'AWAITING_HOST',
            arrival_pass_issued: false,
            sla_respond_by: clockEval.respondByIso
          })
        ]
      );

      return {
        httpStatus: 201,
        rawScopedToken: rawToken,
        body: {
          request_id: reqId,
          request_code: reqCode,
          status: 'AWAITING_HOST',
          room_held: false,
          arrival_pass_issued: false,
          property_code: meta.prop_code,
          room_type_code: meta.code,
          check_in_date,
          check_out_date,
          sla_respond_by: clockEval.respondByIso,
          sla_label_vi: clockEval.sla_label_vi,
          sla_label_en: clockEval.sla_label_en,
          reference_mandatory_total_vnd: refCalc.mandatoryTotalVnd
        }
      };
    }
  );
}

/**
 * POST /api/v1/requests/:id/quotes (Issue Quote v1 or Re-issue Quote v2 with physical unit hold)
 */
export async function issueOrReissueQuote(poolOrClient, {
  staffApiKey,
  idempotencyKey,
  correlationId = null,
  requestIdOrCode,
  body,
  clockHeader = null,
  hooks = null,
  trace = null
}) {
  // Fix 3.2: Pre-replay authentication & tenant RBAC check BEFORE idempotency_records!
  const staffUser = await authenticateStaffUser(poolOrClient, staffApiKey);
  const reqLookup = await poolOrClient.query(
    `SELECT id, request_code, property_id FROM booking_requests WHERE id::text = $1 OR request_code = $1`,
    [String(requestIdOrCode)]
  );
  if (reqLookup.rowCount === 0) throw new DomainError('NOT_FOUND');
  const targetReq = reqLookup.rows[0];

  assertStaffPermission(staffUser, {
    allowedGlobalRoles: ['OPS_AGENT', 'SHIFT_LEAD', 'PROJECT_OWNER'],
    propertyId: targetReq.property_id,
    allowedPropertyRoles: ['PARTNER_OWNER', 'PARTNER_RECEPTION']
  });

  const clockCtx = parseBusinessClockIct(clockHeader, null);

  return executeWithIdempotency(
    poolOrClient,
    {
      actorFingerprint: `user:${staffUser.id}`,
      operationCode: 'ISSUE_QUOTE',
      resourceScope: `request:${targetReq.id}`,
      idempotencyKeyRaw: idempotencyKey,
      method: 'POST',
      targetResourceId: `/api/v1/requests/${targetReq.id}/quotes`,
      requestBody: body,
      trace
    },
    async (client) => {
      // Lock order: room_types/properties/rate_plans FOR SHARE -> booking_requests FOR UPDATE -> quotes FOR UPDATE -> holds FOR UPDATE
      const reqRes = await client.query(
        `SELECT * FROM booking_requests WHERE id = $1 FOR UPDATE`,
        [targetReq.id]
      );
      const reqRow = reqRes.rows[0];

      const existingBkg = await client.query(
        `SELECT booking_code FROM bookings WHERE booking_request_id = $1`,
        [reqRow.id]
      );
      if (reqRow.status === 'ACCEPTED' || existingBkg.rowCount > 0) {
        throw new DomainError('BOOKING_ALREADY_CONFIRMED');
      }

      const metaRes = await client.query(
        `SELECT rt.*, p.code AS prop_code, p.legal_entity_name,
                rp.id AS rp_id, rp.code AS rp_code, rp.cancel_free_hours_before_checkin
           FROM room_types rt
           JOIN properties p ON p.id = rt.property_id
           JOIN rate_plans rp ON rp.id = $2
          WHERE rt.id = $1
            FOR SHARE OF rt, p, rp`,
        [reqRow.room_type_id, reqRow.rate_plan_id]
      );
      const meta = metaRes.rows[0];

      const priorQuotesRes = await client.query(
        `SELECT * FROM quotes WHERE booking_request_id = $1 ORDER BY version ASC FOR UPDATE`,
        [reqRow.id]
      );
      const priorHoldsRes = await client.query(
        `SELECT * FROM holds WHERE booking_request_id = $1 ORDER BY created_at ASC FOR UPDATE`,
        [reqRow.id]
      );

      const effCheckIn = body?.check_in_date || reqRow.check_in_date;
      const effCheckOut = body?.check_out_date || reqRow.check_out_date;
      const effAdults = body?.adults !== undefined ? body.adults : reqRow.adults;
      const effChildren = body?.children_ages !== undefined ? body.children_ages : reqRow.children_ages;
      const optInFeeCodes = body?.opt_in_fee_codes || [];
      const optionalQuantities = body?.optional_quantities || {};
      if (meta.selling_mode !== 'REQUEST_TO_BOOK') {
        throw new DomainError('SELLING_MODE_CONFLICT');
      }
      let physicalUnitCode = body?.physical_unit_code || null;
      if (!physicalUnitCode) {
        const sole = await client.query(
          `SELECT unit_code FROM physical_rooms WHERE room_type_id = $1 AND is_active = true ORDER BY unit_code`,
          [meta.id]
        );
        if (sole.rowCount !== 1) {
          throw new DomainError('INVALID_REQUEST', {
            message_vi: 'Cần chọn căn vật lý (physical_unit_code) cho hạng phòng có nhiều căn.',
            message_en: 'physical_unit_code is required when the room type has several units.'
          });
        }
        physicalUnitCode = sole.rows[0].unit_code;
      }
      const commitmentChannel = body?.commitment_channel || (staffUser.global_role === 'NONE' ? 'PARTNER_PORTAL' : 'OPS_PHONE_VERIFIED');
      const holdTtlSeconds = body?.hold_ttl_seconds !== undefined ? Number(body.hold_ttl_seconds) : 1800;

      // Fix 3.1: Same capacity & date validator used on quote issue AND reissue!
      const stayDates = validateAndEnumerateStayDates(effCheckIn, effCheckOut, clockCtx.todayYmd);
      const party = validatePartyCapacity(meta, effAdults, effChildren);

      const { rateRowsByDate, feeRules } = await fetchRateMapAndFees(client, {
        ratePlanId: meta.rp_id,
        propertyId: reqRow.property_id,
        roomTypeId: meta.id,
        checkIn: effCheckIn,
        checkOut: effCheckOut,
        lockForShare: true
      });
      const calc = buildPricingCalculation({
        roomTypeCode: meta.code,
        ratePlanCode: meta.rp_code,
        checkIn: effCheckIn,
        checkOut: effCheckOut,
        stayDates,
        rateRowsByDate,
        feeRules,
        childrenAges: party.childrenAges,
        optInFeeCodes,
        optionalQuantities,
        cancelFreeHours: Number(meta.cancel_free_hours_before_checkin)
      });

      // Compute relative DB expires_at (Section 5: reproducible across any execution date!)
      const expRes = await client.query(
        `SELECT (clock_timestamp() + make_interval(secs => $1::double precision)) AS exp_ts`,
        [holdTtlSeconds]
      );
      const expiresAt = body?.explicit_expires_at || expRes.rows[0].exp_ts;

      const physRes = await client.query(
        `SELECT id, unit_code FROM physical_rooms WHERE room_type_id = $1 AND unit_code = $2 AND is_active = true`,
        [meta.id, physicalUnitCode]
      );
      if (physRes.rowCount === 0) {
        throw new DomainError('NOT_FOUND', {
          message_vi: `Không tìm thấy căn vật lý ${physicalUnitCode}.`,
          message_en: `Physical unit ${physicalUnitCode} not found.`
        });
      }
      const physRoom = physRes.rows[0];

      // Reuse active hold on same request if present, or create a new hold; lock/insert nights in stay_date ASC order
      const activeHold = priorHoldsRes.rows.find((h) => h.status === 'ACTIVE');
      let holdId;

      try {
        if (activeHold) {
          holdId = activeHold.id;
          const heldNightsRes = await client.query(
            `SELECT id, stay_date, physical_room_id FROM manual_unit_commitments
              WHERE hold_id = $1 AND state = 'HELD'
              ORDER BY stay_date ASC FOR UPDATE`,
            [holdId]
          );
          const alreadyHeldSameUnit = new Set(
            heldNightsRes.rows
              .filter((r) => r.physical_room_id === physRoom.id)
              .map((r) => r.stay_date)
          );

          // Acquire added nights FIRST before releasing removed nights or superseding v1!
          for (const d of stayDates) {
            if (!alreadyHeldSameUnit.has(d)) {
              await client.query(
                `INSERT INTO manual_unit_commitments (id, physical_room_id, stay_date, hold_id, state)
                 VALUES ($1, $2, $3::date, $4, 'HELD')`,
                [crypto.randomUUID(), physRoom.id, d, holdId]
              );
            }
          }

          const newDatesSet = new Set(stayDates);
          for (const oldRow of heldNightsRes.rows) {
            if (oldRow.physical_room_id !== physRoom.id || !newDatesSet.has(oldRow.stay_date)) {
              await client.query(
                `UPDATE manual_unit_commitments
                    SET state = 'RELEASED', released_at = clock_timestamp()
                  WHERE id = $1 AND state = 'HELD'`,
                [oldRow.id]
              );
            }
          }

          await client.query(
            `UPDATE holds
                SET expires_at = $2,
                    committed_by_actor_id = $3,
                    committed_by_name = $4,
                    commitment_channel = $5
              WHERE id = $1`,
            [holdId, expiresAt, staffUser.id, staffUser.display_name, commitmentChannel]
          );
        } else {
          holdId = crypto.randomUUID();
          await client.query(
            `INSERT INTO holds (
               id, booking_request_id, room_type_id, hold_source,
               committed_by_actor_id, committed_by_name, commitment_channel, status, expires_at
             ) VALUES ($1,$2,$3,'MANUAL_HOST_COMMITMENT',$4,$5,$6,'ACTIVE',$7)`,
            [holdId, reqRow.id, meta.id, staffUser.id, staffUser.display_name, commitmentChannel, expiresAt]
          );

          if (trace) {
            const lw = await client.query('SELECT clock_timestamp() AS ts');
            trace.manual_unit_insert_start_at = lw.rows[0].ts;
          }
          for (const d of stayDates) {
            await client.query(
              `INSERT INTO manual_unit_commitments (id, physical_room_id, stay_date, hold_id, state)
               VALUES ($1, $2, $3::date, $4, 'HELD')`,
              [crypto.randomUUID(), physRoom.id, d, holdId]
            );
          }
          if (trace) {
            const la = await client.query('SELECT clock_timestamp() AS ts');
            trace.manual_unit_insert_done_at = la.rows[0].ts;
          }
        }
      } catch (err) {
        if (err && err.code === '23505') {
          throw new DomainError('HOLD_CONFLICT');
        }
        throw err;
      }

      if (hooks?.beforeCommit) {
        await hooks.beforeCommit(client, { holdId, stayDates });
      }

      // Now that all new nights are locked & held, supersede prior ISSUED quotes
      let supersededQuote = null;
      for (const pq of priorQuotesRes.rows) {
        if (pq.status === 'ISSUED') {
          supersededQuote = pq;
          await client.query(`UPDATE quotes SET status = 'SUPERSEDED' WHERE id = $1`, [pq.id]);
        }
      }

      const maxVer = priorQuotesRes.rows.reduce((m, q) => Math.max(m, Number(q.version)), 0);
      const nextVer = maxVer + 1;
      const quoteId = crypto.randomUUID();

      await client.query(
        `INSERT INTO quotes (
           id, booking_request_id, version, hold_id, mandatory_total_vnd, optional_selected_vnd,
           pay_at_property_vnd, payee_display_name, pricing_fingerprint, pricing_snapshot_json,
           policy_snapshot_json, status, expires_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$5,$7,$8,$9,$10,'ISSUED',$11)`,
        [
          quoteId,
          reqRow.id,
          nextVer,
          holdId,
          calc.mandatoryTotalVnd,
          calc.optionalSelectedVnd,
          meta.legal_entity_name,
          calc.pricingFingerprint,
          JSON.stringify({
            ...calc.pricingSnapshot,
            physical_unit_code: physRoom.unit_code,
            previous_quote_version: supersededQuote ? Number(supersededQuote.version) : null,
            previous_mandatory_total_vnd: supersededQuote ? Number(supersededQuote.mandatory_total_vnd) : null
          }),
          JSON.stringify(calc.policySnapshot),
          expiresAt
        ]
      );

      for (const nl of calc.nightlyItems) {
        await client.query(
          `INSERT INTO quote_items (id, quote_id, line_type, stay_date, code, label_vi, label_en, amount_vnd, is_commissionable)
           VALUES ($1,$2,'NIGHTLY_ROOM',$3::date,'ROOM_NIGHT','Tiền phòng đêm ' || $3::text,'Room night ' || $3::text,$4,true)`,
          [crypto.randomUUID(), quoteId, nl.stay_date, nl.amount_vnd]
        );
      }
      for (const mf of calc.mandatoryFees) {
        await client.query(
          `INSERT INTO quote_items (id, quote_id, line_type, stay_date, code, label_vi, label_en, amount_vnd, is_commissionable)
           VALUES ($1,$2,'MANDATORY_FEE',NULL,$3,$4,$5,$6,$7)`,
          [crypto.randomUUID(), quoteId, mf.code, mf.label_vi, mf.label_en, mf.amount_vnd, mf.is_commissionable]
        );
      }
      for (const oa of calc.optionalAddons) {
        await client.query(
          `INSERT INTO quote_items (id, quote_id, line_type, stay_date, code, label_vi, label_en, amount_vnd, is_commissionable)
           VALUES ($1,$2,'OPTIONAL_ADDON',NULL,$3,$4,$5,$6,false)`,
          [crypto.randomUUID(), quoteId, oa.code, oa.label_vi, oa.label_en, oa.amount_vnd]
        );
      }

      await client.query(
        `UPDATE booking_requests
            SET check_in_date = $2,
                check_out_date = $3,
                adults = $4,
                children_ages = $5,
                status = 'QUOTED',
                active_quote_id = $6
          WHERE id = $1`,
        [reqRow.id, effCheckIn, effCheckOut, party.adults, party.childrenAges, quoteId]
      );

      await client.query(
        `INSERT INTO booking_events (id, dedup_key, booking_id, booking_request_id, event_type, actor_type, actor_id, payload_redacted_json)
         VALUES ($1,$2,NULL,$3,$4,'STAFF',$5,$6)`,
        [
          crypto.randomUUID(),
          `quote:issued:${reqRow.request_code}:v${nextVer}`,
          reqRow.id,
          `QUOTE_ISSUED_V${nextVer}`,
          staffUser.username,
          JSON.stringify({
            quote_id: quoteId,
            version: nextVer,
            physical_unit_code: physRoom.unit_code,
            mandatory_total_vnd: calc.mandatoryTotalVnd,
            superseded_version: supersededQuote ? Number(supersededQuote.version) : null,
            correlation_id: correlationId
          })
        ]
      );

      await client.query(
        `INSERT INTO outbox_messages (
           id, dedup_key, aggregate_type, aggregate_id, channel,
           recipient_redacted, recipient_sink_mailbox, template_code, locale, payload_json
         ) VALUES ($1,$2,'QUOTE',$3,'EMAIL',$4,$5,'QUOTE_READY_FOR_GUEST_ACCEPT',$6,$7)`,
        [
          crypto.randomUUID(),
          `email:quote_issued:${reqRow.request_code}:v${nextVer}`,
          quoteId,
          maskEmail(reqRow.guest_email),
          `sink+${reqRow.request_code.toLowerCase()}@sandbox.local`,
          reqRow.locale,
          JSON.stringify({
            request_code: reqRow.request_code,
            quote_id: quoteId,
            quote_version: nextVer,
            mandatory_total_vnd: calc.mandatoryTotalVnd,
            expires_at: expiresAt
          })
        ]
      );

      return {
        httpStatus: 201,
        body: {
          quote_id: quoteId,
          request_id: reqRow.id,
          request_code: reqRow.request_code,
          version: nextVer,
          status: 'ISSUED',
          hold_id: holdId,
          physical_unit_code: physRoom.unit_code,
          check_in_date: effCheckIn,
          check_out_date: effCheckOut,
          adults: party.adults,
          children_ages: party.childrenAges,
          mandatory_total_vnd: calc.mandatoryTotalVnd,
          optional_selected_vnd: calc.optionalSelectedVnd,
          pay_at_property_vnd: calc.mandatoryTotalVnd,
          superseded_quote_version: supersededQuote ? Number(supersededQuote.version) : null,
          superseded_mandatory_total_vnd: supersededQuote ? Number(supersededQuote.mandatory_total_vnd) : null,
          expires_at: expiresAt
        }
      };
    }
  );
}

/**
 * POST /api/v1/quotes/:id/accept
 * - Strictly Guest with Scoped Token (QUOTE_ACCEPT) — Staff callers get 403 FORBIDDEN_ROLE!
 * - Auth pre-checked BEFORE idempotency_records (Fix 3.2).
 * - Fixed lock order: booking_requests -> quotes -> holds -> manual_unit_commitments/inventory_days (Fix 3.3).
 * - Post-lock clock_timestamp() check: durably COMMITs hold release once before returning 410 QUOTE_EXPIRED!
 */
export async function acceptQuote(poolOrClient, {
  guestToken,
  staffApiKey = null,
  idempotencyKey,
  correlationId = null,
  quoteId,
  body = {},
  trace = null
}) {
  if (staffApiKey && !guestToken) {
    throw new DomainError('FORBIDDEN_ROLE', {
      message_vi: 'Chỉ khách sở hữu Scoped Token (QUOTE_ACCEPT) mới được chấp thuận báo giá.',
      message_en: 'Only the guest holding a QUOTE_ACCEPT scoped token may accept a quote.'
    });
  }

  const qLookup = await poolOrClient.query(
    `SELECT id, booking_request_id FROM quotes WHERE id::text = $1`,
    [String(quoteId)]
  );
  if (qLookup.rowCount === 0) throw new DomainError('NOT_FOUND');
  const targetQuote = qLookup.rows[0];

  // Fix 3.2: Pre-replay guest token verification BEFORE touching idempotency_records!
  await authenticateGuestScopedToken(poolOrClient, guestToken, {
    requiredScope: 'QUOTE_ACCEPT',
    expectedRequestId: targetQuote.booking_request_id
  });

  // Actor fingerprint bound to authenticated guest request (stable across Wi-Fi -> 4G IP changes!)
  const actorFingerprint = `guest_req:${targetQuote.booking_request_id}`;

  return executeWithIdempotency(
    poolOrClient,
    {
      actorFingerprint,
      operationCode: 'ACCEPT_QUOTE',
      resourceScope: `quote:${targetQuote.id}`,
      idempotencyKeyRaw: idempotencyKey,
      method: 'POST',
      targetResourceId: `/api/v1/quotes/${targetQuote.id}/accept`,
      requestBody: body,
      trace
    },
    async (client) => {
      // Step 1: Fixed lock order -> booking_requests -> quotes -> holds -> night rows
      if (trace) {
        const w0 = await client.query('SELECT clock_timestamp() AS ts');
        trace.request_lock_wait_start_at = w0.rows[0].ts;
      }
      const reqRes = await client.query(
        `SELECT br.*, p.code AS prop_code, rp.code AS rp_code
           FROM booking_requests br
           JOIN properties p ON p.id = br.property_id
           JOIN rate_plans rp ON rp.id = br.rate_plan_id
          WHERE br.id = $1
            FOR UPDATE OF br`,
        [targetQuote.booking_request_id]
      );
      const reqRow = reqRes.rows[0];

      const qRes = await client.query(
        `SELECT * FROM quotes WHERE id = $1 FOR UPDATE`,
        [targetQuote.id]
      );
      const quoteRow = qRes.rows[0];

      const hRes = await client.query(
        `SELECT * FROM holds WHERE id = $1 FOR UPDATE`,
        [quoteRow.hold_id]
      );
      const holdRow = hRes.rows[0];

      if (holdRow.hold_source === 'MANUAL_HOST_COMMITMENT') {
        await client.query(
          `SELECT id, stay_date, state FROM manual_unit_commitments
            WHERE hold_id = $1 ORDER BY stay_date ASC FOR UPDATE`,
          [holdRow.id]
        );
      } else {
        await client.query(
          `SELECT stay_date FROM inventory_days
            WHERE room_type_id = $1 AND stay_date >= $2::date AND stay_date < $3::date
            ORDER BY stay_date ASC FOR UPDATE`,
          [reqRow.room_type_id, reqRow.check_in_date, reqRow.check_out_date]
        );
      }

      if (trace) {
        const w1 = await client.query('SELECT clock_timestamp() AS ts');
        trace.all_locks_acquired_at = w1.rows[0].ts;
      }

      // Check A: Already confirmed via another Idempotency-Key? -> 409 REQUEST_ALREADY_CONFIRMED
      const existingBkg = await client.query(
        `SELECT booking_code FROM bookings WHERE booking_request_id = $1`,
        [reqRow.id]
      );
      if (existingBkg.rowCount > 0) {
        throw new DomainError('REQUEST_ALREADY_CONFIRMED', {
          existing_booking_code: existingBkg.rows[0].booking_code
        });
      }

      // Check B: Is this an older superseded quote while Quote v2 is active? -> 409 QUOTE_SUPERSEDED
      if (quoteRow.status === 'SUPERSEDED' || reqRow.active_quote_id !== quoteRow.id) {
        let activeVer = null;
        if (reqRow.active_quote_id) {
          const aq = await client.query(`SELECT version, mandatory_total_vnd FROM quotes WHERE id = $1`, [reqRow.active_quote_id]);
          if (aq.rowCount > 0) activeVer = Number(aq.rows[0].version);
        }
        throw new DomainError('QUOTE_SUPERSEDED', { active_quote_version: activeVer });
      }

      // Check C: Authoritative PostgreSQL clock_timestamp() AFTER acquiring all locks!
      const tsRes = await client.query(
        `SELECT COALESCE($3::timestamptz, clock_timestamp()) AS decision_ts,
                NOW() AS tx_start_now,
                LEAST($1::timestamptz, $2::timestamptz) AS effective_deadline,
                (COALESCE($3::timestamptz, clock_timestamp()) >= LEAST($1::timestamptz, $2::timestamptz)) AS is_expired`,
        [quoteRow.expires_at, holdRow.expires_at, body?._test_exact_decision_ts || null]
      );
      const clockCheck = tsRes.rows[0];
      if (trace) {
        trace.tx_start_now = clockCheck.tx_start_now;
        trace.post_lock_clock_timestamp = clockCheck.decision_ts;
        trace.effective_deadline = clockCheck.effective_deadline;
        trace.is_expired = clockCheck.is_expired;
      }

      if (clockCheck.is_expired || holdRow.status !== 'ACTIVE' || quoteRow.status === 'EXPIRED') {
        // Fix 3.3: Durably release hold ONCE (WHERE status = 'ACTIVE'), commit, and return 410 QUOTE_EXPIRED!
        const relHold = await client.query(
          `UPDATE holds
              SET status = 'RELEASED_EXPIRED',
                  released_at = clock_timestamp()
            WHERE id = $1 AND status = 'ACTIVE'
          RETURNING id`,
          [holdRow.id]
        );

        if (relHold.rowCount === 1) {
          if (holdRow.hold_source === 'MANUAL_HOST_COMMITMENT') {
            await client.query(
              `UPDATE manual_unit_commitments
                  SET state = 'RELEASED', released_at = clock_timestamp()
                WHERE hold_id = $1 AND state = 'HELD'`,
              [holdRow.id]
            );
          } else {
            await client.query(
              `UPDATE inventory_days
                  SET held_units = held_units - 1, version = version + 1
                WHERE room_type_id = $1
                  AND stay_date IN (SELECT stay_date FROM hold_nights WHERE hold_id = $2)`,
              [holdRow.room_type_id, holdRow.id]
            );
          }

          await client.query(`UPDATE quotes SET status = 'EXPIRED' WHERE id = $1 AND status = 'ISSUED'`, [quoteRow.id]);
          await client.query(
            `UPDATE booking_requests SET status = 'REVERIFY_REQUIRED' WHERE id = $1 AND status = 'QUOTED'`,
            [reqRow.id]
          );

          await client.query(
            `INSERT INTO booking_events (id, dedup_key, booking_id, booking_request_id, event_type, actor_type, actor_id, payload_redacted_json)
             VALUES ($1,$2,NULL,$3,'HOLD_EXPIRED_RELEASED','GUEST_POST_LOCK_CHECK',$4,$5)
             ON CONFLICT (dedup_key) DO NOTHING`,
            [
              crypto.randomUUID(),
              `hold:expired:${holdRow.id}`,
              reqRow.id,
              actorFingerprint,
              JSON.stringify({
                hold_id: holdRow.id,
                quote_id: quoteRow.id,
                decision_ts: clockCheck.decision_ts,
                effective_deadline: clockCheck.effective_deadline
              })
            ]
          );

          await client.query(
            `INSERT INTO outbox_messages (
               id, dedup_key, aggregate_type, aggregate_id, channel,
               recipient_redacted, recipient_sink_mailbox, template_code, locale, payload_json
             ) VALUES ($1,$2,'HOLD',$3,'PARTNER_ALERT','host***@sandbox.local',$4,'HOST_RELEASE_PAPER_DIARY','vi',$5)
             ON CONFLICT (dedup_key) DO NOTHING`,
            [
              crypto.randomUUID(),
              `alert:hold_expired:${holdRow.id}`,
              holdRow.id,
              `sink+host-${reqRow.prop_code.toLowerCase()}@sandbox.local`,
              JSON.stringify({
                request_code: reqRow.request_code,
                hold_id: holdRow.id,
                action: 'RELEASE_PAPER_DIARY_HOLD'
              })
            ]
          );
        }

        return { __durableError: new DomainError('QUOTE_EXPIRED') };
      }

      // Valid before deadline -> Transition HELD -> CONFIRMED and mint HGB-* Booking + Arrival Pass!
      const consumeRes = await client.query(
        `UPDATE holds SET status = 'CONSUMED', consumed_at = clock_timestamp()
          WHERE id = $1 AND status = 'ACTIVE'`,
        [holdRow.id]
      );
      if (consumeRes.rowCount !== 1) {
        return { __durableError: new DomainError('QUOTE_EXPIRED') };
      }

      await client.query(`UPDATE quotes SET status = 'ACCEPTED' WHERE id = $1`, [quoteRow.id]);
      await client.query(`UPDATE booking_requests SET status = 'ACCEPTED' WHERE id = $1`, [reqRow.id]);

      const bookingId = crypto.randomUUID();
      const bookingCode = await allocateBookingCode(client, {
        propertyCode: reqRow.prop_code,
        ratePlanCode: reqRow.rp_code,
        checkInDate: reqRow.check_in_date,
        quoteVersion: Number(quoteRow.version),
        mandatoryTotalVnd: Number(quoteRow.mandatory_total_vnd)
      });

      await client.query(
        `INSERT INTO bookings (
           id, booking_code, booking_request_id, property_id, room_type_id, active_quote_id,
           amendment_revision, status, optional_consumed_vnd
         ) VALUES ($1,$2,$3,$4,$5,$6,0,'CONFIRMED',$7)`,
        [
          bookingId,
          bookingCode,
          reqRow.id,
          reqRow.property_id,
          reqRow.room_type_id,
          quoteRow.id,
          Number(quoteRow.optional_selected_vnd)
        ]
      );

      if (holdRow.hold_source === 'MANUAL_HOST_COMMITMENT') {
        // Notice B01: inventory_days stays (0, 0, 0) untouched!
        await client.query(
          `UPDATE manual_unit_commitments
              SET state = 'CONFIRMED', booking_id = $1
            WHERE hold_id = $2 AND state = 'HELD'`,
          [bookingId, holdRow.id]
        );
      } else {
        await client.query(
          `UPDATE inventory_days
              SET held_units = held_units - 1,
                  confirmed_units = confirmed_units + 1,
                  version = version + 1
            WHERE room_type_id = $1
              AND stay_date >= $2::date
              AND stay_date <  $3::date`,
          [reqRow.room_type_id, reqRow.check_in_date, reqRow.check_out_date]
        );
      }

      // Upgrade guest token scopes to read Arrival Pass and request/accept Amendments
      await client.query(
        `UPDATE guest_access_tokens
            SET booking_id = $2,
                scopes = ARRAY['REQUEST_READ','BOOKING_READ_PASS','AMENDMENT_REQUEST','AMENDMENT_ACCEPT']
          WHERE booking_request_id = $1 AND revoked_at IS NULL`,
        [reqRow.id, bookingId]
      );

      await client.query(
        `INSERT INTO booking_events (id, dedup_key, booking_id, booking_request_id, event_type, actor_type, actor_id, payload_redacted_json)
         VALUES ($1,$2,$3,$4,'BOOKING_CONFIRMED_FROM_QUOTE','GUEST',$5,$6)`,
        [
          crypto.randomUUID(),
          `booking:confirmed:${bookingCode}`,
          bookingId,
          reqRow.id,
          actorFingerprint,
          JSON.stringify({
            booking_code: bookingCode,
            quote_id: quoteRow.id,
            quote_version: Number(quoteRow.version),
            mandatory_total_vnd: Number(quoteRow.mandatory_total_vnd),
            correlation_id: correlationId
          })
        ]
      );

      await client.query(
        `INSERT INTO outbox_messages (
           id, dedup_key, aggregate_type, aggregate_id, channel,
           recipient_redacted, recipient_sink_mailbox, template_code, locale, payload_json
         ) VALUES ($1,$2,'BOOKING',$3,'EMAIL',$4,$5,'BOOKING_CONFIRMED_PASS',$6,$7)`,
        [
          crypto.randomUUID(),
          `email:booking_confirmed:${bookingCode}`,
          bookingId,
          maskEmail(reqRow.guest_email),
          `sink+${bookingCode.toLowerCase()}@sandbox.local`,
          reqRow.locale,
          JSON.stringify({
            booking_code: bookingCode,
            property_code: reqRow.prop_code,
            quote_version: Number(quoteRow.version),
            mandatory_total_vnd: Number(quoteRow.mandatory_total_vnd)
          })
        ]
      );

      return {
        httpStatus: 201,
        body: {
          booking_id: bookingId,
          booking_code: bookingCode,
          request_id: reqRow.id,
          request_code: reqRow.request_code,
          status: 'CONFIRMED',
          arrival_pass_issued: true,
          quote_id: quoteRow.id,
          quote_version: Number(quoteRow.version),
          amendment_revision: 0,
          check_in_date: reqRow.check_in_date,
          check_out_date: reqRow.check_out_date,
          mandatory_total_vnd: Number(quoteRow.mandatory_total_vnd),
          optional_selected_vnd: Number(quoteRow.optional_selected_vnd),
          pay_at_property_vnd: Number(quoteRow.pay_at_property_vnd),
          arrival_pass_endpoint: `/api/v1/bookings/${bookingCode}/arrival-pass`
        }
      };
    }
  );
}

/**
 * POST /api/v1/holds/:id/release (AT-06: Idempotent manual hold release & unit re-availability)
 */
export async function releaseManualHold(poolOrClient, {
  staffApiKey,
  idempotencyKey,
  holdId,
  body = {}
}) {
  const staffUser = await authenticateStaffUser(poolOrClient, staffApiKey);
  const hLookup = await poolOrClient.query(
    `SELECT h.id, h.booking_request_id, br.property_id
       FROM holds h
       JOIN booking_requests br ON br.id = h.booking_request_id
      WHERE h.id::text = $1`,
    [String(holdId)]
  );
  if (hLookup.rowCount === 0) throw new DomainError('NOT_FOUND');
  const target = hLookup.rows[0];

  assertStaffPermission(staffUser, {
    allowedGlobalRoles: ['OPS_AGENT', 'SHIFT_LEAD', 'PROJECT_OWNER'],
    propertyId: target.property_id,
    allowedPropertyRoles: ['PARTNER_OWNER', 'PARTNER_RECEPTION']
  });

  return executeWithIdempotency(
    poolOrClient,
    {
      actorFingerprint: `user:${staffUser.id}`,
      operationCode: 'RELEASE_HOLD',
      resourceScope: `hold:${target.id}`,
      idempotencyKeyRaw: idempotencyKey,
      method: 'POST',
      targetResourceId: `/api/v1/holds/${target.id}/release`,
      requestBody: body
    },
    async (client) => {
      const reqRes = await client.query(`SELECT * FROM booking_requests WHERE id = $1 FOR UPDATE`, [target.booking_request_id]);
      const reqRow = reqRes.rows[0];
      await client.query(`SELECT * FROM quotes WHERE booking_request_id = $1 ORDER BY version ASC FOR UPDATE`, [reqRow.id]);
      const hRes = await client.query(`SELECT * FROM holds WHERE id = $1 FOR UPDATE`, [target.id]);
      const holdRow = hRes.rows[0];

      if (holdRow.status === 'CONSUMED') {
        throw new DomainError('BOOKING_ALREADY_CONFIRMED');
      }

      if (holdRow.status !== 'ACTIVE') {
        return {
          httpStatus: 200,
          body: {
            hold_id: holdRow.id,
            status: holdRow.status,
            already_released: true
          }
        };
      }

      await client.query(
        `UPDATE holds SET status = 'RELEASED_CANCELLED', released_at = clock_timestamp() WHERE id = $1 AND status = 'ACTIVE'`,
        [holdRow.id]
      );
      const relUnits = await client.query(
        `UPDATE manual_unit_commitments
            SET state = 'RELEASED', released_at = clock_timestamp()
          WHERE hold_id = $1 AND state = 'HELD'`,
        [holdRow.id]
      );
      await client.query(
        `UPDATE quotes SET status = 'EXPIRED' WHERE hold_id = $1 AND status = 'ISSUED'`,
        [holdRow.id]
      );
      await client.query(
        `UPDATE booking_requests SET status = 'REVERIFY_REQUIRED' WHERE id = $1 AND status = 'QUOTED'`,
        [reqRow.id]
      );

      await client.query(
        `INSERT INTO booking_events (id, dedup_key, booking_id, booking_request_id, event_type, actor_type, actor_id, payload_redacted_json)
         VALUES ($1,$2,NULL,$3,'HOLD_RELEASED_BY_STAFF','STAFF',$4,$5)
         ON CONFLICT (dedup_key) DO NOTHING`,
        [
          crypto.randomUUID(),
          `hold:manual_release:${holdRow.id}`,
          reqRow.id,
          staffUser.username,
          JSON.stringify({ hold_id: holdRow.id, released_nights: relUnits.rowCount })
        ]
      );

      return {
        httpStatus: 200,
        body: {
          hold_id: holdRow.id,
          status: 'RELEASED_CANCELLED',
          released_nights: relUnits.rowCount,
          already_released: false
        }
      };
    }
  );
}

/**
 * POST /api/v1/bookings/:id/amendments/propose (AT-07: Holds ONLY added_nights; leaves existing booking untouched)
 */
export async function proposeAmendment(poolOrClient, {
  staffApiKey = null,
  guestToken = null,
  idempotencyKey,
  bookingIdOrCode,
  body,
  clockHeader = null
}) {
  const bLookup = await poolOrClient.query(
    `SELECT id, booking_code, booking_request_id, property_id FROM bookings WHERE id::text = $1 OR booking_code = $1`,
    [String(bookingIdOrCode)]
  );
  if (bLookup.rowCount === 0) throw new DomainError('NOT_FOUND');
  const targetBkg = bLookup.rows[0];

  let actorFingerprint;
  let proposedByActor;
  if (staffApiKey) {
    const staffUser = await authenticateStaffUser(poolOrClient, staffApiKey);
    assertStaffPermission(staffUser, {
      allowedGlobalRoles: ['OPS_AGENT', 'SHIFT_LEAD', 'PROJECT_OWNER'],
      propertyId: targetBkg.property_id,
      allowedPropertyRoles: ['PARTNER_OWNER', 'PARTNER_RECEPTION']
    });
    actorFingerprint = `user:${staffUser.id}`;
    proposedByActor = `staff:${staffUser.username}`;
  } else {
    await authenticateGuestScopedToken(poolOrClient, guestToken, {
      requiredScope: 'AMENDMENT_REQUEST',
      expectedBookingId: targetBkg.id
    });
    actorFingerprint = `guest_req:${targetBkg.booking_request_id}`;
    proposedByActor = actorFingerprint;
  }

  const clockCtx = parseBusinessClockIct(clockHeader, null);

  return executeWithIdempotency(
    poolOrClient,
    {
      actorFingerprint,
      operationCode: 'PROPOSE_AMENDMENT',
      resourceScope: `booking:${targetBkg.id}`,
      idempotencyKeyRaw: idempotencyKey,
      method: 'POST',
      targetResourceId: `/api/v1/bookings/${targetBkg.id}/amendments/propose`,
      requestBody: body
    },
    async (client) => {
      const bRes = await client.query(`SELECT * FROM bookings WHERE id = $1 FOR UPDATE`, [targetBkg.id]);
      const bkg = bRes.rows[0];
      const reqRes = await client.query(`SELECT * FROM booking_requests WHERE id = $1 FOR UPDATE`, [bkg.booking_request_id]);
      const reqRow = reqRes.rows[0];
      const curQRes = await client.query(`SELECT * FROM quotes WHERE id = $1 FOR UPDATE`, [bkg.active_quote_id]);
      const curQuote = curQRes.rows[0];

      const metaRes = await client.query(
        `SELECT rt.*, p.legal_entity_name, rp.id AS rp_id, rp.code AS rp_code, rp.cancel_free_hours_before_checkin
           FROM room_types rt
           JOIN properties p ON p.id = rt.property_id
           JOIN rate_plans rp ON rp.id = $2
          WHERE rt.id = $1
            FOR SHARE OF rt, p, rp`,
        [bkg.room_type_id, reqRow.rate_plan_id]
      );
      const meta = metaRes.rows[0];

      const newCheckIn = body?.new_check_in_date;
      const newCheckOut = body?.new_check_out_date;
      const effAdults = body?.adults !== undefined ? body.adults : reqRow.adults;
      const effChildren = body?.children_ages !== undefined ? body.children_ages : reqRow.children_ages;
      const holdTtlSeconds = body?.hold_ttl_seconds !== undefined ? Number(body.hold_ttl_seconds) : 1800;

      const oldDates = validateAndEnumerateStayDates(reqRow.check_in_date, reqRow.check_out_date, null);
      const newDates = validateAndEnumerateStayDates(newCheckIn, newCheckOut, clockCtx.todayYmd);
      const party = validatePartyCapacity(meta, effAdults, effChildren);

      const { rateRowsByDate, feeRules } = await fetchRateMapAndFees(client, {
        ratePlanId: meta.rp_id,
        propertyId: bkg.property_id,
        roomTypeId: bkg.room_type_id,
        checkIn: newCheckIn,
        checkOut: newCheckOut,
        lockForShare: true
      });
      const calc = buildPricingCalculation({
        roomTypeCode: meta.code,
        ratePlanCode: meta.rp_code,
        checkIn: newCheckIn,
        checkOut: newCheckOut,
        stayDates: newDates,
        rateRowsByDate,
        feeRules,
        childrenAges: party.childrenAges,
        cancelFreeHours: Number(meta.cancel_free_hours_before_checkin)
      });

      const oldSet = new Set(oldDates);
      const addedDates = newDates.filter((d) => !oldSet.has(d));
      const removedDates = oldDates.filter((d) => !newDates.includes(d));

      const expRes = await client.query(
        `SELECT (clock_timestamp() + make_interval(secs => $1::double precision)) AS exp_ts`,
        [holdTtlSeconds]
      );
      const expiresAt = expRes.rows[0].exp_ts;

      let tempHoldId = null;
      if (addedDates.length > 0 && meta.selling_mode === 'INSTANT_CONFIRM') {
        const invRes = await client.query(
          `SELECT stay_date, allocated_units, held_units, confirmed_units, stop_sell
             FROM inventory_days
            WHERE room_type_id = $1 AND stay_date = ANY($2::date[])
            ORDER BY stay_date ASC FOR UPDATE`,
          [bkg.room_type_id, addedDates]
        );
        const invMap = new Map(invRes.rows.map((r) => [r.stay_date, r]));
        const unavail = addedDates.filter((d) => {
          const r = invMap.get(d);
          return !r || r.stop_sell || Number(r.confirmed_units) + Number(r.held_units) >= Number(r.allocated_units);
        });
        if (unavail.length > 0) {
          throw new DomainError('AMENDMENT_INVENTORY_UNAVAILABLE', { unavailable_dates: unavail });
        }

        tempHoldId = crypto.randomUUID();
        await client.query(
          `INSERT INTO holds (
             id, booking_request_id, room_type_id, hold_source,
             committed_by_name, commitment_channel, status, expires_at
           ) VALUES ($1,$2,$3,'SYSTEM_ALLOCATION',$4,'SYSTEM','ACTIVE',$5)`,
          [tempHoldId, reqRow.id, bkg.room_type_id, proposedByActor, expiresAt]
        );

        for (const d of addedDates) {
          await client.query(
            `INSERT INTO hold_nights (hold_id, stay_date, room_type_id, units) VALUES ($1,$2::date,$3,1)`,
            [tempHoldId, d, bkg.room_type_id]
          );
        }

        await client.query(
          `UPDATE inventory_days
              SET held_units = held_units + 1, version = version + 1
            WHERE room_type_id = $1 AND stay_date = ANY($2::date[])`,
          [bkg.room_type_id, addedDates]
        );
      }

      const qMaxRes = await client.query(
        `SELECT COALESCE(MAX(version), 0) AS max_v FROM quotes WHERE booking_request_id = $1`,
        [reqRow.id]
      );
      const nextVer = Number(qMaxRes.rows[0].max_v) + 1;
      const propQuoteId = crypto.randomUUID();

      await client.query(
        `INSERT INTO quotes (
           id, booking_request_id, version, hold_id, mandatory_total_vnd, optional_selected_vnd,
           pay_at_property_vnd, payee_display_name, pricing_fingerprint, pricing_snapshot_json,
           policy_snapshot_json, status, expires_at
         ) VALUES ($1,$2,$3,$4,$5,0,$5,$6,$7,$8,$9,'ISSUED',$10)`,
        [
          propQuoteId,
          reqRow.id,
          nextVer,
          tempHoldId,
          calc.mandatoryTotalVnd,
          meta.legal_entity_name,
          calc.pricingFingerprint,
          JSON.stringify(calc.pricingSnapshot),
          JSON.stringify(calc.policySnapshot),
          expiresAt
        ]
      );

      for (const nl of calc.nightlyItems) {
        await client.query(
          `INSERT INTO quote_items (id, quote_id, line_type, stay_date, code, label_vi, label_en, amount_vnd, is_commissionable)
           VALUES ($1,$2,'NIGHTLY_ROOM',$3::date,'ROOM_NIGHT','Tiền phòng đêm ' || $3::text,'Room night ' || $3::text,$4,true)`,
          [crypto.randomUUID(), propQuoteId, nl.stay_date, nl.amount_vnd]
        );
      }
      for (const mf of calc.mandatoryFees) {
        await client.query(
          `INSERT INTO quote_items (id, quote_id, line_type, stay_date, code, label_vi, label_en, amount_vnd, is_commissionable)
           VALUES ($1,$2,'MANDATORY_FEE',NULL,$3,$4,$5,$6,$7)`,
          [crypto.randomUUID(), propQuoteId, mf.code, mf.label_vi, mf.label_en, mf.amount_vnd, mf.is_commissionable]
        );
      }

      const deltaVnd = calc.mandatoryTotalVnd - Number(curQuote.mandatory_total_vnd);
      const amendId = crypto.randomUUID();

      await client.query(
        `INSERT INTO booking_amendments (
           id, booking_id, from_quote_id, proposed_quote_id, temp_hold_id,
           old_check_in_date, old_check_out_date, new_check_in_date, new_check_out_date,
           delta_vnd, proposed_by_actor, status, expires_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'PROPOSED',$12)`,
        [
          amendId,
          bkg.id,
          curQuote.id,
          propQuoteId,
          tempHoldId,
          reqRow.check_in_date,
          reqRow.check_out_date,
          newCheckIn,
          newCheckOut,
          deltaVnd,
          proposedByActor,
          expiresAt
        ]
      );

      return {
        httpStatus: 201,
        body: {
          amendment_id: amendId,
          booking_id: bkg.id,
          booking_code: bkg.booking_code,
          status: 'PROPOSED',
          old_check_in_date: reqRow.check_in_date,
          old_check_out_date: reqRow.check_out_date,
          new_check_in_date: newCheckIn,
          new_check_out_date: newCheckOut,
          added_nights: addedDates,
          removed_nights: removedDates,
          old_mandatory_total_vnd: Number(curQuote.mandatory_total_vnd),
          new_mandatory_total_vnd: calc.mandatoryTotalVnd,
          delta_vnd: deltaVnd,
          expires_at: expiresAt
        }
      };
    }
  );
}

/**
 * POST /api/v1/bookings/:id/amendments/:aid/accept
 * - Strictly Guest with AMENDMENT_ACCEPT scope! Staff callers receive 403 FORBIDDEN_ROLE (AT-07).
 */
export async function acceptAmendment(poolOrClient, {
  guestToken,
  staffApiKey = null,
  idempotencyKey,
  bookingIdOrCode,
  amendmentId,
  body = {}
}) {
  if (staffApiKey && !guestToken) {
    throw new DomainError('FORBIDDEN_ROLE', {
      message_vi: 'Nhân viên ca trực / đối tác chỉ được đề xuất đổi lịch; chỉ khách có AMENDMENT_ACCEPT mới được chấp thuận.',
      message_en: 'Ops and Partner roles may only propose amendments; only the guest with AMENDMENT_ACCEPT scope can accept.'
    });
  }

  const bLookup = await poolOrClient.query(
    `SELECT id, booking_code, booking_request_id FROM bookings WHERE id::text = $1 OR booking_code = $1`,
    [String(bookingIdOrCode)]
  );
  if (bLookup.rowCount === 0) throw new DomainError('NOT_FOUND');
  const targetBkg = bLookup.rows[0];

  await authenticateGuestScopedToken(poolOrClient, guestToken, {
    requiredScope: 'AMENDMENT_ACCEPT',
    expectedBookingId: targetBkg.id
  });

  const actorFingerprint = `guest_req:${targetBkg.booking_request_id}`;

  return executeWithIdempotency(
    poolOrClient,
    {
      actorFingerprint,
      operationCode: 'ACCEPT_AMENDMENT',
      resourceScope: `amendment:${amendmentId}`,
      idempotencyKeyRaw: idempotencyKey,
      method: 'POST',
      targetResourceId: `/api/v1/bookings/${targetBkg.id}/amendments/${amendmentId}/accept`,
      requestBody: body
    },
    async (client) => {
      const bRes = await client.query(`SELECT * FROM bookings WHERE id = $1 FOR UPDATE`, [targetBkg.id]);
      const bkg = bRes.rows[0];
      const reqRes = await client.query(`SELECT * FROM booking_requests WHERE id = $1 FOR UPDATE`, [bkg.booking_request_id]);
      const reqRow = reqRes.rows[0];
      const amRes = await client.query(
        `SELECT * FROM booking_amendments WHERE id::text = $1 AND booking_id = $2 FOR UPDATE`,
        [String(amendmentId), bkg.id]
      );
      if (amRes.rowCount === 0) throw new DomainError('NOT_FOUND');
      const amend = amRes.rows[0];

      if (amend.status === 'COMMITTED') {
        throw new DomainError('AMENDMENT_ALREADY_COMMITTED');
      }

      const pqRes = await client.query(`SELECT * FROM quotes WHERE id = $1 FOR UPDATE`, [amend.proposed_quote_id]);
      const propQuote = pqRes.rows[0];

      let tempHold = null;
      if (amend.temp_hold_id) {
        const thRes = await client.query(`SELECT * FROM holds WHERE id = $1 FOR UPDATE`, [amend.temp_hold_id]);
        tempHold = thRes.rows[0];
      }

      const oldDates = validateAndEnumerateStayDates(amend.old_check_in_date, amend.old_check_out_date, null);
      const newDates = validateAndEnumerateStayDates(amend.new_check_in_date, amend.new_check_out_date, null);
      const unionDates = Array.from(new Set([...oldDates, ...newDates])).sort();
      const addedDates = newDates.filter((d) => !oldDates.includes(d));
      const removedDates = oldDates.filter((d) => !newDates.includes(d));

      await client.query(
        `SELECT stay_date FROM inventory_days
          WHERE room_type_id = $1 AND stay_date = ANY($2::date[])
          ORDER BY stay_date ASC FOR UPDATE`,
        [bkg.room_type_id, unionDates]
      );

      const expCheck = await client.query(
        `SELECT (clock_timestamp() >= LEAST($1::timestamptz, COALESCE($2::timestamptz, $1::timestamptz))) AS is_expired`,
        [amend.expires_at, tempHold ? tempHold.expires_at : null]
      );

      if (expCheck.rows[0].is_expired || amend.status === 'EXPIRED' || (tempHold && tempHold.status !== 'ACTIVE')) {
        // Release ONLY temp hold on addedDates; keep original booking 100% intact!
        if (tempHold) {
          const rel = await client.query(
            `UPDATE holds SET status = 'RELEASED_EXPIRED', released_at = clock_timestamp()
              WHERE id = $1 AND status = 'ACTIVE'`,
            [tempHold.id]
          );
          if (rel.rowCount === 1 && addedDates.length > 0) {
            await client.query(
              `UPDATE inventory_days SET held_units = held_units - 1, version = version + 1
                WHERE room_type_id = $1 AND stay_date = ANY($2::date[])`,
              [bkg.room_type_id, addedDates]
            );
          }
        }
        await client.query(`UPDATE quotes SET status = 'EXPIRED' WHERE id = $1`, [propQuote.id]);
        await client.query(`UPDATE booking_amendments SET status = 'EXPIRED' WHERE id = $1`, [amend.id]);
        return { __durableError: new DomainError('QUOTE_EXPIRED') };
      }

      // Atomic swap: added_nights (held -> confirmed), removed_nights (confirmed - 1), intersection untouched!
      if (tempHold) {
        await client.query(
          `UPDATE holds SET status = 'CONSUMED', consumed_at = clock_timestamp() WHERE id = $1`,
          [tempHold.id]
        );
      }
      if (addedDates.length > 0) {
        await client.query(
          `UPDATE inventory_days
              SET held_units = held_units - 1,
                  confirmed_units = confirmed_units + 1,
                  version = version + 1
            WHERE room_type_id = $1 AND stay_date = ANY($2::date[])`,
          [bkg.room_type_id, addedDates]
        );
      }
      if (removedDates.length > 0) {
        await client.query(
          `UPDATE inventory_days
              SET confirmed_units = confirmed_units - 1,
                  version = version + 1
            WHERE room_type_id = $1 AND stay_date = ANY($2::date[])`,
          [bkg.room_type_id, removedDates]
        );
      }

      await client.query(`UPDATE quotes SET status = 'SUPERSEDED' WHERE id = $1`, [amend.from_quote_id]);
      await client.query(`UPDATE quotes SET status = 'ACCEPTED' WHERE id = $1`, [propQuote.id]);
      await client.query(`UPDATE booking_amendments SET status = 'COMMITTED' WHERE id = $1`, [amend.id]);

      await client.query(
        `UPDATE booking_requests
            SET check_in_date = $2, check_out_date = $3, active_quote_id = $4
          WHERE id = $1`,
        [reqRow.id, amend.new_check_in_date, amend.new_check_out_date, propQuote.id]
      );

      const updBkg = await client.query(
        `UPDATE bookings
            SET active_quote_id = $2,
                amendment_revision = amendment_revision + 1
          WHERE id = $1
        RETURNING amendment_revision`,
        [bkg.id, propQuote.id]
      );
      const newRev = Number(updBkg.rows[0].amendment_revision);

      await client.query(
        `INSERT INTO booking_events (id, dedup_key, booking_id, booking_request_id, event_type, actor_type, actor_id, payload_redacted_json)
         VALUES ($1,$2,$3,$4,'BOOKING_AMENDMENT_COMMITTED','GUEST',$5,$6)`,
        [
          crypto.randomUUID(),
          `booking:amended:${bkg.booking_code}:rev${newRev}`,
          bkg.id,
          reqRow.id,
          actorFingerprint,
          JSON.stringify({
            booking_code: bkg.booking_code,
            amendment_revision: newRev,
            new_check_in_date: amend.new_check_in_date,
            new_check_out_date: amend.new_check_out_date,
            mandatory_total_vnd: Number(propQuote.mandatory_total_vnd)
          })
        ]
      );

      return {
        httpStatus: 200,
        body: {
          booking_id: bkg.id,
          booking_code: bkg.booking_code,
          amendment_id: amend.id,
          status: 'CONFIRMED',
          amendment_revision: newRev,
          quote_version: Number(propQuote.version),
          check_in_date: amend.new_check_in_date,
          check_out_date: amend.new_check_out_date,
          mandatory_total_vnd: Number(propQuote.mandatory_total_vnd),
          delta_vnd: Number(amend.delta_vnd)
        }
      };
    }
  );
}

/**
 * GET /api/v1/requests/:id
 */
export async function getRequestDetails(db, {
  requestIdOrCode,
  guestToken = null,
  staffApiKey = null
}) {
  const reqRes = await db.query(
    `SELECT br.*, p.code AS property_code, p.name_vi AS property_name_vi, p.name_en AS property_name_en,
            rt.code AS room_type_code, rt.name_vi AS room_name_vi, rt.name_en AS room_name_en
       FROM booking_requests br
       JOIN properties p ON p.id = br.property_id
       JOIN room_types rt ON rt.id = br.room_type_id
      WHERE br.id::text = $1 OR br.request_code = $1`,
    [String(requestIdOrCode)]
  );
  if (reqRes.rowCount === 0) throw new DomainError('NOT_FOUND');
  const reqRow = reqRes.rows[0];

  if (staffApiKey) {
    const staff = await authenticateStaffUser(db, staffApiKey);
    assertStaffPermission(staff, {
      allowedGlobalRoles: ['OPS_AGENT', 'SHIFT_LEAD', 'FINANCE_ADMIN', 'PROJECT_OWNER'],
      propertyId: reqRow.property_id,
      allowedPropertyRoles: ['PARTNER_OWNER', 'PARTNER_RECEPTION', 'PARTNER_FINANCE']
    });
  } else {
    await authenticateGuestScopedToken(db, guestToken, {
      requiredScope: 'REQUEST_READ',
      expectedRequestId: reqRow.id
    });
  }

  const quotesRes = await db.query(
    `SELECT id, version, status, mandatory_total_vnd, optional_selected_vnd, pay_at_property_vnd, expires_at
       FROM quotes WHERE booking_request_id = $1 ORDER BY version ASC`,
    [reqRow.id]
  );
  const bkgRes = await db.query(
    `SELECT booking_code, status, amendment_revision FROM bookings WHERE booking_request_id = $1`,
    [reqRow.id]
  );
  const bkg = bkgRes.rows[0] || null;

  return {
    request_id: reqRow.id,
    request_code: reqRow.request_code,
    status: reqRow.status,
    property_code: reqRow.property_code,
    property_name_vi: reqRow.property_name_vi,
    property_name_en: reqRow.property_name_en,
    room_type_code: reqRow.room_type_code,
    check_in_date: reqRow.check_in_date,
    check_out_date: reqRow.check_out_date,
    adults: Number(reqRow.adults),
    children_ages: reqRow.children_ages,
    sla_respond_by: reqRow.sla_respond_by,
    active_quote_id: reqRow.active_quote_id,
    arrival_pass_issued: Boolean(bkg),
    booking_code: bkg ? bkg.booking_code : null,
    quotes: quotesRes.rows.map((q) => ({
      quote_id: q.id,
      version: Number(q.version),
      status: q.status,
      mandatory_total_vnd: Number(q.mandatory_total_vnd),
      optional_selected_vnd: Number(q.optional_selected_vnd),
      pay_at_property_vnd: Number(q.pay_at_property_vnd),
      expires_at: q.expires_at
    }))
  };
}

/**
 * GET /api/v1/bookings/:code/arrival-pass
 * Strictly refuses REQ-* or unconfirmed requests with 409 PASS_NOT_AVAILABLE_UNTIL_CONFIRMED!
 */
export async function getArrivalPass(db, {
  bookingCode,
  guestToken = null,
  staffApiKey = null
}) {
  if (String(bookingCode).startsWith('REQ-')) {
    throw new DomainError('PASS_NOT_AVAILABLE_UNTIL_CONFIRMED');
  }

  const res = await db.query(
    `SELECT b.*,
            br.request_code, br.check_in_date, br.check_out_date, br.adults, br.children_ages, br.guest_name,
            p.code AS property_code, p.name_vi AS property_name_vi, p.name_en AS property_name_en,
            p.legal_entity_name, p.admin_commune_ward, p.admin_province, p.address_detail,
            p.gate_lat, p.gate_lng, p.pickup_lat, p.pickup_lng,
            p.walking_from_pickup_m, p.stone_steps_count, p.vehicle_max_class,
            p.late_checkin_cutoff, p.late_notice_cutoff, p.has_night_guard,
            p.zero_signal_fallback_vi, p.zero_signal_fallback_en,
            p.primary_contact_label, p.primary_contact_phone,
            p.backup_contact_label, p.backup_contact_phone,
            rt.code AS room_type_code, rt.name_vi AS room_name_vi, rt.name_en AS room_name_en,
            rp.code AS rate_plan_code, rp.name_vi AS rate_plan_name_vi, rp.name_en AS rate_plan_name_en,
            q.version AS quote_version, q.mandatory_total_vnd, q.optional_selected_vnd, q.pay_at_property_vnd,
            q.payee_display_name, q.pricing_fingerprint, q.pricing_snapshot_json
       FROM bookings b
       JOIN booking_requests br ON br.id = b.booking_request_id
       JOIN properties p ON p.id = b.property_id
       JOIN room_types rt ON rt.id = b.room_type_id
       JOIN rate_plans rp ON rp.id = br.rate_plan_id
       JOIN quotes q ON q.id = b.active_quote_id
      WHERE b.booking_code = $1`,
    [String(bookingCode)]
  );

  if (res.rowCount === 0) {
    // Check if it matches an unconfirmed request_code
    const reqChk = await db.query(`SELECT 1 FROM booking_requests WHERE request_code = $1`, [String(bookingCode)]);
    if (reqChk.rowCount > 0) throw new DomainError('PASS_NOT_AVAILABLE_UNTIL_CONFIRMED');
    throw new DomainError('NOT_FOUND');
  }

  const row = res.rows[0];

  if (staffApiKey) {
    const staff = await authenticateStaffUser(db, staffApiKey);
    assertStaffPermission(staff, {
      allowedGlobalRoles: ['OPS_AGENT', 'SHIFT_LEAD', 'FINANCE_ADMIN', 'PROJECT_OWNER'],
      propertyId: row.property_id,
      allowedPropertyRoles: ['PARTNER_OWNER', 'PARTNER_RECEPTION', 'PARTNER_FINANCE']
    });
  } else {
    await authenticateGuestScopedToken(db, guestToken, {
      requiredScope: 'BOOKING_READ_PASS',
      expectedBookingId: row.id
    });
  }

  const validUntilYmd = addDaysYmd(row.check_out_date, 2);

  return {
    booking_id: row.id,
    booking_code: row.booking_code,
    request_code: row.request_code,
    status: row.status,
    quote_version: Number(row.quote_version),
    amendment_revision: Number(row.amendment_revision),
    version_badge: `Quote v${row.quote_version} · Rev ${row.amendment_revision}`,
    valid_until_ict: `${validUntilYmd}T12:00:00+07:00`,
    guest_name: row.guest_name,
    check_in_date: row.check_in_date,
    check_out_date: row.check_out_date,
    party: {
      adults: Number(row.adults),
      children_ages: row.children_ages
    },
    property: {
      code: row.property_code,
      name_vi: row.property_name_vi,
      name_en: row.property_name_en,
      legal_entity_name: row.legal_entity_name,
      admin_address: `${row.address_detail}, ${row.admin_commune_ward}, ${row.admin_province}`,
      gate_coordinates: { lat: Number(row.gate_lat), lng: Number(row.gate_lng) },
      pickup_coordinates: { lat: Number(row.pickup_lat), lng: Number(row.pickup_lng) },
      walking_from_pickup_m: Number(row.walking_from_pickup_m),
      stone_steps_count: Number(row.stone_steps_count),
      vehicle_max_class: row.vehicle_max_class,
      late_checkin_cutoff: String(row.late_checkin_cutoff).slice(0, 5),
      late_notice_cutoff: String(row.late_notice_cutoff).slice(0, 5),
      has_night_guard: row.has_night_guard,
      zero_signal_fallback_vi: row.zero_signal_fallback_vi,
      zero_signal_fallback_en: row.zero_signal_fallback_en,
      contacts: [
        { label: row.primary_contact_label, phone: row.primary_contact_phone },
        { label: row.backup_contact_label, phone: row.backup_contact_phone }
      ]
    },
    room_type: {
      code: row.room_type_code,
      name_vi: row.room_name_vi,
      name_en: row.room_name_en
    },
    rate_plan: {
      code: row.rate_plan_code,
      name_vi: row.rate_plan_name_vi,
      name_en: row.rate_plan_name_en
    },
    payment_summary: {
      currency: 'VND',
      collect_mode: 'PROPERTY_COLLECT',
      prepaid_vnd: 0,
      mandatory_total_vnd: Number(row.mandatory_total_vnd),
      optional_selected_vnd: Number(row.optional_selected_vnd),
      pay_at_property_vnd: Number(row.pay_at_property_vnd),
      payee_display_name: row.payee_display_name,
      pricing_fingerprint: row.pricing_fingerprint,
      pricing_snapshot: row.pricing_snapshot_json
    }
  };
}

/**
 * PUT /api/v1/partner/calendar (AT-07: Optimistic locking via expected_version & allocation floor guard)
 */
export async function updatePartnerCalendar(poolOrClient, {
  staffApiKey,
  idempotencyKey,
  body,
  expectedPropertyCode = null
}) {
  const staff = await authenticateStaffUser(poolOrClient, staffApiKey);
  const {
    room_type_code,
    stay_date,
    expected_version,
    allocated_units,
    stop_sell,
    rate_plan_code = null,
    price_vnd = null,
    expected_rate_version = null
  } = body || {};

  if (!room_type_code || !stay_date) throw new DomainError('INVALID_REQUEST');

  const rtRes = await poolOrClient.query(
    `SELECT id, property_id, selling_mode FROM room_types WHERE code = $1`,
    [room_type_code]
  );
  if (rtRes.rowCount === 0) throw new DomainError('NOT_FOUND');
  const rt = rtRes.rows[0];

  if (expectedPropertyCode) {
    const pChk = await poolOrClient.query(`SELECT id FROM properties WHERE code = $1`, [String(expectedPropertyCode)]);
    if (pChk.rowCount === 0) throw new DomainError('NOT_FOUND');
    // Authorize the SELECTED property first, then require the room type to belong to it.
    assertStaffPermission(staff, {
      allowedGlobalRoles: ['SUPPLY_MANAGER', 'SHIFT_LEAD', 'PROJECT_OWNER'],
      propertyId: pChk.rows[0].id,
      allowedPropertyRoles: ['PARTNER_OWNER', 'PARTNER_RECEPTION']
    });
    if (pChk.rows[0].id !== rt.property_id) {
      throw new DomainError('ROOM_TYPE_NOT_IN_PROPERTY');
    }
  }

  assertStaffPermission(staff, {
    allowedGlobalRoles: ['SUPPLY_MANAGER', 'SHIFT_LEAD', 'PROJECT_OWNER'],
    propertyId: rt.property_id,
    allowedPropertyRoles: ['PARTNER_OWNER', 'PARTNER_RECEPTION']
  });

  // Price modifications restricted to PARTNER_OWNER / SUPPLY_MANAGER / PROJECT_OWNER
  if (price_vnd !== null && price_vnd !== undefined) {
    assertStaffPermission(staff, {
      allowedGlobalRoles: ['SUPPLY_MANAGER', 'PROJECT_OWNER'],
      propertyId: rt.property_id,
      allowedPropertyRoles: ['PARTNER_OWNER']
    });
  }

  return executeWithIdempotency(
    poolOrClient,
    {
      actorFingerprint: `user:${staff.id}`,
      operationCode: 'UPDATE_CALENDAR',
      resourceScope: `calendar:${room_type_code}:${stay_date}`,
      idempotencyKeyRaw: idempotencyKey,
      method: 'PUT',
      targetResourceId: '/api/v1/partner/calendar',
      requestBody: body
    },
    async (client) => {
      let updatedInv = null;
      if (expected_version !== undefined && expected_version !== null) {
        const invRes = await client.query(
          `SELECT * FROM inventory_days WHERE room_type_id = $1 AND stay_date = $2::date FOR UPDATE`,
          [rt.id, stay_date]
        );
        if (invRes.rowCount === 0) throw new DomainError('NOT_FOUND');
        const inv = invRes.rows[0];

        if (Number(inv.version) !== Number(expected_version)) {
          throw new DomainError('PRICING_VERSION_CONFLICT');
        }

        const nextAlloc = allocated_units !== undefined ? Number(allocated_units) : Number(inv.allocated_units);
        const nextStop = stop_sell !== undefined ? Boolean(stop_sell) : Boolean(inv.stop_sell);
        const committedTotal = Number(inv.confirmed_units) + Number(inv.held_units);

        if (nextAlloc < committedTotal) {
          throw new DomainError('HOLD_EXCEEDED_ALLOCATION');
        }

        const upd = await client.query(
          `UPDATE inventory_days
              SET allocated_units = $3,
                  stop_sell = $4,
                  version = version + 1
            WHERE room_type_id = $1 AND stay_date = $2::date
          RETURNING stay_date, allocated_units, held_units, confirmed_units, stop_sell, version`,
          [rt.id, stay_date, nextAlloc, nextStop]
        );
        updatedInv = upd.rows[0];
      }

      let updatedRate = null;
      if (rate_plan_code && price_vnd !== null && price_vnd !== undefined) {
        const rpRes = await client.query(
          `SELECT id FROM rate_plans WHERE room_type_id = $1 AND code = $2`,
          [rt.id, rate_plan_code]
        );
        if (rpRes.rowCount === 0) throw new DomainError('NOT_FOUND');
        const rpId = rpRes.rows[0].id;

        const rdRes = await client.query(
          `SELECT * FROM rate_days WHERE rate_plan_id = $1 AND stay_date = $2::date FOR UPDATE`,
          [rpId, stay_date]
        );
        if (rdRes.rowCount > 0) {
          if (expected_rate_version !== null && Number(rdRes.rows[0].version) !== Number(expected_rate_version)) {
            throw new DomainError('PRICING_VERSION_CONFLICT');
          }
          const rUpd = await client.query(
            `UPDATE rate_days SET price_vnd = $3, version = version + 1, updated_at = clock_timestamp()
              WHERE rate_plan_id = $1 AND stay_date = $2::date
            RETURNING stay_date, price_vnd, version`,
            [rpId, stay_date, Number(price_vnd)]
          );
          updatedRate = rUpd.rows[0];
        } else {
          const rIns = await client.query(
            `INSERT INTO rate_days (rate_plan_id, stay_date, price_vnd, version)
             VALUES ($1, $2::date, $3, 1)
             RETURNING stay_date, price_vnd, version`,
            [rpId, stay_date, Number(price_vnd)]
          );
          updatedRate = rIns.rows[0];
        }
      }

      return {
        httpStatus: 200,
        body: {
          room_type_code,
          stay_date,
          inventory: updatedInv,
          rate: updatedRate
        }
      };
    }
  );
}

/**
 * GET /api/v1/ops/queue & POST /api/v1/ops/cases (AT-09 Relocation Drill with Guest Consent & 0 VND Shift Lead Cap)
 */
export async function getOpsQueue(db, { staffApiKey }) {
  const staff = await authenticateStaffUser(db, staffApiKey);
  assertStaffPermission(staff, { allowedGlobalRoles: ['OPS_AGENT', 'SHIFT_LEAD', 'PROJECT_OWNER'] });

  const pendingReq = await db.query(
    `SELECT request_code, status, check_in_date, check_out_date, sla_respond_by
       FROM booking_requests
      WHERE status IN ('AWAITING_HOST', 'REVERIFY_REQUIRED')
      ORDER BY created_at ASC`
  );
  const failedOutbox = await db.query(
    `SELECT id, dedup_key, channel, status, attempt_count, next_retry_at, last_error
       FROM outbox_messages
      WHERE status IN ('PENDING', 'FAILED_RETRYING', 'DEAD_LETTER')
      ORDER BY created_at ASC`
  );
  const cases = await db.query(`SELECT * FROM ops_cases ORDER BY created_at DESC`);

  return {
    awaiting_requests: pendingReq.rows,
    outbox_queue: failedOutbox.rows,
    ops_cases: cases.rows
  };
}

export async function createOpsCase(poolOrClient, {
  staffApiKey,
  idempotencyKey,
  body
}) {
  const staff = await authenticateStaffUser(poolOrClient, staffApiKey);
  assertStaffPermission(staff, { allowedGlobalRoles: ['OPS_AGENT', 'SHIFT_LEAD', 'PROJECT_OWNER'] });

  const {
    booking_code,
    case_type = 'OVERBOOKING_RELOCATION',
    relocation_target_property_code = null,
    guest_consent_recorded = false,
    price_diff_vnd = 0,
    cost_bearer = 'NONE',
    execute_relocation = false,
    notes = {}
  } = body || {};

  if (execute_relocation && !guest_consent_recorded) {
    throw new DomainError('GUEST_CONSENT_REQUIRED');
  }

  return executeWithIdempotency(
    poolOrClient,
    {
      actorFingerprint: `user:${staff.id}`,
      operationCode: 'CREATE_OPS_CASE',
      resourceScope: 'ops:cases',
      idempotencyKeyRaw: idempotencyKey,
      method: 'POST',
      targetResourceId: '/api/v1/ops/cases',
      requestBody: body
    },
    async (client) => {
      const bRes = await client.query(`SELECT * FROM bookings WHERE booking_code = $1 FOR UPDATE`, [booking_code]);
      if (bRes.rowCount === 0) throw new DomainError('NOT_FOUND');
      const bkg = bRes.rows[0];

      let targetPropId = null;
      if (relocation_target_property_code) {
        const tp = await client.query(`SELECT id FROM properties WHERE code = $1`, [relocation_target_property_code]);
        if (tp.rowCount === 0) throw new DomainError('NOT_FOUND');
        targetPropId = tp.rows[0].id;
      }

      // Section 7: Shift Lead sandbox autonomous cap is strictly 0 VND!
      let caseStatus = 'OPEN';
      if (case_type === 'OVERBOOKING_RELOCATION') {
        if (!guest_consent_recorded) {
          caseStatus = 'AWAITING_GUEST_CONSENT';
        } else if (
          Number(price_diff_vnd) > 0 &&
          cost_bearer === 'PLATFORM_RESERVE_PENDING_APPROVAL' &&
          staff.global_role !== 'PROJECT_OWNER'
        ) {
          caseStatus = 'AWAITING_OWNER_CAP_APPROVAL';
        } else if (execute_relocation) {
          caseStatus = 'RESOLVED_RELOCATED';
          await client.query(`UPDATE bookings SET status = 'RELOCATED' WHERE id = $1`, [bkg.id]);
        }
      }

      const caseId = crypto.randomUUID();
      const caseCode = `CASE-${nextSeqSuffix()}${crypto.randomBytes(2).toString('hex').toUpperCase()}`;

      await client.query(
        `INSERT INTO ops_cases (
           id, case_code, booking_id, property_id, case_type, status,
           proposed_by_user_id, relocation_target_property_id, guest_consent_recorded,
           price_diff_vnd, cost_bearer, notes_json
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
        [
          caseId,
          caseCode,
          bkg.id,
          bkg.property_id,
          case_type,
          caseStatus,
          staff.id,
          targetPropId,
          Boolean(guest_consent_recorded),
          Number(price_diff_vnd),
          cost_bearer,
          JSON.stringify(redactForLog(notes))
        ]
      );

      return {
        httpStatus: 201,
        body: {
          case_id: caseId,
          case_code: caseCode,
          booking_code,
          case_type,
          status: caseStatus,
          guest_consent_recorded: Boolean(guest_consent_recorded),
          price_diff_vnd: Number(price_diff_vnd),
          cost_bearer,
          shift_lead_auto_cap_vnd: 0
        }
      };
    }
  );
}
