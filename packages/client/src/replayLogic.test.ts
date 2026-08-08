import { describe, expect, it } from 'vitest';
import { SIM_CONSTANTS, los, type PlayerId, type PlayerInput } from '@flagged/sim';
import {
  buildInitialWorldState,
  clampTick,
  groupInputsByTick,
  pitchDegrees,
  simulateToTick,
  spectatorView,
  tickRange,
  yawDegrees,
  type PlayerReplayLog,
  type ReplayInitialStateInfo
} from './replayLogic.js';

const PLAYER_ORDER: readonly [PlayerId, PlayerId] = ['alice', 'bob'];

function baseInfo(overrides: Partial<ReplayInitialStateInfo> = {}): ReplayInitialStateInfo {
  return { rngSeed: 42, playerOrder: PLAYER_ORDER, startTick: 0, ...overrides };
}

function makeInput(tick: number, overrides: Partial<PlayerInput> = {}): PlayerInput {
  return { tick, move: { x: 0, z: 0 }, yaw: 0, pitch: 0, fire: false, ...overrides };
}

describe('buildInitialWorldState', () => {
  it('places both players at their spawn positions, facing each other, full health/ammo', () => {
    const state = buildInitialWorldState(baseInfo());
    expect(state.tick).toBe(0);
    expect(state.status).toBe('countdown');
    expect(state.playerOrder).toEqual(PLAYER_ORDER);

    const alice = state.players.alice!;
    const bob = state.players.bob!;
    expect(alice.health).toBe(SIM_CONSTANTS.MAX_HEALTH);
    expect(bob.health).toBe(SIM_CONSTANTS.MAX_HEALTH);
    expect(alice.ammoInMag).toBe(SIM_CONSTANTS.MAG_SIZE);
    expect(alice.ammoReserve).toBe(SIM_CONSTANTS.RESERVE_AMMO_MAX);
    expect(alice.weapon).toBe('rifle');
    // Seat 0 / seat 1 face each other (yaw 0 vs pi) — mirrors ArenaRoom.onJoin.
    expect(alice.yaw).toBe(0);
    expect(bob.yaw).toBe(Math.PI);
    expect(alice.pos.x).not.toBe(bob.pos.x);
  });

  it('seeds tick and phaseEndTick from startTick, not always 0 (solo-warmup drift case)', () => {
    const state = buildInitialWorldState(baseInfo({ startTick: 47 }));
    expect(state.tick).toBe(47);
    expect(state.phaseEndTick).toBe(47 + SIM_CONSTANTS.PRE_ROUND_COUNTDOWN_TICKS);
  });

  it('is a pure function of its input: same info -> identical state, every field', () => {
    const a = buildInitialWorldState(baseInfo());
    const b = buildInitialWorldState(baseInfo());
    expect(a).toEqual(b);
  });

  it('two different rngSeeds still produce the same POSITIONS (spawn is fixed, not randomized, at match start)', () => {
    const a = buildInitialWorldState(baseInfo({ rngSeed: 1 }));
    const b = buildInitialWorldState(baseInfo({ rngSeed: 999 }));
    expect(a.players.alice!.pos).toEqual(b.players.alice!.pos);
    // But the carried RNG STATE itself differs — proven by seeding it into a later draw.
    expect(a.rng.seed).not.toBe(b.rng.seed);
  });
});

describe('groupInputsByTick', () => {
  it('groups per-player logs by the tick the input is FOR, not recording order', () => {
    const logs: PlayerReplayLog[] = [
      { playerId: 'alice', inputs: [makeInput(1, { yaw: 0.1 }), makeInput(2, { yaw: 0.2 })] },
      { playerId: 'bob', inputs: [makeInput(1, { yaw: 3.1 })] }
    ];
    const grouped = groupInputsByTick(logs);
    expect(grouped.get(1)).toEqual({ alice: makeInput(1, { yaw: 0.1 }), bob: makeInput(1, { yaw: 3.1 }) });
    expect(grouped.get(2)).toEqual({ alice: makeInput(2, { yaw: 0.2 }) });
  });
});

describe('tickRange / clampTick', () => {
  it('computes the union tick range across players', () => {
    const logs: PlayerReplayLog[] = [
      { playerId: 'a', inputs: [makeInput(5), makeInput(10)] },
      { playerId: 'b', inputs: [makeInput(2), makeInput(8)] }
    ];
    expect(tickRange(logs)).toEqual({ minTick: 2, maxTick: 10 });
  });

  it('returns {0,0} for empty logs', () => {
    expect(tickRange([])).toEqual({ minTick: 0, maxTick: 0 });
  });

  it('clamps into range, falling back to minTick on a degenerate range', () => {
    expect(clampTick(-5, 0, 100)).toBe(0);
    expect(clampTick(500, 0, 100)).toBe(100);
    expect(clampTick(50, 10, 5)).toBe(10);
  });
});

