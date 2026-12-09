import { DomainError } from '../domain/errors.mjs';
import { assertValidUuid } from '../domain/validators.mjs';
import {
  sha256Hex,
  computeIdempotencyPayloadHash,
  encryptTokenEnvelope,
  decryptTokenEnvelope
} from '../security/crypto-redact.mjs';

export async function authenticateStaffUser(db, rawApiKey) {
  if (!rawApiKey) {
    throw new DomainError('UNAUTHORIZED');
  }
  const keyHash = sha256Hex(rawApiKey.trim());
  const res = await db.query(
    `SELECT u.id, u.username, u.display_name, u.global_role, u.is_active
       FROM users u
      WHERE u.api_key_sha256 = $1`,
    [keyHash]
  );
  if (res.rowCount === 0 || !res.rows[0].is_active) {
    throw new DomainError('UNAUTHORIZED');
  }
  const user = res.rows[0];
  const memRes = await db.query(
    `SELECT pm.property_id, p.code AS property_code, pm.property_role
       FROM property_memberships pm
       JOIN properties p ON p.id = pm.property_id
      WHERE pm.user_id = $1`,
    [user.id]
  );
  user.memberships = memRes.rows;
  return user;
}

export function assertStaffPermission(user, { allowedGlobalRoles = [], propertyId = null, allowedPropertyRoles = [] }) {
  if (allowedGlobalRoles.includes(user.global_role)) {
    return true;
  }
  if (propertyId) {
    const m = (user.memberships || []).find((x) => x.property_id === propertyId);
    if (!m) {
      // User belongs to a different property -> Cross-Tenant violation (AT-08)!
      if ((user.memberships || []).length > 0) {
        throw new DomainError('FORBIDDEN_CROSS_TENANT');
      }
      throw new DomainError('FORBIDDEN_ROLE');
    }
    if (allowedPropertyRoles.includes(m.property_role)) {
      return true;
    }
    throw new DomainError('FORBIDDEN_ROLE');
  }
  throw new DomainError('FORBIDDEN_ROLE');
}

/**
 * Fix 3.2: Pre-Replay Guest Scoped Token Authorization.
 * Always checks token validity, revocation, DB clock_timestamp() expiry, resource ownership, and requiredScope
 * BEFORE touching idempotency_records!
 */
export async function authenticateGuestScopedToken(db, rawGuestToken, {
  requiredScope,
  expectedRequestId = null,
  expectedBookingId = null
}) {
  if (!rawGuestToken || typeof rawGuestToken !== 'string') {
    throw new DomainError('UNAUTHORIZED');
  }
  const tokHash = sha256Hex(rawGuestToken.trim());
  const res = await db.query(
    `SELECT id, booking_request_id, booking_id, scopes, expires_at, revoked_at,
            (clock_timestamp() < expires_at) AS is_unexpired
       FROM guest_access_tokens
      WHERE token_sha256 = $1`,
    [tokHash]
  );
  if (res.rowCount === 0) {
    throw new DomainError('UNAUTHORIZED');
  }
  const tok = res.rows[0];
  if (tok.revoked_at !== null || !tok.is_unexpired) {
    throw new DomainError('UNAUTHORIZED', {
      message_vi: 'Mã truy cập khách đã hết hạn hoặc đã bị thu hồi.',
      message_en: 'Guest access token has expired or been revoked.'
    });
  }
  if (expectedRequestId && tok.booking_request_id !== expectedRequestId) {
    throw new DomainError('FORBIDDEN_CROSS_TENANT');
  }
  if (expectedBookingId && tok.booking_id !== expectedBookingId) {
    throw new DomainError('FORBIDDEN_CROSS_TENANT');
  }
  if (requiredScope && !(tok.scopes || []).includes(requiredScope)) {
    throw new DomainError('FORBIDDEN_ROLE');
  }
  return tok;
}

/**
 * Fix 3.2: Stable guest session fingerprint across Wi-Fi -> 4G IP changes, while isolating two guests sharing an IP.
 */
