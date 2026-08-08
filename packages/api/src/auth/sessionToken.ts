/**
 * Signed session tokens (Task #18). A login issues one of these; the client
 * stores it and sends it back (as a Bearer token) to authenticate
 * subsequent requests. Deliberately NOT a JWT library dependency — the
 * format is a minimal, purpose-built analog (`payload.signature`, both
 * base64url) so the whole scheme fits in one small, auditable file rather
 * than pulling in a general-purpose JWT parser's much larger attack
 * surface (alg-confusion bugs, `none` algorithm, etc. have a long history
 * in JWT libraries). HMAC-SHA256 via Node's built-in `crypto` — no new
 * dependency for signing.
 *
 * Verification is constant-time (`crypto.timingSafeEqual`) so a forged
 * signature can't be brute-forced byte-by-byte via response timing.
 */

import { createHmac, timingSafeEqual } from 'node:crypto';

const TOKEN_VERSION = 1;

export interface SessionPayload {
  readonly userId: string;
  readonly playerId: string;
  readonly username: string;
  /** Unix ms when this token was issued. */
  readonly iat: number;
  /** Unix ms when this token stops being valid. */
  readonly exp: number;
}

export type SessionVerifyResult =
  | { readonly ok: true; readonly payload: SessionPayload }
  | { readonly ok: false; readonly reason: 'malformed' | 'bad-signature' | 'expired' };

function base64UrlEncode(input: string): string {
  return Buffer.from(input, 'utf8').toString('base64url');
}

function base64UrlDecode(input: string): string | null {
  try {
    return Buffer.from(input, 'base64url').toString('utf8');
  } catch {
    return null;
  }
}

function sign(secret: string, encodedPayload: string): string {
  return createHmac('sha256', secret).update(encodedPayload).digest('base64url');
}

/**
 * Read `process.env.SESSION_SECRET`, failing loudly if it's unset or
 * empty rather than silently falling back to a hardcoded/predictable
 * value (hard requirement — a predictable signing key means every session
 * is forgeable). Callers should invoke this once at process startup so a
 * misconfigured deployment fails fast instead of issuing forgeable
 * sessions in production.
 */
export function requireSessionSecret(env: NodeJS.ProcessEnv = process.env): string {
  const secret = env.SESSION_SECRET;
  if (!secret || secret.trim().length === 0) {
    throw new Error(
      'SESSION_SECRET is not set. Refusing to start: a missing secret would fall back to a ' +
        'predictable signing key, making every session token forgeable. Set SESSION_SECRET in ' +
        'your .env (see .env.example) to a long random value, e.g. `openssl rand -base64 48`.'
    );
  }
  if (secret.length < 16) {
    throw new Error(
      'SESSION_SECRET is too short (must be at least 16 characters). A short secret is brute-forceable.'
    );
  }
  return secret;
}

/** How long a freshly issued session token stays valid. */
export const SESSION_TOKEN_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

export function issueSessionToken(
  secret: string,
  claims: Pick<SessionPayload, 'userId' | 'playerId' | 'username'>,
  now: number = Date.now(),
  ttlMs: number = SESSION_TOKEN_TTL_MS
): string {
  const payload: SessionPayload = {
    ...claims,
    iat: now,
    exp: now + ttlMs
  };
  const encodedPayload = base64UrlEncode(JSON.stringify({ v: TOKEN_VERSION, ...payload }));
  const signature = sign(secret, encodedPayload);
  return `${encodedPayload}.${signature}`;
}

export function verifySessionToken(secret: string, token: string, now: number = Date.now()): SessionVerifyResult {
  const parts = token.split('.');
  if (parts.length !== 2) return { ok: false, reason: 'malformed' };
  const [encodedPayload, signature] = parts;
  if (!encodedPayload || !signature) return { ok: false, reason: 'malformed' };

  const expectedSignature = sign(secret, encodedPayload);
  const provided = Buffer.from(signature, 'utf8');
  const expected = Buffer.from(expectedSignature, 'utf8');
  // Different-length buffers can't be timing-safe-compared directly;
  // treat a length mismatch as a straightforward signature failure (no
  // useful timing signal is leaked by returning early here, since the
  // attacker already learns nothing beyond "wrong length", which is true
  // of almost any forged token attempt).
  if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
    return { ok: false, reason: 'bad-signature' };
  }

  const decoded = base64UrlDecode(encodedPayload);
  if (!decoded) return { ok: false, reason: 'malformed' };

  let parsed: unknown;
  try {
    parsed = JSON.parse(decoded);
  } catch {
    return { ok: false, reason: 'malformed' };
  }

  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    !('v' in parsed) ||
    (parsed as { v: unknown }).v !== TOKEN_VERSION
  ) {
    return { ok: false, reason: 'malformed' };
  }

  const candidate = parsed as Record<string, unknown>;
  if (
    typeof candidate.userId !== 'string' ||
    typeof candidate.playerId !== 'string' ||
    typeof candidate.username !== 'string' ||
    typeof candidate.iat !== 'number' ||
    typeof candidate.exp !== 'number'
  ) {
    return { ok: false, reason: 'malformed' };
  }

  if (now >= candidate.exp) return { ok: false, reason: 'expired' };

  return {
    ok: true,
    payload: {
      userId: candidate.userId,
      playerId: candidate.playerId,
      username: candidate.username,
      iat: candidate.iat,
      exp: candidate.exp
    }
  };
}
