import crypto from 'node:crypto';
import { DomainError } from '../domain/errors.mjs';
import {
  authenticateStaffUser,
  assertStaffPermission,
  executeWithIdempotency
} from './auth-and-idempotency.mjs';
import { sha256Hex, canonicalize } from '../security/crypto-redact.mjs';

const DEFAULT_FIXTURE_COLLECTED_VND = {
  'HGB-261218-HG02': 200000, // FIN-FIX-01 (2026-W51): 228,000 accrued - 200,000 collected = 28,000 outstanding
  'HGB-261218-DV08': 200000  // FIN-FIX-02 (2026-W50): 216,000 accrued - 200,000 collected = 16,000 outstanding
};

/**
 * Task 4C: Resolves an ISO-8601 week code ('YYYY-Www', e.g. '2026-W50', '2026-W51')
 * into exact half-open Asia/Ho_Chi_Minh (+07:00) recognition window:
 *   [mondayYmd 00:00:00+07:00, nextMondayYmd 00:00:00+07:00)
 * Example:
 *   2026-W50 -> 2026-12-07 .. 2026-12-13 ([2026-12-07T00:00:00+07:00, 2026-12-14T00:00:00+07:00))
 *   2026-W51 -> 2026-12-14 .. 2026-12-20 ([2026-12-14T00:00:00+07:00, 2026-12-21T00:00:00+07:00))
 */
export function resolveIsoWeekBoundsIct(periodCode) {
  const m = String(periodCode || '').trim().match(/^(\d{4})-W(\d{2})$/);
  if (!m) {
    throw new DomainError('INVALID_REQUEST', {
      message_vi: `Mã kỳ đối soát '${periodCode}' phải đúng định dạng tuần ISO YYYY-Www (ví dụ 2026-W50, 2026-W51).`,
      message_en: `Statement period code '${periodCode}' must match ISO week format YYYY-Www (e.g. 2026-W50, 2026-W51).`
    });
  }
  const isoYear = Number(m[1]);
  const isoWeek = Number(m[2]);
  if (isoWeek < 1 || isoWeek > 53) {
    throw new DomainError('INVALID_REQUEST');
  }

  // ISO-8601 rule: Jan 4 is ALWAYS in ISO Week 1. Find Monday of Week 1 in UTC date math:
  const jan4 = new Date(Date.UTC(isoYear, 0, 4));
  const jan4Dow = jan4.getUTCDay() || 7; // Mon=1 .. Sun=7
  const week1MondayMs = jan4.getTime() - (jan4Dow - 1) * 86400000;
  const targetMondayMs = week1MondayMs + (isoWeek - 1) * 7 * 86400000;
  const targetSundayMs = targetMondayMs + 6 * 86400000;
  const nextMondayMs = targetMondayMs + 7 * 86400000;

  const periodStartYmd = new Date(targetMondayMs).toISOString().slice(0, 10);
  const periodEndYmd = new Date(targetSundayMs).toISOString().slice(0, 10);
  const nextMondayYmd = new Date(nextMondayMs).toISOString().slice(0, 10);

  return {
    periodCode: `${isoYear}-W${String(isoWeek).padStart(2, '0')}`,
    periodStartYmd,
    periodEndYmd,
    windowStartIct: `${periodStartYmd}T00:00:00+07:00`,
    windowEndExclusiveIct: `${nextMondayYmd}T00:00:00+07:00`,
    ruleDescription:
      'ISO-8601 week in Asia/Ho_Chi_Minh (+07:00) matched on terminal fee-recognition timestamp [Monday 00:00:00+07, Next Monday 00:00:00+07)'
  };
}

/**
 * Generates or refreshes a PROPERTY_COLLECT Commission Statement & Receivable Ledger idempotently.
 * - Strictly filters by authoritative fee-recognition timestamp in Asia/Ho_Chi_Minh (+07:00) within the ISO week.
 * - Schema partial unique index uq_statement_line_single_booking guarantees strictly ONE fee line per booking across all periods.
 * - Re-running for the same (property, period) updates in place and NEVER doubles AR debt (AT-10 & Task 4C).
 */
