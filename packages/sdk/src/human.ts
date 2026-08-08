/**
 * Runtime implementation of `human` (§6.3) — laundering primitives that
 * decide whether an `act` write survives detection. All randomness here
 * flows through the seeded PRNG carried by the sandbox (mulberry32, the
 * same generator `@flagged/sim` uses), never `Math.random()` — determinism
 * and replay bit-exactness depend on it (§6.4).
 */

import { createRng, nextFloat, type RngState } from '@flagged/sim';
import type { HumanApi, Humanizer, SmoothConfig } from './types.js';

function wrapAngle(a: number): number {
  let wrapped = a % (2 * Math.PI);
  if (wrapped > Math.PI) wrapped -= 2 * Math.PI;
  if (wrapped <= -Math.PI) wrapped += 2 * Math.PI;
  return wrapped;
}

function angleDelta(a: number, b: number): number {
  return wrapAngle(b - a);
}

const TICK_DT_SECONDS = 1 / 30;
const DEG_TO_RAD = Math.PI / 180;

/** Approximate standard normal draw via Box-Muller, consuming two uniform draws from `rng`. */
function nextGaussian(rng: RngState): { readonly value: number; readonly rng: RngState } {
  const u1 = nextFloat(rng);
  const u2 = nextFloat(u1.rng);
  // Avoid log(0).
  const safeU1 = Math.max(u1.value, 1e-12);
  const value = Math.sqrt(-2 * Math.log(safeU1)) * Math.cos(2 * Math.PI * u2.value);
  return { value, rng: u2.rng };
}

/**
 * Construct a `HumanApi` bound to one deterministic PRNG stream, seeded
 * once per match/script instance (the Worker host passes the sandbox's
 * seed here — never a fresh `Date.now()`-derived value, or replays would
 * stop being bit-exact per §6.4/§7).
 */
export function createHumanApi(seed: number): HumanApi {
  // Mutable-for-the-module RNG cursor: `human.*` functions are called many
  // times per tick across many ticks, and forcing every call site to thread
  // an `RngState` through by hand would leak the SDK's internal plumbing
  // into every cheat script. The cursor itself is still only ever advanced
  // via the pure `nextFloat`/`nextGaussian` step functions — no direct
  // mutation of RNG math, only of which `RngState` object this closure
  // currently points at.
  let rng: RngState = createRng(seed);

  function drawFloat(): number {
    const drawn = nextFloat(rng);
    rng = drawn.rng;
    return drawn.value;
  }

  function drawGaussian(): number {
    const drawn = nextGaussian(rng);
    rng = drawn.rng;
    return drawn.value;
  }

  // `reacted()` keys its per-call reaction-delay state off whatever
  // `state` object/value the caller passes in, so a script can gate
  // multiple independent triggers (e.g. one per enemy) within one match.
  const reactionDeadlines = new Map<unknown, number>();
  let syntheticClockMs = 0;

  return {
    smooth(config: SmoothConfig): Humanizer {
      const maxDegPerSec = Math.max(0, config.maxDegPerSec);
      const overshoot = Math.max(0, config.overshoot);
      const maxRadPerTick = maxDegPerSec * DEG_TO_RAD * TICK_DT_SECONDS;

      // Each call to `smooth(...)` returns a fresh humanizer closure with
      // its own "current facing" memory, so a script composing multiple
      // independent smoothers (e.g. one per limb of logic) doesn't have
      // them fight over shared state.
      let settled: { readonly yaw: number; readonly pitch: number } | null = null;

      return (raw) => {
        if (!settled) {
          // First call: nothing to smooth from yet, start exactly at the
          // raw target so the very first frame doesn't snap from a bogus
          // origin. Subsequent calls bound the angular velocity.
          settled = raw;
          return raw;
        }

        const yawErr = angleDelta(settled.yaw, raw.yaw);
        const pitchErr = raw.pitch - settled.pitch;

        // Overshoot: aim slightly past the target proportionally to the
        // remaining error, then let the velocity clamp below pull it back
        // toward center over subsequent ticks — a flick-with-settle rather
        // than a critically-damped snap.
        const overshotYaw = raw.yaw + yawErr * overshoot;
        const overshotPitch = raw.pitch + pitchErr * overshoot;

        const stepYawErr = angleDelta(settled.yaw, overshotYaw);
        const stepPitchErr = overshotPitch - settled.pitch;

        const clampedYawStep = Math.max(-maxRadPerTick, Math.min(maxRadPerTick, stepYawErr));
        const clampedPitchStep = Math.max(-maxRadPerTick, Math.min(maxRadPerTick, stepPitchErr));

        const next = {
          yaw: wrapAngle(settled.yaw + clampedYawStep),
          pitch: settled.pitch + clampedPitchStep
        };
        settled = next;
        return next;
      };
    },

    reacted(state: unknown, meanMs: number, jitterMs: number): boolean {
      // Advance a synthetic clock by one tick's worth of time per call so
      // repeated calls across ticks (the normal usage pattern — called once
      // per `CheatScript.tick()`) accumulate real elapsed time without
      // depending on wall-clock `Date.now()`, which would break replay
      // determinism.
      syntheticClockMs += TICK_DT_SECONDS * 1000;

      let deadline = reactionDeadlines.get(state);
      if (deadline === undefined) {
        const jitter = drawGaussian() * Math.max(0, jitterMs);
        const delay = Math.max(0, meanMs + jitter);
        deadline = syntheticClockMs + delay;
        reactionDeadlines.set(state, deadline);
      }

      return syntheticClockMs >= deadline;
    },

    missChance(p: number): (intendedFire: boolean) => boolean {
      const clamped = Math.min(1, Math.max(0, p));
      return (intendedFire: boolean) => {
        if (!intendedFire) return false;
        const roll = drawFloat();
        return roll >= clamped;
      };
    },

    jitter(deg: number): Humanizer {
      const magnitudeRad = Math.max(0, deg) * DEG_TO_RAD;
      return (raw) => {
        const yawNoise = (drawFloat() * 2 - 1) * magnitudeRad;
        const pitchNoise = (drawFloat() * 2 - 1) * magnitudeRad;
        return {
          yaw: wrapAngle(raw.yaw + yawNoise),
          pitch: raw.pitch + pitchNoise
        };
      };
    }
  };
}
