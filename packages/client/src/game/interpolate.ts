/**
 * Pure render-interpolation math (§7): "clients render, interpolating
 * between the last two server states (render 60fps over 30Hz sim)."
 *
 * Deliberately has ZERO Babylon/DOM dependency so it is unit-testable
 * headlessly (see `interpolate.test.ts`) and reusable by both
 * `Renderer.ts` (mesh sync) and any camera rig that wants smooth eye
 * motion. Camera-agnostic by construction — nothing here references a
 * camera (§2).
 */

import type { PlayerId, PlayerState, Vec3, WorldState } from '@flagged/sim';
import { SIM_CONSTANTS } from '@flagged/sim';

/** Linear interpolation between two scalars. */
export function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

/** Component-wise linear interpolation between two points/vectors. */
export function lerpVec3(a: Vec3, b: Vec3, t: number): Vec3 {
  return {
    x: lerp(a.x, b.x, t),
    y: lerp(a.y, b.y, t),
    z: lerp(a.z, b.z, t)
  };
}

/**
 * Shortest-path angular interpolation (radians), correctly wrapping across
 * the +-pi boundary so a player looking near +-pi doesn't visibly spin the
 * long way around during interpolation.
 */
export function lerpAngle(a: number, b: number, t: number): number {
  const twoPi = Math.PI * 2;
  let diff = (b - a) % twoPi;
  if (diff > Math.PI) diff -= twoPi;
  if (diff < -Math.PI) diff += twoPi;
  return a + diff * t;
}

/** A dated snapshot of authoritative world state, as received from the network. */
export interface StateSnapshot {
  /** Local `performance.now()`-style timestamp (ms) when this snapshot arrived. */
  readonly receivedAtMs: number;
  readonly state: WorldState;
}

/**
 * Ring buffer of the last two received snapshots, used to interpolate
 * render state between server ticks. Immutable: every mutator returns a
 * new `SnapshotBuffer` rather than mutating in place.
 */
export interface SnapshotBuffer {
  readonly previous: StateSnapshot | null;
  readonly latest: StateSnapshot | null;
}

export const EMPTY_SNAPSHOT_BUFFER: SnapshotBuffer = { previous: null, latest: null };

/** Push a newly-received state snapshot, sliding the buffer window forward by one. */
export function pushSnapshot(buffer: SnapshotBuffer, snapshot: StateSnapshot): SnapshotBuffer {
  return { previous: buffer.latest, latest: snapshot };
}

/**
 * How far (ms) render time trails the latest snapshot before interpolating,
 * so there is always a second snapshot to interpolate toward instead of
 * extrapolating past the newest known state. One sim tick's worth of
 * buffering is the standard choice.
 */
export const INTERP_DELAY_MS = SIM_CONSTANTS.TICK_DT_SECONDS * 1000;

/**
 * Compute the interpolated `t` (0..1, clamped) between `previous` and
 * `latest` for a given render time. Extracted as its own pure function so
 * the exact clamping behavior is independently testable.
 */
export function computeInterpFactor(
  previous: StateSnapshot,
  latest: StateSnapshot,
  renderAtMs: number
): number {
  const span = latest.receivedAtMs - previous.receivedAtMs;
  if (span <= 0) return 1;
  const elapsed = renderAtMs - INTERP_DELAY_MS - previous.receivedAtMs;
  return Math.min(1, Math.max(0, elapsed / span));
}

/** Interpolated pose for one player, enough for `Renderer.ts` to place a mesh. */
export interface InterpolatedPlayerPose {
  readonly id: PlayerId;
  readonly pos: Vec3;
  readonly yaw: number;
  readonly pitch: number;
  readonly health: number;
}

function interpolatePlayer(a: PlayerState, b: PlayerState, t: number): InterpolatedPlayerPose {
  return {
    id: b.id,
    pos: lerpVec3(a.pos, b.pos, t),
    yaw: lerpAngle(a.yaw, b.yaw, t),
    pitch: lerp(a.pitch, b.pitch, t),
    // Health is a step value server-side (damage lands on exact ticks) — interpolating it
    // would show a fake "bleeding out" animation the server never produced. Always render
    // the latest known health, never a blend.
    health: b.health
  };
}

/**
 * Compute the full interpolated set of player poses to render at
 * `renderAtMs`. Returns `null` if there isn't yet a `previous` snapshot to
 * interpolate from (e.g. the first tick or two after connecting) — callers
 * should fall back to rendering `latest` verbatim (or nothing) in that case.
 */
export function interpolateWorldState(
  buffer: SnapshotBuffer,
  renderAtMs: number
): readonly InterpolatedPlayerPose[] | null {
  const { previous, latest } = buffer;
  if (!latest) return null;
  if (!previous) {
    // Only one snapshot known yet — render it verbatim (t = 1, i.e. "b").
    return Object.values(latest.state.players).map((p) => interpolatePlayer(p, p, 1));
  }

  const t = computeInterpFactor(previous, latest, renderAtMs);
  const prevPlayers = previous.state.players;
  const latestPlayers = latest.state.players;

  return latest.state.playerOrder
    .map((id) => {
      const b = latestPlayers[id];
      if (!b) return null;
      const a = prevPlayers[id] ?? b;
      return interpolatePlayer(a, b, t);
    })
    .filter((pose): pose is InterpolatedPlayerPose => pose !== null);
}
