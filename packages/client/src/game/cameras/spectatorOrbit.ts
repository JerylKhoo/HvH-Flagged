/**
 * Free-fly spectator camera (§2, §9 "camera is a swappable seam" — Task
 * #25 fleshes out the stub the spec explicitly kept this file as: "a
 * free/orbit spectator camera can be added later as a near-one-file
 * change to buy back the 'watch the cheat happen' demo moment").
 *
 * This is exactly that moment: a viewer watching a REPLAY (§7 — the match
 * is over, re-simulating already-authoritative state) can now fly freely
 * around the arena and watch a wallhack/aim-snap from OUTSIDE either
 * player's first-person view, which is the whole reason the seam was kept
 * open (see `types.ts`'s docblock and ARCHITECTURE.md's "The camera seam").
 *
 * Controls: click-drag with the left mouse button to look around (yaw +
 * pitch), WASD to fly forward/back/strafe in the look direction, mouse
 * wheel to move forward/back faster (a "dolly" for quickly closing/opening
 * distance), Space/Shift to rise/descend. Deliberately NOT pointer-lock —
 * unlike `firstPerson.ts`, a spectator watching a replay wants to keep
 * their real cursor free (to operate the scrub bar / camera-switch UI
 * alongside the 3D view), so this rig captures mouse deltas only while a
 * drag is actively held on the canvas, exactly like a standard 3D DCC
 * "look" tool.
 *
 * Implements `CameraRig` (see `./types.ts`) — swapping this for
 * `firstPerson.ts` requires touching only whichever call site instantiates
 * a rig (the app shell / `ReplayPlayback.tsx`), never `Renderer.ts` or
 * `net.ts`. `getInputIntent()` always returns the neutral zero intent: a
 * spectator never sends `PlayerInput` to a live match, and in a replay
 * there is no server to send anything to at all — this rig's WASD/mouse
 * input is 100% presentation, never simulation input (§7: camera choice
 * must never affect what's sent).
 */

import { UniversalCamera } from '@babylonjs/core/Cameras/universalCamera';
import { Vector3 } from '@babylonjs/core/Maths/math.vector';
import { SIM_CONSTANTS, type Vec3 } from '@flagged/sim';
import type { CameraContext, CameraRig, LocalInputIntent } from './types.js';
import { ZERO_INPUT_INTENT } from './types.js';

/**
 * Starting vantage point: elevated and pulled back so the whole arena is in
 * frame on attach, rather than spawning a spectator inside a wall.
 *
 * Deliberately closer than an earlier attempt at `(0, 14, -18)` — see BUG
 * FIX #3 on `attach()`'s `minZ`/`maxZ` below for why a much farther vantage
 * combined with this scene's very large ground/ceiling planes (200x200
 * units) reliably rendered as a single flat, wrong color on a software
 * (swiftshader) WebGL renderer, even once the camera's position/orientation
 * were independently verified correct via its actual view/projection
 * matrices. This distance was empirically re-verified (real rendered pixels
 * — walls, the center chokepoint structure, a player capsule — not just
 * matrix math) to actually draw the arena.
 */
const START_POS: Vec3 = { x: 0, y: 7, z: -9 };
/** Radians per pixel of mouse-drag movement — matches `firstPerson.ts`'s feel closely enough that switching rigs doesn't feel jarring. */
const LOOK_SENSITIVITY = 0.0025;
/** Units/second of free-fly movement (WASD / Space / Shift). Deliberately faster than a player's own `MAX_MOVE_SPEED` — a spectator is not bound by in-fiction movement rules and wants to cover the arena quickly. */
const FLY_SPEED = 14;
/** Extra units/second while holding a "sprint" modifier (Shift while also moving horizontally reads as descend below — sprint uses Ctrl instead to avoid the clash). */
const FLY_SPEED_FAST_MULTIPLIER = 2.5;
/** Units moved per wheel "notch" (deltaY normalized) — a scroll dolly for quickly closing/opening distance without holding W. */
const SCROLL_DOLLY_UNITS = 1.5;
const PITCH_LIMIT_RAD = SIM_CONSTANTS.PITCH_LIMIT_RAD;

const MOVE_KEYS = {
  forward: ['KeyW', 'ArrowUp'],
  back: ['KeyS', 'ArrowDown'],
  left: ['KeyA', 'ArrowLeft'],
  right: ['KeyD', 'ArrowRight'],
  up: ['Space'],
  down: ['ShiftLeft', 'ShiftRight'],
  fast: ['ControlLeft', 'ControlRight']
} as const;

