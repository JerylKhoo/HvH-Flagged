/**
 * Shooting-feel effects (§9): tracer line, muzzle flash, impact sparks,
 * subtle camera shake. Pulled out of `Renderer.ts` to keep that file
 * focused on state->mesh sync (coding-style: many small files). Consumes
 * plain `FireEvent`/`HitEvent` from `@flagged/sim` — no camera dependency
 * (§2): camera shake here is expressed as an output offset a camera rig
 * MAY choose to read, not a direct camera mutation.
 */

import { Vector3 } from '@babylonjs/core/Maths/math.vector';
import type { Mesh } from '@babylonjs/core/Meshes/mesh';
import type { PointLight } from '@babylonjs/core/Lights/pointLight';
import type { FireEvent, HitEvent, Vec3 } from '@flagged/sim';

function toVector3(v: Vec3): Vector3 {
  return new Vector3(v.x, v.y, v.z);
}

/**
 * How long a shot stays on screen.
 *
 * Raised from 60ms/45ms after a playtest reported "there is no bullets
 * flying": at 60fps those lasted ~3 and ~2 frames respectively — technically
 * drawn, but far too brief for a human to register as a shot. These are the
 * dominant contributors to whether shooting *feels* like shooting (§9), so
 * they are named constants rather than inline magic numbers.
 */
const TRACER_VISIBLE_MS = 140;
const MUZZLE_FLASH_MS = 90;
const IMPACT_SPARK_MS = 220;

/**
 * Visual length of a tracer streak, in metres. Deliberately far shorter than
 * `RIFLE_RANGE` (100m) — see `positionTracer` for why drawing the full ray
 * made shots unreadable.
 */
const TRACER_LENGTH_M = 12;

/**
 * Muzzle flash brightness and falloff. `range` matters as much as
 * `intensity`: a Babylon `PointLight` with the default range lights the whole
 * scene, so a bright flash blew out walls across the arena on every shot.
 * Constraining the range keeps the flash a local pop of light.
 */
const MUZZLE_FLASH_INTENSITY = 1.4;
const MUZZLE_FLASH_RANGE_M = 6;

/** One in-flight timed effect: a mesh/light to disable after `expiresAtMs`. */
interface TimedEffect {
  readonly expiresAtMs: number;
  readonly disable: () => void;
}

/**
 * Tracks and expires transient shooting-feel effects. Owns no scene state
 * beyond the meshes/lights handed to it by `Renderer.ts` (via `assets.ts`
 * factories) — this class only decides *when* they're visible and *where*.
 */
export class EffectsController {
  private active: TimedEffect[] = [];
  /** Current camera-shake magnitude (0..1), decaying each `tick()`. Cameras read this via `getShakeOffset()`. */
  private shakeIntensity = 0;

  constructor(
    private readonly tracerPool: readonly Mesh[],
    private readonly muzzleLight: PointLight,
    private readonly sparkPool: readonly Mesh[]
  ) {}

  private nextTracerIndex = 0;
  private nextSparkIndex = 0;

  /** Play the visual for one accepted shot: tracer beam + muzzle flash. */
  playFire(event: FireEvent, endPoint: Vec3, nowMs: number): void {
    const tracer = this.tracerPool[this.nextTracerIndex % this.tracerPool.length];
    this.nextTracerIndex += 1;
    if (tracer) {
      this.positionTracer(tracer, event.origin, endPoint);
      tracer.setEnabled(true);
      this.active.push({
        expiresAtMs: nowMs + TRACER_VISIBLE_MS,
        disable: () => tracer.setEnabled(false)
      });
    }

    this.muzzleLight.position = toVector3(event.origin);
    // Intensity 4 on a point light with default (infinite) range washed the
    // entire arena white on every shot — walls metres away were blown out,
    // which is worse than no flash at all. A muzzle flash should pick out
    // nearby surfaces, not light the room.
    this.muzzleLight.intensity = MUZZLE_FLASH_INTENSITY;
    this.muzzleLight.range = MUZZLE_FLASH_RANGE_M;
    this.active.push({
      expiresAtMs: nowMs + MUZZLE_FLASH_MS,
      disable: () => {
        this.muzzleLight.intensity = 0;
      }
    });

    this.shakeIntensity = Math.min(1, this.shakeIntensity + 0.35);
  }

  /** Play the visual for a landed hit: impact sparks at the hit point. */
  playHit(event: HitEvent, hitPoint: Vec3, nowMs: number): void {
    if (!event.didHit) return;
    const spark = this.sparkPool[this.nextSparkIndex % this.sparkPool.length];
    this.nextSparkIndex += 1;
    if (!spark) return;
    spark.position = toVector3(hitPoint);
    spark.setEnabled(true);
    this.active.push({
      expiresAtMs: nowMs + IMPACT_SPARK_MS,
      disable: () => spark.setEnabled(false)
    });
  }

  /** Advance timers: expire finished effects, decay camera shake. Call once per render frame. */
  tick(nowMs: number, dt: number): void {
    const stillActive: TimedEffect[] = [];
    for (const effect of this.active) {
      if (nowMs >= effect.expiresAtMs) {
        effect.disable();
      } else {
        stillActive.push(effect);
      }
    }
    this.active = stillActive;
    // Exponential decay toward 0; ~6 half-lives per second feels like a quick settle.
    this.shakeIntensity = Math.max(0, this.shakeIntensity - dt * 3);
  }

  /**
   * Subtle random camera-shake offset (radians) a camera rig may add to its
   * look direction this frame. Returns zero once shake has decayed. Kept
   * here (not in a camera) so shake intensity is driven by simulation
   * events, and any camera rig — first-person or spectator — can opt in.
   */
  getShakeOffset(): { readonly yaw: number; readonly pitch: number } {
    if (this.shakeIntensity <= 0) return { yaw: 0, pitch: 0 };
    const magnitude = 0.01 * this.shakeIntensity;
    return {
      yaw: (Math.random() - 0.5) * magnitude,
      pitch: (Math.random() - 0.5) * magnitude
    };
  }

  private positionTracer(tracer: Mesh, from: Vec3, to: Vec3): void {
    const start = toVector3(from);
    const fullEnd = toVector3(to);

    // Draw a short STREAK, not the full 100m ray.
    //
    // Spanning the entire `RIFLE_RANGE` produced a tracer the player sees
    // almost perfectly end-on: it covers the screen yet presents virtually no
    // surface, so it reads as a brief full-screen smear or as nothing at all
    // ("i cannot see the bullets most of the time", "they are too big").
    // A fixed-length segment leaving the muzzle looks like a round in flight
    // and stays legible from any angle — including to the OTHER player, who
    // sees it side-on.
    const direction = fullEnd.subtract(start).normalize();
    const fullLength = Vector3.Distance(start, fullEnd);
    const length = Math.min(fullLength, TRACER_LENGTH_M);
    const end = start.add(direction.scale(length));

    const mid = start.add(end).scale(0.5);
    tracer.position = mid;
    tracer.scaling.y = Math.max(length, 0.001);
    // Cylinder's default axis is +Y; rotate it to align with the shot direction.
    const up = new Vector3(0, 1, 0);
    const axis = Vector3.Cross(up, direction);
    const angle = Math.acos(Math.min(1, Math.max(-1, Vector3.Dot(up, direction))));
    if (axis.lengthSquared() > 1e-8) {
      tracer.rotationQuaternion = null;
      tracer.rotation = Vector3.Zero();
      tracer.rotate(axis.normalize(), angle);
    }
  }
}
