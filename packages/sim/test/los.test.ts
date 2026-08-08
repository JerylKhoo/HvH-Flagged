import { describe, expect, it } from 'vitest';
import { los } from '../src/los.js';
import type { MapGeometry } from '../src/state.js';

const emptyMap: MapGeometry = { walls: [] };

const wallMap: MapGeometry = {
  walls: [{ min: { x: -0.5, y: 0, z: -5 }, max: { x: 0.5, y: 3, z: 5 } }]
};

describe('los (line of sight)', () => {
  it('is clear with no walls in the map', () => {
    const result = los({ x: -5, y: 1, z: 0 }, { x: 5, y: 1, z: 0 }, emptyMap);
    expect(result.clear).toBe(true);
    expect(result.hitWall).toBeNull();
  });

  it('is blocked when a wall sits between the two points', () => {
    const result = los({ x: -5, y: 1, z: 0 }, { x: 5, y: 1, z: 0 }, wallMap);
    expect(result.clear).toBe(false);
    expect(result.hitWall).not.toBeNull();
  });

  it('is clear when the wall is behind both points (not between them)', () => {
    const result = los({ x: 10, y: 1, z: 0 }, { x: 20, y: 1, z: 0 }, wallMap);
    expect(result.clear).toBe(true);
    expect(result.hitWall).toBeNull();
  });

  it('is clear when the target is closer than the wall', () => {
    const result = los({ x: -5, y: 1, z: 0 }, { x: -1, y: 1, z: 0 }, wallMap);
    expect(result.clear).toBe(true);
  });

  it('is symmetric: LOS from A to B matches LOS from B to A (blocked case)', () => {
    const ab = los({ x: -5, y: 1, z: 0 }, { x: 5, y: 1, z: 0 }, wallMap);
    const ba = los({ x: 5, y: 1, z: 0 }, { x: -5, y: 1, z: 0 }, wallMap);
    expect(ab.clear).toBe(ba.clear);
  });

  it('is symmetric: LOS from A to B matches LOS from B to A (clear case)', () => {
    const ab = los({ x: -5, y: 10, z: 0 }, { x: 5, y: 10, z: 0 }, wallMap);
    const ba = los({ x: 5, y: 10, z: 0 }, { x: -5, y: 10, z: 0 }, wallMap);
    expect(ab.clear).toBe(ba.clear);
    expect(ab.clear).toBe(true);
  });

  it('treats coincident from/to points as trivially clear', () => {
    const result = los({ x: 1, y: 1, z: 1 }, { x: 1, y: 1, z: 1 }, wallMap);
    expect(result.clear).toBe(true);
  });

  it('does not falsely occlude when the target point is exactly at a wall surface (epsilon handling)', () => {
    // Target sits just at the near face of the wall; should not self-occlude.
    const result = los({ x: -5, y: 1, z: 0 }, { x: -0.5, y: 1, z: 0 }, wallMap);
    expect(result.clear).toBe(true);
  });

  it('is blocked when eye and target are on opposite sides of a wall vertically clipped', () => {
    // Wall spans y in [0,3]; a shot well above the wall should be clear.
    const result = los({ x: -5, y: 5, z: 0 }, { x: 5, y: 5, z: 0 }, wallMap);
    expect(result.clear).toBe(true);
  });
});
