/**
 * FLAGGED SDK — type surface for `mem` / `act` / `human` (§6.1 / §6.2 /
 * §6.3) and the author-facing `CheatScript` shape (§6).
 *
 * Signatures only — no implementation. Wave 3a implements the runtime
 * (client-side, running inside the hardened Worker sandbox per §6.4).
 *
 * Scope discipline (§12): keep `mem`/`act`/`human` to ~a dozen functions
 * total. This file declares 14 (mem: 5, act: 5 — `fire`/`traceHitsEnemy`
 * are two functions sharing one spec table row, `human`: 4), matching the
 * spec's §6.1/§6.2/§6.3 tables exactly — do not add more without checking
 * §12.
 */

import type {
  MapGeometry,
  MatchStatus,
  PlayerId,
  ScoreState,
  Vec3,
  WeaponId,
  WorldState
} from '@flagged/sim';

// ---------------------------------------------------------------------------
// Shared shapes
// ---------------------------------------------------------------------------

/**
 * True (ground-truth) state of one entity, as read by `mem.entities()`.
 * Unlike `EnemyView` from `@flagged/sim`, this is NOT gated by LOS — it is
 * the full authoritative record for every player, visible or not. This is
 * the sanctioned "memory read" bypass (§5, §6.1).
 */
export interface EntityRecord {
  readonly id: PlayerId;
  readonly pos: Vec3;
  readonly yaw: number;
  readonly pitch: number;
  readonly health: number;
  /** All players in a 1v1 match share the same two-team split; kept for future >2-player modes. */
  readonly team: string;
  readonly weapon: WeaponId;
}

/** Named bone/target points on a player capsule, for precision aim primitives. */
export type BoneName = 'head' | 'body';

/**
 * Snapshot of the honest, LOS-gated view for the running player — the
 * exact `view` argument passed into `CheatScript.tick()`. Re-exported here
 * so SDK consumers don't need a separate import from `@flagged/sim` just
 * to reference this type.
 */
export type { PlayerView as HonestView, SelfView } from '@flagged/sim';

// ---------------------------------------------------------------------------
// §6.1 — `mem`: READS (ground truth the honest client hides)
// ---------------------------------------------------------------------------

/**
 * Reads never alter the outgoing input stream, so they never trip the
 * detector by themselves (§6.1) — only `act`/`human` writes do. All `mem`
 * functions are pure queries against the full authoritative `WorldState`
 * snapshot the Worker sandbox is fed each tick.
 */
export interface MemApi {
  /** True `{pos,yaw,pitch,health,team,weapon}` of ALL players, visible or not. */
  entities(): readonly EntityRecord[];

  /** Real 3D line-of-sight between two world points (bypasses the view gate). */
  visible(from: Vec3, target: Vec3): boolean;

  /** Precise 3D point on the given bone of the given entity's capsule. */
  nearestBone(entity: EntityRecord, bone: BoneName): Vec3;

  /** Where an enemy entity is currently looking, as a unit direction vector. */
  viewAngle(entity: EntityRecord): { readonly yaw: number; readonly pitch: number };

  /** Perfect lead point for a moving target given a projectile/hitscan speed (units/sec; use a large value for instant hitscan). */
  leadPoint(target: EntityRecord, projSpeed: number): Vec3;
}

// ---------------------------------------------------------------------------
// §6.2 — `act`: WRITES (act superhumanly on reads)
// ---------------------------------------------------------------------------

/**
 * Optional humanizer hook: functions in `act` that accept one let the
 * caller pipe the raw synthetic write through a `human.*` launderer
 * in-line, instead of composing it as a separate statement. Passing
 * `undefined` applies the write raw (the "obvious tell" path, §6.3).
 */
export type Humanizer = (rawYawPitch: { readonly yaw: number; readonly pitch: number }) => {
  readonly yaw: number;
  readonly pitch: number;
};

