/**
 * The simulation heartbeat (§5). `tick(state, inputs)` is pure: identical
 * `state` + identical `inputs` (in `playerOrder`) always produces an
 * identical `TickResult`, including RNG consumption. `state` is never
 * mutated — `TickResult.nextState` is always a new object.
 *
 * Server calls this once per 1/30s at TICK_RATE_HZ. Server validates and
 * clamps every input field (speed, fire-rate, pitch) before/while applying
 * it — never trust magnitudes coming off the wire (§5).
 *
 * Implemented in Wave 1 (pulled forward into Wave 2a to unblock
 * `ArenaRoom`, which cannot run without a real `tick()`/`viewFor()`; see
 * ARCHITECTURE.md's import-graph note — the server package depends on this
 * one). Wave 1 owners should treat this file as the reference
 * implementation and are free to refine internals as long as the pure
 * `(state, inputs) => TickResult` contract and determinism hold.
 */

import type {
  EnemyView,
  FireEvent,
  HitEvent,
  KillEvent,
  MatchStatus,
  PlayerId,
  PlayerInput,
  PlayerState,
  PlayerView,
  RngState,
  RoundResult,
  SelfView,
  TickEvent,
  Vec3,
  WorldState
} from './state.js';
import { SIM_CONSTANTS } from './state.js';
import { los } from './los.js';
import { canFire, computeSpreadAngle, applySpread, resolveHitscan } from './combat.js';
import { randomSpawnPositions, spawnFacingYaw } from './arena.js';

function clamp(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, v));
}

function wrapAngle(a: number): number {
  // Wrap to (-pi, pi].
  let wrapped = a % (2 * Math.PI);
  if (wrapped > Math.PI) wrapped -= 2 * Math.PI;
  if (wrapped <= -Math.PI) wrapped += 2 * Math.PI;
  return wrapped;
}

function eyePosition(pos: Vec3): Vec3 {
  return { x: pos.x, y: pos.y + SIM_CONSTANTS.EYE_HEIGHT, z: pos.z };
}

function moveSpeedOf(vel: Vec3): number {
  return Math.sqrt(vel.x * vel.x + vel.z * vel.z);
}

/**
 * Sanitize a raw client `PlayerInput` into safe values. This is the
 * server-side validation boundary (§5, §7): never trust magnitudes off the
 * wire. Move intent is clamped to a unit vector (direction only — actual
 * speed is a fixed constant, not client-supplied), yaw is wrapped, pitch is
 * clamped to the sim's pitch limit.
 */
function sanitizeInput(input: PlayerInput): { move: Vec3; yaw: number; pitch: number; fire: boolean; reload: boolean; jump: boolean } {
  const rawX = Number.isFinite(input.move.x) ? input.move.x : 0;
  const rawZ = Number.isFinite(input.move.z) ? input.move.z : 0;
  const mag = Math.sqrt(rawX * rawX + rawZ * rawZ);
  // Clamp to a unit-length intent vector; a client claiming a magnitude >1
  // (a "speed hack" attempt) is normalized back down to 1, never trusted.
  const normalized = mag > 1 ? { x: rawX / mag, z: rawZ / mag } : { x: rawX, z: rawZ };

  const yaw = Number.isFinite(input.yaw) ? wrapAngle(input.yaw) : 0;
  const pitch = Number.isFinite(input.pitch)
    ? clamp(input.pitch, -SIM_CONSTANTS.PITCH_LIMIT_RAD, SIM_CONSTANTS.PITCH_LIMIT_RAD)
    : 0;
  const fire = input.fire === true;
  const reload = input.reload === true;
  const jump = input.jump === true;

  return { move: { x: normalized.x, y: 0, z: normalized.z }, yaw, pitch, fire, reload, jump };
}

