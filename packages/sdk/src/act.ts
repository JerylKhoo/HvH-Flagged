/**
 * Runtime implementation of `act` (§6.2) — WRITES that modify the running
 * player's OWN input before it is sent to the server this tick. Writes
 * accumulate onto a mutable-for-the-tick draft of the outgoing
 * `PlayerInput`; the Worker host reads the draft back out after
 * `CheatScript.tick()` returns and hands it to the network layer.
 *
 * Hybrid-signal design (§6.2): the human is still mouse-looking every tick,
 * so `getDraft()` at the moment a script runs already carries the human's
 * own organic yaw/pitch for this tick (the Worker host seeds the draft from
 * live input before running the script). `setViewAngle` OVERWRITES that
 * signal outright — the raw, obvious tell. `nudgeAim` BLENDS a synthetic
 * correction onto it by `strength` — the welded-on partial aimbot that is
 * the interesting, launderable primitive. Neither primitive is a cheat by
 * itself; composing them with `human.*` is what produces one (§2).
 */

import { raycastCapsule, raycastWalls, SIM_CONSTANTS, type PlayerInput, type Vec3 } from '@flagged/sim';
import type { ActApi, Humanizer } from './types.js';

/** Recoil-compensation side channel (§6.2's `setRecoilComp`). See note below. */
export interface RecoilDraft {
  /** 0 (no compensation) .. 1 (full compensation). Clamped on write. */
  readonly amount: number;
}

/**
 * `setRecoilComp` has no field on `PlayerInput` (§5 — that shape is fixed
 * by spec and owned by `sim`; `sdk` must not add fields to it). Instead it
 * writes to this separate draft cell, which the Worker host reads back out
 * alongside `PlayerInput` and is responsible for transmitting to the server
 * through whatever channel `client/net.ts` uses for it. This keeps `act.ts`
 * from silently smuggling an extra field into the authoritative input
 * contract.
 */
export interface ActDrafts {
  getInput: () => PlayerInput;
  setInput: (next: PlayerInput) => void;
  getRecoilComp: () => RecoilDraft;
  setRecoilComp: (next: RecoilDraft) => void;
}

function clamp01(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.min(1, Math.max(0, v));
}

function wrapAngle(a: number): number {
  let wrapped = a % (2 * Math.PI);
  if (wrapped > Math.PI) wrapped -= 2 * Math.PI;
  if (wrapped <= -Math.PI) wrapped += 2 * Math.PI;
  return wrapped;
}

function clampPitch(p: number): number {
  return Math.min(SIM_CONSTANTS.PITCH_LIMIT_RAD, Math.max(-SIM_CONSTANTS.PITCH_LIMIT_RAD, p));
}

function eyePos(pos: Vec3): Vec3 {
  return { x: pos.x, y: pos.y + SIM_CONSTANTS.EYE_HEIGHT, z: pos.z };
}

function subtract(a: Vec3, b: Vec3): Vec3 {
  return { x: a.x - b.x, y: a.y - b.y, z: a.z - b.z };
}

/** Convert a world-space direction into yaw/pitch, matching sim's convention (see tick.ts `aimDir`). */
function yawPitchFromDirection(dir: Vec3): { readonly yaw: number; readonly pitch: number } {
  const horizontalLen = Math.sqrt(dir.x * dir.x + dir.z * dir.z);
  const pitch = Math.atan2(dir.y, horizontalLen);
  const yaw = Math.atan2(dir.x, dir.z);
  return { yaw: wrapAngle(yaw), pitch: clampPitch(pitch) };
}

/** Shortest signed angular difference from `a` to `b`, in (-pi, pi]. */
function angleDelta(a: number, b: number): number {
  return wrapAngle(b - a);
}

/**
 * Construct an `ActApi` bound to mutable draft cells for `PlayerInput` and
 * the recoil-comp side channel. The `selfPos` accessor lets `setViewAngle`/
 * `nudgeAim` compute a real look direction from the player's own eye
 * position toward `point`, and `enemyCapsule` (optional) lets
 * `traceHitsEnemy` do a real hitscan-shaped check without asserting a hit
 * result on the server's behalf — it only reports what a shot fired right
 * now, from the current draft's aim, would resolve to.
 */
export function createActApi(
  drafts: ActDrafts,
  selfPos: () => Vec3,
  enemyCapsule: () => { readonly base: Vec3; readonly height: number; readonly radius: number } | null,
  walls: () => readonly { readonly min: Vec3; readonly max: Vec3 }[]
): ActApi {
  function withInput(patch: Partial<PlayerInput>): void {
    drafts.setInput({ ...drafts.getInput(), ...patch });
  }

  function rawYawPitchToward(point: Vec3): { readonly yaw: number; readonly pitch: number } {
    const dir = subtract(point, eyePos(selfPos()));
    return yawPitchFromDirection(dir);
  }

  function applyHumanizer(
    raw: { readonly yaw: number; readonly pitch: number },
    humanizer?: Humanizer
  ): { readonly yaw: number; readonly pitch: number } {
    if (!humanizer) return raw;
    const out = humanizer(raw);
    return { yaw: wrapAngle(out.yaw), pitch: clampPitch(out.pitch) };
  }

  return {
    setViewAngle(point: Vec3, humanizer?: Humanizer): void {
      const raw = rawYawPitchToward(point);
      const laundered = applyHumanizer(raw, humanizer);
      withInput({ yaw: laundered.yaw, pitch: laundered.pitch });
    },

    nudgeAim(point: Vec3, strength: number, humanizer?: Humanizer): void {
      const s = clamp01(strength);
      const current = drafts.getInput();
      const raw = rawYawPitchToward(point);
      const target = applyHumanizer(raw, humanizer);

      // Blend by shortest angular path, not linear interpolation of raw
      // angle values — otherwise a wrap-around (e.g. yaw near +-pi) would
      // blend the long way around the circle. This is the "weld a synthetic
      // correction onto organic mouse-look" primitive (§6.2): at s=0 the
      // human's own live yaw/pitch for this tick passes through untouched;
      // at s=1 it fully snaps to `target`, same as setViewAngle.
      const yaw = wrapAngle(current.yaw + angleDelta(current.yaw, target.yaw) * s);
      const pitch = clampPitch(current.pitch + (target.pitch - current.pitch) * s);
      withInput({ yaw, pitch });
    },

    fire(): void {
      withInput({ fire: true });
    },

    traceHitsEnemy(): boolean {
      const capsule = enemyCapsule();
      if (!capsule) return false;

      const input = drafts.getInput();
      const origin = eyePos(selfPos());
      const dir = {
        x: Math.cos(input.pitch) * Math.sin(input.yaw),
        y: Math.sin(input.pitch),
        z: Math.cos(input.pitch) * Math.cos(input.yaw)
      };

      const capsuleHit = raycastCapsule({ origin, direction: dir }, capsule, SIM_CONSTANTS.RIFLE_RANGE);
      if (!capsuleHit.hit) return false;

      const wallHit = raycastWalls({ origin, direction: dir }, walls(), capsuleHit.distance);
      return !(wallHit.hit && wallHit.distance < capsuleHit.distance);
    },

    setRecoilComp(amount: number): void {
      drafts.setRecoilComp({ amount: clamp01(amount) });
    }
  };
}
