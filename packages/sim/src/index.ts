/**
 * Public entry point for `@flagged/sim`. Every consumer (sdk, server,
 * client, api) imports from here rather than reaching into individual
 * files, so this barrel is the actual integration surface.
 */

export type {
  Vec3,
  AABB,
  PlayerInput,
  PlayerId,
  WeaponId,
  PlayerState,
  MapGeometry,
  RngState,
  MatchStatus,
  ScoreState,
  RoundResult,
  WorldState,
  EnemyView,
  SelfView,
  PlayerView,
  FireEvent,
  HitEvent,
  KillEvent,
  TickEvent,
  TickResult,
  LosResult,
  RaycastHit,
  Capsule,
  Ray,
  SimConstants
} from './state.js';

export { SIM_CONSTANTS } from './state.js';

export { tick, viewFor } from './tick.js';
export { raycastAABB, raycastCapsule, raycastWalls } from './raycast.js';
export { los } from './los.js';
export { computeSpreadAngle, applySpread, resolveHitscan, canFire } from './combat.js';
export { createRng, nextFloat } from './rng.js';
export {
  defaultMapGeometry,
  spawnPositions,
  spawnFacingYaw,
  randomSpawnPositions,
  ARENA_WALL_HEIGHT
} from './arena.js';