/**
 * Ammo state machine (§5 user-confirmed ammo model): starts/completes a
 * manual reload and never trusts the client for anything beyond "reload was
 * requested this tick" — magazine/reserve counts and reload timing are
 * entirely server-computed from `SIM_CONSTANTS`. Pure function of the
 * player's PREVIOUS ammo fields plus this tick's index and reload request;
 * called once per player per tick, independent of fire resolution (a reload
 * completing and a fire attempt can both matter on the same tick — fire
 * resolution below re-reads the freshly-updated `ammoInMag`/`reloadEndTick`
 * off of `updatedPlayers`).
 */
type AmmoFields = Pick<PlayerState, 'ammoInMag' | 'ammoReserve' | 'reloadEndTick'>;

function advanceAmmo(prev: AmmoFields, nextTick: number, reloadRequested: boolean): AmmoFields {
  // IMPORTANT: this function is called with the player's FULL `PlayerState`
  // (a structurally-compatible superset of `AmmoFields`) — every return path
  // below must construct an object containing EXACTLY these three fields,
  // never `prev` itself or an `{ ...prev, ... }` spread. The caller spreads
  // this return value LAST onto a fresh `updatedPlayers[id]` object (after
  // `pos`/`yaw`/`pitch`/`vel` have already been set from this tick's
  // sanitized input) specifically so a fresher ammo write always wins over
  // whatever `pos`/`yaw`/`pitch`/`vel` happened to be on `prev` — returning
  // `prev` wholesale here would silently overwrite this tick's movement/aim
  // with the PREVIOUS tick's, which is exactly the bug this comment now
  // guards against (caught by this task's own regression test).
  const { ammoInMag, ammoReserve, reloadEndTick } = prev;

  // A reload already in progress that has reached its completion tick:
  // refill the magazine from reserve (capped by both the mag size and
  // however much reserve ammo actually exists) and clear the in-progress
  // marker. This takes priority over starting a NEW reload the same tick.
  if (reloadEndTick >= 0 && nextTick >= reloadEndTick) {
    const needed = SIM_CONSTANTS.MAG_SIZE - ammoInMag;
    const drawn = Math.min(needed, ammoReserve);
    return {
      ammoInMag: ammoInMag + drawn,
      ammoReserve: ammoReserve - drawn,
      reloadEndTick: -1
    };
  }

  // A reload already in progress but not yet complete: nothing changes
  // this tick (still counting down), and a repeated reload request while
  // already reloading is simply ignored (never restarts/extends it).
  if (reloadEndTick >= 0) {
    return { ammoInMag, ammoReserve, reloadEndTick };
  }

  // No reload in progress: a fresh request starts one, but only if there's
  // actually something to gain — a full magazine or empty reserve makes the
  // request a no-op rather than an error (§5: "manual reload... an empty
  // magazine blocks firing," not "an invalid reload crashes the round").
  if (reloadRequested && ammoInMag < SIM_CONSTANTS.MAG_SIZE && ammoReserve > 0) {
    return { ammoInMag, ammoReserve, reloadEndTick: nextTick + SIM_CONSTANTS.RELOAD_DURATION_TICKS };
  }

  return { ammoInMag, ammoReserve, reloadEndTick };
}

function aabbOverlapsPoint(
  p: Vec3,
  radius: number,
  wall: { min: Vec3; max: Vec3 }
): boolean {
  // Cheap circle-vs-AABB overlap on the ground plane (x,z) only — good
  // enough for capsule/wall collision resolution at this fidelity.
  const closestX = clamp(p.x, wall.min.x, wall.max.x);
  const closestZ = clamp(p.z, wall.min.z, wall.max.z);
  const dx = p.x - closestX;
  const dz = p.z - closestZ;
  return dx * dx + dz * dz < radius * radius;
}

