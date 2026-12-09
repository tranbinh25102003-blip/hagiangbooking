import crypto from 'node:crypto';
import { DomainError } from '../domain/errors.mjs';
import { authenticateStaffUser, assertStaffPermission } from './auth-and-idempotency.mjs';
import { updatePartnerCalendar } from './booking-service.mjs';

const VIEW_ROLES = ['PARTNER_OWNER', 'PARTNER_RECEPTION'];
const BOOKING_VIEW_ROLES = ['PARTNER_OWNER', 'PARTNER_RECEPTION', 'PARTNER_FINANCE'];
const PRIVILEGED_GLOBAL = ['SUPPLY_MANAGER', 'PROJECT_OWNER'];

async function loadPropertyOr404(db, propertyCode) {
  const res = await db.query(
    `SELECT id, code, name_vi, name_en, status, admin_commune_ward, admin_province FROM properties WHERE code = $1`,
    [String(propertyCode || '').trim().toUpperCase()]
  );
  if (res.rowCount === 0) throw new DomainError('NOT_FOUND');
  return res.rows[0];
}

/**
 * Every partner API call authorises (user, property, role) together. A user with several memberships can only act on the
 * property named in the URL; the role is the one held on THAT property.
 */
async function authorizeProperty(db, staffApiKey, propertyCode, allowedPropertyRoles) {
  const staff = await authenticateStaffUser(db, staffApiKey);
  const prop = await loadPropertyOr404(db, propertyCode);
  assertStaffPermission(staff, {
    allowedGlobalRoles: PRIVILEGED_GLOBAL,
    propertyId: prop.id,
    allowedPropertyRoles
  });
  return { staff, prop };
}

/** GET /api/v1/partner/properties */
export async function listPartnerProperties(db, { staffApiKey }) {
  const staff = await authenticateStaffUser(db, staffApiKey);
  const isGlobal = PRIVILEGED_GLOBAL.includes(staff.global_role);
  const res = isGlobal
    ? await db.query(
        `SELECT p.id, p.code, p.name_vi, p.name_en, p.status, d.slug AS destination_slug, 'GLOBAL' AS property_role
           FROM properties p JOIN destinations d ON d.id = p.destination_id ORDER BY p.code`
      )
    : await db.query(
        `SELECT p.id, p.code, p.name_vi, p.name_en, p.status, d.slug AS destination_slug, pm.property_role
           FROM property_memberships pm
           JOIN properties p ON p.id = pm.property_id
           JOIN destinations d ON d.id = p.destination_id
          WHERE pm.user_id = $1
          ORDER BY p.code`,
        [staff.id]
      );
  if (res.rowCount === 0 && !isGlobal) {
    throw new DomainError('FORBIDDEN_ROLE');
  }
  return {
    user: { username: staff.username, display_name: staff.display_name },
    properties: res.rows.map((r) => ({
      property_code: r.code,
      name_vi: r.name_vi,
      name_en: r.name_en,
      status: r.status,
      destination: r.destination_slug,
      my_role: r.property_role
    }))
  };
}

/** GET /api/v1/partner/properties/:code/calendar?from=YYYY-MM-DD&to=YYYY-MM-DD */
export async function getPropertyCalendar(db, { staffApiKey, propertyCode, from, to }) {
  const { prop } = await authorizeProperty(db, staffApiKey, propertyCode, VIEW_ROLES);
  const f = /^\d{4}-\d{2}-\d{2}$/.test(String(from || '')) ? from : '2026-12-07';
  const t = /^\d{4}-\d{2}-\d{2}$/.test(String(to || '')) ? to : '2026-12-31';

  const rts = await db.query(
    `SELECT id, code, name_vi, name_en, selling_mode, status, max_adults, max_children, max_total_guests, version
       FROM room_types WHERE property_id = $1 ORDER BY code`,
    [prop.id]
  );
  const out = [];
  for (const rt of rts.rows) {
    const inv = await db.query(
      `SELECT stay_date, allocated_units, held_units, confirmed_units, stop_sell, version
         FROM inventory_days WHERE room_type_id = $1 AND stay_date BETWEEN $2::date AND $3::date ORDER BY stay_date`,
      [rt.id, f, t]
    );
    const rates = await db.query(
      `SELECT rp.code AS rate_plan_code, rd.stay_date, rd.price_vnd, rd.version
         FROM rate_plans rp JOIN rate_days rd ON rd.rate_plan_id = rp.id
        WHERE rp.room_type_id = $1 AND rd.stay_date BETWEEN $2::date AND $3::date
        ORDER BY rp.code, rd.stay_date`,
      [rt.id, f, t]
    );
    const units = await db.query(
      `SELECT unit_code, is_active FROM physical_rooms WHERE room_type_id = $1 ORDER BY unit_code`,
      [rt.id]
    );
    out.push({
      room_type_code: rt.code,
      name_vi: rt.name_vi,
      name_en: rt.name_en,
      selling_mode: rt.selling_mode,
      status: rt.status,
      source_of_truth: rt.selling_mode === 'INSTANT_CONFIRM' ? 'ALLOCATED_POOL' : (rt.selling_mode === 'REQUEST_TO_BOOK' ? 'PHYSICAL_UNIT_LEDGER' : 'CLOSED'),
      inventory: inv.rows.map((r) => ({
        stay_date: r.stay_date,
        allocated_units: Number(r.allocated_units),
        held_units: Number(r.held_units),
        confirmed_units: Number(r.confirmed_units),
        stop_sell: r.stop_sell,
        version: Number(r.version)
      })),
      rates: rates.rows.map((r) => ({
        rate_plan_code: r.rate_plan_code,
        stay_date: r.stay_date,
        price_vnd: Number(r.price_vnd),
        version: Number(r.version)
      })),
      physical_units: units.rows
    });
  }
  return { property_code: prop.code, from: f, to: t, room_types: out };
}

