import { describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { createApp } from '../../src/index.js';

const TEST_SESSION_SECRET = 'test-only-session-secret-not-for-production-use';

function makeApp(): Express {
  return createApp({ databaseUrl: ':memory:', detectorVersion: 'test-v0', sessionSecret: TEST_SESSION_SECRET }).app;
}

/** Recursively check that no key named password/passwordHash/password_hash appears anywhere in a response body, at any nesting depth. */
function assertNoPasswordLeak(value: unknown, path = 'root'): void {
  if (value === null || typeof value !== 'object') return;
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    expect(key.toLowerCase()).not.toMatch(/password/);
    if (typeof val === 'string') {
      expect(val).not.toMatch(/^\$2[aby]\$\d{2}\$/); // bcrypt hash format, wherever it might hide
    }
    assertNoPasswordLeak(val, `${path}.${key}`);
  }
}

describe('auth router (signup/login/logout/me)', () => {
  it('signup happy path: creates a user, links a player, returns a token, no password hash anywhere', async () => {
    const app = makeApp();
    const res = await request(app).post('/auth/signup').send({ username: 'alice', password: 'correct-horse-battery' });
    expect(res.status).toBe(201);
    expect(res.body.success).toBe(true);
    expect(res.body.data.user.username).toBe('alice');
    expect(typeof res.body.data.user.playerId).toBe('string');
    expect(typeof res.body.data.token).toBe('string');
    assertNoPasswordLeak(res.body);
  });

  it('signup rejects a duplicate username with 409, not 500', async () => {
    const app = makeApp();
    await request(app).post('/auth/signup').send({ username: 'alice', password: 'correct-horse-battery' });
    const res = await request(app).post('/auth/signup').send({ username: 'alice', password: 'another-password' });
    expect(res.status).toBe(409);
    expect(res.body.success).toBe(false);
    assertNoPasswordLeak(res.body);
  });

  it('signup rejects a duplicate username differing only in case', async () => {
    const app = makeApp();
    await request(app).post('/auth/signup').send({ username: 'Alice', password: 'correct-horse-battery' });
    const res = await request(app).post('/auth/signup').send({ username: 'ALICE', password: 'another-password' });
    expect(res.status).toBe(409);
  });

  it('signup rejects a too-short password at the Zod boundary with 400', async () => {
    const app = makeApp();
    const res = await request(app).post('/auth/signup').send({ username: 'bob', password: 'short' });
    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
  });

  it('signup rejects a username with disallowed characters', async () => {
    const app = makeApp();
    const res = await request(app).post('/auth/signup').send({ username: 'bob!!!', password: 'longenoughpassword' });
    expect(res.status).toBe(400);
  });

  it('login succeeds with correct credentials and returns a usable token', async () => {
    const app = makeApp();
    await request(app).post('/auth/signup').send({ username: 'alice', password: 'correct-horse-battery' });

    const loginRes = await request(app).post('/auth/login').send({ username: 'alice', password: 'correct-horse-battery' });
    expect(loginRes.status).toBe(200);
    expect(loginRes.body.data.user.username).toBe('alice');
    assertNoPasswordLeak(loginRes.body);

    const token = loginRes.body.data.token as string;
    const meRes = await request(app).get('/auth/me').set('Authorization', `Bearer ${token}`);
    expect(meRes.status).toBe(200);
    expect(meRes.body.data.username).toBe('alice');
  });

  it('login with an unknown username and login with a wrong password return IDENTICAL status + body shape', async () => {
    const app1 = makeApp();
    await request(app1).post('/auth/signup').send({ username: 'alice', password: 'correct-horse-battery' });
    const wrongPasswordRes = await request(app1).post('/auth/login').send({ username: 'alice', password: 'totally-wrong' });

    const app2 = makeApp();
    const unknownUserRes = await request(app2).post('/auth/login').send({ username: 'nobody-here', password: 'whatever' });

    expect(wrongPasswordRes.status).toBe(unknownUserRes.status);
    expect(wrongPasswordRes.status).toBe(401);
    expect(wrongPasswordRes.body).toEqual(unknownUserRes.body);
    expect(wrongPasswordRes.body.error).toBe('Invalid username or password.');
  });

  it('login response never contains a password hash', async () => {
    const app = makeApp();
    await request(app).post('/auth/signup').send({ username: 'alice', password: 'correct-horse-battery' });
    const res = await request(app).post('/auth/login').send({ username: 'alice', password: 'correct-horse-battery' });
    assertNoPasswordLeak(res.body);
  });

  it('GET /auth/me without a token returns 401', async () => {
    const app = makeApp();
    const res = await request(app).get('/auth/me');
    expect(res.status).toBe(401);
    expect(res.body.success).toBe(false);
  });

  it('GET /auth/me with a garbage token returns 401, not 500', async () => {
    const app = makeApp();
    const res = await request(app).get('/auth/me').set('Authorization', 'Bearer not-a-real-token');
    expect(res.status).toBe(401);
  });

  it('GET /auth/me with a tampered token (flipped signature byte) is rejected', async () => {
    const app = makeApp();
    const signupRes = await request(app).post('/auth/signup').send({ username: 'alice', password: 'correct-horse-battery' });
    const token = signupRes.body.data.token as string;
    const [payload, signature] = token.split('.');
    const tamperedSig = (signature as string).slice(0, -1) + (signature?.endsWith('A') ? 'B' : 'A');
    const tamperedToken = `${payload}.${tamperedSig}`;

    const res = await request(app).get('/auth/me').set('Authorization', `Bearer ${tamperedToken}`);
    expect(res.status).toBe(401);
  });

  it('GET /auth/me with an expired token is rejected', async () => {
    const { app } = createApp({ databaseUrl: ':memory:', detectorVersion: 'test-v0', sessionSecret: TEST_SESSION_SECRET });
    const signupRes = await request(app).post('/auth/signup').send({ username: 'alice', password: 'correct-horse-battery' });
    const token = signupRes.body.data.token as string;

    // Re-verify manually with a far-future "now" to simulate expiry, since
    // the router issues real 24h tokens -- import the verifier directly
    // rather than waiting 24h in a test.
    const { verifySessionToken } = await import('../../src/auth/sessionToken.js');
    const farFuture = Date.now() + 25 * 60 * 60 * 1000;
    const result = verifySessionToken(TEST_SESSION_SECRET, token, farFuture);
    expect(result.ok).toBe(false);
  });

  it('POST /auth/logout always succeeds (stateless token contract)', async () => {
    const app = makeApp();
    const res = await request(app).post('/auth/logout');
    expect(res.status).toBe(200);
    expect(res.body.data.loggedOut).toBe(true);
  });

  it('rate-limits repeated login attempts for the same username', async () => {
    const app = makeApp();
    await request(app).post('/auth/signup').send({ username: 'alice', password: 'correct-horse-battery' });

    let lastRes;
    for (let i = 0; i < 10; i += 1) {
      lastRes = await request(app).post('/auth/login').send({ username: 'alice', password: 'wrong-password' });
    }
    expect(lastRes?.status).toBe(429);
    expect(lastRes?.body.success).toBe(false);
  });

  it('signup with a SQL-injection-shaped username is rejected at the Zod charset boundary (400), never reaches the DB', async () => {
    const app = makeApp();
    const res = await request(app)
      .post('/auth/signup')
      .send({ username: "alice'; DROP TABLE users; --", password: 'correct-horse-battery' });
    expect(res.status).toBe(400);

    // Table survives -- confirmed by a subsequent successful signup.
    const followUp = await request(app).post('/auth/signup').send({ username: 'bob', password: 'correct-horse-battery' });
    expect(followUp.status).toBe(201);
  });

  it('createApp throws at construction time when no sessionSecret is provided and SESSION_SECRET is unset', () => {
    const original = process.env.SESSION_SECRET;
    delete process.env.SESSION_SECRET;
    try {
      expect(() => createApp({ databaseUrl: ':memory:' })).toThrow(/SESSION_SECRET is not set/);
    } finally {
      if (original !== undefined) process.env.SESSION_SECRET = original;
    }
  });
});
