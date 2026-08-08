import { describe, expect, it } from 'vitest';
import { applySpread, canFire, computeSpreadAngle, resolveHitscan } from '../src/combat.js';
import { createRng } from '../src/rng.js';
import { SIM_CONSTANTS } from '../src/state.js';
import type { AABB, Capsule, PlayerState, Vec3 } from '../src/state.js';

function makePlayer(overrides: Partial<PlayerState> = {}): PlayerState {
  return {
    id: 'p1',
    pos: { x: 0, y: 0, z: 0 },
    yaw: 0,
    pitch: 0,
    vel: { x: 0, y: 0, z: 0 },
    health: 100,
    weapon: 'rifle',
    lastFireTick: -1,
    ammoInMag: SIM_CONSTANTS.MAG_SIZE,
    ammoReserve: SIM_CONSTANTS.RESERVE_AMMO_MAX,
    reloadEndTick: -1,
    ...overrides
  };
}

function normalize(v: Vec3): Vec3 {
  const len = Math.sqrt(v.x * v.x + v.y * v.y + v.z * v.z);
  return { x: v.x / len, y: v.y / len, z: v.z / len };
}

describe('computeSpreadAngle', () => {
  it('stays within [SPREAD_MIN_ANGLE_RAD, SPREAD_MAX_ANGLE_RAD] bounds', () => {
    const angle = computeSpreadAngle({ ticksSinceLastFire: 0, moveSpeed: 10, recoilCompensation: 0 });
    expect(angle).toBeGreaterThanOrEqual(SIM_CONSTANTS.SPREAD_MIN_ANGLE_RAD);
    expect(angle).toBeLessThanOrEqual(SIM_CONSTANTS.SPREAD_MAX_ANGLE_RAD);
  });

  it('widens with higher fire rate (fewer ticks since last fire => more spread)', () => {
    const rapid = computeSpreadAngle({ ticksSinceLastFire: 1, moveSpeed: 0, recoilCompensation: 0 });
    const slow = computeSpreadAngle({ ticksSinceLastFire: 60, moveSpeed: 0, recoilCompensation: 0 });
    expect(rapid).toBeGreaterThan(slow);
  });

  it('widens with movement speed', () => {
    const stationary = computeSpreadAngle({ ticksSinceLastFire: 60, moveSpeed: 0, recoilCompensation: 0 });
    const moving = computeSpreadAngle({
      ticksSinceLastFire: 60,
      moveSpeed: SIM_CONSTANTS.MAX_MOVE_SPEED,
      recoilCompensation: 0
    });
    expect(moving).toBeGreaterThan(stationary);
  });

  it('recoilCompensation=1 collapses spread toward the minimum (this is what act.setRecoilComp erases)', () => {
    const uncompensated = computeSpreadAngle({ ticksSinceLastFire: 1, moveSpeed: SIM_CONSTANTS.MAX_MOVE_SPEED, recoilCompensation: 0 });
    const compensated = computeSpreadAngle({ ticksSinceLastFire: 1, moveSpeed: SIM_CONSTANTS.MAX_MOVE_SPEED, recoilCompensation: 1 });
    expect(compensated).toBeLessThan(uncompensated);
    expect(compensated).toBeCloseTo(SIM_CONSTANTS.SPREAD_MIN_ANGLE_RAD, 5);
  });

  it('is a pure function of its scalar inputs (same inputs => same output)', () => {
    const a = computeSpreadAngle({ ticksSinceLastFire: 3, moveSpeed: 2, recoilCompensation: 0.5 });
    const b = computeSpreadAngle({ ticksSinceLastFire: 3, moveSpeed: 2, recoilCompensation: 0.5 });
    expect(a).toBe(b);
  });
});

