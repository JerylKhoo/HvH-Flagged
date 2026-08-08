/**
 * A finished match must be attributed to the players' ACCOUNTS, not to the
 * ephemeral Colyseus session ids the simulation runs on.
 *
 * Playtest that motivated this: a user played a full 12-round match and it
 * never appeared on the leaderboard or in their replay list. Cause: the
 * simulation keys players by `client.sessionId` (correct — it only needs
 * per-match identity), and `reportMatchOnce` reported those same session ids
 * to the API. Every match therefore created a throwaway `players` row with a
 * name like "PI6FlFAbL", and the real account never got a leaderboard row or
 * a match-history entry no matter how many matches it played.
 *
 * The client has always sent its account id as a join option; the room simply
 * ignored it.
 */

import { describe, expect, it } from 'vitest';
import { sanitizeAccountPlayerId } from '../src/ArenaRoom.js';

describe('account player id validation (room boundary)', () => {
  it('accepts a real account UUID', () => {
    expect(sanitizeAccountPlayerId('eb1a8e7f-cff0-4a1e-9d2b-6f5c4e3a2b10')).toBe(
      'eb1a8e7f-cff0-4a1e-9d2b-6f5c4e3a2b10'
    );
  });

  it('trims surrounding whitespace', () => {
    expect(sanitizeAccountPlayerId('  abc-123  ')).toBe('abc-123');
  });

  it('rejects non-strings, empty and whitespace-only values', () => {
    expect(sanitizeAccountPlayerId(undefined)).toBeNull();
    expect(sanitizeAccountPlayerId(null)).toBeNull();
    expect(sanitizeAccountPlayerId(12345)).toBeNull();
    expect(sanitizeAccountPlayerId('')).toBeNull();
    expect(sanitizeAccountPlayerId('   ')).toBeNull();
  });

  it('rejects an over-long value rather than storing it', () => {
    expect(sanitizeAccountPlayerId('x'.repeat(65))).toBeNull();
  });

  it('rejects ids containing characters an account id never has', () => {
    // Defends the reporting path: a forged id must not reach the API and
    // attribute someone else's match.
    expect(sanitizeAccountPlayerId('abc/../../etc')).toBeNull();
    expect(sanitizeAccountPlayerId('abc def')).toBeNull();
    expect(sanitizeAccountPlayerId("abc'; DROP TABLE players;--")).toBeNull();
  });
});
