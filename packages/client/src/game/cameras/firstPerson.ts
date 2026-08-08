/**
 * First-person camera rig (§2, §9): Babylon `UniversalCamera` + pointer
 * lock + weapon viewmodel. This is the ONLY camera implementation v1
 * ships. It captures local input (mouse-look via pointer lock, WASD) for
 * PRESENTATION and to expose via `getInputIntent()` — `net.ts` decides
 * whether/when to actually send that intent to the server; camera choice
 * itself never affects what's sent (§7).
 *
 * Implements `CameraRig` (see `./types.ts`) — swapping this for
 * `spectatorOrbit.ts` requires touching only whichever call site
 * instantiates a rig (the app shell), never `Renderer.ts` or `net.ts`.
 *
 * POSITION SOURCE (bug fix — see `setPosition()`'s docblock below): this
 * rig owns rotation locally (pointer-lock deltas), but world POSITION comes
 * from the authoritative simulation, via `Renderer.getLocalPlayerPose()` ->
 * `GameView.tsx` -> `setPosition()`, called once per render frame. Before
 * this fix, nothing fed a position in at all, so the camera never moved —
 * this was the root cause of the "WASD does not move the player" playtest
 * report (the server-side simulation was already moving the player
 * correctly; only the client's own view of it was stuck).
 */

import { UniversalCamera } from '@babylonjs/core/Cameras/universalCamera';
import { Vector3 } from '@babylonjs/core/Maths/math.vector';
import type { Mesh } from '@babylonjs/core/Meshes/mesh';
import { SIM_CONSTANTS, type Vec3 } from '@flagged/sim';
import { createWeaponViewmodel } from '../assets.js';
import type { CameraContext, CameraRig, LocalInputIntent } from './types.js';
import { ZERO_INPUT_INTENT } from './types.js';

const MOUSE_SENSITIVITY = 0.0022;
/** Death-fall camera tilt bounds (Task #22 §1) — how far the pitch/roll travels by `progress === 1`. Radians. */
const DEATH_FALL_MAX_PITCH_RAD = (55 * Math.PI) / 180;
const DEATH_FALL_MAX_ROLL_RAD = (30 * Math.PI) / 180;
const MOVE_KEYS = {
  forward: ['KeyW', 'ArrowUp'],
  back: ['KeyS', 'ArrowDown'],
  left: ['KeyA', 'ArrowLeft'],
  right: ['KeyD', 'ArrowRight']
} as const;

/** Optional external shake source (e.g. `Renderer`'s `EffectsController`) added to look direction. */
export type ShakeSource = () => { readonly yaw: number; readonly pitch: number };

export class FirstPersonCamera implements CameraRig {
  readonly kind = 'first-person';

  private camera: UniversalCamera | null = null;
  private viewmodel: Mesh | null = null;
  private ctx: CameraContext | null = null;

  private yaw = 0;
  private pitch = 0;
  /** True once `adoptSpawnYaw` has run — it only ever applies on first pose. */
  private hasAdoptedSpawnYaw = false;
  /** True once the player has moved the mouse; spawn yaw must never override their own aim. */
  private hasLookedManually = false;
  private readonly pressedKeys = new Set<string>();
  private fireHeld = false;
  /**
   * True if a fire press happened since the last `getInputIntent()` read,
   * even if the button was already released again.
   *
   * WHY: input is sampled at the sim's 30Hz (every ~33ms), but a trackpad
   * tap completes `mousedown` -> `mouseup` in ~10-30ms. Sampling `fireHeld`
   * alone therefore missed taps entirely — they began and ended between two
   * samples — so tap-to-click users could never shoot, while click-and-hold
   * worked. This latch guarantees at most one shot per press, never zero.
   */
  private firePressedSinceLastSample = false;
  private shakeSource: ShakeSource | null = null;
  /** Edge-triggered reload request ("R", §5 ammo model) — set on keydown, consumed (cleared) by `getInputIntent()` so one press yields exactly one reload request. */
  private reloadRequested = false;
  /** Edge-triggered jump request (Space) — same one-press-one-request contract as `reloadRequested`. */
  private jumpRequested = false;
  /**
   * Current death-fall progress (0..1), last written by `playDeathFall()`.
   * Read by `update()` and blended into the rendered pitch/roll every frame
   * so `setPosition()`'s authoritative eye placement (unaffected — the fall
   * is a pure camera-rotation effect, never a fake position) keeps working
   * unchanged underneath it. Reset to 0 by `resetDeathFall()`.
   */
  private deathFallProgress = 0;

