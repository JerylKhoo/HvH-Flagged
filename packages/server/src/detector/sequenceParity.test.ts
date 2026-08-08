/**
 * Cross-language parity: `sequenceWindow.ts` vs `detector-train/sequence_features.py`.
 *
 * The model is trained by the Python extractor and served by the TypeScript
 * one. Nothing at runtime checks that the two agree — if a channel's units,
 * sign, or position drift apart, inference silently scores a different
 * quantity than the one the weights were fitted to. No test in either
 * language catches that on its own, and the symptom is not a crash but a
 * plausible-looking wrong number.
 *
 * The vectors below were produced by running the four tick records described
 * in `FIXTURE_INPUTS` through `sequence_features.extract_sequence`. Cases are
 * chosen to exercise the parts most likely to diverge: the +/-pi seam, the
 * first-tick zero rule, clamping past weapon range, and the boolean channels.
 *
 * If this test fails after an intentional change, regenerate the expectations
 * from the Python side rather than editing them by hand — hand-editing would
 * defeat the entire point of the fixture.
 */

import { describe, expect, it } from 'vitest';
import {
  SEQUENCE_FEATURE_COUNT,
  SequenceWindow,
  tickFeatures,
  type SequenceTickInput
} from './sequenceWindow.js';

const FIXTURE_INPUTS: SequenceTickInput[] = [
  {
    yaw: 0.5,
    pitch: 0,
    posX: 1.0,
    posZ: 0,
    enemyPosX: 0,
    enemyPosZ: 10,
    enemyVisible: true,
    targetOccluded: false,
    moveSpeed: 3.0,
    fired: false,
    didHit: false,
    distanceToEnemy: 10
  },
  {
    yaw: 0.2,
    pitch: 0,
    posX: 1.5,
    posZ: 0,
    enemyPosX: 2.0,
    enemyPosZ: 10,
    enemyVisible: true,
    targetOccluded: false,
    moveSpeed: 6.0,
    fired: true,
    didHit: true,
    distanceToEnemy: 25
  },
  {
    // Crosses the -pi seam relative to the next tick. Fires and MISSES, so
    // the rate channels see a 50% hit rate on the following tick.
    yaw: -3.1,
    pitch: 0.3,
    posX: 0,
    posZ: 0,
    enemyPosX: -4.0,
    enemyPosZ: 10,
    enemyVisible: false,
    targetOccluded: true,
    moveSpeed: 0,
    fired: true,
    didHit: false,
    distanceToEnemy: 60
  },
  {
    // Beyond weapon range and above max speed: both must clamp to 1.
    yaw: 3.1,
    pitch: -0.2,
    posX: 0,
    posZ: 0,
    enemyPosX: 0,
    enemyPosZ: -8.0,
    enemyVisible: true,
    targetOccluded: false,
    moveSpeed: 9.0,
    fired: false,
    didHit: false,
    distanceToEnemy: 200
  }
];

/**
 * Emitted by `sequence_features.extract_sequence(FIXTURE_INPUTS)` — the full
 * four-tick sequence, so the rate channels (which need history) are covered
 * as well as the per-tick geometry.
 */
const PYTHON_REFERENCE: number[][] = [
  [
    0.0, 0.0, 0.0, -0.5996686525, 0.0, 0.5996686525, 0.0, 1.0, 0.0, 0.0, 0.0, 0.1, 0.5,
    0.0, 0.0
  ],
  [
    -0.3, 0.0, 515.6620156177, -0.1500416043, 0.0, 0.1500416043, -0.4496270482, 1.0, 0.0,
    1.0, 1.0, 0.25, 1.0, 0.0, 0.0
  ],
  [
    2.9831853072, 0.3, 5153.5810307048, 2.7194936229, -0.3, 2.735990783, 2.5859491788,
    0.0, 1.0, 1.0, 0.0, 0.6, 0.0, 0.2, 1.0
  ],
  [
    -0.0831853072, -0.5, 871.2497586797, 0.0415926536, 0.2, 0.2042790954, -2.5317116876,
    1.0, 0.0, 0.0, 0.0, 1.0, 1.0, 0.4, 0.5
  ]
];

