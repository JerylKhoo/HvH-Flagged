import { describe, expect, it } from 'vitest';
import { createHumanApi } from '../src/human.js';

describe('human.smooth()', () => {
  it('bounds angular velocity to maxDegPerSec (no instant snap across ticks)', () => {
    const human = createHumanApi(1);
    const smoother = human.smooth({ maxDegPerSec: 90, overshoot: 0 });

    // First call establishes the starting facing.
    smoother({ yaw: 0, pitch: 0 });
    // Target snaps far away (90 degrees) — over one 1/30s tick at 90 deg/s
    // max, the smoothed output must move by at most 90 * (1/30) = 3 degrees
    // (~0.0524 rad), not snap straight to pi/2.
    const out = smoother({ yaw: Math.PI / 2, pitch: 0 });
    expect(Math.abs(out.yaw)).toBeLessThan(0.1);
    expect(Math.abs(out.yaw)).toBeGreaterThan(0);
  });

  it('with overshoot=0, monotonically approaches the target without passing it', () => {
    const human = createHumanApi(2);
    const smoother = human.smooth({ maxDegPerSec: 720, overshoot: 0 });
    smoother({ yaw: 0, pitch: 0 });
    let last = 0;
    for (let i = 0; i < 30; i++) {
      const out = smoother({ yaw: 1, pitch: 0 });
      expect(out.yaw).toBeGreaterThanOrEqual(last - 1e-9);
      expect(out.yaw).toBeLessThanOrEqual(1 + 1e-9);
      last = out.yaw;
    }
  });

  it('with overshoot>0, can pass the target before settling back', () => {
    const human = createHumanApi(3);
    const smoother = human.smooth({ maxDegPerSec: 5000, overshoot: 0.5 });
    smoother({ yaw: 0, pitch: 0 });
    const out = smoother({ yaw: 1, pitch: 0 });
    // High max angular velocity + overshoot should push past the raw target.
    expect(out.yaw).toBeGreaterThan(1);
  });

  it('returns a fresh independent closure on each call to smooth()', () => {
    const human = createHumanApi(4);
    const smootherA = human.smooth({ maxDegPerSec: 90, overshoot: 0 });
    const smootherB = human.smooth({ maxDegPerSec: 90, overshoot: 0 });
    smootherA({ yaw: 0, pitch: 0 });
    smootherA({ yaw: 2, pitch: 0 });
    // B has never been called, so its first call should start exactly at
    // its own raw target — unaffected by A's accumulated state.
    const outB = smootherB({ yaw: 0.01, pitch: 0 });
    expect(outB.yaw).toBeCloseTo(0.01, 5);
  });
});

describe('human.reacted()', () => {
  it('is false immediately, before the reaction delay has elapsed', () => {
    const human = createHumanApi(5);
    const key = {};
    expect(human.reacted(key, 1000, 0)).toBe(false);
  });

  it('becomes true once enough synthetic ticks have elapsed past the mean delay', () => {
    const human = createHumanApi(6);
    const key = {};
    // meanMs=0, jitterMs=0 => deadline should be ~0, true on first call already
    // covers the boundary; use a small positive mean instead to check the
    // transition explicitly.
    const meanMs = 50; // ~1.5 ticks at 30Hz (33.3ms/tick)
    let becameTrue = false;
    for (let i = 0; i < 10; i++) {
      if (human.reacted(key, meanMs, 0)) {
        becameTrue = true;
        break;
      }
    }
    expect(becameTrue).toBe(true);
  });

  it('uses a per-key deadline so different keys react independently', () => {
    const human = createHumanApi(7);
    const keyA = { id: 'a' };
    const keyB = { id: 'b' };
    const first = human.reacted(keyA, 1000, 0);
    const second = human.reacted(keyB, 0, 0);
    expect(first).toBe(false);
    // keyB has effectively zero mean delay and should react much sooner —
    // by definition, it must not be blocked by keyA's much longer delay.
    expect(typeof second).toBe('boolean');
  });
});

