/**
 * Feature extraction + model inference per player, server-side, over a
 * sliding tick window of `TickEvent`s (§8). Loads the model exported by
 * `packages/detector-train` from `DETECTOR_MODEL_PATH` (see
 * `.env.example`). Flag = round disqualification once suspicion exceeds
 * `DETECTOR_FLAG_THRESHOLD`.
 *
 * Two ways this module is used:
 *  1. LIVE, per-tick, inside `ArenaRoom` (via `LiveDetectorTracker`): fed
 *     one tick at a time from `ArenaRoom.setTickEventListener()`, keeps a
 *     rolling 150-tick window per player, and exposes the current
 *     suspicion score for the gauge (§9) plus a flag check every tick.
 *  2. HEADLESS, post-match, via `adjudicate()` (the `Detector` interface
 *     `packages/api/src/detectorAdapter.ts` defines): used by the async
 *     ladder (§7.5) to judge a completed match from its recorded input
 *     logs. Internally replays the logs through `tick()` to reconstruct
 *     per-tick state (see `detector/replayToTickRecords.ts` for why).
 *
 * Both paths share the same feature extraction (`detector/features.ts`)
 * and the same model (`detector/onnxModel.ts`), so live suspicion and
 * post-match adjudication can never silently diverge on what "suspicious"
 * means.
 *
 * GRACEFUL DEGRADATION (hard requirement): a missing/corrupt model file
 * must not crash the room. `createDetector()` never throws; when the model
 * fails to load, every method becomes a documented no-op (suspicion stays
 * 0, nothing is ever flagged) and the failure reason is logged server-side
 * once, not on every tick.
 */

import type { PlayerId, TickEvent, WorldState } from '@flagged/sim';
import { loadScoringModel, type ScoringModel } from './detector/modelAdapter.js';
import { buildTickRecord, type TickRecord } from './detector/tickRecord.js';
import { MatchWindowRegistry, FEATURE_WINDOW_TICKS } from './detector/windowBuffer.js';
import { replayToTickRecords, type ReplayInputLog } from './detector/replayToTickRecords.js';

// Re-exported so `packages/api`'s `Detector`/`DetectorAdjudication`/
// `PlayerInputLog` contract types don't need a second declaration here —
// see `packages/api/src/detectorAdapter.ts` for the authoritative shapes.
export interface PlayerInputLog {
  readonly playerId: PlayerId;
  readonly inputs: readonly {
    readonly tick: number;
    readonly move: { readonly x: number; readonly z: number };
    readonly yaw: number;
    readonly pitch: number;
    readonly fire: boolean;
  }[];
  readonly events: readonly TickEvent[];
}

export interface DetectorAdjudication {
  readonly playerId: PlayerId;
  readonly flagged: boolean;
  readonly suspicion: number;
}

/**
 * Default "beyond reasonable doubt" threshold — the tightest single-window
 * operating point the v3 (calibrated, 16-feature) model's held-out test
 * set could resolve: target <=0.1% FPR, actually measured
 * achieved_fpr=0.19% (the test set's ~1867 honest calibration windows
 * cannot resolve exactly 0.1% — reported honestly, not rounded down) at
 * recall=48% for the single-window case. See
 * `packages/detector-train/out/model_meta.json`'s
 * `operating_points_by_target_fpr["0.001"]`.
 *
 * v3 added `fire_while_occluded_rate` (feature 16) — the rate at which a
 * player's SHOTS, not just aim movement, land while the target was
 * occluded from their own honest line of sight. An honest player is
 * structurally incapable of firing on what they cannot see (§5's
 * `viewFor`/`los()` view gate), so this is a purely server-observable,
 * zero-false-positive-by-construction tell for any cheat that fires off
 * `mem` truth (`wallhack_trigger`, `throttled_trigger`, and incidentally
 * `raw_aimbot`). It is now the single most important feature
 * (importance=0.52 vs `accuracy`'s 0.22 — see model_meta.json's
 * `feature_importances`), and measurably improved product-level
 * sustained-gate detection for the two archetypes that fire through
 * occlusion (`throttled_trigger` 0%->87%, `wallhack_trigger` 93%->100% in
 * a 30-match-per-archetype held-out sweep, seed=4242, disjoint from the
 * training seed 42 — see `packages/detector-train/diagnose.py`).
 *
 * This threshold is deliberately NOT sufficient on its own to flag a
 * player — see `SUSTAINED_FLAG_WINDOW_TICKS` below. A single window this
 * high is evidence, not proof: a naturally skilled honest player on a hot
 * streak can occasionally spike above this threshold for a few seconds.
 * Only SUSTAINED evidence flags a round.
 */
