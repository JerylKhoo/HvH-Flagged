/**
 * Babylon scene renderer (§9). Syncs authoritative/interpolated state onto
 * Babylon meshes each frame (player transforms, tracer/muzzle/impact
 * effects). Player transforms, tracer/muzzle/impact effects.
 *
 * CAMERA-AGNOSTIC BY CONSTRUCTION (§2, §9 — do not violate): this module
 * must NOT import or reference any particular camera. It syncs state onto
 * meshes only. Cameras live in `game/cameras/` and attach to the same
 * Babylon `Scene` independently — swapping `firstPerson.ts` for
 * `spectatorOrbit.ts` must never require touching this file. Verify this
 * by grepping this file for the string "camera": it should only ever
 * appear in comments/type names that describe the seam, never an import.
 *
 * HONESTY CONTRACT (Wave-0-discovered constraint, ARCHITECTURE.md "The view
 * gate"): Colyseus's shared schema (`ArenaRoomState`) carries BOTH players'
 * full state because Colyseus has no per-client field masking. This class
 * NEVER reads enemy fields off that shared schema/state. It renders:
 *   - the local player's own mesh from `WorldState.players[localPlayerId]`
 *     (via the interpolation buffer) — a player always honestly knows their
 *     own position, that's not a gate violation;
 *   - every ENEMY mesh exclusively from the LOS-gated `PlayerView` sent to
 *     this client out-of-band by the server. An enemy absent from
 *     `PlayerView.visibleEnemies` this tick means that mesh is hidden this
 *     frame, full stop — never falls back to shared-schema truth.
 * This is what makes the "honest" client actually honest; any code path
 * that renders an enemy from full `WorldState` instead of `PlayerView` is a
 * wallhack baked into the base client, which defeats the entire product
 * premise. The ONLY sanctioned bypass is the SDK's `mem.*` (owned by
 * Task #5), rendered by `esp.ts` (owned by another agent), never by this
 * file.
 */

import { Vector3 } from '@babylonjs/core/Maths/math.vector';
import { HemisphericLight } from '@babylonjs/core/Lights/hemisphericLight';
import { DirectionalLight } from '@babylonjs/core/Lights/directionalLight';
import { Color3 } from '@babylonjs/core/Maths/math.color';
import { Scene } from '@babylonjs/core/scene';
import { Engine } from '@babylonjs/core/Engines/engine';
import type { Mesh } from '@babylonjs/core/Meshes/mesh';
import '@babylonjs/core/Meshes/meshBuilder';
import '@babylonjs/core/Rendering/edgesRenderer';
import type { FireEvent, HitEvent, MapGeometry, PlayerId, PlayerView, Vec3 } from '@flagged/sim';
import { ARENA_WALL_HEIGHT, SIM_CONSTANTS } from '@flagged/sim';
import {
  createGroundMesh,
  createImpactSparkMesh,
  createMuzzleFlashLight,
  createCeilingMesh,
  createEnemyWeaponMesh,
  createPlayerCapsule,
  createTracerMesh,
  createWallMesh,
  PLAYER_COLORS
} from './assets.js';
import { EffectsController } from './effects.js';
import {
  EMPTY_SNAPSHOT_BUFFER,
  interpolateWorldState,
  pushSnapshot,
  type SnapshotBuffer,
  type StateSnapshot
} from './interpolate.js';

const TRACER_POOL_SIZE = 4;
const SPARK_POOL_SIZE = 8;

/** Everything the render loop needs on every frame; produced by `net.ts`. */
export interface RenderFrameInput {
  /** Newly-received authoritative snapshot this frame, if one arrived since the last call. */
  readonly newSnapshot: StateSnapshot | null;
  /** The latest LOS-gated view for the local player. Enemy meshes render ONLY from this. */
  readonly latestView: PlayerView | null;
  /** Events emitted since the last frame (fire/hit), for tracer/spark effects. */
  readonly recentEvents: readonly (FireEvent | HitEvent)[];
}

/** Camera-agnostic scene sync. Owns meshes; never a camera. */
export class Renderer {
  readonly scene: Scene;
  readonly engine: Engine;

