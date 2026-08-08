/**
 * Input-log recording (§7): records every `PlayerInput` with its tick,
 * server-side. Replayed through the deterministic `tick()` from
 * `@flagged/sim`, a recorded log reproduces the match bit-exactly — this
 * is what lets an archived match be re-judged against a retrained
 * detector (§8).
 *
 * `ReplayRecorder` is intentionally storage-agnostic: it accumulates an
 * immutable log in memory for the lifetime of one `ArenaRoom` match and
 * exposes it as a plain, serializable `MatchReplay` object. Persisting
 * that object (SQLite/file/etc.) is `packages/api`'s `replayStore.ts`
 * responsibility (§4, §7.5) — this module does not touch a database or
 * the filesystem, keeping match latency off any I/O path.
 *
 * Determinism contract this exists to serve: given the same
 * `initialState` and the same ordered `entries`, replaying through
 * `tick()` one entry at a time reproduces the exact match bit-for-bit
 * (verified in `packages/sim/test/tick.test.ts`'s multi-hundred-tick
 * determinism test). `replayMatch()` below is that reference replay path.
 */

import { tick, type PlayerId, type PlayerInput, type TickEvent, type WorldState } from '@flagged/sim';

/** One recorded input, tagged with which player sent it. */
export interface ReplayEntry {
  readonly playerId: PlayerId;
  readonly input: PlayerInput;
}

/**
 * A complete, replayable record of one match: the exact starting state and
 * the ordered log of every accepted input. `tick`-indexed and
 * server-authoritative — inputs here are already post-validation (the
 * sanitized/clamped values the server actually applied), not raw
 * client-claimed values, so a replay reproduces what actually happened.
 */
export interface MatchReplay {
  readonly roomId: string;
  readonly initialState: WorldState;
  readonly entries: readonly ReplayEntry[];
  /** Wall-clock time (ms since epoch) the recording started. */
  readonly startedAt: number;
}

/**
 * Accumulates a `MatchReplay` for one `ArenaRoom` match. Immutable
 * externally — `record()` returns a new recorder rather than mutating
 * `this`, so callers that want to keep old snapshots (e.g. for
 * checkpointing) can. `ArenaRoom` holds a single recorder instance and
 * reassigns its own field on each call.
 */
export class ReplayRecorder {
  private readonly roomId: string;
  private readonly initialState: WorldState;
  private readonly startedAt: number;
  private entries: ReplayEntry[];

  constructor(roomId: string, initialState: WorldState, startedAt: number = Date.now()) {
    this.roomId = roomId;
    this.initialState = initialState;
    this.startedAt = startedAt;
    this.entries = [];
  }

  /**
   * Record one player's sanitized input for a tick. Call once per accepted
   * input per tick, server-side, after validation — never with a raw
   * unvalidated client payload.
   */
  record(playerId: PlayerId, input: PlayerInput): void {
    this.entries.push({ playerId, input });
  }

  /** Snapshot the recording so far as an immutable `MatchReplay`. */
  toReplay(): MatchReplay {
    return {
      roomId: this.roomId,
      initialState: this.initialState,
      entries: [...this.entries],
      startedAt: this.startedAt
    };
  }
}

/**
 * Replay a recorded match through the deterministic `tick()`. Groups
 * entries by tick (an entry's `input.tick` field, NOT recording order) and
 * calls `tick()` once per distinct tick found in the log, in ascending
 * order, feeding both players' inputs for that tick together — mirroring
 * exactly how `ArenaRoom` batches inputs per simulation step.
 *
 * This is what "re-run this match against a retrained detector" (§7, §8)
 * runs on: the resulting `WorldState` sequence (and the `TickEvent`s along
 * the way) must match the live match bit-for-bit, since `tick()` is pure.
 */
export function replayMatch(replay: MatchReplay): {
  readonly finalState: WorldState;
  readonly allEvents: readonly TickEvent[];
} {
  const inputsByTick = new Map<number, Record<PlayerId, PlayerInput>>();
  for (const entry of replay.entries) {
    const bucket = inputsByTick.get(entry.input.tick) ?? {};
    inputsByTick.set(entry.input.tick, { ...bucket, [entry.playerId]: entry.input });
  }

  const orderedTicks = [...inputsByTick.keys()].sort((a, b) => a - b);

  let state = replay.initialState;
  const allEvents: TickEvent[] = [];
  for (const t of orderedTicks) {
    const inputs = inputsByTick.get(t) ?? {};
    const result = tick(state, inputs);
    state = result.nextState;
    allEvents.push(...result.events);
  }

  return { finalState: state, allEvents };
}
