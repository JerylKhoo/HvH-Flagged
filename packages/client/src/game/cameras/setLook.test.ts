/**
 * `CameraRig.setLook` — driving the camera from an authoritative orientation.
 *
 * Two user-visible bugs shared one cause: `FirstPersonCamera` owned its yaw
 * and pitch locally, written only by pointer-lock deltas and a ONE-SHOT
 * `adoptSpawnYaw()` that latches after its first call. Nothing could feed an
 * authoritative orientation back in, so:
 *
 *  - the replay viewer showed a player's body moving while their view stayed
 *    frozen at the spawn facing ("the screen doesn't turn and it doesn't
 *    show the person's view");
 *  - an aim-assisting script rewrote the outgoing `PlayerInput` correctly —
 *    the server aimed and shots landed — but the player's own camera never
 *    moved, so it was invisible to its own user ("the crosshair does not
 *    lock on the enemy").
 *
 * The honest case is the constraint that makes this delicate: with no script
 * loaded, the player's mouse must remain the only authority on where they
 * look. These tests pin both halves.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { SIM_CONSTANTS } from '@flagged/sim';
import { FirstPersonCamera } from './firstPerson.js';
import { SpectatorOrbitCamera } from './spectatorOrbit.js';

type Handler = (e: { button: number }) => void;

function installDomStubs(): void {
  const add = (): void => undefined;
  const remove = (): void => undefined;
  const g = globalThis as Record<string, unknown>;
  g.window = { addEventListener: add, removeEventListener: remove };
  g.document = {
    addEventListener: add,
    removeEventListener: remove,
    pointerLockElement: null,
    exitPointerLock: () => undefined
  };
}

/**
 * A rig with its private Babylon camera stubbed. `attach()` builds a real
 * `UniversalCamera` and throws without a WebGL Engine, so we bypass it —
 * this suite is about the orientation contract, not Babylon.
 */
function makeFirstPerson(): FirstPersonCamera {
  installDomStubs();
  const rig = new FirstPersonCamera();
  // `update()` writes into `camera.rotation`, so the stub needs that member
  // even though this suite never renders anything.
  (rig as unknown as { camera: unknown }).camera = {
    rotation: { set: () => undefined },
    position: { set: () => undefined }
  };
  return rig;
}

function yawOf(rig: FirstPersonCamera): number {
  return (rig as unknown as { yaw: number }).yaw;
}

function pitchOf(rig: FirstPersonCamera): number {
  return (rig as unknown as { pitch: number }).pitch;
}

describe('FirstPersonCamera.setLook', () => {
  afterEach(() => {
    const g = globalThis as Record<string, unknown>;
    delete g.window;
    delete g.document;
  });

  it('applies the given orientation', () => {
    const rig = makeFirstPerson();
    rig.setLook(1.25, 0.4);
    expect(yawOf(rig)).toBeCloseTo(1.25, 6);
    expect(pitchOf(rig)).toBeCloseTo(0.4, 6);
  });

  it('keeps applying on every call — no latch (this is what a replay needs)', () => {
    const rig = makeFirstPerson();
    const sweep = [0, 0.5, 1.5, -2.0, 3.0];
    for (const yaw of sweep) {
      rig.setLook(yaw, 0);
      expect(yawOf(rig)).toBeCloseTo(yaw, 6);
    }
  });

  it('clamps pitch to the simulation limit rather than letting the view flip', () => {
    const rig = makeFirstPerson();
    rig.setLook(0, 99);
    expect(pitchOf(rig)).toBeCloseTo(SIM_CONSTANTS.PITCH_LIMIT_RAD, 6);
    rig.setLook(0, -99);
    expect(pitchOf(rig)).toBeCloseTo(-SIM_CONSTANTS.PITCH_LIMIT_RAD, 6);
  });

  it('ignores non-finite input rather than corrupting the view', () => {
    const rig = makeFirstPerson();
    rig.setLook(0.7, 0.2);
    rig.setLook(Number.NaN, 0.2);
    rig.setLook(0.7, Number.POSITIVE_INFINITY);
    expect(yawOf(rig)).toBeCloseTo(0.7, 6);
    expect(pitchOf(rig)).toBeCloseTo(0.2, 6);
  });

  it('stops a later adoptSpawnYaw from yanking the view back to spawn', () => {
    const rig = makeFirstPerson();
    rig.setLook(2.0, 0);
    rig.adoptSpawnYaw(0);
    expect(yawOf(rig)).toBeCloseTo(2.0, 6);
  });

  it('does not move the view on its own — an honest player is never fought', () => {
    // Nothing but an explicit `setLook` (or the player's mouse) may change
    // orientation. If the live path ever called this unconditionally, an
    // honest player's aim would be dragged every tick.
    const rig = makeFirstPerson();
    const before = yawOf(rig);
    rig.setPosition({ x: 5, y: 0, z: 5 });
    rig.update(0.016);
    expect(yawOf(rig)).toBe(before);
  });
});

describe('SpectatorOrbitCamera.setLook', () => {
  it('is a no-op — a free spectator owns its own orientation (§2)', () => {
    const rig = new SpectatorOrbitCamera();
    expect(() => rig.setLook(1.5, 0.3)).not.toThrow();
  });
});
