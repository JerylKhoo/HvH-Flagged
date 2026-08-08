/**
 * `GET /players/:playerId/matches` (Task #25 — replay viewer match list):
 * "no need to remember or input match id... only the user's past games."
 * Covers the two hard requirements from the task brief:
 *   1. Only returns matches the requesting player actually took part in.
 *   2. Rejects a request for another player's match history, even with a
 *      VALID session for a different player (not just "no session at all").
 */

import { describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { createApp } from '../src/index.js';
import { reportMatchResult, type PersistableMatchResult } from '../src/matches.js';
import { openDatabase, type ApiDatabase } from '../src/db.js';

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

describe('GET /players/:playerId/matches', () => {
  it('requires authentication', async () => {
    const { app } = makeApp();
    const res = await request(app).get('/players/anyone/matches');
    expect(res.status).toBe(401);
  });

  it('rejects a request for a DIFFERENT player, even with a valid session', async () => {
    const { app, db } = makeApp();
    const alice = await signupAndLogin(app, 'alice');
    const bob = await signupAndLogin(app, 'bob');

    reportMatchResult(db, baseResult({ playerAId: alice.playerId, playerBId: bob.playerId }));

    const res = await request(app)
      .get(`/players/${bob.playerId}/matches`)
      .set('Authorization', `Bearer ${alice.token}`);
    expect(res.status).toBe(403);
  });

  it("returns only the requesting player's own matches, labeled with opponent/result/score", async () => {
    const { app, db } = makeApp();
    const alice = await signupAndLogin(app, 'alice');
    const bob = await signupAndLogin(app, 'bob');
    const carol = await signupAndLogin(app, 'carol');

    // Alice beats Bob.
    reportMatchResult(
      db,
      baseResult({ matchId: 'match-alice-bob', playerAId: alice.playerId, playerBId: bob.playerId, scoreA: 12, scoreB: 3 })
    );
    // Bob and Carol play — Alice takes no part; must never appear in Alice's history.
    reportMatchResult(
      db,
      baseResult({ matchId: 'match-bob-carol', playerAId: bob.playerId, playerBId: carol.playerId, scoreA: 12, scoreB: 1 })
    );

    const res = await request(app)
      .get(`/players/${alice.playerId}/matches`)
      .set('Authorization', `Bearer ${alice.token}`);

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    const rows = res.body.data as readonly Record<string, unknown>[];
    expect(rows).toHaveLength(1);
    expect(rows[0]?.matchId).toBe('match-alice-bob');
    expect(rows[0]?.opponentId).toBe(bob.playerId);
    expect(rows[0]?.opponentName).toBe('bob');
    expect(rows[0]?.result).toBe('won');
    expect(rows[0]?.myScore).toBe(12);
    expect(rows[0]?.opponentScore).toBe(3);
  });

  it('reports the loser\'s own row as "lost"', async () => {
    const { app, db } = makeApp();
    const alice = await signupAndLogin(app, 'alice');
    const bob = await signupAndLogin(app, 'bob');
    reportMatchResult(
      db,
      baseResult({ matchId: 'match-1', playerAId: alice.playerId, playerBId: bob.playerId, scoreA: 12, scoreB: 3 })
    );

    const res = await request(app)
      .get(`/players/${bob.playerId}/matches`)
      .set('Authorization', `Bearer ${bob.token}`);
    expect(res.status).toBe(200);
    expect(res.body.data[0].result).toBe('lost');
    expect(res.body.data[0].myScore).toBe(3);
    expect(res.body.data[0].opponentScore).toBe(12);
  });

  it('reports a flagged player\'s own row as "flagged", not "lost"', async () => {
    const { app, db } = makeApp();
    const alice = await signupAndLogin(app, 'alice');
    const bob = await signupAndLogin(app, 'bob');
    // Alice outscores Bob but is flagged -- Bob wins, Alice's row must read "flagged".
    reportMatchResult(
      db,
      baseResult({
        matchId: 'match-1',
        playerAId: alice.playerId,
        playerBId: bob.playerId,
        scoreA: 9,
        scoreB: 0,
        flaggedA: true
      })
    );

    const aliceRes = await request(app)
      .get(`/players/${alice.playerId}/matches`)
      .set('Authorization', `Bearer ${alice.token}`);
    expect(aliceRes.body.data[0].result).toBe('flagged');

    const bobRes = await request(app)
      .get(`/players/${bob.playerId}/matches`)
      .set('Authorization', `Bearer ${bob.token}`);
    expect(bobRes.body.data[0].result).toBe('won');
  });

  it('orders matches most-recent-first', async () => {
    const { app, db } = makeApp();
    const alice = await signupAndLogin(app, 'alice');
    const bob = await signupAndLogin(app, 'bob');

    const db2: ApiDatabase = db;
    reportMatchResult(db2, baseResult({ matchId: 'older', playerAId: alice.playerId, playerBId: bob.playerId }));
    // Force a distinguishable created_at ordering without relying on real wall-clock gaps between two fast calls.
    db2.prepare("UPDATE matches SET created_at = '2020-01-01T00:00:00.000Z' WHERE id = 'older'").run();
    reportMatchResult(db2, baseResult({ matchId: 'newer', playerAId: alice.playerId, playerBId: bob.playerId }));
    db2.prepare("UPDATE matches SET created_at = '2030-01-01T00:00:00.000Z' WHERE id = 'newer'").run();

    const res = await request(app)
      .get(`/players/${alice.playerId}/matches`)
      .set('Authorization', `Bearer ${alice.token}`);
    expect(res.body.data.map((r: { matchId: string }) => r.matchId)).toEqual(['newer', 'older']);
  });

  it('marks hasReplay true only once a replay initial-state row exists for the match', async () => {
    const { app, db } = makeApp();
    const alice = await signupAndLogin(app, 'alice');
    const bob = await signupAndLogin(app, 'bob');
    reportMatchResult(
      db,
      baseResult({ matchId: 'match-with-replay', playerAId: alice.playerId, playerBId: bob.playerId })
    );

    const beforeRes = await request(app)
      .get(`/players/${alice.playerId}/matches`)
      .set('Authorization', `Bearer ${alice.token}`);
    expect(beforeRes.body.data[0].hasReplay).toBe(false);

    await request(app)
      .post('/replays/match-with-replay/initial-state')
      .send({ rngSeed: 12345, playerOrder: [alice.playerId, bob.playerId], startTick: 0 });

    const afterRes = await request(app)
      .get(`/players/${alice.playerId}/matches`)
      .set('Authorization', `Bearer ${alice.token}`);
    expect(afterRes.body.data[0].hasReplay).toBe(true);
  });
});

describe('replay initial-state persistence', () => {
  it('round-trips rngSeed + playerOrder through GET /replays/:matchId', async () => {
    const db = openDatabase(':memory:');
    const { buildReplayStoreRouter } = await import('../src/replayStore.js');
    const express = (await import('express')).default;
    const app = express();
    app.use(express.json());
    app.use(buildReplayStoreRouter(db));

    await request(app)
      .post('/replays')
      .send({ matchId: 'm1', playerId: 'p1', inputs: [{ tick: 1, move: { x: 0, z: 0 }, yaw: 0, pitch: 0, fire: false }] });
    await request(app)
      .post('/replays/m1/initial-state')
      .send({ rngSeed: 42, playerOrder: ['p1', 'p2'], startTick: 3 });

    const res = await request(app).get('/replays/m1');
    expect(res.status).toBe(200);
    expect(res.body.data.initialState).toEqual({ rngSeed: 42, playerOrder: ['p1', 'p2'], startTick: 3 });
    expect(res.body.data.logs).toHaveLength(1);
  });

  it('returns initialState: null when never recorded (e.g. a ladder match)', async () => {
    const db = openDatabase(':memory:');
    const { buildReplayStoreRouter } = await import('../src/replayStore.js');
    const express = (await import('express')).default;
    const app = express();
    app.use(express.json());
    app.use(buildReplayStoreRouter(db));

    await request(app)
      .post('/replays')
      .send({ matchId: 'ladder-1', playerId: 'p1', inputs: [{ tick: 1, move: { x: 0, z: 0 }, yaw: 0, pitch: 0, fire: false }] });

    const res = await request(app).get('/replays/ladder-1');
    expect(res.status).toBe(200);
    expect(res.body.data.initialState).toBeNull();
  });

  it('rejects an out-of-range rngSeed with 400, not a crash', async () => {
    const db = openDatabase(':memory:');
    const { buildReplayStoreRouter } = await import('../src/replayStore.js');
    const express = (await import('express')).default;
    const app = express();
    app.use(express.json());
    app.use(buildReplayStoreRouter(db));

    const res = await request(app)
      .post('/replays/m1/initial-state')
      .send({ rngSeed: -1, playerOrder: ['p1', 'p2'], startTick: 0 });
    expect(res.status).toBe(400);
  });
});
