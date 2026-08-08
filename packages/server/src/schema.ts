/**
 * Colyseus network-sync schema (§4, §7) — mirrors `WorldState` from
 * `@flagged/sim` as `@colyseus/schema` classes so Colyseus can compute and
 * broadcast binary state diffs each tick.
 *
 * VERSION PIN DECISION (binding for all agents touching `server`/`client`
 * netcode): this repo pins `colyseus@0.16.5` + `@colyseus/schema@3.0.76` +
 * `@colyseus/ws-transport@0.16.5` + `colyseus.js@0.16.22` on the client —
 * verify with `npm ls @colyseus/schema`, which must dedupe to a single
 * version. Do not upgrade `colyseus`/`@colyseus/schema`/`colyseus.js`
 * independently of each other — check all three peer ranges together
 * first (see `RUNNING.md`).
 *
 * DECORATOR-FREE BY DESIGN (task #14 fix): fields are declared via
 * `defineTypes()` rather than `@type()` property decorators. Functionally
 * identical — `defineTypes()` calls the exact same internal `type()`
 * annotator `@type()` calls, just imperatively instead of via a decorator
 * — but it removes this package's dependency on TypeScript's legacy
 * `experimentalDecorators` transform entirely. That transform is emitted
 * correctly by `tsc` but was NOT reliably emitted by `tsx`/esbuild in ESM
 * mode on at least one previously-observed toolchain combination (esbuild
 * decorator-legacy-mode detection for `.ts` files loaded via the Node ESM
 * loader has historically been version-sensitive), which crashed
 * `npm run dev` with `TypeError: Cannot read properties of undefined
 * (reading 'constructor')` even though `tsc -b` + `node dist/index.js`
 * always worked. Going decorator-free makes the dev loop and the
 * production build go through the exact same code path for THIS
 * failure mode — no `experimentalDecorators` transform is emitted by
 * either tool anymore, so there is nothing left for them to disagree on.
 *
 * `useDefineForClassFields: false` MUST stay set in
 * `packages/server/tsconfig.json` regardless of the above — this is a
 * separate, still-required reason, not a decorator leftover. `defineTypes()`
 * installs a getter/setter pair on the CLASS PROTOTYPE for each field.
 * Real ES2022 class fields (`useDefineForClassFields: true`, the modern
 * default for `target: ES2022`) initialize each field with
 * `Object.defineProperty` directly on the INSTANCE inside the constructor,
 * which silently shadows that prototype accessor on every `new X()` —
 * Colyseus's change-tracking then never fires and the encoder crashes with
 * `Cannot read properties of undefined (reading 'Symbol(Symbol.metadata)')`
 * the first time it tries to serialize a nested schema field. With
 * `useDefineForClassFields: false`, `tsc` compiles `x: number = 0;` into a
 * plain constructor-body assignment (`this.x = 0`), which goes THROUGH the
 * prototype setter instead of replacing it — required for `defineTypes()`
 * to work at all, decorators or not. Do not add new `@type()` usages in
 * this package; use `defineTypes()` for any new schema class.
 *
 * This file is NOT the authoritative state itself — `ArenaRoom` (Wave 2a)
 * runs the real `tick()` from `@flagged/sim` against plain `WorldState`
 * objects, then copies the result into these schema instances for
 * network sync. Keeping the two separate means `@flagged/sim` never
 * depends on Colyseus (it must stay camera/network/DOM free, §2/§4) and
 * schema classes never leak into deterministic sim logic.
 *
 * Colyseus schema classes are inherently mutable (that's how it detects
 * and encodes diffs) — that mutability is intentionally confined to this
 * file. Nothing in `@flagged/sim` or `@flagged/sdk` may depend on it.
 */

import { Schema, defineTypes, MapSchema, ArraySchema } from '@colyseus/schema';

/** Networked 3D vector. Mirrors `Vec3` from `@flagged/sim`. */
export class Vec3Schema extends Schema {
  x: number = 0;
  y: number = 0;
  z: number = 0;
}
defineTypes(Vec3Schema, {
  x: 'number',
  y: 'number',
  z: 'number'
});

/** Networked AABB wall. Mirrors `AABB` from `@flagged/sim`. */
export class AABBSchema extends Schema {
  min: Vec3Schema = new Vec3Schema();
  max: Vec3Schema = new Vec3Schema();
}
defineTypes(AABBSchema, {
  min: Vec3Schema,
  max: Vec3Schema
});

/** Networked map geometry. Mirrors `MapGeometry` from `@flagged/sim`. Sent once at match start; static thereafter. */
export class MapGeometrySchema extends Schema {
  walls = new ArraySchema<AABBSchema>();
}
defineTypes(MapGeometrySchema, {
  walls: [AABBSchema]
});

/**
 * Networked player state. Mirrors `PlayerState` from `@flagged/sim`.
 *
 * NOTE: this schema intentionally carries the FULL authoritative
 * `PlayerState` for both players — Colyseus state sync has no per-client
 * field masking built in for this shape by default (schema v4's `@filter`/
 * views can add that later). The view-gate (`viewFor`, §5) is enforced by
 * what the CLIENT chooses to render/use, not by what's on the wire.
 * `packages/server/src/ArenaRoom.ts` (Wave 2a) MUST additionally send
 * each client its own `PlayerView` (LOS-gated) as a separate out-of-band
 * message for anything that must not leak enemy state client-side (e.g.
 * driving the honest renderer / feeding the SDK's `view` argument) — do
 * not render directly from this schema's enemy fields. This is the
 * resolution Wave 2a must follow; flagged here so it isn't rediscovered
 * as a surprise.
 */
