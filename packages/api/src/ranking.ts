/**
 * MMR update via Glicko-2 (§7.5), applied on match result.
 *
 * Match outcome -> rating input (binding rule, §7.5):
 *  - Flagged during the round => hard loss for that player.
 *  - Both players flagged => double loss / draw-down (both score 0 against
 *    each other — a mutual loss, not a draw, since being flagged forfeits
 *    the round outright).
 *  - Exactly one player flagged => the un-flagged player wins outright,
 *    regardless of raw score.
 *  - Neither player flagged => higher score wins; equal score is a draw.
 *    This is the interesting case: two evaders who both stayed under
 *    threshold, decided on raw performance.
 *
 * Stores `rating`, `rd`, `volatility`, `games_played` per player in the
 * `ratings` table (§3, §7.5). Persistence goes through parameterized
 * statements only.
 */

import type { ApiDatabase } from './db.js';
import { DEFAULT_RATING, DEFAULT_RD, DEFAULT_VOLATILITY } from './db.js';
import { updateGlickoRating, type GlickoRating } from './glicko2.js';

export interface MatchPlayerResult {
  readonly playerId: string;
  readonly score: number;
  readonly flagged: boolean;
}

/** Glicko-2 score semantics: 1 = win, 0.5 = draw, 0 = loss. */
export type GlickoScore = 0 | 0.5 | 1;

/**
 * Resolve the pair of Glicko-2 outcome scores for a two-player match per
 * the binding rule above. Pure function — no I/O — so it's independently
 * testable against every flagged/unflagged combination.
 */
export function resolveMatchOutcome(
  a: Pick<MatchPlayerResult, 'score' | 'flagged'> & { readonly forfeited?: boolean },
  b: Pick<MatchPlayerResult, 'score' | 'flagged'> & { readonly forfeited?: boolean }
): { readonly outcomeA: GlickoScore; readonly outcomeB: GlickoScore } {
  // FORFEIT (leaving a live match) outranks score, and is checked before it.
  // A player who quits loses regardless of how far ahead they were —
  // otherwise quitting while winning is strictly better than playing on,
  // which is the one outcome a ranked ladder must never reward. Checked
  // after flags only because a flagged quitter is already losing anyway.
  if (a.forfeited && b.forfeited) {
    return { outcomeA: 0, outcomeB: 0 };
  }
  if (a.flagged && b.flagged) {
    // Double loss / draw-down: both forfeited, neither "won" the round.
    return { outcomeA: 0, outcomeB: 0 };
  }
  if (a.flagged) {
    return { outcomeA: 0, outcomeB: 1 };
  }
  if (b.flagged) {
    return { outcomeA: 1, outcomeB: 0 };
  }
  if (a.forfeited) {
    return { outcomeA: 0, outcomeB: 1 };
  }
  if (b.forfeited) {
    return { outcomeA: 1, outcomeB: 0 };
  }
  // Neither flagged nor forfeited: higher raw score wins; equal is a draw.
  if (a.score > b.score) return { outcomeA: 1, outcomeB: 0 };
  if (b.score > a.score) return { outcomeA: 0, outcomeB: 1 };
  return { outcomeA: 0.5, outcomeB: 0.5 };
}

/** Fetch a player's current rating row, inserting the default provisional row if absent. */
export function getOrCreateRating(db: ApiDatabase, playerId: string): GlickoRating & { gamesPlayed: number } {
  const existing = db
    .prepare<[string], { rating: number; rd: number; volatility: number; games_played: number }>(
      'SELECT rating, rd, volatility, games_played FROM ratings WHERE player_id = ?'
    )
    .get(playerId);

  if (existing) {
    return {
      rating: existing.rating,
      rd: existing.rd,
      volatility: existing.volatility,
      gamesPlayed: existing.games_played
    };
  }

  // `ratings.player_id` is a foreign key against `players` — auto-register
  // a minimal player row if this id hasn't been seen yet (mirrors the same
  // auto-registration `submissions.submitCheat` and `ladder.ensureBotGhost`
  // do), so callers never have to sequence "register player" before "get
  // or create rating" themselves.
  db.prepare('INSERT OR IGNORE INTO players (id, display_name, is_bot) VALUES (?, ?, 0)').run(
    playerId,
    playerId
  );

  db.prepare(
    'INSERT INTO ratings (player_id, rating, rd, volatility, games_played) VALUES (?, ?, ?, ?, 0)'
  ).run(playerId, DEFAULT_RATING, DEFAULT_RD, DEFAULT_VOLATILITY);

  return { rating: DEFAULT_RATING, rd: DEFAULT_RD, volatility: DEFAULT_VOLATILITY, gamesPlayed: 0 };
}

function saveRating(db: ApiDatabase, playerId: string, rating: GlickoRating, gamesPlayed: number): void {
  db.prepare(
    `UPDATE ratings
     SET rating = ?, rd = ?, volatility = ?, games_played = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
     WHERE player_id = ?`
  ).run(rating.rating, rating.rd, rating.volatility, gamesPlayed, playerId);
}

/**
 * Apply one match's outcome to both players' ratings, persisting the
 * update. Ensures both players have a rating row first (provisional
 * default if new). Returns the new ratings for both players.
 */
export function applyMatchResult(
  db: ApiDatabase,
  playerA: MatchPlayerResult,
  playerB: MatchPlayerResult
): { readonly ratingA: GlickoRating; readonly ratingB: GlickoRating } {
  const currentA = getOrCreateRating(db, playerA.playerId);
  const currentB = getOrCreateRating(db, playerB.playerId);

  const { outcomeA, outcomeB } = resolveMatchOutcome(playerA, playerB);

  const newRatingA = updateGlickoRating(currentA, [
    { opponent: currentB, score: outcomeA }
  ]);
  const newRatingB = updateGlickoRating(currentB, [
    { opponent: currentA, score: outcomeB }
  ]);

  const txn = db.transaction(() => {
    saveRating(db, playerA.playerId, newRatingA, currentA.gamesPlayed + 1);
    saveRating(db, playerB.playerId, newRatingB, currentB.gamesPlayed + 1);
  });
  txn();

  return { ratingA: newRatingA, ratingB: newRatingB };
}
