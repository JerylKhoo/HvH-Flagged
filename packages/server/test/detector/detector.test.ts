/**
 * `detector.ts` integration tests: `LiveDetectorTracker` (per-tick, the
 * `ArenaRoom` seam), `OnnxDetector.adjudicate` (headless, the
 * `packages/api` ladder contract), and `createDetector`'s graceful
 * degradation when the model file is absent/corrupt — the hard
 * requirement that a missing model must never crash the room.
 *
 * Drives real `WorldState` sequences through `@flagged/sim`'s `tick()` (a
 * simple synthetic 1v1 scenario) rather than mocking `WorldState` by hand,
 * so the test exercises the SAME shape of data `ArenaRoom` actually
 * produces.
 */

import { describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  createRng,
  tick,
  SIM_CONSTANTS,
  type PlayerId,
  type PlayerInput,
  type PlayerState,
  type WorldState
} from '@flagged/sim';
import {
  createDetector,
  LiveDetectorTracker,
  OnnxDetector,
  type PlayerInputLog
} from '../../src/detector.js';
import { loadScoringModel, type ScoringModel } from '../../src/detector/modelAdapter.js';
import { FEATURE_WINDOW_TICKS } from '../../src/detector/windowBuffer.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REAL_MODEL_PATH = join(__dirname, '../../../detector-train/out/model.onnx');
const REAL_META_PATH = join(__dirname, '../../../detector-train/out/model_meta.json');

const PLAYER_A: PlayerId = 'playerA';
const PLAYER_B: PlayerId = 'playerB';

function makeArena(): WorldState['map'] {
  return { walls: [] }; // No occlusion — keeps this a pure "does the plumbing work" test.
}

function makePlayer(id: PlayerId, x: number, yaw: number): PlayerState {
  return {
    id,
    pos: { x, y: 0, z: 0 },
    yaw,
    pitch: 0,
    vel: { x: 0, y: 0, z: 0 },
    health: 100,
    weapon: 'rifle',
    lastFireTick: -1,
    ammoInMag: SIM_CONSTANTS.MAG_SIZE,
    ammoReserve: SIM_CONSTANTS.RESERVE_AMMO_MAX,
    reloadEndTick: -1
  };
}

function makeInitialState(): WorldState {
  return {
    tick: 0,
    players: {
      [PLAYER_A]: makePlayer(PLAYER_A, -5, 0),
      [PLAYER_B]: makePlayer(PLAYER_B, 5, Math.PI)
    },
    playerOrder: [PLAYER_A, PLAYER_B],
    map: makeArena(),
    rng: createRng(7),
    status: 'active',
    scores: { [PLAYER_A]: 0, [PLAYER_B]: 0 },
    kills: { [PLAYER_A]: 0, [PLAYER_B]: 0 },
    deaths: { [PLAYER_A]: 0, [PLAYER_B]: 0 },
    round: 1,
    phaseEndTick: -1,
    roundHistory: [],
    matchWinner: null
  };
}

/** Build a simple, deterministic input for one player at tick `t`: gentle yaw drift, fires every 8 ticks. */
function inputFor(t: number, baseYaw: number, fireEvery: number): PlayerInput {
  return {
    tick: t,
    move: { x: 0, z: 0 },
    yaw: baseYaw + Math.sin(t * 0.1) * 0.05,
    pitch: 0,
    fire: fireEvery > 0 && t % fireEvery === 0 && t > 0
  };
}

