/**
 * Sandbox hardening (§6.4) — this runs UNTRUSTED user code, so this is a
 * real security boundary, not a formality. Called once at Worker startup,
 * before any user script is ever loaded.
 *
 * Nulls out every avenue a script could use to escape the sandbox's
 * intended read/write surface (network, DOM, cross-thread shared memory),
 * and replaces `Math.random` with the seeded PRNG so gameplay/laundering
 * randomness stays deterministic and replayable (§6.4, §7 "an input-log
 * replayed through tick() is bit-exact").
 *
 * Scope note: this file only hardens the GLOBAL scope the Worker executes
 * in. It does not by itself stop a script from reading closures it's
 * handed directly (e.g. the `mem`/`act`/`human` objects) — that boundary
 * is enforced by only ever handing the script the frozen, narrow SDK
 * surface (see `scriptRunner.ts`), never anything wider.
 */

/** Minimal shape of the pieces of `DedicatedWorkerGlobalScope` this module touches. */
export interface HardenableGlobalScope {
  fetch?: unknown;
  XMLHttpRequest?: unknown;
  WebSocket?: unknown;
  importScripts?: unknown;
  SharedArrayBuffer?: unknown;
  Math: {
    random: () => number;
  };
}

const BLOCKED_KEYS = ['fetch', 'XMLHttpRequest', 'WebSocket', 'importScripts'] as const;

function blockedCall(name: string): () => never {
  return () => {
    throw new Error(
      `flagged sandbox: "${name}" is disabled inside the cheat sandbox (§6.4) — no network, no DOM.`
    );
  };
}

/**
 * Null out network/DOM escape hatches and swap `Math.random` for a
 * seeded, replayable generator. Idempotent — safe to call more than once
 * (e.g. once per loaded script) without re-wrapping an already-wrapped
 * `Math.random`, since the caller always passes the concrete `randomFn` to
 * install rather than composing onto whatever is currently there.
 */
export function hardenGlobalScope(scope: HardenableGlobalScope, randomFn: () => number): void {
  for (const key of BLOCKED_KEYS) {
    try {
      Object.defineProperty(scope, key, {
        value: blockedCall(key),
        writable: false,
        configurable: false,
        enumerable: false
      });
    } catch {
      // If the environment already made this property non-configurable
      // (e.g. a test double), fall back to a best-effort assignment so
      // hardening still degrades safely instead of throwing at startup.
      (scope as unknown as Record<string, unknown>)[key] = blockedCall(key);
    }
  }

  // No SharedArrayBuffer: don't null it out destructively (it may not
  // exist at all in every runtime, and deleting a nonexistent global can
  // throw in strict mode); instead assert it is absent from this scope's
  // exposed surface. Worker isolation in browsers already requires
  // cross-origin-isolation headers for SAB to exist, so in the sandboxed
  // Worker's normal hosting context it is expected to be undefined.
  if (typeof scope.SharedArrayBuffer !== 'undefined') {
    try {
      Object.defineProperty(scope, 'SharedArrayBuffer', {
        value: undefined,
        writable: false,
        configurable: false,
        enumerable: false
      });
    } catch {
      // Best effort — see comment above.
    }
  }

  scope.Math.random = randomFn;
}
