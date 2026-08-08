/**
 * Full 3D replay reconstruction (Task #25). Supersedes this file's previous
 * scope, which was deliberately limited to a raw input-log scrubber — see
 * git history for that version's rationale. The blocker it documented is
 * gone: `defaultMapGeometry()`/`spawnPositions()`/`spawnFacingYaw()` moved
 * into `@flagged/sim` (`packages/sim/src/arena.ts`) specifically so the
 * client could rebuild the identical starting `WorldState` the server used
 * — see that file's header.
 *
 * `GET /replays/:matchId` (`replayApi.ts`) returns the tick-indexed
 * `PlayerInput` log for each player PLUS the match's exact starting
 * `rngSeed`/`playerOrder`/`startTick` (`replayStore.ts`'s
 * `replay_matches` table, populated by `ArenaRoom`'s `ReplayReporter` for
 * a live 1v1, or left absent for a ladder match — see `ladder.ts`'s file
 * header for why: the ladder plays on a DIFFERENT, simplified arena, so
 * reconstructing it via `defaultMapGeometry()` here would silently render
 * the wrong scene). This module:
 *   1. Rebuilds the exact tick-`startTick` `WorldState` two players began
 *      from (`buildInitialWorldState`) — mirrors `ArenaRoom.onJoin`'s
 *      player construction EXACTLY (same field values, same order) so a
 *      client-reconstructed match is bit-identical to what the server
 *      actually simulated.
 *   2. Groups the raw per-player logs into one `PlayerInput` per tick
 *      (`groupInputsByTick`), matching `server/replay.ts`'s `replayMatch`
 *      reference implementation exactly (same grouping key: `input.tick`,
 *      not recording order).
 *   3. Deterministically re-simulates from the start up to any requested
 *      tick via `@flagged/sim`'s `tick()` (`simulateToTick`) — "seeking"
 *      a pure function of `(state, inputs) => state` means re-running from
 *      the beginning; that is correct, not a workaround (see
 *      `ReplayPlayback.tsx`'s file header for how the UI keeps this off
 *      the render-frame hot path).
 *
 * Determinism contract this exists to serve (see
 * `packages/sim/test/tick.test.ts`): the exact same `(initialState,
 * inputsByTick)` pair fed through `simulateToTick` for the same `targetTick`
 * always produces bit-identical output — verified in
 * `replayLogic.test.ts`'s own "same log -> same state at tick N" test.
 */

import {
  createRng,
  spawnFacingYaw,
  spawnPositions,
  tick as simTick,
  defaultMapGeometry,
  SIM_CONSTANTS,
  type EnemyView,
  type PlayerId,
  type PlayerInput,
  type PlayerState,
  type PlayerView,
  type TickEvent,
  type WorldState
} from '@flagged/sim';

/** One player's raw recorded input log, exactly `GET /replays/:matchId`'s per-entry shape. */
export interface ReplayInputTick {
  readonly tick: number;
  readonly move: { readonly x: number; readonly z: number };
  readonly yaw: number;
  readonly pitch: number;
  readonly fire: boolean;
}

export interface PlayerReplayLog {
  readonly playerId: PlayerId;
  readonly inputs: readonly ReplayInputTick[];
}

/** The match's exact starting-state facts, exactly `replayStore.ts`'s `ReplayInitialState` shape. */
export interface ReplayInitialStateInfo {
  readonly rngSeed: number;
  readonly playerOrder: readonly [PlayerId, PlayerId];
  readonly startTick: number;
}

/**
 * One player's fresh spawn state, matching `ArenaRoom.onJoin`'s
 * `newPlayer` construction FIELD-FOR-FIELD. Any drift here (a field this
 * repo's server sets that this function forgets) would make a "replay"
 * silently diverge from what the server actually simulated — this is the
 * single most load-bearing function in this module, so keep it in lockstep
 * with `ArenaRoom.ts`'s `onJoin` if that ever changes.
 */
function freshSpawnState(playerId: PlayerId, seatIndex: 0 | 1): PlayerState {
  const [posA, posB] = spawnPositions();
  return {
    id: playerId,
    pos: seatIndex === 0 ? posA : posB,
    yaw: spawnFacingYaw(seatIndex),
    pitch: 0,
    vel: { x: 0, y: 0, z: 0 },
    health: SIM_CONSTANTS.MAX_HEALTH,
    weapon: 'rifle',
    lastFireTick: -1,
    ammoInMag: SIM_CONSTANTS.MAG_SIZE,
    ammoReserve: SIM_CONSTANTS.RESERVE_AMMO_MAX,
    reloadEndTick: -1
  };
}

