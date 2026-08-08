import { describe, expect, it } from 'vitest';
import { SIM_CONSTANTS } from '../src/index.js';

/**
 * Placeholder test so the `sim` package has a discoverable test suite and
 * CI wiring from Wave 0 onward. Wave 1 replaces/extends this with real
 * determinism tests (same inputs + same start state => identical next
 * state) per spec §5/§10 milestone 1.
 */
describe('sim package scaffold', () => {
  it('exposes the shared tuning constants with the spec-mandated tick rate', () => {
    expect(SIM_CONSTANTS.TICK_RATE_HZ).toBe(30);
  });
});