  private pointerLocked = false;

  get babylonCamera(): UniversalCamera | null {
    return this.camera;
  }

  /** Wire an external shake source (subtle camera shake on fire, §9). Optional. */
  setShakeSource(source: ShakeSource | null): void {
    this.shakeSource = source;
  }

  attach(ctx: CameraContext): void {
    this.ctx = ctx;
    const camera = new UniversalCamera('first-person', new Vector3(0, SIM_CONSTANTS.EYE_HEIGHT, 0), ctx.scene);
    camera.minZ = 0.05;
    camera.fov = 1.2;
    // We drive yaw/pitch ourselves from pointer-lock deltas rather than Babylon's built-in
    // camera input manager, so the exact same math can feed `getInputIntent()` sent to the
    // server — one source of truth for "what am I looking at."
    camera.inputs.clear();
    ctx.scene.activeCamera = camera;
    this.camera = camera;

    this.viewmodel = createWeaponViewmodel(ctx.scene);
    this.viewmodel.parent = camera;
    this.viewmodel.position.set(0.25, -0.2, 0.6);

    ctx.canvas.addEventListener('click', this.requestPointerLock);
    document.addEventListener('pointerlockchange', this.handlePointerLockChange);
    document.addEventListener('mousemove', this.handleMouseMove);
    window.addEventListener('keydown', this.handleKeyDown);
    window.addEventListener('keyup', this.handleKeyUp);
    window.addEventListener('mousedown', this.handleMouseDown);
    window.addEventListener('click', this.handleClick);
    window.addEventListener('mouseup', this.handleMouseUp);
  }

  update(_dt: number): void {
    if (!this.camera) return;
    const shake = this.shakeSource?.() ?? { yaw: 0, pitch: 0 };
    const fall = this.deathFallProgress;
    // Death sequence (Task #22 §1): tilt the look pitch down toward the
    // floor and roll slightly to one side as `deathFallProgress` goes 0->1,
    // so dying reads as "falling over" rather than the view simply freezing.
    // Eased with `fall * fall` so the fall starts slow and accelerates near
    // the end, closer to how a real fall (or a ragdoll) reads than a linear
    // tilt would.
    const eased = fall * fall;
    const fallPitch = eased * DEATH_FALL_MAX_PITCH_RAD;
    const fallRoll = eased * DEATH_FALL_MAX_ROLL_RAD;
    this.camera.rotation.set(this.pitch + shake.pitch + fallPitch, this.yaw + shake.yaw, fallRoll);
  }

  /**
   * Camera seam (§2, Task #22 §1): drive the death-fall presentation purely
   * through this method — `GameView.tsx` calls it once per render frame with
   * a 0..1 progress fraction (`matchLogic.ts`'s `deathFallProgress`) while
   * the local player is dead during `roundBreak`. Never reaches into Babylon
   * from outside this class.
   */
  playDeathFall(progress: number): void {
    this.deathFallProgress = Math.min(1, Math.max(0, progress));
  }

  /** Reset the death-fall tilt back to neutral for the next life (see `CameraRig.resetDeathFall`'s docblock). */
  resetDeathFall(): void {
    this.deathFallProgress = 0;
  }