/**
 * Every `act` write modifies the running player's OWN input before it is
 * sent to the server this tick — it can never assert an outcome (a hit, a
 * kill) directly, only shape intent (§2, §5). Each leaks a distinct
 * detector-relevant signal (§6.2).
 */
export interface ActApi {
  /** Override look angle to point directly at `point` (optionally laundered). Leaks: aim-path smoothness, angular-velocity spikes, aim-onset-through-wall. */
  setViewAngle(point: Vec3, humanizer?: Humanizer): void;

  /** Blend current look angle toward `point` by `strength` (0..1) — a partial aimbot. Leaks: synthetic correction welded onto organic mouse-look. */
  nudgeAim(point: Vec3, strength: number, humanizer?: Humanizer): void;

  /** Request a fire this tick (still subject to server fire-rate clamp). Leaks: reaction latency (visible -> fire). */
  fire(): void;

  /** True if a hitscan trace along the CURRENT aim direction would land on an enemy right now (read-only trigger-logic helper; does not itself fire). */
  traceHitsEnemy(): boolean;

  /** Cancel spread-cone growth by `amount` (0 = no compensation, 1 = full). Leaks: accuracy that never degrades under spray/movement. */
  setRecoilComp(amount: number): void;
}

// ---------------------------------------------------------------------------
// §6.3 — `human`: LAUNDERING (make writes survive detection)
// ---------------------------------------------------------------------------

/** Config for `human.smooth` — turns a raw snap into a flick with overshoot + settle. */
export interface SmoothConfig {
  readonly maxDegPerSec: number;
  /** 0 = no overshoot (critically damped), >0 = overshoot-then-settle fraction. */
  readonly overshoot: number;
}

export interface HumanApi {
  /** Returns a `Humanizer` that turns a snap into a flick: bounded angular velocity + overshoot/settle. */
  smooth(config: SmoothConfig): Humanizer;

  /** Gate an action behind a sampled reaction delay. Returns true once the delay (drawn from N(meanMs, jitterMs), floored at 0) has elapsed since first call for this `state` key. */
  reacted(state: unknown, meanMs: number, jitterMs: number): boolean;

  /** Returns a function that, given an intended fire, deliberately withholds it a fraction `p` (0..1) of the time. */
  missChance(p: number): (intendedFire: boolean) => boolean;

  /** Returns a `Humanizer` that adds organic angular noise of up to `deg` degrees. */
  jitter(deg: number): Humanizer;
}

// ---------------------------------------------------------------------------
// §6 — Author-facing cheat script shape
// ---------------------------------------------------------------------------

/**
 * Minimal per-tick context handed to `CheatScript.tick()`. `view` is the
 * honest LOS-gated snapshot (what the player would legitimately see);
 * `me` is that same player's own full state; `state` is the FULL
 * authoritative `WorldState` — provided here (not just via `mem`) because
 * `mem` is a thin wrapper over exactly this snapshot, frozen for the tick.
 */
export interface CheatTickContext {
  readonly view: import('@flagged/sim').PlayerView;
  readonly me: import('@flagged/sim').SelfView;
  readonly state: WorldState;
}

/**
 * The shape every author-facing cheat script exports as `default`. Loaded
 * into the Worker sandbox (§6.4), which supplies frozen `mem`/`act`/`human`
 * bound to the current match, plus `setup()`'s returned persistent state,
 * on every subsequent `tick()` call.
 */
export interface CheatScript<TPersistent = unknown> {
  readonly name: string;
  /** Called once when the script is loaded. Return value is passed back into every `tick()` call as persistent per-match scratch state. */
  setup(): TPersistent;
  /** Called once per simulation tick, before the player's input is sent to the server. */
  tick(
    view: import('@flagged/sim').PlayerView,
    me: import('@flagged/sim').SelfView,
    state: WorldState
  ): void;
}

/** Re-exported for scripts that want to reference match-level read-only context without importing `@flagged/sim` directly. */
export type { MapGeometry, MatchStatus, ScoreState };