/**
 * Rebuild the exact starting `WorldState` a match began from, given only
 * what `replay_matches` persisted (rngSeed/playerOrder/startTick) plus the
 * shared, pure `defaultMapGeometry()`. `status: 'countdown'` mirrors the
 * moment `ArenaRoom` actually constructs `this.replayRecorder` (right
 * after flipping both-seats-filled status to `'countdown'`, see
 * `ArenaRoom.ts`'s match-start block) — matching that exactly means
 * replaying this state through the recorded input log reaches the SAME
 * `phaseEndTick`/round-timer behaviour the live match had.
 */
export function buildInitialWorldState(info: ReplayInitialStateInfo): WorldState {
  const [playerAId, playerBId] = info.playerOrder;
  return {
    tick: info.startTick,
    players: {
      [playerAId]: freshSpawnState(playerAId, 0),
      [playerBId]: freshSpawnState(playerBId, 1)
    },
    playerOrder: info.playerOrder,
    map: defaultMapGeometry(),
    rng: createRng(info.rngSeed),
    status: 'countdown',
    scores: {},
    kills: {},
    deaths: {},
    round: 1,
    phaseEndTick: info.startTick + SIM_CONSTANTS.PRE_ROUND_COUNTDOWN_TICKS,
    roundHistory: [],
    matchWinner: null
  };
}

/**
 * Group per-player replay logs into one `Record<PlayerId, PlayerInput>`
 * per tick — mirrors `server/replay.ts`'s `replayMatch` grouping exactly
 * (keyed by `input.tick`, the tick the input was FOR, never recording
 * order) so re-simulating here reproduces the live match bit-for-bit.
 */
export function groupInputsByTick(
  logs: readonly PlayerReplayLog[]
): ReadonlyMap<number, Readonly<Partial<Record<PlayerId, PlayerInput>>>> {
  const byTick = new Map<number, Partial<Record<PlayerId, PlayerInput>>>();
  for (const log of logs) {
    for (const input of log.inputs) {
      const bucket = byTick.get(input.tick) ?? {};
      byTick.set(input.tick, { ...bucket, [log.playerId]: { ...input } });
    }
  }
  return byTick;
}

/** The full tick range a replay's recorded log covers — the union across players, since logs need not start/end on the same tick. */
export function tickRange(logs: readonly PlayerReplayLog[]): { readonly minTick: number; readonly maxTick: number } {
  let minTick = Infinity;
  let maxTick = -Infinity;
  for (const log of logs) {
    for (const input of log.inputs) {
      if (input.tick < minTick) minTick = input.tick;
      if (input.tick > maxTick) maxTick = input.tick;
    }
  }
  if (!Number.isFinite(minTick) || !Number.isFinite(maxTick)) return { minTick: 0, maxTick: 0 };
  return { minTick, maxTick };
}

/** Clamp a requested scrub tick into the valid recorded range — never let the UI request a tick that doesn't exist. */
export function clampTick(requested: number, minTick: number, maxTick: number): number {
  if (maxTick < minTick) return minTick;
  return Math.min(maxTick, Math.max(minTick, requested));
}

/**
 * The first tick playback should OPEN on (Task #31 bug fix): the first tick
 * of live play, not the recorded log's first tick.
 *
 * `tickRange(logs).minTick` is the first tick ANY player has a recorded
 * input for — in practice that's very close to `info.startTick`, i.e. the
 * very beginning of the match. But every match opens with a
 * `SIM_CONSTANTS.PRE_ROUND_COUNTDOWN_TICKS`-long (5s @ 30Hz = 150 ticks)
 * frozen countdown (`buildInitialWorldState`'s `status: 'countdown'`,
 * mirroring `ArenaRoom`'s own match-start block) before `tick()` ever moves
 * anyone. Opening the scrub bar at the log's raw first tick means a viewer
 * pressing Play sees two motionless players for the first 5 seconds — which
 * is exactly what a "nothing is happening" playtest report was actually
 * observing; the replay was never stuck, it was showing a real frozen
 * countdown before the fixed-length countdown had elapsed.
 *
 * The countdown's exact length is deterministic (`SIM_CONSTANTS`), so the
 * first live tick can be computed directly — `startTick +
 * PRE_ROUND_COUNTDOWN_TICKS + 1` is the first tick `tick()` flips `status`
 * away from `'countdown'` (mirrors `phaseEndTick`'s own construction in
 * `buildInitialWorldState`). Clamped into `[minTick, maxTick]` so a replay
 * shorter than one countdown (or missing early input records) still opens
 * on a valid, in-range tick rather than one past the end of the log.
 */
export function firstLiveTick(info: ReplayInitialStateInfo, minTick: number, maxTick: number): number {
  const candidate = info.startTick + SIM_CONSTANTS.PRE_ROUND_COUNTDOWN_TICKS + 1;
  return clampTick(candidate, minTick, maxTick);
}

