/**
 * The default 1v1 arena — shared map geometry + spawn construction (§5).
 *
 * WHY THIS LIVES IN `packages/sim` (not `packages/server`): this geometry
 * used to be private to `packages/server/src/ArenaRoom.ts`
 * (`defaultMapGeometry()`/`spawnPositions()`, both module-private,
 * unexported). That blocked bit-exact replay playback — see
 * `packages/client/src/replayLogic.ts`'s file header, which explicitly
 * documents refusing to fork/duplicate server internals into the client to
 * avoid drifting out of sync. Moving construction here (pure data, no
 * network/DOM/Babylon — same hard rules as the rest of `sim`, §2) means
 * `ArenaRoom` (server), the replay viewer (client), and tests can all build
 * the exact same starting `WorldState` from one shared source of truth.
 *
 * DESIGN (spec: "a basic 1v1 map" with genuine occlusion):
 *  - Symmetric under 180-degree rotation about the origin (point symmetry):
 *    every wall at `(x, z)` has a mirrored wall at `(-x, -z)`, and the two
 *    spawns sit at `(-SPAWN_X, 0)` / `(SPAWN_X, 0)` facing each other. This
 *    is what makes the map fair — neither seat sees different local
 *    geometry.
 *  - Bounded outer walls (a full perimeter) so there is no way to walk off
 *    the playable area.
 *  - A center structure: the original dividing wall pair with a gap at
 *    z in [-GAP_HALF_Z, GAP_HALF_Z] — kept EXACTLY where it was
 *    (`x` in [-0.5, 0.5]) because `packages/server/test/ArenaRoom.test.ts`'s
 *    critical LOS-gate test hard-codes this exact chokepoint geometry and
 *    the exact spawn coordinates to deterministically force/clear
 *    occlusion. Changing either would break that test's premise, not just
 *    its assertions.
 *  - Symmetric cover blocks flanking the center structure, so there are
 *    real sightline breaks away from the single center gap too (the
 *    detector's `aim_onset_while_occluded` feature and the wallhack/ESP
 *    premise both need genuine occlusion to exist in more than one place,
 *    per the build spec).
 *  - Two flanking lanes (the open space between the outer walls and the
 *    cover blocks on either side of the center structure) so there is more
 *    than one route between spawns.
 *  - Axis-aligned boxes (AABBs) only, per spec §5 — no other geometry
 *    primitive is used anywhere in this module.
 */

import type { AABB, MapGeometry, RngState, Vec3 } from './state.js';
import { SIM_CONSTANTS } from './state.js';
import { nextFloat } from './rng.js';
import { los } from './los.js';

/** Half-extent of the arena along x (outer walls sit at +/- this). */
const ARENA_HALF_X = 14;
/** Half-extent of the arena along z (outer walls sit at +/- this). */
const ARENA_HALF_Z = 10;
/** Wall thickness/height shared by every AABB in this arena, for a consistent silhouette. */
const WALL_THICKNESS = 0.5;
/**
 * Wall height. Raised from 4 after a playtest reported the arena "looked
 * empty": with a 1.6m eye height, a 4m wall 20m away subtends only ~7° above
 * eye level, so against a ~45° vertical FOV roughly the top half of the
 * screen was empty backdrop. At 9m the perimeter fills the view and the space
 * reads as an enclosed arena.
 *
 * This is authoritative geometry — it changes LOS and hitscan, not just
 * rendering. Taller walls only ever ADD occlusion (nothing that blocked
 * sight before stops blocking it), so the view-gate guarantee is preserved.
 */
const WALL_HEIGHT = 9;

/**
 * Exported so render-only scenery (e.g. the client's ceiling cap) can sit
 * flush with the arena instead of hardcoding a height that silently drifts
 * from this one.
 */
export const ARENA_WALL_HEIGHT = WALL_HEIGHT;

/** Distance of each spawn from the origin along x — players face each other along +/-x. */
const SPAWN_X = 6;

/** Half-width of the gap in the center dividing wall (z in [-GAP_HALF_Z, GAP_HALF_Z] is open). Kept identical to the original geometry — see file header. */
const GAP_HALF_Z = 1.5;

function wall(min: Vec3, max: Vec3): AABB {
  return { min, max };
}

/**
 * The center structure: a dividing wall along x in [-0.5, 0.5], solid
 * everywhere except a gap at z in [-GAP_HALF_Z, GAP_HALF_Z]. This exact
 * shape (coordinates, not just topology) is a binding contract with
 * `ArenaRoom.test.ts` — see this file's header.
 */
function centerStructureWalls(): AABB[] {
  return [
    wall({ x: -0.5, y: 0, z: -ARENA_HALF_Z }, { x: 0.5, y: WALL_HEIGHT, z: -GAP_HALF_Z }),
    wall({ x: -0.5, y: 0, z: GAP_HALF_Z }, { x: 0.5, y: WALL_HEIGHT, z: ARENA_HALF_Z })
  ];
}