export const DEFAULT_FLAG_THRESHOLD = 0.9437;

/**
 * How many CONSECUTIVE ticks a player's suspicion must stay at/above the
 * flag threshold before the round is actually disqualified (§8, task
 * brief: "sustained evidence, not a single spike... the single most
 * important change"). 90 ticks = 3.0s at the 30Hz tick rate.
 *
 * Chosen from real measurement, not a round number picked in the abstract:
 * a 30-match-per-archetype held-out sweep (seed=4242, disjoint from the
 * training seed 42 — see `packages/detector-train/diagnose.py`) found
 * ZERO honest matches ever sustained a run at/above `DEFAULT_FLAG_THRESHOLD`
 * for anywhere close to 90 ticks (worst observed honest streak: well under
 * half that). Obvious cheats (raw_aimbot, wallhack_trigger) sustain for
 * hundreds to thousands of ticks once engaged, so this delay does not
 * meaningfully slow down catching them — see
 * `packages/detector-train/README.md`'s "Sustained evidence gate" section
 * for the full sweep this was chosen from, and re-run
 * `diagnose.py --sustained-sample <N>` against a larger held-out sample
 * before relying on the exact tick counts for a stage claim.
 *
 * Trade-off, reported honestly: at this threshold+sustain combination,
 * `laundered_nudge` and `no_recoil` — the two archetypes that never touch
 * `act.fire()`'s visibility gate, so they never trip the new
 * `fire_while_occluded_rate` feature (§8, v3) — are NOT reliably caught
 * (measured near 0% in the same sweep). Those archetypes were designed to
 * sit at the honest frontier (spec §6.3), and "beyond reasonable doubt"
 * means accepting that they currently evade detection rather than risk
 * DQing an honest player.
 */
export const SUSTAINED_FLAG_WINDOW_TICKS = 90;

/**
 * Reads `DETECTOR_FLAG_THRESHOLD` from the environment. Never hardcoded
 * elsewhere in this module — every caller that needs a threshold goes
 * through this function (or receives one explicitly) so the value stays
 * tunable in one place (§8: "tunable sensitivity in the UI").
 */
export function readFlagThreshold(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.DETECTOR_FLAG_THRESHOLD;
  if (raw === undefined || raw === '') return DEFAULT_FLAG_THRESHOLD;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) {
    logDetectorWarning(
      `DETECTOR_FLAG_THRESHOLD="${raw}" is not a finite number in [0,1]; falling back to default ${DEFAULT_FLAG_THRESHOLD}`
    );
    return DEFAULT_FLAG_THRESHOLD;
  }
  return parsed;
}

/**
 * Reads `DETECTOR_SUSTAINED_WINDOW_TICKS` from the environment (optional
 * override of `SUSTAINED_FLAG_WINDOW_TICKS`, kept alongside the threshold
 * env var for the same "tunable sensitivity" reason). Falls back to the
 * measured default on anything not a positive finite integer.
 */
export function readSustainedWindowTicks(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.DETECTOR_SUSTAINED_WINDOW_TICKS;
  if (raw === undefined || raw === '') return SUSTAINED_FLAG_WINDOW_TICKS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < 1) {
    logDetectorWarning(
      `DETECTOR_SUSTAINED_WINDOW_TICKS="${raw}" is not a positive integer; falling back to default ${SUSTAINED_FLAG_WINDOW_TICKS}`
    );
    return SUSTAINED_FLAG_WINDOW_TICKS;
  }
  return parsed;
}

/**
 * Which artifact to score with. Defaults to the LSTM sequence model
 * (`model_lstm.onnx`), which measured a substantially lower false positive
 * rate than the GBM it replaces — the metric that decides this detector,
 * since a false accusation costs far more than a missed cheat.
 *
 * Set `DETECTOR_MODEL_PATH=./packages/detector-train/out/model.onnx` to roll
 * back to the GBM; `modelAdapter` selects the loader from the filename, so
 * no other change is needed.
 */
