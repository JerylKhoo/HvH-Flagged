/**
 * Headless tests for `Gauges.tsx`'s pure suspicion-threshold logic:
 * clamping, severity classification, and threshold-crossing detection.
 * Deliberately does NOT render the `<Gauges>`/`<PlayerGauge>` React
 * components — no DOM/React Testing Library is wired into this package's
 * `vitest.config.ts` (node environment, no jsdom) — see this task's final
 * report for what a human must verify visually in a browser instead.
 */

import { describe, expect, it } from 'vitest';
import {
  classifySuspicion,
  clampSuspicion,
  didCrossThreshold,
  severityColor,
  SUSPICION_FLAG_THRESHOLD,
  SUSPICION_WARN_THRESHOLD
} from './Gauges.js';

describe('clampSuspicion', () => {
  it('passes through in-range values unchanged', () => {
    expect(clampSuspicion(0.42)).toBe(0.42);
  });

  it('clamps above 1 down to 1', () => {
    expect(clampSuspicion(5)).toBe(1);
  });

  it('clamps below 0 up to 0', () => {
    expect(clampSuspicion(-3)).toBe(0);
  });

  it('treats NaN/Infinity as the minimum, never trusting an untrusted network value', () => {
    expect(clampSuspicion(Number.NaN)).toBe(0);
    expect(clampSuspicion(Number.POSITIVE_INFINITY)).toBe(0);
  });
});

describe('classifySuspicion', () => {
  it('is "safe" below the warn threshold', () => {
    expect(classifySuspicion(SUSPICION_WARN_THRESHOLD - 0.01)).toBe('safe');
    expect(classifySuspicion(0)).toBe('safe');
  });

  it('is "warn" at/above the warn threshold and below the flag threshold', () => {
    expect(classifySuspicion(SUSPICION_WARN_THRESHOLD)).toBe('warn');
    expect(classifySuspicion(SUSPICION_FLAG_THRESHOLD - 0.001)).toBe('warn');
  });

  it('is "flagged" at/above the flag threshold', () => {
    expect(classifySuspicion(SUSPICION_FLAG_THRESHOLD)).toBe('flagged');
    expect(classifySuspicion(1)).toBe('flagged');
  });

  it('clamps out-of-range input before classifying', () => {
    expect(classifySuspicion(50)).toBe('flagged');
    expect(classifySuspicion(-50)).toBe('safe');
  });
});

describe('severityColor', () => {
  it('returns a distinct color per severity band', () => {
    const safe = severityColor('safe');
    const warn = severityColor('warn');
    const flagged = severityColor('flagged');
    expect(new Set([safe, warn, flagged]).size).toBe(3);
  });
});

describe('didCrossThreshold — the "obvious dramatic beat" logic', () => {
  it('is false on the very first reading (no previous value to compare against)', () => {
    expect(didCrossThreshold(null, 0.9)).toBe(false);
  });

  it('is true when escalating from safe to warn', () => {
    expect(didCrossThreshold(0.1, SUSPICION_WARN_THRESHOLD)).toBe(true);
  });

  it('is true when escalating from warn to flagged', () => {
    expect(didCrossThreshold(SUSPICION_WARN_THRESHOLD, SUSPICION_FLAG_THRESHOLD)).toBe(true);
  });

  it('is true when jumping straight from safe to flagged in one tick', () => {
    expect(didCrossThreshold(0.1, SUSPICION_FLAG_THRESHOLD)).toBe(true);
  });

  it('is false when staying within the same band', () => {
    expect(didCrossThreshold(0.1, 0.2)).toBe(false);
    expect(didCrossThreshold(SUSPICION_WARN_THRESHOLD, SUSPICION_WARN_THRESHOLD + 0.05)).toBe(false);
  });

  it('is false when de-escalating (dropping back down a band is not a "crossing" beat)', () => {
    expect(didCrossThreshold(SUSPICION_FLAG_THRESHOLD, SUSPICION_WARN_THRESHOLD)).toBe(false);
    expect(didCrossThreshold(0.9, 0.1)).toBe(false);
  });

  it('is false when the value is exactly unchanged', () => {
    expect(didCrossThreshold(0.5, 0.5)).toBe(false);
  });
});