  private snapshotBuffer: SnapshotBuffer = EMPTY_SNAPSHOT_BUFFER;
  private readonly playerMeshes = new Map<PlayerId, Mesh>();
  private readonly effects: EffectsController;
  private localPlayerId: PlayerId | null = null;
  /**
   * Whether the local player's own body mesh should render (Task #31 bug
   * fix). Defaults to `false` — the original, still-correct first-person
   * behavior: your own capsule sits inside your own camera, so hiding it
   * stops it from occluding the view (see `syncLocalPlayerMesh`).
   *
   * A free spectator camera is not inside anyone's head, so this needs to
   * be `true` there — otherwise whichever player id `setLocalPlayerId` was
   * last given (an arbitrary anchor for a spectator, see
   * `replayCameraLogic.ts`'s `localPlayerIdFor` docblock) renders as
   * invisible even though `spectatorView` correctly reports both players.
   * `ReplayPlayback.tsx` (the app shell, the one place a camera choice is
   * made, §2) toggles this via `setLocalMeshVisible` when it switches to
   * the spectator rig — this class still never imports or references a
   * camera type, it only exposes a boolean the shell can set.
   */
  private localMeshVisible = false;
  private mapBuilt = false;
  /**
   * The local player's own interpolated pose as of the last `update()` call
   * (bug fix: previously computed only for mesh placement and discarded —
   * see `getLocalPlayerPose()`'s docblock for why a camera rig needs this
   * too, not just the (hidden) local mesh).
   */
  private localPlayerPose: { readonly pos: Vec3; readonly yaw: number; readonly pitch: number } | null = null;

  constructor(canvas: HTMLCanvasElement) {
    this.engine = new Engine(canvas, true, { preserveDrawingBuffer: true, stencil: true });
    this.scene = new Scene(this.engine);
    // Sky/backdrop. Lifted from near-black (0.05) so the horizon reads as a
    // space rather than a void — with a black clear colour the arena looked
    // empty even with geometry present.
    this.scene.clearColor.set(0.14, 0.15, 0.19, 1);

    // Two lights, not one. A single straight-down hemispheric light lit every
    // vertical wall face identically, so cover blocks had no edge definition
    // and the arena read as flat darkness. The hemispheric light supplies
    // ambient fill (with a distinct ground colour so floors and ceilings
    // differ), and the directional light adds a key from an angle that gives
    // walls visible light/shadow sides — which is what makes cover legible as
    // cover.
    const ambient = new HemisphericLight('ambient', new Vector3(0, 1, 0), this.scene);
    ambient.intensity = 0.75;
    ambient.diffuse = new Color3(0.85, 0.87, 0.95);
    ambient.groundColor = new Color3(0.28, 0.29, 0.36);

    const key = new DirectionalLight('key', new Vector3(-0.55, -1, 0.4), this.scene);
    key.intensity = 0.85;
    key.diffuse = new Color3(1, 0.97, 0.9);

    createGroundMesh(this.scene);
    // Render-only cap so the arena reads as a room, not an open field. Sits
    // just above the 4m walls; never part of sim geometry (see the factory's
    // docblock — it must not affect LOS or the view gate).
    // Sits just above the arena's wall height. Size matches the ground plane
    // deliberately: a smaller cap let you see past its edge to the backdrop,
    // leaving a black band above the horizon.
    createCeilingMesh(this.scene, ARENA_WALL_HEIGHT + 0.2, 200);

    const tracerPool = Array.from({ length: TRACER_POOL_SIZE }, (_, i) =>
      createTracerMesh(this.scene, `tracer-${i}`)
    );
    const sparkPool = Array.from({ length: SPARK_POOL_SIZE }, (_, i) =>
      createImpactSparkMesh(this.scene, `spark-${i}`)
    );
    const muzzleLight = createMuzzleFlashLight(this.scene);
    this.effects = new EffectsController(tracerPool, muzzleLight, sparkPool);

    window.addEventListener('resize', this.handleResize);
  }

  /** Set which player id is "self" — its mesh may be rendered from full `WorldState`. */
  setLocalPlayerId(id: PlayerId): void {
    this.localPlayerId = id;
  }

