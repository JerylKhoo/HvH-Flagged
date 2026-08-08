/**
 * Async ranked-match scheduling (§7.5). A hackathon demo has ~no
 * concurrent players, so real live SBMM is effort no judge sees work —
 * instead:
 *  1. Every submitted cheat enters the ranked pool as a replayable agent.
 *  2. Seeded bot ghosts (`botAgent.ts`) fill the pool early.
 *  3. `runLadderCycle` pairs pool entries by NEAREST rating, runs each
 *     match headless through the deterministic `tick()` from `@flagged/sim`,
 *     has the detector (`detectorAdapter.ts`) adjudicate, and updates
 *     ratings via `ranking.ts`.
 *
 * This scales from one player (vs ghosts) to many, needs zero concurrency,
 * and produces a continuously-updating leaderboard (§7.5).
 */

import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import {
  createRng,
  tick,
  type PlayerId,
  type PlayerInput,
  type RngState,
  type WorldState
} from '@flagged/sim';
import { SIM_CONSTANTS } from '@flagged/sim';
import type { ApiDatabase } from './db.js';
import { botTick } from './botAgent.js';
import { loadCheatAgent, type CheatAgent } from './cheatSandbox/index.js';
import type { Detector, PlayerInputLog } from './detectorAdapter.js';
import { getOrCreateRating } from './ranking.js';
import { reportMatchResult, type PersistableMatchResult } from './matches.js';
import { getCheat, listActiveCheats, type CheatRecord } from './submissions.js';
import { appendReplayInputs } from './replayStore.js';
import { asyncRoute, sendFailure, sendSuccess } from './httpErrors.js';
import { runLadderQuerySchema } from './schemas.js';

/** Max ticks to simulate a single headless ladder match before forcing a result (avoids an infinite standoff). */
const MAX_MATCH_TICKS = SIM_CONSTANTS.TICK_RATE_HZ * 60; // 60 seconds of sim time.

export interface PoolEntry {
  readonly playerId: PlayerId;
  readonly cheatId: string | null;
  readonly isBot: boolean;
  readonly rating: number;
}

/** Build the current ladder pool: every player with at least one active cheat submission, plus registered bot ghosts. */
export function buildPool(db: ApiDatabase): readonly PoolEntry[] {
  const cheats = listActiveCheats(db);
  const seenPlayers = new Set<string>();
  const entries: PoolEntry[] = [];

  for (const cheat of cheats) {
    if (seenPlayers.has(cheat.playerId)) continue;
    seenPlayers.add(cheat.playerId);
    const rating = getOrCreateRating(db, cheat.playerId);
    entries.push({ playerId: cheat.playerId, cheatId: cheat.id, isBot: false, rating: rating.rating });
  }

  const botRows = db
    .prepare<[], { id: string }>('SELECT id FROM players WHERE is_bot = 1')
    .all();
  for (const bot of botRows) {
    if (seenPlayers.has(bot.id)) continue;
    seenPlayers.add(bot.id);
    const rating = getOrCreateRating(db, bot.id);
    entries.push({ playerId: bot.id, cheatId: null, isBot: true, rating: rating.rating });
  }

  return entries;
}

/**
 * Register a seeded bot ghost so it appears in the pool. Idempotent — safe
 * to call repeatedly with the same id (e.g. app startup seeding).
 */
export function ensureBotGhost(db: ApiDatabase, id: string, displayName: string): void {
  db.prepare('INSERT OR IGNORE INTO players (id, display_name, is_bot) VALUES (?, ?, 1)').run(
    id,
    displayName
  );
  getOrCreateRating(db, id);
}

/**
 * Pair pool entries by NEAREST rating (§7.5): sort by rating, then walk
 * adjacent pairs. An odd entry out is dropped for this cycle (paired next
 * time once the pool composition changes). Never pairs a player against
 * themselves.
 */