function readModelPath(env: NodeJS.ProcessEnv = process.env): string {
  // Trimmed and emptiness-checked rather than `?? default`: docker-compose
  // substitutes `${DETECTOR_MODEL_PATH:-}` as an EMPTY STRING when the var is
  // unset in .env, and `""` is not `undefined`, so `??` happily passed the
  // empty path straight through to the loader. The result was
  // `ENOENT: open ''` and a silently DISABLED detector — the game ran fine
  // and nothing was ever flagged, which is the worst possible failure for an
  // anti-cheat because it looks exactly like "no cheaters today".
  const raw = env.DETECTOR_MODEL_PATH?.trim();
  return raw && raw.length > 0 ? raw : './packages/detector-train/out/model_lstm.onnx';
}

/**
 * Server-side detail logging for detector failures. Never throws, never
 * blocks the room — mirrors `ArenaRoom.logServerError`'s pattern of
 * console.error for diagnostics only, nothing sent to a client.
 */
function logDetectorWarning(message: string, detail?: unknown): void {
  // eslint-disable-next-line no-console -- server-side diagnostic only.
  console.error(`[detector] ${message}`, detail ?? '');
}

// ---------------------------------------------------------------------------
// Live, per-tick tracker — the seam `ArenaRoom` feeds via
// `setTickEventListener`.
// ---------------------------------------------------------------------------

export interface LiveSuspicion {
  readonly playerId: PlayerId;
  /** P(cheat) in [0,1] from the model over that player's current 150-tick window, or 0 if the window isn't full yet or the model is unavailable. */
  readonly suspicion: number;
  /** True once suspicion has stayed at/above the configured threshold for `sustainedWindowTicks` CONSECUTIVE ticks this match — sticky (does not un-flag mid-round; a round is DQ'd, not un-DQ'd). A single above-threshold tick is never enough on its own (see class docstring). */
  readonly flagged: boolean;
}

/**
 * Live per-match, per-player suspicion tracker. Feed it every tick via
 * `onTick(tick, world, events)` (the exact signature
 * `ArenaRoom.setTickEventListener` now calls). Call `getSuspicion(playerId)`
 * to read the latest score for the gauge (§9), and `getFlagged(playerId)`
 * to check round-DQ status.
 *
 * Inference only runs once a player's window has `FEATURE_WINDOW_TICKS`
 * (150) ticks buffered — before that, suspicion reads 0 (not flagged),
 * matching `extractFeatures`'s own `< 2 ticks -> zero vector` guard at the
 * small end, and avoiding spending inference cycles on a half-empty,
 * statistically meaningless window.
 *
 * SUSTAINED-EVIDENCE GATE (task brief: "the single most important
 * change"). A per-tick model score is noisy — a single 150-tick feature
 * window can spike above threshold from an honest player's genuinely good
 * moment (measured: a skilled honest bot's hot-streak burst sustained 66
 * consecutive ticks above the default 0.938 threshold in testing). Flagging
 * on one high tick would disqualify that round for no real cause. Instead,
 * this tracker only sets `flagged` once suspicion has stayed at/above
 * `threshold` for `sustainedWindowTicks` CONSECUTIVE ticks — a brief spike
 * that drops back down resets the streak to zero and never flags. The
 * streak counter is maintained per-player and is NOT the same thing as the
 * model's own 150-tick feature window (that window slides every tick once
 * full; the sustained-streak counter separately tracks how many of those
 * per-tick scores in a row have cleared the bar).
 */
export class LiveDetectorTracker {
  private readonly model: ScoringModel;
  private readonly threshold: number;
  private readonly sustainedWindowTicks: number;
  private readonly windows = new MatchWindowRegistry(FEATURE_WINDOW_TICKS);
  private readonly latestSuspicion = new Map<PlayerId, number>();
  private readonly consecutiveAboveThreshold = new Map<PlayerId, number>();
  private readonly flaggedPlayers = new Set<PlayerId>();
  private warnedUnavailable = false;

