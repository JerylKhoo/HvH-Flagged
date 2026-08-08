/**
 * Headless tests for the pure, camera-agnostic math in `esp.ts`:
 * world->screen projection, entity box computation, and health-bar color
 * thresholds. Deliberately does NOT touch `drawEspOverlay` (needs a real
 * `CanvasRenderingContext2D`, unavailable in this Node/vitest environment —
 * see `vitest.config.ts`'s header) — see this task's final report for what
 * a human must verify visually in a browser instead.
 *
 * Matrix convention matches `esp.ts`'s `Mat4Flat`/`multiplyMat4Vec4`:
 * column-major flat 16-number arrays, same layout as Babylon's `Matrix.m`.
 */

import { describe, expect, it } from 'vitest';
import type { EntityRecord } from '@flagged/sdk';
import { SIM_CONSTANTS } from '@flagged/sim';
import {
  type CameraProjection,
  computeEntityBox,
  computeEntityBoxes,
  healthBarColor,
  projectToScreen
} from './esp.js';

/** Column-major identity matrix. */
const IDENTITY: readonly number[] = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

/**
 * A simple column-major perspective projection matrix (standard OpenGL-style,
 * right-handed clip space with w = -z), built from scratch here rather than
 * imported from Babylon, so this test has zero WebGL/Babylon dependency.
 */
function makePerspective(fovYRad: number, aspect: number, near: number, far: number): readonly number[] {
  const f = 1 / Math.tan(fovYRad / 2);
  // Column-major: columns are contiguous groups of 4.
  return [
    f / aspect, 0, 0, 0,
    0, f, 0, 0,
    0, 0, (far + near) / (near - far), -1,
    0, 0, (2 * far * near) / (near - far), 0
  ];
}

/** View matrix for a camera at `eye`, looking down -Z, no rotation (identity view = translation only). */
function makeTranslationView(eye: { x: number; y: number; z: number }): readonly number[] {
  // Camera-space = world-space - eye, so the view matrix is a translation by -eye.
  // Column-major translation matrix.
  return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -eye.x, -eye.y, -eye.z, 1];
}

const VIEWPORT_W = 1000;
const VIEWPORT_H = 800;

function makeProjection(overrides: Partial<CameraProjection> = {}): CameraProjection {
  return {
    viewMatrix: makeTranslationView({ x: 0, y: 0, z: 0 }),
    projectionMatrix: makePerspective(Math.PI / 2, VIEWPORT_W / VIEWPORT_H, 0.1, 100),
    viewportWidthPx: VIEWPORT_W,
    viewportHeightPx: VIEWPORT_H,
    ...overrides
  };
}

function makeEntity(overrides: Partial<EntityRecord> = {}): EntityRecord {
  return {
    id: 'enemy-1',
    pos: { x: 0, y: 0, z: 5 },
    yaw: 0,
    pitch: 0,
    health: 100,
    team: 'B',
    weapon: 'rifle',
    ...overrides
  };
}

describe('projectToScreen', () => {
  it('projects a point directly in front of the camera to the viewport center', () => {
    // Babylon/right-handed convention here: camera looks down -Z in view space
    // after the translation-only view matrix, so a world point at +Z with a
    // standard RH perspective matrix using w = -z lands behind unless we look
    // down +Z instead — use a world point at -Z to be "in front" for this
    // right-handed setup.
    const projection = makeProjection();
    const result = projectToScreen({ x: 0, y: 0, z: -5 }, projection);
    expect(result.inFrontOfCamera).toBe(true);
    expect(result.x).toBeCloseTo(VIEWPORT_W / 2, 5);
    expect(result.y).toBeCloseTo(VIEWPORT_H / 2, 5);
  });

  it('projects a point behind the camera as not-in-front', () => {
    const projection = makeProjection();
    const result = projectToScreen({ x: 0, y: 0, z: 5 }, projection);
    expect(result.inFrontOfCamera).toBe(false);
  });

  it('moves a point to the left of center when offset in -X', () => {
    const projection = makeProjection();
    const center = projectToScreen({ x: 0, y: 0, z: -5 }, projection);
    const left = projectToScreen({ x: -1, y: 0, z: -5 }, projection);
    expect(left.x).toBeLessThan(center.x);
  });

  it('moves a point up on screen (smaller y) when offset in +Y', () => {
    const projection = makeProjection();
    const center = projectToScreen({ x: 0, y: 0, z: -5 }, projection);
    const up = projectToScreen({ x: 0, y: 1, z: -5 }, projection);
    expect(up.y).toBeLessThan(center.y);
  });

  it('is a pure function: same inputs produce identical outputs', () => {
    const projection = makeProjection();
    const a = projectToScreen({ x: 1.23, y: 0.5, z: -8 }, projection);
    const b = projectToScreen({ x: 1.23, y: 0.5, z: -8 }, projection);
    expect(a).toEqual(b);
  });
});

