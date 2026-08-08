/**
 * Death-fall camera behaviour (Task #22 §1, user-confirmed spec: "the
 * camera falls to the floor over ~0.8s"). `FirstPersonCamera.playDeathFall`
 * must go through the `CameraRig` seam (§2) — this test exercises the
 * PRIVATE rotation math directly (the same "invoke handlers without a real
 * Babylon Engine" technique `fireLatch.test.ts` already established for this
 * class) rather than asserting on a real Babylon camera's `.rotation`
 * Vector3, since constructing one needs a live WebGL context this package's
 * node-environment vitest config deliberately does not provide (see
 * `vitest.config.ts`'s file header).
 *
 * What IS asserted here, headlessly: `playDeathFall`/`resetDeathFall` clamp
 * their input and that the resulting camera rotation (via a stubbed Babylon
 * camera object satisfying just the `.rotation.set` surface `update()`
 * touches) moves monotonically toward the floor as progress increases, and
 * resets cleanly. Full on-screen "does it look like falling" is a human
 * verification item — see the task report.
 */

import { describe, expect, it } from 'vitest';
import { FirstPersonCamera } from './firstPerson.js';

interface StubRotation {
  x: number;
  y: number;
  z: number;
  set(x: number, y: number, z: number): void;
}

function makeStubCamera(): { rotation: StubRotation } {
  const rotation: StubRotation = {
    x: 0,
    y: 0,
    z: 0,
    set(x: number, y: number, z: number) {
      this.x = x;
      this.y = y;
      this.z = z;
    }
  };
  return { rotation };
}

/** Same "reach into the private field" technique `fireLatch.test.ts` uses — `attach()` needs a live Babylon Engine, which this headless config does not provide. */
function makeRigWithStubCamera(): { rig: FirstPersonCamera; stub: { rotation: StubRotation } } {
  const rig = new FirstPersonCamera();
  const stub = makeStubCamera();
  (rig as unknown as { camera: unknown }).camera = stub;
  return { rig, stub };
}

describe('FirstPersonCamera death fall (Task #22 §1)', () => {
  it('at progress 0, update() applies no fall tilt (pitch/roll unchanged from base look direction)', () => {
    const { rig, stub } = makeRigWithStubCamera();
    rig.playDeathFall(0);
    rig.update(0.016);
    expect(stub.rotation.x).toBe(0); // pitch
    expect(stub.rotation.z).toBe(0); // roll
  });

  it('at progress 1, update() applies the full fall tilt (pitch tilts down, roll tips to one side)', () => {
    const { rig, stub } = makeRigWithStubCamera();
    rig.playDeathFall(1);
    rig.update(0.016);
    expect(stub.rotation.x).toBeGreaterThan(0); // tilted downward toward the floor
    expect(stub.rotation.z).not.toBe(0); // rolled off-axis, reads as "falling over" not just "looking down"
  });

  it('tilt increases monotonically as progress goes 0 -> 1 (a believable fall, not a snap)', () => {
    const { rig, stub } = makeRigWithStubCamera();

    rig.playDeathFall(0.25);
    rig.update(0.016);
    const pitchAt25 = stub.rotation.x;

    rig.playDeathFall(0.75);
    rig.update(0.016);
    const pitchAt75 = stub.rotation.x;

    rig.playDeathFall(1);
    rig.update(0.016);
    const pitchAt100 = stub.rotation.x;

    expect(pitchAt25).toBeGreaterThan(0);
    expect(pitchAt75).toBeGreaterThan(pitchAt25);
    expect(pitchAt100).toBeGreaterThan(pitchAt75);
  });

  it('clamps out-of-range progress into [0, 1]', () => {
    const { rig, stub } = makeRigWithStubCamera();

    rig.playDeathFall(-5);
    rig.update(0.016);
    const pitchAtNegative = stub.rotation.x;

    rig.playDeathFall(50);
    rig.update(0.016);
    const pitchAtOverOne = stub.rotation.x;

    rig.playDeathFall(1);
    rig.update(0.016);
    const pitchAtOne = stub.rotation.x;

    expect(pitchAtNegative).toBe(0);
    expect(pitchAtOverOne).toBe(pitchAtOne);
  });

  it('resetDeathFall() returns the tilt to neutral for the next life', () => {
    const { rig, stub } = makeRigWithStubCamera();

    rig.playDeathFall(1);
    rig.update(0.016);
    expect(stub.rotation.x).toBeGreaterThan(0);

    rig.resetDeathFall();
    rig.update(0.016);
    expect(stub.rotation.x).toBe(0);
    expect(stub.rotation.z).toBe(0);
  });

  it('update() is a no-op (never throws) before attach() — camera is still null', () => {
    const rig = new FirstPersonCamera();
    rig.playDeathFall(1);
    expect(() => rig.update(0.016)).not.toThrow();
  });
});
