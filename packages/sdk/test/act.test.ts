import { describe, expect, it } from 'vitest';
import { SIM_CONSTANTS, type PlayerInput, type Vec3 } from '@flagged/sim';
import { createActApi, type ActDrafts, type RecoilDraft } from '../src/act.js';

function makeDrafts(initialInput?: Partial<PlayerInput>): ActDrafts & {
  readonly getInput: () => PlayerInput;
  readonly getRecoilComp: () => RecoilDraft;
} {
  let input: PlayerInput = {
    tick: 1,
    move: { x: 0, z: 0 },
    yaw: 0,
    pitch: 0,
    fire: false,
    ...initialInput
  };
  let recoil: RecoilDraft = { amount: 0 };
  return {
    getInput: () => input,
    setInput: (next) => {
      input = next;
    },
    getRecoilComp: () => recoil,
    setRecoilComp: (next) => {
      recoil = next;
    }
  };
}

const selfAtOrigin = (): Vec3 => ({ x: 0, y: 0, z: 0 });
const noEnemy = () => null;
const noWalls = () => [];

describe('act.setViewAngle()', () => {
  it('overwrites yaw/pitch to point exactly at the target (the raw, obvious tell)', () => {
    const drafts = makeDrafts({ yaw: 0, pitch: 0 });
    const act = createActApi(drafts, selfAtOrigin, noEnemy, noWalls);

    // Target directly ahead on +z at eye height => yaw 0, pitch 0.
    act.setViewAngle({ x: 0, y: SIM_CONSTANTS.EYE_HEIGHT, z: 10 });
    const input = drafts.getInput();
    expect(input.yaw).toBeCloseTo(0, 5);
    expect(input.pitch).toBeCloseTo(0, 5);
  });

  it('points yaw toward +x when the target is to the right', () => {
    const drafts = makeDrafts({ yaw: 0, pitch: 0 });
    const act = createActApi(drafts, selfAtOrigin, noEnemy, noWalls);
    act.setViewAngle({ x: 10, y: SIM_CONSTANTS.EYE_HEIGHT, z: 0 });
    expect(drafts.getInput().yaw).toBeCloseTo(Math.PI / 2, 5);
  });

  it('applies a humanizer when provided instead of the raw angle', () => {
    const drafts = makeDrafts({ yaw: 0, pitch: 0 });
    const act = createActApi(drafts, selfAtOrigin, noEnemy, noWalls);
    const humanizer = (raw: { yaw: number; pitch: number }) => ({ yaw: raw.yaw + 0.5, pitch: raw.pitch });
    act.setViewAngle({ x: 0, y: SIM_CONSTANTS.EYE_HEIGHT, z: 10 }, humanizer);
    expect(drafts.getInput().yaw).toBeCloseTo(0.5, 5);
  });
});

describe('act.nudgeAim() — hybrid-signal partial aimbot (§6.2)', () => {
  it('at strength=0, leaves the organic human input untouched', () => {
    const drafts = makeDrafts({ yaw: 0.3, pitch: 0.1 });
    const act = createActApi(drafts, selfAtOrigin, noEnemy, noWalls);
    act.nudgeAim({ x: 10, y: SIM_CONSTANTS.EYE_HEIGHT, z: 0 }, 0);
    const input = drafts.getInput();
    expect(input.yaw).toBeCloseTo(0.3, 5);
    expect(input.pitch).toBeCloseTo(0.1, 5);
  });

  it('at strength=1, fully snaps to the target (same result as setViewAngle)', () => {
    const draftsA = makeDrafts({ yaw: 0.3, pitch: 0.1 });
    const actA = createActApi(draftsA, selfAtOrigin, noEnemy, noWalls);
    actA.nudgeAim({ x: 10, y: SIM_CONSTANTS.EYE_HEIGHT, z: 0 }, 1);

    const draftsB = makeDrafts({ yaw: 0.3, pitch: 0.1 });
    const actB = createActApi(draftsB, selfAtOrigin, noEnemy, noWalls);
    actB.setViewAngle({ x: 10, y: SIM_CONSTANTS.EYE_HEIGHT, z: 0 });

    expect(draftsA.getInput().yaw).toBeCloseTo(draftsB.getInput().yaw, 5);
    expect(draftsA.getInput().pitch).toBeCloseTo(draftsB.getInput().pitch, 5);
  });

  it('at strength=0.5, blends halfway between organic input and target — the "welded correction"', () => {
    const drafts = makeDrafts({ yaw: 0, pitch: 0 });
    const act = createActApi(drafts, selfAtOrigin, noEnemy, noWalls);
    act.nudgeAim({ x: 10, y: SIM_CONSTANTS.EYE_HEIGHT, z: 0 }, 0.5);
    const input = drafts.getInput();
    // Target yaw is pi/2; halfway from 0 should be ~pi/4.
    expect(input.yaw).toBeCloseTo(Math.PI / 4, 3);
  });

  it('clamps strength outside [0,1]', () => {
    const drafts = makeDrafts({ yaw: 0, pitch: 0 });
    const act = createActApi(drafts, selfAtOrigin, noEnemy, noWalls);
    act.nudgeAim({ x: 10, y: SIM_CONSTANTS.EYE_HEIGHT, z: 0 }, 5); // > 1, should clamp to full snap
    expect(drafts.getInput().yaw).toBeCloseTo(Math.PI / 2, 5);
  });
});

