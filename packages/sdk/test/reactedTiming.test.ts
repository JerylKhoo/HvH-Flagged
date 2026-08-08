/**
 * REGRESSION: `human.reacted()` can never return true in production.
 *
 * `createHumanApi()` closes over `syntheticClockMs` and the per-key deadline
 * map. `CheatWorker.handleTick` builds a FRESH api every tick, so the clock
 * resets to 0 on every call: it advances one tick (33.3ms), compares against
 * a ~180ms deadline, and returns false — forever.
 *
 * `triggerbot` gates firing on `reacted()`, so it never fires a single shot.
 */
import { describe, expect, it } from 'vitest';
import { createHumanApi } from '../src/human.js';

describe('human.reacted across ticks', () => {
  it('never becomes true when the api is recreated every tick (the production bug)', () => {
    const key = {};
    let trueCount = 0;
    for (let tick = 0; tick < 200; tick += 1) {
      const human = createHumanApi(tick ^ 12345);
      if (human.reacted(key, 180, 60)) trueCount += 1;
    }
    expect(trueCount).toBe(0);
  });

  it('becomes true within a plausible number of ticks on ONE persistent api', () => {
    // 180ms mean at 30Hz is ~5-6 ticks; 200 ticks is far beyond any jitter.
    const human = createHumanApi(999);
    const key = {};
    let firstTrueTick = -1;
    for (let tick = 0; tick < 200; tick += 1) {
      if (human.reacted(key, 180, 60)) {
        firstTrueTick = tick;
        break;
      }
    }
    expect(firstTrueTick).toBeGreaterThanOrEqual(0);
    expect(firstTrueTick).toBeLessThan(30);
  });
});
