/**
 * Ranked query endpoints (§7.5): rank, player, MMR, games, win-rate, and
 * the FLAGGED-specific column — the current detector version their top
 * cheat still survives (i.e. the most recent detector version under which
 * they have a played, un-flagged match). Provisional players (high `rd`)
 * are marked as such. A season indicator ties the board to the current
 * detector patch (`DETECTOR_VERSION` from env, passed in by `index.ts`).
 */

import { Router } from 'express';
import type { ApiDatabase } from './db.js';
import { DEFAULT_RD } from './db.js';
import { asyncRoute, sendSuccess } from './httpErrors.js';
import { onLeaderboardChanged } from './leaderboardEvents.js';
import { leaderboardQuerySchema, playerIdParamSchema } from './schemas.js';

/** A player is "provisional" while their RD is at least this fraction of the brand-new default — few games played, rating not yet trustworthy. */
const PROVISIONAL_RD_FRACTION = 0.6;
const PROVISIONAL_RD_THRESHOLD = DEFAULT_RD * PROVISIONAL_RD_FRACTION;

export interface LeaderboardRow {
  readonly rank: number;
  readonly playerId: string;
  readonly displayName: string;
  readonly rating: number;
  readonly rd: number;
  readonly gamesPlayed: number;
  readonly wins: number;
  readonly losses: number;
  readonly draws: number;
  readonly winRate: number;
  readonly isProvisional: boolean;
  /** Most recent detector version under which this player has an un-flagged (surviving) match. Null if every recorded match flagged them. */
  readonly survivesDetectorVersion: string | null;
}

interface LeaderboardRatingRow {
  player_id: string;
  display_name: string;
  rating: number;
  rd: number;
  games_played: number;
}

interface MatchOutcomeRow {
  player_a_id: string;
  player_b_id: string;
  outcome_a: number;
  outcome_b: number;
  flagged_a: number;
  flagged_b: number;
  detector_version: string;
  created_at: string;
}

function computeWinLossDraw(
  playerId: string,
  matches: readonly MatchOutcomeRow[]
): { wins: number; losses: number; draws: number } {
  let wins = 0;
  let losses = 0;
  let draws = 0;
  for (const m of matches) {
    const isA = m.player_a_id === playerId;
    const isB = m.player_b_id === playerId;
    if (!isA && !isB) continue;
    const outcome = isA ? m.outcome_a : m.outcome_b;
    if (outcome === 1) wins += 1;
    else if (outcome === 0) losses += 1;
    else draws += 1;
  }
  return { wins, losses, draws };
}

/** Most recent detector version where this player played and was NOT flagged, by match created_at descending. */
function latestSurvivedVersion(playerId: string, matches: readonly MatchOutcomeRow[]): string | null {
  const survived = matches
    .filter((m) => {
      const isA = m.player_a_id === playerId;
      const isB = m.player_b_id === playerId;
      if (!isA && !isB) return false;
      const flagged = isA ? m.flagged_a === 1 : m.flagged_b === 1;
      return !flagged;
    })
    .sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
  return survived[0]?.detector_version ?? null;
}

