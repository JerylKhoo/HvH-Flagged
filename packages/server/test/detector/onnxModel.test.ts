/**
 * Loads the REAL trained ONNX model (`packages/detector-train/out/
 * model.onnx`) in a real onnxruntime-node session and runs actual
 * inference — proving the artifact is genuinely usable from TypeScript,
 * not just that the loader code compiles. Also covers the hard
 * requirement: a missing/corrupt model file must degrade gracefully
 * (never throw), so the room can still run with the detector disabled.
 */

import { describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { loadDetectorModel } from '../../src/detector/onnxModel.js';
import { DEFAULT_FLAG_THRESHOLD } from '../../src/detector.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REAL_MODEL_PATH = join(__dirname, '../../../detector-train/out/model.onnx');
const REAL_META_PATH = join(__dirname, '../../../detector-train/out/model_meta.json');
const LABEL_ONLY_MODEL_PATH = join(__dirname, 'fixtures/model_label_only.onnx');

describe('detector/onnxModel.ts — real model load + inference', () => {
  it('loads the real trained model and reports its metadata', async () => {
    const model = await loadDetectorModel({ modelPath: REAL_MODEL_PATH, metaPath: REAL_META_PATH });
    expect(model.available).toBe(true);
    if (!model.available) return;

    expect(model.modelVersion).toBe('v3');
    expect(model.featureWindowTicks).toBe(150);
    expect(model.featureNamesOrdered).toEqual([
      'mean_reaction_latency_ticks',
      'reaction_latency_stddev_ticks',
      'mean_angular_velocity_deg_s',
      'peak_angular_velocity_deg_s',
      'aim_path_curvature',
      'flick_efficiency',
      'accuracy',
      'accuracy_vs_distance_slope',
      'accuracy_under_high_fire_rate',
      'fire_interval_mean_ticks',
      'fire_interval_variance_ticks',
      'shots_fired',
      'aim_onset_while_occluded_rate',
      'mean_aim_speed_while_occluded_deg_s',
      'frac_ticks_moving',
      'fire_while_occluded_rate'
    ]);

    await model.dispose();
  });

  it('runs real inference on an obvious-cheat-shaped feature vector and returns a high P(cheat)', async () => {
    const model = await loadDetectorModel({ modelPath: REAL_MODEL_PATH, metaPath: REAL_META_PATH });
    expect(model.available).toBe(true);
    if (!model.available) return;

    // Shaped like `raw_aimbot` (per detector-train/README.md's per-source
    // breakdown, this archetype is caught at detection_rate=1.0): near-zero
    // reaction latency, huge peak angular velocity, curvature ~1 (straight
    // snap), perfect accuracy, no fire-interval variance, and (v3) a
    // nonzero fire-while-occluded rate — raw_aimbot fires on a fixed
    // cadence regardless of this player's own honest visibility.
    const rawAimbotLike = [
      0, // mean_reaction_latency_ticks
      0, // reaction_latency_stddev_ticks
      50, // mean_angular_velocity_deg_s
      3000, // peak_angular_velocity_deg_s
      1.0, // aim_path_curvature
      1.0, // flick_efficiency
      1.0, // accuracy
      0, // accuracy_vs_distance_slope
      1.0, // accuracy_under_high_fire_rate
      6, // fire_interval_mean_ticks
      0, // fire_interval_variance_ticks
      20, // shots_fired
      0, // aim_onset_while_occluded_rate
      0, // mean_aim_speed_while_occluded_deg_s
      0.3, // frac_ticks_moving
      0.5 // fire_while_occluded_rate — fires through occlusion about half the time
    ];
    const proba = await model.predictCheatProbability(rawAimbotLike);
    expect(proba).toBeGreaterThanOrEqual(0);
    expect(proba).toBeLessThanOrEqual(1);
    // eslint-disable-next-line no-console -- test evidence, reported to the task's caller.
    console.log(`[onnxModel.test] raw-aimbot-like feature vector -> P(cheat) = ${proba}`);
    expect(proba).toBeGreaterThan(0.5);

    await model.dispose();
  });

  it('runs real inference on an honest-shaped feature vector and returns a low P(cheat)', async () => {
    const model = await loadDetectorModel({ modelPath: REAL_MODEL_PATH, metaPath: REAL_META_PATH });
    expect(model.available).toBe(true);
    if (!model.available) return;

    // Shaped like organic human play: nonzero reaction latency + variance,
    // moderate angular velocity, curvature well above 1 (wandering path),
    // accuracy that degrades with distance (negative slope), natural
    // fire-interval variance, and (structurally, by definition of the view
    // gate) ZERO fire-while-occluded rate — an honest player cannot pull
    // the trigger on a target they cannot see.
    const honestLike = [
      9, // mean_reaction_latency_ticks
      3.5, // reaction_latency_stddev_ticks
      25, // mean_angular_velocity_deg_s
      180, // peak_angular_velocity_deg_s
      6.0, // aim_path_curvature
      0.05, // flick_efficiency
      0.35, // accuracy
      -0.25, // accuracy_vs_distance_slope (worse far away — honest)
      0.3, // accuracy_under_high_fire_rate
      14, // fire_interval_mean_ticks
      22, // fire_interval_variance_ticks
      8, // shots_fired
      0.02, // aim_onset_while_occluded_rate
      5, // mean_aim_speed_while_occluded_deg_s
      0.6, // frac_ticks_moving
      0 // fire_while_occluded_rate — honest players cannot fire on what they can't see
    ];
    const proba = await model.predictCheatProbability(honestLike);
    // eslint-disable-next-line no-console -- test evidence, reported to the task's caller.
    console.log(`[onnxModel.test] honest-like feature vector -> P(cheat) = ${proba}`);
    expect(proba).toBeGreaterThanOrEqual(0);
    expect(proba).toBeLessThanOrEqual(1);
    expect(proba).toBeLessThan(DEFAULT_FLAG_THRESHOLD);

    await model.dispose();
  });

  it('rejects a feature vector of the wrong length rather than silently misaligning it', async () => {
    const model = await loadDetectorModel({ modelPath: REAL_MODEL_PATH, metaPath: REAL_META_PATH });
    expect(model.available).toBe(true);
    if (!model.available) return;

    await expect(model.predictCheatProbability([1, 2, 3])).rejects.toThrow(/length/);
    await model.dispose();
  });

  it('rejects predictCheatProbability after dispose() rather than using a released session', async () => {
    const model = await loadDetectorModel({ modelPath: REAL_MODEL_PATH, metaPath: REAL_META_PATH });
    expect(model.available).toBe(true);
    if (!model.available) return;

    await model.dispose();
    await expect(model.predictCheatProbability(new Array(16).fill(0))).rejects.toThrow(/dispose/);
  });

  it('dispose() is idempotent — calling it twice does not throw', async () => {
    const model = await loadDetectorModel({ modelPath: REAL_MODEL_PATH, metaPath: REAL_META_PATH });
    expect(model.available).toBe(true);
    if (!model.available) return;

    await model.dispose();
    await expect(model.dispose()).resolves.toBeUndefined();
  });
});

describe('detector/onnxModel.ts — no usable probability output', () => {
  it('degrades gracefully when the ONNX graph has no [N,2]-tensor probability output at all', async () => {
    // Fixture: the real model with every output EXCEPT output_label
    // stripped (built via onnx.checker-validated graph surgery, see this
    // test file's sibling `fix_onnx_zipmap.py` for the technique) —
    // simulates an artifact that genuinely has no usable probability
    // signal, exercising the `findUsableProbabilityOutputName` -> null ->
    // `available:false` path without needing onnxruntime-node itself to
    // misbehave.
    const model = await loadDetectorModel({ modelPath: LABEL_ONLY_MODEL_PATH, metaPath: REAL_META_PATH });
    expect(model.available).toBe(false);
    if (model.available) return;
    expect(model.reason).toContain('no output onnxruntime-node can read as a [N,2] probability tensor');
  });
});

describe('detector/onnxModel.ts — graceful degradation (hard requirement)', () => {
  it('never throws when the model file is missing — returns available:false with a reason', async () => {
    const model = await loadDetectorModel({
      modelPath: '/nonexistent/path/model.onnx',
      metaPath: '/nonexistent/path/model_meta.json'
    });
    expect(model.available).toBe(false);
    if (model.available) return;
    expect(model.reason).toContain('failed to load model metadata');
  });

  it('never throws when the metadata file exists but the ONNX file is missing', async () => {
    const model = await loadDetectorModel({
      modelPath: '/nonexistent/path/model.onnx',
      metaPath: REAL_META_PATH
    });
    expect(model.available).toBe(false);
    if (model.available) return;
    expect(model.reason).toContain('failed to load ONNX model');
  });

  it('never throws when the metadata file is corrupt JSON', async () => {
    // Use this test file itself as "corrupt JSON" — guaranteed not to parse.
    const model = await loadDetectorModel({
      modelPath: REAL_MODEL_PATH,
      metaPath: fileURLToPath(import.meta.url)
    });
    expect(model.available).toBe(false);
  });
});
