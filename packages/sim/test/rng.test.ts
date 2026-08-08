import { describe, expect, it } from 'vitest';
import { createRng, nextFloat } from '../src/rng.js';

describe('rng (mulberry32)', () => {
  it('creates an RngState carrying the given seed', () => {
    const rng = createRng(12345);
    expect(rng.seed).toBe(12345);
  });

  it('produces values in [0, 1)', () => {
    let rng = createRng(1);
    for (let i = 0; i < 1000; i++) {
      const drawn = nextFloat(rng);
      expect(drawn.value).toBeGreaterThanOrEqual(0);
      expect(drawn.value).toBeLessThan(1);
      rng = drawn.rng;
    }
  });

  it('does not mutate the input RngState', () => {
    const rng = createRng(42);
    const frozen = { ...rng };
    nextFloat(rng);
    expect(rng).toEqual(frozen);
  });

  it('is deterministic: same seed produces the same sequence', () => {
    let rngA = createRng(777);
    let rngB = createRng(777);
    const seqA: number[] = [];
    const seqB: number[] = [];
    for (let i = 0; i < 50; i++) {
      const drawnA = nextFloat(rngA);
      const drawnB = nextFloat(rngB);
      seqA.push(drawnA.value);
      seqB.push(drawnB.value);
      rngA = drawnA.rng;
      rngB = drawnB.rng;
    }
    expect(seqA).toEqual(seqB);
  });

  it('diverges for different seeds', () => {
    let rngA = createRng(1);
    let rngB = createRng(2);
    const seqA: number[] = [];
    const seqB: number[] = [];
    for (let i = 0; i < 20; i++) {
      const drawnA = nextFloat(rngA);
      const drawnB = nextFloat(rngB);
      seqA.push(drawnA.value);
      seqB.push(drawnB.value);
      rngA = drawnA.rng;
      rngB = drawnB.rng;
    }
    expect(seqA).not.toEqual(seqB);
  });

  it('threading the returned rng forward advances state (repeated calls on same input give same output)', () => {
    const rng = createRng(99);
    const first = nextFloat(rng);
    const second = nextFloat(rng);
    // Calling nextFloat on the SAME unmutated input twice must give the same value.
    expect(first.value).toBe(second.value);
  });

  it('never returns NaN or values outside [0,1) across many seeds', () => {
    for (let seed = 0; seed < 20; seed++) {
      let rng = createRng(seed);
      for (let i = 0; i < 100; i++) {
        const drawn = nextFloat(rng);
        expect(Number.isNaN(drawn.value)).toBe(false);
        expect(drawn.value).toBeGreaterThanOrEqual(0);
        expect(drawn.value).toBeLessThan(1);
        rng = drawn.rng;
      }
    }
  });
});