function resolveMovement(
  pos: Vec3,
  desiredVel: Vec3,
  walls: readonly { min: Vec3; max: Vec3 }[]
): Vec3 {
  const dt = SIM_CONSTANTS.TICK_DT_SECONDS;
  const radius = SIM_CONSTANTS.PLAYER_CAPSULE_RADIUS;

  // Try full move; if it collides, try axis-separated movement so sliding
  // along a wall still works.
  const fullNext = { x: pos.x + desiredVel.x * dt, y: pos.y, z: pos.z + desiredVel.z * dt };
  const collidesFull = walls.some((w) => aabbOverlapsPoint(fullNext, radius, w));
  if (!collidesFull) return fullNext;

  const xOnly = { x: pos.x + desiredVel.x * dt, y: pos.y, z: pos.z };
  const collidesX = walls.some((w) => aabbOverlapsPoint(xOnly, radius, w));

  const zOnly = { x: pos.x, y: pos.y, z: pos.z + desiredVel.z * dt };
  const collidesZ = walls.some((w) => aabbOverlapsPoint(zOnly, radius, w));

  if (!collidesX) return xOnly;
  if (!collidesZ) return zOnly;
  return pos;
}

/**
 * Reset both players to full health/ammo at fresh (random, LOS-clear,
 * own-half) spawn points, threading the RNG forward. Used at the
 * `roundOver` -> `roundBreak` transition (Task #21) so players are ready
 * to play the instant the following `countdown` -> `active` transition
 * unfreezes them — the `roundBreak` freeze covers the client's
 * death/fade presentation, not server-side setup latency.
 */
function respawnPlayers(state: WorldState): { readonly players: Record<PlayerId, PlayerState>; readonly rng: RngState } {
  const { positions, rng: nextRng } = randomSpawnPositions(state.rng, state.map);
  const players: Record<PlayerId, PlayerState> = {};
  state.playerOrder.forEach((id, index) => {
    const prev = state.players[id];
    if (!prev) return;
    const seatIndex = index === 0 ? 0 : 1;
    players[id] = {
      ...prev,
      pos: positions[seatIndex],
      yaw: spawnFacingYaw(seatIndex),
      pitch: 0,
      vel: { x: 0, y: 0, z: 0 },
      health: SIM_CONSTANTS.MAX_HEALTH,
      lastFireTick: -1,
      ammoInMag: SIM_CONSTANTS.MAG_SIZE,
      ammoReserve: SIM_CONSTANTS.RESERVE_AMMO_MAX,
      reloadEndTick: -1
    };
  });
  return { players, rng: nextRng };
}

/**
 * Resolve the transient `roundOver` status (see `MatchStatus`'s docblock)
 * into either `matchOver` (a player just reached
 * `SIM_CONSTANTS.ROUND_WINS_TO_WIN_MATCH`) or `roundBreak` (match
 * continues — respawn both players now so they're ready once the freeze
 * ends). Called as the FIRST thing `tick()` does on a tick whose INCOMING
 * `state.status` is `'roundOver'` — the round-ending transition itself
 * (recording the score/kill/death/history) already happened on the
 * PREVIOUS tick's `active -> roundOver` edge, below.
 */
function resolveRoundOver(
  state: WorldState,
  nextTick: number
): { readonly nextState: WorldState; readonly events: readonly TickEvent[] } {
  const matchWinner = state.playerOrder.find(
    (id) => (state.scores[id] ?? 0) >= SIM_CONSTANTS.ROUND_WINS_TO_WIN_MATCH
  );

  if (matchWinner) {
    const nextState: WorldState = {
      ...state,
      tick: nextTick,
      status: 'matchOver',
      phaseEndTick: -1,
      matchWinner
    };
    return { nextState, events: [] };
  }

  const respawned = respawnPlayers(state);
  const nextState: WorldState = {
    ...state,
    tick: nextTick,
    players: respawned.players,
    rng: respawned.rng,
    status: 'roundBreak',
    phaseEndTick: nextTick + SIM_CONSTANTS.POST_ROUND_BREAK_TICKS
  };
  return { nextState, events: [] };
}

/**
 * A player with no legal move this tick still advances the tick counter
 * and (for the timed freeze phases) its own phase timer, but nothing else
 * changes — no movement, no aim, no fire, no RNG draws. Shared by
 * `warmup`, `countdown`, and `roundBreak` (§21 hard rule: inputs during a
 * freeze period are ignored SERVER-SIDE, not just hidden client-side — this
 * function never reads `inputs` at all).
 */
