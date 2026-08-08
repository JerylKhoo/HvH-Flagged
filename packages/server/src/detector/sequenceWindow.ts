/**
 * Per-tick feature extraction + rolling window buffer for the LSTM detector.
 *
 * This is the TypeScript mirror of `packages/detector-train/sequence_features.py`.
 * The two MUST stay in lockstep: the model consumes channels positionally, so
 * a reordering here (or a units change there) silently shifts every channel by
 * one and produces confident nonsense rather than an error. That failure mode
 * is the reason this file exists as a standalone, tested unit rather than
 * inline code in the tracker.
 *
 * The GBM this replaces took 16 pooled statistics over a window. The LSTM
 * takes the ORDERED sequence — 150 ticks x 13 channels — because an aimbot's
 * signature is a shape over time (snap, settle, fire) that pooling erases.
 */

import { SIM_CONSTANTS } from '@flagged/sim';

/**
 * Channel order — the contract with `model_lstm_meta.json`'s
 * `sequence_feature_names`. Positional, so never reorder without retraining.
 */
export const SEQUENCE_FEATURE_NAMES = [
  'd_yaw_rad',
  'd_pitch_rad',
  'angular_speed_deg_s',
  'yaw_error_to_enemy',
  'pitch_error_to_enemy',
  'abs_aim_error',
  'd_abs_aim_error',
  'enemy_visible',
  'target_occluded',
  'fired',
  'did_hit',
  'norm_distance',
  'norm_move_speed',
  'recent_fire_rate',
  'recent_hit_rate'
] as const;

export const SEQUENCE_FEATURE_COUNT = SEQUENCE_FEATURE_NAMES.length;

/**
 * Lookback for the fire-rate and hit-rate channels: 30 ticks = 1 second at
 * 30 Hz. Must match `RECOIL_LOOKBACK_TICKS` in
 * `detector-train/sequence_features.py`.
 */
export const RECOIL_LOOKBACK_TICKS = 30;

/** One tick of one player's observable state — the server-side `TickRecord`. */
export interface SequenceTickInput {
  readonly yaw: number;
  readonly pitch: number;
  readonly posX: number;
  readonly posZ: number;
  readonly enemyPosX: number;
  readonly enemyPosZ: number;
  readonly enemyVisible: boolean;
  readonly targetOccluded: boolean;
  readonly moveSpeed: number;
  readonly fired: boolean;
  readonly didHit: boolean;
  readonly distanceToEnemy: number;
}

/**
 * Wrap an angle to (-pi, pi].
 *
 * Without this, a yaw crossing the +/-pi seam yields a delta near 2*pi, which
 * reads as a superhuman flick — a false-positive generator aimed at honest
 * players who merely spun past north.
 */
export function wrapAngle(angle: number): number {
  let wrapped = (angle + Math.PI) % (2 * Math.PI);
  if (wrapped <= 0) wrapped += 2 * Math.PI;
  return wrapped - Math.PI;
}

function aimErrors(tick: SequenceTickInput): { yaw: number; pitch: number } {
  const dx = tick.enemyPosX - tick.posX;
  const dz = tick.enemyPosZ - tick.posZ;
  const desiredYaw = Math.atan2(dx, dz);
  return {
    yaw: wrapAngle(desiredYaw - tick.yaw),
    // Enemies sit at eye height in the training generators, so the desired
    // pitch is 0 there; keeping the term means live replays (which do vary
    // in elevation) map onto the identical channel layout.
    pitch: wrapAngle(0 - tick.pitch)
  };
}

/**
 * One tick -> one feature vector. `previous` is null only for the first tick
 * of a window, where every difference term is defined as zero (no motion is
 * inferable from a single sample).
 */
