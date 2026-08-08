import { describe, expect, it } from 'vitest';
import type { PlayerId, PlayerInput } from '@flagged/sim';
import { buildInitialWorldState, groupInputsByTick, simulateToTick, type PlayerReplayLog } from './replayLogic.js';
import { createReplaySimCache } from './replaySimCache.js';

const PLAYER_ORDER: readonly [PlayerId, PlayerId] = ['alice', 'bob'];

function makeInput(tick: number, overrides: Partial<PlayerInput> = {}): PlayerInput {
  return { tick, move: { x: 0.3, z: 0.1 }, yaw: (tick * 0.02) % (Math.PI * 2), pitch: 0, fire: false, ...overrides };
}

function walkLog(upToTick: number) {
  const inputs = [];
  for (let t = 1; t <= upToTick; t++) inputs.push(makeInput(t));
  return inputs;
}

function setup() {
  const initial = buildInitialWorldState({ rngSeed: 7, playerOrder: PLAYER_ORDER, startTick: 0 });
  const logs: PlayerReplayLog[] = [
    { playerId: 'alice', inputs: walkLog(200) },
    { playerId: 'bob', inputs: walkLog(200) }
  ];
  const inputsByTick = groupInputsByTick(logs);
  return { initial, inputsByTick };
}

describe('ReplaySimCache — parity with simulateToTick (never changes the answer, only the cost)', () => {
  it('resolving a tick directly matches simulateToTick called fresh from the initial state', () => {
    const { initial, inputsByTick } = setup();
    const cache = createReplaySimCache(initial, inputsByTick);
    const { state } = cache.resolve(150);
    const expected = simulateToTick(initial, inputsByTick, 150);
    expect(state).toEqual(expected);
  });

  it('a forward seek after a prior resolve still matches a fresh simulateToTick call for that tick', () => {
    const { initial, inputsByTick } = setup();
    let cache = createReplaySimCache(initial, inputsByTick);
    ({ cache } = cache.resolve(50));
    const { state } = cache.resolve(120);
    expect(state).toEqual(simulateToTick(initial, inputsByTick, 120));
  });

  it('a backward seek (below the cached tick) still matches a fresh simulateToTick call — no stale/incorrect reuse', () => {
    const { initial, inputsByTick } = setup();
    let cache = createReplaySimCache(initial, inputsByTick);
    ({ cache } = cache.resolve(150));
    const { state } = cache.resolve(30);
    expect(state).toEqual(simulateToTick(initial, inputsByTick, 30));
  });

  it('repeated resolve() calls for the SAME tick return equal state (idempotent, no drift from re-resolving)', () => {
    const { initial, inputsByTick } = setup();
    let cache = createReplaySimCache(initial, inputsByTick);
    const first = cache.resolve(80);
    cache = first.cache;
    const second = cache.resolve(80);
    expect(second.state).toEqual(first.state);
  });

  it('an alternating forward/backward scrub sequence always agrees with direct simulateToTick at each step', () => {
    const { initial, inputsByTick } = setup();
    let cache = createReplaySimCache(initial, inputsByTick);
    const sequence = [10, 60, 40, 90, 20, 100, 5, 199];
    for (const target of sequence) {
      const resolved = cache.resolve(target);
      cache = resolved.cache;
      expect(resolved.state).toEqual(simulateToTick(initial, inputsByTick, target));
    }
  });

  it('never mutates the initialState it was built from', () => {
    const { initial, inputsByTick } = setup();
    const snapshotBefore = JSON.parse(JSON.stringify(initial));
    const cache = createReplaySimCache(initial, inputsByTick);
    cache.resolve(75);
    expect(initial).toEqual(snapshotBefore);
  });
});
