import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  issueSessionToken,
  requireSessionSecret,
  verifySessionToken
} from '../../src/auth/sessionToken.js';

describe('sessionToken', () => {
  const secret = 'a-sufficiently-long-test-secret-value';

  it('issues a token that verifies back to the same claims', () => {
    const token = issueSessionToken(secret, { userId: 'u1', playerId: 'p1', username: 'alice' });
    const result = verifySessionToken(secret, token);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.payload.userId).toBe('u1');
      expect(result.payload.playerId).toBe('p1');
      expect(result.payload.username).toBe('alice');
    }
  });

  it('rejects a token signed with a different secret (tampered/forged)', () => {
    const token = issueSessionToken(secret, { userId: 'u1', playerId: 'p1', username: 'alice' });
    const result = verifySessionToken('a-completely-different-secret-value', token);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('bad-signature');
  });

  it('rejects a token whose payload was tampered with (signature no longer matches)', () => {
    const token = issueSessionToken(secret, { userId: 'u1', playerId: 'p1', username: 'alice' });
    const [payload, signature] = token.split('.');
    const decoded = JSON.parse(Buffer.from(payload as string, 'base64url').toString('utf8'));
    decoded.userId = 'attacker-controlled-id';
    const tamperedPayload = Buffer.from(JSON.stringify(decoded), 'utf8').toString('base64url');
    const tamperedToken = `${tamperedPayload}.${signature}`;
    const result = verifySessionToken(secret, tamperedToken);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('bad-signature');
  });

  it('rejects a malformed token (no dot separator)', () => {
    const result = verifySessionToken(secret, 'not-a-valid-token');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('malformed');
  });

  it('rejects a malformed token (garbage payload that nonetheless carries a validly-signed signature)', () => {
    // The signature check runs BEFORE payload parsing (correct order: never
    // trust/parse an unverified payload) -- so to reach the "malformed"
    // branch specifically, the signature over the garbage payload must
    // itself verify. Sign the garbage payload with the real secret to
    // isolate the payload-shape check from the signature check.
    const encodedPayload = Buffer.from('not valid json', 'utf8').toString('base64url');
    const signature = createHmac('sha256', secret).update(encodedPayload).digest('base64url');
    const result = verifySessionToken(secret, `${encodedPayload}.${signature}`);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('malformed');
  });

  it('rejects a token with a mismatched signature as bad-signature, even with a garbage payload (signature checked first)', () => {
    const result = verifySessionToken(secret, 'Zm9v.YmFy');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('bad-signature');
  });

  it('rejects an expired token', () => {
    const issuedAt = 1_000_000;
    const token = issueSessionToken(secret, { userId: 'u1', playerId: 'p1', username: 'alice' }, issuedAt, 1000);
    const result = verifySessionToken(secret, token, issuedAt + 1001);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('expired');
  });

  it('accepts a token exactly at the boundary before expiry', () => {
    const issuedAt = 1_000_000;
    const token = issueSessionToken(secret, { userId: 'u1', playerId: 'p1', username: 'alice' }, issuedAt, 1000);
    const result = verifySessionToken(secret, token, issuedAt + 999);
    expect(result.ok).toBe(true);
  });

  describe('requireSessionSecret', () => {
    it('throws when SESSION_SECRET is unset', () => {
      expect(() => requireSessionSecret({} as NodeJS.ProcessEnv)).toThrow(/SESSION_SECRET is not set/);
    });

    it('throws when SESSION_SECRET is empty/whitespace', () => {
      expect(() => requireSessionSecret({ SESSION_SECRET: '   ' } as NodeJS.ProcessEnv)).toThrow();
    });

    it('throws when SESSION_SECRET is too short', () => {
      expect(() => requireSessionSecret({ SESSION_SECRET: 'short' } as NodeJS.ProcessEnv)).toThrow(/too short/);
    });

    it('returns the secret when valid', () => {
      const value = 'a-perfectly-fine-long-enough-secret';
      expect(requireSessionSecret({ SESSION_SECRET: value } as NodeJS.ProcessEnv)).toBe(value);
    });
  });
});