describe('detector.ts — LiveDetectorTracker (ArenaRoom per-tick seam)', () => {
  it('reports suspicion=0/flagged=false before the window fills, then produces real scores once it does', async () => {
    const model = await loadScoringModel(REAL_MODEL_PATH);
    expect(model.available).toBe(true);
    if (!model.available) return;

    const tracker = new LiveDetectorTracker(model, 0.826);
    expect(tracker.isAvailable).toBe(true);
    expect(tracker.modelVersion).toBe('v3');

    let state = makeInitialState();
    for (let i = 0; i < FEATURE_WINDOW_TICKS - 1; i++) {
      const result = tick(state, {
        [PLAYER_A]: inputFor(state.tick + 1, 0, 8),
        [PLAYER_B]: inputFor(state.tick + 1, Math.PI, 10)
      });
      state = result.nextState;
      await tracker.onTick(state.tick, state, result.events);
    }

    // Window not yet full (149 < 150 ticks buffered) — must not have scored yet.
    expect(tracker.getSuspicion(PLAYER_A)).toBe(0);
    expect(tracker.getFlagged(PLAYER_A)).toBe(false);

    // One more tick fills the window to exactly 150 — inference should now have run.
    const result = tick(state, {
      [PLAYER_A]: inputFor(state.tick + 1, 0, 8),
      [PLAYER_B]: inputFor(state.tick + 1, Math.PI, 10)
    });
    state = result.nextState;
    await tracker.onTick(state.tick, state, result.events);

    const suspicionA = tracker.getSuspicion(PLAYER_A);
    expect(suspicionA).toBeGreaterThanOrEqual(0);
    expect(suspicionA).toBeLessThanOrEqual(1);

    const snapshot = tracker.snapshot();
    expect(snapshot.find((s) => s.playerId === PLAYER_A)).toBeDefined();

    await tracker.dispose();
  });

  it('flags a player once suspicion crosses the configured threshold, and stays flagged (sticky within the match)', async () => {
    const model = await loadScoringModel(REAL_MODEL_PATH);
    expect(model.available).toBe(true);
    if (!model.available) return;

    // Threshold of exactly 0 means any nonzero suspicion flags — isolates
    // the "did the flag bit get set and stay set" behavior from needing a
    // feature vector that happens to score above a realistic threshold.
    // sustainedWindowTicks=1 isolates this test's concern (sticky flag,
    // §7.5: a round is DQ'd not un-DQ'd) from the sustained-duration gate,
    // which has its own dedicated test below.
    const tracker = new LiveDetectorTracker(model, 0, 1);

    let state = makeInitialState();
    for (let i = 0; i < FEATURE_WINDOW_TICKS; i++) {
      const result = tick(state, {
        [PLAYER_A]: inputFor(state.tick + 1, 0, 6),
        [PLAYER_B]: inputFor(state.tick + 1, Math.PI, 10)
      });
      state = result.nextState;
      await tracker.onTick(state.tick, state, result.events);
    }

    expect(tracker.getFlagged(PLAYER_A)).toBe(true);

    // Feed a bunch more ticks where the player goes quiet — flag must
    // remain set (a round is DQ'd, not un-DQ'd mid-match, per §7.5).
    for (let i = 0; i < 20; i++) {
      const result = tick(state, {
        [PLAYER_A]: { tick: state.tick + 1, move: { x: 0, z: 0 }, yaw: 0, pitch: 0, fire: false },
        [PLAYER_B]: { tick: state.tick + 1, move: { x: 0, z: 0 }, yaw: Math.PI, pitch: 0, fire: false }
      });
      state = result.nextState;
      await tracker.onTick(state.tick, state, result.events);
    }
    expect(tracker.getFlagged(PLAYER_A)).toBe(true);

    await tracker.dispose();
  });

  it('sustained-evidence gate: a single above-threshold tick does NOT flag; only a sustained run of consecutive above-threshold ticks does (task brief: "the single most important change")', async () => {
    const model = await loadScoringModel(REAL_MODEL_PATH);
    expect(model.available).toBe(true);
    if (!model.available) return;

    // Threshold 0 means every scored tick counts as "above threshold" once
    // the window is full, so the streak counter increments by exactly one
    // per tick fed after the window fills — this isolates the sustained-
    // duration arithmetic from needing a feature vector that happens to
    // score above a realistic model threshold.
    const sustainedWindowTicks = 5;
    const tracker = new LiveDetectorTracker(model, 0, sustainedWindowTicks);

    let state = makeInitialState();
    // Fill the window exactly (150 ticks) — one score is now buffered, but
    // that is only 1 consecutive above-threshold tick, well short of the
    // 5-tick sustained requirement. A single spike must not flag.
    for (let i = 0; i < FEATURE_WINDOW_TICKS; i++) {
      const result = tick(state, {
        [PLAYER_A]: inputFor(state.tick + 1, 0, 6),
        [PLAYER_B]: inputFor(state.tick + 1, Math.PI, 10)
      });
      state = result.nextState;
      await tracker.onTick(state.tick, state, result.events);
    }
    expect(tracker.getSuspicion(PLAYER_A)).toBeGreaterThan(0);
    expect(tracker.getFlagged(PLAYER_A)).toBe(false); // 1 above-threshold tick < 5 required — a single spike is not proof.

    // Feed 3 more ticks (total streak = 4) — still short of 5.
    for (let i = 0; i < 3; i++) {
      const result = tick(state, {
        [PLAYER_A]: inputFor(state.tick + 1, 0, 6),
        [PLAYER_B]: inputFor(state.tick + 1, Math.PI, 10)
      });
      state = result.nextState;
      await tracker.onTick(state.tick, state, result.events);
    }
    expect(tracker.getFlagged(PLAYER_A)).toBe(false);

    // One more tick brings the streak to exactly 5 — NOW it must flag.
    const result = tick(state, {
      [PLAYER_A]: inputFor(state.tick + 1, 0, 6),
      [PLAYER_B]: inputFor(state.tick + 1, Math.PI, 10)
    });
    state = result.nextState;
    await tracker.onTick(state.tick, state, result.events);
    expect(tracker.getFlagged(PLAYER_A)).toBe(true);

    await tracker.dispose();
  });

  it('sustained-evidence gate: a streak that drops back down resets and does not accumulate across separate spikes', async () => {
    // A fake model with a scripted, deterministic score sequence isolates
    // the streak-reset ARITHMETIC from real model variance: 4 above-
    // threshold ticks, then 1 below-threshold tick (resets the streak to
    // 0), then only 4 more above-threshold ticks — total "above threshold"
    // ticks across the whole run is 8, well past a sustainedWindowTicks=5
    // requirement, but the LONGEST CONSECUTIVE run is only 4 both times.
    // If the gate incorrectly accumulated non-consecutive hits, this would
    // flag; if it correctly requires a consecutive run, it must not.
    // Player A's intended scripted sequence (see comment above). Player B
    // is scored every tick too (`onTick` runs inference for every present
    // player in `world.playerOrder` order, not just A), so calls strictly
    // alternate A, B, A, B, ... (`makeInitialState`'s `playerOrder` is
    // `[PLAYER_A, PLAYER_B]`, fixed) — even call indices are A, odd are B.
    // Player B is pinned to a constant safely below the 0.5 threshold so it
    // never flags and never interferes with reading player A's behavior.
    const scoreSequenceA = [0.9, 0.9, 0.9, 0.9, 0.1, 0.9, 0.9, 0.9, 0.9];
    let callIndex = 0;
    let callIndexA = 0;
    const fakeModel: ScoringModel = {
      available: true,
      kind: 'gbm',
      modelVersion: 'fake-test-model',
      featureWindowTicks: FEATURE_WINDOW_TICKS,
      calibratedThreshold: null,
      score: async () => {
        const isPlayerACall = callIndex % 2 === 0;
        callIndex++;
        if (!isPlayerACall) return 0.05;
        const score = scoreSequenceA[Math.min(callIndexA, scoreSequenceA.length - 1)]!;
        callIndexA++;
        return score;
      },
      dispose: async () => {}
    };

    const sustainedWindowTicks = 5;
    const tracker = new LiveDetectorTracker(fakeModel, 0.5, sustainedWindowTicks);

    let state = makeInitialState();
    // Fill the window (150 ticks) so scoring starts, then feed exactly
    // `scoreSequenceA.length` more ticks — one scored tick per onTick call
    // once the window is full.
    for (let i = 0; i < FEATURE_WINDOW_TICKS - 1; i++) {
      const result = tick(state, {
        [PLAYER_A]: inputFor(state.tick + 1, 0, 6),
        [PLAYER_B]: inputFor(state.tick + 1, Math.PI, 10)
      });
      state = result.nextState;
      await tracker.onTick(state.tick, state, result.events);
    }
    for (let i = 0; i < scoreSequenceA.length; i++) {
      const result = tick(state, {
        [PLAYER_A]: inputFor(state.tick + 1, 0, 6),
        [PLAYER_B]: inputFor(state.tick + 1, Math.PI, 10)
      });
      state = result.nextState;
      await tracker.onTick(state.tick, state, result.events);
    }

    // Longest consecutive run in scoreSequence is 4 (< sustainedWindowTicks
    // 5) both before and after the reset — must never flag despite 8 total
    // above-threshold ticks across the whole sequence.
    expect(tracker.getFlagged(PLAYER_A)).toBe(false);

    await tracker.dispose();
  });
});

