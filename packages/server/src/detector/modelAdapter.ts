/**
 * One inference interface over two model generations.
 *
 * The detector supports two artifacts with genuinely different contracts:
 *
 *   GBM  (`model.onnx`)       16 pooled statistics  -> [N,2] class probabilities
 *   LSTM (`model_lstm.onnx`)  150x15 ordered ticks  -> [N] P(cheat)
 *
 * Rather than branch on model type at all three inference call sites in
 * `detector.ts`, both are wrapped in the single `ScoringModel` shape below,
 * which takes a window of `TickRecord`s and returns a probability. Each
 * adapter owns the conversion its own artifact needs.
 *
 * WHY BOTH REMAIN LOADABLE: the LSTM is the better detector on the metric
 * that matters here (measured 6x lower false positive rate), but swapping a
 * live anti-cheat is exactly the kind of change that should stay reversible.
 * Pointing `DETECTOR_MODEL_PATH` back at `model.onnx` restores the GBM with
 * no code change, and the selection is by artifact FILENAME so there is no
 * separate flag that can drift out of sync with the file actually on disk.
 */

import type { TickRecord } from './tickRecord.js';
import { loadDetectorModel } from './onnxModel.js';
import { loadSequenceModel } from './sequenceModel.js';
import { extractFeatures } from './features.js';
import { SequenceWindow, type SequenceTickInput } from './sequenceWindow.js';

export interface ScoringModelAvailable {
  readonly available: true;
  readonly modelVersion: string;
  readonly kind: 'gbm' | 'lstm';
  readonly featureWindowTicks: number;
  /**
   * Threshold calibrated with the model, or null when the artifact carries
   * none (the GBM's lives in `detector.ts`'s DEFAULT_FLAG_THRESHOLD).
   */
  readonly calibratedThreshold: number | null;
  /** Score one full window of tick records. */
  score(window: readonly TickRecord[]): Promise<number>;
  dispose(): Promise<void>;
}

export interface ScoringModelUnavailable {
  readonly available: false;
  readonly reason: string;
}

export type ScoringModel = ScoringModelAvailable | ScoringModelUnavailable;

/** `TickRecord` -> the field names `sequenceWindow` expects. */
function toSequenceInput(record: TickRecord): SequenceTickInput {
  return {
    yaw: record.yaw,
    pitch: record.pitch,
    posX: record.posX,
    posZ: record.posZ,
    enemyPosX: record.enemyPosX,
    enemyPosZ: record.enemyPosZ,
    enemyVisible: record.enemyVisible,
    targetOccluded: record.targetOccluded,
    moveSpeed: record.moveSpeed,
    fired: record.fired,
    didHit: record.didHit,
    distanceToEnemy: record.distanceToEnemy
  };
}

/**
 * True when the artifact at this path is the sequence model. Keyed on the
 * filename the trainer writes (`export_lstm.py --model-name`), so the
 * decision follows the file rather than a flag someone must remember to
 * flip alongside it.
 */
export function isSequenceModelPath(modelPath: string): boolean {
  return /model_lstm\.onnx$/.test(modelPath);
}

/** Metadata sidecar path for either artifact. */
export function metaPathFor(modelPath: string): string {
  return modelPath.replace(/\.onnx$/, '_meta.json');
}

/**
 * Load whichever model the path points at, behind the common interface.
 * Never throws — mirrors both underlying loaders' contract that a missing or
 * corrupt artifact disables detection rather than crashing the room.
 */
export async function loadScoringModel(modelPath: string): Promise<ScoringModel> {
  if (isSequenceModelPath(modelPath)) {
    const model = await loadSequenceModel({
      modelPath,
      metaPath: metaPathFor(modelPath)
    });
    if (!model.available) return { available: false, reason: model.reason };

    return {
      available: true,
      kind: 'lstm',
      modelVersion: model.modelVersion,
      featureWindowTicks: model.featureWindowTicks,
      calibratedThreshold: model.flagThreshold,

      async score(window: readonly TickRecord[]): Promise<number> {
        // Rebuilt per call rather than kept across calls: `detector.ts`
        // already owns the rolling buffer, and a second stateful window here
        // would be a second place for the two to drift apart.
        const sequence = new SequenceWindow(model.featureWindowTicks);
        for (const record of window) sequence.push(toSequenceInput(record));
        const tensor = sequence.toTensorData();
        if (!tensor) {
          throw new Error(
            `sequence window not full: got ${window.length} ticks, need ${model.featureWindowTicks}`
          );
        }
        return model.predictCheatProbability(tensor);
      },

      dispose: () => model.dispose()
    };
  }

  const model = await loadDetectorModel({
    modelPath,
    metaPath: modelPath.replace(/model\.onnx$/, 'model_meta.json')
  });
  if (!model.available) return { available: false, reason: model.reason };

  return {
    available: true,
    kind: 'gbm',
    modelVersion: model.modelVersion,
    featureWindowTicks: model.featureWindowTicks,
    calibratedThreshold: null,
    score: (window: readonly TickRecord[]) =>
      model.predictCheatProbability(extractFeatures(window)),
    dispose: () => model.dispose()
  };
}
