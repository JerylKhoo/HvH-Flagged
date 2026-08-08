import { describe, expect, it } from 'vitest';
import { SIM_CONSTANTS, los, type PlayerId, type WorldState } from '@flagged/sim';
import { buildInitialWorldState } from './replayLogic.js';
import {
  cameraChoiceLabel,
  localPlayerIdFor,
  REPLAY_CAMERA_CHOICES,
  viewForCameraChoice,
  type ReplayCameraChoice
} from './replayCameraLogic.js';

const PLAYER_ORDER: readonly [PlayerId, PlayerId] = ['alice', 'bob'];

function occludedState(): WorldState {
  const state = buildInitialWorldState({ rngSeed: 1, playerOrder: PLAYER_ORDER, startTick: 0 });
  const alice = state.players.alice!;
  const occludedAlice = { ...alice, pos: { ...alice.pos, z: 8 } }; // off the center-gap z-range, per arena.ts's geometry
  return { ...state, players: { ...state.players, alice: occludedAlice } };
}

describe('REPLAY_CAMERA_CHOICES', () => {
  it('lists exactly the three swappable views the task requires', () => {
    expect(REPLAY_CAMERA_CHOICES).toEqual(['player1-fps', 'player2-fps', 'spectator']);
  });
});

describe('localPlayerIdFor', () => {
  it('resolves each FPS choice to the matching seat', () => {
    expect(localPlayerIdFor('player1-fps', PLAYER_ORDER)).toBe('alice');
    expect(localPlayerIdFor('player2-fps', PLAYER_ORDER)).toBe('bob');
  });

  it('spectator anchors to player 1 (an implementation detail — spectatorView still shows both)', () => {
    expect(localPlayerIdFor('spectator', PLAYER_ORDER)).toBe('alice');
  });
});

describe('cameraChoiceLabel', () => {
  it('produces a distinct, non-empty label for each choice', () => {
    const labels = REPLAY_CAMERA_CHOICES.map((c) => cameraChoiceLabel(c, PLAYER_ORDER));
    expect(new Set(labels).size).toBe(REPLAY_CAMERA_CHOICES.length);
    for (const label of labels) expect(label.length).toBeGreaterThan(0);
  });
});

describe('viewForCameraChoice — the seam between "which camera" and "what the renderer is allowed to see"', () => {
  it('player1-fps / player2-fps go through the REAL LOS-gated viewFor — an occluded enemy is hidden, exactly like a live honest client', () => {
    const state = occludedState();
    const aliceEye = { x: state.players.alice!.pos.x, y: SIM_CONSTANTS.EYE_HEIGHT, z: state.players.alice!.pos.z };
    const bobEye = { x: state.players.bob!.pos.x, y: SIM_CONSTANTS.EYE_HEIGHT, z: state.players.bob!.pos.z };
    expect(los(aliceEye, bobEye, state.map).clear).toBe(false); // premise: genuinely occluded

    const p1View = viewForCameraChoice(state, 'player1-fps', PLAYER_ORDER);
    expect(p1View.self.id).toBe('alice');
    expect(p1View.visibleEnemies.map((e) => e.id)).not.toContain('bob'); // hidden, exactly like the live view gate
  });

  it('spectator bypasses LOS entirely — both players are always visible, regardless of occlusion', () => {
    const state = occludedState();
    const view = viewForCameraChoice(state, 'spectator', PLAYER_ORDER);
    expect(view.visibleEnemies.map((e) => e.id)).toContain('bob');
  });

  it('switching choice on the SAME state changes only what is visible, never the underlying WorldState', () => {
    const state = occludedState();
    const before = JSON.parse(JSON.stringify(state));
    viewForCameraChoice(state, 'player1-fps', PLAYER_ORDER);
    viewForCameraChoice(state, 'player2-fps', PLAYER_ORDER);
    viewForCameraChoice(state, 'spectator', PLAYER_ORDER);
    expect(state).toEqual(before);
  });

  it('exhausts every declared choice without throwing an "unknown choice" error', () => {
    const state = buildInitialWorldState({ rngSeed: 2, playerOrder: PLAYER_ORDER, startTick: 0 });
    for (const choice of REPLAY_CAMERA_CHOICES) {
      expect(() => viewForCameraChoice(state, choice, PLAYER_ORDER)).not.toThrow();
    }
  });

  it('an unrecognized choice value throws rather than silently defaulting to some view', () => {
    const state = buildInitialWorldState({ rngSeed: 3, playerOrder: PLAYER_ORDER, startTick: 0 });
    expect(() => viewForCameraChoice(state, 'not-a-real-choice' as ReplayCameraChoice, PLAYER_ORDER)).toThrow();
  });
});
