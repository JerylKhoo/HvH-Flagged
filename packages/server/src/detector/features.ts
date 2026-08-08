/**
 * Windowed feature extraction (§8) — TypeScript port of
 * `packages/detector-train/features.py`, which is the single source of
 * truth for feature ORDER and computation. Both training (Python) and this
 * server-side inference must produce a vector in exactly this order — an
 * off-by-one here silently destroys accuracy.
 *
 * `FEATURE_NAMES` below is copied verbatim from
 * `packages/detector-train/out/model_meta.json.feature_names_ordered` /
 * `features.py.FEATURE_NAMES`. Every function here is a line-by-line port
 * of its Python counterpart — see the docstring on each for the mapping.
 * Fidelity to `features.py` matters more than idiomatic TypeScript; do not
 * "clean up" the arithmetic without re-verifying against the Python
 * reference vectors (see `test/detector/features.test.ts`).
 */

import { angleBetween, lookAtYawPitch, type Vec3 } from './geometry.js';
import type { TickRecord } from './tickRecord.js';

/** Eye height used for reaction-latency / occlusion angle math, mirrors `constants.py.EYE_HEIGHT`. */
const EYE_HEIGHT = 1.6;

/** Ordered feature names — positionally aligned with the vector `extractFeatures` returns. Must match `model_meta.json.feature_names_ordered` exactly. */
export const FEATURE_NAMES: readonly string[] = [
  'mean_reaction_latency_ticks',
  'reaction_latency_stddev_ticks',
  'mean_angular_velocity_deg_s',
  'peak_angular_velocity_deg_s',
  'aim_path_curvature',
  'flick_efficiency',
  'accuracy',
  'accuracy_vs_distance_slope',
  'accuracy_under_high_fire_rate',
  'fire_interval_mean_ticks',
  'fire_interval_variance_ticks',
  'shots_fired',
  'aim_onset_while_occluded_rate',
  'mean_aim_speed_while_occluded_deg_s',
  'frac_ticks_moving',
  'fire_while_occluded_rate'
];

/**
 * Compute the ordered 16-feature vector for one player's tick window.
 * `window` must be a contiguous, time-ordered slice of that player's
 * `TickRecord`s (oldest first). Mirrors `features.py::extract_features`.
 */
export function extractFeatures(window: readonly TickRecord[]): number[] {
  if (window.length < 2) {
    return FEATURE_NAMES.map(() => 0);
  }

  const angularVelocities = angularVelocitiesDegS(window);
  const reactionLatencies = reactionLatenciesTicks(window);
  const curvature = aimPathCurvature(window);
  const flickEff = flickEfficiency(window);
  const [accuracy, accuracyVsDistanceSlope, accuracyHighRate] = accuracyFeatures(window);
  const [fireMean, fireVar, shotsFired] = fireIntervalFeatures(window);
  const [onsetOccludedRate, meanSpeedOccluded] = occlusionFeatures(window, angularVelocities);
  const fracMoving = window.filter((r) => r.moveSpeed > 0.05).length / window.length;
  const fireOccludedRate = fireWhileOccludedRate(window);

  const meanReaction = mean(reactionLatencies);
  const reactionStd = stddev(reactionLatencies, meanReaction);

  return [
    meanReaction,
    reactionStd,
    mean(angularVelocities),
    angularVelocities.length > 0 ? Math.max(...angularVelocities) : 0,
    curvature,
    flickEff,
    accuracy,
    accuracyVsDistanceSlope,
    accuracyHighRate,
    fireMean,
    fireVar,
    shotsFired,
    onsetOccludedRate,
    meanSpeedOccluded,
    fracMoving,
    fireOccludedRate
  ];
}

// ---------------------------------------------------------------------------
// Individual feature computations — each ports one `_xxx` function in
// features.py, in the same order, with the same variable names where
// practical for side-by-side diffing.
// ---------------------------------------------------------------------------

/** Per-tick angular velocity of the player's own look direction, deg/s. Mirrors `_angular_velocities_deg_s`. */
function angularVelocitiesDegS(window: readonly TickRecord[]): number[] {
  const velocities: number[] = [];
  for (let i = 1; i < window.length; i++) {
    const prev = window[i - 1]!;
    const cur = window[i]!;
    const deltaRad = angleBetween(prev.yaw, prev.pitch, cur.yaw, cur.pitch);
    velocities.push(radToDeg(deltaRad) * 30.0); // ticks are 1/30s
  }
  return velocities;
}

