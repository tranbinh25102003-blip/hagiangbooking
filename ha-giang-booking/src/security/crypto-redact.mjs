import crypto from 'node:crypto';

const DEFAULT_SANDBOX_KEY_HEX = '0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20';

function getReplayAesKey() {
  const hex = process.env.HGB_SANDBOX_REPLAY_KEY_HEX || DEFAULT_SANDBOX_KEY_HEX;
  return Buffer.from(hex, 'hex');
}

export function sha256Hex(input) {
  return crypto.createHash('sha256').update(String(input), 'utf8').digest('hex');
}

export function generateOpaqueToken(prefix = 'hgb_tok_') {
  return prefix + crypto.randomBytes(24).toString('base64url');
}

export function canonicalize(val) {
  if (val === null || typeof val !== 'object') {
    return JSON.stringify(val);
  }
  if (Array.isArray(val)) {
    return '[' + val.map(canonicalize).join(',') + ']';
  }
  const keys = Object.keys(val).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalize(val[k])).join(',') + '}';
}

/**
 * Fix 3.2: Canonical payload hash always binds HTTP method + target URL resource ID + normalized body.
 */
export function computeIdempotencyPayloadHash(method, targetResourceId, body) {
  return sha256Hex(
    canonicalize({
      method: String(method || '').toUpperCase(),
      target_resource_id: String(targetResourceId || ''),
      body: body ?? null
    })
  );
}

/**
 * Fix 3.2: Encrypts newly issued guest token with AES-256-GCM so an interrupted client retrying
 * with the same actor_fingerprint + Idempotency-Key + payload within 24h TTL can recover its token,
 * without ever storing cleartext tokens in response_body_json or logs.
 */
export function encryptTokenEnvelope(plainToken) {
  if (!plainToken) return null;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', getReplayAesKey(), iv);
  const enc = Buffer.concat([cipher.update(String(plainToken), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('base64url')}.${tag.toString('base64url')}.${enc.toString('base64url')}`;
}

export function decryptTokenEnvelope(envelope) {
  if (!envelope) return null;
  const [ivB64, tagB64, encB64] = String(envelope).split('.');
  const decipher = crypto.createDecipheriv(
    'aes-256-gcm',
    getReplayAesKey(),
    Buffer.from(ivB64, 'base64url')
  );
  decipher.setAuthTag(Buffer.from(tagB64, 'base64url'));
  const dec = Buffer.concat([
    decipher.update(Buffer.from(encB64, 'base64url')),
    decipher.final()
  ]);
  return dec.toString('utf8');
}

export function maskEmail(email) {
  if (!email || typeof email !== 'string') return '***@redacted.local';
  const [local, domain] = email.split('@');
  if (!domain) return '***@redacted.local';
  return `${local.slice(0, 1)}***@${domain}`;
}

export function maskPhone(phone) {
  if (!phone || typeof phone !== 'string') return '***REDACTED_PHONE***';
  const digits = phone.replace(/\D/g, '');
  if (digits.length < 4) return '***REDACTED_PHONE***';
  return `***-***-${digits.slice(-3)}`;
}

const SENSITIVE_KEYS = new Set([
  'scoped_token',
  'guest_token',
  'authorization',
  'x-guest-token',
  'x-api-key',
  'phone',
  'guest_phone',
  'email',
  'guest_email',
  'encrypted_token_envelope'
]);

export function redactForLog(obj) {
  if (obj === null || obj === undefined) return obj;
  if (typeof obj === 'string') {
    return obj
      .replace(/hgb_tok_[A-Za-z0-9_-]+/g, '[REDACTED_GUEST_TOKEN]')
      .replace(/hgb_staff_[A-Za-z0-9_-]+/g, '[REDACTED_STAFF_KEY]')
      .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[REDACTED_EMAIL]')
      .replace(/(?<![0-9A-Za-z])(?:\+?84|0)\d[\d\s-]{7,13}(?![0-9])/g, '[REDACTED_PHONE]');
  }
  if (Array.isArray(obj)) {
    return obj.map(redactForLog);
  }
  if (typeof obj === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(obj)) {
      if (SENSITIVE_KEYS.has(k.toLowerCase())) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = redactForLog(v);
      }
    }
    return out;
  }
  return obj;
}