function advanceFrozenPhase(
  state: WorldState,
  nextTick: number,
  nextStatusIfPhaseEnds: 'active' | 'countdown'
): { readonly nextState: WorldState; readonly events: readonly TickEvent[] } {
  const phaseEnds = state.phaseEndTick >= 0 && nextTick >= state.phaseEndTick;

  if (!phaseEnds) {
    const nextState: WorldState = { ...state, tick: nextTick };
    return { nextState, events: [] };
  }

  if (nextStatusIfPhaseEnds === 'active') {
    // countdown -> active: the round timer starts now.
    const nextState: WorldState = {
      ...state,
      tick: nextTick,
      status: 'active',
      phaseEndTick: nextTick + SIM_CONSTANTS.ROUND_DURATION_TICKS
    };
    return { nextState, events: [] };
  }

  // roundBreak -> countdown: advance to the next round number and start the
  // pre-round freeze. Players were already respawned when `roundBreak` was
  // entered (see `resolveRoundOver`).
  const nextState: WorldState = {
    ...state,
    tick: nextTick,
    status: 'countdown',
    round: state.round + 1,
    phaseEndTick: nextTick + SIM_CONSTANTS.PRE_ROUND_COUNTDOWN_TICKS
  };
  return { nextState, events: [] };
}

/**
 * Advance the simulation by exactly one tick.
 *
 * @param state Current authoritative world state.
 * @param inputs This tick's input from each player, keyed by player id.
 *   A player with no entry is treated as sending no new input (previous
 *   move/aim intent does NOT persist — implementations should treat a
 *   missing entry as zero move intent, unchanged yaw/pitch, fire=false;
 *   this resolution is binding for Wave 1).
 *
 * MULTI-ROUND STATE MACHINE (Task #21, user-confirmed spec — see
 * `MatchStatus`'s docblock for the full lifecycle): `countdown` and
 * `roundBreak` are FROZEN phases — this function ignores `inputs` entirely
 * for them (server-side enforcement, not just a client-side hidden state)
 * and only advances the phase timer. `roundOver` is a transient one-tick
 * status this function resolves into `matchOver` or `roundBreak` as the
 * very first thing it does on the NEXT call. `warmup` and `active` both run
 * the original Wave 1 movement/fire simulation below unchanged (a solo
 * pre-match player can still move/shoot walls, per ArenaRoom.ts's existing
 * contract) — `active` additionally watches the round timer for a
 * draw-by-expiry outcome, and a fresh `warmup` world with no `phaseEndTick`
 * set auto-advances into `countdown` once Pass 3 below runs.
 */
