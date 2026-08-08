/**
 * In-memory fixed-window rate limiter (Task #18), scoped to login attempts.
 * Keyed by an arbitrary string — callers combine IP and/or username so a
 * single slow/distributed brute force can't just rotate the other axis to
 * dodge the limit (see `auth.ts`, which checks both an IP-scoped key and a
 * username-scoped key per attempt).
 *
 * Deliberately in-process rather than a Redis-backed limiter: this is a
 * single stateless-HTTP-process hackathon deployment (§4), and an
 * in-memory map is enough to blunt naive brute forcing without adding an
 * external dependency. A horizontally-scaled deployment would need a
 * shared store instead — noted here rather than silently baked in as an
 * assumption.
 */

interface WindowState {
  count: number;
  windowStart: number;
}

export interface RateLimiterOptions {
  /** Max attempts allowed within one window. */
  readonly maxAttempts: number;
  /** Window length in milliseconds. */
  readonly windowMs: number;
}

export interface RateLimitResult {
  readonly allowed: boolean;
  /** Seconds until the caller may retry, only meaningful when `allowed` is false. */
  readonly retryAfterSeconds: number;
}

/**
 * Fixed-window counter per key. Simpler than a sliding-window/token-bucket
 * scheme; adequate for blunting brute force at hackathon scale, with the
 * accepted tradeoff that a burst straddling a window boundary can allow
 * up to ~2x `maxAttempts` in the worst case — fine for this threat model
 * (slowing down guessing, not perfectly metering it).
 */
export class RateLimiter {
  private readonly attempts = new Map<string, WindowState>();

  constructor(private readonly options: RateLimiterOptions) {}

  /** Record and check one attempt for `key`. Call once per real attempt (do not pre-check then separately record — that reintroduces a race/double-count). */
  consume(key: string, now: number = Date.now()): RateLimitResult {
    const existing = this.attempts.get(key);

    if (!existing || now - existing.windowStart >= this.options.windowMs) {
      this.attempts.set(key, { count: 1, windowStart: now });
      return { allowed: true, retryAfterSeconds: 0 };
    }

    if (existing.count >= this.options.maxAttempts) {
      const retryAfterMs = this.options.windowMs - (now - existing.windowStart);
      return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil(retryAfterMs / 1000)) };
    }

    existing.count += 1;
    return { allowed: true, retryAfterSeconds: 0 };
  }

  /** Drop stale windows so long-running processes don't leak memory. Safe to call periodically or opportunistically. */
  sweep(now: number = Date.now()): void {
    for (const [key, state] of this.attempts) {
      if (now - state.windowStart >= this.options.windowMs) {
        this.attempts.delete(key);
      }
    }
  }

  /** Test/reset helper — clears all tracked state. */
  reset(): void {
    this.attempts.clear();
  }
}