describe('applySpread', () => {
  it('returns a normalized direction', () => {
    const rng = createRng(1);
    const result = applySpread({ x: 0, y: 0, z: 1 }, 0.05, rng);
    const len = Math.sqrt(result.direction.x ** 2 + result.direction.y ** 2 + result.direction.z ** 2);
    expect(len).toBeCloseTo(1, 5);
  });

  it('with zero spread angle, returns the original (normalized) direction unchanged', () => {
    const rng = createRng(1);
    const dir = normalize({ x: 1, y: 0, z: 1 });
    const result = applySpread(dir, 0, rng);
    expect(result.direction.x).toBeCloseTo(dir.x, 5);
    expect(result.direction.y).toBeCloseTo(dir.y, 5);
    expect(result.direction.z).toBeCloseTo(dir.z, 5);
  });

  it('advances the RNG state (does not mutate input, returns a new state)', () => {
    const rng = createRng(1);
    const result = applySpread({ x: 0, y: 0, z: 1 }, 0.1, rng);
    expect(result.rng).not.toEqual(rng);
  });

  it('is deterministic for a given rng state and angle', () => {
    const rngA = createRng(555);
    const rngB = createRng(555);
    const a = applySpread({ x: 0, y: 0, z: 1 }, 0.1, rngA);
    const b = applySpread({ x: 0, y: 0, z: 1 }, 0.1, rngB);
    expect(a.direction).toEqual(b.direction);
  });

  it('normalizes a zero-length direction to a default forward vector rather than producing NaN', () => {
    const rng = createRng(1);
    const result = applySpread({ x: 0, y: 0, z: 0 }, 0, rng);
    expect(Number.isFinite(result.direction.x)).toBe(true);
    expect(Number.isFinite(result.direction.y)).toBe(true);
    expect(Number.isFinite(result.direction.z)).toBe(true);
    const len = Math.sqrt(result.direction.x ** 2 + result.direction.y ** 2 + result.direction.z ** 2);
    expect(len).toBeCloseTo(1, 5);
  });

  it('handles a near-vertical aim direction (dir.y close to 1) without NaN in the perturbed basis', () => {
    const rng = createRng(7);
    const straightUp = normalize({ x: 0, y: 1, z: 0 });
    const result = applySpread(straightUp, 0.05, rng);
    expect(Number.isFinite(result.direction.x)).toBe(true);
    expect(Number.isFinite(result.direction.y)).toBe(true);
    expect(Number.isFinite(result.direction.z)).toBe(true);
    const len = Math.sqrt(result.direction.x ** 2 + result.direction.y ** 2 + result.direction.z ** 2);
    expect(len).toBeCloseTo(1, 5);
  });

  it('perturbation stays within the requested cone half-angle', () => {
    let rng = createRng(42);
    const dir: Vec3 = { x: 0, y: 0, z: 1 };
    const spreadAngle = 0.05; // radians
    for (let i = 0; i < 200; i++) {
      const result = applySpread(dir, spreadAngle, rng);
      rng = result.rng;
      const cosAngle = result.direction.x * dir.x + result.direction.y * dir.y + result.direction.z * dir.z;
      const angle = Math.acos(Math.min(1, Math.max(-1, cosAngle)));
      // Allow small numerical slack.
      expect(angle).toBeLessThanOrEqual(spreadAngle + 1e-6);
    }
  });
});

describe('resolveHitscan', () => {
  const targetCapsule: Capsule = { base: { x: 5, y: 0, z: 0 }, height: 1.8, radius: 0.4 };

  it('hits the target capsule when aimed directly at it with no walls', () => {
    const result = resolveHitscan({
      origin: { x: 0, y: 0.9, z: 0 },
      direction: { x: 1, y: 0, z: 0 },
      targetCapsule,
      walls: [],
      maxRange: SIM_CONSTANTS.RIFLE_RANGE
    });
    expect(result.didHit).toBe(true);
    expect(result.distance).toBeCloseTo(4.6, 3);
  });

  it('misses when aimed away from the target', () => {
    const result = resolveHitscan({
      origin: { x: 0, y: 0.9, z: 0 },
      direction: { x: -1, y: 0, z: 0 },
      targetCapsule,
      walls: [],
      maxRange: SIM_CONSTANTS.RIFLE_RANGE
    });
    expect(result.didHit).toBe(false);
    expect(result.point).toBeNull();
  });

  it('a wall between shooter and target blocks the hit (wall occlusion wins)', () => {
    const walls: AABB[] = [{ min: { x: 2, y: 0, z: -1 }, max: { x: 2.5, y: 2, z: 1 } }];
    const result = resolveHitscan({
      origin: { x: 0, y: 0.9, z: 0 },
      direction: { x: 1, y: 0, z: 0 },
      targetCapsule,
      walls,
      maxRange: SIM_CONSTANTS.RIFLE_RANGE
    });
    expect(result.didHit).toBe(false);
  });

  it('respects maxRange — a target beyond range is not hit', () => {
    const result = resolveHitscan({
      origin: { x: 0, y: 0.9, z: 0 },
      direction: { x: 1, y: 0, z: 0 },
      targetCapsule,
      walls: [],
      maxRange: 2 // target is ~4.6 away
    });
    expect(result.didHit).toBe(false);
  });
});

describe('canFire', () => {
  it('allows firing when never fired before (lastFireTick = -1)', () => {
    const player = makePlayer({ lastFireTick: -1 });
    expect(canFire(player, 0)).toBe(true);
  });

  it('disallows firing before the fire-rate interval has elapsed', () => {
    const player = makePlayer({ lastFireTick: 10 });
    expect(canFire(player, 10 + SIM_CONSTANTS.RIFLE_FIRE_INTERVAL_TICKS - 1)).toBe(false);
  });

  it('allows firing once the fire-rate interval has elapsed', () => {
    const player = makePlayer({ lastFireTick: 10 });
    expect(canFire(player, 10 + SIM_CONSTANTS.RIFLE_FIRE_INTERVAL_TICKS)).toBe(true);
  });
});