/**
 * A free-fly camera a viewer drives directly (mouse-drag look + WASD/
 * scroll move) — NOT an auto-orbit. Captures local input purely for its
 * OWN presentation; `getInputIntent()` is always the neutral zero intent
 * (see file header) so nothing here can ever influence a simulation.
 */
export class SpectatorOrbitCamera implements CameraRig {
  readonly kind = 'spectator-orbit';

  private camera: UniversalCamera | null = null;
  private ctx: CameraContext | null = null;

  private position: Vec3 = START_POS;
  // Face toward the arena origin from the default start position.
  //
  // BUG FIX #1 (Task #31, "free camera shows nothing"): this was `Math.PI`.
  // With yaw=0 correctly facing +z (see below), `Math.PI` rotated the
  // camera a further 180 degrees, pointing it toward -z — AWAY from the
  // arena (which sits at z in [-10, 10]) and out into the empty void beyond
  // the level. `yaw = 0` looks toward the arena from `START_POS`'s -z side.
  private yaw = 0;
  // BUG FIX #2 (same report — fixing yaw alone was NOT enough, still
  // rendered blank): the SIGN convention was inverted. This class's own
  // `update()` (below) computes its OWN notion of "forward" using
  // `tick.ts`'s `aimDir` convention (positive pitch = look UP — see
  // `packages/sim/src/tick.ts`'s `aimDir` docblock), because that formula
  // only drives this rig's WASD fly movement, which never leaves the
  // client. But `camera.rotation.set(pitch, yaw, 0)` a few lines below feeds
  // `pitch` straight into Babylon's `UniversalCamera`, and Babylon's actual
  // rotation convention (`TargetCamera._updateCameraRotationMatrix` ->
  // `Matrix.RotationYawPitchRollToRef`) is the OPPOSITE sign: POSITIVE
  // pitch looks DOWN, negative looks UP. (`firstPerson.ts` already relies on
  // this — its `pitch += event.movementY * SENSITIVITY` is exactly "mouse
  // down looks down," which only reads correctly under Babylon's
  // convention.) This class used a NEGATIVE starting pitch (tuned for
  // `aimDir`'s convention, intending "look down"), which Babylon instead
  // rendered as looking UP and away from the arena — mathematically
  // verified by projecting the ground mesh's world-space center through the
  // camera's real view+projection matrices and finding its NDC y far
  // outside the visible [-1, 1] range. A POSITIVE pitch (Babylon-native
  // downward tilt) is what actually keeps the arena and both players in
  // frame from this vantage point — `update()`'s own `forwardDir` formula
  // is corrected to match the same (Babylon) sign convention below, so
  // WASD-fly and mouse-look stay internally consistent with what's
  // actually rendered. Tuned alongside `START_POS`/BUG FIX #3 below — see
  // that fix for why a shallower distance was ALSO required, not just this
  // sign correction, on the software (swiftshader) renderer this was
  // verified against.
  private pitch = 0.42;

  private dragging = false;
  private readonly pressedKeys = new Set<string>();

  get babylonCamera(): UniversalCamera | null {
    return this.camera;
  }

