import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { redactForLog } from '../security/crypto-redact.mjs';

/**
 * Local Sandbox-Only Mock SMTP Sink (Zero external network / real email transmission).
 * - Enforces @sandbox.local recipient domain and sandbox_sink_locked === true.
 * - Supports deterministic failure injection (421 temporary outage) and duplicate delivery detection
 *   via X-Outbox-Message-Id when testing worker crash after SMTP accept but before DB acknowledgement.
 */
export class MockSmtpSink {
  constructor({ sinkFilePath = null } = {}) {
    this.sinkFilePath = sinkFilePath;
    this.deliveries = [];
    this.failNextCount = 0;
    this.failureErrorMessage = '421 4.3.0 Temporary sandbox SMTP sink outage';
    if (this.sinkFilePath) {
      fs.mkdirSync(path.dirname(this.sinkFilePath), { recursive: true });
    }
  }

  injectFailures(count, message = '421 4.3.0 Temporary sandbox SMTP sink outage') {
    this.failNextCount = Number(count);
    this.failureErrorMessage = message;
  }

  clear() {
    this.deliveries = [];
    this.failNextCount = 0;
    if (this.sinkFilePath && fs.existsSync(this.sinkFilePath)) {
      fs.unlinkSync(this.sinkFilePath);
    }
  }

  async acceptMail({
    outboxMessageId,
    dedupKey,
    channel,
    recipientSinkMailbox,
    recipientRedacted,
    templateCode,
    locale,
    payload,
    sandboxSinkLocked
  }) {
    if (sandboxSinkLocked !== true) {
      throw new Error('SANDBOX_SINK_LOCK_VIOLATION: Refusing message without sandbox_sink_locked = true');
    }
    if (!recipientSinkMailbox || !String(recipientSinkMailbox).endsWith('@sandbox.local')) {
      throw new Error(`SANDBOX_DOMAIN_VIOLATION: Refusing non-sandbox recipient ${recipientSinkMailbox}`);
    }

    if (this.failNextCount > 0) {
      this.failNextCount -= 1;
      const err = new Error(this.failureErrorMessage);
      err.smtpCode = 421;
      throw err;
    }

    const priorSameIdCount = this.deliveries.filter(
      (d) => d.headers['X-Outbox-Message-Id'] === outboxMessageId
    ).length;

    const receipt = {
      smtp_receipt_id: `smtp_rcpt_${crypto.randomUUID()}`,
      received_at: new Date().toISOString(),
      headers: {
        'X-Outbox-Message-Id': outboxMessageId,
        'X-Dedup-Key': dedupKey,
        'X-Sandbox-Sink-Only': 'true'
      },
      channel,
      to_sink: recipientSinkMailbox,
      to_redacted: recipientRedacted,
      template_code: templateCode,
      locale,
      is_redelivery_after_unacked_crash: priorSameIdCount > 0,
      delivery_sequence_for_message: priorSameIdCount + 1,
      payload: redactForLog(payload)
    };

    this.deliveries.push(receipt);
    if (this.sinkFilePath) {
      fs.appendFileSync(this.sinkFilePath, JSON.stringify(receipt) + '\n', 'utf8');
    }
    return receipt;
  }

  getStats() {
    const uniqueIds = new Set(this.deliveries.map((d) => d.headers['X-Outbox-Message-Id']));
    const redeliveries = this.deliveries.filter((d) => d.is_redelivery_after_unacked_crash);
    return {
      total_physical_deliveries: this.deliveries.length,
      unique_logical_messages: uniqueIds.size,
      redelivered_after_unacked_crash_count: redeliveries.length
    };
  }
}
