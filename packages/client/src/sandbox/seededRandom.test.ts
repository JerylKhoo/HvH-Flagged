import { describe, expect, it } from 'vitest';
import { createSeededRandom } from './seededRandom.js';

describe('createSeededRandom (§6.4 — replaces Math.random for determinism/replay)', () => {
  it('produces values in [0, 1), matching Math.random()\'s contract', () => {
    const rng = createSeededRandom(7);
    for (let i = 0; i < 500; i++) {
      const v = rng.next();
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThan(1);
    }
  });

  it('is fully deterministic under a fixed seed — same seed, same sequence', () => {
    const rngA = createSeededRandom(42);
    const rngB = createSeededRandom(42);
    const seqA = Array.from({ length: 100 }, () => rngA.next());
    const seqB = Array.from({ length: 100 }, () => rngB.next());
    expect(seqA).toEqual(seqB);
  });

  it('diverges for different seeds', () => {
    const rngA = createSeededRandom(1);
    const rngB = createSeededRandom(999);
    const seqA = Array.from({ length: 20 }, () => rngA.next());
    const seqB = Array.from({ length: 20 }, () => rngB.next());
    expect(seqA).not.toEqual(seqB);
  });

  it('exposes RngState so a caller can fork/inspect generator state without re-deriving it', () => {
    const rng = createSeededRandom(5);
    const before = rng.state();
    rng.next();
    const after = rng.state();
    expect(after).not.toEqual(before);
  });
});
