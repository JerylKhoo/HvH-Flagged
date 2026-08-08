/**
 * Community match review (Task #28, §8's continuous-learning input — the
 * detector cannot train from live matches because nobody knows who
 * cheated; human review supplies that ground truth).
 *
 * Product rules this module enforces (user-confirmed, hard requirements):
 *  1. Only accounts with >= 10 games played (`ratings.games_played`,
 *     checked server-side — never a client claim) may review.
 *  2. A reviewer never sees their own matches or matches against an
 *     opponent they'd recognise — self-review and reviewing-your-own-
 *     opponent are both excluded from the queue.
 *  3. One review per (reviewer, match, subject player) — enforced by
 *     `match_reviews`'s UNIQUE constraint (`db.ts`), not just an
 *     application check, so two concurrent submits can't both land.
 *  4. A label is derived ONLY when >= 3 reviews exist for a (match,
 *     subject) pair AND all agree. Contested pairs never produce a label —
 *     `deriveLabel`/`listDerivedLabels` below are the only place this rule
 *     is expressed, so the training pipeline and any future consumer read
 *     it from one function, never re-implement the threshold.
 *  5. Labels come from OBSERVED BEHAVIOUR ONLY. This module never reads or
 *     exposes anything about how a cheat was authored (script contents,
 *     `cheats.source`, "was a script loaded") — only the recorded input
 *     stream (`replay_logs`) a reviewer watches as first-person playback,
 *     exactly like a real anti-cheat only sees behaviour.
 *
 * ANONYMITY (real requirement, not cosmetic — see this file's `queue`
 * handler and `buildAnonymizedReplayPayload` below for the full mechanism):
 * the reviewer's client is NEVER sent the subject's real playerId,
 * username, MMR, suspicion score, or match result. `GET /reviews/queue`
 * hands back an opaque, single-use `reviewToken` (`review_tokens` table)
 * instead of `matchId`/`subjectPlayerId`; `GET /reviews/:reviewToken/replay`
 * resolves that token server-side and returns ONLY the subject's own
 * recorded input log, with player ids replaced by fixed placeholder tokens
 * ('subject'/'opponent') that carry no real information — `@flagged/sim`'s
 * `tick()`/`viewFor` never interpret a playerId's string value, only use it
 * as an internally-consistent map key (verified by reading `tick.ts`), so
 * the client's existing `ReplayPlayback`/`replayLogic.ts` reconstruction
 * still works correctly against these placeholders. Nothing in the
 * response envelope carries a real id, name, rating, or score — there is no
 * "filter it in the component" step to forget, because the server never
 * serializes those fields in the first place.
 */

import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import type { PlayerId } from '@flagged/sim';
import type { ApiDatabase } from './db.js';
import { requireAuth } from './auth/authRouter.js';
import { asyncRoute, sendFailure, sendSuccess } from './httpErrors.js';
import { getOrCreateRating } from './ranking.js';
import { getReplayInitialState, getReplayLog, listReplayPlayers } from './replayStore.js';
import { reviewTokenParamSchema, submitReviewSchema } from './schemas.js';

/** Minimum games played (`ratings.games_played`) before an account may review — checked server-side only (hard requirement: "never trust a client claim"). */
export const MIN_GAMES_TO_REVIEW = 10;

/** Minimum review count before a (match, subject) pair can produce a derived label. */
export const MIN_REVIEWS_FOR_LABEL = 3;

/** Fixed, non-identifying placeholders substituted for real player ids in every payload sent to a reviewer's client. */
const ANON_SUBJECT_ID: PlayerId = 'subject';
const ANON_OPPONENT_ID: PlayerId = 'opponent';

export type ReviewVerdict = 'cheat' | 'honest';

// ---------------------------------------------------------------------------
// Eligibility (rule 1)
// ---------------------------------------------------------------------------

/** True once `playerId` has played >= MIN_GAMES_TO_REVIEW ranked matches, per `ratings.games_played` — the single server-side source of truth for "games played." */
export function isEligibleToReview(db: ApiDatabase, playerId: string): boolean {
  const rating = getOrCreateRating(db, playerId);
  return rating.gamesPlayed >= MIN_GAMES_TO_REVIEW;
}

// ---------------------------------------------------------------------------
// Queue (rule 2): pick a (match, subject player) needing review
// ---------------------------------------------------------------------------

interface QueueCandidateRow {
  match_id: string;
  subject_player_id: string;
  review_count: number;
}

