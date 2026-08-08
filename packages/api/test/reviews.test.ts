/**
 * Community match review (Task #28). Covers every hard requirement from
 * the task brief:
 *   - eligibility gate: < 10 games played is rejected server-side, even if
 *     the client claims otherwise (there is no client-supplied field to
 *     claim anything with -- eligibility is derived purely from
 *     ratings.games_played).
 *   - no self-review, no reviewing your own opponent.
 *   - one review per (reviewer, match, subject) pair -- enforced by the DB
 *     UNIQUE constraint, not just an application check.
 *   - a label is derived ONLY on >= 3 unanimous reviews; a contested match
 *     yields NO label.
 *   - the review payload (GET /reviews/:reviewToken/replay) contains no
 *     identifying fields -- no real playerId, username, MMR, suspicion, or
 *     match result anywhere in the response.
 */

import { describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { createApp } from '../src/index.js';
import type { ApiDatabase } from '../src/db.js';
import { reportMatchResult, type PersistableMatchResult } from '../src/matches.js';
import {
  MIN_GAMES_TO_REVIEW,
  MIN_REVIEWS_FOR_LABEL,
  isEligibleToReview,
  listDerivedLabels,
  REVIEW_ANON_IDS
} from '../src/reviews.js';

const TEST_SESSION_SECRET = 'test-only-session-secret-not-for-production-use';

function makeApp(): { readonly app: Express; readonly db: ApiDatabase } {
  return createApp({ databaseUrl: ':memory:', detectorVersion: 'test-v0', sessionSecret: TEST_SESSION_SECRET });
}

async function signupAndLogin(app: Express, username: string): Promise<{ token: string; playerId: string }> {
  const res = await request(app).post('/auth/signup').send({ username, password: 'correct-horse-battery' });
  expect(res.status).toBe(201);
  return { token: res.body.data.token as string, playerId: res.body.data.user.playerId as string };
}

function baseResult(overrides: Partial<PersistableMatchResult> = {}): PersistableMatchResult {
  return {
    matchId: 'match-1',
    playerAId: 'alice-p',
    playerBId: 'bob-p',
    cheatAId: null,
    cheatBId: null,
    scoreA: 5,
    scoreB: 2,
    flaggedA: false,
    flaggedB: false,
    suspicionA: 0.1,
    suspicionB: 0.2,
    detectorVersion: 'v1',
    source: 'live',
    ...overrides
  };
}

/** Play `count` filler matches for `playerId` against a throwaway opponent, purely to push games_played up for eligibility tests. */
function playFillerMatches(db: ApiDatabase, playerId: string, count: number): void {
  for (let i = 0; i < count; i += 1) {
    reportMatchResult(
      db,
      baseResult({ matchId: `filler-${playerId}-${i}`, playerAId: playerId, playerBId: `filler-opponent-${playerId}-${i}` })
    );
  }
}

/** Record a full replay (input log + initial state) for a match between two players so it becomes queueable. */
async function recordReplay(app: Express, matchId: string, playerAId: string, playerBId: string): Promise<void> {
  await request(app)
    .post('/replays')
    .send({ matchId, playerId: playerAId, inputs: [{ tick: 1, move: { x: 0, z: 0 }, yaw: 0.1, pitch: 0, fire: false }] });
  await request(app)
    .post('/replays')
    .send({ matchId, playerId: playerBId, inputs: [{ tick: 1, move: { x: 0, z: 0 }, yaw: 0.2, pitch: 0, fire: true }] });
  await request(app)
    .post(`/replays/${matchId}/initial-state`)
    .send({ rngSeed: 7, playerOrder: [playerAId, playerBId], startTick: 0 });
}

describe('GET /reviews/queue — eligibility gate', () => {
  it('rejects a reviewer with fewer than the minimum games played, server-side', async () => {
    const { app, db } = makeApp();
    const reviewer = await signupAndLogin(app, 'newbie');
    // Fewer than MIN_GAMES_TO_REVIEW games.
    playFillerMatches(db, reviewer.playerId, MIN_GAMES_TO_REVIEW - 1);

    const res = await request(app).get('/reviews/queue').set('Authorization', `Bearer ${reviewer.token}`);
    expect(res.status).toBe(403);
    expect(res.body.success).toBe(false);
    expect(String(res.body.error)).toMatch(/10 games/i);
  });

  it('allows a reviewer with exactly the minimum games played', async () => {
    const { app, db } = makeApp();
    const reviewer = await signupAndLogin(app, 'veteran');
    playFillerMatches(db, reviewer.playerId, MIN_GAMES_TO_REVIEW);

    const alice = await signupAndLogin(app, 'alice');
    const bob = await signupAndLogin(app, 'bob');
    reportMatchResult(db, baseResult({ matchId: 'm-eligible', playerAId: alice.playerId, playerBId: bob.playerId }));
    await recordReplay(app, 'm-eligible', alice.playerId, bob.playerId);

    const res = await request(app).get('/reviews/queue').set('Authorization', `Bearer ${reviewer.token}`);
    expect(res.status).toBe(200);
    expect(res.body.data.available).toBe(true);
  });

  it('requires authentication', async () => {
    const { app } = makeApp();
    const res = await request(app).get('/reviews/queue');
    expect(res.status).toBe(401);
  });

  it('a client-claimed games-played value cannot bypass the gate (no such field exists on the request)', async () => {
    const { app, db } = makeApp();
    const reviewer = await signupAndLogin(app, 'sneaky');
    playFillerMatches(db, reviewer.playerId, 2);

    // Attempting to smuggle a claim through the query string / body does nothing --
    // the route reads only the authenticated session's playerId and looks up
    // games_played server-side.
    const res = await request(app)
      .get('/reviews/queue?gamesPlayed=999&eligible=true')
      .set('Authorization', `Bearer ${reviewer.token}`)
      .send({ gamesPlayed: 999 });
    expect(res.status).toBe(403);
  });
});

describe('GET /reviews/queue — no self-review, no own-opponent review', () => {
  it('never queues a match the reviewer played in, even when they have enough games', async () => {
    const { app, db } = makeApp();
    const alice = await signupAndLogin(app, 'alice2');
    const bob = await signupAndLogin(app, 'bob2');
    playFillerMatches(db, alice.playerId, MIN_GAMES_TO_REVIEW);

    // The ONLY replayed match is alice-vs-bob, which alice played in.
    reportMatchResult(db, baseResult({ matchId: 'm-self', playerAId: alice.playerId, playerBId: bob.playerId }));
    await recordReplay(app, 'm-self', alice.playerId, bob.playerId);

    const res = await request(app).get('/reviews/queue').set('Authorization', `Bearer ${alice.token}`);
    expect(res.status).toBe(200);
    expect(res.body.data.available).toBe(false);
  });

  it('queues a match neither side of which the reviewer played in', async () => {
    const { app, db } = makeApp();
    const reviewer = await signupAndLogin(app, 'reviewer1');
    playFillerMatches(db, reviewer.playerId, MIN_GAMES_TO_REVIEW);

    const carol = await signupAndLogin(app, 'carol');
    const dave = await signupAndLogin(app, 'dave');
    reportMatchResult(db, baseResult({ matchId: 'm-other', playerAId: carol.playerId, playerBId: dave.playerId }));
    await recordReplay(app, 'm-other', carol.playerId, dave.playerId);

    const res = await request(app).get('/reviews/queue').set('Authorization', `Bearer ${reviewer.token}`);
    expect(res.status).toBe(200);
    expect(res.body.data.available).toBe(true);
    expect(typeof res.body.data.reviewToken).toBe('string');
  });
});

describe('POST /reviews — one review per reviewer per match-player', () => {
  it('rejects a second review of the same match-player by the same reviewer', async () => {
    const { app, db } = makeApp();
    const reviewer = await signupAndLogin(app, 'reviewer2');
    playFillerMatches(db, reviewer.playerId, MIN_GAMES_TO_REVIEW);
    const carol = await signupAndLogin(app, 'carol2');
    const dave = await signupAndLogin(app, 'dave2');
    reportMatchResult(db, baseResult({ matchId: 'm-dup', playerAId: carol.playerId, playerBId: dave.playerId }));
    await recordReplay(app, 'm-dup', carol.playerId, dave.playerId);

    const queueRes1 = await request(app).get('/reviews/queue').set('Authorization', `Bearer ${reviewer.token}`);
    expect(queueRes1.body.data.available).toBe(true);
    const token1 = queueRes1.body.data.reviewToken as string;

    const submit1 = await request(app)
      .post('/reviews')
      .set('Authorization', `Bearer ${reviewer.token}`)
      .send({ reviewToken: token1, verdict: 'honest' });
    expect(submit1.status).toBe(201);

    // Read back exactly which (match, subject) pair the first submit actually
    // recorded -- the queue may have picked either side as the subject.
    const recorded = db
      .prepare<[string], { match_id: string; subject_player_id: string }>(
        'SELECT match_id, subject_player_id FROM match_reviews WHERE reviewer_player_id = ? LIMIT 1'
      )
      .get(reviewer.playerId);
    expect(recorded).toBeDefined();

    // Directly attempt to insert a duplicate review at the DB layer (simulates
    // a token replay / race) -- the UNIQUE constraint, not just app logic, must reject it.
    expect(() => {
      db.prepare(
        'INSERT INTO match_reviews (id, match_id, subject_player_id, reviewer_player_id, verdict) VALUES (?, ?, ?, ?, ?)'
      ).run('dup-row', recorded!.match_id, recorded!.subject_player_id, reviewer.playerId, 'cheat');
    }).toThrow(/UNIQUE/);
  });

  it('rejects submitting with an unknown or already-consumed review token', async () => {
    const { app, db } = makeApp();
    const reviewer = await signupAndLogin(app, 'reviewer3');
    playFillerMatches(db, reviewer.playerId, MIN_GAMES_TO_REVIEW);

    const res = await request(app)
      .post('/reviews')
      .set('Authorization', `Bearer ${reviewer.token}`)
      .send({ reviewToken: 'nonexistent-token', verdict: 'cheat' });
    expect(res.status).toBe(404);
  });

  it("a token cannot be submitted twice (consumed after first use)", async () => {
    const { app, db } = makeApp();
    const reviewer = await signupAndLogin(app, 'reviewer4');
    playFillerMatches(db, reviewer.playerId, MIN_GAMES_TO_REVIEW);
    const carol = await signupAndLogin(app, 'carol3');
    const dave = await signupAndLogin(app, 'dave3');
    reportMatchResult(db, baseResult({ matchId: 'm-token-reuse', playerAId: carol.playerId, playerBId: dave.playerId }));
    await recordReplay(app, 'm-token-reuse', carol.playerId, dave.playerId);

    const queueRes = await request(app).get('/reviews/queue').set('Authorization', `Bearer ${reviewer.token}`);
    const token = queueRes.body.data.reviewToken as string;

    const first = await request(app)
      .post('/reviews')
      .set('Authorization', `Bearer ${reviewer.token}`)
      .send({ reviewToken: token, verdict: 'honest' });
    expect(first.status).toBe(201);

    const second = await request(app)
      .post('/reviews')
      .set('Authorization', `Bearer ${reviewer.token}`)
      .send({ reviewToken: token, verdict: 'cheat' });
    expect(second.status).toBe(404);
  });

  it('rejects an invalid verdict value at the HTTP boundary', async () => {
    const { app, db } = makeApp();
    const reviewer = await signupAndLogin(app, 'reviewer5');
    playFillerMatches(db, reviewer.playerId, MIN_GAMES_TO_REVIEW);
    const carol = await signupAndLogin(app, 'carol4');
    const dave = await signupAndLogin(app, 'dave4');
    reportMatchResult(db, baseResult({ matchId: 'm-bad-verdict', playerAId: carol.playerId, playerBId: dave.playerId }));
    await recordReplay(app, 'm-bad-verdict', carol.playerId, dave.playerId);

    const queueRes = await request(app).get('/reviews/queue').set('Authorization', `Bearer ${reviewer.token}`);
    const token = queueRes.body.data.reviewToken as string;

    const res = await request(app)
      .post('/reviews')
      .set('Authorization', `Bearer ${reviewer.token}`)
      .send({ reviewToken: token, verdict: 'definitely-cheating' });
    expect(res.status).toBe(400);
  });
});

describe('label derivation (>= 3 reviews AND unanimous)', () => {
  /**
   * Records a review DIRECTLY for a specific (match, subject) pair, bypassing
   * the queue-assignment endpoint. `GET /reviews/queue`'s "prefer fewest
   * existing reviews" spread policy (tested separately above) deliberately
   * distributes reviews across DIFFERENT match-subject pairs to keep the
   * queue healthy across many matches -- exactly the opposite of what a
   * label-derivation test needs (many reviews concentrated on ONE pair).
   * These tests are about `listDerivedLabels`'s aggregation rule, not queue
   * routing, so they insert reviews for a chosen pair directly (still going
   * through a real reviewer account + eligibility, just not through the
   * queue's own subject-selection algorithm).
   */
  async function reviewSubject(
    app: Express,
    db: ApiDatabase,
    reviewerUsername: string,
    matchId: string,
    subjectPlayerId: string,
    verdict: 'cheat' | 'honest'
  ): Promise<void> {
    const reviewer = await signupAndLogin(app, reviewerUsername);
    playFillerMatches(db, reviewer.playerId, MIN_GAMES_TO_REVIEW);
    expect(isEligibleToReview(db, reviewer.playerId)).toBe(true);
    db.prepare(
      'INSERT INTO match_reviews (id, match_id, subject_player_id, reviewer_player_id, verdict) VALUES (?, ?, ?, ?, ?)'
    ).run(`${reviewerUsername}-review`, matchId, subjectPlayerId, reviewer.playerId, verdict);
  }

  it('produces NO label with fewer than 3 reviews, even if unanimous', async () => {
    const { app, db } = makeApp();
    const carol = await signupAndLogin(app, 'carol5');
    const dave = await signupAndLogin(app, 'dave5');
    reportMatchResult(db, baseResult({ matchId: 'm-two-reviews', playerAId: carol.playerId, playerBId: dave.playerId }));
    await recordReplay(app, 'm-two-reviews', carol.playerId, dave.playerId);

    await reviewSubject(app, db, 'reviewer-r1', 'm-two-reviews', carol.playerId, 'cheat');
    await reviewSubject(app, db, 'reviewer-r2', 'm-two-reviews', carol.playerId, 'cheat');

    const labels = listDerivedLabels(db);
    expect(labels.find((l) => l.matchId === 'm-two-reviews')).toBeUndefined();
  });

  it('produces NO label when 3+ reviews are contested (not unanimous)', async () => {
    const { app, db } = makeApp();
    const carol = await signupAndLogin(app, 'carol6');
    const dave = await signupAndLogin(app, 'dave6');
    reportMatchResult(db, baseResult({ matchId: 'm-contested', playerAId: carol.playerId, playerBId: dave.playerId }));
    await recordReplay(app, 'm-contested', carol.playerId, dave.playerId);

    await reviewSubject(app, db, 'reviewer-r3', 'm-contested', carol.playerId, 'cheat');
    await reviewSubject(app, db, 'reviewer-r4', 'm-contested', carol.playerId, 'cheat');
    await reviewSubject(app, db, 'reviewer-r5', 'm-contested', carol.playerId, 'honest'); // breaks unanimity

    const labels = listDerivedLabels(db);
    expect(labels.find((l) => l.matchId === 'm-contested')).toBeUndefined();
  });

  it('produces a label once >= 3 reviews exist AND all agree', async () => {
    const { app, db } = makeApp();
    const carol = await signupAndLogin(app, 'carol7');
    const dave = await signupAndLogin(app, 'dave7');
    reportMatchResult(db, baseResult({ matchId: 'm-unanimous', playerAId: carol.playerId, playerBId: dave.playerId }));
    await recordReplay(app, 'm-unanimous', carol.playerId, dave.playerId);

    await reviewSubject(app, db, 'reviewer-r6', 'm-unanimous', carol.playerId, 'honest');
    await reviewSubject(app, db, 'reviewer-r7', 'm-unanimous', carol.playerId, 'honest');
    await reviewSubject(app, db, 'reviewer-r8', 'm-unanimous', carol.playerId, 'honest');

    const labels = listDerivedLabels(db);
    const label = labels.find((l) => l.matchId === 'm-unanimous');
    expect(label).toBeDefined();
    expect(label?.label).toBe('honest');
    expect(label?.reviewCount).toBe(MIN_REVIEWS_FOR_LABEL);
  });

  it('GET /reviews/labels exposes exactly the derived labels, nothing contested', async () => {
    const { app, db } = makeApp();
    const carol = await signupAndLogin(app, 'carol8');
    const dave = await signupAndLogin(app, 'dave8');
    reportMatchResult(db, baseResult({ matchId: 'm-http-label', playerAId: carol.playerId, playerBId: dave.playerId }));
    await recordReplay(app, 'm-http-label', carol.playerId, dave.playerId);
    await reviewSubject(app, db, 'reviewer-r9', 'm-http-label', carol.playerId, 'cheat');
    await reviewSubject(app, db, 'reviewer-r10', 'm-http-label', carol.playerId, 'cheat');
    await reviewSubject(app, db, 'reviewer-r11', 'm-http-label', carol.playerId, 'cheat');

    const res = await request(app).get('/reviews/labels');
    expect(res.status).toBe(200);
    const rows = res.body.data as readonly { matchId: string; label: string; reviewCount: number }[];
    const row = rows.find((r) => r.matchId === 'm-http-label');
    expect(row).toBeDefined();
    expect(row?.label).toBe('cheat');
  });
});

describe('end-to-end via the queue: real GET /reviews/queue + POST /reviews drives a real derived label', () => {
  it('a single match-subject pair reaches a unanimous label purely through the public queue/submit endpoints once enough reviewers pass through', async () => {
    const { app, db } = makeApp();
    const carol = await signupAndLogin(app, 'e2eCarol');
    const dave = await signupAndLogin(app, 'e2eDave');
    reportMatchResult(db, baseResult({ matchId: 'm-e2e', playerAId: carol.playerId, playerBId: dave.playerId }));
    await recordReplay(app, 'm-e2e', carol.playerId, dave.playerId);

    // Only ONE match is in the pool, so it has exactly two reviewable
    // subject pairs (carol side, dave side). Round through enough distinct
    // reviewers that BOTH pairs individually accumulate >= 3 reviews (the
    // queue's "fewest reviews first" policy alternates between the two
    // until both are equally covered).
    const verdictByReviewer = ['honest', 'honest', 'honest', 'honest', 'honest', 'honest'] as const;
    for (let i = 0; i < verdictByReviewer.length; i += 1) {
      const reviewer = await signupAndLogin(app, `e2eReviewer${i}`);
      playFillerMatches(db, reviewer.playerId, MIN_GAMES_TO_REVIEW);
      const queueRes = await request(app).get('/reviews/queue').set('Authorization', `Bearer ${reviewer.token}`);
      expect(queueRes.body.data.available).toBe(true);
      const submitRes = await request(app)
        .post('/reviews')
        .set('Authorization', `Bearer ${reviewer.token}`)
        .send({ reviewToken: queueRes.body.data.reviewToken, verdict: verdictByReviewer[i] });
      expect(submitRes.status).toBe(201);
    }

    const labels = listDerivedLabels(db);
    const matchLabels = labels.filter((l) => l.matchId === 'm-e2e');
    // Both subject pairs of this match ended up unanimous 'honest' with
    // enough reviews -- both must appear as derived labels.
    expect(matchLabels.length).toBe(2);
    for (const label of matchLabels) {
      expect(label.label).toBe('honest');
      expect(label.reviewCount).toBeGreaterThanOrEqual(MIN_REVIEWS_FOR_LABEL);
    }
  });
});

describe('anonymity: the review payload contains no identifying fields', () => {
  it('GET /reviews/:reviewToken/replay never includes the real playerId, username, MMR, suspicion, or match result', async () => {
    const { app, db } = makeApp();
    const reviewer = await signupAndLogin(app, 'anonReviewer');
    playFillerMatches(db, reviewer.playerId, MIN_GAMES_TO_REVIEW);

    const secretive = await signupAndLogin(app, 'secretiveUsername');
    const opponent = await signupAndLogin(app, 'opponentUsername');
    reportMatchResult(
      db,
      baseResult({
        matchId: 'm-anon',
        playerAId: secretive.playerId,
        playerBId: opponent.playerId,
        scoreA: 12,
        scoreB: 1,
        flaggedA: true,
        suspicionA: 0.93
      })
    );
    await recordReplay(app, 'm-anon', secretive.playerId, opponent.playerId);

    const queueRes = await request(app).get('/reviews/queue').set('Authorization', `Bearer ${reviewer.token}`);
    expect(queueRes.body.data.available).toBe(true);
    const token = queueRes.body.data.reviewToken as string;

    const replayRes = await request(app)
      .get(`/reviews/${token}/replay`)
      .set('Authorization', `Bearer ${reviewer.token}`);
    expect(replayRes.status).toBe(200);

    const raw = JSON.stringify(replayRes.body);

    // No real ids, usernames, or the token itself anywhere in the payload.
    expect(raw).not.toContain(secretive.playerId);
    expect(raw).not.toContain(opponent.playerId);
    expect(raw).not.toContain('secretiveUsername');
    expect(raw).not.toContain('opponentUsername');
    expect(raw).not.toContain('m-anon');

    // No score, suspicion, flag, or MMR fields anywhere.
    expect(raw).not.toMatch(/suspicion/i);
    expect(raw).not.toMatch(/flagged/i);
    expect(raw).not.toMatch(/score/i);
    expect(raw).not.toMatch(/rating/i);
    expect(raw).not.toMatch(/mmr/i);
    expect(raw).not.toMatch(/username/i);
    expect(raw).not.toMatch(/0\.93/); // the literal suspicion value

    // The only player ids present are the fixed, non-identifying placeholders.
    const data = replayRes.body.data as {
      logs: readonly { playerId: string }[];
      initialState: { playerOrder: readonly [string, string] } | null;
    };
    for (const log of data.logs) {
      expect([REVIEW_ANON_IDS.subject, REVIEW_ANON_IDS.opponent]).toContain(log.playerId);
    }
    if (data.initialState) {
      for (const id of data.initialState.playerOrder) {
        expect([REVIEW_ANON_IDS.subject, REVIEW_ANON_IDS.opponent]).toContain(id);
      }
    }
  });

  it('the queue response itself carries only an opaque token, never matchId/playerId', async () => {
    const { app, db } = makeApp();
    const reviewer = await signupAndLogin(app, 'anonReviewer2');
    playFillerMatches(db, reviewer.playerId, MIN_GAMES_TO_REVIEW);
    const carol = await signupAndLogin(app, 'carolAnon');
    const dave = await signupAndLogin(app, 'daveAnon');
    reportMatchResult(db, baseResult({ matchId: 'm-queue-anon', playerAId: carol.playerId, playerBId: dave.playerId }));
    await recordReplay(app, 'm-queue-anon', carol.playerId, dave.playerId);

    const res = await request(app).get('/reviews/queue').set('Authorization', `Bearer ${reviewer.token}`);
    const raw = JSON.stringify(res.body);
    expect(raw).not.toContain('m-queue-anon');
    expect(raw).not.toContain(carol.playerId);
    expect(raw).not.toContain(dave.playerId);
    expect(Object.keys(res.body.data).sort()).toEqual(['available', 'reviewToken'].sort());
  });
});

describe('review payload never derives a verdict from client self-reporting', () => {
  it('the replay payload contains only tick-indexed move/yaw/pitch/fire input data -- no cheat-script or "script loaded" field', async () => {
    const { app, db } = makeApp();
    const reviewer = await signupAndLogin(app, 'behaviourReviewer');
    playFillerMatches(db, reviewer.playerId, MIN_GAMES_TO_REVIEW);
    const carol = await signupAndLogin(app, 'carolBehaviour');
    const dave = await signupAndLogin(app, 'daveBehaviour');
    const submitCheatRes = await request(app)
      .post('/cheats')
      .send({ playerId: carol.playerId, name: 'test-cheat', source: 'export default { setup(){}, tick(){} };' });
    expect(submitCheatRes.status).toBe(201);
    const cheatId = submitCheatRes.body.data.id as string;

    reportMatchResult(
      db,
      baseResult({ matchId: 'm-behaviour', playerAId: carol.playerId, playerBId: dave.playerId, cheatAId: cheatId })
    );
    await recordReplay(app, 'm-behaviour', carol.playerId, dave.playerId);

    const queueRes = await request(app).get('/reviews/queue').set('Authorization', `Bearer ${reviewer.token}`);
    const token = queueRes.body.data.reviewToken as string;
    const replayRes = await request(app)
      .get(`/reviews/${token}/replay`)
      .set('Authorization', `Bearer ${reviewer.token}`);

    const raw = JSON.stringify(replayRes.body);
    expect(raw).not.toMatch(/cheat/i);
    expect(raw).not.toContain('some-cheat-id');
  });
});