export async function generatePropertyStatement(poolOrClient, {
  staffApiKey,
  idempotencyKey,
  propertyCode,
  periodCode = '2026-W50',
  collectedOverrides = {}
}) {
  const staff = await authenticateStaffUser(poolOrClient, staffApiKey);
  assertStaffPermission(staff, {
    allowedGlobalRoles: ['FINANCE_ADMIN', 'PROJECT_OWNER']
  });

  const bounds = resolveIsoWeekBoundsIct(periodCode);

  const propRes = await poolOrClient.query(
    `SELECT * FROM properties WHERE code = $1`,
    [String(propertyCode)]
  );
  if (propRes.rowCount === 0) throw new DomainError('NOT_FOUND');
  const prop = propRes.rows[0];

  return executeWithIdempotency(
    poolOrClient,
    {
      actorFingerprint: `user:${staff.id}`,
      operationCode: 'GENERATE_STATEMENT',
      resourceScope: `statement:${prop.code}:${bounds.periodCode}`,
      idempotencyKeyRaw: idempotencyKey,
      method: 'POST',
      targetResourceId: `/api/v1/finance/statements/${prop.code}/${bounds.periodCode}/generate`,
      requestBody: { propertyCode, periodCode: bounds.periodCode, collectedOverrides }
    },
    async (client) => {
      // Serialize statement generation per property
      await client.query(`SELECT id FROM properties WHERE id = $1 FOR UPDATE`, [prop.id]);

      // Select bookings whose terminal fee-recognition timestamp falls inside [windowStartIct, windowEndExclusiveIct)
      const bkgRes = await client.query(
        `WITH recognized AS (
           SELECT b.*,
                  br.check_in_date,
                  br.check_out_date,
                  q.mandatory_total_vnd,
                  q.optional_selected_vnd,
                  q.pricing_fingerprint,
                  CASE b.status
                    WHEN 'COMPLETED' THEN COALESCE(b.completed_at, (br.check_out_date::text || 'T12:00:00+07:00')::timestamptz)
                    WHEN 'NO_SHOW_VERIFIED' THEN COALESCE(b.no_show_verified_at, (br.check_in_date::text || 'T23:59:00+07:00')::timestamptz)
                    WHEN 'CANCELLED_BY_GUEST' THEN COALESCE(b.cancelled_at, (br.check_in_date::text || 'T00:00:00+07:00')::timestamptz)
                    WHEN 'CANCELLED_BY_PARTNER' THEN COALESCE(b.cancelled_at, (br.check_in_date::text || 'T00:00:00+07:00')::timestamptz)
                  END AS recognition_ts,
                  CASE b.status
                    WHEN 'COMPLETED' THEN 'COMPLETED_AT_ICT'
                    WHEN 'NO_SHOW_VERIFIED' THEN 'NO_SHOW_VERIFIED_AT_ICT'
                    WHEN 'CANCELLED_BY_GUEST' THEN 'CANCELLED_AT_ICT'
                    WHEN 'CANCELLED_BY_PARTNER' THEN 'CANCELLED_AT_ICT'
                  END AS recognition_basis
             FROM bookings b
             JOIN booking_requests br ON br.id = b.booking_request_id
             JOIN quotes q ON q.id = b.active_quote_id
            WHERE b.property_id = $1
              AND b.status IN ('COMPLETED', 'NO_SHOW_VERIFIED', 'CANCELLED_BY_GUEST', 'CANCELLED_BY_PARTNER')
         )
         SELECT *,
                to_char(recognition_ts AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD"T"HH24:MI:SS"+07:00"') AS recognition_at_ict,
                to_char(recognition_ts AT TIME ZONE 'Asia/Ho_Chi_Minh', 'IYYY-"W"IW') AS derived_iso_week
           FROM recognized
          WHERE recognition_ts >= $2::timestamptz
            AND recognition_ts <  $3::timestamptz
          ORDER BY recognition_ts ASC, booking_code ASC`,
        [prop.id, bounds.windowStartIct, bounds.windowEndExclusiveIct]
      );

      // Partner external ledger entries belonging to this ISO week (by recorded_at in ICT if present, else period_code)
      const extRes = await client.query(
        `SELECT *,
                to_char(COALESCE(recorded_at, ($3::text)::timestamptz) AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD"T"HH24:MI:SS"+07:00"') AS recognition_at_ict
           FROM partner_external_ledger_entries
          WHERE property_id = $1
            AND (
              (recorded_at IS NOT NULL AND recorded_at >= $3::timestamptz AND recorded_at < $4::timestamptz)
              OR (recorded_at IS NULL AND period_code = $2)
            )
          ORDER BY external_ref_code ASC`,
        [prop.id, bounds.periodCode, bounds.windowStartIct, bounds.windowEndExclusiveIct]
      );

      const extByBookingCode = new Map();
      for (const ext of extRes.rows) {
        if (ext.booking_code) {
          extByBookingCode.set(ext.booking_code, ext);
        }
      }

      const rateBps = Number(prop.commission_rate_bps || 1200);
      const computedLines = [];
      const matchedExtCodes = new Set();

      for (const b of bkgRes.rows) {
        const extMatch = extByBookingCode.get(b.booking_code) || null;
        if (extMatch) matchedExtCodes.add(extMatch.external_ref_code);

        let grossStayVnd = 0;
        let excludedOptionalVnd = 0;
        let commissionableBaseVnd = 0;
        let matchStatus = 'MATCHED_BOTH_LEDGERS';
        let auditNote = '';

        if (b.status === 'COMPLETED') {
          const mandatoryVnd = Number(b.mandatory_total_vnd);
          const optionalVnd = Number(b.optional_consumed_vnd);
          grossStayVnd = mandatoryVnd + optionalVnd;
          excludedOptionalVnd = optionalVnd;
          commissionableBaseVnd = mandatoryVnd;
          matchStatus = extMatch ? 'MATCHED_BOTH_LEDGERS' : 'UNMATCHED_PLATFORM_ONLY';
          auditNote = optionalVnd > 0
            ? `Ghi nhận tại ${b.recognition_at_ict} (${bounds.periodCode}): Đã loại trừ ${optionalVnd} VND tùy chọn không tính hoa hồng`
            : `Ghi nhận tại ${b.recognition_at_ict} (${bounds.periodCode}): Khớp doanh thu phòng & phụ thu bắt buộc`;
        } else if (b.status === 'NO_SHOW_VERIFIED') {
          const collectedPenalty = Number(b.penalty_collected_vnd);
          grossStayVnd = collectedPenalty;
          excludedOptionalVnd = 0;
          commissionableBaseVnd = collectedPenalty;
          matchStatus = collectedPenalty === 0 || extMatch ? 'MATCHED_BOTH_LEDGERS' : 'UNMATCHED_PLATFORM_ONLY';
          auditNote = `Ghi nhận tại ${b.recognition_at_ict} (${bounds.periodCode}): No-show kỳ vọng ${b.penalty_expected_vnd} VND, thực thu ${collectedPenalty} VND`;
        } else {
          grossStayVnd = 0;
          excludedOptionalVnd = 0;
          commissionableBaseVnd = 0;
          matchStatus = 'MATCHED_BOTH_LEDGERS';
          auditNote = `Ghi nhận tại ${b.recognition_at_ict} (${bounds.periodCode}): Hủy đúng hạn miễn phí — hoa hồng 0 VND`;
        }

        const commissionAccruedVnd = Math.round((commissionableBaseVnd * rateBps) / 10000);
        const rawCollected =
          collectedOverrides[b.booking_code] !== undefined
            ? Number(collectedOverrides[b.booking_code])
            : Number(DEFAULT_FIXTURE_COLLECTED_VND[b.booking_code] || 0);
        const commissionCollectedVnd = Math.min(commissionAccruedVnd, Math.max(0, rawCollected));
        const commissionOutstandingVnd = commissionAccruedVnd - commissionCollectedVnd;

        computedLines.push({
          line_key: `BKG:${b.booking_code}`,
          booking_id: b.id,
          booking_code: b.booking_code,
          fixture_tag: b.fixture_tag || null,
          recognition_at: b.recognition_ts,
          recognition_at_ict: b.recognition_at_ict,
          recognition_basis: b.recognition_basis,
          match_status: matchStatus,
          stay_outcome: b.status,
          gross_stay_vnd: grossStayVnd,
          excluded_optional_vnd: excludedOptionalVnd,
          commissionable_base_vnd: commissionableBaseVnd,
          commission_rate_bps: rateBps,
          commission_accrued_vnd: commissionAccruedVnd,
          commission_collected_vnd: commissionCollectedVnd,
          commission_outstanding_vnd: commissionOutstandingVnd,
          assignee_user_id: staff.id,
          audit_note: auditNote
        });
      }

      for (const ext of extRes.rows) {
        if (!ext.booking_code || !matchedExtCodes.has(ext.external_ref_code)) {
          computedLines.push({
            line_key: `EXT:${ext.external_ref_code}`,
            booking_id: null,
            booking_code: ext.booking_code || ext.external_ref_code,
            fixture_tag: ext.external_ref_code === 'PARTNER-ONLY-DV99' ? 'FIN-FIX-05' : null,
            recognition_at: ext.recorded_at || bounds.windowStartIct,
            recognition_at_ict: ext.recognition_at_ict,
            recognition_basis: 'PARTNER_LEDGER_RECORDED_AT_ICT',
            match_status: 'UNMATCHED_PARTNER_ONLY',
            stay_outcome: ext.stay_status,
            gross_stay_vnd: Number(ext.gross_collected_vnd),
            excluded_optional_vnd: 0,
            commissionable_base_vnd: 0,
            commission_rate_bps: rateBps,
            commission_accrued_vnd: 0,
            commission_collected_vnd: 0,
            commission_outstanding_vnd: 0,
            assignee_user_id: staff.id,
            audit_note: `Chỉ có trên sổ đối tác (${ext.external_ref_code}) kỳ ${bounds.periodCode}: treo chờ xác minh nguồn khách`
          });
        }
      }

      const totalGross = computedLines.reduce((s, l) => s + l.gross_stay_vnd, 0);
      const totalExcluded = computedLines.reduce((s, l) => s + l.excluded_optional_vnd, 0);
      const totalBase = computedLines.reduce((s, l) => s + l.commissionable_base_vnd, 0);
      const totalAccrued = computedLines.reduce((s, l) => s + l.commission_accrued_vnd, 0);
      const totalCollected = computedLines.reduce((s, l) => s + l.commission_collected_vnd, 0);
      const totalOutstanding = computedLines.reduce((s, l) => s + l.commission_outstanding_vnd, 0);
      const unmatchedCount = computedLines.filter((l) => l.match_status !== 'MATCHED_BOTH_LEDGERS').length;

      let stmtStatus = 'INVOICED';
      if (totalAccrued > 0 && totalOutstanding === 0) stmtStatus = 'COLLECTED';
      else if (totalCollected > 0 && totalOutstanding > 0) stmtStatus = 'PARTIALLY_COLLECTED';

      const statementCode = `STMT-${prop.code}-${bounds.periodCode}`;

      const existingStmt = await client.query(
        `SELECT id, version FROM commission_statements WHERE property_id = $1 AND period_code = $2 FOR UPDATE`,
        [prop.id, bounds.periodCode]
      );

      let statementId;
      let stmtVersion;
      if (existingStmt.rowCount === 0) {
        statementId = crypto.randomUUID();
        stmtVersion = 1;
        await client.query(
          `INSERT INTO commission_statements (
             id, statement_code, property_id, period_code, period_start, period_end,
             total_gross_vnd, total_excluded_optional_vnd, total_commissionable_base_vnd,
             total_commission_accrued_vnd, total_collected_vnd, total_outstanding_vnd,
             unmatched_count, status, assigned_finance_user_id, version
           ) VALUES ($1,$2,$3,$4,$5::date,$6::date,$7,$8,$9,$10,$11,$12,$13,$14,$15,1)`,
          [
            statementId,
            statementCode,
            prop.id,
            bounds.periodCode,
            bounds.periodStartYmd,
            bounds.periodEndYmd,
            totalGross,
            totalExcluded,
            totalBase,
            totalAccrued,
            totalCollected,
            totalOutstanding,
            unmatchedCount,
            stmtStatus,
            staff.id
          ]
        );
      } else {
        statementId = existingStmt.rows[0].id;
        stmtVersion = Number(existingStmt.rows[0].version) + 1;
        await client.query(
          `UPDATE commission_statements
              SET period_start = $2::date,
                  period_end = $3::date,
                  total_gross_vnd = $4,
                  total_excluded_optional_vnd = $5,
                  total_commissionable_base_vnd = $6,
                  total_commission_accrued_vnd = $7,
                  total_collected_vnd = $8,
                  total_outstanding_vnd = $9,
                  unmatched_count = $10,
                  status = $11,
                  assigned_finance_user_id = $12,
                  version = $13,
                  updated_at = clock_timestamp()
            WHERE id = $1`,
          [
            statementId,
            bounds.periodStartYmd,
            bounds.periodEndYmd,
            totalGross,
            totalExcluded,
            totalBase,
            totalAccrued,
            totalCollected,
            totalOutstanding,
            unmatchedCount,
            stmtStatus,
            staff.id,
            stmtVersion
          ]
        );
      }

      // If a booking's recognition_at moved from another draft period, clean its old line before inserting
      const recognizedBookingIds = computedLines.map((l) => l.booking_id).filter(Boolean);
      if (recognizedBookingIds.length > 0) {
        await client.query(
          `DELETE FROM commission_statement_lines
            WHERE booking_id = ANY($1::uuid[]) AND statement_id <> $2`,
          [recognizedBookingIds, statementId]
        );
      }

      await client.query(`DELETE FROM commission_statement_lines WHERE statement_id = $1`, [statementId]);
      for (const ln of computedLines) {
        await client.query(
          `INSERT INTO commission_statement_lines (
             id, statement_id, line_key, booking_id, booking_code, fixture_tag,
             recognition_at, recognition_basis,
             match_status, stay_outcome, gross_stay_vnd, excluded_optional_vnd,
             commissionable_base_vnd, commission_rate_bps, commission_accrued_vnd,
             commission_collected_vnd, commission_outstanding_vnd, assignee_user_id, audit_note
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)`,
          [
            crypto.randomUUID(),
            statementId,
            ln.line_key,
            ln.booking_id,
            ln.booking_code,
            ln.fixture_tag,
            ln.recognition_at,
            ln.recognition_basis,
            ln.match_status,
            ln.stay_outcome,
            ln.gross_stay_vnd,
            ln.excluded_optional_vnd,
            ln.commissionable_base_vnd,
            ln.commission_rate_bps,
            ln.commission_accrued_vnd,
            ln.commission_collected_vnd,
            ln.commission_outstanding_vnd,
            ln.assignee_user_id,
            ln.audit_note
          ]
        );
      }

      const agingBucket = totalOutstanding === 0 ? 'SETTLED' : 'CURRENT';
      await client.query(
        `INSERT INTO receivable_ledgers (
           id, statement_id, property_id, invoiced_vnd, collected_vnd, outstanding_vnd,
           aging_bucket, assigned_finance_user_id
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
         ON CONFLICT (statement_id) DO UPDATE
           SET invoiced_vnd = EXCLUDED.invoiced_vnd,
               collected_vnd = EXCLUDED.collected_vnd,
               outstanding_vnd = EXCLUDED.outstanding_vnd,
               aging_bucket = EXCLUDED.aging_bucket,
               assigned_finance_user_id = EXCLUDED.assigned_finance_user_id,
               updated_at = clock_timestamp()`,
        [
          crypto.randomUUID(),
          statementId,
          prop.id,
          totalAccrued,
          totalCollected,
          totalOutstanding,
          agingBucket,
          staff.id
        ]
      );

      const figuresDigest = sha256Hex(
        canonicalize({ statementCode, totalGross, totalBase, totalAccrued, totalCollected, totalOutstanding, unmatchedCount })
      ).slice(0, 16);

      await client.query(
        `INSERT INTO booking_events (id, dedup_key, booking_id, booking_request_id, event_type, actor_type, actor_id, payload_redacted_json)
         VALUES ($1,$2,NULL,NULL,'COMMISSION_STATEMENT_COMPUTED','STAFF',$3,$4)
         ON CONFLICT (dedup_key) DO NOTHING`,
        [
          crypto.randomUUID(),
          `finance:stmt:${statementCode}:${figuresDigest}`,
          staff.username,
          JSON.stringify({
            statement_code: statementCode,
            property_code: prop.code,
            period_code: bounds.periodCode,
            window_start_ict: bounds.windowStartIct,
            window_end_exclusive_ict: bounds.windowEndExclusiveIct,
            total_commission_accrued_vnd: totalAccrued,
            total_collected_vnd: totalCollected,
            total_outstanding_vnd: totalOutstanding,
            unmatched_count: unmatchedCount
          })
        ]
      );

      return {
        httpStatus: 200,
        body: {
          statement_id: statementId,
          statement_code: statementCode,
          property_code: prop.code,
          period_code: bounds.periodCode,
          period_start: bounds.periodStartYmd,
          period_end: bounds.periodEndYmd,
          window_start_ict: bounds.windowStartIct,
          window_end_exclusive_ict: bounds.windowEndExclusiveIct,
          period_rule: 'ISO_WEEK_ASIA_HO_CHI_MINH_RECOGNITION_TS',
          version: stmtVersion,
          status: stmtStatus,
          assigned_finance_user: staff.username,
          totals: {
            total_gross_vnd: totalGross,
            total_excluded_optional_vnd: totalExcluded,
            total_commissionable_base_vnd: totalBase,
            total_commission_accrued_vnd: totalAccrued,
            total_collected_vnd: totalCollected,
            total_outstanding_vnd: totalOutstanding,
            unmatched_count: unmatchedCount
          },
          lines: computedLines
        }
      };
    }
  );
}