export function tick(
  state: WorldState,
  inputs: Readonly<Partial<Record<PlayerId, PlayerInput>>>
): { readonly nextState: WorldState; readonly events: readonly TickEvent[] } {
  const nextTick = state.tick + 1;

  // `matchOver` is terminal — hold state, advance nothing (a caller that
  // keeps calling tick() past match end gets a stable frozen snapshot, not
  // an error).
  if (state.status === 'matchOver') {
    return { nextState: { ...state, tick: nextTick }, events: [] };
  }

  // `roundOver` resolves on the VERY NEXT tick() call after the round-ending
  // transition (which happens at the bottom of the `active` branch below).
  if (state.status === 'roundOver') {
    return resolveRoundOver(state, nextTick);
  }

  if (state.status === 'countdown') {
    return advanceFrozenPhase(state, nextTick, 'active');
  }

  if (state.status === 'roundBreak') {
    return advanceFrozenPhase(state, nextTick, 'countdown');
  }

  // status === 'warmup' or 'active' below: the original Wave 1 simulation
  // (movement + fire) runs for BOTH — `warmup` behaves exactly as it always
  // has (a lone/pre-match player can move and shoot walls to learn the map;
  // see ArenaRoom.ts's runSimulationStep note on why this was made to run
  // as soon as one player is present), it's only the STATUS LABEL at the
  // bottom of this function that's now 'countdown' instead of 'active' —
  // the caller (ArenaRoom) is the one that actually flips a room out of
  // `warmup` once both seats fill, same as before this task; `tick()` only
  // decides what a first-ever transition OUT of warmup looks like once the
  // caller does. `active` additionally watches the round timer for a
  // draw-by-expiry outcome.
  const events: TickEvent[] = [];
  let rng: RngState = state.rng;

  // Pass 1: sanitize inputs, update yaw/pitch/vel/pos per player.
  const updatedPlayers: Record<PlayerId, PlayerState> = {};
  for (const id of state.playerOrder) {
    const prev = state.players[id];
    if (!prev) continue;

    if (prev.health <= 0) {
      // Dead players hold position; no further movement/aim updates.
      updatedPlayers[id] = prev;
      continue;
    }

    const rawInput = inputs[id];
    const sanitized = rawInput
      ? sanitizeInput(rawInput)
      : { move: { x: 0, y: 0, z: 0 }, yaw: prev.yaw, pitch: prev.pitch, fire: false, reload: false, jump: false };

    // Vertical motion (jump + gravity). Ground plane movement stays in x/z;
    // y is driven entirely by this integration. Deterministic: fixed
    // timestep, no RNG, no wall-clock — same inputs give the same arc.
    //
    // A jump is only accepted while grounded, server-side, so a client
    // spamming `jump: true` cannot fly (§5: never trust the client).
    const onGround = prev.pos.y <= 0 + 1e-6;
    const wantsJump = sanitized.jump && onGround;
    const verticalVel = wantsJump
      ? SIM_CONSTANTS.JUMP_VELOCITY
      : prev.vel.y - SIM_CONSTANTS.GRAVITY * SIM_CONSTANTS.TICK_DT_SECONDS;

    const desiredVel: Vec3 = {
      x: sanitized.move.x * SIM_CONSTANTS.MAX_MOVE_SPEED,
      y: verticalVel,
      z: sanitized.move.z * SIM_CONSTANTS.MAX_MOVE_SPEED
    };

    const horizontalPos = resolveMovement(prev.pos, desiredVel, state.map.walls);
    // Integrate height separately from the x/z wall resolution, then clamp to
    // the floor. v1 has no ceilings or platforms to land on — `y` is either
    // airborne or grounded at 0.
    const rawY = prev.pos.y + verticalVel * SIM_CONSTANTS.TICK_DT_SECONDS;
    const landed = rawY <= 0;
    const nextPos: Vec3 = { x: horizontalPos.x, y: landed ? 0 : rawY, z: horizontalPos.z };
    const ammo = advanceAmmo(prev, nextTick, sanitized.reload);

    updatedPlayers[id] = {
      ...prev,
      pos: nextPos,
      yaw: sanitized.yaw,
      pitch: sanitized.pitch,
      // Zero the stored vertical velocity on landing so the next grounded
      // tick starts from rest rather than accumulating gravity forever.
      vel: landed ? { ...desiredVel, y: 0 } : desiredVel,
      ...ammo
    };
  }

  // Pass 2: resolve fire requests against the post-movement positions.
  for (const id of state.playerOrder) {
    const rawInput = inputs[id];
    if (!rawInput) continue;
    const sanitized = sanitizeInput(rawInput);
    if (!sanitized.fire) continue;

    const shooter = updatedPlayers[id];
    if (!shooter || shooter.health <= 0) continue;
    if (!canFire(shooter, nextTick)) continue;
    // Ammo gate (§5 user-confirmed ammo model): an empty magazine or an
    // in-progress reload blocks firing entirely, server-side — a client
    // that claims to fire with ammoInMag === 0 is simply not believed, same
    // as any other claimed-outcome input (§5 hard rule: never trust
    // magnitudes/claims off the wire).
    if (shooter.ammoInMag <= 0) continue;
    if (shooter.reloadEndTick >= 0) continue;

    const targetId = state.playerOrder.find((pid) => pid !== id);
    const target = targetId ? updatedPlayers[targetId] : undefined;

    const origin = eyePosition(shooter.pos);
    const ticksSinceLastFire =
      shooter.lastFireTick < 0 ? Number.POSITIVE_INFINITY : nextTick - shooter.lastFireTick;
    const spreadAngleRad = computeSpreadAngle({
      ticksSinceLastFire,
      moveSpeed: moveSpeedOf(shooter.vel),
      recoilCompensation: 0
    });

    // Yaw=0, pitch=0 faces +z; yaw rotates toward +x as it increases. This
    // MUST match `Math.atan2(dir.x, dir.z)` in packages/sdk/src/act.ts's
    // `directionToYawPitch` — that's the SDK's (Wave 3a) established
    // yaw-from-target-direction convention, and it's a real cross-package
    // contract: `act.setViewAngle`/`nudgeAim` compute a yaw here that
    // `tick()` must interpret identically, or a cheat's "aim at this
    // point" would silently aim at the wrong point once it reaches the
    // server. Do not change this without updating act.ts's atan2 call to
    // match (and vice versa).
    const aimDir: Vec3 = {
      x: Math.cos(shooter.pitch) * Math.sin(shooter.yaw),
      y: Math.sin(shooter.pitch),
      z: Math.cos(shooter.pitch) * Math.cos(shooter.yaw)
    };

    const spread = applySpread(aimDir, spreadAngleRad, rng);
    rng = spread.rng;

    const fireEvent: FireEvent = {
      kind: 'fire',
      tick: nextTick,
      shooter: id,
      weapon: shooter.weapon,
      origin,
      direction: spread.direction,
      spreadAngleRad
    };
    events.push(fireEvent);

    // Mark lastFireTick and decrement the chambered round regardless of
    // whether a target exists — ammo is spent by firing, not by hitting.
    updatedPlayers[id] = { ...shooter, lastFireTick: nextTick, ammoInMag: shooter.ammoInMag - 1 };

    if (target && targetId) {
      const targetEye = eyePosition(target.pos);
      const losResult = los(origin, targetEye, state.map);
      const targetOccluded = !losResult.clear;

      const hitscan = resolveHitscan({
        origin,
        direction: spread.direction,
        targetCapsule: {
          base: target.pos,
          height: SIM_CONSTANTS.PLAYER_CAPSULE_HEIGHT,
          radius: SIM_CONSTANTS.PLAYER_CAPSULE_RADIUS
        },
        walls: state.map.walls,
        maxRange: SIM_CONSTANTS.RIFLE_RANGE
      });

      const damage = hitscan.didHit ? SIM_CONSTANTS.RIFLE_DAMAGE : 0;
      const distance = Math.sqrt(
        (targetEye.x - origin.x) ** 2 + (targetEye.y - origin.y) ** 2 + (targetEye.z - origin.z) ** 2
      );

      const hitEvent: HitEvent = {
        kind: 'hit',
        tick: nextTick,
        shooter: id,
        target: targetId,
        didHit: hitscan.didHit,
        distance,
        targetOccluded,
        damage
      };
      events.push(hitEvent);

      if (hitscan.didHit && damage > 0) {
        const newHealth = Math.max(0, target.health - damage);
        const currentTarget = updatedPlayers[targetId] ?? target;
        updatedPlayers[targetId] = { ...currentTarget, health: newHealth };

        if (newHealth <= 0 && target.health > 0) {
          const killEvent: KillEvent = { kind: 'kill', tick: nextTick, killer: id, victim: targetId };
          events.push(killEvent);
        }
      }
    }
  }

  // Pass 3: derive round/match status from health changes and the round
  // timer (Task #21 — a round ends on a kill OR on timer expiry). Widened
  // to `MatchStatus` explicitly — at this point TS has narrowed
  // `state.status` to `'warmup' | 'active'` (every other status returned
  // earlier), but this local can be reassigned to `'roundOver'` or
  // `'countdown'` below, neither of which is in that narrowed set.
  let status: MatchStatus = state.status;
  let scores = state.scores;
  let kills = state.kills;
  let deaths = state.deaths;
  let roundHistory = state.roundHistory;
  let phaseEndTick = state.phaseEndTick;

  const killEvent = events.find((e): e is KillEvent => e.kind === 'kill');
  const timerExpired = state.phaseEndTick >= 0 && nextTick >= state.phaseEndTick;

  if (killEvent) {
    // Killer takes the round: round win + kill/death tallied, round history
    // gains an entry with the killer as winner. Reachable even from
    // `warmup` (a lone/pre-match player's shot lands) — that still ends
    // "a round" in the state-machine sense, resolving into `roundOver` like
    // any other kill; ArenaRoom's own match-start gating (`status ===
    // 'active'`, not warmup) is what decides whether that round counted
    // toward a real match, so this is not a behavior regression for the
    // "solo player can shoot walls" contract in ArenaRoom.ts's docblock —
    // there is no second player to kill during solo warmup.
    status = 'roundOver';
    phaseEndTick = -1;
    scores = { ...scores, [killEvent.killer]: (scores[killEvent.killer] ?? 0) + 1 };
    kills = { ...kills, [killEvent.killer]: (kills[killEvent.killer] ?? 0) + 1 };
    deaths = { ...deaths, [killEvent.victim]: (deaths[killEvent.victim] ?? 0) + 1 };
    const result: RoundResult = { round: state.round, winner: killEvent.killer, endTick: nextTick };
    roundHistory = [...roundHistory, result];
  } else if (timerExpired) {
    // Round timer expired with nobody dead: a draw — neither player scores
    // (§21 user-confirmed spec), but the round is still recorded in history.
    // `phaseEndTick` is -1 during `warmup`, so `timerExpired` is never true
    // there — only reachable from `active`.
    status = 'roundOver';
    phaseEndTick = -1;
    const result: RoundResult = { round: state.round, winner: null, endTick: nextTick };
    roundHistory = [...roundHistory, result];
  } else if (state.status === 'warmup') {
    // Both seats have filled and ArenaRoom flipped this room's status to
    // 'warmup'-with-both-players (see ArenaRoom.onJoin) — advance straight
    // into the pre-round countdown rather than directly into 'active' (the
    // old v1 behavior): Task #21's 5-second freeze belongs before EVERY
    // round, including the first.
    status = 'countdown';
    phaseEndTick = nextTick + SIM_CONSTANTS.PRE_ROUND_COUNTDOWN_TICKS;
  }

  const nextState: WorldState = {
    ...state,
    tick: nextTick,
    players: updatedPlayers,
    rng,
    status,
    scores,
    kills,
    deaths,
    roundHistory,
    phaseEndTick
  };

  return { nextState, events };
}