/** GET /api/v1/partner/properties/:code/requests */
export async function getPropertyRequests(db, { staffApiKey, propertyCode }) {
  const { prop } = await authorizeProperty(db, staffApiKey, propertyCode, VIEW_ROLES);
  const res = await db.query(
    `SELECT br.request_code, br.status, br.check_in_date, br.check_out_date, br.adults, br.children_ages,
            rt.code AS room_type_code, rt.selling_mode, b.booking_code
       FROM booking_requests br
       JOIN room_types rt ON rt.id = br.room_type_id
       LEFT JOIN bookings b ON b.booking_request_id = br.id
      WHERE br.property_id = $1
        AND br.status IN ('AWAITING_HOST','QUOTED','REVERIFY_REQUIRED','RECEIVED')
      ORDER BY br.created_at DESC LIMIT 100`,
    [prop.id]
  );
  return { property_code: prop.code, requests: res.rows.map((r) => ({ ...r, children_ages: (r.children_ages || []).map(Number) })) };
}

/** GET /api/v1/partner/properties/:code/bookings */
export async function getPropertyBookings(db, { staffApiKey, propertyCode }) {
  const { prop } = await authorizeProperty(db, staffApiKey, propertyCode, BOOKING_VIEW_ROLES);
  const res = await db.query(
    `SELECT b.booking_code, b.status, br.request_code, br.check_in_date, br.check_out_date,
            rt.code AS room_type_code, rt.selling_mode, q.version AS quote_version, q.mandatory_total_vnd
       FROM bookings b
       JOIN booking_requests br ON br.id = b.booking_request_id
       JOIN room_types rt ON rt.id = b.room_type_id
       JOIN quotes q ON q.id = b.active_quote_id
      WHERE b.property_id = $1
      ORDER BY b.created_at DESC LIMIT 100`,
    [prop.id]
  );
  return {
    property_code: prop.code,
    bookings: res.rows.map((r) => ({ ...r, quote_version: Number(r.quote_version), mandatory_total_vnd: Number(r.mandatory_total_vnd) }))
  };
}

/** PUT /api/v1/partner/properties/:code/calendar — property in the URL is authorised, room type must belong to it. */
export async function putPropertyCalendar(db, { staffApiKey, propertyCode, idempotencyKey, body }) {
  return updatePartnerCalendar(db, { staffApiKey, idempotencyKey, body, expectedPropertyCode: propertyCode });
}

function mapSellingConflict(err) {
  if (err && err.code === 'P0001' && String(err.message || '').startsWith('HGB_SELLING_CONFLICT')) {
    return new DomainError('SELLING_MODE_CONFLICT', { message_en: String(err.message).replace(/^HGB_SELLING_CONFLICT:\s*/, '') });
  }
  return err;
}

/** PUT /api/v1/partner/properties/:code/room-types/:rt/selling-mode */
export async function setRoomTypeSellingMode(db, { staffApiKey, propertyCode, roomTypeCode, sellingMode }) {
  const { prop } = await authorizeProperty(db, staffApiKey, propertyCode, ['PARTNER_OWNER']);
  if (!['INSTANT_CONFIRM', 'REQUEST_TO_BOOK', 'CLOSED'].includes(sellingMode)) throw new DomainError('INVALID_REQUEST');
  const rt = await db.query(`SELECT id, property_id FROM room_types WHERE code = $1`, [roomTypeCode]);
  if (rt.rowCount === 0) throw new DomainError('NOT_FOUND');
  if (rt.rows[0].property_id !== prop.id) throw new DomainError('ROOM_TYPE_NOT_IN_PROPERTY');
  try {
    const upd = await db.query(
      `UPDATE room_types SET selling_mode = $2, version = version + 1 WHERE id = $1 RETURNING code, selling_mode, version`,
      [rt.rows[0].id, sellingMode]
    );
    return { room_type_code: upd.rows[0].code, selling_mode: upd.rows[0].selling_mode, version: Number(upd.rows[0].version) };
  } catch (err) {
    throw mapSellingConflict(err);
  }
}

/** POST /api/v1/partner/properties/:code/physical-units */
export async function registerPhysicalUnit(db, { staffApiKey, propertyCode, roomTypeCode, unitCode }) {
  const { prop } = await authorizeProperty(db, staffApiKey, propertyCode, ['PARTNER_OWNER']);
  if (!unitCode || !/^[A-Za-z0-9-]{2,40}$/.test(String(unitCode))) throw new DomainError('INVALID_REQUEST');
  const rt = await db.query(`SELECT id, property_id FROM room_types WHERE code = $1`, [roomTypeCode]);
  if (rt.rowCount === 0) throw new DomainError('NOT_FOUND');
  if (rt.rows[0].property_id !== prop.id) throw new DomainError('ROOM_TYPE_NOT_IN_PROPERTY');
  try {
    const ins = await db.query(
      `INSERT INTO physical_rooms (id, room_type_id, unit_code, is_active) VALUES ($1,$2,$3,true) RETURNING unit_code`,
      [crypto.randomUUID(), rt.rows[0].id, unitCode]
    );
    return { room_type_code: roomTypeCode, unit_code: ins.rows[0].unit_code };
  } catch (err) {
    if (err && err.code === '23505') {
      throw new DomainError('SELLING_MODE_CONFLICT', { message_en: 'unit_code already exists on this room type' });
    }
    throw mapSellingConflict(err);
  }
}
