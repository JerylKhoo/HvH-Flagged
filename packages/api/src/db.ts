/**
 * SQLite persistence (§3, §4, §7.5). Single-file DB, zero ops — the
 * `packages/api` process is the ONLY thing that opens this file for
 * writes; the realtime server (`packages/server`) never touches the DB
 * directly (§4) — it reports match results to `api` over HTTP instead.
 *
 * Schema:
 *  - `players`  — one row per registered player (human or bot-ghost).
 *  - `cheats`   — submitted cheat scripts, owned by a player.
 *  - `matches`  — one row per adjudicated match (ranked ladder or live
 *    1v1), carrying `detector_version` so ratings stay comparable within
 *    a detector season (§7.5, §8).
 *  - `ratings`  — one row per player: Glicko-2 `rating`/`rd`/`volatility`
 *    plus `games_played`.
 *  - `users`    — username/password login (Task #18). One-to-one with
 *    `players` via `player_id`: signup creates both a `users` row (the
 *    credential) and a `players` row (the identity that ratings/cheats/
 *    matches already key off of), so an authenticated account is just a
 *    real human sitting behind an existing `players.id` — no parallel
 *    identity system. `username` is unique case-insensitively (`COLLATE
 *    NOCASE` on the column + its unique index) so `Alice` and `alice`
 *    can't both register. `password_hash` is a bcrypt hash — never a
 *    plaintext password, never logged, never returned in a response.
 *  - `match_reviews` — community match review (Task #28, §8's continuous-
 *    learning input): one row per (reviewer, matchId, subjectPlayerId)
 *    verdict ('cheat' | 'honest'). The UNIQUE constraint on
 *    (match_id, subject_player_id, reviewer_player_id) is the actual
 *    enforcement of "one review per reviewer per match-player" — not just
 *    an application-level check, since two concurrent submits from the same
 *    reviewer must not both land. A derived label (>= 3 reviews AND
 *    unanimous, see `reviews.ts`) is computed on read, never stored as its
 *    own row — recomputing from `match_reviews` means a label can never
 *    drift out of sync with the reviews that produced it.
 *
 * All access goes through parameterized statements — never string-
 * concatenated SQL (hard rule).
 */

import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Default rating for a brand-new player, per Glicko-2 reference (Glickman). */
export const DEFAULT_RATING = 1500;
/** Default rating deviation for a brand-new (fully provisional) player. */
export const DEFAULT_RD = 350;
/** Default volatility for a brand-new player, per the Glicko-2 reference implementation. */
export const DEFAULT_VOLATILITY = 0.06;

/**
 * Resolve a `DATABASE_URL` value of the form `file:./relative/path.sqlite`
 * (see `.env.example`) into a filesystem path `better-sqlite3` accepts.
 * Falls back to an in-memory DB (`:memory:`) when unset, so tests and
 * ad-hoc scripts never require an env var to run.
 */
