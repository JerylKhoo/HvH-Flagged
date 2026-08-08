/**
 * 3D line-of-sight (§5). Casts a ray from an eye point toward a target
 * point; if it hits a wall AABB strictly before reaching the target,
 * there is no LOS. Powers three things that must all agree bit-for-bit:
 *   1. the client's honest view gate (`viewFor` → `PlayerView.visibleEnemies`)
 *   2. `mem.visible()` in the SDK
 *   3. the detector's "aimed through a wall" / occlusion feature (§8)
 *
 * Implemented in Wave 1 (pulled forward into Wave 2a to unblock
 * `ArenaRoom` — see the note in `tick.ts`).
 */

import type { MapGeometry, Vec3, LosResult, AABB } from './state.js';
import { raycastWalls } from './raycast.js';

function distance(a: Vec3, b: Vec3): number {
  const dx = a.x - b.x;
  const dy = a.y - b.y;
  const dz = a.z - b.z;
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

/** Small epsilon so a wall exactly at the target point doesn't falsely occlude it. */
const EPSILON = 1e-4;

/**
 * True 3D line-of-sight check between two points against map geometry.
 * `from` and `to` are exact world points (e.g. an eye position and a
 * target's bone position) — callers decide what points are meaningful.
 */
export function los(from: Vec3, to: Vec3, map: MapGeometry): LosResult {
  const dist = distance(from, to);
  if (dist < EPSILON) {
    return { clear: true, hitWall: null };
  }

  const direction: Vec3 = {
    x: (to.x - from.x) / dist,
    y: (to.y - from.y) / dist,
    z: (to.z - from.z) / dist
  };

  const hit = raycastWalls({ origin: from, direction }, map.walls, dist - EPSILON);

  if (hit.hit) {
    const wall = findWallForHit(map.walls, hit.point!, hit.distance, { origin: from, direction });
    return { clear: false, hitWall: wall };
  }

  return { clear: true, hitWall: null };
}

/**
 * Re-identify which wall produced the nearest hit (raycastWalls only
 * returns the hit geometry, not which AABB instance it came from).
 */
function findWallForHit(
  walls: readonly AABB[],
  point: Vec3,
  distance: number,
  ray: { origin: Vec3; direction: Vec3 }
): AABB | null {
  let best: AABB | null = null;
  let bestDelta = Infinity;
  for (const wall of walls) {
    // A point is "on" this wall if it lies within a small tolerance of its
    // surface bounds — cheap re-derivation without re-running raycastAABB
    // per wall (already done in raycastWalls); this is a tie-break helper.
    const withinX = point.x >= wall.min.x - 1e-3 && point.x <= wall.max.x + 1e-3;
    const withinY = point.y >= wall.min.y - 1e-3 && point.y <= wall.max.y + 1e-3;
    const withinZ = point.z >= wall.min.z - 1e-3 && point.z <= wall.max.z + 1e-3;
    if (withinX && withinY && withinZ) {
      const delta = Math.abs(distance);
      if (delta < bestDelta) {
        bestDelta = delta;
        best = wall;
      }
    }
  }
  // Avoid unused-parameter lint noise if the tolerance check above suffices.
  void ray;
  return best;
}