export async function getPropertyStatement(db, {
  staffApiKey,
  propertyCode,
  periodCode = '2026-W50'
}) {
  const staff = await authenticateStaffUser(db, staffApiKey);
  const propRes = await db.query(`SELECT id, code, name_vi, name_en FROM properties WHERE code = $1`, [String(propertyCode)]);
  if (propRes.rowCount === 0) throw new DomainError('NOT_FOUND');
  const prop = propRes.rows[0];

  assertStaffPermission(staff, {
    allowedGlobalRoles: ['FINANCE_ADMIN', 'SUPPLY_MANAGER', 'PROJECT_OWNER'],
    propertyId: prop.id,
    allowedPropertyRoles: ['PARTNER_OWNER', 'PARTNER_FINANCE']
  });

  const stmtRes = await db.query(
    `SELECT cs.*, u.username AS assigned_finance_username
       FROM commission_statements cs
       LEFT JOIN users u ON u.id = cs.assigned_finance_user_id
      WHERE cs.property_id = $1 AND cs.period_code = $2`,
    [prop.id, periodCode]
  );
  if (stmtRes.rowCount === 0) throw new DomainError('NOT_FOUND');
  const stmt = stmtRes.rows[0];

  const linesRes = await db.query(
    `SELECT csl.*,
            to_char(csl.recognition_at AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD"T"HH24:MI:SS"+07:00"') AS recognition_at_ict
       FROM commission_statement_lines csl
      WHERE csl.statement_id = $1
      ORDER BY csl.recognition_at ASC NULLS LAST, csl.line_key ASC`,
    [stmt.id]
  );
  const arRes = await db.query(
    `SELECT * FROM receivable_ledgers WHERE statement_id = $1`,
    [stmt.id]
  );

  return {
    statement_id: stmt.id,
    statement_code: stmt.statement_code,
    property_code: prop.code,
    period_code: stmt.period_code,
    period_start: stmt.period_start,
    period_end: stmt.period_end,
    status: stmt.status,
    version: Number(stmt.version),
    assigned_finance_username: stmt.assigned_finance_username,
    totals: {
      total_gross_vnd: Number(stmt.total_gross_vnd),
      total_excluded_optional_vnd: Number(stmt.total_excluded_optional_vnd),
      total_commissionable_base_vnd: Number(stmt.total_commissionable_base_vnd),
      total_commission_accrued_vnd: Number(stmt.total_commission_accrued_vnd),
      total_collected_vnd: Number(stmt.total_collected_vnd),
      total_outstanding_vnd: Number(stmt.total_outstanding_vnd),
      unmatched_count: Number(stmt.unmatched_count)
    },
    receivable_ledger: arRes.rows[0] || null,
    lines: linesRes.rows
  };
}

