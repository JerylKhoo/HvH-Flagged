/**
 * Threshold-reading logic (§8: "Read the threshold from env, never
 * hardcode. Expose it as tunable"). Covers: default when unset, parsing a
 * valid override, and falling back safely on a garbage value rather than
 * ever feeding NaN/out-of-range into flagging comparisons.
 */

import { describe, expect, it } from 'vitest';
import { DEFAULT_FLAG_THRESHOLD, readFlagThreshold } from '../../src/detector.js';

describe('detector.ts — readFlagThreshold', () => {
  it('defaults to the conservative ~0.1% FPR operating point (0.9437) when DETECTOR_FLAG_THRESHOLD is unset', () => {
    expect(readFlagThreshold({})).toBe(DEFAULT_FLAG_THRESHOLD);
    expect(DEFAULT_FLAG_THRESHOLD).toBe(0.9437);
  });

  it('defaults when DETECTOR_FLAG_THRESHOLD is an empty string', () => {
    expect(readFlagThreshold({ DETECTOR_FLAG_THRESHOLD: '' })).toBe(DEFAULT_FLAG_THRESHOLD);
  });

  it('reads a valid override from the environment (never the sklearn 0.5 default by accident)', () => {
    expect(readFlagThreshold({ DETECTOR_FLAG_THRESHOLD: '0.524' })).toBeCloseTo(0.524, 10);
    expect(readFlagThreshold({ DETECTOR_FLAG_THRESHOLD: '0.05' })).toBeCloseTo(0.05, 10);
  });

  it('falls back to the default on a non-numeric value rather than propagating NaN', () => {
    expect(readFlagThreshold({ DETECTOR_FLAG_THRESHOLD: 'not-a-number' })).toBe(DEFAULT_FLAG_THRESHOLD);
  });

  it('falls back to the default on an out-of-[0,1]-range value', () => {
    expect(readFlagThreshold({ DETECTOR_FLAG_THRESHOLD: '1.5' })).toBe(DEFAULT_FLAG_THRESHOLD);
    expect(readFlagThreshold({ DETECTOR_FLAG_THRESHOLD: '-0.1' })).toBe(DEFAULT_FLAG_THRESHOLD);
  });

  it('accepts the documented boundary operating points from .env.example', () => {
    expect(readFlagThreshold({ DETECTOR_FLAG_THRESHOLD: '0.9437' })).toBeCloseTo(0.9437, 10);
    expect(readFlagThreshold({ DETECTOR_FLAG_THRESHOLD: '0.7357' })).toBeCloseTo(0.7357, 10);
    expect(readFlagThreshold({ DETECTOR_FLAG_THRESHOLD: '0.5799' })).toBeCloseTo(0.5799, 10);
  });
});
