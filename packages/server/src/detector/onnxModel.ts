/**
 * ONNX model loading + inference (§2, §3, §8). Server-side ONLY — never
 * ship the model or an inference call to the client. Loads the model
 * exported by `packages/detector-train` (`out/model.onnx` +
 * `out/model_meta.json`) via `onnxruntime-node`.
 *
 * Hard requirement (task brief): a missing or corrupt model file must NOT
 * crash the room — the game must still run with the detector disabled.
 * `loadDetectorModel` therefore never throws; it returns a `DetectorModel`
 * result object whose `.available` flag callers must check before using
 * `.predictCheatProbability`.
 *
 * REAL BUG FOUND + WORKED AROUND (Task #8 verification, not a claim taken
 * on faith): `model_meta.json.onnx_output_names` says `["label",
 * "probabilities"]`, but the ACTUAL exported graph's output names are
 * `output_label` and `output_probability` (skl2onnx's default naming) —
 * the metadata's claimed names do not exist in the graph at all. Worse:
 * `output_probability` is a `Sequence<Map<int64,float>>` (skl2onnx's
 * default ZipMap wrapping), and `onnxruntime-node` — the exact runtime
 * §2/§3/.env.example mandate — CANNOT deserialize that type: requesting
 * it from `session.run()` throws "Non tensor type is temporarily not
 * supported" for the ENTIRE call, not just that output. This is a
 * hard limitation of the Node N-API binding (Python's `onnxruntime`
 * handles ZipMap fine, which is why `train.py`'s own verification never
 * caught it). Confirmed via `out/model.onnx`'s actual ONNX graph: a
 * `TreeEnsembleClassifier` node already produces a PLAIN TENSOR
 * (`proba_output`) internally, which a `ZipMap` node then wraps — the
 * tensor-shaped data exists in the graph and was simply never exposed as
 * a top-level output. `packages/detector-train/fix_onnx_zipmap.py` is a
 * one-off, non-retraining fix that adds `proba_output` as an ADDITIONAL
 * plain-tensor graph output (verified numerically identical to the
 * original ZipMap output, max abs diff 0.0) — it does not touch a single
 * learned parameter.
 *
 * This module does NOT hardcode the resulting output name. At load time
 * it probes `session.outputNames` with a zero-feature-vector inference
 * and keeps whichever non-label output actually resolves to a `[N,2]`
 * float tensor, falling back to the ZipMap path (best-effort, will likely
 * fail under onnxruntime-node) only if no plain-tensor candidate exists —
 * so this loader self-heals if the artifact is regenerated with a fixed
 * export pipeline later, and degrades to `available:false` with a clear
 * reason if it genuinely cannot find a usable probability output.
 */

import { readFile } from 'node:fs/promises';
import * as ort from 'onnxruntime-node';

/** Mirrors `model_meta.json`'s shape — only the fields this module actually reads. */
export interface ModelMeta {
  readonly model_version: string;
  readonly onnx_input_name: string;
  readonly onnx_output_names: readonly string[];
  readonly positive_class_label: number;
  readonly feature_names_ordered: readonly string[];
  readonly feature_window_ticks: number;
}

export interface DetectorModelAvailable {
  readonly available: true;
  readonly modelVersion: string;
  readonly featureNamesOrdered: readonly string[];
  readonly featureWindowTicks: number;
  /** Runs inference on ONE feature vector (length must equal `featureNamesOrdered.length`) and returns P(class=1="cheat") in [0,1]. */
  predictCheatProbability(features: readonly number[]): Promise<number>;
  /** Release the underlying onnxruntime session. Safe to call multiple times. */
  dispose(): Promise<void>;
}

export interface DetectorModelUnavailable {
  readonly available: false;
  /** Human-readable reason the model could not be loaded, for server-side logging only — never surfaced to a client. */
  readonly reason: string;
}

export type DetectorModel = DetectorModelAvailable | DetectorModelUnavailable;

/**
 * Load the ONNX model + its metadata sidecar from disk. Never throws:
 * returns `{ available: false, reason }` on ANY failure (missing file,
 * malformed JSON, ONNX load error, shape mismatch, no usable probability
 * output) so callers can run the room with the detector disabled rather
 * than crashing it.
 */
