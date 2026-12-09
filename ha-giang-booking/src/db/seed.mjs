import crypto from 'node:crypto';
import { sha256Hex } from '../security/crypto-redact.mjs';

// Deterministic UUID helper from namespace label so repeatable seeds produce stable IDs
export function seedUuid(name) {
  const hash = crypto.createHash('sha256').update('hgb-02a-seed:' + name).digest('hex');
  return [
    hash.slice(0, 8),
    hash.slice(8, 12),
    '4' + hash.slice(13, 16),
    '8' + hash.slice(17, 20),
    hash.slice(20, 32)
  ].join('-');
}

// Local sandbox-only staff test keys (only SHA-256 stored in DB; never real credentials)
export const SANDBOX_STAFF_KEYS = {
  ops_agent: 'hgb_staff_sandbox_ops_agent_01',
  shift_lead: 'hgb_staff_sandbox_shift_lead_01',
  finance_admin_1: 'hgb_staff_sandbox_finance_01',
  finance_admin_2: 'hgb_staff_sandbox_finance_02',
  hg_owner: 'hgb_staff_sandbox_hg_owner_01',
  hg_reception: 'hgb_staff_sandbox_hg_reception_01',
  hg_finance: 'hgb_staff_sandbox_hg_finance_01',
  dv_owner: 'hgb_staff_sandbox_dv_owner_01',
  dv_reception: 'hgb_staff_sandbox_dv_reception_01'
};

function addDays(ymd, delta) {
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + delta));
  return dt.toISOString().slice(0, 10);
}

