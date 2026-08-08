/**
 * Persists tick-indexed input logs (§7, §7.5), keyed by match id, so an
 * archived match can be re-run through the deterministic `tick()` against
 * a retrained detector (§8), or replayed as a full 3D scene by the client
 * (Task #25). Recording itself happens in `server/replay.ts` (Colyseus
 * room, live matches) or inline in `ladder.ts` (headless ladder matches) —
 * this module is purely the persistence layer `api` owns (§4: the realtime
 * server never writes to the DB directly, it reports results to `api`).
 *
 * Two things are persisted per match, in two tables (`db.ts`):
 *  - `replay_logs`: the tick-indexed `PlayerInput` log itself, one row per
 *    (match, player, tick) — unchanged from the original replay-viewer scope.
 *  - `replay_matches`: the match's starting RNG seed + player order (Task
 *    #25) — the piece a client needs, alongside the shared
 *    `defaultMapGeometry()`, to reconstruct the EXACT starting `WorldState`
 *    and re-simulate the match bit-exactly via `@flagged/sim`'s `tick()`.
 */

import { Router } from 'express';
import type { PlayerId } from '@flagged/sim';
import type { ApiDatabase } from './db.js';
import type { PlayerInputLog } from './detectorAdapter.js';
import { asyncRoute, sendFailure, sendSuccess } from './httpErrors.js';
import { appendReplaySchema, matchIdParamSchema, saveReplayInitialStateSchema } from './schemas.js';

interface ReplayRow {
  tick: number;
  input_json: string;
}

/** The starting-state fields a client needs to reconstruct `WorldState` (Task #25) — map is rebuilt via `defaultMapGeometry()`, not stored. */
export interface ReplayInitialState {
  readonly rngSeed: number;
  readonly playerOrder: readonly [PlayerId, PlayerId];
  readonly startTick: number;
}

interface ReplayMatchRow {
  rng_seed: number;
  player_order_json: string;
  start_tick: number;
}

/** Append a batch of per-tick inputs for one player in one match. Idempotent per (matchId, playerId, tick) via primary key. */
export function appendReplayInputs(
  db: ApiDatabase,
  matchId: string,
  playerId: string,
  inputs: readonly { readonly tick: number; readonly move: { readonly x: number; readonly z: number }; readonly yaw: number; readonly pitch: number; readonly fire: boolean }[]
): void {
  const insert = db.prepare(
    'INSERT OR REPLACE INTO replay_logs (match_id, player_id, tick, input_json) VALUES (?, ?, ?, ?)'
  );
  const txn = db.transaction((rows: typeof inputs) => {
    for (const input of rows) {
      insert.run(matchId, playerId, input.tick, JSON.stringify(input));
    }
  });
  txn(inputs);
}

/** Fetch the full tick-ordered input log for one player in one match. */
export function getReplayLog(db: ApiDatabase, matchId: string, playerId: string): PlayerInputLog['inputs'] {
  const rows = db
    .prepare<[string, string], ReplayRow>(
      'SELECT tick, input_json FROM replay_logs WHERE match_id = ? AND player_id = ? ORDER BY tick ASC'
    )
    .all(matchId, playerId);
  return rows.map((row) => JSON.parse(row.input_json) as PlayerInputLog['inputs'][number]);
}

/** Every distinct player id that has a recorded log for this match. */
export function listReplayPlayers(db: ApiDatabase, matchId: string): readonly string[] {
  const rows = db
    .prepare<[string], { player_id: string }>(
      'SELECT DISTINCT player_id FROM replay_logs WHERE match_id = ?'
    )
    .all(matchId);
  return rows.map((r) => r.player_id);
}

/**
 * Persist a match's starting RNG seed + player order (Task #25). Idempotent
 * per `matchId` via `INSERT OR REPLACE` — a caller that retries a failed
 * report (e.g. `ArenaRoom`'s best-effort HTTP reporting) never produces a
 * duplicate or conflicting row.
 */
export function saveReplayInitialState(
  db: ApiDatabase,
  matchId: string,
  rngSeed: number,
  playerOrder: readonly [PlayerId, PlayerId],
  startTick: number
): void {
  db.prepare(
    'INSERT OR REPLACE INTO replay_matches (match_id, rng_seed, player_order_json, start_tick) VALUES (?, ?, ?, ?)'
  ).run(matchId, rngSeed, JSON.stringify(playerOrder), startTick);
}

/** Fetch a match's starting RNG seed + player order + start tick, or `null` if never recorded (e.g. an older match predating Task #25, or a match still mid-flight). */
export function getReplayInitialState(db: ApiDatabase, matchId: string): ReplayInitialState | null {
  const row = db
    .prepare<[string], ReplayMatchRow>(
      'SELECT rng_seed, player_order_json, start_tick FROM replay_matches WHERE match_id = ?'
    )
    .get(matchId);
  if (!row) return null;
  const playerOrder = JSON.parse(row.player_order_json) as [PlayerId, PlayerId];
  return { rngSeed: row.rng_seed, playerOrder, startTick: row.start_tick };
}

export function buildReplayStoreRouter(db: ApiDatabase): Router {
  const router = Router();

  router.post(
    '/replays',
    asyncRoute(async (req, res) => {
      const parsed = appendReplaySchema.safeParse(req.body);
      if (!parsed.success) {
        sendFailure(res, 400, 'Invalid replay input batch.');
        return;
      }
      appendReplayInputs(db, parsed.data.matchId, parsed.data.playerId, parsed.data.inputs);
      sendSuccess(res, { appended: parsed.data.inputs.length }, 201);
    })
  );

  /**
   * Persist a match's starting RNG seed + player order (Task #25). A
   * separate call from `POST /replays` (which is per-player, called once
   * per player's input batch) because the starting state is a single,
   * per-MATCH fact — `ArenaRoom`'s `ReplayReporter`/`ladder.ts`'s
   * `runLadderCycle` each call this once, after the per-player input
   * batches, so both a live 1v1 and a headless ladder match populate it the
   * same way.
   */
  router.post(
    '/replays/:matchId/initial-state',
    asyncRoute(async (req, res) => {
      const paramsParsed = matchIdParamSchema.safeParse(req.params);
      const bodyParsed = saveReplayInitialStateSchema.safeParse({ ...req.body, matchId: req.params.matchId });
      if (!paramsParsed.success || !bodyParsed.success) {
        sendFailure(res, 400, 'Invalid replay initial-state payload.');
        return;
      }
      saveReplayInitialState(
        db,
        bodyParsed.data.matchId,
        bodyParsed.data.rngSeed,
        bodyParsed.data.playerOrder,
        bodyParsed.data.startTick
      );
      sendSuccess(res, { saved: true }, 201);
    })
  );

  router.get(
    '/replays/:matchId',
    asyncRoute(async (req, res) => {
      const parsed = matchIdParamSchema.safeParse(req.params);
      if (!parsed.success) {
        sendFailure(res, 400, 'Invalid match id.');
        return;
      }
      const players = listReplayPlayers(db, parsed.data.matchId);
      const logs = players.map((playerId) => ({
        playerId,
        inputs: getReplayLog(db, parsed.data.matchId, playerId)
      }));
      const initialState = getReplayInitialState(db, parsed.data.matchId);
      sendSuccess(res, { logs, initialState });
    })
  );

  return router;
}