export class PlayerStateSchema extends Schema {
  id: string = '';
  pos: Vec3Schema = new Vec3Schema();
  yaw: number = 0;
  pitch: number = 0;
  vel: Vec3Schema = new Vec3Schema();
  health: number = 100;
  weapon: string = 'rifle';
  lastFireTick: number = -1;
  /** Ammo model (§5 user-confirmed spec) — mirrors `PlayerState.ammoInMag`/`ammoReserve`/`reloadEndTick` from `@flagged/sim`. */
  ammoInMag: number = 0;
  ammoReserve: number = 0;
  reloadEndTick: number = -1;
}
defineTypes(PlayerStateSchema, {
  id: 'string',
  pos: Vec3Schema,
  yaw: 'number',
  pitch: 'number',
  vel: Vec3Schema,
  health: 'number',
  weapon: 'string',
  lastFireTick: 'number',
  ammoInMag: 'number',
  ammoReserve: 'number',
  reloadEndTick: 'number'
});

/**
 * Networked round-result entry. Mirrors `RoundResult` from `@flagged/sim`.
 * `winner` is `''` (empty string) for a draw — Colyseus schema primitives
 * have no native null/undefined type, so this is the wire-level sentinel
 * for `RoundResult.winner === null`; `ArenaRoom.ts`'s sync code is the only
 * place that performs this translation, and `net.ts` (client) reverses it.
 */
export class RoundResultSchema extends Schema {
  round: number = 0;
  winner: string = '';
  endTick: number = -1;
}
defineTypes(RoundResultSchema, {
  round: 'number',
  winner: 'string',
  endTick: 'number'
});

/**
 * Root networked room state. Mirrors `WorldState` from `@flagged/sim`.
 * One instance per `ArenaRoom` (§4).
 *
 * `scores`/`kills`/`deaths`/`suspicion` are keyed by playerId via
 * `MapSchema<number>` (mirrors `WorldState.scores`/`kills`/`deaths`:
 * `ScoreState` = `Record<PlayerId, number>`).
 */
export class ArenaRoomState extends Schema {
  tick: number = 0;
  players = new MapSchema<PlayerStateSchema>();
  /** Fixed two-entry order, mirrors `WorldState.playerOrder`. */
  playerOrder = new ArraySchema<string>();
  map: MapGeometrySchema = new MapGeometrySchema();
  /** Mirrors `MatchStatus` from `@flagged/sim`: 'warmup' | 'countdown' | 'active' | 'roundOver' | 'roundBreak' | 'matchOver'. */
  status: string = 'warmup';
  /** Per-player ROUND WINS (first to `SIM_CONSTANTS.ROUND_WINS_TO_WIN_MATCH` takes the match). Mirrors `WorldState.scores`. */
  scores = new MapSchema<number>();
  /** Per-player total kill count this match (Task #21 — client Tab scoreboard). Mirrors `WorldState.kills`. */
  kills = new MapSchema<number>();
  /** Per-player total death count this match (Task #21 — client Tab scoreboard). Mirrors `WorldState.deaths`. */
  deaths = new MapSchema<number>();
  /** 1-indexed current round number. Mirrors `WorldState.round`. */
  round: number = 1;
  /** Tick the CURRENT timed phase (countdown/round-timer/round-break) ends on, or -1 if the current status has no timer. Mirrors `WorldState.phaseEndTick`. The client renders any countdown/timer purely from this — never its own wall-clock timer, or two clients would drift. */
  phaseEndTick: number = -1;
  /** Completed rounds so far, oldest first. Mirrors `WorldState.roundHistory`. */
  roundHistory = new ArraySchema<RoundResultSchema>();
  /** Match winner once `status === 'matchOver'`, else `''` (see `RoundResultSchema`'s docblock for the null-vs-empty-string wire convention). Mirrors `WorldState.matchWinner`. */
  matchWinner: string = '';
  /**
   * Current suspicion score per player (§9 "Gauges" — live detector
   * output). Populated by `server/detector.ts` (Wave 4b); zeroed until
   * then.
   */
  suspicion = new MapSchema<number>();
  /**
   * Per-player DISPLAY NAME, keyed by playerId (Task #23 — Tab scoreboard
   * usernames). Populated in `ArenaRoom.onJoin` from the client-supplied
   * `username` join option, after passing it through
   * `displayName.ts`'s `sanitizeDisplayName` — this map NEVER carries raw,
   * unvalidated client text. A player with no valid name (missing option,
   * spectator/bot/legacy client) gets `displayName.ts`'s
   * `fallbackDisplayName(sessionId)` instead, so this map is always safe to
   * render directly with no further null-checking at the call site.
   */
  usernames = new MapSchema<string>();
}
defineTypes(ArenaRoomState, {
  tick: 'number',
  players: { map: PlayerStateSchema },
  playerOrder: ['string'],
  map: MapGeometrySchema,
  status: 'string',
  scores: { map: 'number' },
  kills: { map: 'number' },
  deaths: { map: 'number' },
  round: 'number',
  phaseEndTick: 'number',
  roundHistory: [RoundResultSchema],
  matchWinner: 'string',
  suspicion: { map: 'number' },
  usernames: { map: 'string' }
});