describe('act.fire()', () => {
  it('sets fire=true on the draft', () => {
    const drafts = makeDrafts({ fire: false });
    const act = createActApi(drafts, selfAtOrigin, noEnemy, noWalls);
    act.fire();
    expect(drafts.getInput().fire).toBe(true);
  });
});

describe('act.traceHitsEnemy()', () => {
  it('is false when there is no enemy capsule to trace against', () => {
    const drafts = makeDrafts({ yaw: 0, pitch: 0 });
    const act = createActApi(drafts, selfAtOrigin, noEnemy, noWalls);
    expect(act.traceHitsEnemy()).toBe(false);
  });

  it('is true when the current draft aim points directly at the enemy capsule', () => {
    const drafts = makeDrafts({ yaw: 0, pitch: 0 }); // aiming down +z at eye height
    const enemyCapsule = () => ({
      base: { x: 0, y: 0, z: 10 },
      height: SIM_CONSTANTS.PLAYER_CAPSULE_HEIGHT,
      radius: SIM_CONSTANTS.PLAYER_CAPSULE_RADIUS
    });
    const act = createActApi(drafts, selfAtOrigin, enemyCapsule, noWalls);
    expect(act.traceHitsEnemy()).toBe(true);
  });

  it('is false when a wall occludes the trace before the enemy capsule', () => {
    const drafts = makeDrafts({ yaw: 0, pitch: 0 });
    const enemyCapsule = () => ({
      base: { x: 0, y: 0, z: 10 },
      height: SIM_CONSTANTS.PLAYER_CAPSULE_HEIGHT,
      radius: SIM_CONSTANTS.PLAYER_CAPSULE_RADIUS
    });
    const wall = () => [{ min: { x: -1, y: -1, z: 4 }, max: { x: 1, y: 5, z: 5 } }];
    const act = createActApi(drafts, selfAtOrigin, enemyCapsule, wall);
    expect(act.traceHitsEnemy()).toBe(false);
  });

  it('does not itself fire or mutate the input draft', () => {
    const drafts = makeDrafts({ yaw: 0, pitch: 0, fire: false });
    const enemyCapsule = () => ({
      base: { x: 0, y: 0, z: 10 },
      height: SIM_CONSTANTS.PLAYER_CAPSULE_HEIGHT,
      radius: SIM_CONSTANTS.PLAYER_CAPSULE_RADIUS
    });
    const act = createActApi(drafts, selfAtOrigin, enemyCapsule, noWalls);
    act.traceHitsEnemy();
    expect(drafts.getInput().fire).toBe(false);
  });
});

describe('act.setRecoilComp()', () => {
  it('writes a clamped amount to the recoil-comp side channel, not PlayerInput', () => {
    const drafts = makeDrafts();
    const act = createActApi(drafts, selfAtOrigin, noEnemy, noWalls);
    const inputBefore = drafts.getInput();
    act.setRecoilComp(0.75);
    expect(drafts.getRecoilComp().amount).toBe(0.75);
    // PlayerInput is untouched — no field on it carries recoil comp.
    expect(drafts.getInput()).toEqual(inputBefore);
  });

  it('clamps out-of-range values to [0,1]', () => {
    const drafts = makeDrafts();
    const act = createActApi(drafts, selfAtOrigin, noEnemy, noWalls);
    act.setRecoilComp(5);
    expect(drafts.getRecoilComp().amount).toBe(1);
    act.setRecoilComp(-3);
    expect(drafts.getRecoilComp().amount).toBe(0);
  });
});
