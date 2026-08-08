/**
 * The on-screen suspicion gauge (§9) must show PROGRESS TOWARD A FLAG, not
 * the raw model score.
 *
 * Playtest that motivated this: two demonstrably honest players read 62% and
 * 69% suspicion in a live match. Neither was ever close to being flagged —
 * the threshold is 93.8% AND requires 90 consecutive ticks above it — but the
 * gauge said otherwise. A meter that tells honest players they are nearly
 * caught is worse than no meter, and it also wastes the §9 drama: a real
 * cheat sitting at 96% barely moved the bar past an honest player's reading.
 *
 * The mapping under test:
 *   below threshold  -> lower 60% of the bar, scaled linearly
 *   above threshold  -> upper 40% fills with the sustained streak's progress
 *   flagged          -> 1.0
 */

import { describe, expect, it } from 'vitest';
import { LiveDetectorTracker, type DetectorModel } from '../../src/detector.js';

const THRESHOLD = 0.938;
const SUSTAIN_TICKS = 90;
const PLAYER = 'p1';

function stubModel(score: number): DetectorModel {
  return {
    scoreWindow: async () => score,
    dispose: async () => {}
  } as unknown as DetectorModel;
}

/**
 * Builds a tracker with a known score/streak already in place. Reaches into
 * the tracker's internals deliberately: driving 90+ real ticks through the
 * feature extractor per case would test the extractor, not the mapping this
 * file is about.
 */
function gaugeFor(score: number, ticksAboveThreshold: number): number {
  const tracker = new LiveDetectorTracker(stubModel(score), THRESHOLD, SUSTAIN_TICKS);
  const internals = tracker as unknown as {
    latestSuspicion: Map<string, number>;
    consecutiveAboveThreshold: Map<string, number>;
  };
  internals.latestSuspicion.set(PLAYER, score);
  internals.consecutiveAboveThreshold.set(PLAYER, ticksAboveThreshold);
  return tracker.getGaugeValue(PLAYER);
}

describe('suspicion gauge value', () => {
  it('reads 0 for a player the detector has never scored', () => {
    const tracker = new LiveDetectorTracker(stubModel(0), THRESHOLD, SUSTAIN_TICKS);
    expect(tracker.getGaugeValue('never-seen')).toBe(0);
  });

  it('keeps ordinary honest play well under half the bar', () => {
    // The two readings measured live in an honest match.
    expect(gaugeFor(0.62, 0)).toBeLessThan(0.5);
    expect(gaugeFor(0.69, 0)).toBeLessThan(0.5);
  });

  it('never reaches the top of the bar on score alone, however high', () => {
    // Just below threshold is still only 60% of the bar — the remaining 40%
    // can ONLY be earned by sustaining, which is the second gate.
    expect(gaugeFor(THRESHOLD - 0.001, 0)).toBeCloseTo(0.6, 2);
  });

  it('rises monotonically with the raw score below the threshold', () => {
    const readings = [0, 0.2, 0.4, 0.6, 0.8, 0.9].map((s) => gaugeFor(s, 0));
    for (let i = 1; i < readings.length; i += 1) {
      expect(readings[i]!).toBeGreaterThan(readings[i - 1]!);
    }
  });

  it('fills the top of the bar as a sustained streak builds', () => {
    const cheatScore = 0.96;
    expect(gaugeFor(cheatScore, 0)).toBeCloseTo(0.6, 2);
    expect(gaugeFor(cheatScore, SUSTAIN_TICKS / 2)).toBeCloseTo(0.8, 2);
    expect(gaugeFor(cheatScore, SUSTAIN_TICKS)).toBeCloseTo(1, 2);
  });

  it('clamps at 1 rather than overflowing past a completed streak', () => {
    expect(gaugeFor(0.99, SUSTAIN_TICKS * 3)).toBe(1);
  });

  it('separates a real cheat from honest play by a wide margin', () => {
    const honest = gaugeFor(0.69, 0);
    const cheating = gaugeFor(0.96, SUSTAIN_TICKS * 0.75);
    // The §9 drama requirement: a cheat being caught must look obviously
    // different from an honest player, not 20 points away on the same bar.
    expect(cheating - honest).toBeGreaterThan(0.4);
  });
});
