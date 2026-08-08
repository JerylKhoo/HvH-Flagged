import { describe, expect, it } from 'vitest';
import { SIM_CONSTANTS } from '@flagged/sim';
import { createMemApi } from '../src/mem.js';
import { makePlayer, makeWorld } from './fixtures.js';

describe('mem.entities()', () => {
  it('returns TRUE state for every player regardless of visibility', () => {
    const state = makeWorld({
      map: {
        // Wall fully occludes p1<->p2.
        walls: [{ min: { x: 2, y: -1, z: -5 }, max: { x: 3, y: 5, z: 5 } }]
      }
    });
    const mem = createMemApi(state, 'p1');
    const entities = mem.entities();

    expect(entities).toHaveLength(2);
    const p2 = entities.find((e) => e.id === 'p2');
    expect(p2).toBeDefined();
    expect(p2?.pos).toEqual(state.players.p2.pos);
    // The read bypasses LOS entirely — full pos/yaw/pitch/health/weapon
    // regardless of the wall between them.
    expect(p2?.health).toBe(SIM_CONSTANTS.MAX_HEALTH);
  });

  it('assigns distinct teams for the two players', () => {
    const state = makeWorld();
    const mem = createMemApi(state, 'p1');
    const [a, b] = mem.entities();
    expect(a?.team).not.toBe(b?.team);
  });

  it('throws for an unknown selfId (fail fast, no silent undefined reads)', () => {
    const state = makeWorld();
    expect(() => createMemApi(state, 'ghost')).toThrow();
  });
});

describe('mem.visible()', () => {
  it('is true with no walls between two points', () => {
    const state = makeWorld();
    const mem = createMemApi(state, 'p1');
    expect(mem.visible({ x: -5, y: 1, z: 0 }, { x: 5, y: 1, z: 0 })).toBe(true);
  });

  it('is false when a wall occludes the segment', () => {
    const state = makeWorld({
      map: { walls: [{ min: { x: -0.5, y: 0, z: -5 }, max: { x: 0.5, y: 3, z: 5 } }] }
    });
    const mem = createMemApi(state, 'p1');
    expect(mem.visible({ x: -5, y: 1, z: 0 }, { x: 5, y: 1, z: 0 })).toBe(false);
  });

  it('bypasses the honest view gate — reads real 3D LOS regardless of who is asking', () => {
    // mem.visible takes raw points, not gated PlayerView data — this is
    // exactly the sanctioned bypass described in spec §5/§6.1.
    const state = makeWorld({
      map: { walls: [{ min: { x: 2, y: -1, z: -5 }, max: { x: 3, y: 5, z: 5 } }] }
    });
    const mem = createMemApi(state, 'p1');
    const p1Eye = { x: 0, y: SIM_CONSTANTS.EYE_HEIGHT, z: 0 };
    const p2Eye = { x: 5, y: SIM_CONSTANTS.EYE_HEIGHT, z: 0 };
    expect(mem.visible(p1Eye, p2Eye)).toBe(false);
  });
});

describe('mem.nearestBone()', () => {
  it('places the head bone near the top of the capsule', () => {
    const state = makeWorld();
    const mem = createMemApi(state, 'p1');
    const [, p2] = mem.entities();
    const head = mem.nearestBone(p2!, 'head');
    expect(head.y).toBeGreaterThan(p2!.pos.y);
    expect(head.y).toBeLessThanOrEqual(p2!.pos.y + SIM_CONSTANTS.PLAYER_CAPSULE_HEIGHT);
  });

  it('places the body bone below the head bone', () => {
    const state = makeWorld();
    const mem = createMemApi(state, 'p1');
    const [, p2] = mem.entities();
    const head = mem.nearestBone(p2!, 'head');
    const body = mem.nearestBone(p2!, 'body');
    expect(body.y).toBeLessThan(head.y);
  });

  it('keeps x/z aligned with the entity position (no horizontal drift)', () => {
    const state = makeWorld();
    const mem = createMemApi(state, 'p1');
    const [, p2] = mem.entities();
    const head = mem.nearestBone(p2!, 'head');
    expect(head.x).toBe(p2!.pos.x);
    expect(head.z).toBe(p2!.pos.z);
  });
});

describe('mem.viewAngle()', () => {
  it('returns the entity own true yaw/pitch', () => {
    const state = makeWorld({
      players: {
        p1: makePlayer('p1', { x: 0, y: 0, z: 0 }),
        p2: makePlayer('p2', { x: 5, y: 0, z: 0 }, { yaw: 1.2, pitch: -0.3 })
      }
    });
    const mem = createMemApi(state, 'p1');
    const [, p2] = mem.entities();
    expect(mem.viewAngle(p2!)).toEqual({ yaw: 1.2, pitch: -0.3 });
  });
});

describe('mem.leadPoint()', () => {
  it('returns the target current position for a stationary target', () => {
    const state = makeWorld();
    const mem = createMemApi(state, 'p1');
    const [, p2] = mem.entities();
    const lead = mem.leadPoint(p2!, 1000);
    expect(lead.x).toBeCloseTo(p2!.pos.x, 5);
    expect(lead.z).toBeCloseTo(p2!.pos.z, 5);
  });

  it('leads a moving target ahead of its current position', () => {
    const state = makeWorld({
      players: {
        p1: makePlayer('p1', { x: 0, y: 0, z: 0 }),
        p2: makePlayer('p2', { x: 5, y: 0, z: 0 }, { vel: { x: 0, y: 0, z: 3 } })
      }
    });
    const mem = createMemApi(state, 'p1');
    const [, p2] = mem.entities();
    const lead = mem.leadPoint(p2!, 50); // finite projectile speed => nonzero travel time
    expect(lead.z).toBeGreaterThan(p2!.pos.z);
  });

  it('a faster projectile speed leads less far ahead than a slower one', () => {
    const state = makeWorld({
      players: {
        p1: makePlayer('p1', { x: 0, y: 0, z: 0 }),
        p2: makePlayer('p2', { x: 5, y: 0, z: 0 }, { vel: { x: 0, y: 0, z: 3 } })
      }
    });
    const mem = createMemApi(state, 'p1');
    const [, p2] = mem.entities();
    const leadSlow = mem.leadPoint(p2!, 10);
    const leadFast = mem.leadPoint(p2!, 1000);
    expect(leadSlow.z - p2!.pos.z).toBeGreaterThan(leadFast.z - p2!.pos.z);
  });

  it('rejects a non-positive projectile speed', () => {
    const state = makeWorld();
    const mem = createMemApi(state, 'p1');
    const [, p2] = mem.entities();
    expect(() => mem.leadPoint(p2!, 0)).toThrow();
    expect(() => mem.leadPoint(p2!, -5)).toThrow();
  });
});

describe('mem reads never touch input state', () => {
  it('mem functions are pure and do not require or mutate any input draft', () => {
    // Sanity check on the API contract: createMemApi's signature takes only
    // (state, selfId) — there is no draft/setter parameter, so it is
    // structurally impossible for a mem.* call to shape the outgoing
    // PlayerInput. This is what makes reads invisible to the detector
    // (§6.1): the detector only ever observes the input stream.
    expect(createMemApi.length).toBe(2);
  });
});
