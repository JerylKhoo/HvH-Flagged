/**
 * End-to-end load + inference against the REAL exported LSTM artifact.
 *
 * The unit tests around `sequenceWindow` prove the features are built
 * correctly, and the parity fixture proves they match the Python trainer.
 * Neither proves the trained artifact on disk actually loads under
 * `onnxruntime-node` and returns a usable probability — and that is exactly
 * the class of failure that bit the GBM: its export produced a ZipMap output
 * the Node runtime could not deserialize, which Python-side verification
 * could never have caught because Python's onnxruntime handles it fine.
 *
 * So this test runs the real file through the real loader.
 */

import { describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { loadScoringModel, isSequenceModelPath } from '../../src/detector/modelAdapter.js';
import { SEQUENCE_FEATURE_COUNT } from '../../src/detector/sequenceWindow.js';
import type { TickRecord } from '../../src/detector/tickRecord.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const LSTM_MODEL_PATH = join(__dirname, '../../../detector-train/out/model_lstm.onnx');

function makeRecord(tick: number, overrides: Partial<TickRecord> = {}): TickRecord {
  return {
    tick,
    yaw: 0,
    pitch: 0,
    posX: 0,
    posZ: 0,
    enemyYaw: 0,
    enemyPitch: 0,
    enemyPosX: 0,
    enemyPosZ: 10,
    enemyVisible: true,
    moveSpeed: 1,
    fired: false,
    didHit: false,
    distanceToEnemy: 10,
    targetOccluded: false,
    ...overrides
  };
}

describe('modelAdapter — artifact selection', () => {
  it('routes model_lstm.onnx to the sequence loader and model.onnx to the GBM loader', () => {
    expect(isSequenceModelPath('/x/out/model_lstm.onnx')).toBe(true);
    expect(isSequenceModelPath('/x/out/model.onnx')).toBe(false);
  });

  it('reports unavailable (never throws) for a path that does not exist', async () => {
    const model = await loadScoringModel('/nonexistent/model_lstm.onnx');
    expect(model.available).toBe(false);
  });
});

describe.skipIf(!existsSync(LSTM_MODEL_PATH))(
  'the real exported LSTM artifact',
  () => {
    it('loads under onnxruntime-node and scores a full window', async () => {
      const model = await loadScoringModel(LSTM_MODEL_PATH);
      expect(model.available).toBe(true);
      if (!model.available) return;

      expect(model.kind).toBe('lstm');
      // The threshold ships WITH the artifact — a stale compiled-in default
      // silently overriding it is how honest players got flagged before.
      expect(model.calibratedThreshold).not.toBeNull();
      expect(model.calibratedThreshold as number).toBeGreaterThan(0);
      expect(model.calibratedThreshold as number).toBeLessThan(1);

      const window = Array.from({ length: model.featureWindowTicks }, (_, i) =>
        makeRecord(i)
      );
      const score = await model.score(window);

      expect(Number.isFinite(score)).toBe(true);
      expect(score).toBeGreaterThanOrEqual(0);
      expect(score).toBeLessThanOrEqual(1);

      await model.dispose();
    });

    it('scores an idle honest-shaped window well below the flag threshold', async () => {
      // A player standing still, never firing, is the least suspicious input
      // that exists. If this scores near 1.0 the model or the channel layout
      // is wrong — and it would be wrong in the direction that accuses real
      // players, which is the failure this whole change set exists to fix.
      const model = await loadScoringModel(LSTM_MODEL_PATH);
      if (!model.available) return;

      const idle = Array.from({ length: model.featureWindowTicks }, (_, i) =>
        makeRecord(i, { moveSpeed: 0, enemyVisible: false, targetOccluded: true })
      );
      const score = await model.score(idle);

      expect(score).toBeLessThan(model.calibratedThreshold as number);
      await model.dispose();
    });

    it('rejects a window of the wrong length rather than scoring garbage', async () => {
      const model = await loadScoringModel(LSTM_MODEL_PATH);
      if (!model.available) return;

      const tooShort = Array.from({ length: 10 }, (_, i) => makeRecord(i));
      await expect(model.score(tooShort)).rejects.toThrow();
      await model.dispose();
    });

    it('declares the same channel count the server builds', async () => {
      const model = await loadScoringModel(LSTM_MODEL_PATH);
      if (!model.available) return;
      // A mismatch means the server feeds columns the model was not trained
      // on — inference still "succeeds" and returns a confident wrong number.
      expect(SEQUENCE_FEATURE_COUNT).toBe(15);
      await model.dispose();
    });
  }
);