describe('detector.ts — OnnxDetector.adjudicate (headless ladder contract)', () => {
  it('adjudicates a real 2-player input log via replay and returns a verdict per player', async () => {
    const model = await loadScoringModel(REAL_MODEL_PATH);
    expect(model.available).toBe(true);
    if (!model.available) return;

    const detector = new OnnxDetector(model, 0.826, 'v1');
    expect(detector.version).toBe('v1');

    const inputsA: PlayerInputLog['inputs'][number][] = [];
    const inputsB: PlayerInputLog['inputs'][number][] = [];
    for (let t = 1; t <= FEATURE_WINDOW_TICKS + 10; t++) {
      inputsA.push(inputFor(t, 0, 7));
      inputsB.push(inputFor(t, Math.PI, 9));
    }

    const logs: PlayerInputLog[] = [
      { playerId: PLAYER_A, inputs: inputsA, events: [] },
      { playerId: PLAYER_B, inputs: inputsB, events: [] }
    ];

    const adjudications = await detector.adjudicate(logs);
    expect(adjudications).toHaveLength(2);
    for (const adj of adjudications) {
      expect(adj.suspicion).toBeGreaterThanOrEqual(0);
      expect(adj.suspicion).toBeLessThanOrEqual(1);
      expect(typeof adj.flagged).toBe('boolean');
      // `flagged` is NOT simply `suspicion >= threshold` any more — it
      // requires a SUSTAINED run of consecutive above-threshold ticks
      // somewhere across the whole match (mirrors LiveDetectorTracker's
      // streak gate; see `hasSustainedFlagRun`). `suspicion` alone (the
      // last window's score) can be >= threshold without `flagged` being
      // true if that high score never sustained for long enough.
      if (adj.flagged) {
        expect(adj.suspicion).toBeGreaterThanOrEqual(0.826);
      }
    }

    await detector.dispose();
  });

  it('flagged requires a SUSTAINED run, not just one high-scoring window (mirrors the live tracker contract)', async () => {
    const model = await loadScoringModel(REAL_MODEL_PATH);
    expect(model.available).toBe(true);
    if (!model.available) return;

    // Threshold 0 + a short match: only FEATURE_WINDOW_TICKS + 3 ticks means
    // at most 4 scored sliding windows exist in the whole match. Requiring
    // a sustain of FEATURE_WINDOW_TICKS + 100 (impossible to reach with
    // only 4 scored ticks) proves `flagged` is gated on sustain length, not
    // merely "some window scored >= threshold" (which threshold=0 would
    // trivially satisfy on every scored tick).
    const impossibleSustain = FEATURE_WINDOW_TICKS + 100;
    const detector = new OnnxDetector(model, 0, undefined, impossibleSustain);

    const inputsA: PlayerInputLog['inputs'][number][] = [];
    const inputsB: PlayerInputLog['inputs'][number][] = [];
    for (let t = 1; t <= FEATURE_WINDOW_TICKS + 3; t++) {
      inputsA.push(inputFor(t, 0, 7));
      inputsB.push(inputFor(t, Math.PI, 9));
    }
    const logs: PlayerInputLog[] = [
      { playerId: PLAYER_A, inputs: inputsA, events: [] },
      { playerId: PLAYER_B, inputs: inputsB, events: [] }
    ];

    const adjudications = await detector.adjudicate(logs);
    for (const adj of adjudications) {
      // suspicion (last-window score) can be anything, but with an
      // unreachable sustain requirement, flagged must always be false.
      expect(adj.flagged).toBe(false);
    }

    await detector.dispose();
  });

  it('returns unflagged/suspicion=0 for a non-2-player log set rather than throwing', async () => {
    const model = await loadScoringModel(REAL_MODEL_PATH);
    expect(model.available).toBe(true);
    if (!model.available) return;

    const detector = new OnnxDetector(model, 0.826);
    const result = await detector.adjudicate([{ playerId: PLAYER_A, inputs: [], events: [] }]);
    expect(result).toEqual([{ playerId: PLAYER_A, flagged: false, suspicion: 0 }]);

    await detector.dispose();
  });
});