  attach(ctx: CameraContext): void {
    this.ctx = ctx;
    const camera = new UniversalCamera(
      'spectator-orbit',
      new Vector3(this.position.x, this.position.y, this.position.z),
      ctx.scene
    );
    // BUG FIX #3 (Task #31 — the last piece; #1/#2 above were necessary but
    // still not sufficient at typical spectator distances): `minZ = 0.05`
    // paired with Babylon's DEFAULT `maxZ` (10000) gives a depth-buffer
    // ratio of 200,000:1. `firstPerson.ts` uses the same `minZ` safely only
    // because a first-person player is always near nearby geometry (walls/
    // floor within a few metres) — a free spectator is deliberately FAR
    // from the arena (elevated, pulled back) to see the whole scene at
    // once, and at that distance this ratio isn't just imprecise, it's bad
    // enough that the software (swiftshader) renderer this was verified
    // against resolved the entire frame to a single flat, wrong color —
    // indistinguishable on screen from "nothing is rendering", which is
    // exactly what every prior playtest/verification pass observed even
    // after the camera's position/orientation were independently confirmed
    // correct via the actual view/projection matrices. The arena itself is
    // only ~30 units across (see `arena.ts`'s `ARENA_HALF_X`/`ARENA_HALF_Z`)
    // and this rig never needs to see anything closer than about a metre
    // (it flies, it doesn't walk into walls) — 0.5/500 keeps a huge margin
    // on both ends while cutting the ratio to 1,000:1.
    camera.minZ = 0.5;
    camera.maxZ = 500;
    // Drive rotation/position ourselves (same reasoning as firstPerson.ts:
    // one source of truth for "what am I looking at", and it keeps this
    // rig's input handling uniform with the rest of the codebase).
    camera.inputs.clear();
    camera.rotation.set(this.pitch, this.yaw, 0);
    ctx.scene.activeCamera = camera;
    this.camera = camera;

    ctx.canvas.addEventListener('mousedown', this.handleMouseDown);
    window.addEventListener('mouseup', this.handleMouseUp);
    window.addEventListener('mousemove', this.handleMouseMove);
    window.addEventListener('keydown', this.handleKeyDown);
    window.addEventListener('keyup', this.handleKeyUp);
    ctx.canvas.addEventListener('wheel', this.handleWheel, { passive: false });
    // A drag that ends outside the canvas (mouse released off-window) must
    // still stop the look-drag, or the next mousemove anywhere on the page
    // would keep rotating the camera.
    window.addEventListener('blur', this.stopDragging);
  }

  update(dt: number): void {
    if (!this.camera) return;

    const forward = this.isAnyPressed(MOVE_KEYS.forward);
    const back = this.isAnyPressed(MOVE_KEYS.back);
    const left = this.isAnyPressed(MOVE_KEYS.left);
    const right = this.isAnyPressed(MOVE_KEYS.right);
    const up = this.isAnyPressed(MOVE_KEYS.up);
    const down = this.isAnyPressed(MOVE_KEYS.down);
    const fast = this.isAnyPressed(MOVE_KEYS.fast);

    const speed = FLY_SPEED * (fast ? FLY_SPEED_FAST_MULTIPLIER : 1) * dt;

    const sinYaw = Math.sin(this.yaw);
    const cosYaw = Math.cos(this.yaw);
    const cosPitch = Math.cos(this.pitch);
    const sinPitch = Math.sin(this.pitch);

    // Forward vector follows both yaw AND pitch (a free-fly camera flies
    // where it's LOOKING, unlike a first-person rig which stays ground-
    // locked). Yaw rotates toward +x exactly like `tick.ts`'s `aimDir`
    // convention, but the PITCH sign here is Babylon's own convention
    // (positive pitch = look down — see `this.pitch`'s docblock above for
    // why: `camera.rotation.set(pitch, ...)` a few lines below feeds this
    // same `this.pitch` straight to Babylon, so "which way WASD flies" and
    // "which way the camera is actually pointing" must agree, and Babylon
    // is the one authority that matters here since nothing in this class
    // ever sends `pitch` to a server). Hence `y: -sinPitch`, not `+sinPitch`.
    const forwardDir: Vec3 = { x: cosPitch * sinYaw, y: -sinPitch, z: cosPitch * cosYaw };
    const rightDir: Vec3 = { x: cosYaw, y: 0, z: -sinYaw };

    const forwardAxis = (forward ? 1 : 0) - (back ? 1 : 0);
    const strafeAxis = (right ? 1 : 0) - (left ? 1 : 0);
    const verticalAxis = (up ? 1 : 0) - (down ? 1 : 0);

    this.position = {
      x: this.position.x + (forwardDir.x * forwardAxis + rightDir.x * strafeAxis) * speed,
      y: this.position.y + (forwardDir.y * forwardAxis + verticalAxis) * speed,
      z: this.position.z + (forwardDir.z * forwardAxis + rightDir.z * strafeAxis) * speed
    };

    this.camera.position.set(this.position.x, this.position.y, this.position.z);
    this.camera.rotation.set(this.pitch, this.yaw, 0);
  }

  /**
   * No-op: a free-fly spectator owns its own position entirely (mouse +
   * WASD, above) and is deliberately not anchored to any player's eye —
   * same contract as the original stub's `setPosition` (§2,
   * `CameraRig.setPosition`'s docblock: "a spectator rig that computes its
   * own orbital position may no-op").
   */
  setPosition(_pos: Vec3): void {
    // Intentionally no-op.
  }

  /** No-op for the same reason as `setPosition` — this rig owns its own orientation, never a player's facing. */
  adoptSpawnYaw(_yaw: number): void {
    // Intentionally no-op.
  }

