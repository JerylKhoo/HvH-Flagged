/**
 * Match result ingestion (§4, §7.5): the ONE place a completed match's
 * outcome is persisted to the `matches` table and fed into Glicko-2
 * ranking. Shared by two callers:
 *
 *   1. `ladder.ts`'s headless async ranked ladder (`source: 'ladder'`).
 *   2. `POST /matches` below, called by the realtime server
 *      (`packages/server/src/ArenaRoom.ts`) when a LIVE 1v1 room-code
 *      match ends (`source: 'live'`).
 *
 * This is the load-bearing seam for §4's rule: "the realtime server never
 * writes to the DB directly — it reports match results to the API, which
 * updates ratings." `ArenaRoom` calls this HTTP route; nothing in
 * `packages/server` ever opens the SQLite file.
 */

import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import type { ApiDatabase } from './db.js';
import { requireAuth } from './auth/authRouter.js';
import { asyncRoute, formatValidationError, sendFailure, sendSuccess } from './httpErrors.js';
import { emitLeaderboardChanged } from './leaderboardEvents.js';
import { playerIdParamSchema } from './schemas.js';
import { applyMatchResult, resolveMatchOutcome, type MatchPlayerResult } from './ranking.js';

/** Where a persisted match result came from — kept as a plain string column (see `db.ts`'s `matches.source`), not an enum type, so a new source never requires a migration. */
export type MatchSource = 'ladder' | 'live';

export interface PersistableMatchResult {
  readonly matchId: string;
  readonly playerAId: string;
  readonly playerBId: string;
  readonly cheatAId: string | null;
  readonly cheatBId: string | null;
  readonly scoreA: number;
  readonly scoreB: number;
  readonly flaggedA: boolean;
  readonly flaggedB: boolean;
  /** True when that player LEFT a live match — a loss regardless of score. */
  readonly forfeitedA?: boolean;
  readonly forfeitedB?: boolean;
  readonly suspicionA: number;
  readonly suspicionB: number;
  readonly detectorVersion: string;
  readonly source: MatchSource;
}

/**
 * Insert one row into `matches`. Pure persistence — does NOT touch
 * ratings; callers run `applyMatchResult` themselves (see
 * `reportMatchResult` below and `ladder.ts`'s `runLadderCycle`) so the
 * "compute outcome -> persist match -> update ratings" sequence stays
 * explicit at each call site rather than hidden inside this function.
 */
