import crypto from 'node:crypto';
import { sha256Hex } from '../security/crypto-redact.mjs';
import { seedUuid } from './seed.mjs';

export const PARTNER_CORE_KEYS = {
  multi_owner: 'hgb_staff_sandbox_multi_owner_01'
};

function addDays(ymd, delta) {
  const [y, m, d] = ymd.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + delta)).toISOString().slice(0, 10);
}

/**
 * Layered on top of resetAndSeedDatabase(): never changes the 02A.1 base fixtures.
 *  - user multi_owner: PARTNER_OWNER of BOTH MOCK-HG-01 and MOCK-DV-02
 *  - MOCK-DV-02 gets a SECOND room type RM-DV02-DLX (INSTANT_CONFIRM, pool of 2) next to RM-DV02-FAM (REQUEST_TO_BOOK)
 *  - MOCK-HG-01 gets RM-HG01-FAM (REQUEST_TO_BOOK, unit HG01-FAM-01): manual hold in a city hotel
 */
export async function seedPartnerCoreFixtures(pool) {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const propHg = seedUuid('prop:MOCK-HG-01');
    const propDv = seedUuid('prop:MOCK-DV-02');
    const uid = seedUuid('user:multi_owner');

    await c.query(
      `INSERT INTO users (id, username, display_name, global_role, api_key_sha256)
       VALUES ($1,'multi_owner','Chủ quản lý 2 cơ sở (Mẫu)','NONE',$2)`,
      [uid, sha256Hex(PARTNER_CORE_KEYS.multi_owner)]
    );
    await c.query(
      `INSERT INTO property_memberships (user_id, property_id, property_role) VALUES ($1,$2,'PARTNER_OWNER'),($1,$3,'PARTNER_OWNER')`,
      [uid, propHg, propDv]
    );

    const rtDvDlx = seedUuid('room:RM-DV02-DLX');
    const rtHgFam = seedUuid('room:RM-HG01-FAM');
    await c.query(
      `INSERT INTO room_types (id, property_id, code, name_vi, name_en, selling_mode, max_adults, max_children, max_total_guests, night_reception_allowed) VALUES
       ($1,$2,'RM-DV02-DLX','Deluxe Đồng Văn (xác nhận ngay)','Dong Van Deluxe (Instant)','INSTANT_CONFIRM',2,1,3,true),
       ($3,$4,'RM-HG01-FAM','Phòng gia đình Hà Giang (chủ nhà xác nhận)','Ha Giang Family Room (Host-confirmed)','REQUEST_TO_BOOK',2,1,3,false)`,
      [rtDvDlx, propDv, rtHgFam, propHg]
    );
    await c.query(
      `INSERT INTO physical_rooms (id, room_type_id, unit_code, is_active) VALUES ($1,$2,'HG01-FAM-01',true)`,
      [seedUuid('phys:HG01-FAM-01'), rtHgFam]
    );
    const rpDvDlx = seedUuid('rp:RP-DV02-DLX-RO');
    const rpHgFam = seedUuid('rp:RP-HG01-FAM-STD');
    await c.query(
      `INSERT INTO rate_plans (id, room_type_id, code, name_vi, name_en, meal_inclusion, included_guests, cancel_free_hours_before_checkin) VALUES
       ($1,$2,'RO','Deluxe chỉ phòng','Deluxe Room Only','NONE',2,24),
       ($3,$4,'STD','Gia đình giá tiêu chuẩn','Family Standard','NONE',2,48)`,
      [rpDvDlx, rtDvDlx, rpHgFam, rtHgFam]
    );
    for (let i = 0; i <= 30; i++) {
      const d = addDays('2026-12-07', i);
      await c.query(
        `INSERT INTO inventory_days (room_type_id, stay_date, allocated_units, held_units, confirmed_units, version) VALUES ($1,$2,2,0,0,1)`,
        [rtDvDlx, d]
      );
      await c.query(
        `INSERT INTO inventory_days (room_type_id, stay_date, allocated_units, held_units, confirmed_units, version) VALUES ($1,$2,0,0,0,1)`,
        [rtHgFam, d]
      );
      if (d !== '2026-12-26') {
        await c.query(
          `INSERT INTO rate_days (rate_plan_id, stay_date, price_vnd, version) VALUES ($1,$2,900000,1),($3,$2,1100000,1)`,
          [rpDvDlx, d, rpHgFam]
        );
      }
    }
    await c.query('COMMIT');
  } catch (e) {
    await c.query('ROLLBACK');
    throw e;
  } finally {
    c.release();
  }
}
