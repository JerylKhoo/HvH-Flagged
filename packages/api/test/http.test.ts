import { describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/index.js';

/**
 * Live HTTP integration tests against the real Express app (in-memory
 * SQLite), including SQL-injection resistance on the submissions and
 * leaderboard endpoints — every query in this package uses parameterized
 * `better-sqlite3` statements (see submissions.ts, leaderboard.ts), so a
 * classic injection payload should be stored/queried as inert data, never
 * alter query structure or damage the schema.
 */
describe('HTTP API (supertest, in-memory DB)', () => {
  function makeApp() {
    return createApp({
      databaseUrl: ':memory:',
      detectorVersion: 'test-v0',
      sessionSecret: 'test-only-session-secret-not-for-production-use'
    }).app;
  }

  it('GET /health returns ok', async () => {
    const app = makeApp();
    const res = await request(app).get('/health');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, data: { status: 'ok' } });
  });

  it('POST /cheats stores a submission and GET fetches it back', async () => {
    const app = makeApp();
    const submitRes = await request(app)
      .post('/cheats')
      .send({ playerId: 'alice', name: 'my-cheat', source: 'export default {};' });
    expect(submitRes.status).toBe(201);
    expect(submitRes.body.success).toBe(true);
    const cheatId = submitRes.body.data.id;

    const getRes = await request(app).get(`/cheats/${cheatId}`);
    expect(getRes.status).toBe(200);
    expect(getRes.body.data.playerId).toBe('alice');
  });

  it('POST /cheats rejects an invalid body (missing fields) with 400, not a 500', async () => {
    const app = makeApp();
    const res = await request(app).post('/cheats').send({ playerId: '' });
    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
    // Error message must not leak internals (e.g. zod stack, SQL, file paths).
    expect(res.body.error).not.toMatch(/at Object|node_modules|SQLITE/i);
  });

  it('GET /cheats/:cheatId with a classic SQL injection payload as the id returns 404, not a DB error, and leaves the table intact', async () => {
    const app = makeApp();
    await request(app)
      .post('/cheats')
      .send({ playerId: 'alice', name: 'my-cheat', source: 'export default {};' });

    const payload = "' OR '1'='1";
    const res = await request(app).get(`/cheats/${encodeURIComponent(payload)}`);
    // Parameterized query treats the payload as a literal id value that
    // matches nothing -- never as SQL. Must not 500, must not return
    // unrelated rows, must not corrupt the table for subsequent requests.
    expect(res.status).toBe(404);

    const stillThere = await request(app).get('/health');
    expect(stillThere.status).toBe(200);
  });

  it('POST /cheats with an injection-shaped payload in the body fields is stored inertly, not executed', async () => {
    const app = makeApp();
    const injection = "x'; DROP TABLE players; --";
    const res = await request(app)
      .post('/cheats')
      .send({ playerId: injection, name: injection, source: 'export default {};' });
    expect(res.status).toBe(201);
    expect(res.body.data.playerId).toBe(injection);

    // Table must survive -- confirmed by a subsequent successful query.
    const health = await request(app).get('/health');
    expect(health.status).toBe(200);
    const leaderboard = await request(app).get('/leaderboard');
    expect(leaderboard.status).toBe(200);
  });

  it('GET /leaderboard returns a season indicator tied to the current detector version', async () => {
    const app = makeApp();
    const res = await request(app).get('/leaderboard');
    expect(res.status).toBe(200);
    expect(res.body.data.season).toBe('test-v0');
    expect(Array.isArray(res.body.data.rows)).toBe(true);
  });

  it('POST /ladder/run executes a ladder cycle and reflects in the leaderboard afterward', async () => {
    const app = makeApp();
    await request(app)
      .post('/cheats')
      .send({ playerId: 'alice', name: 'aimbot', source: 'export default {};' });

    const runRes = await request(app).post('/ladder/run?maxMatches=5');
    expect(runRes.status).toBe(200);
    expect(runRes.body.success).toBe(true);
    expect(typeof runRes.body.data.matchesRun).toBe('number');

    const leaderboard = await request(app).get('/leaderboard');
    const aliceRow = leaderboard.body.data.rows.find((r: { playerId: string }) => r.playerId === 'alice');
    expect(aliceRow).toBeTruthy();
    expect(aliceRow.gamesPlayed).toBeGreaterThan(0);
  });

  it('unknown route returns 404 with the standard error envelope', async () => {
    const app = makeApp();
    const res = await request(app).get('/this-route-does-not-exist');
    expect(res.status).toBe(404);
    expect(res.body.success).toBe(false);
  });
});