export function pairByNearestRating(pool: readonly PoolEntry[]): readonly (readonly [PoolEntry, PoolEntry])[] {
  const sorted = [...pool].sort((a, b) => a.rating - b.rating);
  const pairs: (readonly [PoolEntry, PoolEntry])[] = [];
  const used = new Set<number>();

  for (let i = 0; i < sorted.length; i++) {
    if (used.has(i)) continue;
    const a = sorted[i];
    if (!a) continue;
    let bestJ = -1;
    let bestDelta = Infinity;
    for (let j = i + 1; j < sorted.length; j++) {
      if (used.has(j)) continue;
      const b = sorted[j];
      if (!b) continue;
      if (b.playerId === a.playerId) continue;
      const delta = Math.abs(b.rating - a.rating);
      if (delta < bestDelta) {
        bestDelta = delta;
        bestJ = j;
      }
    }
    if (bestJ >= 0) {
      const b = sorted[bestJ];
      if (b) {
        used.add(i);
        used.add(bestJ);
        pairs.push([a, b]);
      }
    }
  }

  return pairs;
}

function makeArena(): WorldState['map'] {
  // A minimal enclosed arena: a floor-defining outer shell so bots don't
  // wander to infinity, with no interior walls (keeps LOS trivial for the
  // ghost baseline — real player-submitted maps are out of scope for v1).
  const bound = 40;
  return {
    walls: [
      { min: { x: -bound, y: -1, z: -bound }, max: { x: bound, y: 0, z: bound } } // floor slab
    ]
  };
}

function makeInitialState(playerAId: PlayerId, playerBId: PlayerId, seed: number): WorldState {
  return {
    tick: 0,
    players: {
      [playerAId]: {
        id: playerAId,
        pos: { x: -5, y: 0, z: 0 },
        yaw: Math.PI / 2,
        pitch: 0,
        vel: { x: 0, y: 0, z: 0 },
        health: SIM_CONSTANTS.MAX_HEALTH,
        weapon: 'rifle',
        lastFireTick: -1,
        ammoInMag: SIM_CONSTANTS.MAG_SIZE,
        ammoReserve: SIM_CONSTANTS.RESERVE_AMMO_MAX,
        reloadEndTick: -1
      },
      [playerBId]: {
        id: playerBId,
        pos: { x: 5, y: 0, z: 0 },
        yaw: -Math.PI / 2,
        pitch: 0,
        vel: { x: 0, y: 0, z: 0 },
        health: SIM_CONSTANTS.MAX_HEALTH,
        weapon: 'rifle',
        lastFireTick: -1,
        ammoInMag: SIM_CONSTANTS.MAG_SIZE,
        ammoReserve: SIM_CONSTANTS.RESERVE_AMMO_MAX,
        reloadEndTick: -1
      }
    },
    playerOrder: [playerAId, playerBId],
    map: makeArena(),
    rng: createRng(seed),
    status: 'active',
    scores: { [playerAId]: 0, [playerBId]: 0 },
    kills: { [playerAId]: 0, [playerBId]: 0 },
    deaths: { [playerAId]: 0, [playerBId]: 0 },
    round: 1,
    // No round timer for headless ladder matches — MAX_MATCH_TICKS below is
    // this loop's own runaway guard, and a mid-match timer-expiry draw
    // would end the match with no result to adjudicate (the ladder's
    // single-round design predates Task #21's multi-round timer and is
    // intentionally NOT extended to it here — see this function's docblock
    // update for why).
    phaseEndTick: -1,
    roundHistory: [],
    matchWinner: null
  };
}

export interface HeadlessMatchResult {
  readonly matchId: string;
  readonly playerAId: PlayerId;
  readonly playerBId: PlayerId;
  readonly scoreA: number;
  readonly scoreB: number;
  readonly flaggedA: boolean;
  readonly flaggedB: boolean;
  readonly suspicionA: number;
  readonly suspicionB: number;
}

/** One pool entry's resolved per-tick decision function for this match, plus how to report why it forfeited (if it did). */
interface ResolvedAgent {
  readonly step: (state: WorldState, rng: RngState) => { readonly input: PlayerInput; readonly rng: RngState };
  /** Non-null once the sandbox has forfeited this entrant (script threw, timed out, or failed to load) — checked after every tick so a bad submission can neither hang the match nor silently keep "playing" once dead. */
  isForfeited(): boolean;
}

/**
 * Resolve one pool entry into a `ResolvedAgent` for this match. Bot ghosts
 * (`entry.cheatId === null`) always run the honest `botTick` baseline —
 * they are the "no cheat" control the ladder can always pair against
 * (`botAgent.ts`'s header). A real cheat submission loads its script into
 * the `node:vm` sandbox (`cheatSandbox/`) and runs `tick()` for real; if
 * the script fails to even load (bad syntax, disallowed reference, etc.)
 * this entrant forfeits from tick zero rather than throwing out of
 * `runHeadlessMatch` and aborting the whole ladder cycle — one bad
 * submission cannot take down the ladder run (hard rule, Task #16).
 */
