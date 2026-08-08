/**
 * Zod schemas validating every request body/param at the HTTP boundary
 * (hard rule: never trust request bodies). Each route handler parses with
 * one of these before touching the DB or business logic; a failed parse
 * short-circuits with a 400 and a caller-safe message (never the raw Zod
 * internals, which can leak schema shape).
 */

import { z } from 'zod';

/** Player/cheat ids: non-empty, bounded length, restricted charset — good enough to keep out injection-shaped junk before it ever reaches a parameterized query. */
const idSchema = z.string().trim().min(1).max(128);

export const registerPlayerSchema = z.object({
  id: idSchema,
  displayName: z.string().trim().min(1).max(64),
  isBot: z.boolean().optional().default(false)
});
export type RegisterPlayerInput = z.infer<typeof registerPlayerSchema>;

export const submitCheatSchema = z.object({
  playerId: idSchema,
  name: z.string().trim().min(1).max(128),
  source: z.string().min(1).max(50_000)
});
export type SubmitCheatInput = z.infer<typeof submitCheatSchema>;

export const cheatIdParamSchema = z.object({
  cheatId: idSchema
});

export const playerIdParamSchema = z.object({
  playerId: idSchema
});

export const leaderboardQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).optional().default(50),
  offset: z.coerce.number().int().min(0).optional().default(0)
});
export type LeaderboardQuery = z.infer<typeof leaderboardQuerySchema>;

export const runLadderQuerySchema = z.object({
  maxMatches: z.coerce.number().int().min(1).max(500).optional().default(20)
});
export type RunLadderQuery = z.infer<typeof runLadderQuerySchema>;

const playerInputSchema = z.object({
  tick: z.number().int().min(0),
  move: z.object({ x: z.number(), z: z.number() }),
  yaw: z.number(),
  pitch: z.number(),
  fire: z.boolean()
});

export const appendReplaySchema = z.object({
  matchId: idSchema,
  playerId: idSchema,
  inputs: z.array(playerInputSchema).min(1).max(100_000)
});
export type AppendReplayInput = z.infer<typeof appendReplaySchema>;

export const matchIdParamSchema = z.object({
  matchId: idSchema
});

/**
 * The exact starting `WorldState` a match's replay must be re-simulated
 * from (Task #25 — full 3D playback via `@flagged/sim`'s `tick()`). Map
 * geometry is deliberately NOT part of this payload — see `db.ts`'s
 * `replay_matches` table comment for why it is reconstructed via
 * `defaultMapGeometry()` instead of persisted. `rngSeed` is bounded to a
 * 32-bit unsigned int (mulberry32's own state width, `SIM_CONSTANTS.
 * RNG_STATE_BITS`), matching `RngState.seed`'s contract in `@flagged/sim`.
 * `startTick` is the tick count `ArenaRoom`'s world was already at when the
 * replay recorder started (non-zero when one player was alone in "solo
 * warmup" for a few ticks before the second player joined) — the client
 * seeds its reconstructed `WorldState.tick` with this so the recorded
 * input log's own `tick` numbers (which are absolute, not relative to
 * match start) line up with `tick()`'s `nextTick = state.tick + 1` calls.
 */
export const saveReplayInitialStateSchema = z.object({
  matchId: idSchema,
  rngSeed: z.number().int().min(0).max(0xffffffff),
  playerOrder: z.tuple([idSchema, idSchema]),
  startTick: z.number().int().min(0)
});
export type SaveReplayInitialStateInput = z.infer<typeof saveReplayInitialStateSchema>;

/** Prompt-authored cheat generation (§9, §6.4): a bounded natural-language description, fed to the LLM alongside the SDK's `.d.ts` as grounding context. */
export const generateCheatSchema = z.object({
  prompt: z.string().trim().min(1).max(2000)
});
export type GenerateCheatInput = z.infer<typeof generateCheatSchema>;

// ---------------------------------------------------------------------------
// User accounts (Task #18) — username + password only, no email/profile.
// ---------------------------------------------------------------------------

/**
 * Username charset restricted to alphanumerics/underscore/hyphen so it's
 * safe to use as a display name and as the seed for the linked `players.id`
 * without extra escaping. Case-insensitive uniqueness is enforced at the DB
 * layer (`users.username` is `COLLATE NOCASE`); this schema only bounds
 * shape/length.
 */
const usernameSchema = z
  .string()
  .trim()
  .min(3, 'Username must be at least 3 characters.')
  .max(32, 'Username must be at most 32 characters.')
  .regex(/^[a-zA-Z0-9_-]+$/, 'Username may only contain letters, numbers, "_" and "-".');

/**
 * Password length bounds only — never a composition rule (no forced
 * mixed-case/digit/symbol), per current guidance (NIST 800-63B): length is
 * the dominant strength factor, and composition rules push users toward
 * predictable patterns. bcrypt's own input is capped at 72 bytes; anything
 * longer is silently truncated by most bcrypt implementations, so an upper
 * bound is also a correctness guard, not just a DoS guard against hashing
 * huge inputs.
 */
const passwordSchema = z
  .string()
  .min(8, 'Password must be at least 8 characters.')
  .max(72, 'Password must be at most 72 characters.');

export const signupSchema = z.object({
  username: usernameSchema,
  password: passwordSchema
});
export type SignupInput = z.infer<typeof signupSchema>;

export const loginSchema = z.object({
  username: z.string().trim().min(1).max(256),
  password: z.string().min(1).max(256)
});
export type LoginInput = z.infer<typeof loginSchema>;

// ---------------------------------------------------------------------------
// Community match review (Task #28, §8's continuous-learning input).
// ---------------------------------------------------------------------------

/** A review verdict: exactly two values, matching `match_reviews.verdict`'s CHECK constraint (`db.ts`). */
export const reviewVerdictSchema = z.enum(['cheat', 'honest']);
export type ReviewVerdict = z.infer<typeof reviewVerdictSchema>;

/**
 * `POST /reviews` body. `reviewToken` (not `matchId`/`subjectPlayerId`
 * directly) is the opaque, server-issued handle returned by
 * `GET /reviews/queue` — see `reviews.ts`'s file header for why the
 * reviewer never receives the real match/player ids on the wire.
 */
export const submitReviewSchema = z.object({
  reviewToken: idSchema,
  verdict: reviewVerdictSchema
});
export type SubmitReviewInput = z.infer<typeof submitReviewSchema>;

export const reviewTokenParamSchema = z.object({
  reviewToken: idSchema
});