export function persistMatch(
  db: ApiDatabase,
  result: PersistableMatchResult,
  outcomeA: number,
  outcomeB: number
): void {
  db.prepare(
    `INSERT INTO matches
      (id, player_a_id, player_b_id, cheat_a_id, cheat_b_id, score_a, score_b,
       flagged_a, flagged_b, suspicion_a, suspicion_b, outcome_a, outcome_b,
       detector_version, source)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    result.matchId,
    result.playerAId,
    result.playerBId,
    result.cheatAId,
    result.cheatBId,
    result.scoreA,
    result.scoreB,
    result.flaggedA ? 1 : 0,
    result.flaggedB ? 1 : 0,
    result.suspicionA,
    result.suspicionB,
    outcomeA,
    outcomeB,
    result.detectorVersion,
    result.source
  );
}

/**
 * Resolve the Glicko-2 outcome (§7.5's binding rule), persist the match
 * row, and apply the rating update — the full "report a completed match"
 * pipeline, reused by both the ladder and the live-match HTTP route so
 * they can never drift on ordering (resolve -> persist -> rate).
 *
 * This is also the ONE place ratings change (both callers funnel through
 * it), so it is the sole broadcast trigger for the leaderboard's live
 * stream (`leaderboardEvents.ts`) — emitted only after the rating update
 * actually lands, never before, so a subscriber that re-fetches on the
 * event always sees the new state.
 */
export function reportMatchResult(
  db: ApiDatabase,
  result: PersistableMatchResult
): ReturnType<typeof applyMatchResult> {
  const playerAResult: MatchPlayerResult = { playerId: result.playerAId, score: result.scoreA, flagged: result.flaggedA };
  const playerBResult: MatchPlayerResult = { playerId: result.playerBId, score: result.scoreB, flagged: result.flaggedB };
  // Forfeit outranks score — see `resolveMatchOutcome`. Passed separately
  // from `MatchPlayerResult` so the stored match row keeps the real scores
  // (a 3-1 quit is still recorded as 3-1, just resolved as a loss).
  const forfeitA = result.forfeitedA === true;
  const forfeitB = result.forfeitedB === true;
  const { outcomeA, outcomeB } = resolveMatchOutcome(
    { ...playerAResult, forfeited: forfeitA },
    { ...playerBResult, forfeited: forfeitB }
  );

  // Auto-register both players before persisting, mirroring `submitCheat`'s
  // behaviour. A live 1v1 (§7) is reported by `ArenaRoom` for two players who
  // may never have submitted a cheat — without this, `matches`' FK to
  // `players` fails and the whole rating pipeline 500s, so live matches would
  // silently never update ratings.
  const registerPlayer = db.prepare(
    'INSERT OR IGNORE INTO players (id, display_name, is_bot) VALUES (?, ?, 0)'
  );
  registerPlayer.run(result.playerAId, result.playerAId);
  registerPlayer.run(result.playerBId, result.playerBId);

  persistMatch(db, result, outcomeA, outcomeB);
  const ratings = applyMatchResult(db, playerAResult, playerBResult);
  emitLeaderboardChanged();
  return ratings;
}

// ---------------------------------------------------------------------------
// HTTP route — POST /matches (realtime server -> API, §4)
// ---------------------------------------------------------------------------

const idSchema = z.string().trim().min(1).max(128);

/** Request body for a live match report from `ArenaRoom`. `matchId` is optional — a fresh room generates one server-side if omitted, so a caller never has to invent a UUID scheme of its own. */
export const reportMatchSchema = z.object({
  matchId: idSchema.optional(),
  playerAId: idSchema,
  playerBId: idSchema,
  cheatAId: idSchema.nullable().optional().default(null),
  cheatBId: idSchema.nullable().optional().default(null),
  scoreA: z.number().finite(),
  scoreB: z.number().finite(),
  flaggedA: z.boolean(),
  flaggedB: z.boolean(),
  /** True when that player LEFT a live match. A forfeit is a loss regardless of score (see `resolveMatchOutcome`). Optional so existing callers stay valid. */
  forfeitedA: z.boolean().optional().default(false),
  forfeitedB: z.boolean().optional().default(false),
  suspicionA: z.number().min(0).max(1),
  suspicionB: z.number().min(0).max(1),
  detectorVersion: z.string().trim().min(1).max(64)
});
export type ReportMatchInput = z.infer<typeof reportMatchSchema>;

// ---------------------------------------------------------------------------
// GET /players/:playerId/matches — a player's own match history (Task #25)
// ---------------------------------------------------------------------------

/** One row of a player's own match history — enough to label a replay-viewer list entry without a second round trip. */
export interface PlayerMatchRow {
  readonly matchId: string;
  readonly opponentId: string;
  readonly opponentName: string;
  /** From THIS player's perspective: did they win, lose, or get flagged (a flag is always a loss regardless of score, §7.5)? */
  readonly result: 'won' | 'lost' | 'flagged';
  readonly myScore: number;
  readonly opponentScore: number;
  readonly detectorVersion: string;
  readonly source: MatchSource;
  readonly playedAt: string;
  /** Whether a recorded replay (tick log + starting state) exists for this match, i.e. whether the replay viewer can offer full 3D playback for it (see `ladder.ts`'s file header for why a ladder match's initial state is deliberately never recorded). */
  readonly hasReplay: boolean;
}

interface PlayerMatchQueryRow {
  id: string;
  player_a_id: string;
  player_b_id: string;
  score_a: number;
  score_b: number;
  flagged_a: number;
  flagged_b: number;
  outcome_a: number;
  outcome_b: number;
  detector_version: string;
  source: string;
  created_at: string;
  opponent_id: string;
  opponent_name: string;
  has_replay_state: number;
}

/**
 * Every match `playerId` took part in, most recent first, from that
 * player's own perspective. `playerId` appears in the query as BOTH
 * `player_a_id` and `player_b_id` params (a match row doesn't know which
 * side "the requester" was on ahead of time) — this is the ONLY filter,
 * so a player can never see a match they were not part of (hard
 * requirement, Task #25: "Only ever return matches that player actually
 * took part in").
 */
export function listMatchesForPlayer(db: ApiDatabase, playerId: string): readonly PlayerMatchRow[] {
  const rows = db
    .prepare<[string, string, string, string], PlayerMatchQueryRow>(
      `SELECT
         m.id, m.player_a_id, m.player_b_id, m.score_a, m.score_b,
         m.flagged_a, m.flagged_b, m.outcome_a, m.outcome_b,
         m.detector_version, m.source, m.created_at,
         CASE WHEN m.player_a_id = ? THEN m.player_b_id ELSE m.player_a_id END AS opponent_id,
         COALESCE(ou.username, op.display_name) AS opponent_name,
         CASE WHEN rm.match_id IS NULL THEN 0 ELSE 1 END AS has_replay_state
       FROM matches m
       JOIN players op ON op.id = CASE WHEN m.player_a_id = ? THEN m.player_b_id ELSE m.player_a_id END
       LEFT JOIN users ou ON ou.player_id = op.id
       LEFT JOIN replay_matches rm ON rm.match_id = m.id
       WHERE m.player_a_id = ? OR m.player_b_id = ?
       ORDER BY m.created_at DESC`
    )
    .all(playerId, playerId, playerId, playerId);

  return rows.map((row) => {
    const isA = row.player_a_id === playerId;
    const myScore = isA ? row.score_a : row.score_b;
    const opponentScore = isA ? row.score_b : row.score_a;
    const myOutcome = isA ? row.outcome_a : row.outcome_b;
    const iWasFlagged = (isA ? row.flagged_a : row.flagged_b) === 1;

    // `outcome_a`/`outcome_b` are the exact Glicko-2 inputs `ranking.ts`'s
    // `resolveMatchOutcome` already computed at match-report time (1 = win,
    // 0 = loss, 0.5 = draw) — reusing them here means this row can never
    // disagree with what actually decided the rating update. `iWasFlagged`
    // only distinguishes "lost" (0, not flagged) from "flagged" (0, and I
    // was the one flagged) — a 0 while the OPPONENT was flagged cannot
    // happen (resolveMatchOutcome always gives the un-flagged side a 1),
    // except the double-flag case, which is a loss for both and correctly
    // reported as "flagged" for whichever side actually got flagged.
    let result: PlayerMatchRow['result'];
    if (iWasFlagged) {
      result = 'flagged';
    } else if (myOutcome === 1) {
      result = 'won';
    } else {
      // Covers both a straight loss (opponent scored more) and a draw
      // (equal score, neither flagged) — the task brief's three result
      // states are won/lost/flagged, with no separate "draw" bucket.
      result = 'lost';
    }

    return {
      matchId: row.id,
      opponentId: row.opponent_id,
      opponentName: row.opponent_name,
      result,
      myScore,
      opponentScore,
      detectorVersion: row.detector_version,
      source: row.source as MatchSource,
      playedAt: row.created_at,
      hasReplay: row.has_replay_state === 1
    };
  });
}

export function buildMatchesRouter(db: ApiDatabase, sessionSecret: string): Router {
  const router = Router();

  router.post(
    '/matches',
    asyncRoute(async (req, res) => {
      const parsed = reportMatchSchema.safeParse(req.body);
      if (!parsed.success) {
        sendFailure(res, 400, formatValidationError(parsed.error));
        return;
      }
      const body = parsed.data;

      if (body.playerAId === body.playerBId) {
        sendFailure(res, 400, 'playerAId and playerBId must be different players.');
        return;
      }

      const result: PersistableMatchResult = {
        matchId: body.matchId ?? randomUUID(),
        playerAId: body.playerAId,
        playerBId: body.playerBId,
        cheatAId: body.cheatAId ?? null,
        cheatBId: body.cheatBId ?? null,
        scoreA: body.scoreA,
        scoreB: body.scoreB,
        flaggedA: body.flaggedA,
        flaggedB: body.flaggedB,
        suspicionA: body.suspicionA,
        suspicionB: body.suspicionB,
        detectorVersion: body.detectorVersion,
        source: 'live'
      };

      const { ratingA, ratingB } = reportMatchResult(db, result);
      sendSuccess(res, { matchId: result.matchId, ratingA, ratingB }, 201);
    })
  );

  /**
   * A player's own match history (Task #25 — replay viewer match list): "no
   * need to remember or input match id... only the user's past games."
   * Auth-gated (unlike `/players/:playerId/cheats`, which is deliberately
   * public per §7.5's "community artifact" framing) — match history is not
   * a public credential the way a submitted cheat is, and the task's hard
   * requirement is that a player can never see another player's matches.
   * `requireAuth` verifies the bearer token; this handler additionally
   * checks the authenticated session's OWN playerId against the requested
   * `:playerId` and 403s on any mismatch, rather than trusting the URL
   * param alone (a valid session for player X requesting player Y's
   * history must be rejected even though both ids pass `playerIdParamSchema`).
   */
  router.get(
    '/players/:playerId/matches',
    requireAuth(sessionSecret),
    asyncRoute(async (req, res) => {
      const parsed = playerIdParamSchema.safeParse(req.params);
      if (!parsed.success) {
        sendFailure(res, 400, 'Invalid player id.');
        return;
      }
      if (req.session?.playerId !== parsed.data.playerId) {
        sendFailure(res, 403, 'You may only view your own match history.');
        return;
      }
      sendSuccess(res, listMatchesForPlayer(db, parsed.data.playerId));
    })
  );

  return router;
}
