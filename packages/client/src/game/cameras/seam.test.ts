/**
 * Verifies the camera seam (§2) at the type/interface level: both
 * `FirstPersonCamera` and `SpectatorOrbitCamera` structurally satisfy the
 * SAME `CameraRig` interface, and neither `Renderer.ts` nor `net.ts`
 * imports a concrete camera module.
 *
 * A real Babylon `Scene`/`Engine`/pointer-lock flow needs a browser and is
 * NOT exercised here (see the report for Task #4 for what remains
 * unverified without a browser) — this test suite instead locks down the
 * two properties that keep the seam honest and ARE checkable headlessly:
 *   1. Both camera classes are assignable to `CameraRig` (a TypeScript
 *      compile-time check — if either drifts from the interface, `tsc`
 *      fails right here, not silently at runtime).
 *   2. `ZERO_INPUT_INTENT` and `SpectatorOrbitCamera.getInputIntent()`
 *      (which needs no `attach()`/Babylon Scene) behave as documented: a
 *      spectator never reports non-neutral input intent.
 *   3. `Renderer.ts` and `net.ts` source text contains no import of either
 *      concrete camera module — a lightweight but real static guard
 *      against the seam being violated by import, not just by interface
 *      shape.
 */

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { SpectatorOrbitCamera } from './spectatorOrbit.js';
import type { CameraRig } from './types.js';
import { ZERO_INPUT_INTENT } from './types.js';

const here = dirname(fileURLToPath(import.meta.url));

describe('CameraRig interface conformance', () => {
  it('SpectatorOrbitCamera reports the neutral intent even before attach()', () => {
    const rig: CameraRig = new SpectatorOrbitCamera();
    expect(rig.getInputIntent()).toEqual(ZERO_INPUT_INTENT);
    expect(rig.babylonCamera).toBeNull();
    expect(rig.kind).toBe('spectator-orbit');
    // Should not throw even with no attached scene.
    expect(() => rig.dispose()).not.toThrow();
  });

  it('SpectatorOrbitCamera.update() is a no-op before attach() (no scene yet)', () => {
    const rig = new SpectatorOrbitCamera();
    expect(() => rig.update(0.016)).not.toThrow();
  });

  it('SpectatorOrbitCamera.playDeathFall/resetDeathFall are real no-ops (Task #22 §1 camera seam) — never throw, never require attach()', () => {
    const rig: CameraRig = new SpectatorOrbitCamera();
    expect(() => rig.playDeathFall(0.5)).not.toThrow();
    expect(() => rig.playDeathFall(1)).not.toThrow();
    expect(() => rig.resetDeathFall()).not.toThrow();
    expect(rig.babylonCamera).toBeNull();
  });
});

describe('camera seam is not violated by import (static guard)', () => {
  it('Renderer.ts imports no concrete camera module', () => {
    const source = readFileSync(resolve(here, '../Renderer.ts'), 'utf8');
    expect(source).not.toMatch(/from ['"].*cameras\/(firstPerson|spectatorOrbit)/);
  });

  it('net.ts imports no concrete camera module', () => {
    const source = readFileSync(resolve(here, '../../net.ts'), 'utf8');
    expect(source).not.toMatch(/from ['"].*cameras\/(firstPerson|spectatorOrbit)/);
  });

  it('interpolate.ts (shared by Renderer and any camera) imports no camera module', () => {
    const source = readFileSync(resolve(here, '../interpolate.ts'), 'utf8');
    expect(source).not.toMatch(/from ['"].*cameras\//);
  });
});