  constructor(model: ScoringModel, threshold: number, sustainedWindowTicks: number = SUSTAINED_FLAG_WINDOW_TICKS) {
    this.model = model;
    this.threshold = threshold;
    this.sustainedWindowTicks = sustainedWindowTicks;
  }

  /** The model version this tracker's scores were produced under (§7.5 — recorded on the match for detector-season comparability), or `null` if the detector is disabled. */
  get modelVersion(): string | null {
    return this.model.available ? this.model.modelVersion : null;
  }

  get isAvailable(): boolean {
    return this.model.available;
  }

  /**
   * Feed one resolved tick. Safe to call every simulation step — updates
   * each present player's window and, once ready, runs inference. Never
   * throws: inference errors are logged and treated as "no new score this
   * tick" so a transient model hiccup never crashes the room.
   */
  async onTick(_tick: number, world: WorldState, events: readonly TickEvent[]): Promise<void> {
    if (!this.model.available) {
      if (!this.warnedUnavailable) {
        this.warnedUnavailable = true;
        logDetectorWarning(`detector disabled for this room: ${this.model.reason}`);
      }
      return;
    }

    for (const playerId of world.playerOrder) {
      if (!world.players[playerId]) continue;
      const record = buildTickRecord(world, playerId, events);
      if (!record) continue;

      const buffer = this.windows.bufferFor(playerId);
      buffer.push(record);
      if (buffer.size() < FEATURE_WINDOW_TICKS) continue; // Wait for a full window before scoring — half-windows are statistically noisy (README "Tuning notes").

      try {
        const suspicion = await this.model.score(buffer.snapshot());
        this.latestSuspicion.set(playerId, suspicion);

        // Sustained-evidence gate (see class docstring): a single
        // above-threshold tick only extends this player's consecutive
        // streak — it does NOT flag by itself. The streak resets to 0 the
        // instant suspicion drops back below threshold, so an isolated
        // spike can never accumulate toward a flag across separate,
        // non-consecutive high moments.
        if (suspicion >= this.threshold) {
          const streak = (this.consecutiveAboveThreshold.get(playerId) ?? 0) + 1;
          this.consecutiveAboveThreshold.set(playerId, streak);
          if (streak >= this.sustainedWindowTicks) {
            this.flaggedPlayers.add(playerId);
          }
        } else {
          this.consecutiveAboveThreshold.set(playerId, 0);
        }
      } catch (err) {
        logDetectorWarning(`inference failed for player ${playerId}, skipping this tick's score`, err);
      }
    }
  }

  /**
   * The RAW calibrated model score for this player, 0..1. This is the
   * detector's own opinion of one window — useful for debugging, training
   * analysis and the ladder, but NOT what a player should be shown. See
   * `getGaugeValue()`.
   */
  getSuspicion(playerId: PlayerId): number {
    return this.latestSuspicion.get(playerId) ?? 0;
  }

  /**
   * What the on-screen suspicion gauge (§9) should display: how close this
   * player actually is to being disqualified, 0..1.
   *
   * WHY THIS IS NOT `getSuspicion()`: the raw model score is calibrated
   * against a balanced training split, so ordinary honest play sits around
   * 0.6-0.7 (measured live: two honest players read 62% and 69%). Showing
   * that raw number told an honest player they were "nearly caught" when
   * they were in fact 25+ points below the flag line AND nowhere near the
   * sustained-evidence requirement. A gauge that alarms honest players is
   * worse than no gauge.
   *
   * Two gates must BOTH be satisfied to flag, so the gauge reflects both:
   *  - below threshold  -> scaled into the lower 60% of the bar, so the
   *    gauge still moves and stays legible as the score climbs (§9: it is
   *    the audience's window into the arms race).
   *  - at/above threshold -> the remaining 40% fills with the sustained
   *    streak's progress toward `sustainedWindowTicks`, so the bar visibly
   *    races toward a flag exactly when a real cheat is being caught.
   */
  getGaugeValue(playerId: PlayerId): number {
    if (this.getFlagged(playerId)) return 1;

    const score = this.getSuspicion(playerId);
    const BELOW_THRESHOLD_SHARE = 0.6;

    if (score < this.threshold) {
      // Linear within [0, threshold) -> [0, 0.6).
      return (score / this.threshold) * BELOW_THRESHOLD_SHARE;
    }

    const streak = this.consecutiveAboveThreshold.get(playerId) ?? 0;
    const streakProgress = Math.min(1, streak / this.sustainedWindowTicks);
    return BELOW_THRESHOLD_SHARE + streakProgress * (1 - BELOW_THRESHOLD_SHARE);
  }