describe('computeEntityBox', () => {
  it('computes a box centered on the entity, taller than it is wide, when in front of camera', () => {
    const projection = makeProjection();
    const entity = makeEntity({ pos: { x: 0, y: 0, z: -5 } });
    const box = computeEntityBox(entity, projection);
    expect(box).not.toBeNull();
    if (!box) return;
    expect(box.height).toBeGreaterThan(0);
    expect(box.width).toBeGreaterThan(0);
    // A standing capsule projected head-to-toe should read taller than wide.
    expect(box.height).toBeGreaterThanOrEqual(box.width);
  });

  it('returns null when the entity is entirely behind the camera', () => {
    const projection = makeProjection();
    const entity = makeEntity({ pos: { x: 0, y: 0, z: 5 } });
    const box = computeEntityBox(entity, projection);
    expect(box).toBeNull();
  });

  it('produces a larger box for a closer entity than a farther one (distance scaling)', () => {
    const projection = makeProjection();
    const near = computeEntityBox(makeEntity({ pos: { x: 0, y: 0, z: -2 } }), projection);
    const far = computeEntityBox(makeEntity({ pos: { x: 0, y: 0, z: -20 } }), projection);
    expect(near).not.toBeNull();
    expect(far).not.toBeNull();
    if (!near || !far) return;
    expect(near.height).toBeGreaterThan(far.height);
  });

  it('reports healthFraction proportional to health / MAX_HEALTH', () => {
    const projection = makeProjection();
    const halfHealth = computeEntityBox(
      makeEntity({ pos: { x: 0, y: 0, z: -5 }, health: SIM_CONSTANTS.MAX_HEALTH / 2 }),
      projection
    );
    expect(halfHealth).not.toBeNull();
    expect(halfHealth?.healthFraction).toBeCloseTo(0.5, 5);
  });

  it('clamps healthFraction into [0, 1] even for out-of-range input', () => {
    const projection = makeProjection();
    const over = computeEntityBox(makeEntity({ pos: { x: 0, y: 0, z: -5 }, health: 9999 }), projection);
    const under = computeEntityBox(makeEntity({ pos: { x: 0, y: 0, z: -5 }, health: -50 }), projection);
    expect(over?.healthFraction).toBe(1);
    expect(under?.healthFraction).toBe(0);
  });
});

describe('computeEntityBoxes', () => {
  it('excludes the local player from the returned boxes', () => {
    const projection = makeProjection();
    const entities = [
      makeEntity({ id: 'self', pos: { x: 0, y: 0, z: -5 } }),
      makeEntity({ id: 'enemy', pos: { x: 1, y: 0, z: -5 } })
    ];
    const boxes = computeEntityBoxes(entities, 'self', projection);
    expect(boxes).toHaveLength(1);
    expect(boxes[0]?.entityId).toBe('enemy');
  });

  it('excludes dead entities (health <= 0)', () => {
    const projection = makeProjection();
    const entities = [
      makeEntity({ id: 'dead-enemy', pos: { x: 0, y: 0, z: -5 }, health: 0 }),
      makeEntity({ id: 'alive-enemy', pos: { x: 1, y: 0, z: -5 }, health: 50 })
    ];
    const boxes = computeEntityBoxes(entities, 'self', projection);
    expect(boxes).toHaveLength(1);
    expect(boxes[0]?.entityId).toBe('alive-enemy');
  });

  it('excludes entities behind the camera but keeps those in front', () => {
    const projection = makeProjection();
    const entities = [
      makeEntity({ id: 'behind', pos: { x: 0, y: 0, z: 5 } }),
      makeEntity({ id: 'ahead', pos: { x: 0, y: 0, z: -5 } })
    ];
    const boxes = computeEntityBoxes(entities, 'self', projection);
    expect(boxes.map((b) => b.entityId)).toEqual(['ahead']);
  });

  it('renders entities regardless of any wall between them and the camera — this IS the ESP bypass', () => {
    // esp.ts has no concept of wall geometry or LOS at all (see file header):
    // it only projects true positions. An entity "behind a wall" in world
    // space still produces a box as long as it's in front of the camera —
    // there is no occlusion test to defeat. This test documents that by
    // construction there is nothing to occlude with, unlike the honest path.
    const projection = makeProjection();
    const entities = [makeEntity({ id: 'occluded-enemy', pos: { x: 0, y: 0, z: -5 } })];
    const boxes = computeEntityBoxes(entities, 'self', projection);
    expect(boxes).toHaveLength(1);
  });
});

describe('healthBarColor', () => {
  it('is green at full health', () => {
    expect(healthBarColor(1)).toBe('#39d97a');
  });

  it('is red near zero health', () => {
    expect(healthBarColor(0)).toBe('#e0473f');
  });

  it('is yellow in the middle band', () => {
    expect(healthBarColor(0.45)).toBe('#e8c93a');
  });
});

describe('IDENTITY sanity (documents the matrix convention used above)', () => {
  it('identity view/projection leaves the origin at the viewport center when treated as already-clip-space-safe', () => {
    // Not a meaningful perspective divide case (w=1 identity has no perspective),
    // but confirms multiplyMat4Vec4's column-major convention doesn't silently
    // transpose — a regression here would break every other test's assumptions.
    const projection: CameraProjection = {
      viewMatrix: IDENTITY,
      projectionMatrix: IDENTITY,
      viewportWidthPx: VIEWPORT_W,
      viewportHeightPx: VIEWPORT_H
    };
    const result = projectToScreen({ x: 0, y: 0, z: 0 }, projection);
    expect(result.inFrontOfCamera).toBe(true);
    expect(result.x).toBeCloseTo(VIEWPORT_W / 2, 5);
    expect(result.y).toBeCloseTo(VIEWPORT_H / 2, 5);
  });
});