export function tickFeatures(
  tick: SequenceTickInput,
  previous: SequenceTickInput | null,
  recentShotCount = 0,
  recentHitCount = 0
): number[] {
  const dYaw = previous ? wrapAngle(tick.yaw - previous.yaw) : 0;
  const dPitch = previous ? wrapAngle(tick.pitch - previous.pitch) : 0;

  const tickDt = 1 / SIM_CONSTANTS.TICK_RATE_HZ;
  const angularSpeedDegS = (Math.hypot(dYaw, dPitch) * 180) / Math.PI / tickDt;

  const errors = aimErrors(tick);
  const absAimError = Math.hypot(errors.yaw, errors.pitch);

  let dAbsAimError = 0;
  if (previous) {
    const previousErrors = aimErrors(previous);
    dAbsAimError = absAimError - Math.hypot(previousErrors.yaw, previousErrors.pitch);
  }

  return [
    dYaw,
    dPitch,
    angularSpeedDegS,
    errors.yaw,
    errors.pitch,
    absAimError,
    dAbsAimError,
    tick.enemyVisible ? 1 : 0,
    tick.targetOccluded ? 1 : 0,
    tick.fired ? 1 : 0,
    tick.didHit ? 1 : 0,
    Math.min(tick.distanceToEnemy / SIM_CONSTANTS.RIFLE_RANGE, 1),
    Math.min(tick.moveSpeed / SIM_CONSTANTS.MAX_MOVE_SPEED, 1),
    // Sustained-accuracy channels. A no-recoil cheat alters neither aim nor
    // fire timing — only whether shots land (measured 0.23 hit rate vs 0.12
    // honest). `didHit` alone is a sparse impulse; a rate over recent history
    // is the form the model can actually use.
    Math.min(recentShotCount / 5, 1),
    recentShotCount > 0 ? recentHitCount / recentShotCount : 0
  ];
}

/**
 * Fixed-width rolling buffer of per-tick feature vectors for ONE player.
 *
 * Holds raw (un-normalized) features: normalization is baked into the
 * exported ONNX graph precisely so the server cannot drift out of sync with
 * the model's expected scaling.
 */
export class SequenceWindow {
  private readonly rows: number[][] = [];
  private previous: SequenceTickInput | null = null;
  /** Accepted shots within the lookback, as (tick index, did it hit). */
  private recentShots: { tick: number; hit: boolean }[] = [];
  /** Monotonic tick counter — never reset by eviction, only by `reset()`. */
  private tickIndex = 0;

  constructor(private readonly windowTicks: number) {
    if (!Number.isInteger(windowTicks) || windowTicks < 1) {
      throw new Error(`windowTicks must be a positive integer, got ${windowTicks}`);
    }
  }

  /** Append one tick, evicting the oldest once the window is full. */
  push(tick: SequenceTickInput): void {
    this.recentShots = this.recentShots.filter(
      (shot) => this.tickIndex - shot.tick <= RECOIL_LOOKBACK_TICKS
    );
    // Rates describe the history leading UP TO this tick, so they are read
    // before this tick's own shot is recorded — matching the ordering in
    // `sequence_features.extract_sequence`.
    const recentHitCount = this.recentShots.reduce(
      (total, shot) => total + (shot.hit ? 1 : 0),
      0
    );
    this.rows.push(
      tickFeatures(tick, this.previous, this.recentShots.length, recentHitCount)
    );

    if (tick.fired) {
      this.recentShots.push({ tick: this.tickIndex, hit: tick.didHit });
    }
    this.tickIndex += 1;
    this.previous = tick;

    if (this.rows.length > this.windowTicks) {
      this.rows.shift();
    }
  }

  /** True once enough ticks have accumulated to run inference. */
  isFull(): boolean {
    return this.rows.length >= this.windowTicks;
  }

  /**
   * Flatten to the `[1, T, F]` tensor payload the model expects, or null if
   * the window isn't full yet. Returning null (rather than zero-padding)
   * matches the GBM tracker's rule that a partial window scores 0, not a
   * guess made from padding.
   */
  toTensorData(): Float32Array | null {
    if (!this.isFull()) return null;
    const flat = new Float32Array(this.windowTicks * SEQUENCE_FEATURE_COUNT);
    for (let t = 0; t < this.windowTicks; t += 1) {
      const row = this.rows[t];
      if (!row) continue;
      for (let f = 0; f < SEQUENCE_FEATURE_COUNT; f += 1) {
        const value = row[f];
        // A NaN reaching the model yields a confident-looking garbage score
        // rather than an error — the exact shape of the bug that once made an
        // honest player read 1.00. Substitute 0 and keep going.
        flat[t * SEQUENCE_FEATURE_COUNT + f] = Number.isFinite(value) ? (value as number) : 0;
      }
    }
    return flat;
  }

  /** Drop all buffered ticks (call between rounds/matches). */
  reset(): void {
    this.rows.length = 0;
    this.previous = null;
    this.recentShots = [];
    this.tickIndex = 0;
  }
}