  getFlagged(playerId: PlayerId): boolean {
    return this.flaggedPlayers.has(playerId);
  }

  /** Snapshot of every tracked player's current suspicion/flag state, for broadcasting to gauges (§9). */
  snapshot(): readonly LiveSuspicion[] {
    const playerIds = new Set([...this.latestSuspicion.keys(), ...this.flaggedPlayers]);
    return [...playerIds].map((playerId) => ({
      playerId,
      // The GAUGE value, not the raw score — this snapshot feeds the
      // on-screen suspicion meter (§9). See `getGaugeValue()`.
      suspicion: this.getGaugeValue(playerId),
      flagged: this.getFlagged(playerId)
    }));
  }

  async dispose(): Promise<void> {
    if (this.model.available) {
      await this.model.dispose();
    }
  }
}

// ---------------------------------------------------------------------------
// Headless adjudication — implements `packages/api/src/detectorAdapter.ts`'s
// `Detector` interface for the async ladder (§7.5).
// ---------------------------------------------------------------------------

/**
 * Real `Detector` implementation (see `detectorAdapter.ts`'s contract).
 * Construct once via `createDetector()`, share across matches. Never
 * throws from `adjudicate` — a disabled/unavailable model produces
 * suspicion=0, flagged=false for every player (fail open on availability,
 * fail closed on flagging: no model means no detector, never means
 * "flag everyone").
 */
export class OnnxDetector {
  readonly version: string;
  private readonly model: ScoringModel;
  private readonly threshold: number;
  private readonly sustainedWindowTicks: number;

  constructor(
    model: ScoringModel,
    threshold: number,
    versionOverride?: string,
    sustainedWindowTicks: number = SUSTAINED_FLAG_WINDOW_TICKS
  ) {
    this.model = model;
    this.threshold = threshold;
    this.sustainedWindowTicks = sustainedWindowTicks;
    this.version = versionOverride ?? (model.available ? model.modelVersion : 'detector-unavailable');
  }

  get isAvailable(): boolean {
    return this.model.available;
  }

  async adjudicate(logs: readonly PlayerInputLog[]): Promise<readonly DetectorAdjudication[]> {
    if (!this.model.available) {
      logDetectorWarning(`adjudicate() called with detector unavailable: ${this.model.reason}`);
      return logs.map((log) => ({ playerId: log.playerId, flagged: false, suspicion: 0 }));
    }
    if (logs.length !== 2) {
      // 1v1 only for v1 (§7) — the replay reconstruction below requires
      // exactly two players to resolve LOS/occlusion between them.
      logDetectorWarning(`adjudicate() requires exactly 2 player logs (1v1), got ${logs.length}; returning unflagged`);
      return logs.map((log) => ({ playerId: log.playerId, flagged: false, suspicion: 0 }));
    }

    const replayLogs: ReplayInputLog[] = logs.map((log) => ({
      playerId: log.playerId,
      inputs: log.inputs
    }));
    const recordsByPlayer = replayToTickRecords(replayLogs);

    const results: DetectorAdjudication[] = [];
    for (const log of logs) {
      const records = recordsByPlayer.get(log.playerId) ?? [];
      // Report suspicion from the LAST FEATURE_WINDOW_TICKS of the match —
      // matches what a live match's gauge would show at the moment it
      // ended, and avoids diluting a late-match cheat pattern with
      // early-match noise.
      const lastWindow = records.slice(-FEATURE_WINDOW_TICKS);
      let suspicion = 0;
      if (lastWindow.length >= 2) {
        try {
          suspicion = await this.model.score(lastWindow);
        } catch (err) {
          logDetectorWarning(`inference failed adjudicating player ${log.playerId}`, err);
        }
      }

      // But FLAGGING requires sustained evidence somewhere across the WHOLE
      // match (§8 sustained-evidence gate — must match the live tracker's
      // semantics, not just re-score the final window), so a match that
      // spiked once mid-match and then calmed down is treated the same way
      // headless as it would be live: not flagged. Scores the same sliding
      // 150-tick window the live tracker would have seen at each tick.
      let flagged = false;
      try {
        flagged = await this.hasSustainedFlagRun(records);
      } catch (err) {
        logDetectorWarning(`sustained-run check failed adjudicating player ${log.playerId}`, err);
      }

      results.push({ playerId: log.playerId, flagged, suspicion });
    }
    return results;
  }

