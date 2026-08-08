import { describe, expect, it } from 'vitest';
import { raycastAABB, raycastCapsule, raycastWalls } from '../src/raycast.js';
import type { AABB, Capsule, Ray } from '../src/state.js';

const box: AABB = {
  min: { x: -1, y: 0, z: -1 },
  max: { x: 1, y: 2, z: 1 }
};

describe('raycastAABB (slab method)', () => {
  it('hits a box straight ahead', () => {
    const ray: Ray = { origin: { x: -5, y: 1, z: 0 }, direction: { x: 1, y: 0, z: 0 } };
    const result = raycastAABB(ray, box, 100);
    expect(result.hit).toBe(true);
    expect(result.distance).toBeCloseTo(4, 5);
    expect(result.point).not.toBeNull();
    expect(result.point!.x).toBeCloseTo(-1, 5);
  });

  it('misses a box entirely offset from the ray', () => {
    const ray: Ray = { origin: { x: -5, y: 10, z: 0 }, direction: { x: 1, y: 0, z: 0 } };
    const result = raycastAABB(ray, box, 100);
    expect(result.hit).toBe(false);
    expect(result.point).toBeNull();
    expect(result.distance).toBe(Infinity);
  });

  it('handles a ray parallel to a slab axis and outside the slab (miss)', () => {
    // Direction has zero x-component and origin is outside x range of box.
    const ray: Ray = { origin: { x: 5, y: 1, z: 0 }, direction: { x: 0, y: 0, z: 1 } };
    const result = raycastAABB(ray, box, 100);
    expect(result.hit).toBe(false);
  });

  it('handles a ray parallel to a slab axis and inside the slab range (may hit other slabs)', () => {
    // x is fixed at 0 (inside box x-range), moving along z: should pass through box.
    const ray: Ray = { origin: { x: 0, y: 1, z: -5 }, direction: { x: 0, y: 0, z: 1 } };
    const result = raycastAABB(ray, box, 100);
    expect(result.hit).toBe(true);
    expect(result.distance).toBeCloseTo(4, 5);
  });

  it('reports a hit at distance 0 when the ray origin starts inside the AABB', () => {
    const ray: Ray = { origin: { x: 0, y: 1, z: 0 }, direction: { x: 1, y: 0, z: 0 } };
    const result = raycastAABB(ray, box, 100);
    expect(result.hit).toBe(true);
    expect(result.distance).toBeCloseTo(0, 5);
  });

  it('does not report hits behind the ray origin', () => {
    // Box is behind the ray (ray points away from box).
    const ray: Ray = { origin: { x: 5, y: 1, z: 0 }, direction: { x: 1, y: 0, z: 0 } };
    const result = raycastAABB(ray, box, 100);
    expect(result.hit).toBe(false);
  });

  it('respects maxDistance — a hit beyond maxDistance is reported as a miss', () => {
    const ray: Ray = { origin: { x: -5, y: 1, z: 0 }, direction: { x: 1, y: 0, z: 0 } };
    const result = raycastAABB(ray, box, 2); // box starts at distance 4, out of range
    expect(result.hit).toBe(false);
  });

  it('handles a zero-length ray direction as no hit unless already inside (degenerate case)', () => {
    const ray: Ray = { origin: { x: -5, y: 1, z: 0 }, direction: { x: 0, y: 0, z: 0 } };
    const result = raycastAABB(ray, box, 100);
    expect(result.hit).toBe(false);
  });
});

describe('raycastCapsule (closest-point-on-segment)', () => {
  const capsule: Capsule = { base: { x: 5, y: 0, z: 0 }, height: 1.8, radius: 0.4 };

  it('hits a capsule straight on through its body', () => {
    const ray: Ray = { origin: { x: 0, y: 0.9, z: 0 }, direction: { x: 1, y: 0, z: 0 } };
    const result = raycastCapsule(ray, capsule, 100);
    expect(result.hit).toBe(true);
    expect(result.distance).toBeCloseTo(4.6, 3);
  });

  it('misses a capsule when the ray passes outside its radius', () => {
    const ray: Ray = { origin: { x: 0, y: 0.9, z: 5 }, direction: { x: 1, y: 0, z: 0 } };
    const result = raycastCapsule(ray, capsule, 100);
    expect(result.hit).toBe(false);
  });

  it('grazes a capsule at exactly the radius boundary (tangent)', () => {
    const ray: Ray = { origin: { x: 0, y: 0.9, z: capsule.radius }, direction: { x: 1, y: 0, z: 0 } };
    const result = raycastCapsule(ray, capsule, 100);
    // Tangent hit: allow either a very-near-edge hit or a clean miss, but
    // must not throw and must be internally consistent (point present iff hit).
    if (result.hit) {
      expect(result.point).not.toBeNull();
    } else {
      expect(result.point).toBeNull();
    }
  });

  it('handles zero-length ray as a miss', () => {
    const ray: Ray = { origin: { x: 0, y: 0.9, z: 0 }, direction: { x: 0, y: 0, z: 0 } };
    const result = raycastCapsule(ray, capsule, 100);
    expect(result.hit).toBe(false);
  });

  it('does not hit behind the ray origin', () => {
    const ray: Ray = { origin: { x: 10, y: 0.9, z: 0 }, direction: { x: 1, y: 0, z: 0 } };
    const result = raycastCapsule(ray, capsule, 100);
    expect(result.hit).toBe(false);
  });

  it('hits the capsule top hemisphere region (near head height)', () => {
    const ray: Ray = {
      origin: { x: 0, y: capsule.height - 0.1, z: 0 },
      direction: { x: 1, y: 0, z: 0 }
    };
    const result = raycastCapsule(ray, capsule, 100);
    expect(result.hit).toBe(true);
  });

  it('respects maxDistance', () => {
    const ray: Ray = { origin: { x: 0, y: 0.9, z: 0 }, direction: { x: 1, y: 0, z: 0 } };
    const result = raycastCapsule(ray, capsule, 1); // capsule starts ~4.6 away
    expect(result.hit).toBe(false);
  });
});

describe('raycastWalls', () => {
  const walls: AABB[] = [
    { min: { x: 2, y: 0, z: -1 }, max: { x: 3, y: 2, z: 1 } },
    { min: { x: 6, y: 0, z: -1 }, max: { x: 7, y: 2, z: 1 } }
  ];

  it('returns the nearest hit among multiple walls', () => {
    const ray: Ray = { origin: { x: 0, y: 1, z: 0 }, direction: { x: 1, y: 0, z: 0 } };
    const result = raycastWalls(ray, walls, 100);
    expect(result.hit).toBe(true);
    expect(result.distance).toBeCloseTo(2, 5);
  });

  it('returns a clean miss with distance Infinity and null point when no wall is hit', () => {
    const ray: Ray = { origin: { x: 0, y: 10, z: 0 }, direction: { x: 1, y: 0, z: 0 } };
    const result = raycastWalls(ray, walls, 100);
    expect(result.hit).toBe(false);
    expect(result.distance).toBe(Infinity);
    expect(result.point).toBeNull();
  });

  it('returns a miss when walls list is empty', () => {
    const ray: Ray = { origin: { x: 0, y: 1, z: 0 }, direction: { x: 1, y: 0, z: 0 } };
    const result = raycastWalls(ray, [], 100);
    expect(result.hit).toBe(false);
  });
});