export function resolveDatabasePath(databaseUrl: string | undefined): string {
  if (!databaseUrl || databaseUrl.trim() === '') return ':memory:';
  if (databaseUrl === ':memory:') return databaseUrl;
  if (databaseUrl.startsWith('file:')) return databaseUrl.slice('file:'.length);
  return databaseUrl;
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS players (
  id            TEXT PRIMARY KEY,
  display_name  TEXT NOT NULL,
  is_bot        INTEGER NOT NULL DEFAULT 0,
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS cheats (
  id            TEXT PRIMARY KEY,
  player_id     TEXT NOT NULL REFERENCES players(id),
  name          TEXT NOT NULL,
  source        TEXT NOT NULL,
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  is_active     INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS idx_cheats_player ON cheats(player_id);

CREATE TABLE IF NOT EXISTS matches (
  id                TEXT PRIMARY KEY,
  player_a_id       TEXT NOT NULL REFERENCES players(id),
  player_b_id       TEXT NOT NULL REFERENCES players(id),
  cheat_a_id        TEXT REFERENCES cheats(id),
  cheat_b_id        TEXT REFERENCES cheats(id),
  score_a           REAL NOT NULL,
  score_b           REAL NOT NULL,
  flagged_a         INTEGER NOT NULL,
  flagged_b         INTEGER NOT NULL,
  suspicion_a       REAL NOT NULL,
  suspicion_b       REAL NOT NULL,
  outcome_a         REAL NOT NULL,
  outcome_b         REAL NOT NULL,
  detector_version  TEXT NOT NULL,
  source            TEXT NOT NULL,
  created_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_matches_player_a ON matches(player_a_id);
CREATE INDEX IF NOT EXISTS idx_matches_player_b ON matches(player_b_id);
CREATE INDEX IF NOT EXISTS idx_matches_detector_version ON matches(detector_version);

CREATE TABLE IF NOT EXISTS ratings (
  player_id     TEXT PRIMARY KEY REFERENCES players(id),
  rating        REAL NOT NULL DEFAULT ${DEFAULT_RATING},
  rd            REAL NOT NULL DEFAULT ${DEFAULT_RD},
  volatility    REAL NOT NULL DEFAULT ${DEFAULT_VOLATILITY},
  games_played  INTEGER NOT NULL DEFAULT 0,
  updated_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS replay_logs (
  match_id      TEXT NOT NULL,
  player_id     TEXT NOT NULL,
  tick          INTEGER NOT NULL,
  input_json    TEXT NOT NULL,
  PRIMARY KEY (match_id, player_id, tick)
);
CREATE INDEX IF NOT EXISTS idx_replay_logs_match ON replay_logs(match_id);

-- Full 3D replay playback (Task #25) needs the exact starting WorldState
-- a match began from, not just its per-tick input log: tick() is a pure
-- function of (state, inputs), so re-simulating requires the same seed and
-- player order the live match actually started with. Map geometry itself
-- is NOT stored here -- it is reconstructible everywhere via
-- flagged/sim's defaultMapGeometry(), a pure function with no match-
-- specific state, so persisting a copy per match would just be a
-- drift-prone duplicate of that source of truth.
CREATE TABLE IF NOT EXISTS replay_matches (
  match_id           TEXT PRIMARY KEY,
  rng_seed           INTEGER NOT NULL,
  player_order_json  TEXT NOT NULL,
  start_tick         INTEGER NOT NULL DEFAULT 0,
  created_at         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS users (
  id             TEXT PRIMARY KEY,
  username       TEXT NOT NULL COLLATE NOCASE,
  password_hash  TEXT NOT NULL,
  player_id      TEXT NOT NULL UNIQUE REFERENCES players(id),
  created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_username ON users(username COLLATE NOCASE);

-- Community match review (Task #28, spec section 8's continuous-learning
-- input): a reviewer judges ONE side of a match from observed behaviour
-- (never client self-reporting -- see reviews.ts) and casts a cheat/honest
-- verdict for that (match, subject player) pair. verdict is a plain TEXT
-- CHECK column rather than a lookup table -- only two values ever exist,
-- and a CHECK constraint rejects anything else at the DB layer even if a
-- caller somehow bypassed the Zod boundary.
CREATE TABLE IF NOT EXISTS match_reviews (
  id                  TEXT PRIMARY KEY,
  match_id            TEXT NOT NULL,
  subject_player_id   TEXT NOT NULL,
  reviewer_player_id  TEXT NOT NULL REFERENCES players(id),
  verdict             TEXT NOT NULL CHECK (verdict IN ('cheat', 'honest')),
  created_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (match_id, subject_player_id, reviewer_player_id)
);
CREATE INDEX IF NOT EXISTS idx_match_reviews_subject ON match_reviews(match_id, subject_player_id);

-- Opaque handle issued by GET /reviews/queue and consumed by POST /reviews
-- (reviews.ts). The reviewer's client only ever sees the token id (a
-- random UUID) -- never match_id/subject_player_id directly -- so the real
-- identity of what they are reviewing never appears in a request/response
-- the browser can inspect. A token is single-use (deleted on submit, see
-- reviews.ts) and bound to the reviewer who requested it, so a token
-- cannot be replayed by a different reviewer or submitted twice.
CREATE TABLE IF NOT EXISTS review_tokens (
  id                  TEXT PRIMARY KEY,
  match_id            TEXT NOT NULL,
  subject_player_id   TEXT NOT NULL,
  reviewer_player_id  TEXT NOT NULL REFERENCES players(id),
  created_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
`;

export type ApiDatabase = Database.Database;

/** Open (creating if needed) the SQLite DB at `databaseUrl` and apply the schema. */
export function openDatabase(databaseUrl: string | undefined): ApiDatabase {
  const path = resolveDatabasePath(databaseUrl);
  if (path !== ':memory:') {
    mkdirSync(dirname(path), { recursive: true });
  }
  const db = new Database(path);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.exec(SCHEMA_SQL);
  return db;
}

/** Resolve the on-disk DB path from `import.meta.url`-relative defaults, for CLI/dev usage. */
export function defaultDbDirFromModule(moduleUrl: string): string {
  return dirname(fileURLToPath(moduleUrl));
}
