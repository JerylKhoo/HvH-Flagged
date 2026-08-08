/**
 * ESP / wallhack overlay rendering (§9 — "your visual centerpiece"). Draws
 * `mem.entities()` (true, ungated `EntityRecord[]` from `@flagged/sdk`) as
 * boxes + a simple skeleton + a health bar, visible THROUGH walls, as a
 * distinct overlay pass — never by mutating the honest scene graph that
 * `Renderer.ts` owns.
 *
 * WHY THIS FILE EXISTS SEPARATELY FROM `Renderer.ts` (§5, §9, architectural
 * rule #2 in the task brief): `Renderer.ts`'s enemy-mesh sync reads
 * EXCLUSIVELY from the LOS-gated `PlayerView` sent by the server — an
 * occluded enemy is structurally absent there, full stop. ESP is the
 * SANCTIONED bypass: it reads true state (`EntityRecord[]`, the exact shape
 * `mem.entities()` returns) and draws it regardless of occlusion. Keeping
 * this in its own module/pass, fed by its own true-state input, is what
 * keeps the honest path from ever accidentally gaining ESP's visibility —
 * this distinction IS the product (§5). Nothing in this file reads from or
 * writes to `Renderer.ts`'s mesh map, `PlayerView`, or Colyseus schema.
 *
 * CAMERA-AGNOSTIC BY CONSTRUCTION (§2 — do not violate): this module must
 * NOT import or reference any concrete camera (no `UniversalCamera`, no
 * `firstPerson.ts`/`spectatorOrbit.ts`, no `CameraRig`). All the
 * perspective information it needs — view matrix, projection matrix,
 * viewport size — is taken as plain flat-number-array parameters via
 * `CameraProjection`. A caller that has a real Babylon camera (e.g. the app
 * shell wiring this overlay to `camera.babylonCamera`) supplies those
 * matrices by reading `camera.getViewMatrix().m` /
 * `camera.getProjectionMatrix().m`, both already plain `Float32Array`s —
 * nothing here needs to know that's where they came from. Swapping
 * first-person for the spectator camera changes nothing in this file.
 * `esp.seam.test.ts` (this directory) statically greps this file for a
 * concrete camera import to enforce that — a sibling to `./cameras/
 * seam.test.ts`, which covers `Renderer.ts`/`net.ts`/`interpolate.ts`.
 *
 * OVERLAY PASS, NOT SCENE MUTATION: `drawEspOverlay` renders onto a 2D
 * canvas context (a `<canvas>` stacked over the Babylon `<canvas>`, or an
 * offscreen one a caller composites) using screen-space boxes computed by
 * `projectToScreen`/`computeEntityBoxes`. It never creates, disables, or
 * repositions a single Babylon `Mesh` — that would risk entangling ESP with
 * the honest scene graph `Renderer.ts` owns. "Through walls" here means
 * "drawn every frame regardless of the pure-math projection result," not
 * "no z-buffer test against wall meshes" — there is no 3D depth test at
 * all, which is exactly the point: an occluding wall never gets a chance to
 * hide this pass.
 */

import type { EntityRecord } from '@flagged/sdk';
import { SIM_CONSTANTS } from '@flagged/sim';

// ---------------------------------------------------------------------------
// Tunable constants (no hardcoded magic numbers elsewhere in this file)
// ---------------------------------------------------------------------------

/** Screen-space box half-width as a fraction of the projected capsule height. */
const BOX_WIDTH_TO_HEIGHT_RATIO = 0.55;
/** Minimum box size (px) so a very distant entity still reads as a box on stream. */
const MIN_BOX_HEIGHT_PX = 14;
const MIN_BOX_WIDTH_PX = 10;

/** Health-bar geometry, in px, relative to the entity box. */
const HEALTH_BAR_HEIGHT_PX = 4;
const HEALTH_BAR_GAP_ABOVE_BOX_PX = 6;

/** Skeleton dot radius (head) and line width (spine), px. */
const SKELETON_HEAD_RADIUS_PX = 3;
const SKELETON_LINE_WIDTH_PX = 2;

/** Health-bar color thresholds (fraction of MAX_HEALTH), high -> low. */
const HEALTH_COLOR_STOPS = [
  { atOrAbove: 0.6, color: '#39d97a' },
  { atOrAbove: 0.3, color: '#e8c93a' },
  { atOrAbove: 0, color: '#e0473f' }
] as const;

const ESP_BOX_COLOR = '#ff3b3b';
const ESP_SKELETON_COLOR = '#ffffff';
const ESP_LABEL_FONT = '11px monospace';
const ESP_LABEL_COLOR = '#ffffff';

/** A point behind the near plane (w <= this) is not projectable — treat as off-screen. */
const MIN_CLIP_W = 1e-5;

// ---------------------------------------------------------------------------
// Camera-agnostic projection input
// ---------------------------------------------------------------------------

