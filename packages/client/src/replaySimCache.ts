/**
 * Scrub-performance layer over `replayLogic.ts`'s pure `simulateToTick`
 * (Task #25). Seeking a deterministic sim means re-simulating from the
 * start — correct, but naive re-simulation from tick 0 on EVERY scrub-bar
 * drag frame would mean replaying an ever-growing prefix hundreds of times
 * a second while a human drags, which is exactly the "jank on every drag
 * frame" the task brief calls out.
 *
 * `ReplaySimCache` fixes that by remembering the most recently computed
 * `WorldState` and its tick:
 *   - seeking FORWARD from the cached tick only replays the NEW ticks
 *     (cheap, the common case while scrubbing forward or during playback);
 *   - seeking BACKWARD (or to a tick before the cache) restarts from
 *     `initialState` (unavoidable for a pure step function — there is no
 *     way to "undo" a `tick()` call) but is still just one full replay per
 *     backward seek, not per frame.
 * `ReplayPlayback.tsx` is the only intended caller — it owns debouncing
 * seek requests to animation frames so a fast drag does not spam this even
 * with the forward-seek fast path.
 *
 * Purely a performance cache: `resolve()` always returns the exact same
 * `WorldState` `simulateToTick` would, for the same target tick — see
 * `replaySimCache.test.ts`'s parity test against `simulateToTick` directly.
 */

import type { PlayerId, PlayerInput, TickEvent, WorldState } from '@flagged/sim';
import { simulateToTickWithEvents } from './replayLogic.js';

export interface ReplaySimCache {
  /**
   * Resolve the `WorldState` at exactly `targetTick`, reusing prior work
   * where possible. Returns a NEW cache alongside the resolved state —
   * never mutates `this`. `events` is every `TickEvent` (fire/hit/kill)
   * emitted by the ticks actually simulated to reach `targetTick` this call
   * (Task #31 — see `simulateToTickWithEvents`'s docblock: this is what lets
   * `ReplayPlayback.tsx` play tracers/impact sparks during playback instead
   * of the previous hardcoded empty list). Empty on an exact cache hit
   * (nothing new was simulated) or when no events occurred in that span.
   */
  resolve(targetTick: number): { readonly state: WorldState; readonly events: readonly TickEvent[]; readonly cache: ReplaySimCache };
}

class ReplaySimCacheImpl implements ReplaySimCache {
  constructor(
    private readonly initialState: WorldState,
    private readonly inputsByTick: ReadonlyMap<number, Readonly<Partial<Record<PlayerId, PlayerInput>>>>,
    private readonly cachedTick: number,
    private readonly cachedState: WorldState
  ) {}

  resolve(targetTick: number): { readonly state: WorldState; readonly events: readonly TickEvent[]; readonly cache: ReplaySimCache } {
    // Exact cache hit.
    if (targetTick === this.cachedTick) {
      return { state: this.cachedState, events: [], cache: this };
    }

    // Forward seek: resume from the cached state rather than the start.
    const from = targetTick > this.cachedTick ? this.cachedState : this.initialState;
    const { state: nextState, events } = simulateToTickWithEvents(from, this.inputsByTick, targetTick);
    const nextCache = new ReplaySimCacheImpl(this.initialState, this.inputsByTick, targetTick, nextState);
    return { state: nextState, events, cache: nextCache };
  }
}

/** Build a fresh cache seeded at `initialState.tick` (no work done yet — the first `resolve()` call does the first simulation pass). */
export function createReplaySimCache(
  initialState: WorldState,
  inputsByTick: ReadonlyMap<number, Readonly<Partial<Record<PlayerId, PlayerInput>>>>
): ReplaySimCache {
  return new ReplaySimCacheImpl(initialState, inputsByTick, initialState.tick, initialState);
}
