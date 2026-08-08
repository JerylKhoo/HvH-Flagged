/**
 * `TickRecord` — the TypeScript analogue of
 * `packages/detector-train/tick_record.py`'s `TickRecord` dataclass. One
 * record per tick per player, holding exactly the fields
 * `features.ts` needs (mirrors `features.py`'s field usage 1:1).
 *
 * Built from the authoritative `WorldState` (`@flagged/sim`) each tick via
 * `buildTickRecord`, NOT from `TickEvent`s alone — most ticks carry no
 * `FireEvent`/`HitEvent` (a player isn't shooting every tick), but angular
 * velocity, occlusion-onset, and frac-ticks-moving features all need every
 * tick's yaw/pitch/position/visibility regardless of whether a shot was
 * fired. See the note in `ArenaRoom.ts`'s docblock on why the tick listener
 * now passes the full post-tick `WorldState`.
 */

import { los, SIM_CONSTANTS, type FireEvent, type HitEvent, type PlayerId, type TickEvent, type WorldState } from '@flagged/sim';

export interface TickRecord {
  readonly tick: number;
  readonly yaw: number;
  readonly pitch: number;
  readonly posX: number;
  readonly posZ: number;
  readonly enemyYaw: number;
  readonly enemyPitch: number;
  readonly enemyPosX: number;
  readonly enemyPosZ: number;
  readonly enemyVisible: boolean;
  readonly moveSpeed: number;
  readonly fired: boolean;
  readonly didHit: boolean;
  readonly distanceToEnemy: number;
  readonly targetOccluded: boolean;
}

function moveSpeedOf(vel: { readonly x: number; readonly z: number }): number {
  return Math.sqrt(vel.x * vel.x + vel.z * vel.z);
}

/**
 * Build one player's `TickRecord` for the tick that just resolved, from the
 * authoritative post-tick `WorldState` plus that tick's `TickEvent[]`
 * (used only to pick up this player's own `FireEvent`/`HitEvent`, if any —
 * everything else comes from `world` directly).
 *
 * Returns `null` if `playerId` (or its sole opponent, for 1v1) is not
 * present in `world.players` — e.g. before both seats are filled.
 */
export function buildTickRecord(
  world: WorldState,
  playerId: PlayerId,
  events: readonly TickEvent[]
): TickRecord | null {
  const self = world.players[playerId];
  if (!self) return null;

  const enemyId = world.playerOrder.find((id) => id !== playerId);
  const enemy = enemyId ? world.players[enemyId] : undefined;
  if (!enemy) return null;

  const eye = { x: self.pos.x, y: self.pos.y + SIM_CONSTANTS.EYE_HEIGHT, z: self.pos.z };
  const enemyEye = { x: enemy.pos.x, y: enemy.pos.y + SIM_CONSTANTS.EYE_HEIGHT, z: enemy.pos.z };
  const enemyVisible = los(eye, enemyEye, world.map).clear;

  const ownFire = events.find(
    (e): e is FireEvent => e.kind === 'fire' && e.shooter === playerId
  );
  const ownHit = events.find(
    (e): e is HitEvent => e.kind === 'hit' && e.shooter === playerId && e.target === enemyId
  );

  return {
    tick: world.tick,
    yaw: self.yaw,
    pitch: self.pitch,
    posX: self.pos.x,
    posZ: self.pos.z,
    enemyYaw: enemy.yaw,
    enemyPitch: enemy.pitch,
    enemyPosX: enemy.pos.x,
    enemyPosZ: enemy.pos.z,
    enemyVisible,
    moveSpeed: moveSpeedOf(self.vel),
    fired: ownFire !== undefined,
    didHit: ownHit?.didHit ?? false,
    distanceToEnemy: ownHit?.distance ?? Math.hypot(eye.x - enemyEye.x, eye.y - enemyEye.y, eye.z - enemyEye.z),
    targetOccluded: ownHit?.targetOccluded ?? !enemyVisible
  };
}