describe('detector.ts — createDetector graceful degradation (hard requirement)', () => {
  it('never throws when DETECTOR_MODEL_PATH points nowhere, and every method becomes a safe no-op', async () => {
    const bundle = await createDetector({
      DETECTOR_MODEL_PATH: '/nonexistent/model.onnx',
      DETECTOR_FLAG_THRESHOLD: '0.826'
    } as unknown as NodeJS.ProcessEnv);

    expect(bundle.modelAvailable).toBe(false);
    expect(bundle.detector.isAvailable).toBe(false);

    const adjudications = await bundle.detector.adjudicate([
      { playerId: PLAYER_A, inputs: [], events: [] },
      { playerId: PLAYER_B, inputs: [], events: [] }
    ]);
    expect(adjudications).toEqual([
      { playerId: PLAYER_A, flagged: false, suspicion: 0 },
      { playerId: PLAYER_B, flagged: false, suspicion: 0 }
    ]);

    const tracker = bundle.createLiveTracker();
    expect(tracker.isAvailable).toBe(false);
    expect(tracker.modelVersion).toBeNull();

    let state = makeInitialState();
    for (let i = 0; i < 5; i++) {
      const result = tick(state, {
        [PLAYER_A]: inputFor(state.tick + 1, 0, 3),
        [PLAYER_B]: inputFor(state.tick + 1, Math.PI, 3)
      });
      state = result.nextState;
      // Must not throw even though the model is unavailable.
      await tracker.onTick(state.tick, state, result.events);
    }
    expect(tracker.getSuspicion(PLAYER_A)).toBe(0);
    expect(tracker.getFlagged(PLAYER_A)).toBe(false);

    await tracker.dispose();
    await bundle.detector.dispose();
  });

  it('uses the real model when DETECTOR_MODEL_PATH/env are valid (sanity check the happy path too)', async () => {
    const bundle = await createDetector({
      DETECTOR_MODEL_PATH: REAL_MODEL_PATH,
      DETECTOR_FLAG_THRESHOLD: '0.826',
      DETECTOR_VERSION: 'v1'
    } as unknown as NodeJS.ProcessEnv);

    expect(bundle.modelAvailable).toBe(true);
    expect(bundle.detector.version).toBe('v1');

    await bundle.detector.dispose();
  });
});