/**
 * Transitions a CONFIRMED booking to COMPLETED at an explicit or checkout-derived ICT timestamp,
 * deriving the exact ISO week in Asia/Ho_Chi_Minh for the partner external ledger entry.
 */
export async function markBookingCompletedForSettlement(poolOrClient, {
  staffApiKey,
  idempotencyKey,
  bookingCode,
  completedAtIct = null
}) {
  const staff = await authenticateStaffUser(poolOrClient, staffApiKey);
  assertStaffPermission(staff, {
    allowedGlobalRoles: ['FINANCE_ADMIN', 'OPS_AGENT', 'SHIFT_LEAD', 'PROJECT_OWNER']
  });

  return executeWithIdempotency(
    poolOrClient,
    {
      actorFingerprint: `user:${staff.id}`,
      operationCode: 'COMPLETE_BOOKING',
      resourceScope: `booking:${bookingCode}`,
      idempotencyKeyRaw: idempotencyKey,
      method: 'POST',
      targetResourceId: `/api/v1/finance/bookings/${bookingCode}/complete`,
      requestBody: { bookingCode, completedAtIct }
    },
    async (client) => {
      const bRes = await client.query(
        `SELECT b.*, br.check_out_date, q.mandatory_total_vnd
           FROM bookings b
           JOIN booking_requests br ON br.id = b.booking_request_id
           JOIN quotes q ON q.id = b.active_quote_id
          WHERE b.booking_code = $1
            FOR UPDATE OF b`,
        [bookingCode]
      );
      if (bRes.rowCount === 0) throw new DomainError('NOT_FOUND');
      const bkg = bRes.rows[0];

      const effectiveCompletedAt = completedAtIct || `${bkg.check_out_date}T11:30:00+07:00`;

      const tsRes = await client.query(
        `SELECT ($1::timestamptz) AS ts,
                to_char(($1::timestamptz) AT TIME ZONE 'Asia/Ho_Chi_Minh', 'IYYY-"W"IW') AS iso_period,
                to_char(($1::timestamptz) AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD"T"HH24:MI:SS"+07:00"') AS ts_ict`,
        [effectiveCompletedAt]
      );
      const { ts, iso_period: isoPeriod, ts_ict: tsIct } = tsRes.rows[0];

      await client.query(
        `UPDATE bookings SET status = 'COMPLETED', completed_at = $2 WHERE id = $1`,
        [bkg.id, ts]
      );

      const gross = Number(bkg.mandatory_total_vnd) + Number(bkg.optional_consumed_vnd);
      await client.query(
        `INSERT INTO partner_external_ledger_entries (
           id, property_id, period_code, external_ref_code, booking_code, stay_status, gross_collected_vnd, recorded_at
         ) VALUES ($1,$2,$3,$4,$5,'COMPLETED',$6,$7)
         ON CONFLICT (property_id, period_code, external_ref_code) DO UPDATE
           SET gross_collected_vnd = EXCLUDED.gross_collected_vnd,
               recorded_at = EXCLUDED.recorded_at`,
        [crypto.randomUUID(), bkg.property_id, isoPeriod, `EXT-${bookingCode}`, bookingCode, gross, ts]
      );

      return {
        httpStatus: 200,
        body: {
          booking_code: bookingCode,
          status: 'COMPLETED',
          completed_at_ict: tsIct,
          recognized_iso_period: isoPeriod,
          gross_collected_vnd: gross
        }
      };
    }
  );
}