function getDow(ymd) {
  const [y, m, d] = ymd.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

export async function resetAndSeedDatabase(pool) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    await client.query(`
      TRUNCATE TABLE
        consent_records,
        partner_payout_accounts,
        receivable_ledgers,
        commission_statement_lines,
        commission_statements,
        partner_external_ledger_entries,
        ops_cases,
        outbox_messages,
        booking_events,
        idempotency_records,
        guest_access_tokens,
        booking_amendments,
        manual_unit_commitments,
        bookings,
        quote_items,
        booking_requests,
        quotes,
        hold_nights,
        holds,
        fee_rules,
        rate_days,
        rate_plans,
        inventory_days,
        physical_rooms,
        room_types,
        property_verifications,
        property_memberships,
        properties,
        users,
        destination_aliases,
        destinations
      RESTART IDENTITY CASCADE;
    `);

    // 1. Destinations & Aliases (including out-of-pilot Pả Vi / Mèo Vạc)
    const destHg = seedUuid('dest:ha-giang-city');
    const destDv = seedUuid('dest:dong-van');
    const destMv = seedUuid('dest:meo-vac-out-of-pilot');

    await client.query(
      `INSERT INTO destinations (id, slug, cluster_code, name_vi, name_en, unesco_geopark_zone, is_pilot_enabled) VALUES
       ($1, 'ha-giang-city', 'HA_GIANG_CITY', 'Khu đô thị Hà Giang', 'Ha Giang Urban Gate', false, true),
       ($2, 'dong-van', 'DONG_VAN', 'Đồng Văn & Bản làng phụ cận', 'Dong Van & Karst Villages', true, true),
       ($3, 'meo-vac-pa-vi', 'MEO_VAC_OUTSIDE_PILOT', 'Xã Mèo Vạc (Pả Vi cũ — Ngoài Pilot)', 'Meo Vac Commune (Pa Vi — Outside Pilot)', true, false)`,
      [destHg, destDv, destMv]
    );

    const aliases = [
      [destHg, 'ha giang', null, null],
      [destHg, 'tp ha giang', 'Phường Hà Giang 1 & 2, Tỉnh Tuyên Quang', 'Ha Giang 1 & 2 Wards, Tuyen Quang Province'],
      [destHg, 'ben xe ha giang', null, null],
      [destDv, 'dong van', null, null],
      [destDv, 'pho co dong van', 'Xã Đồng Văn, Tỉnh Tuyên Quang', 'Dong Van Commune, Tuyen Quang Province'],
      [destDv, 'thi tran dong van', 'Xã Đồng Văn, Tỉnh Tuyên Quang', 'Dong Van Commune, Tuyen Quang Province'],
      [destMv, 'pa vi', 'Pả Vi nay thuộc Xã Mèo Vạc, Tỉnh Tuyên Quang (ngoài 2 cụm Pilot)', 'Pa Vi now belongs to Meo Vac Commune, Tuyen Quang Province (outside 2 Pilot clusters)'],
      [destMv, 'meo vac', 'Xã Mèo Vạc, Tỉnh Tuyên Quang (ngoài 2 cụm Pilot)', 'Meo Vac Commune, Tuyen Quang Province (outside 2 Pilot clusters)']
    ];
    for (const [dId, al, nVi, nEn] of aliases) {
      await client.query(
        `INSERT INTO destination_aliases (id, destination_id, alias_normalized, admin_note_vi, admin_note_en)
         VALUES ($1, $2, $3, $4, $5)`,
        [seedUuid('alias:' + al), dId, al, nVi, nEn]
      );
    }

    // 2. Sandbox Users & RBAC
    const userIds = {};
    const userDefs = [
      ['ops_agent', 'Nhân viên ca trực Mẫu', 'OPS_AGENT'],
      ['shift_lead', 'Trưởng ca trực Mẫu', 'SHIFT_LEAD'],
      ['finance_admin_1', 'Kế toán đối soát Mẫu 1', 'FINANCE_ADMIN'],
      ['finance_admin_2', 'Kế toán duyệt độc lập Mẫu 2', 'FINANCE_ADMIN'],
      ['hg_owner', 'Giám đốc KS Sông Lô Gate (Mẫu)', 'NONE'],
      ['hg_reception', 'Lễ tân KS Sông Lô Gate (Mẫu)', 'NONE'],
      ['hg_finance', 'Kế toán KS Sông Lô Gate (Mẫu)', 'NONE'],
      ['dv_owner', 'Chủ nhà Vàng Mí Pó (Mẫu)', 'NONE'],
      ['dv_reception', 'Phụ trách sổ Sùng Thị Mỷ (Mẫu)', 'NONE']
    ];
    for (const [uKey, dName, gRole] of userDefs) {
      userIds[uKey] = seedUuid('user:' + uKey);
      await client.query(
        `INSERT INTO users (id, username, display_name, global_role, api_key_sha256)
         VALUES ($1, $2, $3, $4, $5)`,
        [userIds[uKey], uKey, dName, gRole, sha256Hex(SANDBOX_STAFF_KEYS[uKey])]
      );
    }

    // 3. Two Mock Properties (MOCK-HG-01 & MOCK-DV-02)
    const propHg = seedUuid('prop:MOCK-HG-01');
    const propDv = seedUuid('prop:MOCK-DV-02');

    await client.query(
      `INSERT INTO properties (
        id, code, destination_id, subarea_type, name_vi, name_en,
        legal_entity_name, legal_entity_type, tax_or_reg_code,
        admin_commune_ward, admin_province, address_detail,
        gate_lat, gate_lng, pickup_lat, pickup_lng, walking_from_pickup_m, stone_steps_count,
        vehicle_max_class, late_checkin_cutoff, late_notice_cutoff, has_night_guard,
        zero_signal_fallback_vi, zero_signal_fallback_en,
        primary_contact_label, primary_contact_phone, backup_contact_label, backup_contact_phone,
        commission_rate_bps, status
      ) VALUES
      (
        $1, 'MOCK-HG-01', $2, 'URBAN_CORE',
        '[GIẢ LẬP] Khách sạn Sông Lô Gate Hà Giang', '[MOCK] Song Lo Gate Hotel Ha Giang',
        'Công ty TNHH Dịch vụ Lưu trú Sông Lô Gate (Mẫu)', 'ENTERPRISE', '5100998877',
        'Phường Hà Giang 1', 'Tỉnh Tuyên Quang', 'Số 18 Đường Nguyễn Trãi',
        22.823500, 104.983900, 22.823500, 104.983900, 0, 0,
        'BUS_29_PLUS', '23:59', '23:30', true,
        'Đi thẳng trục Nguyễn Trãi từ Bến xe Hà Giang 1,8 km qua cầu Yên Biên 1, số 18 bên phải có biển đèn sáng và bảo vệ trực cửa 24/7 mở cổng theo mã HGB-*.',
        'Drive 1.8 km along Nguyen Trai St from Ha Giang Bus Station past Yen Bien 1 Bridge; No. 18 on the right has a 24/7 lit signboard and night guard admitting HGB-* pass holders.',
        'Lễ tân ca chính (Mẫu): Hoàng Mai', '0912-000-101',
        'Quản lý trực đêm (Mẫu): Trần Văn Bình', '0912-000-102',
        1200, 'PUBLISHED'
      ),
      (
        $3, 'MOCK-DV-02', $4, 'KARST_VILLAGE',
        '[GIẢ LẬP] Nhà Đá Bản Cổ Đồng Văn Homestay', '[MOCK] Ban Co Stone House Homestay Dong Van',
        'Hộ kinh doanh Vàng Mí Pó (Mẫu)', 'HOUSEHOLD_BUSINESS', '07A8001234',
        'Xã Đồng Văn', 'Tỉnh Tuyên Quang', 'Thôn Bản Cổ (Ngoài lõi Phố cổ 1,4 km)',
        23.280400, 105.359800, 23.279800, 105.359200, 85, 6,
        'VAN_16_SEAT', '23:00', '20:30', false,
        'Từ Bãi đỗ Đầu Dốc Bản Cổ đi bộ 85m bê tông phẳng theo tường đá trái tới biển gỗ trắng “Nhà Đá Bản Cổ” (đèn vàng cổng phụ bật sẵn cho đơn đã báo trước 20:30). Điểm có điện thoại cố định/Wi-Fi dự phòng: Nhà số 02 Trạm dừng Đầu Dốc (cách bãi đỗ 30m).',
        'From Dau Doc Parking Lot walk 85m along the left stone wall to the white wooden sign “Nhà Đá Bản Cổ” (yellow side-gate lamp lit for arrivals notified before 20:30). Landline/Wi-Fi fallback: House No. 02 at Dau Doc Junction (30m from lot).',
        'Chủ cơ sở (Mẫu): Anh Vàng Mí Pó', '0988-000-201',
        'Người thay thế (Mẫu): Chị Sùng Thị Mỷ', '0988-000-202',
        1200, 'PUBLISHED'
      )`,
      [propHg, destHg, propDv, destDv]
    );

    // Property Memberships (RBAC isolation)
    const memberships = [
      [userIds.hg_owner, propHg, 'PARTNER_OWNER'],
      [userIds.hg_reception, propHg, 'PARTNER_RECEPTION'],
      [userIds.hg_finance, propHg, 'PARTNER_FINANCE'],
      [userIds.dv_owner, propDv, 'PARTNER_OWNER'],
      [userIds.dv_reception, propDv, 'PARTNER_RECEPTION']
    ];
    for (const [uId, pId, role] of memberships) {
      await client.query(
        `INSERT INTO property_memberships (user_id, property_id, property_role) VALUES ($1, $2, $3)`,
        [uId, pId, role]
      );
    }

    // 4. Room Types & Physical Room Unit
    const roomHgDlx = seedUuid('room:RM-HG01-DLX');
    const roomHgSuite = seedUuid('room:RM-HG01-SUITE'); // Secondary room type to verify isolation in AT-03
    const roomDvFam = seedUuid('room:RM-DV02-FAM');
    const physDv01 = seedUuid('phys:DV02-FAM-01');

    await client.query(
      `INSERT INTO room_types (id, property_id, code, name_vi, name_en, selling_mode, max_adults, max_children, max_total_guests, night_reception_allowed) VALUES
       ($1, $2, 'RM-HG01-DLX', 'Deluxe Twin Nhìn Sông (2 Giường Đơn)', 'Deluxe Twin River View', 'INSTANT_CONFIRM', 2, 1, 3, true),
       ($3, $2, 'RM-HG01-SUITE', 'River Suite Gia Đình (Phòng đối chứng cô lập)', 'River Family Suite (Isolation Control)', 'INSTANT_CONFIRM', 2, 2, 4, false),
       ($4, $5, 'RM-DV02-FAM', 'Phòng Gia Đình Trình Tường Khép Kín', 'Private Earthen-Wall Family Room', 'REQUEST_TO_BOOK', 2, 1, 3, false)`,
      [roomHgDlx, propHg, roomHgSuite, roomDvFam, propDv]
    );

    await client.query(
      `INSERT INTO physical_rooms (id, room_type_id, unit_code, is_active) VALUES ($1, $2, 'DV02-FAM-01', true)`,
      [physDv01, roomDvFam]
    );

    // 5. Rate Plans (RO & BB sharing RM-HG01-DLX; STD on RM-DV02-FAM; RO on RM-HG01-SUITE)
    const rpHgRo = seedUuid('rp:RP-HG01-RO');
    const rpHgBb = seedUuid('rp:RP-HG01-BB');
    const rpHgSuiteRo = seedUuid('rp:RP-HG01-SUITE-RO');
    const rpDvStd = seedUuid('rp:RP-DV02-STD');

    await client.query(
      `INSERT INTO rate_plans (id, room_type_id, code, name_vi, name_en, meal_inclusion, included_guests, cancel_free_hours_before_checkin) VALUES
       ($1, $2, 'RO', 'Chỉ phòng (RO)', 'Room Only (RO)', 'NONE', 2, 24),
       ($3, $2, 'BB', 'Gồm ăn sáng nóng (BB · 2 người lớn)', 'With Hot Breakfast (BB · 2 adults)', 'BREAKFAST_2_ADULTS', 2, 24),
       ($4, $5, 'RO', 'Suite Chỉ phòng', 'Suite Room Only', 'NONE', 2, 24),
       ($6, $7, 'STD', 'Giá tiêu chuẩn Homestay', 'Standard Homestay Rate', 'NONE', 2, 48)`,
      [rpHgRo, roomHgDlx, rpHgBb, rpHgSuiteRo, roomHgSuite, rpDvStd, roomDvFam]
    );

    // 6. Fee Rules
    await client.query(
      `INSERT INTO fee_rules (id, property_id, room_type_id, code, label_vi, label_en, is_mandatory, charge_basis, min_age, max_age, amount_vnd, is_commissionable) VALUES
       ($1, $2, $3, 'CHILD_EXTRA_BEDDING', 'Phụ thu chăn/gối trẻ 6–11 tuổi (1 lần/kỳ)', 'Extra child bedding age 6–11 (once/stay)', true, 'ONCE_PER_CHILD_IN_AGE', 6, 11, 100000, true),
       ($4, $5, $6, 'CHILD_EXTRA_BEDDING', 'Phụ thu chăn/nệm phụ trẻ 6–11 tuổi (1 lần/kỳ)', 'Extra child mattress age 6–11 (once/stay)', true, 'ONCE_PER_CHILD_IN_AGE', 6, 11, 100000, true),
       ($7, $5, $6, 'EARLY_CHECKIN_11AM', 'Phụ thu nhận phòng sớm từ 11:00 đã thỏa thuận', 'Agreed 11:00 early check-in fee', true, 'ONCE_PER_STAY_OPT_IN', null, null, 150000, true),
       ($8, $5, $6, 'DINNER_ADULT_OPT', 'Cơm tối gia đình người lớn (Tùy chọn, loại trừ hoa hồng)', 'Optional adult family dinner (Excluded from commission)', false, 'PER_PERSON_OPTIONAL', 12, 99, 150000, false),
       ($9, $5, $6, 'DINNER_CHILD_OPT', 'Cơm tối trẻ em (Tùy chọn, loại trừ hoa hồng)', 'Optional child dinner (Excluded from commission)', false, 'PER_PERSON_OPTIONAL', 6, 11, 100000, false)`,
      [
        seedUuid('fee:hg-child'), propHg, roomHgDlx,
        seedUuid('fee:dv-child'), propDv, roomDvFam,
        seedUuid('fee:dv-early'),
        seedUuid('fee:dv-din-a'),
        seedUuid('fee:dv-din-c')
      ]
    );

    // 7. 31-day Inventory & Rate Calendar (2026-12-07 .. 2027-01-06)
    // Plus 2027-01-10 priced in rate_days WITHOUT inventory_days row to test missing-inventory (409) vs missing-price 2026-12-26 (422)!
    for (let i = 0; i <= 30; i++) {
      const d = addDays('2026-12-07', i);
      const dow = getDow(d);
      const baseVnd = dow === 5 ? 800000 : (dow === 6 ? 1000000 : 700000);

      // Inventory for RM-HG01-DLX:
      // On 2026-12-17: confirmed=1 (HGB-261217-HG05)
      // On 2026-12-18: allocated=3, confirmed=2 (HGB-261217-HG05 + HGB-261218-HG02) -> EXACTLY 1 LAST ROOM LEFT!
      // On 2026-12-19: allocated=3, confirmed=1 (HGB-261218-HG02) -> 2 rooms left!
      let hgConfirmed = 1;
      let hgVersion = 4;
      if (d === '2026-12-18') {
        hgConfirmed = 2;
        hgVersion = 8;
      } else if (d === '2026-12-19') {
        hgConfirmed = 1;
        hgVersion = 5;
      }
      const diag = d === '2026-12-26' ? 'MISSING_SATURDAY_PRICE' : null;

      await client.query(
        `INSERT INTO inventory_days (room_type_id, stay_date, allocated_units, held_units, confirmed_units, diagnostic_reason_code, version)
         VALUES ($1, $2, 3, 0, $3, $4, $5)`,
        [roomHgDlx, d, hgConfirmed, diag, hgVersion]
      );

      // Isolation control room RM-HG01-SUITE
      await client.query(
        `INSERT INTO inventory_days (room_type_id, stay_date, allocated_units, held_units, confirmed_units, version)
         VALUES ($1, $2, 2, 0, 0, 1)`,
        [roomHgSuite, d]
      );

      // Manual homestay RM-DV02-FAM: allocated_units = 0, held_units = 0, confirmed_units = 0 ALWAYS (B01!)
      await client.query(
        `INSERT INTO inventory_days (room_type_id, stay_date, allocated_units, held_units, confirmed_units, diagnostic_reason_code, version)
         VALUES ($1, $2, 0, 0, 0, $3, 1)`,
        [roomDvFam, d, diag]
      );

      // Rate days: skip 2026-12-26 to test 422 PRICE_MISSING!
      if (d !== '2026-12-26') {
        await client.query(
          `INSERT INTO rate_days (rate_plan_id, stay_date, price_vnd, version) VALUES
           ($1, $2, $3, 1),
           ($4, $2, $5, 1),
           ($6, $2, $7, 1),
           ($8, $2, $3, 1)`,
          [rpHgRo, d, baseVnd, rpHgBb, baseVnd + 120000, rpHgSuiteRo, baseVnd + 500000, rpDvStd]
        );
      }
    }

    // Extra date 2027-01-10: Priced in rate_days, NO row in inventory_days -> tests 409 INVENTORY_UNAVAILABLE when priced (Fix 3.1)
    await client.query(
      `INSERT INTO rate_days (rate_plan_id, stay_date, price_vnd, version) VALUES
       ($1, '2027-01-10', 700000, 1),
       ($2, '2027-01-10', 820000, 1)`,
      [rpHgRo, rpHgBb]
    );

    // 8. Seed Historical & Active Fixture Bookings (Fix 3.4 — Unique Code & Single Consistent Amount per Booking!)
    async function insertSeedBooking({
      tag, reqCode, bCode, propId, roomId, rpId, ci, co, adults, children,
      mandatoryVnd, optionalConsumedVnd, status, penaltyExp = 0, penaltyCol = 0,
      completedAt = null, cancelledAt = null, noShowVerifiedAt = null, extPeriodCode = null,
      nightlyLines, feeLines, payee
    }) {
      const reqId = seedUuid('req:' + bCode);
      const qId = seedUuid('quote:' + bCode);
      const bId = seedUuid('bkg:' + bCode);
      const snapshot = {
        booking_code: bCode,
        check_in_date: ci,
        check_out_date: co,
        nightly: nightlyLines,
        mandatory_fees: feeLines,
        mandatory_total_vnd: mandatoryVnd
      };
      const fp = 'sha256:' + sha256Hex(JSON.stringify(snapshot));

      await client.query(
        `INSERT INTO booking_requests (
          id, request_code, property_id, room_type_id, rate_plan_id,
          check_in_date, check_out_date, adults, children_ages,
          guest_name, guest_email, guest_phone, guest_session_id, locale, status
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'Khách Mẫu Sandbox','guest.mock@sandbox.local','0900000000','sess-seed','vi','ACCEPTED')`,
        [reqId, reqCode, propId, roomId, rpId, ci, co, adults, children]
      );

      await client.query(
        `INSERT INTO quotes (
          id, booking_request_id, version, hold_id, mandatory_total_vnd, optional_selected_vnd,
          pay_at_property_vnd, payee_display_name, pricing_fingerprint, pricing_snapshot_json, policy_snapshot_json,
          status, expires_at
        ) VALUES ($1,$2,1,null,$3,$4,$3,$5,$6,$7,'{"cancel_free_hours":24}'::jsonb,'ACCEPTED','2026-12-31T23:59:59+07:00')`,
        [qId, reqId, mandatoryVnd, optionalConsumedVnd, payee, fp, JSON.stringify(snapshot)]
      );

      await client.query(`UPDATE booking_requests SET active_quote_id = $1 WHERE id = $2`, [qId, reqId]);

      for (const nl of nightlyLines) {
        await client.query(
          `INSERT INTO quote_items (id, quote_id, line_type, stay_date, code, label_vi, label_en, amount_vnd, is_commissionable)
           VALUES ($1,$2,'NIGHTLY_ROOM',$3::date,'ROOM_NIGHT','Tiền phòng đêm ' || $3::text,'Room night ' || $3::text,$4,true)`,
          [seedUuid(`qi:${bCode}:${nl.stay_date}`), qId, nl.stay_date, nl.amount_vnd]
        );
      }
      for (const fl of feeLines) {
        await client.query(
          `INSERT INTO quote_items (id, quote_id, line_type, stay_date, code, label_vi, label_en, amount_vnd, is_commissionable)
           VALUES ($1,$2,$3,null,$4,$5,$6,$7,$8)`,
          [seedUuid(`qi:${bCode}:${fl.code}`), qId, fl.line_type, fl.code, fl.label_vi, fl.label_en, fl.amount_vnd, fl.is_commissionable]
        );
      }

      await client.query(
        `INSERT INTO bookings (
          id, booking_code, booking_request_id, property_id, room_type_id, active_quote_id,
          amendment_revision, status, completed_at, cancelled_at, no_show_verified_at,
          penalty_expected_vnd, penalty_collected_vnd, optional_consumed_vnd, fixture_tag
        ) VALUES ($1,$2,$3,$4,$5,$6,0,$7,$8,$9,$10,$11,$12,$13,$14)`,
        [bId, bCode, reqId, propId, roomId, qId, status, completedAt, cancelledAt, noShowVerifiedAt, penaltyExp, penaltyCol, optionalConsumedVnd, tag]
      );

      await client.query(
        `INSERT INTO booking_events (id, dedup_key, booking_id, booking_request_id, event_type, actor_type, actor_id, payload_redacted_json)
         VALUES ($1,$2,$3,$4,'SEED_BOOKING_CREATED','SYSTEM','seed',$5)`,
        [seedUuid('ev:' + bCode), 'seed:created:' + bCode, bId, reqId, JSON.stringify({ booking_code: bCode, mandatory_total_vnd: mandatoryVnd, status })]
      );

      // Partner external ledger matching row for completed / no-show collected bookings (aligned to exact ISO week of recognition timestamp!)
      if (status === 'COMPLETED' || (status === 'NO_SHOW_VERIFIED' && penaltyCol > 0)) {
        const gross = status === 'COMPLETED' ? (mandatoryVnd + optionalConsumedVnd) : penaltyCol;
        const recTs = status === 'COMPLETED' ? completedAt : noShowVerifiedAt;
        const periodRes = await client.query(
          `SELECT COALESCE($1::varchar, to_char($2::timestamptz AT TIME ZONE 'Asia/Ho_Chi_Minh', 'IYYY-"W"IW')) AS pcode`,
          [extPeriodCode, recTs]
        );
        const derivedPeriod = periodRes.rows[0].pcode;
        await client.query(
          `INSERT INTO partner_external_ledger_entries (id, property_id, period_code, external_ref_code, booking_code, stay_status, gross_collected_vnd, recorded_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
          [seedUuid('ext:' + bCode), propId, derivedPeriod, 'EXT-' + bCode, bCode, status, gross, recTs]
        );
      }
      return { reqId, qId, bId };
    }

    // Seed 8A: HGB-261217-HG05 (AT-07 Amendment target: 17-19/12, RO 2+1 = 1,600,000 VND, active CONFIRMED)
    const hg05 = await insertSeedBooking({
      tag: 'AMEND-SEED-HG05',
      reqCode: 'REQ-261217-HG05',
      bCode: 'HGB-261217-HG05',
      propId: propHg,
      roomId: roomHgDlx,
      rpId: rpHgRo,
      ci: '2026-12-17',
      co: '2026-12-19',
      adults: 2,
      children: [7],
      mandatoryVnd: 1600000,
      optionalConsumedVnd: 0,
      status: 'CONFIRMED',
      nightlyLines: [
        { stay_date: '2026-12-17', amount_vnd: 700000 },
        { stay_date: '2026-12-18', amount_vnd: 800000 }
      ],
      feeLines: [
        { line_type: 'MANDATORY_FEE', code: 'CHILD_EXTRA_BEDDING', label_vi: 'Phụ thu trẻ 7 tuổi', label_en: 'Child 7 bedding', amount_vnd: 100000, is_commissionable: true }
      ],
      payee: 'Công ty TNHH Dịch vụ Lưu trú Sông Lô Gate (Mẫu)'
    });
    // Issue deterministic guest token for HG05 amendment test (only SHA-256 stored in DB!)
    await client.query(
      `INSERT INTO guest_access_tokens (id, booking_request_id, booking_id, token_sha256, scopes, expires_at)
       VALUES ($1,$2,$3,$4,ARRAY['REQUEST_READ','BOOKING_READ_PASS','AMENDMENT_REQUEST','AMENDMENT_ACCEPT'],'2027-01-15T00:00:00+07:00')`,
      [seedUuid('tok:HG05'), hg05.reqId, hg05.bId, sha256Hex('hgb_tok_seed_hg05_guest_amend')]
    );

    // Seed 8B: FIN-FIX-01 -> HGB-261218-HG02 (Stay 18-20/12, completed 2026-12-20 11:30 ICT -> ISO week 2026-W51!)
    // 1,800,000 room + 100,000 mandatory child fee = 1,900,000 commissionable -> 12% = 228,000 VND
    await insertSeedBooking({
      tag: 'FIN-FIX-01',
      reqCode: 'REQ-261218-HG02',
      bCode: 'HGB-261218-HG02',
      propId: propHg,
      roomId: roomHgDlx,
      rpId: rpHgRo,
      ci: '2026-12-18',
      co: '2026-12-20',
      adults: 2,
      children: [7],
      mandatoryVnd: 1900000,
      optionalConsumedVnd: 0,
      status: 'COMPLETED',
      completedAt: '2026-12-20T11:30:00+07:00',
      nightlyLines: [
        { stay_date: '2026-12-18', amount_vnd: 800000 },
        { stay_date: '2026-12-19', amount_vnd: 1000000 }
      ],
      feeLines: [
        { line_type: 'MANDATORY_FEE', code: 'CHILD_EXTRA_BEDDING', label_vi: 'Phụ thu trẻ 7 tuổi', label_en: 'Child 7 bedding', amount_vnd: 100000, is_commissionable: true }
      ],
      payee: 'Công ty TNHH Dịch vụ Lưu trú Sông Lô Gate (Mẫu)'
    });

    // Seed 8C: FIN-FIX-02 -> HGB-261218-DV08 (Stay 11-13/12, completed 2026-12-13 11:30 ICT -> ISO week 2026-W50!)
    // 1,800,000 room + 100,000 excluded optional dinner = 1,900,000 gross -> base 1,800,000 -> 12% = 216,000 VND
    await insertSeedBooking({
      tag: 'FIN-FIX-02',
      reqCode: 'REQ-261211-DV08',
      bCode: 'HGB-261218-DV08',
      propId: propDv,
      roomId: roomDvFam,
      rpId: rpDvStd,
      ci: '2026-12-11',
      co: '2026-12-13',
      adults: 2,
      children: [],
      mandatoryVnd: 1800000,
      optionalConsumedVnd: 100000,
      status: 'COMPLETED',
      completedAt: '2026-12-13T11:30:00+07:00',
      nightlyLines: [
        { stay_date: '2026-12-11', amount_vnd: 800000 },
        { stay_date: '2026-12-12', amount_vnd: 1000000 }
      ],
      feeLines: [
        { line_type: 'OPTIONAL_ADDON', code: 'DINNER_CHILD_OPT', label_vi: 'Suất ăn tối tùy chọn (Loại trừ hoa hồng)', label_en: 'Optional dinner (Excluded)', amount_vnd: 100000, is_commissionable: false }
      ],
      payee: 'Hộ kinh doanh Vàng Mí Pó (Mẫu)'
    });

    // Seed 8D: Three No-Show fixtures (Stay 11-12/12, verified 2026-12-12 10:00..10:10 ICT -> ISO week 2026-W50!)
    const noShows = [
      ['FIN-FIX-03A', 'REQ-261211-HG03', 'HGB-261211-HG03', 800000, 0, '2026-12-12T10:00:00+07:00'],
      ['FIN-FIX-03B', 'REQ-261211-HG04', 'HGB-261211-HG04', 800000, 400000, '2026-12-12T10:05:00+07:00'],
      ['FIN-FIX-03C', 'REQ-261211-HG06', 'HGB-261211-HG06', 800000, 800000, '2026-12-12T10:10:00+07:00']
    ];
    for (const [tag, rCode, bCode, expP, colP, nsAt] of noShows) {
      await insertSeedBooking({
        tag,
        reqCode: rCode,
        bCode,
        propId: propHg,
        roomId: roomHgDlx,
        rpId: rpHgRo,
        ci: '2026-12-11',
        co: '2026-12-12',
        adults: 2,
        children: [],
        mandatoryVnd: 800000,
        optionalConsumedVnd: 0,
        status: 'NO_SHOW_VERIFIED',
        noShowVerifiedAt: nsAt,
        penaltyExp: expP,
        penaltyCol: colP,
        nightlyLines: [{ stay_date: '2026-12-11', amount_vnd: 800000 }],
        feeLines: [],
        payee: 'Công ty TNHH Dịch vụ Lưu trú Sông Lô Gate (Mẫu)'
      });
    }

    // Seed 8E: FIN-FIX-04 On-time free cancellation (cancelled 2026-12-10 15:00 ICT -> ISO week 2026-W50!)
    await insertSeedBooking({
      tag: 'FIN-FIX-04',
      reqCode: 'REQ-261212-HG07',
      bCode: 'HGB-261212-HG07',
      propId: propHg,
      roomId: roomHgDlx,
      rpId: rpHgRo,
      ci: '2026-12-12',
      co: '2026-12-13',
      adults: 2,
      children: [],
      mandatoryVnd: 1000000,
      optionalConsumedVnd: 0,
      status: 'CANCELLED_BY_GUEST',
      cancelledAt: '2026-12-10T15:00:00+07:00',
      penaltyExp: 0,
      penaltyCol: 0,
      nightlyLines: [{ stay_date: '2026-12-12', amount_vnd: 1000000 }],
      feeLines: [],
      payee: 'Công ty TNHH Dịch vụ Lưu trú Sông Lô Gate (Mẫu)'
    });

    // Seed 8F: FIN-FIX-05 Partner-only unmatched entry in Đồng Văn ledger (recorded 2026-12-13 18:00 ICT -> ISO week 2026-W50!)
    await client.query(
      `INSERT INTO partner_external_ledger_entries (id, property_id, period_code, external_ref_code, booking_code, stay_status, gross_collected_vnd, notes, recorded_at)
       VALUES ($1, $2, '2026-W50', 'PARTNER-ONLY-DV99', null, 'COMPLETED', 1500000, 'Khách đặt qua điện thoại chủ nhà ghi nhầm vào cột đối soát sàn', '2026-12-13T18:00:00+07:00')`,
      [seedUuid('ext:PARTNER-ONLY-DV99'), propDv]
    );

    await client.query('COMMIT');
    return {
      properties: { MOCK_HG_01: propHg, MOCK_DV_02: propDv },
      rooms: { RM_HG01_DLX: roomHgDlx, RM_HG01_SUITE: roomHgSuite, RM_DV02_FAM: roomDvFam },
      physicalRooms: { DV02_FAM_01: physDv01 },
      ratePlans: { RP_HG01_RO: rpHgRo, RP_HG01_BB: rpHgBb, RP_DV02_STD: rpDvStd },
      users: userIds
    };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}