/**
 * Compute the honest, LOS-gated view for one player (§5 "the view gate").
 * Pure function of `state`: own full state (`SelfView`) + only enemies
 * currently in LOS (`visibleEnemies`). This is what the honest client
 * renders from. `mem.*` SDK reads bypass this and read `state` directly —
 * that bypass is the sanctioned premise of cheating.
 */
export function viewFor(state: WorldState, playerId: PlayerId): PlayerView {
  const self: SelfView | undefined = state.players[playerId];
  if (!self) {
    throw new Error(`viewFor: unknown playerId "${playerId}"`);
  }

  const eye = eyePosition(self.pos);
  const visibleEnemies: EnemyView[] = [];

  for (const id of state.playerOrder) {
    if (id === playerId) continue;
    const enemy = state.players[id];
    if (!enemy) continue;

    const enemyEye = eyePosition(enemy.pos);
    const losResult = los(eye, enemyEye, state.map);
    if (losResult.clear) {
      visibleEnemies.push({
        id: enemy.id,
        pos: enemy.pos,
        yaw: enemy.yaw,
        pitch: enemy.pitch,
        health: enemy.health,
        weapon: enemy.weapon
      });
    }
  }

  return {
    tick: state.tick,
    self,
    visibleEnemies,
    map: state.map,
    status: state.status,
    scores: state.scores
  };
}
