/**
 * Extends the camera-seam static guard (see `./cameras/seam.test.ts`'s file
 * header, and §2/§9 of the spec) to `esp.ts`, per the task brief's
 * architectural rule #1: "esp.ts must NOT depend on a concrete camera ...
 * extend that protection to esp.ts."
 *
 * Kept as its own file (not an edit to `./cameras/seam.test.ts`) because
 * `cameras/*` is owned by another task's agent and off-limits to touch
 * directly — this file lives in `game/` alongside `esp.ts` instead, but
 * asserts the exact same property: no import of a concrete camera module,
 * and (going one step further, since `esp.ts` doesn't even import the
 * `CameraRig` interface type) no import of `./cameras/` at all. `esp.ts`
 * takes its perspective info as plain `CameraProjection` data (view/
 * projection matrices as flat number arrays) — see its file header.
 */

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));

describe('camera seam is not violated by esp.ts (static guard)', () => {
  it('esp.ts imports no concrete camera module', () => {
    const source = readFileSync(resolve(here, './esp.ts'), 'utf8');
    expect(source).not.toMatch(/from ['"].*cameras\/(firstPerson|spectatorOrbit)/);
  });

  it('esp.ts does not import from ./cameras/ at all', () => {
    const source = readFileSync(resolve(here, './esp.ts'), 'utf8');
    expect(source).not.toMatch(/from ['"]\.\/cameras\//);
  });

  it('esp.ts does not import a Babylon camera class', () => {
    const source = readFileSync(resolve(here, './esp.ts'), 'utf8');
    expect(source).not.toMatch(/@babylonjs\/core\/Cameras/);
  });
});