function resolveAgent(db: ApiDatabase, entry: PoolEntry, seed: number): ResolvedAgent {
  if (entry.isBot || !entry.cheatId) {
    return {
      step: (state, rng) => botTick(state, entry.playerId, rng),
      isForfeited: () => false
    };
  }

  const cheat = getCheat(db, entry.cheatId);
  if (!cheat) {
    // Referenced cheat row vanished between pool build and match run (e.g.
    // deactivated concurrently) — forfeit immediately rather than crash.
    return { step: (state) => ({ input: emptyInput(state.tick), rng: createRng(seed) }), isForfeited: () => true };
  }

  const loaded = loadCheatAgent(cheat.source, entry.playerId, seed);
  if (!loaded.ok) {
    return { step: (state) => ({ input: emptyInput(state.tick), rng: createRng(seed) }), isForfeited: () => true };
  }

  const agent: CheatAgent = loaded.agent;
  return {
    step: (state, rng) => agent.tick(state, rng),
    isForfeited: () => agent.isForfeited
  };
}

function emptyInput(tick: number): PlayerInput {
  return { tick: tick + 1, move: { x: 0, z: 0 }, yaw: 0, pitch: 0, fire: false };
}

/**
 * Run one headless match between two pool entries through the
 * deterministic `tick()`, recording each player's input log, then hand
 * both logs to the detector for adjudication. Bot ghosts use `botTick`;
 * pool entries backed by a real cheat submission run that cheat's actual
 * script through the `node:vm` sandbox (`cheatSandbox/`) instead — this is
 * what makes the ladder measure cheat-evasion skill (§7.5) rather than bot
 * performance. A sandbox forfeit (script threw, timed out, or failed to
 * load) is folded into `flagged*` below, so it counts as a hard loss for
 * that entrant exactly like a real detector flag (§6.4, §7.5).
 */
export async function runHeadlessMatch(
  db: ApiDatabase,
  entryA: PoolEntry,
  entryB: PoolEntry,
  detector: Detector,
  seed: number
): Promise<{ readonly result: HeadlessMatchResult; readonly logs: readonly PlayerInputLog[] }> {
  let state = makeInitialState(entryA.playerId, entryB.playerId, seed);
  let rngA = createRng(seed ^ 0x9e3779b1);
  let rngB = createRng(seed ^ 0x85ebca6b);

  const agentA = resolveAgent(db, entryA, seed ^ 0x27d4eb2f);
  const agentB = resolveAgent(db, entryB, seed ^ 0x165667b1);

  const inputsA: PlayerInput[] = [];
  const inputsB: PlayerInput[] = [];
  const eventsA: PlayerInputLog['events'][number][] = [];
  const eventsB: PlayerInputLog['events'][number][] = [];

  while (state.status !== 'roundOver' && state.tick < MAX_MATCH_TICKS) {
    const stepA = agentA.step(state, rngA);
    const stepB = agentB.step(state, rngB);
    rngA = stepA.rng;
    rngB = stepB.rng;

    inputsA.push(stepA.input);
    inputsB.push(stepB.input);

    const result = tick(state, {
      [entryA.playerId]: stepA.input,
      [entryB.playerId]: stepB.input
    });
    state = result.nextState;

    for (const event of result.events) {
      if ('shooter' in event && event.shooter === entryA.playerId) eventsA.push(event);
      if ('shooter' in event && event.shooter === entryB.playerId) eventsB.push(event);
    }

    // A sandbox forfeit is terminal for the match (mirrors WorkerHost's
    // "already forfeited this round" semantics) — stop simulating once
    // either side can no longer produce a meaningful decision, rather than
    // playing out the remaining ticks against a neutral do-nothing input.
    if (agentA.isForfeited() || agentB.isForfeited()) break;
  }

  const logA: PlayerInputLog = {
    playerId: entryA.playerId,
    inputs: inputsA,
    events: eventsA
  };
  const logB: PlayerInputLog = {
    playerId: entryB.playerId,
    inputs: inputsB,
    events: eventsB
  };

  const adjudications = await detector.adjudicate([logA, logB]);
  const adjA = adjudications.find((a) => a.playerId === entryA.playerId) ?? {
    playerId: entryA.playerId,
    flagged: false,
    suspicion: 0
  };
  const adjB = adjudications.find((a) => a.playerId === entryB.playerId) ?? {
    playerId: entryB.playerId,
    flagged: false,
    suspicion: 0
  };

  const result: HeadlessMatchResult = {
    matchId: randomUUID(),
    playerAId: entryA.playerId,
    playerBId: entryB.playerId,
    scoreA: state.scores[entryA.playerId] ?? 0,
    scoreB: state.scores[entryB.playerId] ?? 0,
    // A sandbox forfeit is a hard loss regardless of the detector's own
    // verdict (§7.5 "flagged during the round -> loss (hard)") — OR it in
    // alongside the detector's own flag rather than replacing it, so a
    // script that BOTH got flagged AND later crashed still reads as
    // flagged, not un-flagged-by-omission.
    flaggedA: adjA.flagged || agentA.isForfeited(),
    flaggedB: adjB.flagged || agentB.isForfeited(),
    suspicionA: adjA.suspicion,
    suspicionB: adjB.suspicion
  };

  return { result, logs: [logA, logB] };
}

