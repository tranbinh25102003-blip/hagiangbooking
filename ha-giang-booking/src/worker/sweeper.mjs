import crypto from 'node:crypto';

/**
 * Fix 3.3: Deterministic Lock-Ordered Hold & Quote Sweeper.
 * - Always acquires locks in fixed order: booking_requests -> quotes -> holds -> night commitments (stay_date ASC).
 * - Evaluates authoritative PostgreSQL clock_timestamp() AFTER locks are held.
 * - Protects active Quote v2: if an older Quote v1 (SUPERSEDED) expired, checks req.active_quote_id and hold ownership
 *   so a room actively held by unexpired Quote v2 is NEVER prematurely released!
 * - Idempotent with acceptQuote's post-lock expiry branch: UPDATE holds ... WHERE status = 'ACTIVE' ensures strictly 1 release.
 */
export async function sweepSingleRequestHolds(poolOrClient, requestId, { trace = null } = {}) {
  const isPool = typeof poolOrClient.totalCount === 'number' || poolOrClient.constructor?.name === 'Pool';
  const client = isPool ? await poolOrClient.connect() : poolOrClient;
  let txOpen = false;

  const summary = {
    request_id: requestId,
    released_holds: [],
    skipped_already_released: [],
    protected_by_active_quote: []
  };

  try {
    await client.query('BEGIN');
    txOpen = true;
    if (trace) {
      const p = await client.query('SELECT pg_backend_pid() AS pid, clock_timestamp() AS ts');
      trace.pg_backend_pid = p.rows[0].pid;
      trace.begin_at = p.rows[0].ts;
    }

    // 1. Lock booking_requests FOR UPDATE
    const reqRes = await client.query(
      `SELECT br.*, p.code AS prop_code
         FROM booking_requests br
         JOIN properties p ON p.id = br.property_id
        WHERE br.id = $1
          FOR UPDATE OF br`,
      [requestId]
    );
    if (reqRes.rowCount === 0) {
      await client.query('COMMIT');
      txOpen = false;
      return summary;
    }
    const reqRow = reqRes.rows[0];

    // 2. Lock quotes FOR UPDATE (version ASC)
    const quotesRes = await client.query(
      `SELECT * FROM quotes WHERE booking_request_id = $1 ORDER BY version ASC FOR UPDATE`,
      [requestId]
    );
    const quotesById = new Map(quotesRes.rows.map((q) => [q.id, q]));
    const activeQuote = reqRow.active_quote_id ? quotesById.get(reqRow.active_quote_id) : null;

    // 3. Lock holds FOR UPDATE (created_at ASC)
    const holdsRes = await client.query(
      `SELECT * FROM holds WHERE booking_request_id = $1 ORDER BY created_at ASC FOR UPDATE`,
      [requestId]
    );

    for (const holdRow of holdsRes.rows) {
      if (holdRow.status !== 'ACTIVE') {
        summary.skipped_already_released.push(holdRow.id);
        continue;
      }

      // Check if this hold is a temporary amendment hold
      const amendRes = await client.query(
        `SELECT * FROM booking_amendments WHERE temp_hold_id = $1 FOR UPDATE`,
        [holdRow.id]
      );
      const amendRow = amendRes.rows[0] || null;

      if (amendRow) {
        const expChk = await client.query(
          `SELECT (clock_timestamp() >= LEAST($1::timestamptz, $2::timestamptz)) AS is_expired,
                  clock_timestamp() AS now_ts`,
          [amendRow.expires_at, holdRow.expires_at]
        );
        if (!expChk.rows[0].is_expired) {
          summary.protected_by_active_quote.push(holdRow.id);
          continue;
        }

        // Lock night rows in stay_date ASC order
        const hnRes = await client.query(
          `SELECT stay_date FROM hold_nights WHERE hold_id = $1 ORDER BY stay_date ASC`,
          [holdRow.id]
        );
        const dates = hnRes.rows.map((r) => r.stay_date);
        if (dates.length > 0) {
          await client.query(
            `SELECT stay_date FROM inventory_days
              WHERE room_type_id = $1 AND stay_date = ANY($2::date[])
              ORDER BY stay_date ASC FOR UPDATE`,
            [holdRow.room_type_id, dates]
          );
        }

        const rel = await client.query(
          `UPDATE holds SET status = 'RELEASED_EXPIRED', released_at = clock_timestamp()
            WHERE id = $1 AND status = 'ACTIVE'`,
          [holdRow.id]
        );
        if (rel.rowCount === 1) {
          if (dates.length > 0) {
            await client.query(
              `UPDATE inventory_days SET held_units = held_units - 1, version = version + 1
                WHERE room_type_id = $1 AND stay_date = ANY($2::date[])`,
              [holdRow.room_type_id, dates]
            );
          }
          await client.query(`UPDATE booking_amendments SET status = 'EXPIRED' WHERE id = $1 AND status = 'PROPOSED'`, [amendRow.id]);
          await client.query(`UPDATE quotes SET status = 'EXPIRED' WHERE id = $1 AND status = 'ISSUED'`, [amendRow.proposed_quote_id]);
          summary.released_holds.push(holdRow.id);
        }
        continue;
      }

      // Fix 3.3 Guard: If activeQuote owns this hold and activeQuote + hold are STILL UNEXPIRED,
      // NEVER release this hold even if an older SUPERSEDED Quote v1 had an earlier expires_at!
      if (activeQuote && activeQuote.hold_id === holdRow.id && activeQuote.status === 'ISSUED') {
        const activeChk = await client.query(
          `SELECT (clock_timestamp() >= LEAST($1::timestamptz, $2::timestamptz)) AS is_expired,
                  clock_timestamp() AS now_ts`,
          [activeQuote.expires_at, holdRow.expires_at]
        );
        if (!activeChk.rows[0].is_expired) {
          summary.protected_by_active_quote.push(holdRow.id);
          continue;
        }
      } else {
        const holdOnlyChk = await client.query(
          `SELECT (clock_timestamp() >= $1::timestamptz) AS is_expired`,
          [holdRow.expires_at]
        );
        if (!holdOnlyChk.rows[0].is_expired) {
          summary.protected_by_active_quote.push(holdRow.id);
          continue;
        }
      }

      // 4. Lock night ledger rows in stay_date ASC order before releasing
      if (holdRow.hold_source === 'MANUAL_HOST_COMMITMENT') {
        await client.query(
          `SELECT id FROM manual_unit_commitments WHERE hold_id = $1 ORDER BY stay_date ASC FOR UPDATE`,
          [holdRow.id]
        );
      } else {
        await client.query(
          `SELECT stay_date FROM inventory_days
            WHERE room_type_id = $1 AND stay_date IN (SELECT stay_date FROM hold_nights WHERE hold_id = $2)
            ORDER BY stay_date ASC FOR UPDATE`,
          [holdRow.room_type_id, holdRow.id]
        );
      }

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

        if (activeQuote && activeQuote.hold_id === holdRow.id && activeQuote.status === 'ISSUED') {
          await client.query(`UPDATE quotes SET status = 'EXPIRED' WHERE id = $1`, [activeQuote.id]);
        }
        await client.query(
          `UPDATE booking_requests SET status = 'REVERIFY_REQUIRED' WHERE id = $1 AND status = 'QUOTED'`,
          [reqRow.id]
        );

        await client.query(
          `INSERT INTO booking_events (id, dedup_key, booking_id, booking_request_id, event_type, actor_type, actor_id, payload_redacted_json)
           VALUES ($1,$2,NULL,$3,'HOLD_EXPIRED_RELEASED','WORKER_SWEEPER','sweeper',$4)
           ON CONFLICT (dedup_key) DO NOTHING`,
          [
            crypto.randomUUID(),
            `hold:expired:${holdRow.id}`,
            reqRow.id,
            JSON.stringify({ hold_id: holdRow.id, request_code: reqRow.request_code })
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

        summary.released_holds.push(holdRow.id);
      } else {
        summary.skipped_already_released.push(holdRow.id);
      }
    }

    if (trace) {
      const c = await client.query('SELECT clock_timestamp() AS ts');
      trace.commit_at = c.rows[0].ts;
    }
    await client.query('COMMIT');
    txOpen = false;
    return summary;
  } catch (err) {
    if (txOpen) {
      await client.query('ROLLBACK').catch(() => {});
    }
    throw err;
  } finally {
    if (isPool && typeof client.release === 'function') {
      client.release();
    }
  }
}

export async function runExpiredHoldsSweeper(pool) {
  const candidates = await pool.query(
    `SELECT DISTINCT booking_request_id
       FROM (
         SELECT booking_request_id FROM holds WHERE status = 'ACTIVE' AND expires_at <= clock_timestamp()
         UNION
         SELECT booking_request_id FROM quotes WHERE hold_id IS NOT NULL AND expires_at <= clock_timestamp() AND status IN ('ISSUED', 'SUPERSEDED')
       ) c`
  );

  const results = [];
  for (const row of candidates.rows) {
    const res = await sweepSingleRequestHolds(pool, row.booking_request_id);
    results.push(res);
  }

  return {
    scanned_requests: candidates.rowCount,
    released_total: results.reduce((s, r) => s + r.released_holds.length, 0),
    protected_by_active_quote_total: results.reduce((s, r) => s + r.protected_by_active_quote.length, 0),
    skipped_already_released_total: results.reduce((s, r) => s + r.skipped_already_released.length, 0),
    details: results
  };
}
