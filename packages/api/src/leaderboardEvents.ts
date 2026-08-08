/**
 * In-process broadcast channel for "the leaderboard changed" (live push,
 * replacing the client's manual Refresh button). `reportMatchResult`
 * (`matches.ts`) is the ONE place ratings actually change — both the live
 * game server's `POST /matches` and the async ladder (`ladder.ts`) funnel
 * through it — so it is the sole call site that emits here. `leaderboard.ts`'s
 * SSE route (`GET /leaderboard/stream`) is the sole subscriber.
 *
 * Deliberately NOT a generic pub/sub: one event name, one payload shape,
 * scoped to this one concern. A `node:events` `EventEmitter` is enough for
 * a single-process API (§4 — `packages/api` is stateless HTTP, one process
 * owns the DB) and needs zero new dependencies.
 *
 * `setMaxListeners(0)` (unlimited) is intentional and safe here: listeners
 * are bounded by concurrently-open SSE connections, each of which removes
 * its own listener on disconnect (`leaderboard.ts`'s `req.on('close', ...)`),
 * not by anything unbounded in this module. Node's default cap (10) exists
 * to catch *accidental* listener leaks in code that keeps re-subscribing —
 * here, "many simultaneously open leaderboard tabs" is the expected,
 * correct shape of load, not a leak.
 */

import { EventEmitter } from 'node:events';

export interface LeaderboardChangedEvent {
  /** ISO timestamp of the match report that triggered this event — lets a subscriber show "as of" without a second round-trip. */
  readonly changedAt: string;
}

const CHANGED_EVENT = 'leaderboard:changed';

class LeaderboardEventBus extends EventEmitter {
  constructor() {
    super();
    // See module docblock: unbounded by design, bounded in practice by open
    // SSE connections, each of which cleans up its own listener.
    this.setMaxListeners(0);
  }
}

/** Module-level singleton — one bus per API process, matching the one-DB-per-process shape the rest of `packages/api` assumes. */
export const leaderboardEvents = new LeaderboardEventBus();

/** Call after a match result has been persisted and ratings applied (see `matches.ts`'s `reportMatchResult`). Never throws — a broadcast failure must not fail the HTTP request that triggered it. */
export function emitLeaderboardChanged(): void {
  const event: LeaderboardChangedEvent = { changedAt: new Date().toISOString() };
  try {
    leaderboardEvents.emit(CHANGED_EVENT, event);
  } catch {
    // A listener throwing synchronously must not propagate into the caller
    // (`reportMatchResult`) and turn a successful rating update into a 500.
  }
}

/** Subscribe to leaderboard-changed events. Returns an unsubscribe function — callers MUST call it on cleanup (e.g. SSE `req.on('close', ...)`) or the listener leaks for the life of the process. */
export function onLeaderboardChanged(listener: (event: LeaderboardChangedEvent) => void): () => void {
  leaderboardEvents.on(CHANGED_EVENT, listener);
  return () => {
    leaderboardEvents.off(CHANGED_EVENT, listener);
  };
}