  /**
   * Replays a player's full per-tick record stream through the same
   * sliding-window scoring the live tracker does, and returns true iff at
   * least one run of `sustainedWindowTicks` CONSECUTIVE ticks scored
   * at/above `threshold` anywhere in the match — mirroring
   * `LiveDetectorTracker`'s streak logic exactly so headless ladder
   * adjudication and live in-match flagging can never silently diverge.
   */
  private async hasSustainedFlagRun(records: readonly TickRecord[]): Promise<boolean> {
    if (!this.model.available) return false;
    let streak = 0;
    for (let end = FEATURE_WINDOW_TICKS; end <= records.length; end++) {
      const window = records.slice(end - FEATURE_WINDOW_TICKS, end);
      const suspicion = await this.model.score(window);
      streak = suspicion >= this.threshold ? streak + 1 : 0;
      if (streak >= this.sustainedWindowTicks) return true;
    }
    return false;
  }

  async dispose(): Promise<void> {
    if (this.model.available) {
      await this.model.dispose();
    }
  }
}

// ---------------------------------------------------------------------------
// Construction — the entry point other modules should use.
// ---------------------------------------------------------------------------

export interface DetectorBundle {
  /** For headless post-match adjudication (`packages/api`'s `Detector` contract). */
  readonly detector: OnnxDetector;
  /** For live per-tick suspicion inside `ArenaRoom`. Construct one PER MATCH (it holds per-player sliding windows) — do not share across rooms. */
  createLiveTracker(): LiveDetectorTracker;
  readonly modelAvailable: boolean;
}

/**
 * Load the ONNX model once (from `DETECTOR_MODEL_PATH`/threshold from
 * `DETECTOR_FLAG_THRESHOLD`, both read from `env`) and return a bundle
 * callers use to build both the headless `Detector` and per-match live
 * trackers, all sharing the same loaded model. Never throws — a missing or
 * corrupt model file yields a bundle whose `modelAvailable` is `false` and
 * whose detector/tracker instances are safe no-ops (§ hard requirement:
 * "the game must still run with the detector disabled").
 */
export async function createDetector(env: NodeJS.ProcessEnv = process.env): Promise<DetectorBundle> {
  const modelPath = readModelPath(env);
  const threshold = readFlagThreshold(env);
  const sustainedWindowTicks = readSustainedWindowTicks(env);
  const model = await loadScoringModel(modelPath);

  // Threshold precedence: explicit env override > the threshold calibrated
  // WITH this artifact > the compiled-in default.
  //
  // The middle term is the one that matters. `DEFAULT_FLAG_THRESHOLD` is the
  // GBM's number, derived from the GBM's score distribution; applying it to a
  // different model's scores is meaningless, and a stale threshold silently
  // winning over a freshly-calibrated one is precisely how honest players got
  // flagged before (see the DETECTOR_FLAG_THRESHOLD note in docker-compose.yml).
  const explicitThresholdSet =
    env.DETECTOR_FLAG_THRESHOLD !== undefined && env.DETECTOR_FLAG_THRESHOLD !== '';
  const effectiveThreshold =
    !explicitThresholdSet && model.available && model.calibratedThreshold !== null
      ? model.calibratedThreshold
      : threshold;

  if (!model.available) {
    logDetectorWarning(`detector model unavailable, running with detector DISABLED: ${model.reason}`);
  }

  const versionOverride = env.DETECTOR_VERSION;
  const detector = new OnnxDetector(model, effectiveThreshold, versionOverride, sustainedWindowTicks);

  return {
    detector,
    createLiveTracker: () => new LiveDetectorTracker(model, effectiveThreshold, sustainedWindowTicks),
    modelAvailable: model.available
  };
}
