/**
 * Reconstructs per-player `TickRecord[]` from a headless `PlayerInputLog`
 * pair (the shape `packages/api/src/detectorAdapter.ts`'s `adjudicate()`
 * contract receives) by replaying both players' recorded inputs through
 * `@flagged/sim`'s pure, deterministic `tick()` — exactly the technique
 * `packages/server/src/replay.ts`'s `replayMatch` uses for "re-run this
 * match against a retrained detector" (§7, §8).
 *
 * WHY THIS IS NECESSARY: `PlayerInputLog` (the cross-package adjudication
 * contract) carries each player's raw `PlayerInput` stream (move/yaw/pitch/
 * fire intent) and their own `TickEvent`s, but NOT position — `PlayerInput`
 * is intent only (§5), and position is a resolved OUTPUT of `tick()`, not
 * an input. `features.ts`'s occlusion/angular-velocity/frac-moving features
 * all need per-tick POSITION and LOS, for both players, every tick — not
 * just fire ticks. The only way to recover that from an input log alone is
 * to actually run the deterministic simulation forward, which is safe
 * precisely because `tick()` is pure and `PlayerInput` is the complete
 * input surface (§5).
 *
 * ASSUMPTION THIS MODULE MAKES EXPLICIT: `adjudicate()`'s contract has no
 * initial `WorldState` or map geometry field, so this module seeds the
 * replay with `@flagged/sim`'s shared `defaultMapGeometry()`/
 * `spawnPositions()` (the live game's actual arena — the SAME functions
 * `ArenaRoom.ts` now calls) rather than `packages/api/src/ladder.ts`'s
 * separate, simpler headless-ladder arena (`makeArena()`/`makeInitialState()`,
 * which has no interior walls). That second mismatch (this module vs.
 * `ladder.ts`) is real and still unresolved for the same reason as before —
 * changing `DetectorAdjudication`'s request shape to carry a real
 * map/initial-state field would require updating every caller in
 * `ladder.ts`/`ranking.ts` (`detectorAdapter.ts`'s own docblock), which is
 * out of THIS task's scope. What moving map/spawn construction into
 * `@flagged/sim` DOES fix is the drift between this module and
 * `ArenaRoom.ts` — those two used to be two independent, hand-copied
 * literals (they had already silently diverged: this module's map didn't
 * match `ArenaRoom.ts`'s exactly). Now there is exactly one source of truth
 * for "the live game's arena," and this module and `ArenaRoom.ts` both read
 * it, so they cannot drift again.
 */

import {
  tick,
  defaultMapGeometry,
  spawnPositions,
  spawnFacingYaw,
  SIM_CONSTANTS,
  type PlayerId,
  type PlayerInput,
  type TickEvent,
  type WorldState
} from '@flagged/sim';
import { buildTickRecord, type TickRecord } from './tickRecord.js';

export interface ReplayInputLog {
  readonly playerId: PlayerId;
  readonly inputs: readonly PlayerInput[];
}

function makeReplayInitialState(playerAId: PlayerId, playerBId: PlayerId, seed: number): WorldState {
  const [posA, posB] = spawnPositions();
  return {
    tick: 0,
    players: {
      [playerAId]: {
        id: playerAId,
        pos: posA,
        yaw: spawnFacingYaw(0),
        pitch: 0,
        vel: { x: 0, y: 0, z: 0 },
        health: 100,
        weapon: 'rifle',
        lastFireTick: -1,
        ammoInMag: SIM_CONSTANTS.MAG_SIZE,
        ammoReserve: SIM_CONSTANTS.RESERVE_AMMO_MAX,
        reloadEndTick: -1
      },
      [playerBId]: {
        id: playerBId,
        pos: posB,
        yaw: spawnFacingYaw(1),
        pitch: 0,
        vel: { x: 0, y: 0, z: 0 },
        health: 100,
        weapon: 'rifle',
        lastFireTick: -1,
        ammoInMag: SIM_CONSTANTS.MAG_SIZE,
        ammoReserve: SIM_CONSTANTS.RESERVE_AMMO_MAX,
        reloadEndTick: -1
      }
    },
    playerOrder: [playerAId, playerBId],
    map: defaultMapGeometry(),
    rng: { seed: (seed ^ 0x9e3779b9) >>> 0 },
    status: 'active',
    scores: { [playerAId]: 0, [playerBId]: 0 },
    kills: { [playerAId]: 0, [playerBId]: 0 },
    deaths: { [playerAId]: 0, [playerBId]: 0 },
    round: 1,
    phaseEndTick: -1,
    roundHistory: [],
    matchWinner: null
  };
}

/**
 * Replay two players' full input logs through `tick()` and return each
 * player's reconstructed `TickRecord[]`, in tick order, ready for
 * `extractFeatures`'s sliding-window slicing. `logs` must contain exactly
 * two entries (1v1, §7). Inputs are matched by array index (both logs are
 * expected to have one input per tick, same length, as `ladder.ts` and
 * `ArenaRoom`'s `ReplayRecorder` both produce) — an index with a missing
 * counterpart on the other side is treated as "no input this tick" for
 * that player, matching `tick()`'s own documented contract for a missing
 * per-player entry.
 */
export function replayToTickRecords(
  logs: readonly ReplayInputLog[],
  seed: number = 1
): ReadonlyMap<PlayerId, readonly TickRecord[]> {
  if (logs.length !== 2) {
    throw new Error(`replayToTickRecords requires exactly 2 player logs (1v1, §7), got ${logs.length}`);
  }
  const [logA, logB] = logs as [ReplayInputLog, ReplayInputLog];

  let state = makeReplayInitialState(logA.playerId, logB.playerId, seed);
  const recordsByPlayer = new Map<PlayerId, TickRecord[]>([
    [logA.playerId, []],
    [logB.playerId, []]
  ]);

  const maxLen = Math.max(logA.inputs.length, logB.inputs.length);
  for (let i = 0; i < maxLen; i++) {
    const inputA = logA.inputs[i];
    const inputB = logB.inputs[i];
    const inputs: Partial<Record<PlayerId, PlayerInput>> = {};
    if (inputA) inputs[logA.playerId] = inputA;
    if (inputB) inputs[logB.playerId] = inputB;

    const result = tick(state, inputs);
    state = result.nextState;

    appendRecord(recordsByPlayer, state, logA.playerId, result.events);
    appendRecord(recordsByPlayer, state, logB.playerId, result.events);
  }

  return recordsByPlayer;
}

function appendRecord(
  recordsByPlayer: Map<PlayerId, TickRecord[]>,
  state: WorldState,
  playerId: PlayerId,
  events: readonly TickEvent[]
): void {
  const record = buildTickRecord(state, playerId, events);
  if (!record) return;
  const list = recordsByPlayer.get(playerId);
  if (list) list.push(record);
}