/** Full rectangular perimeter — bounded outer walls so the arena has a hard edge. */
function perimeterWalls(): AABB[] {
  return [
    // North / south (along x, at the +/- z edges).
    wall(
      { x: -ARENA_HALF_X, y: 0, z: -ARENA_HALF_Z - WALL_THICKNESS },
      { x: ARENA_HALF_X, y: WALL_HEIGHT, z: -ARENA_HALF_Z }
    ),
    wall(
      { x: -ARENA_HALF_X, y: 0, z: ARENA_HALF_Z },
      { x: ARENA_HALF_X, y: WALL_HEIGHT, z: ARENA_HALF_Z + WALL_THICKNESS }
    ),
    // East / west (along z, at the +/- x edges).
    wall(
      { x: -ARENA_HALF_X - WALL_THICKNESS, y: 0, z: -ARENA_HALF_Z - WALL_THICKNESS },
      { x: -ARENA_HALF_X, y: WALL_HEIGHT, z: ARENA_HALF_Z + WALL_THICKNESS }
    ),
    wall(
      { x: ARENA_HALF_X, y: 0, z: -ARENA_HALF_Z - WALL_THICKNESS },
      { x: ARENA_HALF_X + WALL_THICKNESS, y: WALL_HEIGHT, z: ARENA_HALF_Z + WALL_THICKNESS }
    )
  ];
}

/**
 * Symmetric cover blocks: one pair flanking the center structure on each
 * side of the map, positioned so each breaks the direct spawn-to-spawn
 * sightline along a path OTHER than the center gap (the flanking lanes run
 * between these blocks and the outer walls). Mirrored point-symmetrically
 * about the origin — a block at (x, z) has a twin at (-x, -z) — so both
 * spawns face an identical local layout.
 */
function coverBlocks(): AABB[] {
  const halfW = 1;
  const halfD = 1.5;
  const positions: readonly Vec3[] = [
    { x: -3.5, y: 0, z: -4.5 },
    { x: 3.5, y: 0, z: 4.5 }
  ];
  return positions.map((center) =>
    wall(
      { x: center.x - halfW, y: 0, z: center.z - halfD },
      { x: center.x + halfW, y: WALL_HEIGHT, z: center.z + halfD }
    )
  );
}

/**
 * A second, smaller pair of cover blocks near each spawn — gives the
 * defender something to duck behind immediately rather than being caught
 * fully in the open the instant a match starts. Also point-symmetric.
 */
function spawnCoverBlocks(): AABB[] {
  const halfW = 0.8;
  const halfD = 0.8;
  const positions: readonly Vec3[] = [
    { x: -8.5, y: 0, z: 2.5 },
    { x: 8.5, y: 0, z: -2.5 }
  ];
  return positions.map((center) =>
    wall(
      { x: center.x - halfW, y: 0, z: center.z - halfD },
      { x: center.x + halfW, y: WALL_HEIGHT, z: center.z + halfD }
    )
  );
}

/** Full default arena map geometry: perimeter + center structure + cover, all AABBs. */
export function defaultMapGeometry(): MapGeometry {
  const walls: AABB[] = [
    ...perimeterWalls(),
    ...centerStructureWalls(),
    ...coverBlocks(),
    ...spawnCoverBlocks()
  ];
  return { walls };
}

/**
 * The two spawn points, facing each other along the x axis. Player one
 * spawns at -SPAWN_X facing +x (yaw 0 in `tick.ts`'s convention: yaw=0
 * faces +z... see `spawnFacingYaw` below for the exact per-seat yaw, kept
 * identical to the original `ArenaRoom.ts` behavior so match start "feel"
 * doesn't change, only the surrounding geometry does).
 */
export function spawnPositions(): readonly [Vec3, Vec3] {
  return [
    { x: -SPAWN_X, y: 0, z: 0 },
    { x: SPAWN_X, y: 0, z: 0 }
  ];
}

/** Facing yaw (radians) for spawn seat index 0 or 1 — seat 0 faces seat 1 and vice versa. */
export function spawnFacingYaw(seatIndex: 0 | 1): number {
  return seatIndex === 0 ? 0 : Math.PI;
}

/**
 * Circle-vs-AABB overlap on the ground plane (x,z) — mirrors `tick.ts`'s
 * private `aabbOverlapsPoint`, duplicated here (not imported — `tick.ts`
 * doesn't export it, and this is cheap ground-plane math, not simulation
 * logic) so a random spawn candidate can be rejected for landing inside a
 * wall before it's ever used.
 */
function overlapsWall(p: Vec3, radius: number, wall: AABB): boolean {
  const closestX = Math.min(Math.max(p.x, wall.min.x), wall.max.x);
  const closestZ = Math.min(Math.max(p.z, wall.min.z), wall.max.z);
  const dx = p.x - closestX;
  const dz = p.z - closestZ;
  return dx * dx + dz * dz < radius * radius;
}

