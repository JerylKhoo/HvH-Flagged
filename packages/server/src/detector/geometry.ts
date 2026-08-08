/**
 * Angle-space geometry helpers, ported 1:1 from
 * `packages/detector-train/geometry.py`'s `angle_between` / `yaw_pitch_to_vec`
 * / `look_at_yaw_pitch`. These exist ONLY to support detector feature
 * extraction (`features.ts`) — they are deliberately a separate, minimal
 * reimplementation rather than a reuse of `@flagged/sim`'s `los.ts`/
 * `raycast.ts` math, mirroring the Python side's own note that it keeps a
 * small structural port rather than binding to the TS source. Fidelity to
 * `geometry.py` matters more than reuse here: the feature vector the model
 * was trained on was computed by the Python formulas, so this file's job is
 * to reproduce them bit-for-bit-equivalent (within float64 arithmetic
 * differences), not to be idiomatic or DRY against `@flagged/sim`.
 *
 * CRITICAL correctness note: `packages/sim/src/tick.ts`'s fire-aim direction
 * convention is `x = cos(pitch)*cos(yaw), y = sin(pitch), z = cos(pitch)*sin(yaw)`
 * (yaw=0,pitch=0 faces +x). `geometry.py`'s `yaw_pitch_to_vec` instead uses
 * `x = sin(yaw)*cos(pitch), y = sin(pitch), z = cos(yaw)*cos(pitch)` (yaw=0,
 * pitch=0 faces +z). These two conventions differ by a 90-degree yaw
 * rotation. This file intentionally reproduces the PYTHON convention
 * (yaw=0 faces +z), because that is what `features.py` — the trained
 * model's actual feature contract — uses for angle-space math. The
 * asymmetry between the two conventions never leaks into the trained
 * model's inputs: `angleBetween` (angular distance between two
 * yaw/pitch pairs) is convention-invariant as long as BOTH inputs use the
 * SAME convention consistently, which they do here.
 */

export interface Vec3 {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

/** Convert yaw/pitch (radians) to a unit look direction, matching `geometry.py`'s convention (yaw=0,pitch=0 faces +z). */
export function yawPitchToVec(yaw: number, pitch: number): Vec3 {
  const cosPitch = Math.cos(pitch);
  return {
    x: Math.sin(yaw) * cosPitch,
    y: Math.sin(pitch),
    z: Math.cos(yaw) * cosPitch
  };
}

/** Angular distance (radians) between two yaw/pitch look directions. Robust to yaw wraparound. */
export function angleBetween(aYaw: number, aPitch: number, bYaw: number, bPitch: number): number {
  const va = yawPitchToVec(aYaw, aPitch);
  const vb = yawPitchToVec(bYaw, bPitch);
  const dot = va.x * vb.x + va.y * vb.y + va.z * vb.z;
  const clamped = Math.max(-1, Math.min(1, dot));
  return Math.acos(clamped);
}

/** Yaw/pitch (radians) required to look from `eye` directly at `target`, matching `geometry.py`'s `look_at_yaw_pitch`. */
export function lookAtYawPitch(eye: Vec3, target: Vec3): { readonly yaw: number; readonly pitch: number } {
  const dx = target.x - eye.x;
  const dy = target.y - eye.y;
  const dz = target.z - eye.z;
  const horizontal = Math.sqrt(dx * dx + dz * dz);
  const yaw = Math.atan2(dx, dz);
  const pitch = horizontal > 1e-9 ? Math.atan2(dy, horizontal) : dy > 0 ? Math.PI / 2 : -Math.PI / 2;
  return { yaw, pitch };
}
