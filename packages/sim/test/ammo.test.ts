import { describe, expect, it } from 'vitest';
import {
  SIM_CONSTANTS,
  createRng,
  tick,
  type PlayerInput,
  type PlayerState,
  type WorldState
} from '../src/index.js';

/**
 * Ammo model tests (§5, user-confirmed spec): 24 rounds/mag, 3 magazines
 * (72 total), manual reload on request (~1.5s), an empty magazine blocks
 * firing, and everything is authoritative in `sim` (never client-trusted).
 *
 * Also a regression test for the specific bug this task found and fixed:
 * `tick.ts`'s `advanceAmmo()` originally leaked the ENTIRE previous
 * `PlayerState` back out on its no-op paths (`return prev`), which — once
 * spread last onto `updatedPlayers[id]` — silently overwrote that tick's
 * freshly-resolved `pos`/`yaw`/`pitch`/`vel` with the PREVIOUS tick's
 * values. That bug broke ALL movement/aim the instant ammo fields existed
 * on `PlayerState`, not just reload — see "does not clobber movement/aim
 * when ammo is untouched" below.
 */

function makePlayer(id: string, pos: { x: number; y: number; z: number }, overrides: Partial<PlayerState> = {}): PlayerState {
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

function makeWorld(overrides?: Partial<WorldState>): WorldState {
  const p1 = makePlayer('p1', { x: 0, y: 0, z: 0 });
  const p2 = makePlayer('p2', { x: 0, y: 0, z: 5 });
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

function fireInput(tick: number): PlayerInput {
  return { tick, move: { x: 0, z: 0 }, yaw: 0, pitch: 0, fire: true };
}

function reloadInput(tick: number): PlayerInput {
  return { tick, move: { x: 0, z: 0 }, yaw: 0, pitch: 0, fire: false, reload: true };
}

describe('ammo model — constants', () => {
  it('72 total rounds: MAG_SIZE (24) + RESERVE_AMMO_MAX (48, i.e. two more magazines)', () => {
    expect(SIM_CONSTANTS.MAG_SIZE).toBe(24);
    expect(SIM_CONSTANTS.MAGAZINE_COUNT).toBe(3);
    expect(SIM_CONSTANTS.RESERVE_AMMO_MAX).toBe(48);
    expect(SIM_CONSTANTS.MAG_SIZE + SIM_CONSTANTS.RESERVE_AMMO_MAX).toBe(72);
  });

  it('reload duration is ~1.5s at the 30Hz tick rate', () => {
    expect(SIM_CONSTANTS.RELOAD_DURATION_TICKS).toBe(45);
    expect(SIM_CONSTANTS.RELOAD_DURATION_TICKS / SIM_CONSTANTS.TICK_RATE_HZ).toBeCloseTo(1.5, 5);
  });
});

describe('ammo model — firing decrements the magazine', () => {
  it('a landed fire request decrements ammoInMag by exactly 1', () => {
    const state = makeWorld();
    const result = tick(state, { p1: fireInput(1) });
    expect(result.nextState.players.p1.ammoInMag).toBe(SIM_CONSTANTS.MAG_SIZE - 1);
  });

  it('ammo depletes deterministically across repeated fires at the rate-clamp cadence', () => {
    let state = makeWorld({
      players: {
        p1: makePlayer('p1', { x: 0, y: 0, z: 0 }, { ammoInMag: 3 }),
        p2: makePlayer('p2', { x: 0, y: 0, z: 5 })
      }
    });
    let t = state.tick;
    for (let i = 0; i < 3; i++) {
      t = state.tick + 1 + SIM_CONSTANTS.RIFLE_FIRE_INTERVAL_TICKS * i;
      // Advance lastFireTick manually via repeated ticks at the clamp boundary.
    }
    // Fire once now (ammoInMag: 3 -> 2).
    let result = tick(state, { p1: fireInput(state.tick + 1) });
    state = result.nextState;
    expect(state.players.p1.ammoInMag).toBe(2);

    // Wait out the fire-rate clamp, fire again (2 -> 1).
    for (let i = 0; i < SIM_CONSTANTS.RIFLE_FIRE_INTERVAL_TICKS; i++) {
      result = tick(state, {});
      state = result.nextState;
    }
    result = tick(state, { p1: fireInput(state.tick + 1) });
    state = result.nextState;
    expect(state.players.p1.ammoInMag).toBe(1);
  });
});

describe('ammo model — empty magazine blocks firing (server-authoritative)', () => {
  it('a fire request with ammoInMag === 0 produces no FireEvent, even though fire-rate/health would otherwise allow it', () => {
    const state = makeWorld({
      players: {
        p1: makePlayer('p1', { x: 0, y: 0, z: 0 }, { ammoInMag: 0 }),
        p2: makePlayer('p2', { x: 0, y: 0, z: 5 })
      }
    });
    const result = tick(state, { p1: fireInput(1) });
    expect(result.events.filter((e) => e.kind === 'fire')).toHaveLength(0);
    // Server never trusts the client's claim to have fired: ammo stays at 0, not negative.
    expect(result.nextState.players.p1.ammoInMag).toBe(0);
  });

  it('a client claiming fire:true with an empty mag is simply not believed — no hit/kill events either', () => {
    const state = makeWorld({
      players: {
        p1: makePlayer('p1', { x: 0, y: 0, z: 0 }, { ammoInMag: 0 }),
        p2: makePlayer('p2', { x: 0, y: 0, z: 1 }, { health: 1 })
      },
      status: 'active'
    });
    const result = tick(state, { p1: fireInput(1) });
    expect(result.events).toHaveLength(0);
    expect(result.nextState.players.p2.health).toBe(1);
  });
});

describe('ammo model — manual reload', () => {
  it('a reload request starts an in-progress reload (reloadEndTick set ~45 ticks out) and does not immediately refill', () => {
    const state = makeWorld({
      players: {
        p1: makePlayer('p1', { x: 0, y: 0, z: 0 }, { ammoInMag: 5 }),
        p2: makePlayer('p2', { x: 0, y: 0, z: 5 })
      }
    });
    const result = tick(state, { p1: reloadInput(1) });
    const p1 = result.nextState.players.p1;
    expect(p1.ammoInMag).toBe(5); // unchanged yet
    expect(p1.reloadEndTick).toBe(state.tick + 1 + SIM_CONSTANTS.RELOAD_DURATION_TICKS);
  });

  it('reload completes after RELOAD_DURATION_TICKS and restores a full magazine from reserve', () => {
    let state = makeWorld({
      players: {
        p1: makePlayer('p1', { x: 0, y: 0, z: 0 }, { ammoInMag: 5, ammoReserve: 48 }),
        p2: makePlayer('p2', { x: 0, y: 0, z: 5 })
      }
    });
    let result = tick(state, { p1: reloadInput(state.tick + 1) });
    state = result.nextState;
    const reloadEndTick = state.players.p1.reloadEndTick;
    expect(reloadEndTick).toBeGreaterThan(state.tick);

    // Advance ticks with no input until the reload completes.
    while (state.tick < reloadEndTick) {
      result = tick(state, {});
      state = result.nextState;
    }

    expect(state.players.p1.ammoInMag).toBe(SIM_CONSTANTS.MAG_SIZE);
    expect(state.players.p1.ammoReserve).toBe(48 - (SIM_CONSTANTS.MAG_SIZE - 5));
    expect(state.players.p1.reloadEndTick).toBe(-1);
  });

  it('reserve depletes by exactly what was drawn, never below zero, when reserve is insufficient for a full refill', () => {
    let state = makeWorld({
      players: {
        p1: makePlayer('p1', { x: 0, y: 0, z: 0 }, { ammoInMag: 0, ammoReserve: 10 }),
        p2: makePlayer('p2', { x: 0, y: 0, z: 5 })
      }
    });
    let result = tick(state, { p1: reloadInput(state.tick + 1) });
    state = result.nextState;
    const reloadEndTick = state.players.p1.reloadEndTick;
    while (state.tick < reloadEndTick) {
      result = tick(state, {});
      state = result.nextState;
    }
    // Only 10 reserve rounds available — mag ends up at 10, not the full 24, reserve at 0.
    expect(state.players.p1.ammoInMag).toBe(10);
    expect(state.players.p1.ammoReserve).toBe(0);
  });

  it('firing is blocked while a reload is in progress, even with rounds still chambered from before the reload started', () => {
    // Reload always empties the "in progress" window logically (server
    // trusts nothing client-side) — while reloadEndTick >= 0, fire is
    // rejected regardless of ammoInMag's stale value.
    const state = makeWorld({
      players: {
        p1: makePlayer('p1', { x: 0, y: 0, z: 0 }, { ammoInMag: 5, reloadEndTick: 100 }),
        p2: makePlayer('p2', { x: 0, y: 0, z: 5 })
      },
      tick: 10
    });
    const result = tick(state, { p1: fireInput(11) });
    expect(result.events.filter((e) => e.kind === 'fire')).toHaveLength(0);
  });

  it('a reload request while already reloading is a no-op — never restarts/extends the timer', () => {
    const state = makeWorld({
      tick: 10,
      players: {
        p1: makePlayer('p1', { x: 0, y: 0, z: 0 }, { ammoInMag: 5, reloadEndTick: 40 }),
        p2: makePlayer('p2', { x: 0, y: 0, z: 5 })
      }
    });
    const result = tick(state, { p1: reloadInput(11) });
    expect(result.nextState.players.p1.reloadEndTick).toBe(40);
  });

  it('a reload request with a full magazine is a no-op', () => {
    const state = makeWorld({
      players: {
        p1: makePlayer('p1', { x: 0, y: 0, z: 0 }, { ammoInMag: SIM_CONSTANTS.MAG_SIZE, ammoReserve: 48 }),
        p2: makePlayer('p2', { x: 0, y: 0, z: 5 })
      }
    });
    const result = tick(state, { p1: reloadInput(1) });
    expect(result.nextState.players.p1.reloadEndTick).toBe(-1);
  });

  it('a reload request with no reserve ammo is a no-op', () => {
    const state = makeWorld({
      players: {
        p1: makePlayer('p1', { x: 0, y: 0, z: 0 }, { ammoInMag: 5, ammoReserve: 0 }),
        p2: makePlayer('p2', { x: 0, y: 0, z: 5 })
      }
    });
    const result = tick(state, { p1: reloadInput(1) });
    expect(result.nextState.players.p1.reloadEndTick).toBe(-1);
    expect(result.nextState.players.p1.ammoInMag).toBe(5);
  });
});

describe('ammo model — regression: advanceAmmo must never clobber this tick movement/aim', () => {
  it('does not clobber movement when ammo is untouched (no fire, no reload)', () => {
    const state = makeWorld({
      players: {
        p1: makePlayer('p1', { x: -6, y: 0, z: 0 }),
        p2: makePlayer('p2', { x: 6, y: 0, z: 0 })
      }
    });
    const result = tick(state, {
      p1: { tick: 1, move: { x: 0, z: 1 }, yaw: 0, pitch: 0, fire: false }
    });
    // Movement must actually apply — this is the exact bug this task found:
    // an earlier version of advanceAmmo() returned the ENTIRE stale `prev`
    // object on its no-op paths, which (spread last) silently overwrote
    // pos/yaw/pitch/vel back to the previous tick's values.
    expect(result.nextState.players.p1.pos.z).toBeGreaterThan(0);
  });

  it('does not clobber aim (yaw/pitch) while a reload is in progress', () => {
    const state = makeWorld({
      tick: 10,
      players: {
        p1: makePlayer('p1', { x: 0, y: 0, z: 0 }, { yaw: 0, reloadEndTick: 40 }),
        p2: makePlayer('p2', { x: 0, y: 0, z: 5 })
      }
    });
    const result = tick(state, {
      p1: { tick: 11, move: { x: 0, z: 0 }, yaw: 1.234, pitch: 0.1, fire: false }
    });
    expect(result.nextState.players.p1.yaw).toBeCloseTo(1.234, 5);
    expect(result.nextState.players.p1.pitch).toBeCloseTo(0.1, 5);
  });

  it('does not clobber movement on the exact tick a reload completes', () => {
    let state = makeWorld({
      players: {
        p1: makePlayer('p1', { x: -6, y: 0, z: 0 }, { ammoInMag: 0, ammoReserve: 48, reloadEndTick: 1 }),
        p2: makePlayer('p2', { x: 6, y: 0, z: 0 })
      }
    });
    const result = tick(state, {
      p1: { tick: 1, move: { x: 0, z: 1 }, yaw: 0, pitch: 0, fire: false }
    });
    expect(result.nextState.players.p1.ammoInMag).toBe(SIM_CONSTANTS.MAG_SIZE);
    expect(result.nextState.players.p1.pos.z).toBeGreaterThan(0);
  });
});