/** Column-major 4x4 matrix as a flat 16-number array (matches Babylon `Matrix.m` / most WebGL conventions). */
export type Mat4Flat = readonly number[];

/**
 * Everything `esp.ts` needs to project a 3D world point to 2D screen space.
 * Deliberately plain data — no camera object, no Babylon import. A caller
 * with a real `CameraRig` (see `./cameras/types.ts`) builds this from
 * `rig.babylonCamera?.getViewMatrix().m` /
 * `.getProjectionMatrix().m` and the canvas size; this module never reaches
 * for those itself, keeping the camera seam intact (§2).
 */
export interface CameraProjection {
  readonly viewMatrix: Mat4Flat;
  readonly projectionMatrix: Mat4Flat;
  readonly viewportWidthPx: number;
  readonly viewportHeightPx: number;
}

/** A 2D screen-space point, plus whether it is in front of the camera (projectable at all). */
export interface ScreenPoint {
  readonly x: number;
  readonly y: number;
  readonly inFrontOfCamera: boolean;
}

function multiplyMat4Vec4(m: Mat4Flat, x: number, y: number, z: number, w: number): [number, number, number, number] {
  // Column-major: result[i] = sum_j m[j*4 + i] * v[j]
  const out: [number, number, number, number] = [0, 0, 0, 0];
  const v = [x, y, z, w];
  for (let row = 0; row < 4; row += 1) {
    let sum = 0;
    for (let col = 0; col < 4; col += 1) {
      sum += (m[col * 4 + row] ?? 0) * (v[col] ?? 0);
    }
    out[row] = sum;
  }
  return out;
}

/**
 * Project one world-space point to screen-space pixel coordinates using a
 * plain view + projection matrix pair. Pure math, no Babylon dependency —
 * unit-testable headlessly. Mirrors the standard clip-space -> NDC ->
 * viewport pipeline any camera (first-person or spectator) produces.
 */
export function projectToScreen(
  world: { readonly x: number; readonly y: number; readonly z: number },
  projection: CameraProjection
): ScreenPoint {
  const [vx, vy, vz, vw] = multiplyMat4Vec4(projection.viewMatrix, world.x, world.y, world.z, 1);
  const [cx, cy, , cw] = multiplyMat4Vec4(projection.projectionMatrix, vx, vy, vz, vw);

  if (cw <= MIN_CLIP_W) {
    // Behind (or on) the camera's near plane — not meaningfully projectable.
    return { x: 0, y: 0, inFrontOfCamera: false };
  }

  const ndcX = cx / cw;
  const ndcY = cy / cw;

  return {
    x: ((ndcX + 1) / 2) * projection.viewportWidthPx,
    y: ((1 - ndcY) / 2) * projection.viewportHeightPx,
    inFrontOfCamera: true
  };
}

// ---------------------------------------------------------------------------
// Screen-space box computation (pure, testable independent of any canvas)
// ---------------------------------------------------------------------------

/** Computed screen-space box + label anchor for one ESP-rendered entity. */
export interface EntityScreenBox {
  readonly entityId: EntityRecord['id'];
  readonly team: string;
  readonly healthFraction: number;
  /** Top-left corner of the box, px. */
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  /** Screen-space head/feet points, for the skeleton line. */
  readonly headPx: { readonly x: number; readonly y: number };
  readonly feetPx: { readonly x: number; readonly y: number };
}

/**
 * Compute one entity's screen-space ESP box by projecting its capsule's
 * head and feet points and building a box around them. Returns `null` when
 * the entity is behind the camera (nothing meaningful to draw this frame —
 * this is a projection fact, not a visibility/LOS decision; ESP still
 * "sees" occluded-by-wall entities whenever they are in front of the
 * camera, which is the entire point).
 */
export function computeEntityBox(entity: EntityRecord, projection: CameraProjection): EntityScreenBox | null {
  const feetWorld = entity.pos;
  const headWorld = {
    x: entity.pos.x,
    y: entity.pos.y + SIM_CONSTANTS.PLAYER_CAPSULE_HEIGHT,
    z: entity.pos.z
  };

  const feetPx = projectToScreen(feetWorld, projection);
  const headPx = projectToScreen(headWorld, projection);
  if (!feetPx.inFrontOfCamera || !headPx.inFrontOfCamera) return null;

  const rawHeight = Math.abs(feetPx.y - headPx.y);
  const height = Math.max(MIN_BOX_HEIGHT_PX, rawHeight);
  const width = Math.max(MIN_BOX_WIDTH_PX, height * BOX_WIDTH_TO_HEIGHT_RATIO);
  const centerX = (feetPx.x + headPx.x) / 2;
  const top = Math.min(feetPx.y, headPx.y);

  return {
    entityId: entity.id,
    team: entity.team,
    healthFraction: clampFraction(entity.health / SIM_CONSTANTS.MAX_HEALTH),
    x: centerX - width / 2,
    y: top,
    width,
    height,
    headPx: { x: headPx.x, y: headPx.y },
    feetPx: { x: feetPx.x, y: feetPx.y }
  };
}

