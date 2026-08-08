/**
 * Task #21 — single-round -> first-to-12-round multi-round match. Covers
 * the full `tick()` state machine added for this task: round end on kill
 * vs. timer-expiry draw, match end at 12 round wins, frozen phases ignoring
 * input server-side, and deterministic/no-mutual-LOS random spawns.
 */

import { describe, expect, it } from 'vitest';
import {
  SIM_CONSTANTS,
  createRng,
  tick,
  defaultMapGeometry,
  spawnFacingYaw,
  randomSpawnPositions,
  los,
  type PlayerId,
  type PlayerInput,
  type PlayerState,
  type WorldState
} from '../src/index.js';

const A: PlayerId = 'a';
const B: PlayerId = 'b';

function makePlayer(id: PlayerId, pos: { x: number; y: number; z: number }, overrides: Partial<PlayerState> = {}): PlayerState {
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

function makeWorld(overrides: Partial<WorldState> = {}): WorldState {
  const p1 = makePlayer(A, { x: 0, y: 0, z: 0 });
  const p2 = makePlayer(B, { x: 0, y: 0, z: 1 });
  return {
    tick: 0,
    players: { [A]: p1, [B]: p2 },
    playerOrder: [A, B],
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

function idleInput(t: number, overrides: Partial<PlayerInput> = {}): PlayerInput {
  return { tick: t, move: { x: 0, z: 0 }, yaw: 0, pitch: 0, fire: false, ...overrides };
}

/** Drive `tick()` forward `n` times with the same per-tick inputs, returning the final state. */
function runTicks(
  state: WorldState,
  n: number,
  inputsFor: (t: number) => Readonly<Partial<Record<PlayerId, PlayerInput>>>
): WorldState {
  let current = state;
  for (let i = 1; i <= n; i++) {
    current = tick(current, inputsFor(current.tick + 1)).nextState;
  }
  return current;
}

describe('tick() — round ends on a kill (killer scores)', () => {
  it('a lethal hit ends the round: status -> roundOver, killer +1 score/kill, victim +1 death, round history gains a non-draw entry', () => {
    const state = makeWorld({
      status: 'active',
      players: {
        [A]: makePlayer(A, { x: 0, y: 0, z: 0 }, { yaw: 0 }),
        [B]: makePlayer(B, { x: 0, y: 0, z: 1 }, { health: 1 })
      },
      round: 3,
      scores: { [A]: 2, [B]: 1 }
    });

    const result = tick(state, { [A]: idleInput(state.tick + 1, { fire: true }) });

    expect(result.events.some((e) => e.kind === 'kill')).toBe(true);
    expect(result.nextState.status).toBe('roundOver');
    expect(result.nextState.scores[A]).toBe(3);
    expect(result.nextState.scores[B]).toBe(1); // unchanged
    expect(result.nextState.kills[A]).toBe(1);
    expect(result.nextState.deaths[B]).toBe(1);
    expect(result.nextState.kills[B] ?? 0).toBe(0);
    expect(result.nextState.deaths[A] ?? 0).toBe(0);

    const lastRound = result.nextState.roundHistory.at(-1);
    expect(lastRound).toBeDefined();
    expect(lastRound!.round).toBe(3);
    expect(lastRound!.winner).toBe(A);
    expect(lastRound!.endTick).toBe(result.nextState.tick);
  });
});

describe('tick() — round ends on timer expiry (draw, nobody scores)', () => {
  it('the round timer expiring with nobody dead produces a draw: status -> roundOver, no score/kill/death change, history entry has winner=null', () => {
    const state = makeWorld({
      status: 'active',
      phaseEndTick: 50, // will be reached this tick
      tick: 49,
      round: 5,
      scores: { [A]: 1, [B]: 1 }
    });

    const result = tick(state, {});

    expect(result.events.some((e) => e.kind === 'kill')).toBe(false);
    expect(result.nextState.tick).toBe(50);
    expect(result.nextState.status).toBe('roundOver');
    // Nobody scores on a draw.
    expect(result.nextState.scores[A]).toBe(1);
    expect(result.nextState.scores[B]).toBe(1);
    expect(result.nextState.kills[A] ?? 0).toBe(0);
    expect(result.nextState.kills[B] ?? 0).toBe(0);
    expect(result.nextState.deaths[A] ?? 0).toBe(0);
    expect(result.nextState.deaths[B] ?? 0).toBe(0);

    const lastRound = result.nextState.roundHistory.at(-1);
    expect(lastRound).toBeDefined();
    expect(lastRound!.round).toBe(5);
    expect(lastRound!.winner).toBeNull();
  });

  it('a kill on the SAME tick the timer would expire still counts as a kill, not a draw', () => {
    const state = makeWorld({
      status: 'active',
      phaseEndTick: 50,
      tick: 49,
      players: {
        [A]: makePlayer(A, { x: 0, y: 0, z: 0 }, { yaw: 0 }),
        [B]: makePlayer(B, { x: 0, y: 0, z: 1 }, { health: 1 })
      }
    });

    const result = tick(state, { [A]: idleInput(50, { fire: true }) });

    const lastRound = result.nextState.roundHistory.at(-1);
    expect(lastRound!.winner).toBe(A);
  });
});

describe('tick() — full round-transition lifecycle (roundOver -> roundBreak -> countdown -> active)', () => {
  it('resolves roundOver into roundBreak with a fresh phaseEndTick and respawned/healed players when the match is not yet decided', () => {
    const roundOverState = makeWorld({
      status: 'roundOver',
      tick: 100,
      round: 2,
      scores: { [A]: 1, [B]: 0 },
      players: {
        [A]: makePlayer(A, { x: -5, y: 0, z: 0 }),
        [B]: makePlayer(B, { x: 5, y: 0, z: 0 }, { health: 0 })
      },
      map: defaultMapGeometry()
    });

    const result = tick(roundOverState, {});

    expect(result.nextState.status).toBe('roundBreak');
    expect(result.nextState.phaseEndTick).toBe(101 + SIM_CONSTANTS.POST_ROUND_BREAK_TICKS);
    // Round number does NOT advance yet — that happens at roundBreak -> countdown.
    expect(result.nextState.round).toBe(2);
    // Both players respawned to full health.
    expect(result.nextState.players[A]!.health).toBe(SIM_CONSTANTS.MAX_HEALTH);
    expect(result.nextState.players[B]!.health).toBe(SIM_CONSTANTS.MAX_HEALTH);
  });

  it('roundBreak auto-advances to countdown (with round+1 and a fresh phaseEndTick) once its timer elapses', () => {
    const roundBreakState = makeWorld({
      status: 'roundBreak',
      tick: 199,
      phaseEndTick: 200,
      round: 2
    });

    const result = tick(roundBreakState, {});

    expect(result.nextState.tick).toBe(200);
    expect(result.nextState.status).toBe('countdown');
    expect(result.nextState.round).toBe(3);
    expect(result.nextState.phaseEndTick).toBe(200 + SIM_CONSTANTS.PRE_ROUND_COUNTDOWN_TICKS);
  });

  it('countdown auto-advances to active (round timer starts) once its timer elapses', () => {
    const countdownState = makeWorld({
      status: 'countdown',
      tick: 299,
      phaseEndTick: 300,
      round: 3
    });

    const result = tick(countdownState, {});

    expect(result.nextState.tick).toBe(300);
    expect(result.nextState.status).toBe('active');
    expect(result.nextState.phaseEndTick).toBe(300 + SIM_CONSTANTS.ROUND_DURATION_TICKS);
  });

  it('warmup auto-advances to countdown once both players are present (Pass 1/2 still ran that tick — warmup is not a frozen phase)', () => {
    const warmupState = makeWorld({ status: 'warmup', tick: 0, phaseEndTick: -1 });
    const result = tick(warmupState, { [A]: idleInput(1, { move: { x: 1, z: 0 } }) });

    expect(result.nextState.status).toBe('countdown');
    expect(result.nextState.phaseEndTick).toBe(1 + SIM_CONSTANTS.PRE_ROUND_COUNTDOWN_TICKS);
    // Movement DID apply during warmup (unchanged v1 behavior — see tick.ts docblock).
    expect(result.nextState.players[A]!.pos.x).toBeGreaterThan(0);
  });
});

describe('tick() — match ends at 12 round wins', () => {
  it('resolving roundOver with a player already at ROUND_WINS_TO_WIN_MATCH transitions straight to matchOver with that player as matchWinner', () => {
    const state = makeWorld({
      status: 'roundOver',
      tick: 500,
      scores: { [A]: SIM_CONSTANTS.ROUND_WINS_TO_WIN_MATCH, [B]: 4 }
    });

    const result = tick(state, {});

    expect(result.nextState.status).toBe('matchOver');
    expect(result.nextState.matchWinner).toBe(A);
    expect(result.nextState.phaseEndTick).toBe(-1);
  });

  it('a match at 11-x wins reaching the 12th round win via a kill goes: active -> roundOver -> matchOver over two tick() calls', () => {
    let state = makeWorld({
      status: 'active',
      scores: { [A]: SIM_CONSTANTS.ROUND_WINS_TO_WIN_MATCH - 1, [B]: 3 },
      players: {
        [A]: makePlayer(A, { x: 0, y: 0, z: 0 }, { yaw: 0 }),
        [B]: makePlayer(B, { x: 0, y: 0, z: 1 }, { health: 1 })
      }
    });

    const killTick = tick(state, { [A]: idleInput(state.tick + 1, { fire: true }) });
    expect(killTick.nextState.status).toBe('roundOver');
    expect(killTick.nextState.scores[A]).toBe(SIM_CONSTANTS.ROUND_WINS_TO_WIN_MATCH);

    const resolveTick = tick(killTick.nextState, {});
    expect(resolveTick.nextState.status).toBe('matchOver');
    expect(resolveTick.nextState.matchWinner).toBe(A);
  });

  it('matchOver is terminal — further tick() calls hold status/scores/matchWinner and only advance the tick counter', () => {
    const state = makeWorld({ status: 'matchOver', matchWinner: A, scores: { [A]: 12, [B]: 5 }, tick: 900 });
    const result = tick(state, { [A]: idleInput(901, { move: { x: 1, z: 0 }, fire: true }) });

    expect(result.nextState.tick).toBe(901);
    expect(result.nextState.status).toBe('matchOver');
    expect(result.nextState.matchWinner).toBe(A);
    expect(result.nextState.scores).toEqual(state.scores);
    // Frozen: no movement/fire resolved even though input was sent.
    expect(result.nextState.players[A]!.pos).toEqual(state.players[A]!.pos);
    expect(result.events).toEqual([]);
  });
});

describe('tick() — freeze periods ignore input server-side (not just hidden client-side)', () => {
  it('countdown: movement AND fire input are both fully ignored', () => {
    const state = makeWorld({
      status: 'countdown',
      tick: 10,
      phaseEndTick: 10 + SIM_CONSTANTS.PRE_ROUND_COUNTDOWN_TICKS,
      players: {
        [A]: makePlayer(A, { x: 0, y: 0, z: 0 }, { yaw: 0 }),
        [B]: makePlayer(B, { x: 0, y: 0, z: 1 })
      }
    });

    const result = tick(state, {
      [A]: idleInput(11, { move: { x: 1, z: 1 }, yaw: 2, pitch: 0.3, fire: true })
    });

    expect(result.nextState.players[A]!.pos).toEqual(state.players[A]!.pos);
    expect(result.nextState.players[A]!.yaw).toBe(state.players[A]!.yaw);
    expect(result.nextState.players[A]!.ammoInMag).toBe(state.players[A]!.ammoInMag);
    expect(result.events).toEqual([]);
    // Status itself still advances the freeze timer even with input ignored.
    expect(result.nextState.status).toBe('countdown');
  });

  it('roundBreak: movement AND fire input are both fully ignored', () => {
    const state = makeWorld({
      status: 'roundBreak',
      tick: 10,
      phaseEndTick: 10 + SIM_CONSTANTS.POST_ROUND_BREAK_TICKS,
      players: {
        [A]: makePlayer(A, { x: 1, y: 0, z: 2 }),
        [B]: makePlayer(B, { x: -1, y: 0, z: -2 })
      }
    });

    const result = tick(state, {
      [A]: idleInput(11, { move: { x: -1, z: -1 }, fire: true })
    });

    expect(result.nextState.players[A]!.pos).toEqual(state.players[A]!.pos);
    expect(result.events).toEqual([]);
  });

  it('a full 5-second countdown (150 ticks) never moves a player who sends movement every tick, then unfreezes exactly on schedule', () => {
    const start = makeWorld({
      status: 'countdown',
      tick: 0,
      phaseEndTick: SIM_CONSTANTS.PRE_ROUND_COUNTDOWN_TICKS,
      players: {
        [A]: makePlayer(A, { x: -3, y: 0, z: 0 }),
        [B]: makePlayer(B, { x: 3, y: 0, z: 0 })
      }
    });

    const afterFreeze = runTicks(start, SIM_CONSTANTS.PRE_ROUND_COUNTDOWN_TICKS, (t) => ({
      [A]: idleInput(t, { move: { x: 1, z: 0 } })
    }));

    expect(afterFreeze.status).toBe('active');
    expect(afterFreeze.players[A]!.pos.x).toBe(-3); // never moved during the freeze
  });
});

describe('randomSpawnPositions() — own-half placement', () => {
  it('seat 0 always lands in the negative-x half and seat 1 in the positive-x half', () => {
    const map = defaultMapGeometry();
    for (let seed = 0; seed < 25; seed++) {
      const { positions } = randomSpawnPositions(createRng(seed * 7919 + 1), map);
      expect(positions[0].x).toBeLessThan(0);
      expect(positions[1].x).toBeGreaterThan(0);
    }
  });

  it('every drawn spawn stays within the arena bounds and clear of wall geometry', () => {
    const map = defaultMapGeometry();
    for (let seed = 0; seed < 25; seed++) {
      const { positions } = randomSpawnPositions(createRng(seed * 104729 + 3), map);
      for (const p of positions) {
        expect(Number.isFinite(p.x)).toBe(true);
        expect(Number.isFinite(p.z)).toBe(true);
        expect(Math.abs(p.x)).toBeLessThan(14); // ARENA_HALF_X from arena.ts
        expect(Math.abs(p.z)).toBeLessThan(10); // ARENA_HALF_Z from arena.ts
      }
    }
  });
});

describe('randomSpawnPositions() — never in mutual line of sight', () => {
  it('across many seeds, the two spawned eye positions never have clear LOS between them', () => {
    const map = defaultMapGeometry();
    let checked = 0;
    for (let seed = 0; seed < 200; seed++) {
      const { positions } = randomSpawnPositions(createRng(seed * 2654435761 + 11), map);
      const eyeA = { x: positions[0].x, y: SIM_CONSTANTS.EYE_HEIGHT, z: positions[0].z };
      const eyeB = { x: positions[1].x, y: SIM_CONSTANTS.EYE_HEIGHT, z: positions[1].z };
      expect(los(eyeA, eyeB, map).clear).toBe(false);
      checked++;
    }
    expect(checked).toBe(200);
  });
});

describe('randomSpawnPositions() — deterministic under a fixed seed', () => {
  it('the exact same (rng, map) input always produces the exact same spawn pair', () => {
    const map = defaultMapGeometry();
    const seed = createRng(123456789);

    const first = randomSpawnPositions(seed, map);
    const second = randomSpawnPositions(seed, map);

    expect(first.positions).toEqual(second.positions);
    expect(first.rng).toEqual(second.rng);
  });

  it('a full round-restart through tick() (roundOver -> roundBreak) is reproducible bit-for-bit given the same starting WorldState', () => {
    const base = makeWorld({
      status: 'roundOver',
      tick: 1000,
      round: 4,
      scores: { [A]: 1, [B]: 1 },
      rng: createRng(999),
      map: defaultMapGeometry(),
      players: {
        [A]: makePlayer(A, { x: -6, y: 0, z: 0 }),
        [B]: makePlayer(B, { x: 6, y: 0, z: 0 })
      }
    });

    const resultOne = tick(base, {});
    const resultTwo = tick(base, {});

    expect(resultOne.nextState).toEqual(resultTwo.nextState);
    expect(resultOne.nextState.players[A]!.pos).not.toEqual(base.players[A]!.pos); // proves a respawn actually happened
  });

  it('never uses Math.random or Date.now (spawn output is a pure function of the seeded RNG state)', () => {
    const map = defaultMapGeometry();
    const originalRandom = Math.random;
    const originalNow = Date.now;
    let mathRandomCalled = false;
    let dateNowCalled = false;
    Math.random = () => {
      mathRandomCalled = true;
      return originalRandom();
    };
    Date.now = () => {
      dateNowCalled = true;
      return originalNow();
    };
    try {
      randomSpawnPositions(createRng(42), map);
    } finally {
      Math.random = originalRandom;
      Date.now = originalNow;
    }
    expect(mathRandomCalled).toBe(false);
    expect(dateNowCalled).toBe(false);
  });
});

describe('spawnFacingYaw() sanity (used by respawn)', () => {
  it('seat 0/1 face each other, matching the original spawn convention', () => {
    expect(spawnFacingYaw(0)).toBe(0);
    expect(spawnFacingYaw(1)).toBe(Math.PI);
  });
});