  /**
   * Place the camera's eye at `pos` (sim's ground-plane/capsule-base
   * position) offset up by `SIM_CONSTANTS.EYE_HEIGHT`, matching the exact
   * eye-height convention `tick.ts`'s `eyePosition()` uses server-side for
   * LOS/hitscan origin. Called once per render frame by `GameView.tsx`
   * BEFORE `update(dt)` (§2 seam: this rig only ever reads a position
   * `GameView` hands it — it never reaches into `WorldState`/`PlayerView`
   * itself).
   *
   * ROOT-CAUSE FIX: previously nothing called an equivalent of this method
   * at all — the camera was constructed once at a fixed spawn-relative
   * point and only ever had its ROTATION updated per frame (see `update()`
   * above), so authoritative server-side movement never became visible
   * on screen. That is what the "WASD does not move the player" playtest
   * report was actually observing; the simulation itself was correct.
   */
  setPosition(pos: Vec3): void {
    if (!this.camera) return;
    this.camera.position.set(pos.x, pos.y + SIM_CONSTANTS.EYE_HEIGHT, pos.z);
  }

  /**
   * Adopt the server's spawn yaw, ONCE, on the first pose we receive.
   *
   * Spawns face each other along ±x (`spawnFacingYaw`: seat 0 -> 0,
   * seat 1 -> π), but this rig's own yaw starts at 0 for everyone. Seat 1
   * therefore spawned looking 180° away from the arena — at a bare
   * perimeter wall — which is a large part of why a playtest reported the
   * map looked empty.
   *
   * Applied only until the player first moves the mouse: after that, their
   * look direction is theirs, and re-syncing to the server's yaw would fight
   * their input every frame.
   */
  adoptSpawnYaw(yaw: number): void {
    if (this.hasAdoptedSpawnYaw || this.hasLookedManually) return;
    this.hasAdoptedSpawnYaw = true;
    this.yaw = yaw;
  }

  /**
   * Force the look direction (see `CameraRig.setLook`). Deliberately has NO
   * latch — the caller decides when this is authoritative, because the two
   * callers have opposite needs:
   *
   *  - the replay viewer drives it every frame from the recorded pose;
   *  - the live path drives it ONLY when a script actually rewrote the
   *    outgoing yaw/pitch, so an honest player's mouse is never fought.
   *
   * Marks the rig as "looked manually" so a later `adoptSpawnYaw` cannot
   * yank the view back to the spawn orientation after a cheat (or a replay)
   * has already pointed it somewhere meaningful.
   */
  setLook(yaw: number, pitch: number): void {
    if (!Number.isFinite(yaw) || !Number.isFinite(pitch)) return;
    this.yaw = yaw;
    this.pitch = Math.min(
      SIM_CONSTANTS.PITCH_LIMIT_RAD,
      Math.max(-SIM_CONSTANTS.PITCH_LIMIT_RAD, pitch)
    );
    this.hasAdoptedSpawnYaw = true;
  }

  getInputIntent(): LocalInputIntent {
    if (!this.camera) return ZERO_INPUT_INTENT;

    const forward = this.isAnyPressed(MOVE_KEYS.forward);
    const back = this.isAnyPressed(MOVE_KEYS.back);
    const left = this.isAnyPressed(MOVE_KEYS.left);
    const right = this.isAnyPressed(MOVE_KEYS.right);

    // Move intent in camera-local space (forward = -z in Babylon's LH convention along yaw),
    // normalized so diagonal movement isn't faster — server re-clamps regardless (§5, §7),
    // this is purely about sending honest, sane intent.
    const forwardAxis = (forward ? 1 : 0) - (back ? 1 : 0);
    const strafeAxis = (right ? 1 : 0) - (left ? 1 : 0);
    const sinYaw = Math.sin(this.yaw);
    const cosYaw = Math.cos(this.yaw);
    let x = sinYaw * forwardAxis + cosYaw * strafeAxis;
    let z = cosYaw * forwardAxis - sinYaw * strafeAxis;
    const len = Math.hypot(x, z);
    if (len > 1) {
      x /= len;
      z /= len;
    }

    const reload = this.reloadRequested;
    const jump = this.jumpRequested;
    // Capture BEFORE clearing — reading the latch after resetting it would
    // always yield false and silently defeat the whole mechanism.
    const fire = this.fireHeld || this.firePressedSinceLastSample;
    this.firePressedSinceLastSample = false;
    this.reloadRequested = false; // edge-triggered: consumed on read, see field docblock
    this.jumpRequested = false;

    return {
      move: { x, z },
      yaw: this.yaw,
      pitch: this.pitch,
      fire,
      reload,
      jump
    };
  }