/**
 * Pick the next (match, subject player) pair for `reviewerId` to review:
 *  - excludes any match `reviewerId` played in at all (no self-review, no
 *    reviewing your own opponent — "you would recognise the match");
 *  - excludes pairs `reviewerId` already reviewed (the UNIQUE constraint
 *    would reject the submit anyway, but surfacing it again in the queue
 *    would be a confusing dead end);
 *  - excludes pairs that already have a settled label OR are already
 *    unanimous-and-can't-flip in a way that still needs more input — in
 *    practice this just means "fewer than MIN_REVIEWS_FOR_LABEL reviews OR
 *    still contested," so a pair already at 3 unanimous reviews stops
 *    being queued (it has a label; more review does not change the
 *    training signal), while a genuinely contested pair (reviews exist but
 *    disagree) is intentionally re-queued for a tie-breaking view since
 *    §8's rule is "unanimous," not "majority."
 *  - only ever considers matches with a recorded replay (`replay_matches`),
 *    since there's nothing to watch otherwise;
 *  - prefers the pair with the FEWEST existing reviews (ties broken by
 *    oldest match first), so review effort spreads across the whole queue
 *    instead of piling onto one match.
 *
 * Returns `null` when nothing is left to review for this reviewer.
 */
function pickQueueCandidate(db: ApiDatabase, reviewerId: string): QueueCandidateRow | null {
  const row = db
    .prepare<[string, string, string], QueueCandidateRow>(
      `SELECT subj.match_id AS match_id, subj.subject_player_id AS subject_player_id,
              COUNT(mr.id) AS review_count
       FROM (
         -- Every (match, subject player) pair with a recorded replay: each
         -- side of a replayed match is independently reviewable.
         SELECT rm.match_id AS match_id, m.player_a_id AS subject_player_id
         FROM replay_matches rm JOIN matches m ON m.id = rm.match_id
         UNION ALL
         SELECT rm.match_id AS match_id, m.player_b_id AS subject_player_id
         FROM replay_matches rm JOIN matches m ON m.id = rm.match_id
       ) subj
       JOIN matches m2 ON m2.id = subj.match_id
       LEFT JOIN match_reviews mr
         ON mr.match_id = subj.match_id AND mr.subject_player_id = subj.subject_player_id
       WHERE m2.player_a_id != ? AND m2.player_b_id != ?
         AND NOT EXISTS (
           SELECT 1 FROM match_reviews existing
           WHERE existing.match_id = subj.match_id
             AND existing.subject_player_id = subj.subject_player_id
             AND existing.reviewer_player_id = ?
         )
       GROUP BY subj.match_id, subj.subject_player_id
       HAVING
         -- Not yet a settled unanimous label: fewer than the threshold, OR
         -- at/above threshold but NOT unanimous (contested -> still queued).
         review_count < ${MIN_REVIEWS_FOR_LABEL}
         OR (
           SELECT COUNT(DISTINCT verdict) FROM match_reviews inner_mr
           WHERE inner_mr.match_id = subj.match_id
             AND inner_mr.subject_player_id = subj.subject_player_id
         ) > 1
       ORDER BY review_count ASC, m2.created_at ASC
       LIMIT 1`
    )
    .get(reviewerId, reviewerId, reviewerId);
  return row ?? null;
}

/** Placeholder ids the client-visible replay payload uses (see this file's header) — exported so tests can assert against the exact contract without hardcoding string literals in two places. */
export const REVIEW_ANON_IDS = { subject: ANON_SUBJECT_ID, opponent: ANON_OPPONENT_ID } as const;

interface AnonymizedReplayPayload {
  readonly logs: readonly { readonly playerId: PlayerId; readonly inputs: readonly unknown[] }[];
  readonly initialState: {
    readonly rngSeed: number;
    readonly playerOrder: readonly [PlayerId, PlayerId];
    readonly startTick: number;
  } | null;
}

/**
 * Build the anonymized replay payload for one (matchId, subjectPlayerId)
 * pair: the subject's input log relabeled `subject`, the opponent's
 * relabeled `opponent`, and `playerOrder` rewritten the same way so
 * `buildInitialWorldState`/`viewFor` on the client reconstruct correctly
 * without ever seeing a real id. Nothing else about the match (score,
 * detector verdict, timestamps, usernames) is included — see this file's
 * header.
 */
