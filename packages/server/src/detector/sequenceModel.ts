/**
 * ONNX loading + inference for the LSTM sequence detector.
 *
 * Sits alongside `onnxModel.ts` (the GBM loader) rather than replacing it, so
 * the detector can be rolled back to the tree model by pointing
 * `DETECTOR_MODEL_PATH` at the old artifact. The two have genuinely different
 * contracts and merging them would produce a function that is half shape-2D
 * and half shape-3D depending on a flag — the kind of branch that hides bugs.
 *
 * Contract differences vs the GBM loader, all of which SIMPLIFY this file:
 *
 *   input   [1, T, F] float32   raw per-tick features (not one pooled vector)
 *   output  [N]       float32   P(cheat) directly
 *
 * The GBM export needed `fix_onnx_zipmap.py` and a runtime output probe
 * because skl2onnx wrapped its probabilities in a `Sequence<Map<int64,float>>`
 * that onnxruntime-node cannot deserialize. A torch export emits a plain
 * tensor, so none of that machinery is needed here — but this loader keeps the
 * same hard rule: it NEVER throws. A missing or corrupt model returns
 * `{available:false, reason}` and the room runs with detection disabled.
 *
 * Normalization is baked into the exported graph, so this file feeds RAW
 * features. That is deliberate: shipping mean/std as metadata for the server
 * to apply is what let the GBM's scaling drift out of sync in the first place.
 */

import { readFile } from 'node:fs/promises';
import * as ort from 'onnxruntime-node';
import { SEQUENCE_FEATURE_COUNT } from './sequenceWindow.js';

/** Mirrors `model_lstm_meta.json` — only the fields this module reads. */
export interface SequenceModelMeta {
  readonly model_version: string;
  readonly onnx_input_name: string;
  readonly onnx_output_name: string;
  readonly sequence_feature_names: readonly string[];
  readonly feature_window_ticks: number;
  readonly flag_threshold: number;
}

export interface SequenceModelAvailable {
  readonly available: true;
  readonly modelVersion: string;
  readonly featureWindowTicks: number;
  readonly featureCount: number;
  /** Threshold calibrated during training to hit a target false positive rate. */
  readonly flagThreshold: number;
  /** Runs inference on one flattened `[T*F]` window and returns P(cheat) in [0,1]. */
  predictCheatProbability(window: Float32Array): Promise<number>;
  dispose(): Promise<void>;
}

export interface SequenceModelUnavailable {
  readonly available: false;
  readonly reason: string;
}

export type SequenceModel = SequenceModelAvailable | SequenceModelUnavailable;

function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Load the LSTM model and its metadata sidecar. Never throws — every failure
 * path returns `{available:false}` with a reason for server-side logging.
 */
export async function loadSequenceModel(options: {
  readonly modelPath: string;
  readonly metaPath: string;
}): Promise<SequenceModel> {
  let meta: SequenceModelMeta;
  try {
    meta = JSON.parse(await readFile(options.metaPath, 'utf-8')) as SequenceModelMeta;
  } catch (err) {
    return {
      available: false,
      reason: `failed to load model metadata at "${options.metaPath}": ${describeError(err)}`
    };
  }

  const windowTicks = meta.feature_window_ticks;
  if (!Number.isInteger(windowTicks) || windowTicks < 1) {
    return {
      available: false,
      reason: `model metadata at "${options.metaPath}" has invalid feature_window_ticks: ${String(windowTicks)}`
    };
  }

  const featureCount = meta.sequence_feature_names?.length ?? 0;
  if (featureCount !== SEQUENCE_FEATURE_COUNT) {
    // A mismatch here means the server and the trained model disagree about
    // the channel layout. Inference would still "work" and return plausible
    // numbers computed from misaligned columns, so this must be a hard
    // refusal rather than a warning.
    return {
      available: false,
      reason:
        `model at "${options.modelPath}" expects ${featureCount} per-tick features but this server ` +
        `builds ${SEQUENCE_FEATURE_COUNT} (sequenceWindow.ts). Refusing to load a mismatched channel layout.`
    };
  }

  const threshold = meta.flag_threshold;
  if (!Number.isFinite(threshold) || threshold <= 0 || threshold >= 1) {
    return {
      available: false,
      reason: `model metadata at "${options.metaPath}" has invalid flag_threshold: ${String(threshold)}`
    };
  }

  let session: ort.InferenceSession;
  try {
    session = await ort.InferenceSession.create(options.modelPath, {
      executionProviders: ['cpu']
    });
  } catch (err) {
    return {
      available: false,
      reason: `failed to load ONNX model at "${options.modelPath}": ${describeError(err)}`
    };
  }

  const inputName = session.inputNames.includes(meta.onnx_input_name)
    ? meta.onnx_input_name
    : session.inputNames[0];
  const outputName = session.outputNames.includes(meta.onnx_output_name)
    ? meta.onnx_output_name
    : session.outputNames[0];

  if (!inputName || !outputName) {
    await session.release();
    return {
      available: false,
      reason: `ONNX model at "${options.modelPath}" declares no usable input/output`
    };
  }

  let disposed = false;

  return {
    available: true,
    modelVersion: meta.model_version,
    featureWindowTicks: windowTicks,
    featureCount,
    flagThreshold: threshold,

    async predictCheatProbability(window: Float32Array): Promise<number> {
      const expected = windowTicks * featureCount;
      if (window.length !== expected) {
        throw new Error(
          `sequence window has ${window.length} values, expected ${expected} (${windowTicks} ticks x ${featureCount} features)`
        );
      }
      const tensor = new ort.Tensor('float32', window, [1, windowTicks, featureCount]);
      const result = await session.run({ [inputName]: tensor }, [outputName]);
      const output = result[outputName];
      if (!output) {
        throw new Error('probability output missing from inference result');
      }
      const value = (output.data as Float32Array | Float64Array)[0];
      if (value === undefined || !Number.isFinite(value)) {
        // A non-finite score would propagate into the suspicion gauge and the
        // match report, where it once caused an API rejection with no logging.
        throw new Error('model returned a non-finite probability');
      }
      return Math.min(1, Math.max(0, value));
    },

    async dispose(): Promise<void> {
      if (disposed) return;
      disposed = true;
      await session.release();
    }
  };
}
