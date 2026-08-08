import { describe, expect, it } from 'vitest';
import { defaultMapGeometry, spawnPositions, spawnFacingYaw, los, SIM_CONSTANTS } from '../src/index.js';
import type { AABB, Vec3 } from '../src/index.js';

/**
 * Map geometry tests (§5, "a basic 1v1 map"): symmetric arena, bounded
 * outer walls, spawns clear of geometry, genuine occlusion (the wallhack/
 * ESP premise and the detector's `aim_onset_while_occluded` feature both
 * depend on real sightline breaks existing).
 */

function circleOverlapsAABB(center: Vec3, radius: number, box: AABB): boolean {
  const closestX = Math.min(Math.max(center.x, box.min.x), box.max.x);
  const closestZ = Math.min(Math.max(center.z, box.min.z), box.max.z);
  const dx = center.x - closestX;
  const dz = center.z - closestZ;
  return dx * dx + dz * dz < radius * radius;
}

/** Mirror an AABB point-symmetrically about the origin: (x, z) -> (-x, -z). */
function mirrorAABB(box: AABB): AABB {
  return {
    min: { x: -box.max.x, y: box.min.y, z: -box.max.z },
    max: { x: -box.min.x, y: box.max.y, z: -box.min.z }
  };
}

function approxEqualAABB(a: AABB, b: AABB, eps = 1e-9): boolean {
  return (
    Math.abs(a.min.x - b.min.x) < eps &&
    Math.abs(a.min.z - b.min.z) < eps &&
    Math.abs(a.max.x - b.max.x) < eps &&
    Math.abs(a.max.z - b.max.z) < eps
  );
}

describe('defaultMapGeometry() — AABBs only', () => {
  it('every wall is a plain {min,max} AABB with no other geometry primitive', () => {
    const map = defaultMapGeometry();
    expect(map.walls.length).toBeGreaterThan(0);
    for (const wall of map.walls) {
      expect(wall).toHaveProperty('min');
      expect(wall).toHaveProperty('max');
      expect(Object.keys(wall).sort()).toEqual(['max', 'min']);
    }
  });

  it('every wall has positive extent on all axes (no degenerate/zero-volume box)', () => {
    const map = defaultMapGeometry();
    for (const wall of map.walls) {
      expect(wall.max.x).toBeGreaterThan(wall.min.x);
      expect(wall.max.y).toBeGreaterThan(wall.min.y);
      expect(wall.max.z).toBeGreaterThan(wall.min.z);
    }
  });
});

describe('defaultMapGeometry() — symmetric under 180-degree rotation about the origin', () => {
  it('every wall has a point-symmetric twin at (-x, -z), so neither spawn sees different local geometry', () => {
    const map = defaultMapGeometry();
    for (const wall of map.walls) {
      const mirrored = mirrorAABB(wall);
      const hasTwin = map.walls.some((other) => approxEqualAABB(other, mirrored));
      expect(hasTwin, `wall ${JSON.stringify(wall)} has no mirrored twin`).toBe(true);
    }
  });

  it('the two spawns are themselves point-symmetric about the origin', () => {
    const [a, b] = spawnPositions();
    expect(a.x).toBeCloseTo(-b.x, 9);
    expect(a.z).toBeCloseTo(-b.z, 9);
    expect(a.z).toBeCloseTo(0, 9);
  });

  it('spawn facing yaws point the two seats at each other (180 degrees apart)', () => {
    const yawA = spawnFacingYaw(0);
    const yawB = spawnFacingYaw(1);
    expect(Math.abs(yawA - yawB)).toBeCloseTo(Math.PI, 9);
  });
});

describe('defaultMapGeometry() — spawns are inside the arena, not inside a wall', () => {
  it('neither spawn point (inflated by the player capsule radius) overlaps any wall', () => {
    const map = defaultMapGeometry();
    const [a, b] = spawnPositions();
    for (const spawn of [a, b]) {
      for (const wall of map.walls) {
        expect(circleOverlapsAABB(spawn, SIM_CONSTANTS.PLAYER_CAPSULE_RADIUS, wall)).toBe(false);
      }
    }
  });

  it('both spawns are within the bounded outer perimeter', () => {
    const map = defaultMapGeometry();
    const [a, b] = spawnPositions();
    // The perimeter is the set of walls whose extent spans the full arena on
    // one axis (a boundary wall) — cheaply approximate "inside the arena" by
    // checking the spawn is not beyond the outermost wall extents.
    const minX = Math.min(...map.walls.map((w) => w.min.x));
    const maxX = Math.max(...map.walls.map((w) => w.max.x));
    const minZ = Math.min(...map.walls.map((w) => w.min.z));
    const maxZ = Math.max(...map.walls.map((w) => w.max.z));
    for (const spawn of [a, b]) {
      expect(spawn.x).toBeGreaterThan(minX);
      expect(spawn.x).toBeLessThan(maxX);
      expect(spawn.z).toBeGreaterThan(minZ);
      expect(spawn.z).toBeLessThan(maxZ);
    }
  });
});

describe('defaultMapGeometry() — genuine occlusion exists (wallhack/ESP + aim-onset-while-occluded premise)', () => {
  it('LOS between the two spawns is clear at spawn (through the center gap)', () => {
    const map = defaultMapGeometry();
    const [a, b] = spawnPositions();
    const eyeA = { x: a.x, y: SIM_CONSTANTS.EYE_HEIGHT, z: a.z };
    const eyeB = { x: b.x, y: SIM_CONSTANTS.EYE_HEIGHT, z: b.z };
    expect(los(eyeA, eyeB, map).clear).toBe(true);
  });

  it('a real sightline break exists off-axis from the center gap (moving away from z=0 breaks LOS through the dividing wall)', () => {
    const map = defaultMapGeometry();
    const [, b] = spawnPositions();
    const occludedEye = { x: -6, y: SIM_CONSTANTS.EYE_HEIGHT, z: 4 };
    const eyeB = { x: b.x, y: SIM_CONSTANTS.EYE_HEIGHT, z: b.z };
    expect(los(occludedEye, eyeB, map).clear).toBe(false);
  });

  it('the symmetric cover blocks break LOS between two points that would otherwise see each other in open space', () => {
    const map = defaultMapGeometry();
    // Points chosen to straddle one of the coverBlocks() AABBs from
    // arena.ts (center (-3.5, -4.5), half-extents (1, 1.5)).
    const from = { x: -6, y: SIM_CONSTANTS.EYE_HEIGHT, z: -4.5 };
    const to = { x: 0, y: SIM_CONSTANTS.EYE_HEIGHT, z: -4.5 };
    expect(los(from, to, map).clear).toBe(false);
  });
});

describe('spawnFacingYaw()', () => {
  it('seat 0 faces yaw 0, seat 1 faces yaw PI (matches original ArenaRoom.ts spawn behavior)', () => {
    expect(spawnFacingYaw(0)).toBe(0);
    expect(spawnFacingYaw(1)).toBe(Math.PI);
  });
});