function buildAnonymizedReplayPayload(
  db: ApiDatabase,
  matchId: string,
  subjectPlayerId: string
): AnonymizedReplayPayload {
  const realPlayers = listReplayPlayers(db, matchId);
  const idMap = new Map<string, PlayerId>();
  idMap.set(subjectPlayerId, ANON_SUBJECT_ID);
  for (const id of realPlayers) {
    if (id !== subjectPlayerId) idMap.set(id, ANON_OPPONENT_ID);
  }

  // Subject's log first, opponent's second -- purely cosmetic ordering
  // (buildInitialWorldState/groupInputsByTick key by playerId, not array
  // position) but keeps the payload's shape predictable for callers.
  const orderedRealIds = [...realPlayers].sort((a) => (a === subjectPlayerId ? -1 : 1));
  const logs = orderedRealIds.map((realId) => ({
    playerId: idMap.get(realId) ?? ANON_OPPONENT_ID,
    inputs: getReplayLog(db, matchId, realId)
  }));

  // playerOrder is ALWAYS [subject, opponent] here, regardless of which
  // real seat (player_a/player_b) the subject actually occupied. Reordering
  // is safe -- both ids are already anonymized placeholders and the arena's
  // two spawns are symmetric -- and it means the client can always render
  // the subject's first-person view via the SAME fixed camera choice
  // ('player1-fps', i.e. playerOrder[0]) without needing to know which real
  // seat the subject was in. See ReviewScreen.tsx's file header.
  const initial = getReplayInitialState(db, matchId);
  const initialState = initial
    ? {
        rngSeed: initial.rngSeed,
        playerOrder: [ANON_SUBJECT_ID, ANON_OPPONENT_ID] as const,
        startTick: initial.startTick
      }
    : null;

  return { logs, initialState };
}

// ---------------------------------------------------------------------------
// Label derivation (rule 4)
// ---------------------------------------------------------------------------

export interface DerivedLabel {
  readonly matchId: string;
  readonly subjectPlayerId: string;
  readonly label: ReviewVerdict;
  readonly reviewCount: number;
}

interface LabelAggregateRow {
  match_id: string;
  subject_player_id: string;
  review_count: number;
  distinct_verdicts: number;
  verdict: string;
}

/**
 * Every (match, subject player) pair with >= MIN_REVIEWS_FOR_LABEL reviews
 * AND unanimous agreement — the ONLY function that expresses §8's labeling
 * rule. A contested pair (reviews exist, but disagree) is excluded here by
 * `distinct_verdicts = 1`, never surfaced as a label under any threshold —
 * "contested matches are discarded, never used as training data" is
 * enforced structurally (the row is absent), not by a caller filtering it
 * out after the fact.
 */
export function listDerivedLabels(db: ApiDatabase): readonly DerivedLabel[] {
  const rows = db
    .prepare<[], LabelAggregateRow>(
      `SELECT match_id, subject_player_id,
              COUNT(*) AS review_count,
              COUNT(DISTINCT verdict) AS distinct_verdicts,
              MIN(verdict) AS verdict
       FROM match_reviews
       GROUP BY match_id, subject_player_id
       HAVING review_count >= ${MIN_REVIEWS_FOR_LABEL} AND distinct_verdicts = 1`
    )
    .all();

  return rows.map((row) => ({
    matchId: row.match_id,
    subjectPlayerId: row.subject_player_id,
    label: row.verdict as ReviewVerdict,
    reviewCount: row.review_count
  }));
}

// ---------------------------------------------------------------------------
// HTTP router
// ---------------------------------------------------------------------------