/** Ratio of summed per-tick angular travel to net angular displacement (>=1). Mirrors `_aim_path_curvature`. */
function aimPathCurvature(window: readonly TickRecord[]): number {
  let totalTravel = 0;
  for (let i = 1; i < window.length; i++) {
    const prev = window[i - 1]!;
    const cur = window[i]!;
    totalTravel += angleBetween(prev.yaw, prev.pitch, cur.yaw, cur.pitch);
  }

  const first = window[0]!;
  const last = window[window.length - 1]!;
  const netTravel = angleBetween(first.yaw, first.pitch, last.yaw, last.pitch);

  if (netTravel < 1e-6) {
    if (totalTravel < 1e-6) return 1.0;
    if (!Number.isFinite(totalTravel)) return Number.POSITIVE_INFINITY;
    return Math.min(totalTravel / 1e-6, 1000.0);
  }
  return totalTravel / netTravel;
}

/**
 * Fraction of fast-look ticks (>200 deg/s) that settle to <20% of peak
 * velocity within 2 ticks — a clean snap-and-stop. Mirrors
 * `_flick_efficiency`.
 */
function flickEfficiency(window: readonly TickRecord[]): number {
  const flickThresholdDegS = 200.0;
  const settleFrac = 0.2;
  let flicks = 0;
  let candidates = 0;

  // Python: `for i in range(1, len(window) - 2)` — i.e. i from 1 to
  // len(window)-3 inclusive, requiring window[i+2] to exist.
  for (let i = 1; i <= window.length - 3; i++) {
    const prev = window[i - 1]!;
    const cur = window[i]!;
    const vel = radToDeg(angleBetween(prev.yaw, prev.pitch, cur.yaw, cur.pitch)) * 30.0;
    if (vel < flickThresholdDegS) continue;
    candidates++;
    const nxt1 = window[i + 1]!;
    const nxt2 = window[i + 2]!;
    const velAfter = radToDeg(angleBetween(cur.yaw, cur.pitch, nxt1.yaw, nxt1.pitch)) * 30.0;
    const velAfter2 = radToDeg(angleBetween(nxt1.yaw, nxt1.pitch, nxt2.yaw, nxt2.pitch)) * 30.0;
    if (velAfter < vel * settleFrac && velAfter2 < vel * settleFrac) {
      flicks++;
    }
  }

  if (candidates === 0) return 0.0;
  return flicks / candidates;
}

/**
 * Ticks between an enemy becoming visible and this player's aim settling
 * onto (within 10 deg of) the enemy, per visibility episode in the window.
 * Mirrors `_reaction_latencies_ticks`.
 */
function reactionLatenciesTicks(window: readonly TickRecord[]): number[] {
  const latencies: number[] = [];
  let becameVisibleTick: number | null = null;
  let onsetRecorded = false;

  for (let i = 0; i < window.length; i++) {
    const rec = window[i]!;
    if (rec.enemyVisible && becameVisibleTick === null) {
      becameVisibleTick = i;
      onsetRecorded = false;
    } else if (!rec.enemyVisible) {
      becameVisibleTick = null;
      onsetRecorded = false;
    }

    if (becameVisibleTick !== null && !onsetRecorded) {
      const eye: Vec3 = { x: rec.posX, y: EYE_HEIGHT, z: rec.posZ };
      const enemyEye: Vec3 = { x: rec.enemyPosX, y: EYE_HEIGHT, z: rec.enemyPosZ };
      const target = lookAtYawPitch(eye, enemyEye);
      const errDeg = radToDeg(angleBetween(rec.yaw, rec.pitch, target.yaw, target.pitch));
      if (errDeg < 10.0) {
        latencies.push(i - becameVisibleTick);
        onsetRecorded = true;
      }
    }
  }

  return latencies;
}

/**
 * Returns [accuracy, accuracy-vs-distance slope, accuracy under high recent
 * fire rate]. Mirrors `_accuracy_features`.
 */
function accuracyFeatures(window: readonly TickRecord[]): [number, number, number] {
  const shots = window.filter((r) => r.fired);
  if (shots.length === 0) return [0.0, 0.0, 0.0];

  const hits = shots.filter((r) => r.didHit).length;
  const accuracy = hits / shots.length;

  const near = shots.filter((r) => r.distanceToEnemy <= 15.0);
  const far = shots.filter((r) => r.distanceToEnemy > 15.0);
  const nearAcc = near.length > 0 ? near.filter((r) => r.didHit).length / near.length : accuracy;
  const farAcc = far.length > 0 ? far.filter((r) => r.didHit).length / far.length : accuracy;
  const slope = farAcc - nearAcc; // honest: negative (worse far); erased: ~0

  const fireTicks = shots.map((r) => r.tick);
  const highRateShots = shots.filter((r) => {
    const recent = fireTicks.filter((ft) => r.tick - ft >= 0 && r.tick - ft < 60);
    return recent.length >= 4;
  });
  const highRateAcc =
    highRateShots.length > 0 ? highRateShots.filter((r) => r.didHit).length / highRateShots.length : accuracy;

  return [accuracy, slope, highRateAcc];
}

