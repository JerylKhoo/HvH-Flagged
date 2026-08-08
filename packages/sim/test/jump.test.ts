/**
 * Jump + gravity (playtest request: "i cant jump").
 *
 * Vertical motion is authoritative sim state, so the important properties
 * here are the anti-cheat ones: a client cannot fly by spamming `jump`, and
 * the arc stays deterministic (no RNG, no wall clock) so replays and the
 * async ladder keep reproducing bit-identically.
 */

import { describe, expect, it } from 'vitest';
import { tick } from '../src/tick.js';
import { defaultMapGeometry, spawnPositions } from '../src/arena.js';
import { SIM_CONSTANTS } from '../src/state.js';
import type { PlayerId, PlayerInput, PlayerState, WorldState } from '../src/state.js';

const A: PlayerId = 'a';
const B: PlayerId = 'b';

function player(id: PlayerId, pos: { x: number; y: number; z: number }): PlayerState {
  return {
    id,
    pos,
    yaw: 0,
    pitch: 0,
    vel: { x: 0, y: 0, z: 0 },
    health: SIM_CONSTANTS.MAX_HEALTH,
    weapon: 'rifle',
    lastFireTick: -1,
    ammoInMag: SIM_CONSTANTS.MAG_SIZE,
    ammoReserve: SIM_CONSTANTS.RESERVE_AMMO_MAX,
    reloadEndTick: -1
  };
}

function world(): WorldState {
  const [pa, pb] = spawnPositions();
  return {
    tick: 0,
    players: { [A]: player(A, pa), [B]: player(B, pb) },
    playerOrder: [A, B],
    map: defaultMapGeometry(),
    rng: { seed: 12345 },
    status: 'active',
    scores: { [A]: 0, [B]: 0 },
    kills: { [A]: 0, [B]: 0 },
    deaths: { [A]: 0, [B]: 0 },
    round: 1,
    phaseEndTick: -1,
    roundHistory: [],
    matchWinner: null
  };
}

function input(tickIndex: number, overrides: Partial<PlayerInput> = {}): PlayerInput {
  return {
    tick: tickIndex,
    move: { x: 0, z: 0 },
    yaw: 0,
    pitch: 0,
    fire: false,
    ...overrides
  };
}

describe('jump + gravity', () => {
  it('leaves the ground when jump is requested', () => {
    const start = world();
    const next = tick(start, { [A]: input(1, { jump: true }) }).nextState;
    expect(next.players[A]!.pos.y).toBeGreaterThan(0);
  });

  it('returns to the ground and comes to rest', () => {
    let state = tick(world(), { [A]: input(1, { jump: true }) }).nextState;
    let peak = 0;
    // Simulate well past a full hop.
    for (let i = 2; i < 80; i += 1) {
      state = tick(state, { [A]: input(i) }).nextState;
      peak = Math.max(peak, state.players[A]!.pos.y);
    }
    expect(peak).toBeGreaterThan(0.5); // actually got airborne
    expect(state.players[A]!.pos.y).toBe(0); // landed
    expect(state.players[A]!.vel.y).toBe(0); // gravity not still accumulating
  });

  it('never goes below the floor', () => {
    let state = world();
    for (let i = 1; i < 60; i += 1) {
      state = tick(state, { [A]: input(i) }).nextState;
      expect(state.players[A]!.pos.y).toBeGreaterThanOrEqual(0);
    }
  });

  it('cannot fly: holding jump every tick does not accumulate height', () => {
    let state = world();
    let maxY = 0;
    for (let i = 1; i < 200; i += 1) {
      state = tick(state, { [A]: input(i, { jump: true }) }).nextState;
      maxY = Math.max(maxY, state.players[A]!.pos.y);
    }
    // A single hop peaks around v^2/2g; spamming jump must never exceed that
    // by a meaningful margin, because a jump is only honoured while grounded.
    const singleHopPeak =
      (SIM_CONSTANTS.JUMP_VELOCITY * SIM_CONSTANTS.JUMP_VELOCITY) / (2 * SIM_CONSTANTS.GRAVITY);
    expect(maxY).toBeLessThan(singleHopPeak * 1.35);
  });

  it('is deterministic: identical jump inputs produce identical arcs', () => {
    const run = (): readonly number[] => {
      let state = world();
      const ys: number[] = [];
      for (let i = 1; i < 40; i += 1) {
        state = tick(state, { [A]: input(i, { jump: i === 1 }) }).nextState;
        ys.push(state.players[A]!.pos.y);
      }
      return ys;
    };
    expect(run()).toEqual(run());
  });

  it('jumping does not change ground-plane speed (no bunny-hop speed boost)', () => {
    const moving = { move: { x: 1, z: 0 } };
    const grounded = tick(world(), { [A]: input(1, moving) }).nextState;
    const jumping = tick(world(), { [A]: input(1, { ...moving, jump: true }) }).nextState;

    const speedOf = (p: PlayerState): number => Math.hypot(p.vel.x, p.vel.z);
    expect(speedOf(jumping.players[A]!)).toBeCloseTo(speedOf(grounded.players[A]!), 10);
  });
});
