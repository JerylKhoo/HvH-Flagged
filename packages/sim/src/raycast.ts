/**
 * Pure-math ray intersection primitives (§5). Used by `los.ts` and
 * `combat.ts`. Both tests are deterministic and side-effect free.
 *
 * Implemented in Wave 1 (pulled forward into Wave 2a to unblock
 * `ArenaRoom` — see the note in `tick.ts`).
 */

import type { AABB, Capsule, Ray, RaycastHit, Vec3 } from './state.js';

const NO_HIT: RaycastHit = { hit: false, distance: Infinity, point: null };

function add(a: Vec3, b: Vec3): Vec3 {
  return { x: a.x + b.x, y: a.y + b.y, z: a.z + b.z };
}

function sub(a: Vec3, b: Vec3): Vec3 {
  return { x: a.x - b.x, y: a.y - b.y, z: a.z - b.z };
}

function scale(a: Vec3, s: number): Vec3 {
  return { x: a.x * s, y: a.y * s, z: a.z * s };
}

function dot(a: Vec3, b: Vec3): number {
  return a.x * b.x + a.y * b.y + a.z * b.z;
}

function lengthSq(a: Vec3): number {
  return dot(a, a);
}

/** Ray vs AABB intersection, slab method. */
export function raycastAABB(ray: Ray, box: AABB, maxDistance: number): RaycastHit {
  const dir = ray.direction;
  let tMin = 0;
  let tMax = maxDistance;

  const axes: (keyof Vec3)[] = ['x', 'y', 'z'];
  for (const axis of axes) {
    const originAxis = ray.origin[axis];
    const dirAxis = dir[axis];
    const minAxis = box.min[axis];
    const maxAxis = box.max[axis];

    if (Math.abs(dirAxis) < 1e-12) {
      // Ray is parallel to this slab; must already be within bounds.
      if (originAxis < minAxis || originAxis > maxAxis) {
        return NO_HIT;
      }
      continue;
    }

    const invD = 1 / dirAxis;
    let t1 = (minAxis - originAxis) * invD;
    let t2 = (maxAxis - originAxis) * invD;
    if (t1 > t2) {
      const tmp = t1;
      t1 = t2;
      t2 = tmp;
    }
    tMin = Math.max(tMin, t1);
    tMax = Math.min(tMax, t2);
    if (tMin > tMax) {
      return NO_HIT;
    }
  }

  if (tMin < 0 || tMin > maxDistance) {
    return NO_HIT;
  }

  const point = add(ray.origin, scale(dir, tMin));
  return { hit: true, distance: tMin, point };
}

/** Ray vs capsule intersection, closest-point-on-segment method. */
export function raycastCapsule(ray: Ray, capsule: Capsule, maxDistance: number): RaycastHit {
  // Capsule's central segment: base -> base + (0, height, 0).
  const segStart = capsule.base;
  const segEnd: Vec3 = { x: capsule.base.x, y: capsule.base.y + capsule.height, z: capsule.base.z };

  // Treat the capsule as an infinite cylinder along the segment for the
  // core intersection, clamped to segment extents, plus spherical caps at
  // each end. We solve this by sampling the closest approach analytically
  // via the standard ray-vs-capsule quadratic against the segment axis,
  // then handling cap regions.
  const d = ray.direction;
  const segDir = sub(segEnd, segStart);
  const segLenSq = lengthSq(segDir);

  // Degenerate capsule (zero height) -> treat as sphere at base.
  if (segLenSq < 1e-12) {
    return raycastSphere(ray, segStart, capsule.radius, maxDistance);
  }

  const m = sub(ray.origin, segStart);
  const mDotSeg = dot(m, segDir);
  const dDotSeg = dot(d, segDir);
  const dDotD = dot(d, d);
  const mDotD = dot(m, d);
  const mDotM = dot(m, m);

  const a = dDotD - (dDotSeg * dDotSeg) / segLenSq;
  const b = mDotD - (mDotSeg * dDotSeg) / segLenSq;
  const c = mDotM - (mDotSeg * mDotSeg) / segLenSq - capsule.radius * capsule.radius;

  let bestT = Infinity;

  if (Math.abs(a) > 1e-12) {
    const disc = b * b - a * c;
    if (disc >= 0) {
      const sqrtDisc = Math.sqrt(disc);
      const t0 = (-b - sqrtDisc) / a;
      const t1 = (-b + sqrtDisc) / a;
      for (const t of [t0, t1]) {
        if (t < 0 || t > maxDistance) continue;
        const p = add(ray.origin, scale(d, t));
        const proj = (dot(sub(p, segStart), segDir)) / segLenSq;
        if (proj >= 0 && proj <= 1 && t < bestT) {
          bestT = t;
        }
      }
    }
  }

  // Spherical caps at both ends of the segment.
  const capStart = raycastSphere(ray, segStart, capsule.radius, maxDistance);
  if (capStart.hit && capStart.distance < bestT) {
    bestT = capStart.distance;
  }
  const capEnd = raycastSphere(ray, segEnd, capsule.radius, maxDistance);
  if (capEnd.hit && capEnd.distance < bestT) {
    bestT = capEnd.distance;
  }

  if (!Number.isFinite(bestT) || bestT > maxDistance) {
    return NO_HIT;
  }

  const point = add(ray.origin, scale(d, bestT));
  return { hit: true, distance: bestT, point };
}

function raycastSphere(ray: Ray, center: Vec3, radius: number, maxDistance: number): RaycastHit {
  const oc = sub(ray.origin, center);
  const d = ray.direction;
  const a = dot(d, d);
  if (a < 1e-12) return NO_HIT;
  const b = dot(oc, d);
  const c = dot(oc, oc) - radius * radius;
  const disc = b * b - a * c;
  if (disc < 0) return NO_HIT;
  const sqrtDisc = Math.sqrt(disc);
  const t0 = (-b - sqrtDisc) / a;
  const t1 = (-b + sqrtDisc) / a;
  const t = t0 >= 0 ? t0 : t1;
  if (t < 0 || t > maxDistance) return NO_HIT;
  const point = add(ray.origin, scale(d, t));
  return { hit: true, distance: t, point };
}

/**
 * Ray vs a set of AABB walls — returns the nearest hit (if any) among all
 * walls, or `{ hit: false, distance: Infinity, point: null }` if the ray
 * clears every wall within `maxDistance`.
 */
export function raycastWalls(ray: Ray, walls: readonly AABB[], maxDistance: number): RaycastHit {
  let best: RaycastHit = NO_HIT;
  for (const wall of walls) {
    const hit = raycastAABB(ray, wall, maxDistance);
    if (hit.hit && hit.distance < best.distance) {
      best = hit;
    }
  }
  return best;
}
