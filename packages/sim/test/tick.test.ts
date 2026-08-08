import { describe, expect, it } from 'vitest';
import {
  SIM_CONSTANTS,
  createRng,
  tick,
  viewFor,
  type PlayerInput,
  type PlayerState,
  type WorldState
} from '../src/index.js';

function makePlayer(id: string, pos: { x: number; y: number; z: number }): PlayerState {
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

function makeWorld(overrides?: Partial<WorldState>): WorldState {
  // yaw=0/pitch=0 faces +z (see tick.ts's aimDir formula, which MUST match
  // packages/sdk/src/act.ts's atan2(dir.x, dir.z) convention) — p2 sits
  // along +z from p1 so a zero-yaw shot at p1 is aimed at p2 by default.
  const p1 = makePlayer('p1', { x: 0, y: 0, z: 0 });
  const p2 = makePlayer('p2', { x: 0, y: 0, z: 5 });
  return {
    tick: 0,
    players: { p1, p2 },
    playerOrder: ['p1', 'p2'],
    map: { walls: [] },
    rng: createRng(42),
    status: 'warmup',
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

describe('tick() determinism', () => {
  it('produces identical next state from identical (state, inputs)', () => {
    const state = makeWorld();
    const inputs: Record<string, PlayerInput> = {
      p1: { tick: 1, move: { x: 1, z: 0 }, yaw: 0.1, pitch: 0, fire: false },
      p2: { tick: 1, move: { x: 0, z: -1 }, yaw: Math.PI, pitch: 0, fire: false }
    };

    const resultA = tick(state, inputs);
    const resultB = tick(state, inputs);

    expect(resultA.nextState).toEqual(resultB.nextState);
    expect(resultA.events).toEqual(resultB.events);
  });

  it('does not mutate the input state object', () => {
    const state = makeWorld();
    const snapshot = JSON.parse(JSON.stringify(state));
    tick(state, { p1: { tick: 1, move: { x: 1, z: 0 }, yaw: 0, pitch: 0, fire: false } });
    expect(state).toEqual(snapshot);
  });

  it('clamps a speed-hacked move vector to the max move speed', () => {
    const state = makeWorld();
    const cheatedInput: PlayerInput = {
      tick: 1,
      move: { x: 1000, z: 1000 }, // absurd magnitude — must be normalized, not trusted
      yaw: 0,
      pitch: 0,
      fire: false
    };
    const result = tick(state, { p1: cheatedInput });
    const p1 = result.nextState.players.p1;

    const dx = p1.pos.x - state.players.p1.pos.x;
    const dz = p1.pos.z - state.players.p1.pos.z;
    const distanceMoved = Math.sqrt(dx * dx + dz * dz);
    const maxDistancePerTick = SIM_CONSTANTS.MAX_MOVE_SPEED * SIM_CONSTANTS.TICK_DT_SECONDS;

    // Allow tiny floating point slack, but must never exceed the clamp.
    expect(distanceMoved).toBeLessThanOrEqual(maxDistancePerTick + 1e-9);
  });

  it('clamps pitch to the sim pitch limit', () => {
    const state = makeWorld();
    const result = tick(state, {
      p1: { tick: 1, move: { x: 0, z: 0 }, yaw: 0, pitch: 10, fire: false }
    });
    expect(result.nextState.players.p1.pitch).toBeLessThanOrEqual(SIM_CONSTANTS.PITCH_LIMIT_RAD);
  });

  it('enforces the fire-rate clamp (no fire event before the interval elapses)', () => {
    let state = makeWorld({
      players: {
        p1: { ...makePlayer('p1', { x: 0, y: 0, z: 0 }), lastFireTick: 0, yaw: 0, pitch: 0 },
        p2: makePlayer('p2', { x: 5, y: 0, z: 0 })
      }
    });

    const fireInput: PlayerInput = { tick: 1, move: { x: 0, z: 0 }, yaw: 0, pitch: 0, fire: true };
    const result = tick(state, { p1: fireInput });
    const fireEvents = result.events.filter((e) => e.kind === 'fire');
    expect(fireEvents).toHaveLength(0);
  });
});

describe('viewFor() the view gate', () => {
  it('includes an enemy in visibleEnemies when LOS is clear', () => {
    const state = makeWorld();
    const view = viewFor(state, 'p1');
    expect(view.visibleEnemies.map((e) => e.id)).toContain('p2');
  });

  it('structurally omits an occluded enemy — no visible:false flag, just absent', () => {
    const state = makeWorld({
      map: {
        walls: [
          {
            // A wall spanning the full player-eye-height range between p1
            // (z=0) and p2 (z=5, makeWorld's default placement).
            min: { x: -5, y: -1, z: 2 },
            max: { x: 5, y: 5, z: 3 }
          }
        ]
      }
    });
    const view = viewFor(state, 'p1');
    expect(view.visibleEnemies.map((e) => e.id)).not.toContain('p2');
    // No entry at all — not present-but-flagged-hidden.
    expect(view.visibleEnemies).toHaveLength(0);
    // Extra structural guard: nothing resembling a "visible" boolean leaks
    // onto whatever objects ARE present in visibleEnemies either.
    for (const enemy of view.visibleEnemies) {
      expect('visible' in (enemy as unknown as Record<string, unknown>)).toBe(false);
    }
  });

  it('always includes full self state regardless of LOS', () => {
    const state = makeWorld();
    const view = viewFor(state, 'p1');
    expect(view.self.id).toBe('p1');
    expect(view.self.pos).toEqual(state.players.p1.pos);
  });

  it('throws for an unknown playerId rather than silently returning an empty view', () => {
    const state = makeWorld();
    expect(() => viewFor(state, 'no-such-player')).toThrow();
  });
});

describe('tick() — combat: spread and hit probability', () => {
  it('spread half-angle widens with fire rate: rapid-fire spreadAngleRad on FireEvent exceeds a cold first shot', () => {
    // Cold shot: never fired before.
    const coldState = makeWorld({
      tick: 100,
      players: {
        p1: { ...makePlayer('p1', { x: 0, y: 0, z: 0 }), yaw: 0, lastFireTick: -1 },
        p2: makePlayer('p2', { x: 5, y: 0, z: 0 })
      }
    });
    const coldResult = tick(coldState, {
      p1: { tick: 101, move: { x: 0, z: 0 }, yaw: 0, pitch: 0, fire: true }
    });
    const coldFire = coldResult.events.find((e) => e.kind === 'fire');
    expect(coldFire).toBeDefined();

    // Hot shot: fired one tick after the minimum interval elapsed (i.e.
    // firing again as fast as the rate clamp allows).
    const hotState = makeWorld({
      tick: 100,
      players: {
        p1: {
          ...makePlayer('p1', { x: 0, y: 0, z: 0 }),
          yaw: 0,
          lastFireTick: 100 - SIM_CONSTANTS.RIFLE_FIRE_INTERVAL_TICKS
        },
        p2: makePlayer('p2', { x: 5, y: 0, z: 0 })
      }
    });
    const hotResult = tick(hotState, {
      p1: { tick: 101, move: { x: 0, z: 0 }, yaw: 0, pitch: 0, fire: true }
    });
    const hotFire = hotResult.events.find((e) => e.kind === 'fire');
    expect(hotFire).toBeDefined();

    if (coldFire?.kind === 'fire' && hotFire?.kind === 'fire') {
      expect(hotFire.spreadAngleRad).toBeGreaterThan(coldFire.spreadAngleRad);
    }
  });

  it('spread half-angle widens with movement speed at the same fire cadence', () => {
    const stillState = makeWorld({
      tick: 100,
      players: {
        p1: { ...makePlayer('p1', { x: 0, y: 0, z: 0 }), yaw: 0, lastFireTick: -1 },
        p2: makePlayer('p2', { x: 5, y: 0, z: 0 })
      }
    });
    const stillResult = tick(stillState, {
      p1: { tick: 101, move: { x: 0, z: 0 }, yaw: 0, pitch: 0, fire: true }
    });
    const stillFire = stillResult.events.find((e) => e.kind === 'fire');

    const movingState = makeWorld({
      tick: 100,
      players: {
        p1: { ...makePlayer('p1', { x: 0, y: 0, z: 0 }), yaw: 0, lastFireTick: -1 },
        p2: makePlayer('p2', { x: 5, y: 0, z: 0 })
      }
    });
    const movingResult = tick(movingState, {
      p1: { tick: 101, move: { x: 1, z: 0 }, yaw: 0, pitch: 0, fire: true }
    });
    const movingFire = movingResult.events.find((e) => e.kind === 'fire');

    expect(stillFire).toBeDefined();
    expect(movingFire).toBeDefined();
    if (stillFire?.kind === 'fire' && movingFire?.kind === 'fire') {
      expect(movingFire.spreadAngleRad).toBeGreaterThanOrEqual(stillFire.spreadAngleRad);
    }
  });

  it('hit probability falls with distance: many trials at close range land more hits than far range', () => {
    // Fire at maximum "heat" (rapid-fire + full movement speed) so the
    // spread cone is at SPREAD_MAX_ANGLE_RAD, wide enough that distance
    // actually matters for whether the perturbed ray still clips the
    // capsule (radius PLAYER_CAPSULE_RADIUS). At the min spread angle the
    // cone is so narrow that even RIFLE_RANGE-distance shots would still
    // land almost every time, which would make this property untestable.
    function trialHitRate(distance: number, trials: number): number {
      let hits = 0;
      let rng = createRng(2024);
      for (let i = 0; i < trials; i++) {
        const state = makeWorld({
          tick: 1000 + i * 2,
          rng,
          players: {
            // yaw=0 aims along +z (see tick.ts's aimDir formula), so the
            // target must sit along +z from the shooter to be aimed-at.
            p1: {
              ...makePlayer('p1', { x: 0, y: 0, z: 0 }),
              yaw: 0,
              // lastFireTick set so canFire() passes but cadenceFactor is
              // maxed (firing again immediately at the rate-clamp boundary).
              lastFireTick: 1000 + i * 2 - SIM_CONSTANTS.RIFLE_FIRE_INTERVAL_TICKS
            },
            p2: makePlayer('p2', { x: 0, y: 0, z: distance })
          }
        });
        const result = tick(state, {
          p1: {
            tick: state.tick + 1,
            move: { x: 0, z: 1 }, // full-speed movement => max spread heat
            yaw: 0,
            pitch: 0,
            fire: true
          }
        });
        rng = result.nextState.rng;
        const hitEvent = result.events.find((e) => e.kind === 'hit');
        if (hitEvent && hitEvent.kind === 'hit' && hitEvent.didHit) hits++;
      }
      return hits / trials;
    }

    const closeRate = trialHitRate(3, 300);
    const farRate = trialHitRate(90, 300);
    expect(closeRate).toBeGreaterThan(farRate);
  });
});

describe('tick() — non-lethal hit and score accumulation', () => {
  it('a non-lethal hit reduces health, emits no KillEvent, and does not end the round', () => {
    // yaw=0 aims along +z per tick.ts's aimDir formula (cos(pitch)*sin(yaw)
    // on x, cos(pitch)*cos(yaw) on z) — target sits along +z from the shooter.
    const state = makeWorld({
      tick: 100,
      players: {
        p1: { ...makePlayer('p1', { x: 0, y: 0, z: 0 }), yaw: 0 },
        p2: makePlayer('p2', { x: 0, y: 0, z: 1 })
      },
      status: 'active'
    });
    const result = tick(state, {
      p1: { tick: 101, move: { x: 0, z: 0 }, yaw: 0, pitch: 0, fire: true }
    });
    const killEvent = result.events.find((e) => e.kind === 'kill');
    expect(killEvent).toBeUndefined();
    expect(result.nextState.status).toBe('active');
    expect(result.nextState.players.p2.health).toBeLessThan(SIM_CONSTANTS.MAX_HEALTH);
  });

  it('accumulates a killer score on top of an existing score entry rather than overwriting it', () => {
    const state = makeWorld({
      tick: 100,
      players: {
        p1: { ...makePlayer('p1', { x: 0, y: 0, z: 0 }), yaw: 0 },
        p2: makePlayer('p2', { x: 0, y: 0, z: 1 })
      },
      scores: { p1: 3 },
      status: 'active'
    });
    const dying = { ...state, players: { ...state.players, p2: { ...state.players.p2, health: 1 } } };
    const result = tick(dying, {
      p1: { tick: 101, move: { x: 0, z: 0 }, yaw: 0, pitch: 0, fire: true }
    });
    const killEvent = result.events.find((e) => e.kind === 'kill');
    expect(killEvent).toBeDefined();
    expect(result.nextState.scores.p1).toBe(4);
  });
});

describe('tick() — determinism over a multi-hundred-tick match (headline property)', () => {
  function scriptedInputs(t: number): Record<string, PlayerInput> {
    return {
      p1: {
        tick: t,
        move: { x: Math.sin(t * 0.31), z: Math.cos(t * 0.17) },
        yaw: (t * 0.04) % (2 * Math.PI),
        pitch: 0.05 * Math.sin(t * 0.03),
        fire: t % 6 === 0
      },
      p2: {
        tick: t,
        move: { x: Math.cos(t * 0.12), z: Math.sin(t * 0.41) },
        yaw: (t * -0.02) % (2 * Math.PI),
        pitch: 0.05 * Math.cos(t * 0.03),
        fire: t % 4 === 0
      }
    };
  }

  function runMatch(seed: number, totalTicks: number): WorldState {
    let state = makeWorld({
      rng: createRng(seed),
      map: { walls: [{ min: { x: 2, y: 0, z: -2 }, max: { x: 2.5, y: 3, z: 2 } }] }
    });
    for (let t = 1; t <= totalTicks; t++) {
      const result = tick(state, scriptedInputs(t));
      state = result.nextState;
      if (state.status === 'roundOver') {
        // Revive both players so the scripted match keeps advancing — this
        // test only cares about bit-identical trajectories, not round flow.
        state = {
          ...state,
          status: 'active',
          players: {
            ...state.players,
            p1: { ...state.players.p1, health: SIM_CONSTANTS.MAX_HEALTH },
            p2: { ...state.players.p2, health: SIM_CONSTANTS.MAX_HEALTH }
          }
        };
      }
    }
    return state;
  }

  it('same seed + same input sequence produces bit-identical state across two independent 500-tick runs', () => {
    const runA = runMatch(9001, 500);
    const runB = runMatch(9001, 500);
    expect(runA).toEqual(runB);
    expect(runA.rng).toEqual(runB.rng);
  });

  it('diverges when the seed differs, holding the input sequence fixed', () => {
    const runSeedA = runMatch(1, 300);
    const runSeedB = runMatch(2, 300);
    expect(runSeedA.rng).not.toEqual(runSeedB.rng);
    expect(runSeedA).not.toEqual(runSeedB);
  });
});