  /**
   * No-op: a free spectator owns its own orientation (drag-look / WASD-fly)
   * and is deliberately NOT anchored to any player's facing — that is the
   * whole reason it exists as a separate rig (§2).
   */
  setLook(_yaw: number, _pitch: number): void {
    // Intentionally no-op.
  }

  getInputIntent(): LocalInputIntent {
    // A spectator never sends PlayerInput — see file header. Always the
    // neutral intent regardless of what WASD/mouse this rig itself is
    // reading for its OWN presentation.
    return ZERO_INPUT_INTENT;
  }

  /** No-op (Task #22 §1 camera seam): a spectator is never the local player that just died, and already frames the arena from outside. */
  playDeathFall(_progress: number): void {
    // Intentionally no-op.
  }

  /** No-op for the same reason as `playDeathFall`. */
  resetDeathFall(): void {
    // Intentionally no-op.
  }

  dispose(): void {
    // Guarded by `this.ctx` (only set once `attach()` has actually run):
    // this rig's `seam.test.ts` conformance check constructs a rig and
    // calls `dispose()` with NO scene ever attached, from a headless
    // (`environment: 'node'`, no `window` global — see
    // `vitest.config.ts`'s file header) test run. Unconditionally touching
    // `window.removeEventListener` here would throw `ReferenceError:
    // window is not defined` in that environment even though nothing was
    // ever listening — this guard makes "dispose before/without attach" a
    // real no-op, matching the interface contract's "safe to call multiple
    // times" / pre-attach-safety requirement `SpectatorOrbitCamera` must
    // satisfy alongside `firstPerson.ts`.
    if (this.ctx) {
      this.ctx.canvas.removeEventListener('mousedown', this.handleMouseDown);
      this.ctx.canvas.removeEventListener('wheel', this.handleWheel);
      window.removeEventListener('mouseup', this.handleMouseUp);
      window.removeEventListener('mousemove', this.handleMouseMove);
      window.removeEventListener('keydown', this.handleKeyDown);
      window.removeEventListener('keyup', this.handleKeyUp);
      window.removeEventListener('blur', this.stopDragging);
    }
    this.pressedKeys.clear();
    this.camera?.dispose();
    this.camera = null;
    this.ctx = null;
  }

  private isAnyPressed(codes: readonly string[]): boolean {
    return codes.some((code) => this.pressedKeys.has(code));
  }

  private readonly handleMouseDown = (event: MouseEvent): void => {
    if (event.button !== 0) return; // Left button only — right/middle are reserved for future UI (e.g. a context menu), not consumed here.
    this.dragging = true;
  };

  private readonly stopDragging = (): void => {
    this.dragging = false;
  };

  private readonly handleMouseUp = (event: MouseEvent): void => {
    if (event.button !== 0) return;
    this.stopDragging();
  };

  private readonly handleMouseMove = (event: MouseEvent): void => {
    if (!this.dragging) return;
    this.yaw += event.movementX * LOOK_SENSITIVITY;
    this.pitch += event.movementY * LOOK_SENSITIVITY;
    this.pitch = Math.min(PITCH_LIMIT_RAD, Math.max(-PITCH_LIMIT_RAD, this.pitch));
  };

  private readonly handleKeyDown = (event: KeyboardEvent): void => {
    this.pressedKeys.add(event.code);
  };

  private readonly handleKeyUp = (event: KeyboardEvent): void => {
    this.pressedKeys.delete(event.code);
  };

  /** Scroll wheel: dolly forward/back along the current look direction — a quick way to close/open distance without holding W. */
  private readonly handleWheel = (event: WheelEvent): void => {
    event.preventDefault();
    const dir = Math.sign(event.deltaY);
    const cosPitch = Math.cos(this.pitch);
    const sinPitch = Math.sin(this.pitch);
    const sinYaw = Math.sin(this.yaw);
    const cosYaw = Math.cos(this.yaw);
    const step = -dir * SCROLL_DOLLY_UNITS;
    // Same Babylon pitch-sign convention as `update()`'s `forwardDir` (see
    // `this.pitch`'s docblock) — `y: -sinPitch`, not `+sinPitch`, so
    // dollying moves toward where the camera is ACTUALLY pointing.
    this.position = {
      x: this.position.x + cosPitch * sinYaw * step,
      y: this.position.y - sinPitch * step,
      z: this.position.z + cosPitch * cosYaw * step
    };
  };
}
