import { describe, expect, it } from 'vitest';
import { openDatabase } from '../../src/db.js';
import {
  authenticate,
  createUser,
  getUserById,
  hashPassword,
  UsernameTakenError,
  verifyPassword
} from '../../src/auth/users.js';

describe('users (signup/login persistence)', () => {
  it('creates a user and a linked players row with the SAME id', async () => {
    const db = openDatabase(':memory:');
    const user = await createUser(db, 'alice', 'correct-horse-battery-staple');
    expect(user.username).toBe('alice');
    expect(user.playerId).toBeTruthy();

    const playerRow = db.prepare('SELECT id FROM players WHERE id = ?').get(user.playerId);
    expect(playerRow).toBeTruthy();
  });

  it('never returns a passwordHash field on the created record', async () => {
    const db = openDatabase(':memory:');
    const user = await createUser(db, 'alice', 'correct-horse-battery-staple');
    expect(user).not.toHaveProperty('passwordHash');
    expect(user).not.toHaveProperty('password_hash');
    expect(JSON.stringify(user)).not.toMatch(/\$2[aby]\$/); // no bcrypt hash prefix anywhere in the serialized record
  });

  it('stores a bcrypt hash, never the plaintext password, in the DB row', async () => {
    const db = openDatabase(':memory:');
    const plaintext = 'correct-horse-battery-staple';
    await createUser(db, 'alice', plaintext);
    const row = db.prepare('SELECT password_hash FROM users WHERE username = ?').get('alice') as {
      password_hash: string;
    };
    expect(row.password_hash).not.toBe(plaintext);
    expect(row.password_hash).toMatch(/^\$2[aby]\$\d{2}\$/); // bcrypt hash format
  });

  it('rejects a duplicate username (case-sensitive input)', async () => {
    const db = openDatabase(':memory:');
    await createUser(db, 'alice', 'password123');
    await expect(createUser(db, 'alice', 'different-password')).rejects.toThrow(UsernameTakenError);
  });

  it('rejects a duplicate username that differs only in case', async () => {
    const db = openDatabase(':memory:');
    await createUser(db, 'Alice', 'password123');
    await expect(createUser(db, 'alice', 'different-password')).rejects.toThrow(UsernameTakenError);
    await expect(createUser(db, 'ALICE', 'different-password')).rejects.toThrow(UsernameTakenError);
  });

  it('authenticate() succeeds with the correct password', async () => {
    const db = openDatabase(':memory:');
    await createUser(db, 'alice', 'correct-horse-battery-staple');
    const result = await authenticate(db, 'alice', 'correct-horse-battery-staple');
    expect(result.ok).toBe(true);
    expect(result.user?.username).toBe('alice');
  });

  it('authenticate() is case-insensitive on username', async () => {
    const db = openDatabase(':memory:');
    await createUser(db, 'Alice', 'correct-horse-battery-staple');
    const result = await authenticate(db, 'ALICE', 'correct-horse-battery-staple');
    expect(result.ok).toBe(true);
  });

  it('authenticate() fails with the wrong password', async () => {
    const db = openDatabase(':memory:');
    await createUser(db, 'alice', 'correct-horse-battery-staple');
    const result = await authenticate(db, 'alice', 'totally-wrong-password');
    expect(result.ok).toBe(false);
    expect(result.user).toBeNull();
  });

  it('authenticate() fails identically (ok:false, user:null) for an unknown username', async () => {
    const db = openDatabase(':memory:');
    const result = await authenticate(db, 'nobody-registered', 'whatever-password');
    expect(result.ok).toBe(false);
    expect(result.user).toBeNull();
  });

  it('authenticate() takes comparable time for unknown-user vs wrong-password (no cheap early exit)', async () => {
    const db = openDatabase(':memory:');
    await createUser(db, 'alice', 'correct-horse-battery-staple');

    const timeIt = async (fn: () => Promise<unknown>): Promise<number> => {
      const start = process.hrtime.bigint();
      await fn();
      return Number(process.hrtime.bigint() - start) / 1e6;
    };

    // Run a few times and compare averages -- a cheap early-exit for unknown
    // users would show up as a large, consistent gap (order of magnitude),
    // not just noise. This isn't a precise timing-attack proof, but it does
    // catch the specific regression of "return early for unknown username
    // without ever calling bcrypt.compare".
    const unknownTimes: number[] = [];
    const wrongPasswordTimes: number[] = [];
    for (let i = 0; i < 5; i += 1) {
      unknownTimes.push(await timeIt(() => authenticate(db, `unknown-user-${i}`, 'whatever')));
      wrongPasswordTimes.push(await timeIt(() => authenticate(db, 'alice', 'wrong-password')));
    }
    const avg = (arr: number[]) => arr.reduce((a, b) => a + b, 0) / arr.length;
    const unknownAvg = avg(unknownTimes);
    const wrongAvg = avg(wrongPasswordTimes);
    // Both paths perform a real bcrypt compare, so neither should be
    // drastically (>5x) faster than the other.
    expect(unknownAvg).toBeGreaterThan(wrongAvg / 5);
    expect(wrongAvg).toBeGreaterThan(unknownAvg / 5);
  });

  it('getUserById fetches a user by id, returns null for unknown', async () => {
    const db = openDatabase(':memory:');
    const created = await createUser(db, 'alice', 'password123456');
    expect(getUserById(db, created.id)?.username).toBe('alice');
    expect(getUserById(db, 'does-not-exist')).toBeNull();
  });

  it('hashPassword/verifyPassword round-trip correctly', async () => {
    const hash = await hashPassword('super-secret-value');
    expect(await verifyPassword('super-secret-value', hash)).toBe(true);
    expect(await verifyPassword('wrong-value', hash)).toBe(false);
  });

  it('rejects SQL-injection-shaped usernames safely (stored/queried as inert data)', async () => {
    const db = openDatabase(':memory:');
    const injection = "attacker'; DROP TABLE users; --";
    // Username charset validation happens at the Zod boundary, not here --
    // this module itself must still never be vulnerable to injection via
    // parameterized queries regardless.
    const user = await createUser(db, injection, 'password123456');
    expect(user.username).toBe(injection);
    const count = db.prepare('SELECT COUNT(*) as c FROM users').get() as { c: number };
    expect(count.c).toBe(1);
  });
});