/**
 * Compute screen-space boxes for every given entity, dropping the local
 * player's own entity (a player doesn't need an ESP box drawn on
 * themselves) and any entity currently behind the camera. Order of `boxes`
 * matches the order entities appear in `entities`.
 */
export function computeEntityBoxes(
  entities: readonly EntityRecord[],
  localPlayerId: EntityRecord['id'],
  projection: CameraProjection
): readonly EntityScreenBox[] {
  const boxes: EntityScreenBox[] = [];
  for (const entity of entities) {
    if (entity.id === localPlayerId) continue;
    if (entity.health <= 0) continue;
    const box = computeEntityBox(entity, projection);
    if (box) boxes.push(box);
  }
  return boxes;
}

function clampFraction(v: number): number {
  return Math.min(1, Math.max(0, v));
}

/** Pick the health-bar color for a given health fraction (0..1), per `HEALTH_COLOR_STOPS`. */
export function healthBarColor(healthFraction: number): string {
  for (const stop of HEALTH_COLOR_STOPS) {
    if (healthFraction >= stop.atOrAbove) return stop.color;
  }
  // HEALTH_COLOR_STOPS's last entry has atOrAbove: 0, so the loop above always
  // returns for any finite healthFraction — this is an unreachable fallback,
  // kept explicit (rather than a non-null assertion) to satisfy
  // noUncheckedIndexedAccess without lying to the type checker.
  return '#e0473f';
}

// ---------------------------------------------------------------------------
// Canvas 2D overlay pass — the actual "hacker screenshot" draw
// ---------------------------------------------------------------------------

/**
 * Draws the full ESP overlay for one frame onto a 2D canvas context. This
 * is an OVERLAY PASS: callers are expected to stack a transparent
 * `<canvas>` on top of the Babylon WebGL canvas (same viewport size,
 * `pointer-events: none`) and call this once per frame after clearing it.
 * Never touches the Babylon `Scene`/mesh graph — see file header.
 */
export function drawEspOverlay(
  ctx: CanvasRenderingContext2D,
  entities: readonly EntityRecord[],
  localPlayerId: EntityRecord['id'],
  projection: CameraProjection
): void {
  const boxes = computeEntityBoxes(entities, localPlayerId, projection);
  for (const box of boxes) {
    drawBox(ctx, box);
    drawSkeleton(ctx, box);
    drawHealthBar(ctx, box);
    drawLabel(ctx, box);
  }
}

function drawBox(ctx: CanvasRenderingContext2D, box: EntityScreenBox): void {
  ctx.save();
  ctx.strokeStyle = ESP_BOX_COLOR;
  ctx.lineWidth = 2;
  ctx.strokeRect(box.x, box.y, box.width, box.height);
  ctx.restore();
}

function drawSkeleton(ctx: CanvasRenderingContext2D, box: EntityScreenBox): void {
  ctx.save();
  ctx.strokeStyle = ESP_SKELETON_COLOR;
  ctx.fillStyle = ESP_SKELETON_COLOR;
  ctx.lineWidth = SKELETON_LINE_WIDTH_PX;

  // Spine: head point to feet point.
  ctx.beginPath();
  ctx.moveTo(box.headPx.x, box.headPx.y);
  ctx.lineTo(box.feetPx.x, box.feetPx.y);
  ctx.stroke();

  // Head dot.
  ctx.beginPath();
  ctx.arc(box.headPx.x, box.headPx.y, SKELETON_HEAD_RADIUS_PX, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
}

function drawHealthBar(ctx: CanvasRenderingContext2D, box: EntityScreenBox): void {
  const barY = box.y - HEALTH_BAR_GAP_ABOVE_BOX_PX - HEALTH_BAR_HEIGHT_PX;

  ctx.save();
  ctx.fillStyle = 'rgba(0, 0, 0, 0.6)';
  ctx.fillRect(box.x, barY, box.width, HEALTH_BAR_HEIGHT_PX);

  ctx.fillStyle = healthBarColor(box.healthFraction);
  ctx.fillRect(box.x, barY, box.width * box.healthFraction, HEALTH_BAR_HEIGHT_PX);
  ctx.restore();
}

function drawLabel(ctx: CanvasRenderingContext2D, box: EntityScreenBox): void {
  ctx.save();
  ctx.font = ESP_LABEL_FONT;
  ctx.fillStyle = ESP_LABEL_COLOR;
  ctx.textAlign = 'center';
  ctx.fillText(`${box.team} · ${Math.round(box.healthFraction * 100)}`, box.x + box.width / 2, box.y - 2);
  ctx.restore();
}
