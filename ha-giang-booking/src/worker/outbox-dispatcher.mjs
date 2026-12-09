/**
 * Outbox Worker Dispatcher to Local Sandbox SMTP Sink (PR 3 & AT-05).
 * - Decouples email/alert delivery retries from booking state (bookings stay CONFIRMED even if SMTP fails).
 * - Tracks attempt_count, last_error, next_retry_at, and DEAD_LETTER threshold.
 * - Supports simulateCrashAfterSmtpAcceptBeforeDbAck to prove crash recovery & single logical booking/event.
 */
export async function dispatchPendingOutboxMessages(pool, smtpSink, {
  batchSize = 25,
  retryDelaySeconds = 0.1,
  maxAttempts = 5,
  simulateCrashAfterSmtpAcceptBeforeDbAck = false
} = {}) {
  const summary = {
    processed: 0,
    sent: 0,
    failed_retrying: 0,
    dead_letter: 0,
    errors: []
  };

  const candidatesRes = await pool.query(
    `SELECT id
       FROM outbox_messages
      WHERE status IN ('PENDING', 'FAILED_RETRYING')
        AND next_retry_at <= clock_timestamp()
      ORDER BY created_at ASC
      LIMIT $1`,
    [batchSize]
  );

  for (const cand of candidatesRes.rows) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const lockRes = await client.query(
        `SELECT *
           FROM outbox_messages
          WHERE id = $1
            AND status IN ('PENDING', 'FAILED_RETRYING')
            AND next_retry_at <= clock_timestamp()
            FOR UPDATE SKIP LOCKED`,
        [cand.id]
      );
      if (lockRes.rowCount === 0) {
        await client.query('COMMIT');
        continue;
      }

      const msg = lockRes.rows[0];
      summary.processed += 1;

      try {
        await smtpSink.acceptMail({
          outboxMessageId: msg.id,
          dedupKey: msg.dedup_key,
          channel: msg.channel,
          recipientSinkMailbox: msg.recipient_sink_mailbox,
          recipientRedacted: msg.recipient_redacted,
          templateCode: msg.template_code,
          locale: msg.locale,
          payload: msg.payload_json,
          sandboxSinkLocked: msg.sandbox_sink_locked
        });

        if (simulateCrashAfterSmtpAcceptBeforeDbAck) {
          // Simulate abrupt worker process termination right AFTER SMTP accepted the message
          // and right BEFORE PostgreSQL commits status = 'SENT'!
          throw new Error('SIMULATED_WORKER_CRASH_AFTER_SMTP_BEFORE_DB_ACK');
        }

        await client.query(
          `UPDATE outbox_messages
              SET status = 'SENT',
                  attempt_count = attempt_count + 1,
                  sent_at = clock_timestamp(),
                  last_error = NULL
            WHERE id = $1`,
          [msg.id]
        );
        await client.query('COMMIT');
        summary.sent += 1;
      } catch (err) {
        if (err.message === 'SIMULATED_WORKER_CRASH_AFTER_SMTP_BEFORE_DB_ACK') {
          await client.query('ROLLBACK');
          throw err;
        }

        const nextAttempt = Number(msg.attempt_count) + 1;
        const nextStatus = nextAttempt >= maxAttempts ? 'DEAD_LETTER' : 'FAILED_RETRYING';
        const backoffSecs = retryDelaySeconds * Math.pow(2, Math.max(0, nextAttempt - 1));

        await client.query(
          `UPDATE outbox_messages
              SET status = $2,
                  attempt_count = $3,
                  last_error = $4,
                  next_retry_at = clock_timestamp() + make_interval(secs => $5::double precision)
            WHERE id = $1`,
          [msg.id, nextStatus, nextAttempt, String(err.message), backoffSecs]
        );
        await client.query('COMMIT');

        if (nextStatus === 'DEAD_LETTER') summary.dead_letter += 1;
        else summary.failed_retrying += 1;
        summary.errors.push({ outbox_id: msg.id, error: String(err.message), next_status: nextStatus });
      }
    } finally {
      client.release();
    }
  }

  return summary;
}