/**
 * Run one ladder cycle: build the pool, pair by nearest rating, play each
 * pairing headless, adjudicate, update ratings, persist match + replay
 * rows. `maxMatches` bounds how many pairings run in one call (an HTTP
 * request handler calls this synchronously, so an unbounded cycle could
 * hang the request).
 */
export async function runLadderCycle(
  db: ApiDatabase,
  detector: Detector,
  detectorVersion: string,
  maxMatches: number
): Promise<readonly HeadlessMatchResult[]> {
  const pool = buildPool(db);
  const pairs = pairByNearestRating(pool).slice(0, maxMatches);
  const results: HeadlessMatchResult[] = [];

  for (const [entryA, entryB] of pairs) {
    const seed = Math.floor(Math.random() * 0xffffffff) >>> 0;
    const { result, logs } = await runHeadlessMatch(db, entryA, entryB, detector, seed);

    const persistable: PersistableMatchResult = {
      matchId: result.matchId,
      playerAId: result.playerAId,
      playerBId: result.playerBId,
      cheatAId: entryA.cheatId,
      cheatBId: entryB.cheatId,
      scoreA: result.scoreA,
      scoreB: result.scoreB,
      flaggedA: result.flaggedA,
      flaggedB: result.flaggedB,
      suspicionA: result.suspicionA,
      suspicionB: result.suspicionB,
      detectorVersion,
      source: 'ladder'
    };

    reportMatchResult(db, persistable);
    for (const log of logs) {
      appendReplayInputs(db, result.matchId, log.playerId, log.inputs);
    }
    // Deliberately NOT calling `saveReplayInitialState` here (Task #25):
    // this module's `makeArena()` (above) is a distinct, simplified arena
    // from the live 1v1 arena (`@flagged/sim`'s `defaultMapGeometry()`) —
    // an enclosed floor slab with no interior walls, chosen for ladder
    // matches so bot-ghost LOS stays trivial. The client's replay viewer
    // reconstructs a match's starting `WorldState` via `defaultMapGeometry()`
    // (the only geometry it has a shared source of truth for); doing that
    // for a ladder match would silently render the WRONG arena. A ladder
    // match's tick-indexed input log is still persisted (`appendReplayInputs`
    // above) for detector re-adjudication (§8) — it simply has no
    // `replay_matches` row, so `GET /replays/:matchId` reports
    // `initialState: null` and the client shows "3D playback unavailable"
    // rather than a wrong scene.

    results.push(result);
  }

  return results;
}

export function buildLadderRouter(db: ApiDatabase, detector: Detector, detectorVersion: string): Router {
  const router = Router();

  router.post(
    '/ladder/run',
    asyncRoute(async (req, res) => {
      const parsed = runLadderQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        sendFailure(res, 400, 'Invalid ladder run parameters.');
        return;
      }
      const results = await runLadderCycle(db, detector, detectorVersion, parsed.data.maxMatches);
      sendSuccess(res, { matchesRun: results.length, results });
    })
  );

  router.get(
    '/ladder/pool',
    asyncRoute(async (_req, res) => {
      sendSuccess(res, buildPool(db));
    })
  );

  return router;
}

/** Re-exported so callers (e.g. `index.ts` seeding) don't need a separate import. */
export type { CheatRecord };
