/**
 * FLAGGED — authoritative simulation types (`packages/sim`).
 *
 * This file is the integration surface for the entire project. Every other
 * package (`sdk`, `server`, `client`, `api`) imports shapes from here (via
 * `@flagged/sim`) rather than redeclaring them.
 *
 * HARD RULES (see FLAGGED_BUILD_SPEC.md §2, §4, §5):
 *  - This package must never import client, server, Babylon, or DOM types.
 *    Pure math, headless, deterministic.
 *  - No type here may reference a camera. The camera is a rendering-only
 *    concern that lives entirely in `packages/client/src/game/cameras/`.
 *  - The simulation is server-authoritative: `PlayerInput` carries *intent*
 *    only (desired move/aim/fire). Nothing in it asserts an outcome (a hit,
 *    a kill, a position). Outcomes are only ever produced by `tick()`.
 *  - All randomness flows through the seeded RNG carried in `WorldState`.
 *    Never `Math.random()` anywhere in sim.
 */

// ---------------------------------------------------------------------------
// §5 — Core math primitives
// ---------------------------------------------------------------------------

/** A point or vector in 3D space. x/z are the ground plane; y is up. */
export interface Vec3 {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

/**
 * Axis-aligned bounding box. Used for wall/cover geometry (§5) and as the
 * broad-phase primitive for `raycast.ts` (ray vs AABB, slab method).
 */
export interface AABB {
  readonly min: Vec3;
  readonly max: Vec3;
}

// ---------------------------------------------------------------------------
// §5 — Player input (intent only — never an outcome)
// ---------------------------------------------------------------------------

/**
 * Per-tick input a client may send. This is the ENTIRE authoritative input
 * surface — the server validates and clamps every field (speed, fire rate,
 * pitch limits) and never trusts magnitudes. A cheat script (via the SDK's
 * `act`/`human`) may only ever shape the values that get packed into this
 * shape before it leaves the client; it can never inject a result directly.
 *
 * Field shape is fixed by spec §5 — do not add fields without updating the
 * spec, since server validation and the detector both key off this exact
 * surface.
 */
export interface PlayerInput {
  /** The tick this input is intended for (client-stamped, server-validated). */
  readonly tick: number;
  /** Normalized ground-plane move intent. Server clamps to max speed. */
  readonly move: { readonly x: number; readonly z: number };
  /** Desired look yaw, radians. Server clamps to valid range (wraps ±π). */
  readonly yaw: number;
  /** Desired look pitch, radians. Server clamps to PITCH_LIMIT_RAD. */
  readonly pitch: number;
  /** Whether the player is requesting to fire this tick. Server rejects a fire request against an empty magazine (§5 ammo model) — an empty mag blocks firing regardless of what a client claims. */
  readonly fire: boolean;
  /**
   * Whether the player is requesting a manual reload this tick (bound to
   * "R" client-side). A request while already reloading, with a full
   * magazine, or with no reserve ammo is simply ignored server-side — never
   * an error, just a no-op (§5 ammo model). Optional (defaults to `false`
   * wherever omitted, see `sim`'s `sanitizeInput`) so this addition doesn't
   * force every existing `PlayerInput` literal across the repo to be
   * touched just to keep compiling.
   */
  readonly reload?: boolean;
  /**
   * Jump intent. Optional so every existing `PlayerInput` literal stays
   * valid. The server only honours it while the player is grounded, so a
   * client asserting `jump: true` every tick cannot fly (§5).
   */
  readonly jump?: boolean;
}

// ---------------------------------------------------------------------------
// §5 — Player state (authoritative — server knows all of it)
// ---------------------------------------------------------------------------

/** Identifies one of the (exactly two, v1) players in a match. */
export type PlayerId = string;

/** The set of weapons a player may be carrying. v1 ships exactly one. */
export type WeaponId = 'rifle';

/**
 * Full authoritative state of one player, as known by the server. This is
 * the "ground truth" that `mem.*` reads bypass the view gate to access —
 * never expose this shape directly to an honest client; see `PlayerView`.
 */
export interface PlayerState {
  readonly id: PlayerId;
  readonly pos: Vec3;
  /** Look yaw, radians. */
  readonly yaw: number;
  /** Look pitch, radians, clamped to PITCH_LIMIT_RAD. */
  readonly pitch: number;
  readonly vel: Vec3;
  /** 0..MAX_HEALTH. 0 = dead. */
  readonly health: number;
  readonly weapon: WeaponId;
  /** Tick index of this player's most recent fire, or -1 if they haven't fired yet. */
  readonly lastFireTick: number;
  /**
   * Rounds currently chambered in the active magazine, 0..MAG_SIZE (§5 ammo
   * model: "24 rounds per magazine, 3 magazines"). An empty magazine
   * (`ammoInMag === 0`) blocks firing server-side regardless of what a
   * client claims — see `tick.ts`'s fire-resolution pass.
   */
  readonly ammoInMag: number;
  /** Rounds held in reserve (not chambered), 0..RESERVE_AMMO_MAX. Refills `ammoInMag` on a completed reload. */
  readonly ammoReserve: number;
  /**
   * The tick a currently in-progress reload will complete on, or -1 if not
   * reloading. Manual reload only (bound to "R"), ~`RELOAD_DURATION_TICKS`
   * long; firing is blocked while a reload is in progress (§5 ammo model).
   */
  readonly reloadEndTick: number;
}

// ---------------------------------------------------------------------------
// §5 — Map geometry
// ---------------------------------------------------------------------------

/**
 * Static arena geometry: a set of AABB walls. Small arena (a few rooms +
 * sightlines) per spec. Geometry is immutable for the lifetime of a match.
 */
export interface MapGeometry {
  readonly walls: readonly AABB[];
}

// ---------------------------------------------------------------------------
// §5 — Seeded RNG state
// ---------------------------------------------------------------------------

/**
 * Serializable state for the seeded PRNG (mulberry32 or similar, see
 * `rng.ts`). Carried inside `WorldState` so `tick()` stays pure: the same
 * `(state, inputs)` pair always produces the same next state, including
 * whatever randomness spread/etc. consumed.
 */
export interface RngState {
  /** Current 32-bit generator state. */
  readonly seed: number;
}

// ---------------------------------------------------------------------------
// §5 — Match status
// ---------------------------------------------------------------------------

/**
 * Match/round lifecycle (user-confirmed spec, Task #21 — "first to 12 round
 * wins" multi-round match):
 *  - `warmup`      — waiting for both players to join. No timer.
 *  - `countdown`   — 5s freeze BEFORE a round starts. Players frozen, inputs
 *                    ignored server-side (not just hidden client-side).
 *                    Auto-advances to `active` when `phaseEndTick` is reached.
 *  - `active`      — round in progress. Ends on a kill (killer scores) OR on
 *                    the round timer expiring (draw — nobody scores).
 *  - `roundOver`   — exactly the ONE tick a round ends on (kill or timer
 *                    expiry). Transient: `roundHistory` gains an entry and
 *                    `scores`/`kills`/`deaths` are updated on this same
 *                    transition. The very next `tick()` call resolves this
 *                    into either `roundBreak` (match continues) or
 *                    `matchOver` (a player just reached
 *                    `SIM_CONSTANTS.ROUND_WINS_TO_WIN_MATCH`).
 *  - `roundBreak`  — 5s freeze AFTER a round ends, before the next
 *                    `countdown` begins. This is when the client plays its
 *                    death/fade sequence. Players are respawned (fresh
 *                    random positions + full health/ammo) at the moment
 *                    this phase is entered, so they're ready the instant
 *                    `active` begins — the freeze covers the client's
 *                    presentation, not server-side setup latency.
 *  - `matchOver`   — terminal. Either a player reached
 *                    `SIM_CONSTANTS.ROUND_WINS_TO_WIN_MATCH` round wins, or
 *                    a detector flag ended the match immediately (§7.5 hard
 *                    loss for the flagged player, regardless of score) —
 *                    the latter is applied by `packages/server` (the
 *                    detector lives outside `sim`), never by `tick()`
 *                    itself.
 */
export type MatchStatus = 'warmup' | 'countdown' | 'active' | 'roundOver' | 'roundBreak' | 'matchOver';

/** Per-player integer bookkeeping for the current match (round wins, kills, deaths — all the same shape). */
export interface ScoreState {
  readonly [playerId: string]: number;
}

/**
 * One completed round's outcome, appended to `WorldState.roundHistory` the
 * tick a round ends. `winner` is `null` for a draw (round timer expired
 * with neither player dying) — never a sentinel string, so a consumer can't
 * mistake a draw for an unresolved round.
 */
export interface RoundResult {
  /** 1-indexed round number this result is for. */
  readonly round: number;
  /** The killer, or `null` if the round ended in a timer-expiry draw. */
  readonly winner: PlayerId | null;
  /** The tick this round ended on (the `roundOver` tick). */
  readonly endTick: number;
}

// ---------------------------------------------------------------------------
// §5 — World state (the full authoritative snapshot)
// ---------------------------------------------------------------------------

/**
 * The complete authoritative state of a match at a given tick. The server
 * is the sole owner/mutator (via `tick()`, which never mutates in place —
 * it returns a new `WorldState`). Exactly two players for v1 (§7 — 1v1
 * only).
 */
export interface WorldState {
  /** Current tick counter. Increments by exactly 1 per `tick()` call. */
  readonly tick: number;
  /** Exactly two players, keyed by id, for v1 (§7). */
  readonly players: Readonly<Record<PlayerId, PlayerState>>;
  /** Fixed order of the two player ids, for iteration/indexing convenience. */
  readonly playerOrder: readonly [PlayerId, PlayerId];
  readonly map: MapGeometry;
  readonly rng: RngState;
  readonly status: MatchStatus;
  /** Per-player ROUND WINS for the current match (first to `SIM_CONSTANTS.ROUND_WINS_TO_WIN_MATCH` wins). Unchanged field name/shape from v1 — a round win is still recorded here on a kill, now simply capped and multi-round. */
  readonly scores: ScoreState;
  /** Per-player total kill count for the current match (Task #21 — client Tab scoreboard). Distinct from `scores`: a round can end in a draw (timer expiry) with no kill, so `kills` and `scores` can diverge from a round that never resolves with a death on either side... in practice they track together since every non-draw round has exactly one kill, but are kept as separate fields per the explicit spec requirement and so a future mode (e.g. multi-kill rounds) doesn't have to overload round-win semantics. */
  readonly kills: ScoreState;
  /** Per-player total death count for the current match (Task #21 — client Tab scoreboard). */
  readonly deaths: ScoreState;
  /** 1-indexed current round number. Starts at 1 once the match leaves `warmup`. */
  readonly round: number;
  /**
   * The tick at which the CURRENT timed phase (`countdown`, `active`'s
   * round timer, or `roundBreak`) automatically resolves. `-1` when the
   * current `status` has no timer (`warmup`, the transient `roundOver`,
   * `matchOver`). Exposed so a client can render a countdown/timer purely
   * from synced state — it must never invent its own timer, or two clients
   * would drift (Task #21 hard rule).
   */
  readonly phaseEndTick: number;
  /** Completed rounds so far, oldest first (Task #21 — client Tab scoreboard round history). */
  readonly roundHistory: readonly RoundResult[];
  /** The match winner once `status === 'matchOver'`, else `null`. Set either by reaching `SIM_CONSTANTS.ROUND_WINS_TO_WIN_MATCH` round wins (inside `tick()`) or by a detector flag (set externally by `packages/server`, §7.5). */
  readonly matchWinner: PlayerId | null;
}

// ---------------------------------------------------------------------------
// §5 — The view gate: honest, LOS-gated subset of state
// ---------------------------------------------------------------------------

/**
 * What an honest client is entitled to know about ONE enemy: only the
 * fields needed to render/aim at them, and ONLY present in the result at
 * all when that enemy is currently in the viewer's line of sight.
 *
 * CRITICAL (spec §2, §5, §9): absence of LOS must be structural, not a
 * flag. Do not add a `visible: boolean` field here — an occluded enemy
 * must simply not appear in `PlayerView.visibleEnemies`. A cheat reading
 * `mem.entities()` bypasses this entirely and always gets every player's
 * full `PlayerState` regardless of LOS.
 */
export interface EnemyView {
  readonly id: PlayerId;
  readonly pos: Vec3;
  readonly yaw: number;
  readonly pitch: number;
  readonly health: number;
  readonly weapon: WeaponId;
}

/**
 * Everything about YOUR OWN player that an honest client is entitled to —
 * this is just the full `PlayerState`, since the view gate only restricts
 * knowledge of *enemies*, never of yourself.
 */
export type SelfView = PlayerState;

/**
 * The honest, LOS-gated subset of `WorldState` returned by `viewFor(state,
 * playerId)`. This is what the honest client renders from. `mem.*` SDK
 * reads bypass this gate entirely and read full `WorldState`/`PlayerState`
 * instead — that bypass is the sanctioned premise of cheating (§5, §6.1).
 *
 * `visibleEnemies` contains an entry for an enemy ONLY when
 * `los(self.eyePos, enemy.pos, map)` succeeds this tick. An occluded enemy
 * is simply absent from the array — never present with a "hidden" flag.
 */
export interface PlayerView {
  readonly tick: number;
  readonly self: SelfView;
  readonly visibleEnemies: readonly EnemyView[];
  readonly map: MapGeometry;
  readonly status: MatchStatus;
  readonly scores: ScoreState;
}

// ---------------------------------------------------------------------------
// §5/§8 — Per-tick events (what server/detector/renderer consume)
// ---------------------------------------------------------------------------

/**
 * Emitted whenever a player's input requests fire and the fire-rate clamp
 * allows it to go through. One `FireEvent` per accepted shot — a fire
 * request that's rejected by the rate clamp produces no event.
 *
 * The detector windows over these (§8): fire-interval variance, reaction
 * latency (visible → fire), accuracy under recent fire-rate/movement, etc.
 */
export interface FireEvent {
  readonly kind: 'fire';
  readonly tick: number;
  readonly shooter: PlayerId;
  /** The shooter's weapon at the moment of firing. */
  readonly weapon: WeaponId;
  /** Shooter's eye position at fire time — origin of the hitscan ray. */
  readonly origin: Vec3;
  /** Shooter's aim direction at fire time (post spread-cone perturbation). */
  readonly direction: Vec3;
  /** Half-angle (radians) of the spread cone applied this shot. */
  readonly spreadAngleRad: number;
}

/**
 * Emitted for the resolved outcome of a hitscan shot — always paired 1:1
 * with the `FireEvent` that caused it (same `tick`, same `shooter`).
 * Carries exactly the fields the detector needs per §8, notably whether
 * the target was occluded from the shooter's eye at the moment of firing
 * (the "aim-onset while target is occluded" wallhack tell — computed
 * against full authoritative state, independent of what the shooter's own
 * `PlayerView` showed them).
 */
export interface HitEvent {
  readonly kind: 'hit';
  readonly tick: number;
  readonly shooter: PlayerId;
  /** The other player, whether or not the shot actually landed on them. */
  readonly target: PlayerId;
  readonly didHit: boolean;
  /** Distance from shooter's eye to target at fire time. */
  readonly distance: number;
  /**
   * Whether the target was NOT in the shooter's line of sight at the
   * instant of firing, per the authoritative `los()` check (not the
   * shooter's own view — this is measured against ground truth so it can
   * catch aiming/firing at a target the shooter's honest client could not
   * have rendered).
   */
  readonly targetOccluded: boolean;
  /** Damage applied to `target`, 0 if `didHit` is false. */
  readonly damage: number;
}

/**
 * Emitted when a `HitEvent`'s damage brings a player's health to 0.
 * Kept distinct from `HitEvent` so consumers that only care about round
 * outcomes don't have to re-derive "was this the killing blow" themselves.
 */
export interface KillEvent {
  readonly kind: 'kill';
  readonly tick: number;
  readonly killer: PlayerId;
  readonly victim: PlayerId;
}

export type TickEvent = FireEvent | HitEvent | KillEvent;

// ---------------------------------------------------------------------------
// §5 — tick() result
// ---------------------------------------------------------------------------

/**
 * The return shape of `tick(state, inputs)`: the new authoritative state
 * plus every event produced while advancing exactly one tick. `tick()`
 * never mutates its `state` argument — `nextState` is always a new object
 * (see `tick.ts`, implemented in Wave 1).
 */
export interface TickResult {
  readonly nextState: WorldState;
  readonly events: readonly TickEvent[];
}

// ---------------------------------------------------------------------------
// §5 — Line of sight result (shared by los.ts, combat.ts, mem.visible)
// ---------------------------------------------------------------------------

/**
 * Result of a line-of-sight query from one point toward another against
 * map geometry. `clear` is the honest LOS boolean; `hitWall` (when present)
 * identifies which wall occluded the ray, useful for debugging/ESP.
 */
export interface LosResult {
  readonly clear: boolean;
  readonly hitWall: AABB | null;
}

// ---------------------------------------------------------------------------
// §5 — Raycast result (ray vs AABB, ray vs capsule)
// ---------------------------------------------------------------------------

/** Result of a ray-vs-AABB (slab method) or ray-vs-capsule intersection test. */
export interface RaycastHit {
  readonly hit: boolean;
  /** Distance along the ray to the intersection point, if `hit`. */
  readonly distance: number;
  /** World-space point of intersection, if `hit`. */
  readonly point: Vec3 | null;
}

/** A capsule collider: a vertical line segment (base to base+height*up) with a radius. */
export interface Capsule {
  readonly base: Vec3;
  readonly height: number;
  readonly radius: number;
}

/** A ray: an origin point and a (not necessarily normalized) direction. */
export interface Ray {
  readonly origin: Vec3;
  readonly direction: Vec3;
}

// ---------------------------------------------------------------------------
// §5 — Weapon/tuning constants
// ---------------------------------------------------------------------------

/**
 * All gameplay tuning values live here — nowhere else in `sim` (or any
 * consumer) should hardcode a magic number for speed, fire rate, spread,
 * capsule size, or pitch limits. Server validation, client prediction, and
 * the detector's feature extraction must all read these same constants so
 * they never drift out of sync with each other.
 */
export const SIM_CONSTANTS = {
  /** Fixed simulation tick rate, per spec §5. */
  TICK_RATE_HZ: 30,
  TICK_DT_SECONDS: 1 / 30,

  /** Max ground-plane move speed, units/second. Server clamps `move` intent to this. */
  MAX_MOVE_SPEED: 6,
  /**
   * Upward velocity applied on jump (m/s), and downward acceleration (m/s²).
   * Chosen together for a snappy ~0.66s hop peaking near 1.3m — high enough
   * to clear sightlines over low cover, low enough that it never becomes a
   * movement-tech skill axis the detector would have to model (§12: every
   * extra mechanic is another axis honest behaviour must be modelled on).
   */
  JUMP_VELOCITY: 6.5,
  GRAVITY: 20,

  /** Player capsule dimensions, used for hit detection and movement collision. */
  PLAYER_CAPSULE_RADIUS: 0.4,
  PLAYER_CAPSULE_HEIGHT: 1.8,
  /** Eye height above `pos` (capsule base), used as the ray origin for LOS/fire. */
  EYE_HEIGHT: 1.6,

  /** Look pitch is clamped to +/- this many radians from horizontal (~89 degrees). */
  PITCH_LIMIT_RAD: (89 * Math.PI) / 180,

  /** Player health range. */
  MAX_HEALTH: 100,

  /** Minimum ticks between accepted shots for the rifle (fire-rate clamp). */
  RIFLE_FIRE_INTERVAL_TICKS: 6,
  /** Base damage per landed hit. */
  RIFLE_DAMAGE: 20,
  /** Hitscan max range, units. */
  RIFLE_RANGE: 100,

  /**
   * Ammo model (§5, user-confirmed spec): 24 rounds per magazine, 3
   * magazines total (72 rounds: one chambered + two in reserve).
   */
  MAG_SIZE: 24,
  MAGAZINE_COUNT: 3,
  /** Rounds held in reserve at full ammo — every magazine except the one currently chambered. */
  RESERVE_AMMO_MAX: 24 * (3 - 1),
  /** Manual reload duration, ~1.5s at TICK_RATE_HZ. */
  RELOAD_DURATION_TICKS: Math.round(1.5 * 30),

  /**
   * Spread cone half-angle bounds (radians). Actual half-angle interpolates
   * between these based on recent fire rate and current movement speed —
   * spread's only jobs are to cap honest accuracy naturally and give
   * `act.setRecoilComp` something to erase (§5, §6.2). No per-weapon
   * learnable recoil pattern exists.
   */
  SPREAD_MIN_ANGLE_RAD: (0.2 * Math.PI) / 180,
  SPREAD_MAX_ANGLE_RAD: (4 * Math.PI) / 180,

  /** RNG stream seed byte-width sanity bound (mulberry32 uses 32-bit state). */
  RNG_STATE_BITS: 32,

  /**
   * Multi-round match structure (Task #21, user-confirmed spec): first
   * player to this many ROUND WINS takes the match.
   */
  ROUND_WINS_TO_WIN_MATCH: 5,
  /** Each round is timed: 60 seconds at TICK_RATE_HZ. Expiry with nobody dead is a draw — neither player scores. */
  ROUND_DURATION_TICKS: 60 * 30,
  /** 5-second freeze BEFORE each round starts. Players frozen, inputs ignored server-side. */
  PRE_ROUND_COUNTDOWN_TICKS: 5 * 30,
  /** 5-second freeze AFTER a round ends, before the next round's countdown begins — this is when the client plays its death/fade sequence. */
  POST_ROUND_BREAK_TICKS: 5 * 30,
  /**
   * Spawn selection (Task #21): each player spawns randomly within their
   * OWN half of the arena (split at x=0, matching `arena.ts`'s spawn-facing
   * convention), never in direct line of sight of the other player. A
   * candidate pair is rerolled off the seeded RNG until LOS clears, capped
   * at this many attempts so a pathological map can never hang `tick()` —
   * the last-drawn candidate is used as a deterministic fallback if every
   * attempt stays mutually visible.
   */
  SPAWN_REROLL_MAX_ATTEMPTS: 32,
  /** Inset from the arena's outer walls/half-boundary a random spawn candidate must clear, on top of the player capsule radius — keeps spawns off of geometry edges. */
  SPAWN_WALL_MARGIN: 1.0
} as const;

/** Type of the frozen tuning-constants object, for consumers that want it. */
export type SimConstants = typeof SIM_CONSTANTS;