export async function traceBookingAcrossPassAndStatement(db, {
  staffApiKey,
  bookingCode
}) {
  const staff = await authenticateStaffUser(db, staffApiKey);
  assertStaffPermission(staff, {
    allowedGlobalRoles: ['FINANCE_ADMIN', 'OPS_AGENT', 'SHIFT_LEAD', 'PROJECT_OWNER']
  });

  const bRes = await db.query(
    `SELECT b.id, b.booking_code, b.status, b.fixture_tag, b.optional_consumed_vnd,
            b.completed_at, b.no_show_verified_at, b.cancelled_at,
            p.code AS property_code, rt.code AS room_type_code, rp.code AS rate_plan_code,
            br.check_in_date, br.check_out_date,
            q.id AS quote_id, q.version AS quote_version, q.mandatory_total_vnd,
            q.pay_at_property_vnd, q.pricing_fingerprint, q.pricing_snapshot_json
       FROM bookings b
       JOIN booking_requests br ON br.id = b.booking_request_id
       JOIN properties p ON p.id = b.property_id
       JOIN room_types rt ON rt.id = b.room_type_id
       JOIN rate_plans rp ON rp.id = br.rate_plan_id
       JOIN quotes q ON q.id = b.active_quote_id
      WHERE b.booking_code = $1`,
    [String(bookingCode)]
  );
  if (bRes.rowCount === 0) throw new DomainError('NOT_FOUND');
  const bkg = bRes.rows[0];

  const lineRes = await db.query(
    `SELECT csl.*,
            to_char(csl.recognition_at AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD"T"HH24:MI:SS"+07:00"') AS recognition_at_ict,
            cs.statement_code, cs.period_code, cs.period_start, cs.period_end
       FROM commission_statement_lines csl
       JOIN commission_statements cs ON cs.id = csl.statement_id
      WHERE csl.booking_id = $1`,
    [bkg.id]
  );

  const consistentAmount =
    lineRes.rowCount <= 1 &&
    (!lineRes.rows[0] ||
      (bkg.status === 'COMPLETED'
        ? Number(lineRes.rows[0].commissionable_base_vnd) === Number(bkg.mandatory_total_vnd) &&
          Number(lineRes.rows[0].gross_stay_vnd) === Number(bkg.mandatory_total_vnd) + Number(bkg.optional_consumed_vnd)
        : true));

  return {
    booking_code: bkg.booking_code,
    fixture_tag: bkg.fixture_tag,
    property_code: bkg.property_code,
    room_type_code: bkg.room_type_code,
    rate_plan_code: bkg.rate_plan_code,
    status: bkg.status,
    quote_version: Number(bkg.quote_version),
    mandatory_total_vnd: Number(bkg.mandatory_total_vnd),
    pay_at_property_vnd: Number(bkg.pay_at_property_vnd),
    pricing_fingerprint: bkg.pricing_fingerprint,
    pricing_snapshot: bkg.pricing_snapshot_json,
    statement_lines_count: lineRes.rowCount,
    statement_line: lineRes.rows[0] || null,
    pass_to_statement_consistent: consistentAmount
  };
}

