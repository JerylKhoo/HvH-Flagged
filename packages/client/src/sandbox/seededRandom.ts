/**
 * Adapts `@flagged/sim`'s seeded mulberry32 PRNG (`createRng`/`nextFloat`)
 * into a zero-argument `() => number` generator matching `Math.random`'s
 * call shape, for `harden.ts` to install in place of the real
 * `Math.random` (§6.4). Determinism/replay depend on every draw of
 * randomness in the sandbox flowing through this one seeded stream.
 */

import { createRng, nextFloat, type RngState } from '@flagged/sim';

export interface SeededRandom {
  /** Draw the next float in [0, 1) — same contract as `Math.random()`. */
  readonly next: () => number;
  /** Current generator state, for tests/debugging that need to inspect or fork it. */
  readonly state: () => RngState;
}

/** Construct a seeded `Math.random`-shaped generator. */
export function createSeededRandom(seed: number): SeededRandom {
  let rng: RngState = createRng(seed);

  return {
    next: () => {
      const drawn = nextFloat(rng);
      rng = drawn.rng;
      return drawn.value;
    },
    state: () => rng
  };
}
