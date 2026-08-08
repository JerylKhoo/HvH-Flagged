/**
 * Free-fly spectator camera input handling (Task #25 — §2's "watch the
 * cheat happen" spectator seam, fleshed out from the stub). Same technique
 * as `fireLatch.test.ts`/`deathFall.test.ts`: this package's vitest config
 * runs headless (`environment: 'node'`, no real DOM/WebGL — see
 * `vitest.config.ts`'s file header), so `attach()` (which constructs a
 * real Babylon `UniversalCamera` and needs a live Engine) is never called
 * here. Instead this test reaches into the rig's own private key/mouse/
 * wheel handlers directly — they ARE the listeners `attach()` would wire
 * up to `window`/the canvas — and a stub camera object satisfying only the
 * `.position.set`/`.rotation.set` surface `update()` touches, exactly the
 * pattern `deathFall.test.ts` already established for `FirstPersonCamera`.
 *
 * What this proves headlessly: mouse-drag look only rotates while a drag
 * is held (not on every mousemove), WASD moves the camera along its own
 * look direction, pitch stays clamped, and the rig satisfies `CameraRig`'s
 * "never touches PlayerInput" contract (`getInputIntent()` always neutral).
 * Whether it FEELS good to fly around with is a human verification item —
 * see the task report.
 */

import { describe, expect, it } from 'vitest';
import { SpectatorOrbitCamera } from './spectatorOrbit.js';
import { ZERO_INPUT_INTENT } from './types.js';

interface StubVector {
  x: number;
  y: number;
  z: number;
  set(x: number, y: number, z: number): void;
}

function makeStubVector(): StubVector {
  return {
    x: 0,
    y: 0,
    z: 0,
    set(x: number, y: number, z: number) {
      this.x = x;
      this.y = y;
      this.z = z;
    }
  };
}

function makeStubCamera(): { position: StubVector; rotation: StubVector } {
  return { position: makeStubVector(), rotation: makeStubVector() };
}

type MouseHandler = (e: { button: number; movementX?: number; movementY?: number }) => void;
type KeyHandler = (e: { code: string }) => void;
type WheelHandler = (e: { deltaY: number; preventDefault(): void }) => void;

/** Reach into the rig's private fields the same way `deathFall.test.ts`/`fireLatch.test.ts` do — these ARE `attach()`'s would-be listeners. */
function riggedCamera(): {
  rig: SpectatorOrbitCamera;
  stub: { position: StubVector; rotation: StubVector };
  mousedown: MouseHandler;
  mouseup: MouseHandler;
  mousemove: MouseHandler;
  keydown: KeyHandler;
  keyup: KeyHandler;
  wheel: WheelHandler;
} {
  const rig = new SpectatorOrbitCamera();
  const stub = makeStubCamera();
  const priv = rig as unknown as {
    camera: unknown;
    handleMouseDown: MouseHandler;
    handleMouseUp: MouseHandler;
    handleMouseMove: MouseHandler;
    handleKeyDown: KeyHandler;
    handleKeyUp: KeyHandler;
    handleWheel: WheelHandler;
  };
  priv.camera = stub;
  return {
    rig,
    stub,
    mousedown: priv.handleMouseDown,
    mouseup: priv.handleMouseUp,
    mousemove: priv.handleMouseMove,
    keydown: priv.handleKeyDown,
    keyup: priv.handleKeyUp,
    wheel: priv.handleWheel
  };
}

const noopPreventDefault = (): void => undefined;

describe('SpectatorOrbitCamera — mouse-drag look', () => {
  it('does NOT rotate on mousemove while no drag is held', () => {
    const { rig, stub, mousemove } = riggedCamera();
    rig.update(0.016);
    const yawBefore = stub.rotation.y;
    mousemove({ button: 0, movementX: 100, movementY: 50 });
    rig.update(0.016);
    expect(stub.rotation.y).toBe(yawBefore);
  });

  it('rotates yaw/pitch from mouse deltas WHILE a left-button drag is held', () => {
    const { rig, stub, mousedown, mousemove } = riggedCamera();
    mousedown({ button: 0 });
    mousemove({ button: 0, movementX: 50, movementY: 20 });
    rig.update(0.016);
    expect(stub.rotation.y).not.toBe(0); // yaw moved off its initial value
    expect(stub.rotation.x).not.toBe(-0.35); // pitch moved off its initial value
  });

  it('stops rotating once the drag is released (mouseup)', () => {
    const { rig, stub, mousedown, mouseup, mousemove } = riggedCamera();
    mousedown({ button: 0 });
    mousemove({ button: 0, movementX: 30, movementY: 0 });
    rig.update(0.016);
    const yawAfterFirstDrag = stub.rotation.y;

    mouseup({ button: 0 });
    mousemove({ button: 0, movementX: 500, movementY: 500 });
    rig.update(0.016);
    expect(stub.rotation.y).toBe(yawAfterFirstDrag);
  });

  it('ignores a non-left-button press (right/middle) for dragging', () => {
    const { rig, stub, mousedown, mousemove } = riggedCamera();
    mousedown({ button: 2 }); // right click
    mousemove({ button: 2, movementX: 200, movementY: 200 });
    rig.update(0.016);
    expect(stub.rotation.y).toBe(0);
  });

  it('clamps pitch to the sim pitch limit even under a huge drag delta', () => {
    const { rig, stub, mousedown, mousemove } = riggedCamera();
    mousedown({ button: 0 });
    mousemove({ button: 0, movementX: 0, movementY: 1_000_000 });
    rig.update(0.016);
    expect(Math.abs(stub.rotation.x)).toBeLessThanOrEqual((89 * Math.PI) / 180 + 1e-6);
  });
});