describe('simulateToTick — determinism (the core replay guarantee)', () => {
  it('same initial state + same input log => bit-identical WorldState at tick N, across repeated calls', () => {
    const initial = buildInitialWorldState(baseInfo());
    const inputsByTick = groupInputsByTick([
      { playerId: 'alice', inputs: buildWalkLog('alice', 40) },
      { playerId: 'bob', inputs: buildWalkLog('bob', 40) }
    ]);

    const first = simulateToTick(initial, inputsByTick, 40);
    const second = simulateToTick(initial, inputsByTick, 40);
    expect(second).toEqual(first);
  });

  it('never mutates the initialState passed in (tick() itself never mutates; this must not either)', () => {
    const initial = buildInitialWorldState(baseInfo());
    const snapshotBefore = JSON.parse(JSON.stringify(initial));
    const inputsByTick = groupInputsByTick([{ playerId: 'alice', inputs: buildWalkLog('alice', 20) }]);
    simulateToTick(initial, inputsByTick, 20);
    expect(initial).toEqual(snapshotBefore);
  });

  it('seeking to an earlier tick and back to a later tick reproduces the SAME state at that later tick (no path-dependence)', () => {
    const initial = buildInitialWorldState(baseInfo());
    const inputsByTick = groupInputsByTick([
      { playerId: 'alice', inputs: buildWalkLog('alice', 50) },
      { playerId: 'bob', inputs: buildWalkLog('bob', 50) }
    ]);

    const direct = simulateToTick(initial, inputsByTick, 30);
    // Simulate past 30, "seek back" to 10, then forward again to 30.
    simulateToTick(initial, inputsByTick, 45);
    const viaDetour = simulateToTick(initial, inputsByTick, 10);
    const backTo30 = simulateToTick(initial, inputsByTick, 30);
    void viaDetour;
    expect(backTo30).toEqual(direct);
  });

  it('a tick with no recorded input for a player treats it as "no new input" (tick() contract), not a crash', () => {
    const initial = buildInitialWorldState(baseInfo());
    // Only alice has input; bob has none at all.
    const inputsByTick = groupInputsByTick([{ playerId: 'alice', inputs: buildWalkLog('alice', 10) }]);
    expect(() => simulateToTick(initial, inputsByTick, 10)).not.toThrow();
  });

  it('targetTick at or before the initial tick returns the initial state unchanged', () => {
    const initial = buildInitialWorldState(baseInfo({ startTick: 5 }));
    const inputsByTick = groupInputsByTick([]);
    expect(simulateToTick(initial, inputsByTick, 5)).toEqual(initial);
    expect(simulateToTick(initial, inputsByTick, 0)).toEqual(initial);
  });

  it('actually advances the tick counter and applies movement (proof this is a REAL simulation, not a no-op)', () => {
    const initial = buildInitialWorldState(baseInfo());
    // Move +x steadily; countdown is frozen so movement only shows up once
    // status flips to 'active' after PRE_ROUND_COUNTDOWN_TICKS — advance
    // well past that.
    const past = SIM_CONSTANTS.PRE_ROUND_COUNTDOWN_TICKS + 30;
    const inputs = groupInputsByTick([
      { playerId: 'alice', inputs: buildMoveLog('alice', past, { x: 1, z: 0 }) },
      { playerId: 'bob', inputs: buildMoveLog('bob', past, { x: 0, z: 0 }) }
    ]);
    const result = simulateToTick(initial, inputs, past);
    expect(result.tick).toBe(past);
    expect(result.status).toBe('active');
    expect(result.players.alice!.pos.x).not.toBe(initial.players.alice!.pos.x);
  });
});

describe('angle formatting', () => {
  it('converts radians to whole degrees', () => {
    expect(yawDegrees(Math.PI)).toBe(180);
    expect(pitchDegrees(-Math.PI / 4)).toBe(-45);
  });
});

function buildWalkLog(_playerId: PlayerId, upToTick: number) {
  const inputs = [];
  for (let t = 1; t <= upToTick; t++) {
    inputs.push(makeInput(t, { yaw: (t * 0.01) % (Math.PI * 2), move: { x: 0.2, z: 0.1 } }));
  }
  return inputs;
}

function buildMoveLog(_playerId: PlayerId, upToTick: number, move: { readonly x: number; readonly z: number }) {
  const inputs = [];
  for (let t = 1; t <= upToTick; t++) {
    inputs.push(makeInput(t, { move }));
  }
  return inputs;
}

describe('spectatorView — the free spectator camera\'s full-visibility view (replay-only, never the live path)', () => {
  it('includes the other player as a visible enemy even when there is NO line of sight between them', () => {
    const state = buildInitialWorldState(baseInfo());
    // Sanity: at spawn, the two players are on opposite sides of the
    // center dividing wall's gap, so there MAY be LOS depending on exact
    // geometry — force a real occlusion case the same way
    // ArenaRoom.test.ts does, by moving one player far off the gap's z
    // range while leaving the other at spawn, then confirm los() itself
    // says occluded (proving this test's premise) before asserting
    // spectatorView ignores that occlusion entirely.
    const alice = state.players.alice!;
    const bob = state.players.bob!;
    const occludedAlice = { ...alice, pos: { ...alice.pos, z: 8 } };
    const occludedState = { ...state, players: { ...state.players, alice: occludedAlice } };

    const aliceEye = { x: occludedAlice.pos.x, y: SIM_CONSTANTS.EYE_HEIGHT, z: occludedAlice.pos.z };
    const bobEye = { x: bob.pos.x, y: SIM_CONSTANTS.EYE_HEIGHT, z: bob.pos.z };
    expect(los(aliceEye, bobEye, occludedState.map).clear).toBe(false); // premise: genuinely occluded

    const view = spectatorView(occludedState, 'alice');
    // Unlike viewFor (the live, view-gated path), spectatorView shows bob
    // regardless — that's the entire point of the free spectator camera.
    expect(view.visibleEnemies.map((e) => e.id)).toContain('bob');
  });

  it('never includes the focus player itself in visibleEnemies', () => {
    const state = buildInitialWorldState(baseInfo());
    const view = spectatorView(state, 'alice');
    expect(view.visibleEnemies.map((e) => e.id)).not.toContain('alice');
  });

  it('throws on an unknown focus player id rather than silently returning an empty/wrong view', () => {
    const state = buildInitialWorldState(baseInfo());
    expect(() => spectatorView(state, 'nobody')).toThrow();
  });
});