/** Build the full ranked leaderboard (rank, MMR, games, win-rate, provisional flag, surviving detector version). */
export function getLeaderboard(
  db: ApiDatabase,
  limit: number,
  offset: number
): readonly LeaderboardRow[] {
  const ratingRows = db
    .prepare<[number, number], LeaderboardRatingRow>(
      // COALESCE to the account username when one exists. `players` rows can
      // be auto-registered by `matches.ts`/`ranking.ts` from a playerId alone
      // (a live match reports ids, not names), which sets display_name to the
      // raw UUID — so the leaderboard would show "a72a61ed-b8d1-..." instead
      // of the player's username. `users` is the authoritative name source
      // for a signed-up account; display_name remains the fallback for bots
      // and pre-auth rows.
      `SELECT r.player_id, COALESCE(u.username, p.display_name) AS display_name,
              r.rating, r.rd, r.games_played
       FROM ratings r
       JOIN players p ON p.id = r.player_id
       LEFT JOIN users u ON u.player_id = r.player_id
       WHERE p.is_bot = 0
       ORDER BY r.rating DESC
       LIMIT ? OFFSET ?`
    )
    .all(limit, offset);

  if (ratingRows.length === 0) return [];

  const allMatches = db
    .prepare<[], MatchOutcomeRow>(
      `SELECT player_a_id, player_b_id, outcome_a, outcome_b, flagged_a, flagged_b, detector_version, created_at
       FROM matches`
    )
    .all();

  return ratingRows.map((row, index) => {
    const { wins, losses, draws } = computeWinLossDraw(row.player_id, allMatches);
    const totalDecided = wins + losses + draws;
    const winRate = totalDecided > 0 ? wins / totalDecided : 0;
    return {
      rank: offset + index + 1,
      playerId: row.player_id,
      displayName: row.display_name,
      rating: row.rating,
      rd: row.rd,
      gamesPlayed: row.games_played,
      wins,
      losses,
      draws,
      winRate,
      isProvisional: row.rd >= PROVISIONAL_RD_THRESHOLD,
      survivesDetectorVersion: latestSurvivedVersion(row.player_id, allMatches)
    };
  });
}

export function getPlayerRow(db: ApiDatabase, playerId: string): LeaderboardRow | null {
  const row = db
    .prepare<[string], LeaderboardRatingRow>(
      // COALESCE to the account username when one exists. `players` rows can
      // be auto-registered by `matches.ts`/`ranking.ts` from a playerId alone
      // (a live match reports ids, not names), which sets display_name to the
      // raw UUID — so the leaderboard would show "a72a61ed-b8d1-..." instead
      // of the player's username. `users` is the authoritative name source
      // for a signed-up account; display_name remains the fallback for bots
      // and pre-auth rows.
      `SELECT r.player_id, COALESCE(u.username, p.display_name) AS display_name,
              r.rating, r.rd, r.games_played
       FROM ratings r
       JOIN players p ON p.id = r.player_id
       LEFT JOIN users u ON u.player_id = r.player_id
       WHERE r.player_id = ?`
    )
    .get(playerId);
  if (!row) return null;

  const rankRow = db
    .prepare<[number], { rank: number }>(
      `SELECT COUNT(*) + 1 AS rank
       FROM ratings r2
       JOIN players p2 ON p2.id = r2.player_id
       WHERE p2.is_bot = 0 AND r2.rating > ?`
    )
    .get(row.rating);

  const matches = db
    .prepare<[string, string], MatchOutcomeRow>(
      `SELECT player_a_id, player_b_id, outcome_a, outcome_b, flagged_a, flagged_b, detector_version, created_at
       FROM matches WHERE player_a_id = ? OR player_b_id = ?`
    )
    .all(playerId, playerId);

  const { wins, losses, draws } = computeWinLossDraw(playerId, matches);
  const totalDecided = wins + losses + draws;

  return {
    rank: rankRow?.rank ?? 0,
    playerId: row.player_id,
    displayName: row.display_name,
    rating: row.rating,
    rd: row.rd,
    gamesPlayed: row.games_played,
    wins,
    losses,
    draws,
    winRate: totalDecided > 0 ? wins / totalDecided : 0,
    isProvisional: row.rd >= PROVISIONAL_RD_THRESHOLD,
    survivesDetectorVersion: latestSurvivedVersion(playerId, matches)
  };
}

/**
 * One SSE frame: `event: <name>\ndata: <json>\n\n`. Newlines inside `data`
 * would break the wire framing (SSE reads up to the blank line as one
 * event), but `JSON.stringify` never emits a literal newline byte — control
 * characters are escaped (`\n` -> the two characters backslash-n) — so a
 * single `JSON.stringify` call is sufficient here, no extra escaping needed.
 */
function writeSseEvent(res: import('express').Response, eventName: string, data: unknown): void {
  res.write(`event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`);
}