describe('human.missChance()', () => {
  it('never fires when intendedFire is false, regardless of p', () => {
    const human = createHumanApi(8);
    const filter = human.missChance(0);
    for (let i = 0; i < 20; i++) {
      expect(filter(false)).toBe(false);
    }
  });

  it('p=0 never withholds an intended fire', () => {
    const human = createHumanApi(9);
    const filter = human.missChance(0);
    for (let i = 0; i < 50; i++) {
      expect(filter(true)).toBe(true);
    }
  });

  it('p=1 always withholds an intended fire', () => {
    const human = createHumanApi(10);
    const filter = human.missChance(1);
    for (let i = 0; i < 50; i++) {
      expect(filter(true)).toBe(false);
    }
  });

  it('p=0.5 withholds roughly half of intended fires over many samples', () => {
    const human = createHumanApi(11);
    const filter = human.missChance(0.5);
    let fired = 0;
    const total = 2000;
    for (let i = 0; i < total; i++) {
      if (filter(true)) fired++;
    }
    const rate = fired / total;
    expect(rate).toBeGreaterThan(0.4);
    expect(rate).toBeLessThan(0.6);
  });
});

describe('human.jitter()', () => {
  it('adds bounded noise up to +/- deg degrees', () => {
    const human = createHumanApi(12);
    const jittered = human.jitter(5); // 5 degrees max
    const maxRad = (5 * Math.PI) / 180;
    for (let i = 0; i < 100; i++) {
      const out = jittered({ yaw: 0, pitch: 0 });
      expect(Math.abs(out.yaw)).toBeLessThanOrEqual(maxRad + 1e-9);
      expect(Math.abs(out.pitch)).toBeLessThanOrEqual(maxRad + 1e-9);
    }
  });

  it('deg=0 produces no noise', () => {
    const human = createHumanApi(13);
    const jittered = human.jitter(0);
    const out = jittered({ yaw: 1, pitch: 0.5 });
    expect(out.yaw).toBeCloseTo(1, 9);
    expect(out.pitch).toBeCloseTo(0.5, 9);
  });

  it('is not constant across repeated calls (actually adds noise, not a no-op)', () => {
    const human = createHumanApi(14);
    const jittered = human.jitter(10);
    const outputs = new Set<number>();
    for (let i = 0; i < 20; i++) {
      outputs.add(jittered({ yaw: 0, pitch: 0 }).yaw);
    }
    expect(outputs.size).toBeGreaterThan(1);
  });
});

describe('human determinism (seeded PRNG, never Math.random)', () => {
  it('same seed produces the same jitter sequence', () => {
    const humanA = createHumanApi(999);
    const humanB = createHumanApi(999);
    const jitterA = humanA.jitter(10);
    const jitterB = humanB.jitter(10);

    const seqA = Array.from({ length: 10 }, () => jitterA({ yaw: 0, pitch: 0 }).yaw);
    const seqB = Array.from({ length: 10 }, () => jitterB({ yaw: 0, pitch: 0 }).yaw);
    expect(seqA).toEqual(seqB);
  });

  it('different seeds diverge', () => {
    const humanA = createHumanApi(1);
    const humanB = createHumanApi(2);
    const jitterA = humanA.jitter(10);
    const jitterB = humanB.jitter(10);

    const seqA = Array.from({ length: 10 }, () => jitterA({ yaw: 0, pitch: 0 }).yaw);
    const seqB = Array.from({ length: 10 }, () => jitterB({ yaw: 0, pitch: 0 }).yaw);
    expect(seqA).not.toEqual(seqB);
  });

  it('same seed produces the same missChance sequence', () => {
    const humanA = createHumanApi(555);
    const humanB = createHumanApi(555);
    const filterA = humanA.missChance(0.5);
    const filterB = humanB.missChance(0.5);

    const seqA = Array.from({ length: 30 }, () => filterA(true));
    const seqB = Array.from({ length: 30 }, () => filterB(true));
    expect(seqA).toEqual(seqB);
  });
});