describe('sequence feature parity with the Python trainer', () => {
  it('matches the Python extractor on EVERY tick and channel', () => {
    // The whole-sequence comparison, which is the one that matters: it runs
    // the same path the server uses in production (SequenceWindow.push,
    // including the shot-history bookkeeping) rather than calling the
    // per-tick function in isolation.
    const window = new SequenceWindow(FIXTURE_INPUTS.length);
    for (const tick of FIXTURE_INPUTS) window.push(tick);

    const tensor = window.toTensorData();
    expect(tensor).not.toBeNull();

    PYTHON_REFERENCE.forEach((expectedRow, tickIndex) => {
      expectedRow.forEach((expectedValue, channel) => {
        const actual = (tensor as Float32Array)[
          tickIndex * SEQUENCE_FEATURE_COUNT + channel
        ];
        // float32 storage, so compare at single-precision tolerance rather
        // than the float64 precision Python printed at.
        expect(actual).toBeCloseTo(expectedValue, 4);
      });
    });
  });

  it('matches the Python extractor on the first tick (zero-difference rule)', () => {
    const actual = tickFeatures(FIXTURE_INPUTS[0] as SequenceTickInput, null);
    const expected = PYTHON_REFERENCE[0] as number[];
    expect(actual).toHaveLength(expected.length);
    actual.forEach((value, index) => {
      expect(value).toBeCloseTo(expected[index] as number, 6);
    });
  });

  it('derives the rate channels from shot history, matching Python exactly', () => {
    // Tick 2: one prior shot which hit -> fire rate 1/5, hit rate 1/1.
    // Tick 3: two prior shots, one hit -> fire rate 2/5, hit rate 1/2.
    // These only differ from zero if the window tracks history correctly,
    // so they are the channels most likely to silently diverge.
    const window = new SequenceWindow(FIXTURE_INPUTS.length);
    for (const tick of FIXTURE_INPUTS) window.push(tick);
    const tensor = window.toTensorData() as Float32Array;

    const fireRateAt = (tick: number): number =>
      tensor[tick * SEQUENCE_FEATURE_COUNT + 13] as number;
    const hitRateAt = (tick: number): number =>
      tensor[tick * SEQUENCE_FEATURE_COUNT + 14] as number;

    expect(fireRateAt(2)).toBeCloseTo(0.2, 5);
    expect(hitRateAt(2)).toBeCloseTo(1.0, 5);
    expect(fireRateAt(3)).toBeCloseTo(0.4, 5);
    expect(hitRateAt(3)).toBeCloseTo(0.5, 5);
  });

  it('wraps the +/-pi seam to a small delta, exactly as Python does', () => {
    // Ticks 3 -> 4 cross the seam: -3.10 to +3.10 is a 0.083 rad move, not
    // 6.2. Both implementations must agree, or honest players who spin past
    // north score differently in training than in production.
    const features = tickFeatures(
      FIXTURE_INPUTS[3] as SequenceTickInput,
      FIXTURE_INPUTS[2] as SequenceTickInput
    );
    const dYaw = features[0] as number;
    expect(Math.abs(dYaw)).toBeLessThan(0.09);
    // Python's `extract_sequence` emits exactly this for the same pair. The
    // sign is negative because turning from -3.10 to +3.10 takes the SHORT
    // way round, which is the negative direction.
    expect(dYaw).toBeCloseTo(-0.08318530717958694, 9);
  });

  it('clamps distance and move speed to 1 past their maxima', () => {
    const features = tickFeatures(
      FIXTURE_INPUTS[3] as SequenceTickInput,
      FIXTURE_INPUTS[2] as SequenceTickInput
    );
    expect(features[11]).toBe(1);
    expect(features[12]).toBe(1);
  });
});