/** Returns [mean fire interval ticks, variance, shot count]. Mirrors `_fire_interval_features`. */
function fireIntervalFeatures(window: readonly TickRecord[]): [number, number, number] {
  const fireTicks = window.filter((r) => r.fired).map((r) => r.tick);
  if (fireTicks.length < 2) return [0.0, 0.0, fireTicks.length];

  const intervals: number[] = [];
  for (let i = 1; i < fireTicks.length; i++) {
    intervals.push(fireTicks[i]! - fireTicks[i - 1]!);
  }
  const meanInterval = mean(intervals);
  const variance = mean(intervals.map((x) => (x - meanInterval) ** 2));
  return [meanInterval, variance, fireTicks.length];
}

/**
 * The best wallhack tell (§8): rate at which the player's aim moves TOWARD
 * the enemy's true position while occluded, and the mean angular speed of
 * that occluded-aim-onset movement. Mirrors `_occlusion_features`.
 */
function occlusionFeatures(window: readonly TickRecord[], angularVelocities: readonly number[]): [number, number] {
  let occludedOnsetTicks = 0;
  let occludedTicks = 0;
  const occludedSpeeds: number[] = [];

  for (let i = 1; i < window.length; i++) {
    const rec = window[i]!;
    if (rec.enemyVisible) continue;
    occludedTicks++;
    const prev = window[i - 1]!;
    const eye: Vec3 = { x: rec.posX, y: EYE_HEIGHT, z: rec.posZ };
    const enemyEye: Vec3 = { x: rec.enemyPosX, y: EYE_HEIGHT, z: rec.enemyPosZ };
    const truth = lookAtYawPitch(eye, enemyEye);

    const errBefore = angleBetween(prev.yaw, prev.pitch, truth.yaw, truth.pitch);
    const errAfter = angleBetween(rec.yaw, rec.pitch, truth.yaw, truth.pitch);
    const movedTowardTruth = errAfter < errBefore - degToRad(0.5);

    if (movedTowardTruth) {
      occludedOnsetTicks++;
      occludedSpeeds.push(i - 1 < angularVelocities.length ? angularVelocities[i - 1]! : 0.0);
    }
  }

  const onsetRate = occludedTicks > 0 ? occludedOnsetTicks / occludedTicks : 0.0;
  const meanSpeed = occludedSpeeds.length > 0 ? mean(occludedSpeeds) : 0.0;
  return [onsetRate, meanSpeed];
}

/**
 * Fraction of this window's SHOTS (not ticks) fired while the enemy was
 * occluded from this player's own honest line of sight. Mirrors
 * `_fire_while_occluded_rate` in `features.py`. An honest player is
 * structurally incapable of this — you cannot pull the trigger on a target
 * you cannot see, by definition of the view gate (§5's `viewFor`/`los()`
 * contract this mirrors via `TickRecord.targetOccluded`, sourced from the
 * same authoritative LOS check the honest client's view gate uses, never
 * from client-reported state). A triggerbot driven by `mem` truth
 * (bypassing the gate) can and does fire through walls; this is the direct
 * server-observable trace of that bypass on the FIRE decision specifically,
 * distinct from `aim_onset_while_occluded_rate` (which only tracks aim
 * MOVEMENT while occluded and is comparatively weak against cheats that
 * only touch `act.fire()`, e.g. a throttled triggerbot, without ever
 * moving aim toward the occluded truth). Returns 0 if the window has no
 * shots — "no shots" carries no evidence either way.
 */
function fireWhileOccludedRate(window: readonly TickRecord[]): number {
  const shots = window.filter((r) => r.fired);
  if (shots.length === 0) return 0;
  const occludedShots = shots.filter((r) => r.targetOccluded).length;
  return occludedShots / shots.length;
}

// ---------------------------------------------------------------------------
// Small numeric helpers — mirror `_mean` / `_stddev` in features.py.
// ---------------------------------------------------------------------------

function mean(values: readonly number[]): number {
  return values.length > 0 ? values.reduce((a, b) => a + b, 0) / values.length : 0.0;
}

function stddev(values: readonly number[], meanValue: number): number {
  if (values.length < 2) return 0.0;
  const variance = values.reduce((acc, v) => acc + (v - meanValue) ** 2, 0) / values.length;
  return Math.sqrt(variance);
}

function radToDeg(rad: number): number {
  return (rad * 180) / Math.PI;
}

function degToRad(deg: number): number {
  return (deg * Math.PI) / 180;
}
