/**
 * Hitscan combat + spread (§5). On fire: cast the aim ray, perturbed by a
 * spread cone whose half-angle grows with recent fire rate and movement
 * speed; register a hit if the perturbed ray intersects the enemy capsule
 * before any wall. Spread exists ONLY to (a) cap honest accuracy naturally
 * and (b) give `act.setRecoilComp` something to erase — there is no
 * learnable per-weapon recoil pattern (§2, §5).
 *
 * Implemented in Wave 1 (pulled forward into Wave 2a to unblock
 * `ArenaRoom` — see the note in `tick.ts`).
 */

import type { Capsule, PlayerState, RngState, Vec3 } from './state.js';
import { SIM_CONSTANTS } from './state.js';
import { nextFloat } from './rng.js';
import { raycastCapsule, raycastWalls } from './raycast.js';

/**
 * Compute this shot's spread half-angle (radians) from recent fire
 * cadence and current movement speed. Pure function of scalars — no
 * hidden state — so the detector's own feature extraction can reproduce
 * it exactly for "accuracy-under-spread" features (§8).
 */
export function computeSpreadAngle(params: {
  readonly ticksSinceLastFire: number;
  readonly moveSpeed: number;
  /** 0 (no compensation) to 1 (full compensation) — `act.setRecoilComp`. */
  readonly recoilCompensation: number;
}): number {
  const { ticksSinceLastFire, moveSpeed, recoilCompensation } = params;

  // Fire-cadence factor: firing again immediately after the minimum
  // interval is "hot" (near-max spread); waiting several intervals cools
  // back down to the minimum.
  const interval = SIM_CONSTANTS.RIFLE_FIRE_INTERVAL_TICKS;
  const cadenceFactor = clamp01(1 - (ticksSinceLastFire - interval) / (interval * 2));

  // Movement factor: full speed contributes full spread growth; standing
  // still contributes none.
  const speedFactor = clamp01(moveSpeed / SIM_CONSTANTS.MAX_MOVE_SPEED);

  const heatFactor = clamp01(Math.max(cadenceFactor, speedFactor));

  const raw =
    SIM_CONSTANTS.SPREAD_MIN_ANGLE_RAD +
    heatFactor * (SIM_CONSTANTS.SPREAD_MAX_ANGLE_RAD - SIM_CONSTANTS.SPREAD_MIN_ANGLE_RAD);

  // `act.setRecoilComp` erases spread growth ABOVE the natural minimum —
  // full compensation (1) always floors at SPREAD_MIN_ANGLE_RAD, never
  // below it. Partial compensation interpolates between the raw (heat-
  // driven) angle and that floor.
  const compensation = clamp01(recoilCompensation);
  const compensated =
    raw - compensation * (raw - SIM_CONSTANTS.SPREAD_MIN_ANGLE_RAD);

  return Math.max(SIM_CONSTANTS.SPREAD_MIN_ANGLE_RAD, compensated);
}

function clamp01(v: number): number {
  return Math.min(1, Math.max(0, v));
}

function normalize(v: Vec3): Vec3 {
  const len = Math.sqrt(v.x * v.x + v.y * v.y + v.z * v.z);
  if (len < 1e-12) return { x: 0, y: 0, z: 1 };
  return { x: v.x / len, y: v.y / len, z: v.z / len };
}

/**
 * Perturb an aim direction by a random cone of the given half-angle,
 * drawing from the seeded RNG. Returns the perturbed (normalized)
 * direction and the advanced RNG state.
 */
export function applySpread(
  direction: Vec3,
  spreadAngleRad: number,
  rng: RngState
): { readonly direction: Vec3; readonly rng: RngState } {
  const dir = normalize(direction);

  if (spreadAngleRad <= 0) {
    return { direction: dir, rng };
  }

  const draw1 = nextFloat(rng);
  const draw2 = nextFloat(draw1.rng);

  // Uniform random point within a cone of half-angle spreadAngleRad around
  // `dir`, via two uniform draws (azimuth + cos(polar)).
  const azimuth = draw1.value * 2 * Math.PI;
  const cosMax = Math.cos(spreadAngleRad);
  const cosTheta = 1 - draw2.value * (1 - cosMax);
  const sinTheta = Math.sqrt(Math.max(0, 1 - cosTheta * cosTheta));

  // Build an orthonormal basis (dir, tangent, bitangent).
  const arbitrary: Vec3 = Math.abs(dir.y) < 0.999 ? { x: 0, y: 1, z: 0 } : { x: 1, y: 0, z: 0 };
  const tangent = normalize(cross(arbitrary, dir));
  const bitangent = cross(dir, tangent);

  const perturbed: Vec3 = {
    x:
      dir.x * cosTheta +
      tangent.x * sinTheta * Math.cos(azimuth) +
      bitangent.x * sinTheta * Math.sin(azimuth),
    y:
      dir.y * cosTheta +
      tangent.y * sinTheta * Math.cos(azimuth) +
      bitangent.y * sinTheta * Math.sin(azimuth),
    z:
      dir.z * cosTheta +
      tangent.z * sinTheta * Math.cos(azimuth) +
      bitangent.z * sinTheta * Math.sin(azimuth)
  };

  return { direction: normalize(perturbed), rng: draw2.rng };
}

function cross(a: Vec3, b: Vec3): Vec3 {
  return {
    x: a.y * b.z - a.z * b.y,
    y: a.z * b.x - a.x * b.z,
    z: a.x * b.y - a.y * b.x
  };
}

/**
 * Resolve one hitscan shot: cast `origin` along `direction` against the
 * target capsule and the wall set, respecting `maxRange`. Returns whether
 * it hit, at what distance, and the resolved hit point (if any). Wall
 * occlusion always wins over a capsule hit that would occur farther away.
 */
export function resolveHitscan(params: {
  readonly origin: Vec3;
  readonly direction: Vec3;
  readonly targetCapsule: Capsule;
  readonly walls: readonly import('./state.js').AABB[];
  readonly maxRange: number;
}): { readonly didHit: boolean; readonly distance: number; readonly point: Vec3 | null } {
  const { origin, direction, targetCapsule, walls, maxRange } = params;
  const dir = normalize(direction);
  const ray = { origin, direction: dir };

  const capsuleHit = raycastCapsule(ray, targetCapsule, maxRange);
  if (!capsuleHit.hit) {
    return { didHit: false, distance: maxRange, point: null };
  }

  const wallHit = raycastWalls(ray, walls, capsuleHit.distance);
  if (wallHit.hit && wallHit.distance < capsuleHit.distance) {
    // A wall occludes the capsule before the ray reaches it.
    return { didHit: false, distance: wallHit.distance, point: wallHit.point };
  }

  return { didHit: true, distance: capsuleHit.distance, point: capsuleHit.point };
}

/** Whether `shooter` may fire this tick given the weapon's fire-rate clamp. */
export function canFire(shooter: PlayerState, currentTick: number): boolean {
  if (shooter.lastFireTick < 0) return true;
  return currentTick - shooter.lastFireTick >= SIM_CONSTANTS.RIFLE_FIRE_INTERVAL_TICKS;
}
