/**
 * Shared `WorldState` fixture builders for SDK tests. Mirrors the pattern
 * used in `packages/sim/test/tick.test.ts` so both suites stay consistent
 * about what a minimal valid world looks like.
 */

import { createRng, SIM_CONSTANTS, type PlayerState, type WorldState } from '@flagged/sim';

export function makePlayer(id: string, pos: { x: number; y: number; z: number }, overrides?: Partial<PlayerState>): PlayerState {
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
    reloadEndTick: -1,
    ...overrides
  };
}

export function makeWorld(overrides?: Partial<WorldState>): WorldState {
  const p1 = makePlayer('p1', { x: 0, y: 0, z: 0 });
  const p2 = makePlayer('p2', { x: 5, y: 0, z: 0 });
  return {
    tick: 0,
    players: { p1, p2 },
    playerOrder: ['p1', 'p2'],
    map: { walls: [] },
    rng: createRng(42),
    status: 'active',
    scores: {},
    kills: {},
    deaths: {},
    round: 1,
    phaseEndTick: -1,
    roundHistory: [],
    matchWinner: null,
    ...overrides
  };
}