export function resolveAnonymousGuestFingerprint(guestSessionHeader) {
  const sessId = assertValidUuid(guestSessionHeader, 'X-Guest-Session-Id');
  return `guest_sess:${sessId}`;
}

/**
 * Fix 3.2: In-transaction atomic Idempotency claiming and replay.
 * - Claims key via INSERT ... ON CONFLICT DO NOTHING inside BEGIN.
 * - Concurrent duplicate click blocks on SELECT ... FOR UPDATE until winner COMMITs, then replays exact result!
 * - Stores redacted JSON in DB while encrypting any newly issued guest scoped_token in encrypted_token_envelope (24h TTL).
 * - Supports durableCommitOnDomainError (for Fix 3.3: 410 QUOTE_EXPIRED commits hold release, then throws 410).
 */
export async function executeWithIdempotency(poolOrClient, {
  actorFingerprint,
  operationCode,
  resourceScope,
  idempotencyKeyRaw,
  method,
  targetResourceId,
  requestBody,
  trace = null
}, handlerFn) {
  const idempotencyKey = assertValidUuid(idempotencyKeyRaw, 'Idempotency-Key');
  const payloadHash = computeIdempotencyPayloadHash(method, targetResourceId, requestBody);

  const isPool = typeof poolOrClient.totalCount === 'number' || poolOrClient.constructor?.name === 'Pool';
  const client = isPool ? await poolOrClient.connect() : poolOrClient;
  let txOpen = false;

  try {
    await client.query('BEGIN');
    txOpen = true;
    if (trace) {
      const pidRes = await client.query('SELECT pg_backend_pid() AS pid, clock_timestamp() AS ts');
      trace.pg_backend_pid = pidRes.rows[0].pid;
      trace.begin_at = pidRes.rows[0].ts;
    }

    // Attempt atomic in-transaction claim
    const claimRes = await client.query(
      `INSERT INTO idempotency_records (
         actor_fingerprint, operation_code, resource_scope, idempotency_key,
         request_payload_sha256, status, expires_at
       ) VALUES ($1, $2, $3, $4, $5, 'IN_PROGRESS', clock_timestamp() + interval '24 hours')
       ON CONFLICT (actor_fingerprint, operation_code, resource_scope, idempotency_key) DO NOTHING
       RETURNING status`,
      [actorFingerprint, operationCode, resourceScope, idempotencyKey, payloadHash]
    );

    if (claimRes.rowCount === 0) {
      // Another concurrent or prior transaction holds/completed this key -> Wait on row lock!
      if (trace) {
        const wRes = await client.query('SELECT clock_timestamp() AS ts');
        trace.idempotency_lock_wait_start_at = wRes.rows[0].ts;
      }
      const existingRes = await client.query(
        `SELECT status, request_payload_sha256, http_status, response_body_json, encrypted_token_envelope,
                (clock_timestamp() < expires_at) AS ttl_valid
           FROM idempotency_records
          WHERE actor_fingerprint = $1
            AND operation_code = $2
            AND resource_scope = $3
            AND idempotency_key = $4
            FOR UPDATE`,
        [actorFingerprint, operationCode, resourceScope, idempotencyKey]
      );
      if (trace) {
        const aRes = await client.query('SELECT clock_timestamp() AS ts');
        trace.idempotency_lock_acquired_at = aRes.rows[0].ts;
      }

      if (existingRes.rowCount > 0 && existingRes.rows[0].ttl_valid) {
        const rec = existingRes.rows[0];
        if (rec.request_payload_sha256 !== payloadHash) {
          await client.query('ROLLBACK');
          txOpen = false;
          if (trace) trace.outcome = 'ROLLBACK_PAYLOAD_MISMATCH';
          throw new DomainError('IDEMPOTENCY_PAYLOAD_MISMATCH');
        }
        if (rec.status === 'COMPLETED') {
          await client.query('COMMIT');
          txOpen = false;
          if (trace) trace.outcome = 'COMMIT_REPLAY';
          const bodyCopy = structuredClone(rec.response_body_json);
          if (rec.encrypted_token_envelope) {
            bodyCopy.scoped_token = decryptTokenEnvelope(rec.encrypted_token_envelope);
          }
          return {
            httpStatus: rec.http_status,
            body: bodyCopy,
            replayed: true
          };
        }
      } else {
        // Expired TTL or rolled-back predecessor -> delete stale row and claim freshly
        await client.query(
          `DELETE FROM idempotency_records
            WHERE actor_fingerprint = $1 AND operation_code = $2 AND resource_scope = $3 AND idempotency_key = $4`,
          [actorFingerprint, operationCode, resourceScope, idempotencyKey]
        );
        await client.query(
          `INSERT INTO idempotency_records (
             actor_fingerprint, operation_code, resource_scope, idempotency_key,
             request_payload_sha256, status, expires_at
           ) VALUES ($1, $2, $3, $4, $5, 'IN_PROGRESS', clock_timestamp() + interval '24 hours')`,
          [actorFingerprint, operationCode, resourceScope, idempotencyKey, payloadHash]
        );
      }
    }

    // Execute business handler inside the SAME transaction!
    const result = await handlerFn(client);

    // If handler demands durable commit of an expiry transition (Fix 3.3: 410 QUOTE_EXPIRED),
    // remove the IN_PROGRESS idempotency placeholder and commit durable DB state before throwing!
    if (result && result.__durableError) {
      await client.query(
        `DELETE FROM idempotency_records
          WHERE actor_fingerprint = $1 AND operation_code = $2 AND resource_scope = $3 AND idempotency_key = $4`,
        [actorFingerprint, operationCode, resourceScope, idempotencyKey]
      );
      if (trace) {
        const cRes = await client.query('SELECT clock_timestamp() AS ts');
        trace.commit_at = cRes.rows[0].ts;
        trace.outcome = 'COMMIT_DURABLE_EXPIRY';
      }
      await client.query('COMMIT');
      txOpen = false;
      throw result.__durableError;
    }

    const rawToken = result.rawScopedToken || null;
    const storedBody = structuredClone(result.body);
    if (rawToken) {
      storedBody.scoped_token = '[REDACTED_ENCRYPTED_ENVELOPE]';
    }
    const envelope = rawToken ? encryptTokenEnvelope(rawToken) : null;

    await client.query(
      `UPDATE idempotency_records
          SET status = 'COMPLETED',
              http_status = $5,
              response_body_json = $6,
              encrypted_token_envelope = $7
        WHERE actor_fingerprint = $1
          AND operation_code = $2
          AND resource_scope = $3
          AND idempotency_key = $4`,
      [
        actorFingerprint,
        operationCode,
        resourceScope,
        idempotencyKey,
        result.httpStatus,
        JSON.stringify(storedBody),
        envelope
      ]
    );

    if (trace) {
      const cRes = await client.query('SELECT clock_timestamp() AS ts');
      trace.commit_at = cRes.rows[0].ts;
      trace.outcome = 'COMMIT';
    }
    await client.query('COMMIT');
    txOpen = false;

    const liveBody = structuredClone(result.body);
    if (rawToken) {
      liveBody.scoped_token = rawToken;
    }
    return {
      httpStatus: result.httpStatus,
      body: liveBody,
      replayed: false
    };
  } catch (err) {
    if (txOpen) {
      if (trace) {
        const rRes = await client.query('SELECT clock_timestamp() AS ts').catch(() => null);
        if (rRes) trace.rollback_at = rRes.rows[0].ts;
        trace.outcome = 'ROLLBACK';
      }
      await client.query('ROLLBACK').catch(() => {});
      txOpen = false;
    }
    throw err;
  } finally {
    if (isPool && typeof client.release === 'function') {
      client.release();
    }
  }
}