export function buildLeaderboardRouter(db: ApiDatabase, currentDetectorVersion: string): Router {
  const router = Router();

  router.get(
    '/leaderboard',
    asyncRoute(async (req, res) => {
      const parsed = leaderboardQuerySchema.safeParse(req.query);
      const { limit, offset } = parsed.success ? parsed.data : { limit: 50, offset: 0 };
      const rows = getLeaderboard(db, limit, offset);
      sendSuccess(res, { season: currentDetectorVersion, rows });
    })
  );

  /**
   * Live push (replaces the client's old manual Refresh button). Server-Sent
   * Events over plain HTTP: one long-lived GET, `text/event-stream`, works
   * through the existing CORS middleware in `index.ts` (SSE is a normal
   * fetch/XHR-style GET as far as CORS is concerned — no separate upgrade
   * handshake to allow, unlike a real WebSocket), and the browser's
   * `EventSource` auto-reconnects on a dropped connection with no client
   * code required. Chosen over a `ws`-based WebSocket because this data flow
   * is strictly server -> client (§7.5's leaderboard has no client-to-server
   * message to send back over the same socket) and SSE needs zero new
   * dependencies on an Express app that has none today.
   *
   * Sends an initial snapshot immediately on connect (so a client never
   * renders blank while waiting for the next match), then one further
   * snapshot each time `reportMatchResult` (`matches.ts`) fires
   * `leaderboardEvents`' `leaderboard:changed` — never on a timer, per the
   * product requirement to push only on real change.
   */
  router.get('/leaderboard/stream', (req, res) => {
    // Query params reuse the same `limit`/`offset` semantics as the plain
    // GET above, defaulting the same way, so a client that switches from
    // polling `GET /leaderboard` to this stream needs no query changes.
    const parsed = leaderboardQuerySchema.safeParse(req.query);
    const { limit, offset } = parsed.success ? parsed.data : { limit: 50, offset: 0 };

    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      // Nginx/reverse-proxy hint to disable response buffering, so events
      // aren't held back and flushed in a batch — irrelevant to a raw `curl`/
      // dev setup but harmless to always send.
      'X-Accel-Buffering': 'no'
    });
    res.flushHeaders?.();

    const sendSnapshot = (): void => {
      const rows = getLeaderboard(db, limit, offset);
      writeSseEvent(res, 'leaderboard', { season: currentDetectorVersion, rows });
    };

    // Initial snapshot on connect — the client must never sit blank waiting
    // for the first match to land somewhere else in the system.
    sendSnapshot();

    const unsubscribe = onLeaderboardChanged(() => {
      sendSnapshot();
    });

    // Periodic comment-only keep-alive (":" is an SSE comment line, ignored
    // by `EventSource` but keeps idle proxies/load balancers from timing out
    // the connection). This is NOT a data push and does not re-query the DB
    // — it carries no leaderboard content, so it does not violate "push on
    // change, not on an interval."
    const keepAlive = setInterval(() => {
      res.write(': keep-alive\n\n');
    }, 25_000);

    const cleanup = (): void => {
      clearInterval(keepAlive);
      unsubscribe();
    };

    // Fires on client disconnect (tab closed, network drop, `EventSource`
    // reconnect replacing the old connection) — this is the only cleanup
    // path, so a listener never survives its connection and the listener
    // count only ever tracks currently-open streams.
    req.on('close', cleanup);
    res.on('error', cleanup);
  });

  router.get(
    '/leaderboard/:playerId',
    asyncRoute(async (req, res) => {
      const parsed = playerIdParamSchema.safeParse(req.params);
      if (!parsed.success) {
        sendSuccess(res, { season: currentDetectorVersion, row: null }, 400);
        return;
      }
      const row = getPlayerRow(db, parsed.data.playerId);
      if (!row) {
        sendSuccess(res, { season: currentDetectorVersion, row: null }, 404);
        return;
      }
      sendSuccess(res, { season: currentDetectorVersion, row });
    })
  );

  return router;
}
