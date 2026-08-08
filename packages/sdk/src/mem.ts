/**
 * Runtime implementation of `mem` (§6.1) — READS that bypass the honest
 * view gate. Bound once per tick to that tick's frozen authoritative
 * `WorldState` snapshot (the Worker host hands the SDK the same snapshot
 * it read off the network, never a locally-simulated one — the SDK never
 * calls `tick()` itself).
 *
 * Every function here is a pure query: it reads `state`, never writes it,
 * and therefore never touches the outgoing `PlayerInput` draft. That is
 * exactly why reads never trip the detector by themselves (§6.1) — the
 * detector only ever sees the input stream, and these functions don't
 * shape it.
 */

import {
  los,
  raycastCapsule,
  SIM_CONSTANTS,
  type PlayerId,
  type PlayerState,
  type Vec3,
  type WorldState
} from '@flagged/sim';
import type { BoneName, EntityRecord, MemApi } from './types.js';

/** All v1 matches are two players on opposing teams; kept for future >2-player modes. */
function teamFor(playerId: PlayerId, order: readonly [PlayerId, PlayerId]): string {
  return order[0] === playerId ? 'A' : 'B';
}

function toEntityRecord(p: PlayerState, order: readonly [PlayerId, PlayerId]): EntityRecord {
  return {
    id: p.id,
    pos: p.pos,
    yaw: p.yaw,
    pitch: p.pitch,
    health: p.health,
    team: teamFor(p.id, order),
    weapon: p.weapon
  };
}

/** Eye-level world point for a player's true `pos` (capsule base + eye height). */
function eyePos(pos: Vec3): Vec3 {
  return { x: pos.x, y: pos.y + SIM_CONSTANTS.EYE_HEIGHT, z: pos.z };
}

/** Unit look direction from yaw/pitch, matching the FPS convention used across `sim`. */
function lookDirection(yaw: number, pitch: number): Vec3 {
  const cosPitch = Math.cos(pitch);
  return {
    x: Math.sin(yaw) * cosPitch,
    y: Math.sin(pitch),
    z: Math.cos(yaw) * cosPitch
  };
}

function subtract(a: Vec3, b: Vec3): Vec3 {
  return { x: a.x - b.x, y: a.y - b.y, z: a.z - b.z };
}

function length(v: Vec3): number {
  return Math.sqrt(v.x * v.x + v.y * v.y + v.z * v.z);
}

function normalize(v: Vec3): Vec3 {
  const len = length(v);
  if (len < 1e-9) return { x: 0, y: 0, z: 1 };
  return { x: v.x / len, y: v.y / len, z: v.z / len };
}

function findPlayer(state: WorldState, id: PlayerId): PlayerState {
  const player = state.players[id];
  if (!player) {
    throw new Error(`mem: no player with id "${id}" in current WorldState`);
  }
  return player;
}

/**
 * Construct a `MemApi` bound to one tick's frozen `state` snapshot. `selfId`
 * disambiguates "your own entity" for callers that need it, though most
 * `mem` functions operate on whatever `EntityRecord`/points they're given.
 */
export function createMemApi(state: WorldState, selfId: PlayerId): MemApi {
  // Fail fast if the running player's own id isn't even in this snapshot —
  // every other read below assumes `state.players`/`state.playerOrder` are
  // well-formed, so surface a clear error immediately rather than a
  // confusing downstream one.
  findPlayer(state, selfId);

  return {
    entities(): readonly EntityRecord[] {
      return state.playerOrder.map((id) => toEntityRecord(findPlayer(state, id), state.playerOrder));
    },

    visible(from: Vec3, target: Vec3): boolean {
      return los(from, target, state.map).clear;
    },

    nearestBone(entity: EntityRecord, bone: BoneName): Vec3 {
      const base = entity.pos;
      if (bone === 'head') {
        return {
          x: base.x,
          y: base.y + SIM_CONSTANTS.PLAYER_CAPSULE_HEIGHT - SIM_CONSTANTS.PLAYER_CAPSULE_RADIUS,
          z: base.z
        };
      }
      // 'body' — capsule center of mass, roughly mid-torso height.
      return { x: base.x, y: base.y + SIM_CONSTANTS.PLAYER_CAPSULE_HEIGHT / 2, z: base.z };
    },

    viewAngle(entity: EntityRecord): { readonly yaw: number; readonly pitch: number } {
      return { yaw: entity.yaw, pitch: entity.pitch };
    },

    leadPoint(target: EntityRecord, projSpeed: number): Vec3 {
      if (!(projSpeed > 0)) {
        throw new Error('mem.leadPoint: projSpeed must be a positive number');
      }
      const shooter = findPlayer(state, selfId);
      const origin = eyePos(shooter.pos);
      const targetPoint = target.pos;
      const relative = subtract(targetPoint, origin);
      const dist = length(relative);

      // Solve for intercept time assuming the target continues at its
      // current velocity and the projectile travels at `projSpeed`. For
      // (near-)instant hitscan, `projSpeed` is large and `t` collapses
      // toward `dist / projSpeed` ≈ 0, so this degrades gracefully to
      // "aim at their current position" — exactly what a hitscan lead
      // point should do.
      const targetPlayer = state.players[target.id];
      const vel = targetPlayer ? targetPlayer.vel : { x: 0, y: 0, z: 0 };
      const t = dist / projSpeed;

      return {
        x: targetPoint.x + vel.x * t,
        y: targetPoint.y + vel.y * t,
        z: targetPoint.z + vel.z * t
      };
    }
  };
}

// Exposed for act.ts / human.ts / tests that need the same geometry helpers
// without re-deriving them (kept internal to the SDK — not part of the
// author-facing MemApi surface, so it doesn't count against the §12 budget).
export const memInternal = { eyePos, lookDirection, normalize, raycastCapsule };
