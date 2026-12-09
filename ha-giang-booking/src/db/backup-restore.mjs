import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import {
  REPO_ROOT,
  getAdminConnectionString,
  getDbConnectionStringForName,
  runMigrations
} from './pg-manager.mjs';
import { sha256Hex } from '../security/crypto-redact.mjs';

const { Client, Pool } = pg;

const BACKUP_TABLES_IN_FK_ORDER = [
  'destinations',
  'destination_aliases',
  'users',
  'properties',
  'property_memberships',
  'property_verifications',
  'room_types',
  'physical_rooms',
  'inventory_days',
  'rate_plans',
  'rate_days',
  'fee_rules',
  'booking_requests',
  'holds',
  'hold_nights',
  'quotes',
  'quote_items',
  'bookings',
  'manual_unit_commitments',
  'booking_amendments',
  'guest_access_tokens',
  'idempotency_records',
  'booking_events',
  'outbox_messages',
  'ops_cases',
  'partner_external_ledger_entries',
  'commission_statements',
  'commission_statement_lines',
  'receivable_ledgers',
  'partner_payout_accounts',
  'consent_records'
];

async function collectVerificationSnapshot(db) {
  const counts = {};
  for (const tbl of ['bookings', 'booking_requests', 'quotes', 'booking_events', 'outbox_messages']) {
    const r = await db.query(`SELECT COUNT(*)::int AS cnt FROM ${tbl}`);
    counts[tbl] = Number(r.rows[0].cnt);
  }

  const invRes = await db.query(
    `SELECT COALESCE(SUM(allocated_units), 0)::int AS allocated_sum,
            COALESCE(SUM(held_units), 0)::int AS held_sum,
            COALESCE(SUM(confirmed_units), 0)::int AS confirmed_sum
       FROM inventory_days`
  );

  const hgInvRes = await db.query(
    `SELECT COALESCE(SUM(iday.allocated_units), 0)::int AS allocated_sum,
            COALESCE(SUM(iday.held_units), 0)::int AS held_sum,
            COALESCE(SUM(iday.confirmed_units), 0)::int AS confirmed_sum
       FROM inventory_days iday
       JOIN room_types rt ON rt.id = iday.room_type_id
       JOIN properties p ON p.id = rt.property_id
      WHERE p.code = 'MOCK-HG-01'`
  );

  const dvInvRes = await db.query(
    `SELECT COALESCE(SUM(iday.allocated_units), 0)::int AS allocated_sum,
            COALESCE(SUM(iday.held_units), 0)::int AS held_sum,
            COALESCE(SUM(iday.confirmed_units), 0)::int AS confirmed_sum
       FROM inventory_days iday
       JOIN room_types rt ON rt.id = iday.room_type_id
       JOIN properties p ON p.id = rt.property_id
      WHERE p.code = 'MOCK-DV-02'`
  );

  const manRes = await db.query(
    `SELECT COALESCE(COUNT(*) FILTER (WHERE state = 'HELD'), 0)::int AS held_count,
            COALESCE(COUNT(*) FILTER (WHERE state = 'CONFIRMED'), 0)::int AS confirmed_count,
            COALESCE(COUNT(*) FILTER (WHERE state = 'RELEASED'), 0)::int AS released_count
       FROM manual_unit_commitments`
  );

  const manRowsRes = await db.query(
    `SELECT p.code AS property_code,
            pr.unit_code,
            muc.stay_date,
            muc.state,
            muc.hold_id,
            muc.booking_id,
            b.booking_code,
            h.status AS hold_status,
            to_char(h.expires_at AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD"T"HH24:MI:SS.MS"+07:00"') AS hold_expires_at_ict
       FROM manual_unit_commitments muc
       JOIN physical_rooms pr ON pr.id = muc.physical_room_id
       JOIN room_types rt ON rt.id = pr.room_type_id
       JOIN properties p ON p.id = rt.property_id
       JOIN holds h ON h.id = muc.hold_id
       LEFT JOIN bookings b ON b.id = muc.booking_id
      ORDER BY p.code ASC, pr.unit_code ASC, muc.stay_date ASC, muc.state ASC, muc.id ASC`
  );

  const finRes = await db.query(
    `SELECT COUNT(*)::int AS statements_count,
            COALESCE(SUM(total_commission_accrued_vnd), 0)::int AS accrued_sum_vnd,
            COALESCE(SUM(total_collected_vnd), 0)::int AS collected_sum_vnd,
            COALESCE(SUM(total_outstanding_vnd), 0)::int AS outstanding_sum_vnd
       FROM commission_statements`
  );

  const arRes = await db.query(
    `SELECT COALESCE(SUM(invoiced_vnd), 0)::int AS ar_invoiced_vnd,
            COALESCE(SUM(collected_vnd), 0)::int AS ar_collected_vnd,
            COALESCE(SUM(outstanding_vnd), 0)::int AS ar_outstanding_vnd
       FROM receivable_ledgers`
  );

  const sinkViolations = await db.query(
    `SELECT COUNT(*)::int AS bad_cnt
       FROM outbox_messages
      WHERE sandbox_sink_locked IS DISTINCT FROM true
         OR recipient_sink_mailbox NOT LIKE '%@sandbox.local'`
  );

  return {
    counts,
    inventory_ledger: invRes.rows[0],
    ha_giang_allocation_ledger: hgInvRes.rows[0],
    dong_van_allocation_ledger: dvInvRes.rows[0],
    manual_unit_ledger: manRes.rows[0],
    manual_unit_commitments_rows: manRowsRes.rows,
    reconciliation: finRes.rows[0],
    receivable_ledger: arRes.rows[0],
    non_sink_outbox_rows: Number(sinkViolations.rows[0].bad_cnt)
  };
}