  /**
   * Whether the local player's own body mesh should be drawn (Task #31 —
   * see the `localMeshVisible` field docblock). Defaults to `false`
   * (first-person: hide your own body). The app shell passes `true` for a
   * free spectator rig so BOTH players are visible from outside either
   * player's own view.
   */
  setLocalMeshVisible(visible: boolean): void {
    this.localMeshVisible = visible;
  }

  /** Build static wall meshes once, from the map geometry sent at match start. */
  buildMap(map: MapGeometry): void {
    if (this.mapBuilt) return;
    map.walls.forEach((wall, i) => createWallMesh(this.scene, `wall-${i}`, wall));
    this.mapBuilt = true;
  }

  /** Feed one frame's worth of network/event data and sync meshes. Call once per render frame. */
  update(input: RenderFrameInput, nowMs: number, dtSeconds: number): void {
    if (input.newSnapshot) {
      this.snapshotBuffer = pushSnapshot(this.snapshotBuffer, input.newSnapshot);
    }

    this.syncLocalPlayerMesh(nowMs);
    this.syncEnemyMeshes(input.latestView);

    for (const event of input.recentEvents) {
      this.playEvent(event, nowMs);
    }
    this.effects.tick(nowMs, dtSeconds);
  }

  /** Camera shake offset for this frame — a camera rig may add this to its look direction. */
  getShakeOffset(): { readonly yaw: number; readonly pitch: number } {
    return this.effects.getShakeOffset();
  }

  /**
   * The local player's own interpolated world position/orientation as of
   * the last `update()` call, or `null` before any snapshot has arrived.
   *
   * BUG FIX CONTEXT (root cause of the "WASD does not move the player"
   * playtest report): the authoritative server-side simulation always moved
   * the player correctly, and `syncLocalPlayerMesh` always computed this
   * pose — but the (deliberately invisible, first-person) local mesh was
   * the ONLY consumer. Nothing fed this position into the active camera
   * rig, so `FirstPersonCamera`'s `UniversalCamera` stayed pinned at its
   * initial spawn-relative position forever while rotation kept working —
   * indistinguishable, on screen, from "movement doesn't work." The app
   * shell (`GameView.tsx`) now reads this once per render frame and pushes
   * it into the active `CameraRig` via `CameraRig.setPosition()` (§2 — the
   * camera stays swappable; this class still never references a camera).
   */
  getLocalPlayerPose(): { readonly pos: Vec3; readonly yaw: number; readonly pitch: number } | null {
    return this.localPlayerPose;
  }

  /** Standard Babylon render-loop hookup; call `engine.runRenderLoop` from the app shell. */
  render(): void {
    this.scene.render();
  }

  dispose(): void {
    window.removeEventListener('resize', this.handleResize);
    this.scene.dispose();
    this.engine.dispose();
  }

  private readonly handleResize = (): void => {
    this.engine.resize();
  };

  /**
   * Local player's own mesh: rendered from the interpolation buffer over
   * full `WorldState`. This is NOT a view-gate violation — a player always
   * honestly knows their own position/orientation; the gate only restricts
   * knowledge of ENEMIES (see `syncEnemyMeshes`).
   */
  private syncLocalPlayerMesh(nowMs: number): void {
    if (!this.localPlayerId) return;
    const poses = interpolateWorldState(this.snapshotBuffer, nowMs);
    if (!poses) return;
    const selfPose = poses.find((p) => p.id === this.localPlayerId);
    if (!selfPose) return;

    let mesh = this.playerMeshes.get(selfPose.id);
    if (!mesh) {
      mesh = createPlayerCapsule(this.scene, `player-${selfPose.id}`, PLAYER_COLORS.self);
      this.playerMeshes.set(selfPose.id, mesh);
    }
    this.placeCapsule(mesh, selfPose.pos, selfPose.yaw);
    // First-person: hide the local player's own body mesh so it doesn't
    // occlude the camera. A free spectator rig (`localMeshVisible = true`,
    // see that field's docblock) is not inside anyone's head, so it wants
    // this mesh drawn like any other player's.
    mesh.setEnabled(this.localMeshVisible);

    // Keep the pose available for the active camera rig (see `getLocalPlayerPose()`'s
    // docblock) — this is what was previously missing end-to-end.
    this.localPlayerPose = { pos: selfPose.pos, yaw: selfPose.yaw, pitch: selfPose.pitch };
  }

