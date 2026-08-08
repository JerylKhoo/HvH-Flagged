import { describe, expect, it } from 'vitest';
import { RateLimiter } from '../../src/auth/rateLimiter.js';

describe('RateLimiter', () => {
  it('allows attempts up to the max within a window', () => {
    const limiter = new RateLimiter({ maxAttempts: 3, windowMs: 60_000 });
    const now = 1000;
    expect(limiter.consume('k', now).allowed).toBe(true);
    expect(limiter.consume('k', now + 1).allowed).toBe(true);
    expect(limiter.consume('k', now + 2).allowed).toBe(true);
  });

  it('blocks the attempt after the max is reached within the window', () => {
    const limiter = new RateLimiter({ maxAttempts: 2, windowMs: 60_000 });
    const now = 1000;
    expect(limiter.consume('k', now).allowed).toBe(true);
    expect(limiter.consume('k', now + 1).allowed).toBe(true);
    const third = limiter.consume('k', now + 2);
    expect(third.allowed).toBe(false);
    expect(third.retryAfterSeconds).toBeGreaterThan(0);
  });

  it('resets the window after windowMs has elapsed', () => {
    const limiter = new RateLimiter({ maxAttempts: 1, windowMs: 1000 });
    const now = 1000;
    expect(limiter.consume('k', now).allowed).toBe(true);
    expect(limiter.consume('k', now + 500).allowed).toBe(false);
    expect(limiter.consume('k', now + 1000).allowed).toBe(true);
  });

  it('tracks separate keys independently', () => {
    const limiter = new RateLimiter({ maxAttempts: 1, windowMs: 60_000 });
    const now = 1000;
    expect(limiter.consume('alice', now).allowed).toBe(true);
    expect(limiter.consume('bob', now).allowed).toBe(true);
    expect(limiter.consume('alice', now + 1).allowed).toBe(false);
    expect(limiter.consume('bob', now + 1).allowed).toBe(false);
  });

  it('sweep() removes stale windows', () => {
    const limiter = new RateLimiter({ maxAttempts: 1, windowMs: 1000 });
    const now = 1000;
    limiter.consume('k', now);
    limiter.sweep(now + 2000);
    // After sweep of a stale window, a fresh attempt should be treated as a new window (allowed).
    expect(limiter.consume('k', now + 2000).allowed).toBe(true);
  });

  it('reset() clears all tracked state', () => {
    const limiter = new RateLimiter({ maxAttempts: 1, windowMs: 60_000 });
    limiter.consume('k', 1000);
    limiter.reset();
    expect(limiter.consume('k', 1001).allowed).toBe(true);
  });
});
