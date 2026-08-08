/**
 * Pure play/pause/seek clock logic for the replay scrub bar (Task #25).
 * Kept separate from `ReplayPlayback.tsx` (which owns the Babylon
 * render loop / camera rig) so the actual "what tick should be showing
 * right now" arithmetic is unit-testable without a browser, same
 * discipline as `matchLogic.ts`'s `deathFallProgress`.
 *
 * Playback advances at the simulation's own fixed tick rate
 * (`SIM_CONSTANTS.TICK_RATE_HZ`, 30Hz) — wall-clock elapsed time maps to a
 * whole number of sim ticks so "1x speed" playback matches how fast the
 * match actually ran, not an arbitrary frame-rate-dependent rate.
 */

import { SIM_CONSTANTS } from '@flagged/sim';

export interface PlaybackClockState {
  readonly tick: number;
  readonly playing: boolean;
  /** Ticks accumulated as a fraction, carried between frames so playback speed is correct regardless of the caller's actual frame rate (see `advancePlayback`'s docblock). */
  readonly fractionalTickCarry: number;
}

export function initialPlaybackState(startTick: number): PlaybackClockState {
  return { tick: startTick, playing: false, fractionalTickCarry: 0 };
}

export function play(state: PlaybackClockState): PlaybackClockState {
  return { ...state, playing: true };
}

export function pause(state: PlaybackClockState): PlaybackClockState {
  return { ...state, playing: false, fractionalTickCarry: 0 };
}

/** A manual scrub-bar drag: jumps straight to `tick` and pauses (a human dragging the bar wants to inspect a moment, not have playback race ahead under them). Clamped by the caller (`clampTick` in `replayLogic.ts`) before this is called — this function trusts its input. */
export function seekTo(state: PlaybackClockState, tick: number): PlaybackClockState {
  return { tick, playing: false, fractionalTickCarry: 0 };
}

/**
 * Advance playback by `elapsedMs` of real wall-clock time, at exactly
 * `SIM_CONSTANTS.TICK_RATE_HZ` sim-ticks-per-second (1x speed — matches
 * how fast the recorded match actually ran). `fractionalTickCarry`
 * accumulates the leftover fraction of a tick between calls so playback
 * speed is correct regardless of the caller's actual render frame rate
 * (60fps, 144fps, or an irregular requestAnimationFrame cadence all
 * converge on the same real-time-to-sim-tick mapping). A no-op (returns
 * `state` unchanged) while paused, or once `tick` has reached `maxTick` —
 * playback does not loop or run past the end of the recorded log.
 */
export function advancePlayback(state: PlaybackClockState, elapsedMs: number, maxTick: number): PlaybackClockState {
  if (!state.playing) return state;
  if (state.tick >= maxTick) return { ...state, playing: false, fractionalTickCarry: 0 };

  const ticksElapsed = (elapsedMs / 1000) * SIM_CONSTANTS.TICK_RATE_HZ + state.fractionalTickCarry;
  const wholeTicks = Math.floor(ticksElapsed);
  const carry = ticksElapsed - wholeTicks;

  const nextTick = Math.min(maxTick, state.tick + wholeTicks);
  const reachedEnd = nextTick >= maxTick;

  return {
    tick: nextTick,
    playing: !reachedEnd,
    fractionalTickCarry: reachedEnd ? 0 : carry
  };
}
