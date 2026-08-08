/**
 * Seeded PRNG (mulberry32). All randomness in `sim` MUST flow through this —
 * never `Math.random()` — so that `tick(state, inputs)` stays pure and
 * deterministic (§5).
 *
 * mulberry32 is a 32-bit generator: cheap, deterministic, good-enough
 * statistical quality for gameplay spread/jitter. State is a single 32-bit
 * unsigned integer carried in `RngState.seed`.
 */

import type { RngState } from './state.js';

/** Construct a fresh `RngState` from a numeric seed. */
export function createRng(seed: number): RngState {
  // Force into a 32-bit unsigned integer so the generator's state space is
  // well-defined regardless of what the caller passes in (e.g. negative
  // numbers, floats, or values > 2^32).
  return { seed: seed >>> 0 };
}

/**
 * Draw the next float in [0, 1) from the given RNG state. Returns BOTH the
 * value and the new (advanced) `RngState` — callers must thread the
 * returned state forward; this function does not mutate its input.
 */
export function nextFloat(rng: RngState): { readonly value: number; readonly rng: RngState } {
  // mulberry32 step, operating on an unsigned 32-bit integer state.
  let state = (rng.seed + 0x6d2b79f5) >>> 0;
  let t = state;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  const value = ((t ^ (t >>> 14)) >>> 0) / 4294967296;

  return { value, rng: { seed: state } };
}