function overlapsAnyWall(p: Vec3, radius: number, walls: readonly AABB[]): boolean {
  return walls.some((w) => overlapsWall(p, radius, w));
}

/**
 * Draw one candidate spawn point uniformly within `side`'s half of the
 * arena (x < 0 for `'negative'`, x > 0 for `'positive'`), inset from the
 * outer bounds by `SPAWN_WALL_MARGIN` + the player capsule radius so a
 * candidate can never land flush against a wall. Threads the RNG state
 * forward — never mutates, never reads `Math.random()` (§5 hard rule: ALL
 * randomness through the seeded RNG carried in `WorldState`).
 */
function drawSpawnCandidate(
  side: 'negative' | 'positive',
  rng: RngState
): { readonly point: Vec3; readonly rng: RngState } {
  const margin = SIM_CONSTANTS.SPAWN_WALL_MARGIN + SIM_CONSTANTS.PLAYER_CAPSULE_RADIUS;
  const xMin = side === 'negative' ? -ARENA_HALF_X + margin : margin;
  const xMax = side === 'negative' ? -margin : ARENA_HALF_X - margin;
  const zMin = -ARENA_HALF_Z + margin;
  const zMax = ARENA_HALF_Z - margin;

  const drawX = nextFloat(rng);
  const drawZ = nextFloat(drawX.rng);

  const x = xMin + drawX.value * (xMax - xMin);
  const z = zMin + drawZ.value * (zMax - zMin);

  return { point: { x, y: 0, z }, rng: drawZ.rng };
}

/**
 * Random-spawn selection for a round restart (Task #21, user-confirmed
 * spec): each player spawns randomly within their OWN half of the arena
 * (seat 0 gets x<0, seat 1 gets x>0 — matching `spawnPositions()`'s /
 * `spawnFacingYaw()`'s existing convention) and the two spawns are
 * rerolled together until neither player has direct line of sight of the
 * other, validated via the SAME `los()` function that powers the view gate
 * (§5) — so "no mutual LOS at spawn" is defined identically everywhere in
 * this codebase, not by a bespoke spawn-only geometry check.
 *
 * DETERMINISM (hard rule): every draw goes through the seeded RNG passed
 * in, threaded forward and returned — never `Math.random()`, never
 * `Date.now()`. The same `(rng, map)` pair always produces the same spawn
 * pair, which is what makes this reproducible from a match seed for both
 * the replay system and the headless async ladder.
 *
 * A candidate pair that fails a wall-overlap or LOS check is rerolled (both
 * points redrawn together, up to `SPAWN_REROLL_MAX_ATTEMPTS` times) rather
 * than adjusted in place — this keeps the search trivially reproducible
 * (same RNG draws every time for a given seed) at the cost of occasionally
 * discarding an otherwise-fine point on one side because the other side
 * failed. If every attempt is exhausted (a pathological map with too little
 * space to avoid LOS), the LAST drawn candidate pair is used regardless —
 * `tick()` must never hang or throw on a bad map; a same-map, same-seed
 * caller always gets the same fallback too.
 */
export function randomSpawnPositions(
  rng: RngState,
  map: MapGeometry
): { readonly positions: readonly [Vec3, Vec3]; readonly rng: RngState } {
  let currentRng = rng;
  let candidateA: Vec3 = spawnPositions()[0];
  let candidateB: Vec3 = spawnPositions()[1];

  for (let attempt = 0; attempt < SIM_CONSTANTS.SPAWN_REROLL_MAX_ATTEMPTS; attempt++) {
    const drawA = drawSpawnCandidate('negative', currentRng);
    const drawB = drawSpawnCandidate('positive', drawA.rng);
    currentRng = drawB.rng;
    candidateA = drawA.point;
    candidateB = drawB.point;

    if (overlapsAnyWall(candidateA, SIM_CONSTANTS.PLAYER_CAPSULE_RADIUS, map.walls)) continue;
    if (overlapsAnyWall(candidateB, SIM_CONSTANTS.PLAYER_CAPSULE_RADIUS, map.walls)) continue;

    const eyeA: Vec3 = { x: candidateA.x, y: SIM_CONSTANTS.EYE_HEIGHT, z: candidateA.z };
    const eyeB: Vec3 = { x: candidateB.x, y: SIM_CONSTANTS.EYE_HEIGHT, z: candidateB.z };
    const mutuallyVisible = los(eyeA, eyeB, map).clear;
    if (!mutuallyVisible) {
      return { positions: [candidateA, candidateB], rng: currentRng };
    }
  }

  // Exhausted every attempt — use the last-drawn candidate pair anyway
  // (deterministic fallback, see docblock above).
  return { positions: [candidateA, candidateB], rng: currentRng };
}
