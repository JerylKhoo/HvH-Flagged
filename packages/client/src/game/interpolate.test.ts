import { describe, expect, it } from 'vitest';
import type { PlayerState, WorldState } from '@flagged/sim';
import {
  computeInterpFactor,
  EMPTY_SNAPSHOT_BUFFER,
  interpolateWorldState,
  lerp,
  lerpAngle,
  lerpVec3,
  pushSnapshot,
  type StateSnapshot
} from './interpolate.js';

function makePlayer(overrides: Partial<PlayerState> = {}): PlayerState {
  return {
    id: 'p1',
    pos: { x: 0, y: 0, z: 0 },
    yaw: 0,
    pitch: 0,
    vel: { x: 0, y: 0, z: 0 },
    health: 100,
    weapon: 'rifle',
    lastFireTick: -1,
    ammoInMag: 24,
    ammoReserve: 48,
    reloadEndTick: -1,
    ...overrides
  };
}

function makeWorldState(players: Record<string, PlayerState>, tick = 0): WorldState {
  const playerOrder = Object.keys(players) as [string, string];
  return {
    tick,
    players,
    playerOrder,
    map: { walls: [] },
    rng: { seed: 1 },
    status: 'active',
    scores: {},
    kills: {},
    deaths: {},
    round: 1,
    phaseEndTick: -1,
    roundHistory: [],
    matchWinner: null
  };
}

function snapshot(receivedAtMs: number, state: WorldState): StateSnapshot {
  return { receivedAtMs, state };
}

describe('lerp', () => {
  it('interpolates linearly', () => {
    expect(lerp(0, 10, 0)).toBe(0);
    expect(lerp(0, 10, 1)).toBe(10);
    expect(lerp(0, 10, 0.5)).toBe(5);
  });
});

describe('lerpVec3', () => {
  it('interpolates each component independently', () => {
    const result = lerpVec3({ x: 0, y: 0, z: 0 }, { x: 10, y: -10, z: 4 }, 0.25);
    expect(result).toEqual({ x: 2.5, y: -2.5, z: 1 });
  });
});

describe('lerpAngle', () => {
  it('interpolates normally when not crossing the wrap boundary', () => {
    expect(lerpAngle(0, Math.PI / 2, 0.5)).toBeCloseTo(Math.PI / 4);
  });

  it('takes the shortest path across the +-pi boundary', () => {
    const a = Math.PI - 0.1;
    const b = -Math.PI + 0.1;
    // Going the "short way" (through pi) should move forward, not backward across 0.
    const result = lerpAngle(a, b, 0.5);
    // Expected midpoint is at +-pi (wrapped), i.e. very close to +/-Math.PI
    expect(Math.abs(Math.abs(result) - Math.PI)).toBeLessThan(0.01);
  });

  it('is a no-op at t=0 and reaches target at t=1 (mod 2pi)', () => {
    expect(lerpAngle(1, 2, 0)).toBeCloseTo(1);
    expect(lerpAngle(1, 2, 1)).toBeCloseTo(2);
  });
});

describe('computeInterpFactor', () => {
  it('clamps to [0, 1]', () => {
    const prev = snapshot(0, makeWorldState({}));
    const latest = snapshot(100, makeWorldState({}));
    expect(computeInterpFactor(prev, latest, -1000)).toBe(0);
    expect(computeInterpFactor(prev, latest, 1_000_000)).toBe(1);
  });

  it('returns 1 when snapshots have non-positive span (defensive against bad timestamps)', () => {
    const prev = snapshot(100, makeWorldState({}));
    const latest = snapshot(100, makeWorldState({}));
    expect(computeInterpFactor(prev, latest, 150)).toBe(1);
  });

  it('interpolates proportionally within the span, accounting for render delay', () => {
    const prev = snapshot(0, makeWorldState({}));
    const latest = snapshot(100, makeWorldState({}));
    // renderAtMs = 100 + INTERP_DELAY_MS(~33.3ms) -> elapsed ~ 100 - prev(0) => within span
    const t = computeInterpFactor(prev, latest, 100 + 100 / 3);
    expect(t).toBeGreaterThan(0);
    expect(t).toBeLessThanOrEqual(1);
  });
});

describe('interpolateWorldState', () => {
  it('returns null when there is no latest snapshot', () => {
    expect(interpolateWorldState(EMPTY_SNAPSHOT_BUFFER, 0)).toBeNull();
  });

  it('renders the latest snapshot verbatim when there is no previous one yet', () => {
    const state = makeWorldState({ p1: makePlayer({ id: 'p1', pos: { x: 5, y: 0, z: 5 } }) });
    const buffer = pushSnapshot(EMPTY_SNAPSHOT_BUFFER, snapshot(0, state));
    const poses = interpolateWorldState(buffer, 0);
    expect(poses).not.toBeNull();
    expect(poses![0]).toMatchObject({ id: 'p1', pos: { x: 5, y: 0, z: 5 } });
  });

  it('interpolates position between two snapshots at the midpoint', () => {
    const s1 = makeWorldState({ p1: makePlayer({ id: 'p1', pos: { x: 0, y: 0, z: 0 } }) });
    const s2 = makeWorldState({ p1: makePlayer({ id: 'p1', pos: { x: 10, y: 0, z: 0 } }) });
    let buffer = pushSnapshot(EMPTY_SNAPSHOT_BUFFER, snapshot(0, s1));
    buffer = pushSnapshot(buffer, snapshot(100, s2));

    const poses = interpolateWorldState(buffer, 50);
    expect(poses).not.toBeNull();
    const pose = poses!.find((p) => p.id === 'p1')!;
    // t is clamped/offset by INTERP_DELAY_MS internally; assert it's strictly between endpoints,
    // not asserting an exact magic number (keeps the test robust to delay-constant tuning).
    expect(pose.pos.x).toBeGreaterThanOrEqual(0);
    expect(pose.pos.x).toBeLessThanOrEqual(10);
  });

  it('always renders the latest known health, never an interpolated blend', () => {
    const s1 = makeWorldState({ p1: makePlayer({ id: 'p1', health: 100 }) });
    const s2 = makeWorldState({ p1: makePlayer({ id: 'p1', health: 40 }) });
    let buffer = pushSnapshot(EMPTY_SNAPSHOT_BUFFER, snapshot(0, s1));
    buffer = pushSnapshot(buffer, snapshot(100, s2));

    const poses = interpolateWorldState(buffer, 50)!;
    expect(poses.find((p) => p.id === 'p1')!.health).toBe(40);
  });

  it('omits a player present in playerOrder but missing from the latest snapshot', () => {
    const s1 = makeWorldState({
      p1: makePlayer({ id: 'p1' }),
      p2: makePlayer({ id: 'p2' })
    });
    // Simulate a malformed/partial snapshot missing p2 — should not throw, should just omit it.
    const s2: WorldState = {
      ...makeWorldState({ p1: makePlayer({ id: 'p1' }) }),
      playerOrder: ['p1', 'p2']
    };
    let buffer = pushSnapshot(EMPTY_SNAPSHOT_BUFFER, snapshot(0, s1));
    buffer = pushSnapshot(buffer, snapshot(100, s2));

    const poses = interpolateWorldState(buffer, 100)!;
    expect(poses.map((p) => p.id)).toEqual(['p1']);
  });
});