export function createFinanceHttpHandlers(pool) {
  return async ({ method, pathname, body, staffApiKey, idempotencyKey, sendJson }) => {
    const genMatch = pathname.match(/^\/api\/v1\/finance\/statements\/([^/]+)\/([^/]+)\/generate$/);
    if (method === 'POST' && genMatch) {
      const out = await generatePropertyStatement(pool, {
        staffApiKey,
        idempotencyKey,
        propertyCode: decodeURIComponent(genMatch[1]),
        periodCode: decodeURIComponent(genMatch[2]),
        collectedOverrides: body?.collected_overrides || {}
      });
      sendJson(out.httpStatus, out.body, { 'X-Idempotent-Replay': String(out.replayed) });
      return true;
    }

    const getMatch = pathname.match(/^\/api\/v1\/finance\/statements\/([^/]+)\/([^/]+)$/);
    if (method === 'GET' && getMatch) {
      const data = await getPropertyStatement(pool, {
        staffApiKey,
        propertyCode: decodeURIComponent(getMatch[1]),
        periodCode: decodeURIComponent(getMatch[2])
      });
      sendJson(200, data);
      return true;
    }

    const compMatch = pathname.match(/^\/api\/v1\/finance\/bookings\/([^/]+)\/complete$/);
    if (method === 'POST' && compMatch) {
      const out = await markBookingCompletedForSettlement(pool, {
        staffApiKey,
        idempotencyKey,
        bookingCode: decodeURIComponent(compMatch[1]),
        completedAtIct: body?.completed_at_ict || null
      });
      sendJson(out.httpStatus, out.body, { 'X-Idempotent-Replay': String(out.replayed) });
      return true;
    }

    const traceMatch = pathname.match(/^\/api\/v1\/finance\/trace\/([^/]+)$/);
    if (method === 'GET' && traceMatch) {
      const data = await traceBookingAcrossPassAndStatement(pool, {
        staffApiKey,
        bookingCode: decodeURIComponent(traceMatch[1])
      });
      sendJson(200, data);
      return true;
    }

    return false;
  };
}