  /**
   * Enemy meshes: rendered EXCLUSIVELY from `PlayerView.visibleEnemies`.
   * An enemy missing from that array this tick means its mesh is disabled
   * this frame — never falls back to any full-state source. This is the
   * load-bearing line for the product's honesty premise; see file header.
   */
  private syncEnemyMeshes(view: PlayerView | null): void {
    const visibleIds = new Set<PlayerId>();

    if (view) {
      for (const enemy of view.visibleEnemies) {
        visibleIds.add(enemy.id);
        let mesh = this.playerMeshes.get(enemy.id);
        if (!mesh) {
          mesh = createPlayerCapsule(this.scene, `player-${enemy.id}`, PLAYER_COLORS.enemy);
          // Give the enemy a visible weapon (playtest: "i cant see the
          // opponent gun"). PARENTED to the capsule, so it inherits the
          // capsule's transform AND its enabled state — when the view gate
          // disables an occluded enemy below, the gun disappears with it
          // rather than hanging in mid-air and leaking the enemy's position.
          const gun = createEnemyWeaponMesh(this.scene, `weapon-${enemy.id}`);
          gun.parent = mesh;
          gun.position.set(0.22, 0.1, 0.45);
          this.playerMeshes.set(enemy.id, mesh);
        }
        this.placeCapsule(mesh, enemy.pos, enemy.yaw);
        mesh.setEnabled(true);
      }
    }

    // Disable every known enemy mesh not in this tick's gated view.
    for (const [id, mesh] of this.playerMeshes) {
      if (id === this.localPlayerId) continue;
      if (!visibleIds.has(id)) mesh.setEnabled(false);
    }
  }

  private placeCapsule(mesh: Mesh, pos: { x: number; y: number; z: number }, yaw: number): void {
    mesh.position.set(pos.x, pos.y + SIM_CONSTANTS.PLAYER_CAPSULE_HEIGHT / 2, pos.z);
    mesh.rotation.y = yaw;
  }

  private playEvent(event: FireEvent | HitEvent, nowMs: number): void {
    if (event.kind === 'fire') {
      const endPoint = {
        x: event.origin.x + event.direction.x * SIM_CONSTANTS.RIFLE_RANGE,
        y: event.origin.y + event.direction.y * SIM_CONSTANTS.RIFLE_RANGE,
        z: event.origin.z + event.direction.z * SIM_CONSTANTS.RIFLE_RANGE
      };

      // Start the tracer at the MUZZLE, not the eye.
      //
      // `event.origin` is the server's hitscan origin — the eye point, which
      // is correct for LOS/hit math but wrong to draw from: a tracer starting
      // between your eyes looks like bullets leaving your face, and because
      // it then runs straight away from the camera you are staring down the
      // length of a tube (huge on screen, almost no visible surface). Nudging
      // the visual start forward and down puts it at the gun, and moving it
      // past the near plane is what makes the streak actually readable.
      //
      // Purely cosmetic: the authoritative ray is unchanged, so this can
      // never affect who gets hit.
      // Pushed further forward with only a slight drop: the tracer must
      // still visually CONVERGE on the crosshair. Too large a drop makes
      // every shot appear to leave below where you are aiming, which reads
      // as inaccuracy even though the authoritative ray is dead centre.
      const MUZZLE_FORWARD = 2.2;
      const MUZZLE_DROP = 0.08;
      const visualOrigin = {
        x: event.origin.x + event.direction.x * MUZZLE_FORWARD,
        y: event.origin.y + event.direction.y * MUZZLE_FORWARD - MUZZLE_DROP,
        z: event.origin.z + event.direction.z * MUZZLE_FORWARD
      };

      this.effects.playFire({ ...event, origin: visualOrigin }, endPoint, nowMs);
    } else if (event.kind === 'hit' && event.didHit) {
      // Approximate impact point: shooter's own fire origin/direction aren't on HitEvent,
      // so we place the spark at the target's last known position as a reasonable stand-in.
      const targetMesh = this.playerMeshes.get(event.target);
      if (targetMesh) {
        this.effects.playHit(
          event,
          { x: targetMesh.position.x, y: targetMesh.position.y, z: targetMesh.position.z },
          nowMs
        );
      }
    }
  }
}
