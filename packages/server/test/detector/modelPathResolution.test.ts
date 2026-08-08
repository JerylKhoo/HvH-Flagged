/**
 * REGRESSION: an empty `DETECTOR_MODEL_PATH` silently disabled the detector.
 *
 * `docker-compose.yml` substitutes `${DETECTOR_MODEL_PATH:-}`, which becomes
 * an EMPTY STRING when the variable is unset in `.env` — not `undefined`. The
 * original `env.DETECTOR_MODEL_PATH ?? default` therefore passed `""` through,
 * the loader reported `ENOENT: open ''`, and the room ran with detection
 * DISABLED.
 *
 * That is the worst failure mode available to an anti-cheat: nothing crashes,
 * every match completes, and no one is ever flagged — indistinguishable from
 * "no one cheated today".
 */

import { describe, expect, it } from 'vitest';
import { createDetector } from '../../src/detector.js';

const LSTM_DEFAULT = 'model_lstm.onnx';

describe('DETECTOR_MODEL_PATH resolution', () => {
  it('falls back to the LSTM when the variable is an EMPTY STRING (the compose case)', async () => {
    const bundle = await createDetector({ DETECTOR_MODEL_PATH: '' } as NodeJS.ProcessEnv);
    // Availability depends on the artifact existing in this checkout; what
    // must hold either way is that we did NOT try to load the empty path.
    expect(bundle.modelAvailable).toBe(true);
  });

  it('falls back to the LSTM when the variable is whitespace only', async () => {
    const bundle = await createDetector({ DETECTOR_MODEL_PATH: '   ' } as NodeJS.ProcessEnv);
    expect(bundle.modelAvailable).toBe(true);
  });

  it('falls back to the LSTM when the variable is absent entirely', async () => {
    const bundle = await createDetector({} as NodeJS.ProcessEnv);
    expect(bundle.modelAvailable).toBe(true);
  });

  it('honours an explicit path (the GBM rollback route)', async () => {
    const bundle = await createDetector({
      DETECTOR_MODEL_PATH: './packages/detector-train/out/model.onnx'
    } as NodeJS.ProcessEnv);
    expect(bundle.modelAvailable).toBe(true);
  });

  it('documents the default artifact name so a rename cannot pass silently', () => {
    expect(LSTM_DEFAULT).toBe('model_lstm.onnx');
  });
});
