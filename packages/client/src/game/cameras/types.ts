/**
 * The camera seam (spec §2, ARCHITECTURE.md "The camera seam"). Every
 * camera rig (`firstPerson.ts`, `spectatorOrbit.ts`, and any future rig)
 * implements exactly this interface. `Renderer.ts` and `net.ts` depend on
 * NOTHING from this file's implementations — only `main.tsx`/the app shell
 * picks a concrete camera and wires it to the same Babylon `Scene`.
 *
 * Contract:
 *  - A camera rig owns ONLY presentation: where the eye is, where it looks,
 *    and (for first-person) a weapon viewmodel. It reads interpolated
 *    render state (via `updateLocalIntent`/`update`) but never mutates
 *    simulation state and never decides what gets sent over the network.
 *  - Local input capture (pointer lock, mouse deltas, keyboard) is owned by
 *    whichever camera needs it for presentation, but the actual `move`/
 *    `yaw`/`pitch`/`fire` intent that gets sent to the server is read by
 *    `net.ts` via `getInputIntent()` — NOT pushed by the camera. This keeps
 *    "what we send" decoupled from "how we render," per §7: camera choice
 *    must never affect what's sent.
 *  - `dispose()` must fully tear down any DOM listeners (pointer lock,
 *    mousemove) and detach the Babylon camera so swapping rigs at runtime
 *    never leaks handlers.
 */

import type { UniversalCamera } from '@babylonjs/core/Cameras/universalCamera';
import type { Scene } from '@babylonjs/core/scene';
import type { Vec3 } from '@flagged/sim';

/** Local input intent a camera rig has accumulated since the last read. */
export interface LocalInputIntent {
  /** Ground-plane move intent, normalized to at most unit length. */
  readonly move: { readonly x: number; readonly z: number };
  /** Desired look yaw, radians. */
  readonly yaw: number;
  /** Desired look pitch, radians, clamped to the sim's pitch limit. */
  readonly pitch: number;
  /** Whether the local player is requesting to fire right now. */
  readonly fire: boolean;
  /**
   * Whether the local player pressed "R" (manual reload, §5 ammo model)
   * since the last read. Edge-triggered, not held — a rig reports `true`
   * for exactly one `getInputIntent()` read per keypress, so a client
   * that polls every simulation tick doesn't spam repeated reload requests
   * for a single press (the server itself also no-ops a redundant reload
   * request, but there's no reason to rely on that alone).
   */
  readonly reload: boolean;
  /**
   * Whether the local player pressed Space this tick (jump). Edge-triggered
   * like `reload`, so holding the key does not spam a jump request every
   * tick — the server additionally only honours a jump while grounded.
   */
  readonly jump: boolean;
}

/** Everything a camera rig needs to attach to a running scene. */
export interface CameraContext {
  readonly scene: Scene;
  readonly canvas: HTMLCanvasElement;
  /** The local player's id, so a spectator rig can distinguish "self" from targets. */
  readonly localPlayerId: string;
}

/**
 * Common interface every camera rig implements. `Renderer.ts` never
 * imports a concrete rig — it only syncs mesh transforms onto the scene
 * these rigs attach to.
 */
export interface CameraRig {
  readonly kind: string;
  /** Attach this rig's camera(s) to `ctx.scene` and start capturing input (if any). */
  attach(ctx: CameraContext): void;
  /** Per-frame update, called once per render frame after `Renderer` has synced mesh state. */
  update(dt: number): void;
  /**
   * Feed this frame's authoritative/interpolated world position for the
   * LOCAL player (`Renderer.getLocalPlayerPose()`'s `pos`, sim's ground-
   * plane `pos`, capsule base — not eye height) into this rig, called once
   * per render frame BEFORE `update(dt)`. A first-person rig places its eye
   * here (offset by `SIM_CONSTANTS.EYE_HEIGHT`); a spectator rig that
   * computes its own orbital position may no-op. This is what lets the
   * camera actually track the authoritative simulation rather than only
   * ever rotating in place (see `firstPerson.ts`'s file header for the bug
   * this closes).
   */
  setPosition(pos: Vec3): void;

  /**
   * Adopt the server's spawn orientation on the first pose received, so a
   * player spawns facing into the arena rather than at whatever direction
   * the rig happens to initialise to. Implementations must apply this ONCE
   * and must never override the player's own look input afterwards. A rig
   * with its own independent orientation (e.g. a free spectator camera) may
   * implement this as a no-op.
   */
  adoptSpawnYaw(yaw: number): void;

  /**
   * Force this rig's look direction to an authoritative orientation.
   *
   * Unlike `adoptSpawnYaw` (which applies once and then latches so it can
   * never fight the player's mouse), this is meant to be driven every frame
   * by whatever owns the truth for the current context:
   *
   *  - REPLAY: the re-simulated pose for the followed player, so playback
   *    shows what that player was actually looking at. Without this the
   *    replay camera stays frozen at spawn orientation while the body moves.
   *  - LIVE, WITH A SCRIPT: the yaw/pitch a cheat wrote via `act.*`. The SDK
   *    already rewrites the outgoing `PlayerInput` correctly, so the server
   *    aims and hits land — but the player's own view never turned, so an
   *    aim assist was invisible to the person using it.
   *
   * A rig that owns its own orientation (free spectator) implements this as
   * a no-op. Callers must NOT drive this from the honest live path: with no
   * script loaded the player's mouse is the only authority on where they
   * look.
   */
  setLook(yaw: number, pitch: number): void;

  /**
   * Read (and NOT reset) the local input intent this rig has accumulated.
   * A rig with no local input capture (e.g. a pure spectator) returns a
   * constant zero/neutral intent — `net.ts` is free to ignore it.
   */
  getInputIntent(): LocalInputIntent;
  /**
   * Death sequence (Task #22 §1, user-confirmed spec): "the camera falls to
   * the floor over ~0.8s" when the local player dies, playing during the
   * server's `roundBreak` phase. `progress` is a 0..1 fraction of that fall
   * (see `matchLogic.ts`'s `deathFallProgress` — the app shell owns the
   * elapsed-time bookkeeping and calls this once per render frame with the
   * current fraction; the rig itself holds no clock). A first-person rig
   * tilts/drops its camera toward the ground as `progress` approaches 1. A
   * rig with no meaningful "fall to the floor" (e.g. a free spectator, which
   * is never the local player) implements this as a no-op — this is the
   * camera seam (§2): `GameView.tsx` calls this instead of reaching into
   * Babylon directly, so the death-fall presentation stays swappable exactly
   * like every other camera behaviour.
   */
  playDeathFall(progress: number): void;
  /**
   * Reset any death-fall tilt/offset applied by `playDeathFall` back to
   * neutral. Called once the next round's `countdown`/`active` phase begins
   * (a fresh life should never inherit the previous life's death pose). A
   * rig for which `playDeathFall` is a no-op may also no-op this.
   */
  resetDeathFall(): void;
  /** Tear down all listeners and detach the camera. Safe to call multiple times. */
  dispose(): void;
  /** The underlying Babylon camera, once attached (null before `attach()`). */
  readonly babylonCamera: UniversalCamera | null;
}

/** Neutral intent used before any input has been captured. */
export const ZERO_INPUT_INTENT: LocalInputIntent = {
  move: { x: 0, z: 0 },
  yaw: 0,
  pitch: 0,
  fire: false,
  reload: false,
  jump: false
};