/**
 * Deterministically re-simulate from `initialState` up to (and including)
 * `targetTick`, applying exactly the grouped inputs recorded for each
 * intervening tick — this IS what "seeking" means for a pure `tick()`
 * simulation (see this file's header): there is no cheaper correct way to
 * reach an arbitrary tick than replaying every tick up to it, since
 * `tick()`'s only inputs are the previous state and that tick's own
 * inputs. Ticks with no recorded input for a player are passed an empty
 * input map for that tick — `tick()`'s own documented contract already
 * treats a missing entry as "no new input" (zero move intent, unchanged
 * yaw/pitch, fire=false), so this requires no special-casing here.
 *
 * `targetTick` below `initialState.tick` clamps to `initialState.tick`
 * (never simulates backwards — there is nothing to simulate before the
 * start).
 */
export function simulateToTick(
  initialState: WorldState,
  inputsByTick: ReadonlyMap<number, Readonly<Partial<Record<PlayerId, PlayerInput>>>>,
  targetTick: number
): WorldState {
  return simulateToTickWithEvents(initialState, inputsByTick, targetTick).state;
}

/**
 * Same re-simulation as `simulateToTick`, but also returns every `TickEvent`
 * (fire/hit) emitted along the way (Task #31: replay playback hardcoded
 * `recentEvents: []`, so tracers/muzzle flashes/impact sparks never played
 * during replay even though the exact same `tick()` this module already
 * calls produces real `FireEvent`/`HitEvent`s for a live match). Kept as a
 * separate function rather than changing `simulateToTick`'s return type —
 * that function's `WorldState`-only contract is exercised directly by
 * `replayLogic.test.ts`'s determinism tests and by `ReplaySimCache`'s
 * pre-existing callers; this is the one new call site that also needs
 * events.
 */
export function simulateToTickWithEvents(
  initialState: WorldState,
  inputsByTick: ReadonlyMap<number, Readonly<Partial<Record<PlayerId, PlayerInput>>>>,
  targetTick: number
): { readonly state: WorldState; readonly events: readonly TickEvent[] } {
  if (targetTick <= initialState.tick) return { state: initialState, events: [] };

  let state = initialState;
  const events: TickEvent[] = [];
  for (let t = initialState.tick + 1; t <= targetTick; t++) {
    const inputs = inputsByTick.get(t) ?? {};
    const result = simTick(state, inputs);
    state = result.nextState;
    if (result.events.length > 0) events.push(...result.events);
  }
  return { state, events };
}

/** Whole-degree yaw for display — inputs are stored in radians (§5's `PlayerInput` shape). */
export function yawDegrees(yawRadians: number): number {
  return Math.round((yawRadians * 180) / Math.PI);
}

export function pitchDegrees(pitchRadians: number): number {
  return Math.round((pitchRadians * 180) / Math.PI);
}

/**
 * The `PlayerView` a FREE SPECTATOR camera renders from during replay
 * playback (Task #25, hard rule from the task brief): every OTHER player
 * in `state` is included as a visible enemy UNCONDITIONALLY — no LOS
 * check, unlike `viewFor` (`@flagged/sim`'s `tick.ts`).
 *
 * WHY THIS IS NOT A VIEW-GATE WEAKENING (read before touching this
 * function): `viewFor` and the live path are completely untouched by this
 * module — this function does not call, wrap, or modify `viewFor` at all.
 * It exists ONLY for replay playback, where the match already happened and
 * `state` is the same fully-authoritative `WorldState` a spectator could
 * always legitimately be shown once a round is over (§9: "in a REPLAY the
 * match is over and you are re-simulating authoritative state, so full
 * visibility is legitimate here — that is the point of a spectator view").
 * A live match's `ArenaRoom`/`net.ts` path never calls this function, and
 * `packages/server/test/ArenaRoom.test.ts`'s LOS-gate test exercises the
 * REAL live path (`viewFor` inside `tick.ts`), which this file does not
 * touch — see `replayLogic.test.ts`'s own coverage for the contrast.
 */
export function spectatorView(state: WorldState, focusPlayerId: PlayerId): PlayerView {
  const self = state.players[focusPlayerId];
  if (!self) {
    throw new Error(`spectatorView: unknown playerId "${focusPlayerId}"`);
  }

  const visibleEnemies: EnemyView[] = [];
  for (const id of state.playerOrder) {
    if (id === focusPlayerId) continue;
    const enemy = state.players[id];
    if (!enemy) continue;
    visibleEnemies.push({
      id: enemy.id,
      pos: enemy.pos,
      yaw: enemy.yaw,
      pitch: enemy.pitch,
      health: enemy.health,
      weapon: enemy.weapon
    });
  }

  return {
    tick: state.tick,
    self,
    visibleEnemies,
    map: state.map,
    status: state.status,
    scores: state.scores
  };
}