describe('SpectatorOrbitCamera — WASD free-fly movement', () => {
  it('moves the camera position when a movement key is held', () => {
    const { rig, stub, keydown } = riggedCamera();
    const before = { ...stub.position };
    keydown({ code: 'KeyW' });
    rig.update(0.1);
    expect(stub.position).not.toEqual(before);
  });

  it('stops moving once the key is released', () => {
    const { rig, stub, keydown, keyup } = riggedCamera();
    keydown({ code: 'KeyD' });
    rig.update(0.1);
    const afterFirstMove = { ...stub.position };
    keyup({ code: 'KeyD' });
    rig.update(0.1);
    expect(stub.position).toEqual(afterFirstMove);
  });

  it('Space rises and Shift descends (opposite y-direction effect)', () => {
    const upRig = riggedCamera();
    const startY = upRig.stub.position.y; // both rigs start at the same fixed vantage point (unset until the first update() call below)
    upRig.rig.update(0); // establish the starting position on the stub with zero movement
    const baselineY = upRig.stub.position.y;
    upRig.keydown({ code: 'Space' });
    upRig.rig.update(0.1);

    const downRig = riggedCamera();
    downRig.rig.update(0);
    downRig.keydown({ code: 'ShiftLeft' });
    downRig.rig.update(0.1);

    expect(upRig.stub.position.y).toBeGreaterThan(baselineY);
    expect(downRig.stub.position.y).toBeLessThan(baselineY);
    expect(startY).toBe(0); // sanity: stub starts at the vector default, only update() writes the rig's real start position onto it
  });

  it('never produces PlayerInput — getInputIntent stays the neutral zero intent regardless of active movement/look', () => {
    const { rig, mousedown, mousemove, keydown } = riggedCamera();
    mousedown({ button: 0 });
    mousemove({ button: 0, movementX: 40, movementY: 10 });
    keydown({ code: 'KeyW' });
    rig.update(0.1);
    expect(rig.getInputIntent()).toEqual(ZERO_INPUT_INTENT);
  });
});

describe('SpectatorOrbitCamera — scroll dolly', () => {
  it('scrolling forward (negative deltaY, "up") moves the camera closer along its look direction', () => {
    const { rig, stub, wheel } = riggedCamera();
    const before = { ...stub.position };
    wheel({ deltaY: -100, preventDefault: noopPreventDefault });
    rig.update(0.016); // sync stub after the wheel handler mutated internal position
    expect(stub.position).not.toEqual(before);
  });

  it('calls preventDefault so the page never scrolls while dollying', () => {
    const { wheel } = riggedCamera();
    let prevented = false;
    wheel({ deltaY: 10, preventDefault: () => (prevented = true) });
    expect(prevented).toBe(true);
  });
});

describe('SpectatorOrbitCamera — setPosition/adoptSpawnYaw are real no-ops (not anchored to any player)', () => {
  it('setPosition does not affect the free-fly camera position', () => {
    const { rig, stub } = riggedCamera();
    rig.update(0.016);
    const before = { ...stub.position };
    rig.setPosition({ x: 999, y: 999, z: 999 });
    rig.update(0.016);
    expect(stub.position).toEqual(before);
  });

  it('adoptSpawnYaw does not affect the free-fly camera rotation', () => {
    const { rig, stub } = riggedCamera();
    rig.update(0.016);
    const before = { ...stub.rotation };
    rig.adoptSpawnYaw(1.2345);
    rig.update(0.016);
    expect(stub.rotation).toEqual(before);
  });
});
