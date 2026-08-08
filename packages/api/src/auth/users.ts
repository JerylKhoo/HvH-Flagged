/**
 * User account persistence (Task #18). Signup creates a `users` row (the
 * credential: username + bcrypt hash) AND, in the same transaction, a
 * `players` row with a fresh id — the same identity `submitCheat`/
 * `getOrCreateRating`/`reportMatchResult` already key ratings, cheats, and
 * matches off of (`ranking.ts`, `submissions.ts`). This is deliberately
 * NOT a parallel identity system: `users.player_id` points at a real row
 * in the existing `players` table, so once a user is logged in, every
 * other endpoint that takes a `playerId` keeps working unchanged.
 *
 * `password_hash` never leaves this module as anything but an opaque
 * string used for a bcrypt compare — no route handler or response type
 * anywhere in this package ever surfaces it (`UserRecord` below
 * intentionally excludes it).
 */

import { randomUUID } from 'node:crypto';
import bcrypt from 'bcrypt';
import type { ApiDatabase } from '../db.js';

/** bcrypt cost factor. 10-12 is the currently-recommended range (higher = slower to brute force, but slower to hash on every login too); 12 is chosen since login is a low-frequency operation and this is server-side only. */
export const BCRYPT_COST_FACTOR = 12;

/** Public-safe user record. Deliberately has no `passwordHash` field — see file header. */
export interface UserRecord {
  readonly id: string;
  readonly username: string;
  readonly playerId: string;
  readonly createdAt: string;
}

interface UserRow {
  id: string;
  username: string;
  password_hash: string;
  player_id: string;
  created_at: string;
}

function rowToRecord(row: UserRow): UserRecord {
  return {
    id: row.id,
    username: row.username,
    playerId: row.player_id,
    createdAt: row.created_at
  };
}

export class UsernameTakenError extends Error {
  constructor(username: string) {
    super(`Username "${username}" is already taken.`);
    this.name = 'UsernameTakenError';
  }
}

/** Hash a plaintext password. Never call this with anything already hashed, and never log the input. */
export async function hashPassword(plaintext: string): Promise<string> {
  return bcrypt.hash(plaintext, BCRYPT_COST_FACTOR);
}

/** Compare a plaintext password against a stored hash. Never logs either argument. */
export async function verifyPassword(plaintext: string, hash: string): Promise<boolean> {
  return bcrypt.compare(plaintext, hash);
}

/**
 * Create a new user + its linked `players` row. Throws `UsernameTakenError`
 * if the username (case-insensitively) is already registered — callers
 * should catch this specifically to return a caller-safe 409 rather than a
 * generic 500.
 */
export async function createUser(db: ApiDatabase, username: string, plaintextPassword: string): Promise<UserRecord> {
  const existing = db
    .prepare<[string], { id: string }>('SELECT id FROM users WHERE username = ? COLLATE NOCASE')
    .get(username);
  if (existing) {
    throw new UsernameTakenError(username);
  }

  const passwordHash = await hashPassword(plaintextPassword);

  const userId = randomUUID();
  const playerId = randomUUID();

  const txn = db.transaction(() => {
    // Create the linked `players` row FIRST — `users.player_id` has a
    // FOREIGN KEY REFERENCES players(id), so it must already exist.
    // display_name defaults to the username for now (no separate profile
    // field in this deliberately-minimal scope).
    db.prepare('INSERT INTO players (id, display_name, is_bot) VALUES (?, ?, 0)').run(playerId, username);
    db.prepare(
      'INSERT INTO users (id, username, password_hash, player_id) VALUES (?, ?, ?, ?)'
    ).run(userId, username, passwordHash, playerId);
  });

  try {
    txn();
  } catch (err) {
    // A UNIQUE constraint race (two concurrent signups for the same
    // username slipping past the SELECT check above) surfaces here as a
    // SQLite constraint error — translate it to the same caller-safe error
    // type rather than leaking a raw SQLITE_CONSTRAINT message.
    const message = err instanceof Error ? err.message : String(err);
    if (message.includes('UNIQUE constraint failed') && message.includes('users')) {
      throw new UsernameTakenError(username);
    }
    throw err;
  }

  const row = db.prepare<[string], UserRow>('SELECT * FROM users WHERE id = ?').get(userId);
  if (!row) throw new Error('Failed to read back created user.');
  return rowToRecord(row);
}

/** Internal-only: fetch the full row including `password_hash`, for login's compare step. Never exported/returned outside this module. */
function getUserRowByUsername(db: ApiDatabase, username: string): UserRow | undefined {
  return db
    .prepare<[string], UserRow>('SELECT * FROM users WHERE username = ? COLLATE NOCASE')
    .get(username);
}

export interface AuthenticateResult {
  readonly ok: boolean;
  readonly user: UserRecord | null;
}

/**
 * Verify a username/password pair. Always resolves (never throws for
 * "wrong credentials") and — critically — always performs a bcrypt
 * compare even when the username doesn't exist, comparing against a fixed
 * dummy hash. Without this, a request for a nonexistent username returns
 * near-instantly while a request for a real username with a wrong
 * password takes ~bcrypt-cost milliseconds — a timing side-channel an
 * attacker can use to enumerate valid usernames even though the error
 * message itself is identical. See `auth.ts`'s login route for the
 * matching generic-error-message half of this defense.
 */
export async function authenticate(db: ApiDatabase, username: string, password: string): Promise<AuthenticateResult> {
  const row = getUserRowByUsername(db, username);

  // Fixed dummy hash (bcrypt hash of an arbitrary constant at cost 12) used
  // only to burn a comparable amount of CPU time when the username doesn't
  // exist, so username existence isn't observable via response latency.
  const DUMMY_HASH = '$2b$12$C6UzMDM.H6dfI/f/IKcEeOQ3xxaMDmn5wAX/YnfHYYIzTGxc6z6vG';

  const hashToCompare = row?.password_hash ?? DUMMY_HASH;
  const matches = await verifyPassword(password, hashToCompare);

  if (!row || !matches) {
    return { ok: false, user: null };
  }

  return { ok: true, user: rowToRecord(row) };
}

export function getUserById(db: ApiDatabase, userId: string): UserRecord | null {
  const row = db.prepare<[string], UserRow>('SELECT * FROM users WHERE id = ?').get(userId);
  return row ? rowToRecord(row) : null;
}
