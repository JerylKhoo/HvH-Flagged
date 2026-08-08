import { describe, expect, it } from 'vitest';
import { SIM_CONSTANTS } from '@flagged/sim';
import { advancePlayback, initialPlaybackState, pause, play, seekTo } from './replayPlaybackLogic.js';

describe('initialPlaybackState / play / pause / seekTo', () => {
  it('starts paused at the given tick', () => {
    const s = initialPlaybackState(5);
    expect(s).toEqual({ tick: 5, playing: false, fractionalTickCarry: 0 });
  });

  it('play() sets playing true without changing the tick', () => {
    const s = play(initialPlaybackState(10));
    expect(s.playing).toBe(true);
    expect(s.tick).toBe(10);
  });

  it('pause() sets playing false and drops any fractional carry', () => {
    const s = pause({ tick: 10, playing: true, fractionalTickCarry: 0.7 });
    expect(s).toEqual({ tick: 10, playing: false, fractionalTickCarry: 0 });
  });

  it('seekTo() jumps to the requested tick AND pauses (a manual drag is not a play command)', () => {
    const s = seekTo({ tick: 5, playing: true, fractionalTickCarry: 0.4 }, 42);
    expect(s).toEqual({ tick: 42, playing: false, fractionalTickCarry: 0 });
  });
});

describe('advancePlayback', () => {
  const TICK_MS = 1000 / SIM_CONSTANTS.TICK_RATE_HZ;

  it('is a no-op while paused', () => {
    const s = initialPlaybackState(10);
    expect(advancePlayback(s, 1000, 1000)).toEqual(s);
  });

  it('advances by exactly the number of whole sim ticks elapsed real time implies', () => {
    const s = play(initialPlaybackState(0));
    const oneTick = advancePlayback(s, TICK_MS, 1000);
    expect(oneTick.tick).toBe(1);

    const tenTicks = advancePlayback(s, TICK_MS * 10, 1000);
    expect(tenTicks.tick).toBe(10);
  });

  it('carries a fractional tick forward across calls instead of losing it (correct playback speed under any frame rate)', () => {
    let s = play(initialPlaybackState(0));
    // Half a tick's worth of time, twice, should equal exactly one whole tick advanced total.
    s = advancePlayback(s, TICK_MS / 2, 1000);
    expect(s.tick).toBe(0);
    expect(s.fractionalTickCarry).toBeCloseTo(0.5, 5);

    s = advancePlayback(s, TICK_MS / 2, 1000);
    expect(s.tick).toBe(1);
  });

  it('clamps at maxTick and stops playing once reached, rather than overshooting or looping', () => {
    const s = play(initialPlaybackState(0));
    const result = advancePlayback(s, TICK_MS * 1000, 50);
    expect(result.tick).toBe(50);
    expect(result.playing).toBe(false);
  });

  it('is a no-op once already at maxTick, even if still marked playing', () => {
    const s = { tick: 50, playing: true, fractionalTickCarry: 0 };
    const result = advancePlayback(s, TICK_MS * 5, 50);
    expect(result.tick).toBe(50);
    expect(result.playing).toBe(false);
  });

  it('never produces a negative or non-integer tick', () => {
    const s = play(initialPlaybackState(0));
    const result = advancePlayback(s, 17.3, 1000); // a raw requestAnimationFrame-style delta, not a clean multiple of TICK_MS
    expect(Number.isInteger(result.tick)).toBe(true);
    expect(result.tick).toBeGreaterThanOrEqual(0);
  });
});