export async function loadDetectorModel(options: {
  readonly modelPath: string;
  readonly metaPath: string;
}): Promise<DetectorModel> {
  let meta: ModelMeta;
  try {
    const metaRaw = await readFile(options.metaPath, 'utf-8');
    meta = JSON.parse(metaRaw) as ModelMeta;
  } catch (err) {
    return { available: false, reason: `failed to load model metadata at "${options.metaPath}": ${describeError(err)}` };
  }

  if (!Array.isArray(meta.feature_names_ordered) || meta.feature_names_ordered.length === 0) {
    return { available: false, reason: `model metadata at "${options.metaPath}" has no feature_names_ordered` };
  }
  if (!meta.onnx_input_name) {
    return { available: false, reason: `model metadata at "${options.metaPath}" missing onnx_input_name` };
  }

  let session: ort.InferenceSession;
  try {
    session = await ort.InferenceSession.create(options.modelPath, {
      executionProviders: ['cpu']
    });
  } catch (err) {
    return { available: false, reason: `failed to load ONNX model at "${options.modelPath}": ${describeError(err)}` };
  }

  const featureCount = meta.feature_names_ordered.length;
  const positiveClassLabel = meta.positive_class_label;

  // `meta.onnx_input_name` is trusted for the INPUT (it matched reality in
  // practice), but the session's own `inputNames`/`outputNames` are the
  // ground truth we probe against — see this file's docblock for why the
  // metadata's claimed output names cannot be trusted blindly.
  const inputName = session.inputNames.includes(meta.onnx_input_name)
    ? meta.onnx_input_name
    : session.inputNames[0];
  if (!inputName) {
    await session.release();
    return { available: false, reason: `ONNX model at "${options.modelPath}" declares no inputs` };
  }

  const probabilityOutputName = await findUsableProbabilityOutputName(session, inputName, featureCount);
  if (!probabilityOutputName) {
    await session.release();
    return {
      available: false,
      reason:
        `ONNX model at "${options.modelPath}" has no output onnxruntime-node can read as a [N,2] probability ` +
        `tensor (checked: ${session.outputNames.join(', ')}). See onnxModel.ts's docblock — this usually means ` +
        `the export still ZipMap-wraps probabilities; run detector-train/fix_onnx_zipmap.py against it.`
    };
  }

  let disposed = false;

  return {
    available: true,
    modelVersion: meta.model_version,
    featureNamesOrdered: meta.feature_names_ordered,
    featureWindowTicks: meta.feature_window_ticks,

    async predictCheatProbability(features: readonly number[]): Promise<number> {
      if (disposed) {
        throw new Error('predictCheatProbability called after dispose()');
      }
      if (features.length !== featureCount) {
        throw new Error(
          `feature vector length ${features.length} does not match model's expected ${featureCount} (feature order drift?)`
        );
      }

      const tensor = new ort.Tensor('float32', Float32Array.from(features), [1, featureCount]);
      const results = await session.run({ [inputName]: tensor }, [probabilityOutputName]);
      return extractClass1Probability(results[probabilityOutputName], positiveClassLabel);
    },

    async dispose(): Promise<void> {
      if (disposed) return;
      disposed = true;
      await session.release();
    }
  };
}

/**
 * Probe every non-input output name with a real (zero-vector) inference,
 * requesting ONLY that one output at a time — so a non-tensor output that
 * would otherwise abort the whole `session.run()` call only rules out
 * that candidate, not the entire probe. Returns the first output name
 * that resolves to a `[N,2]` float tensor, or `null` if none do.
 */
async function findUsableProbabilityOutputName(
  session: ort.InferenceSession,
  inputName: string,
  featureCount: number
): Promise<string | null> {
  const probe = new ort.Tensor('float32', new Float32Array(featureCount), [1, featureCount]);

  for (const candidate of session.outputNames) {
    try {
      const result = await session.run({ [inputName]: probe }, [candidate]);
      const output = result[candidate];
      if (output && output.dims.length === 2 && output.dims[1] === 2) {
        return candidate;
      }
    } catch {
      // This candidate isn't a runnable/plain-tensor output (e.g. the
      // ZipMap sequence type) — try the next one rather than failing load.
      continue;
    }
  }
  return null;
}

/** Extract P(class=1) from a confirmed `[N,2]` float tensor output. */
function extractClass1Probability(output: ort.Tensor | undefined, positiveClassLabel: number): number {
  if (!output) {
    throw new Error('probability output missing from inference result');
  }
  const data = output.data as Float32Array | Float64Array;
  const value = data[positiveClassLabel];
  if (value === undefined) {
    throw new Error('probability tensor missing expected class index');
  }
  return value;
}

function describeError(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}