  dispose(): void {
    if (this.ctx) {
      this.ctx.canvas.removeEventListener('click', this.requestPointerLock);
    }
    document.removeEventListener('pointerlockchange', this.handlePointerLockChange);
    document.removeEventListener('mousemove', this.handleMouseMove);
    window.removeEventListener('keydown', this.handleKeyDown);
    window.removeEventListener('keyup', this.handleKeyUp);
    window.removeEventListener('mousedown', this.handleMouseDown);
    window.removeEventListener('click', this.handleClick);
    window.removeEventListener('mouseup', this.handleMouseUp);
    if (this.pointerLocked) {
      document.exitPointerLock?.();
    }
    this.viewmodel?.dispose();
    this.camera?.dispose();
    this.camera = null;
    this.viewmodel = null;
    this.ctx = null;
  }

  private isAnyPressed(codes: readonly string[]): boolean {
    return codes.some((code) => this.pressedKeys.has(code));
  }

  private readonly requestPointerLock = (): void => {
    this.ctx?.canvas.requestPointerLock?.();
  };

  private readonly handlePointerLockChange = (): void => {
    this.pointerLocked = document.pointerLockElement === (this.ctx?.canvas ?? null);
  };

  private readonly handleMouseMove = (event: MouseEvent): void => {
    if (!this.pointerLocked) return;
    // From here on the player owns their aim — see `adoptSpawnYaw`.
    this.hasLookedManually = true;
    this.yaw += event.movementX * MOUSE_SENSITIVITY;
    this.pitch += event.movementY * MOUSE_SENSITIVITY;
    this.pitch = Math.min(SIM_CONSTANTS.PITCH_LIMIT_RAD, Math.max(-SIM_CONSTANTS.PITCH_LIMIT_RAD, this.pitch));
  };

  private readonly handleKeyDown = (event: KeyboardEvent): void => {
    if (event.code === 'Space' && !this.pressedKeys.has('Space')) {
      this.jumpRequested = true;
    }
    if (event.code === 'KeyR' && !this.pressedKeys.has('KeyR')) {
      this.reloadRequested = true; // only on the actual press edge, not key-repeat
    }
    this.pressedKeys.add(event.code);
  };

  private readonly handleKeyUp = (event: KeyboardEvent): void => {
    this.pressedKeys.delete(event.code);
  };

  private readonly handleMouseDown = (event: MouseEvent): void => {
    if (event.button !== 0) return;
    this.fireHeld = true;
    // Latch the press so a tap that ends before the next input sample still
    // fires — see `firePressedSinceLastSample`.
    this.firePressedSinceLastSample = true;
  };

  private readonly handleMouseUp = (event: MouseEvent): void => {
    if (event.button === 0) this.fireHeld = false;
  };

  /**
   * Also treat a `click` as a press. Trackpads (and some assistive input
   * devices) do not always emit a `mousedown`/`mouseup` pair that survives
   * pointer lock, but they do reliably emit `click`. Latching here as well
   * means tap-to-click users can shoot; `firePressedSinceLastSample` makes
   * the duplicate harmless (it is a boolean latch, not a counter).
   */
  private readonly handleClick = (event: MouseEvent): void => {
    if (event.button === 0) this.firePressedSinceLastSample = true;
  };
}
