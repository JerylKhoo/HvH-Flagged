/**
 * `sequenceWindow` — the TS mirror of `detector-train/sequence_features.py`.
 *
 * The channel layout is positional: the model reads channel 7 as
 * "enemy_visible" because that is where it sat during training, not because
 * anything at runtime says so. A reordering or a units mismatch between the
 * two implementations therefore produces confident nonsense instead of an
 * error. These tests pin the contract that no test could otherwise catch.
 */

import { describe, expect, it } from 'vitest';
import {
  SEQUENCE_FEATURE_COUNT,
  SEQUENCE_FEATURE_NAMES,
  SequenceWindow,
  tickFeatures,
  wrapAngle,
  type SequenceTickInput
} from './sequenceWindow.js';

function makeTick(overrides: Partial<SequenceTickInput> = {}): SequenceTickInput {
  return {
    yaw: 0,
    pitch: 0,
    posX: 0,
    posZ: 0,
    enemyPosX: 0,
    enemyPosZ: 10,
    enemyVisible: true,
    targetOccluded: false,
    moveSpeed: 0,
    fired: false,
    didHit: false,
    distanceToEnemy: 10,
    ...overrides
  };
}

describe('wrapAngle', () => {
  it('leaves angles already inside (-pi, pi] unchanged', () => {
    expect(wrapAngle(0)).toBeCloseTo(0, 9);
    expect(wrapAngle(1.5)).toBeCloseTo(1.5, 9);
    expect(wrapAngle(-1.5)).toBeCloseTo(-1.5, 9);
  });

  it('wraps a seam crossing to a SMALL delta, not a ~2pi flick', () => {
    // The bug this prevents: a player turning from +179deg to -179deg moved
    // 2 degrees, but the naive difference is 358 degrees — which the model
    // reads as an inhumanly fast flick and flags an honest player for.
    const justUnderPi = Math.PI - 0.02;
    const justOverNegativePi = -Math.PI + 0.02;
    const naive = justOverNegativePi - justUnderPi;
    expect(Math.abs(naive)).toBeGreaterThan(6);
    expect(Math.abs(wrapAngle(naive))).toBeLessThan(0.05);
  });
});

describe('tickFeatures', () => {
  it('emits exactly one value per declared channel', () => {
    expect(tickFeatures(makeTick(), null)).toHaveLength(SEQUENCE_FEATURE_COUNT);
    expect(SEQUENCE_FEATURE_NAMES).toHaveLength(SEQUENCE_FEATURE_COUNT);
  });

  it('zeroes every difference term on the first tick of a window', () => {
    const features = tickFeatures(makeTick({ yaw: 2.0 }), null);
    expect(features[0]).toBe(0); // d_yaw_rad
    expect(features[1]).toBe(0); // d_pitch_rad
    expect(features[2]).toBe(0); // angular_speed_deg_s
    expect(features[6]).toBe(0); // d_abs_aim_error
  });

  it('reports zero aim error when looking straight at the enemy', () => {
    // Enemy at +Z, yaw 0 means facing +Z under atan2(dx, dz).
    const features = tickFeatures(makeTick({ enemyPosX: 0, enemyPosZ: 10 }), null);
    expect(features[3]).toBeCloseTo(0, 6); // yaw_error_to_enemy
    expect(features[5]).toBeCloseTo(0, 6); // abs_aim_error
  });

  it('reports a signed aim error that shrinks as the player turns on target', () => {
    const offTarget = tickFeatures(makeTick({ yaw: 0.5 }), null);
    const onTarget = tickFeatures(makeTick({ yaw: 0.1 }), null);
    expect(Math.abs(offTarget[5] as number)).toBeGreaterThan(Math.abs(onTarget[5] as number));
  });

  it('makes d_abs_aim_error negative while converging onto the target', () => {
    // Converging is the aimbot-shaped half of the signal: error decreasing
    // fast and monotonically is what a snap looks like in this channel.
    const previous = makeTick({ yaw: 0.5 });
    const current = makeTick({ yaw: 0.2 });
    const features = tickFeatures(current, previous);
    expect(features[6] as number).toBeLessThan(0);
  });

  it('normalizes distance and move speed into [0,1], clamping beyond range', () => {
    const features = tickFeatures(
      makeTick({ distanceToEnemy: 100_000, moveSpeed: 100_000 }),
      null
    );
    expect(features[11]).toBe(1); // norm_distance
    expect(features[12]).toBe(1); // norm_move_speed
  });

  it('encodes the boolean channels as 0/1 in their declared positions', () => {
    const features = tickFeatures(
      makeTick({ enemyVisible: true, targetOccluded: true, fired: true, didHit: true }),
      null
    );
    expect(features[7]).toBe(1); // enemy_visible
    expect(features[8]).toBe(1); // target_occluded
    expect(features[9]).toBe(1); // fired
    expect(features[10]).toBe(1); // did_hit
  });
});

describe('SequenceWindow', () => {
  it('rejects a non-positive window width rather than failing later at inference', () => {
    expect(() => new SequenceWindow(0)).toThrow();
    expect(() => new SequenceWindow(1.5)).toThrow();
  });

  it('withholds a tensor until the window is full', () => {
    const window = new SequenceWindow(4);
    for (let i = 0; i < 3; i += 1) {
      window.push(makeTick());
      expect(window.isFull()).toBe(false);
      expect(window.toTensorData()).toBeNull();
    }
    window.push(makeTick());
    expect(window.isFull()).toBe(true);
    expect(window.toTensorData()).not.toBeNull();
  });

  it('produces a flat [T*F] tensor payload', () => {
    const window = new SequenceWindow(5);
    for (let i = 0; i < 5; i += 1) window.push(makeTick());
    expect(window.toTensorData()).toHaveLength(5 * SEQUENCE_FEATURE_COUNT);
  });

  it('evicts the oldest tick so the payload stays fixed-width', () => {
    const window = new SequenceWindow(3);
    for (let i = 0; i < 50; i += 1) window.push(makeTick({ yaw: i * 0.01 }));
    expect(window.toTensorData()).toHaveLength(3 * SEQUENCE_FEATURE_COUNT);
  });

  it('substitutes 0 for a non-finite feature instead of passing NaN to the model', () => {
    // A NaN reaching onnxruntime does not throw — it yields a
    // confident-looking garbage probability, which is how an honest player
    // once read 1.00. Substitution keeps the failure visible-as-zero.
    const window = new SequenceWindow(2);
    window.push(makeTick());
    window.push(makeTick({ yaw: Number.NaN, distanceToEnemy: Number.NaN }));
    const tensor = window.toTensorData();
    expect(tensor).not.toBeNull();
    expect(Array.from(tensor as Float32Array).every(Number.isFinite)).toBe(true);
  });

  it('clears buffered ticks on reset', () => {
    const window = new SequenceWindow(2);
    window.push(makeTick());
    window.push(makeTick());
    expect(window.isFull()).toBe(true);
    window.reset();
    expect(window.isFull()).toBe(false);
    expect(window.toTensorData()).toBeNull();
  });
});