export function buildReviewsRouter(db: ApiDatabase, sessionSecret: string): Router {
  const router = Router();

  /**
   * Issue the next review item for the authenticated player, as an opaque
   * token — never the real matchId/subjectPlayerId (see this file's
   * header). 403s with a clear, honest reason below the games-played gate
   * ("you need 10 games to review") rather than a generic 404/empty-queue
   * response, so the client can render an explicit eligibility state
   * instead of guessing why the queue is empty.
   */
  router.get(
    '/reviews/queue',
    requireAuth(sessionSecret),
    asyncRoute(async (req, res) => {
      const reviewerId = req.session!.playerId;

      const rating = getOrCreateRating(db, reviewerId);
      if (rating.gamesPlayed < MIN_GAMES_TO_REVIEW) {
        sendFailure(
          res,
          403,
          `You need at least ${MIN_GAMES_TO_REVIEW} games played to review matches (you have ${rating.gamesPlayed}).`
        );
        return;
      }

      const candidate = pickQueueCandidate(db, reviewerId);
      if (!candidate) {
        sendSuccess(res, { available: false as const });
        return;
      }

      const reviewToken = randomUUID();
      db.prepare(
        'INSERT INTO review_tokens (id, match_id, subject_player_id, reviewer_player_id) VALUES (?, ?, ?, ?)'
      ).run(reviewToken, candidate.match_id, candidate.subject_player_id, reviewerId);

      sendSuccess(res, { available: true as const, reviewToken });
    })
  );

  /**
   * Resolve an issued `reviewToken` to its anonymized replay payload. Bound
   * to the reviewer who requested it (`requireAuth` + a `reviewer_player_id`
   * match) so a token cannot be used by anyone else, and to a specific
   * token id so it cannot be guessed/enumerated (128-bit random UUID).
   */
  router.get(
    '/reviews/:reviewToken/replay',
    requireAuth(sessionSecret),
    asyncRoute(async (req, res) => {
      const parsed = reviewTokenParamSchema.safeParse(req.params);
      if (!parsed.success) {
        sendFailure(res, 400, 'Invalid review token.');
        return;
      }
      const reviewerId = req.session!.playerId;

      const tokenRow = db
        .prepare<[string, string], { match_id: string; subject_player_id: string }>(
          'SELECT match_id, subject_player_id FROM review_tokens WHERE id = ? AND reviewer_player_id = ?'
        )
        .get(parsed.data.reviewToken, reviewerId);
      if (!tokenRow) {
        sendFailure(res, 404, 'Review token not found or expired.');
        return;
      }

      const payload = buildAnonymizedReplayPayload(db, tokenRow.match_id, tokenRow.subject_player_id);
      sendSuccess(res, payload);
    })
  );

  /**
   * Submit a verdict for the (match, subject player) pair a `reviewToken`
   * resolves to. The token is consumed (deleted) on any successful or
   * duplicate-conflict submit so it cannot be reused — a fresh
   * `GET /reviews/queue` call is required for the next item, which also
   * naturally re-applies the eligibility/queue-exclusion rules on every
   * review rather than only at token-issuance time.
   */
  router.post(
    '/reviews',
    requireAuth(sessionSecret),
    asyncRoute(async (req, res) => {
      const parsed = submitReviewSchema.safeParse(req.body);
      if (!parsed.success) {
        sendFailure(res, 400, 'Invalid review submission.');
        return;
      }
      const reviewerId = req.session!.playerId;

      const tokenRow = db
        .prepare<[string, string], { match_id: string; subject_player_id: string }>(
          'SELECT match_id, subject_player_id FROM review_tokens WHERE id = ? AND reviewer_player_id = ?'
        )
        .get(parsed.data.reviewToken, reviewerId);
      if (!tokenRow) {
        sendFailure(res, 404, 'Review token not found or expired.');
        return;
      }

      // Re-check eligibility at submit time too, not just at queue-issuance
      // time -- a long-lived token should not let a since-become-ineligible
      // account (impossible today since games_played is monotonic, but this
      // keeps the guarantee correct if that ever changes) slip a review in.
      if (!isEligibleToReview(db, reviewerId)) {
        sendFailure(res, 403, `You need at least ${MIN_GAMES_TO_REVIEW} games played to review matches.`);
        return;
      }

      try {
        db.prepare(
          'INSERT INTO match_reviews (id, match_id, subject_player_id, reviewer_player_id, verdict) VALUES (?, ?, ?, ?, ?)'
        ).run(randomUUID(), tokenRow.match_id, tokenRow.subject_player_id, reviewerId, parsed.data.verdict);
      } catch (err) {
        // UNIQUE(match_id, subject_player_id, reviewer_player_id) violation:
        // this reviewer already reviewed this exact pair (e.g. a
        // double-submit race on the same token). Still consume the token
        // below and report a clear conflict rather than a raw DB error.
        db.prepare('DELETE FROM review_tokens WHERE id = ?').run(parsed.data.reviewToken);
        const message = err instanceof Error ? err.message : String(err);
        if (message.includes('UNIQUE')) {
          sendFailure(res, 409, 'You have already reviewed this match-player.');
          return;
        }
        throw err;
      }

      db.prepare('DELETE FROM review_tokens WHERE id = ?').run(parsed.data.reviewToken);
      sendSuccess(res, { recorded: true }, 201);
    })
  );

  /**
   * Derived training labels (§8): every (match, subject player) pair with
   * >= MIN_REVIEWS_FOR_LABEL unanimous reviews. This is what
   * `packages/detector-train` (or any future consumer) reads — never the
   * raw `match_reviews` rows, so a contested pair can never leak into
   * training data through a shortcut that skips `listDerivedLabels`'s
   * unanimity check. Deliberately unauthenticated (like
   * `/players/:playerId/cheats`): this is training-pipeline output, not a
   * user-facing view of any individual's data, and it is not just the two
   * verdict tokens ('subject'/'cheat'/'honest') so it exposes no identity
   * beyond the already-public matchId/subjectPlayerId pairing that
   * `/players/:playerId/matches` already reveals to the players themselves.
   */
  router.get(
    '/reviews/labels',
    asyncRoute(async (_req, res) => {
      sendSuccess(res, listDerivedLabels(db));
    })
  );

  return router;
}