function diffManualRows(srcRows, dstRows) {
  const srcSet = new Set(srcRows.map((r) => JSON.stringify(r)));
  const dstSet = new Set(dstRows.map((r) => JSON.stringify(r)));
  const diffs = [];
  for (const s of srcSet) {
    if (!dstSet.has(s)) diffs.push({ side: 'ONLY_IN_SOURCE', row: JSON.parse(s) });
  }
  for (const d of dstSet) {
    if (!srcSet.has(d)) diffs.push({ side: 'ONLY_IN_RESTORED', row: JSON.parse(d) });
  }
  return diffs;
}

/**
 * AT-08 & Task 4B: Exports full logical backup of source sandbox DB, creates an isolated separate PostgreSQL 16
 * database (hgb_restore_verify), runs migrations from empty DB, restores all rows preserving append-only
 * booking_events and dual inventory ledgers (including CONFIRMED / HELD / RELEASED Đồng Văn commitments),
 * verifies 0 differing rows, verifies sink lock constraint, and optionally executes post-restore API commands!
 */
export async function backupAndRestoreToSeparateSandboxDb({
  sourcePool,
  targetDbName = 'hgb_restore_verify',
  backupFilePath = path.join(REPO_ROOT, '.pg-data', 'backups', 'hgb_02a_logical_backup.json'),
  onAfterRestoreVerify = null
}) {
  const tablesDump = {};
  for (const tbl of BACKUP_TABLES_IN_FK_ORDER) {
    const res = await sourcePool.query(`SELECT * FROM ${tbl}`);
    tablesDump[tbl] = res.rows;
  }

  const serializedTables = JSON.stringify(tablesDump);
  const backupBundle = {
    format: 'HGB-02A1-PG16-LOGICAL-BACKUP-V2',
    created_at: new Date().toISOString(),
    sha256: sha256Hex(serializedTables),
    tables: tablesDump
  };

  fs.mkdirSync(path.dirname(backupFilePath), { recursive: true });
  fs.writeFileSync(backupFilePath, JSON.stringify(backupBundle, null, 2), 'utf8');

  const adminClient = new Client({ connectionString: getAdminConnectionString() });
  await adminClient.connect();
  try {
    await adminClient.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
      [targetDbName]
    );
    await adminClient.query(`DROP DATABASE IF EXISTS "${targetDbName}"`);
    await adminClient.query(`CREATE DATABASE "${targetDbName}"`);
  } finally {
    await adminClient.end();
  }

  const restoreConnStr = getDbConnectionStringForName(targetDbName);
  const restoreClient = new Client({ connectionString: restoreConnStr });
  await restoreClient.connect();
  await restoreClient.query("SET TIME ZONE 'Asia/Ho_Chi_Minh'");

  let restorePool = null;
  try {
    const appliedMigrations = await runMigrations(restoreClient);

    const loadedBundle = JSON.parse(fs.readFileSync(backupFilePath, 'utf8'));
    const verifyHash = sha256Hex(JSON.stringify(loadedBundle.tables));
    if (verifyHash !== loadedBundle.sha256) {
      throw new Error('BACKUP_CHECKSUM_MISMATCH');
    }

    await restoreClient.query('BEGIN');
    const deferredActiveQuotes = [];

    for (const tbl of BACKUP_TABLES_IN_FK_ORDER) {
      const rows = loadedBundle.tables[tbl] || [];
      for (const rawRow of rows) {
        const row = { ...rawRow };
        if (tbl === 'booking_requests' && row.active_quote_id) {
          deferredActiveQuotes.push({ id: row.id, active_quote_id: row.active_quote_id });
          row.active_quote_id = null;
        }
        const cols = Object.keys(row);
        const placeholders = cols.map((_, idx) => `$${idx + 1}`).join(', ');
        const vals = cols.map((c) => {
          const v = row[c];
          if (v !== null && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date)) {
            return JSON.stringify(v);
          }
          return v;
        });
        await restoreClient.query(
          `INSERT INTO ${tbl} (${cols.map((c) => `"${c}"`).join(', ')}) VALUES (${placeholders})`,
          vals
        );
      }
    }

    for (const dq of deferredActiveQuotes) {
      await restoreClient.query(
        `UPDATE booking_requests SET active_quote_id = $2 WHERE id = $1`,
        [dq.id, dq.active_quote_id]
      );
    }
    await restoreClient.query('COMMIT');

    // Prove restored outbox constraint strictly locks mailbox to sandbox sink!
    let sinkLockConstraintEnforced = false;
    await restoreClient.query('BEGIN');
    try {
      await restoreClient.query(
        `INSERT INTO outbox_messages (
           id, dedup_key, aggregate_type, aggregate_id, channel,
           recipient_redacted, recipient_sink_mailbox, template_code, payload_json, sandbox_sink_locked
         ) VALUES (
           '00000000-0000-4000-8000-000000000099', 'test:bad_sink', 'TEST',
           '00000000-0000-4000-8000-000000000099', 'EMAIL', 'x@y', 'real@example.com',
           'TEST', '{}'::jsonb, false
         )`
      );
    } catch (err) {
      if (err.code === '23514') {
        sinkLockConstraintEnforced = true;
      }
    } finally {
      await restoreClient.query('ROLLBACK');
    }

    // Prove restored booking_events immutability trigger is active!
    let eventsImmutabilityEnforced = false;
    await restoreClient.query('BEGIN');
    try {
      await restoreClient.query(`DELETE FROM booking_events`);
    } catch (err) {
      if (String(err.message).includes('BOOKING_EVENTS_IMMUTABLE')) {
        eventsImmutabilityEnforced = true;
      }
    } finally {
      await restoreClient.query('ROLLBACK');
    }

    const sourceSnap = await collectVerificationSnapshot(sourcePool);
    const restoredSnap = await collectVerificationSnapshot(restoreClient);
    const manualDiffRows = diffManualRows(
      sourceSnap.manual_unit_commitments_rows,
      restoredSnap.manual_unit_commitments_rows
    );

    const parityPassed =
      JSON.stringify(sourceSnap) === JSON.stringify(restoredSnap) &&
      manualDiffRows.length === 0 &&
      restoredSnap.non_sink_outbox_rows === 0 &&
      restoredSnap.dong_van_allocation_ledger.allocated_sum === 0 &&
      restoredSnap.dong_van_allocation_ledger.held_sum === 0 &&
      restoredSnap.dong_van_allocation_ledger.confirmed_sum === 0 &&
      sinkLockConstraintEnforced &&
      eventsImmutabilityEnforced;

    let postRestoreBehavioralEvidence = null;
    if (onAfterRestoreVerify) {
      restorePool = new Pool({ connectionString: restoreConnStr, max: 8 });
      await restorePool.query("SET TIME ZONE 'Asia/Ho_Chi_Minh'");
      postRestoreBehavioralEvidence = await onAfterRestoreVerify({
        restorePool,
        restoreConnStr,
        collectSnapshot: () => collectVerificationSnapshot(restorePool)
      });
    }

    return {
      target_db_name: targetDbName,
      backup_sha256: loadedBundle.sha256,
      applied_migrations_on_restore: appliedMigrations,
      source_snapshot: sourceSnap,
      restored_snapshot: restoredSnap,
      manual_ledger_diff_row_count: manualDiffRows.length,
      manual_ledger_diff_rows: manualDiffRows,
      sink_lock_constraint_enforced: sinkLockConstraintEnforced,
      booking_events_immutability_enforced: eventsImmutabilityEnforced,
      parity_passed: parityPassed,
      post_restore_behavioral_verification: postRestoreBehavioralEvidence
    };
  } finally {
    if (restorePool) {
      await restorePool.end().catch(() => {});
    }
    await restoreClient.end();
  }
}
