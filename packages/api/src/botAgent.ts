/**
 * Seeded bot ghosts (§7.5): fill the async ladder pool early, before
 * enough real cheat submissions exist to pair against each other. A bot
 * agent is a pure, deterministic function of `(WorldState, PlayerId,
 * RngState) -> { input, rng }` — same contract shape as a cheat script's
 * per-tick decision, but hand-written rather than user-submitted, and it
 * NEVER reads outside `viewFor`'s honest gate (a bot ghost plays honest by
 * construction; it is the "no cheat" baseline the ladder can always pair
 * against). All randomness flows through the seeded RNG passed in, per
 * sim's determinism contract (§5) — never `Math.random()`.
 */

import type { PlayerId, PlayerInput, RngState, WorldState } from '@flagged/sim';
import { viewFor, nextFloat, SIM_CONSTANTS } from '@flagged/sim';

/** Turn an aim delta into a wrapped yaw within [-pi, pi]. */
function wrapAngle(a: number): number {
  let wrapped = a % (2 * Math.PI);
  if (wrapped > Math.PI) wrapped -= 2 * Math.PI;
  if (wrapped <= -Math.PI) wrapped += 2 * Math.PI;
  return wrapped;
}

/**
 * Produce one bot ghost's input for the current tick. Honest-only: aims at
 * a visible enemy (from `viewFor`, never full `WorldState`) with bounded
 * turn speed (no instant snap), fires opportunistically when roughly
 * on-target, and strafes deterministically based on the RNG stream.
 */
export function botTick(
  state: WorldState,
  playerId: PlayerId,
  rng: RngState
): { readonly input: PlayerInput; readonly rng: RngState } {
  const view = viewFor(state, playerId);
  const self = view.self;
  const target = view.visibleEnemies[0];

  const strafeDraw = nextFloat(rng);
  const strafe = strafeDraw.value > 0.5 ? 1 : -1;
  let nextRng = strafeDraw.rng;

  let yaw = self.yaw;
  let pitch = self.pitch;
  let fire = false;

  if (target) {
    const dx = target.pos.x - self.pos.x;
    const dz = target.pos.z - self.pos.z;
    const desiredYaw = Math.atan2(dx, dz);
    const dy = target.pos.y - self.pos.y;
    const horizDist = Math.sqrt(dx * dx + dz * dz);
    const desiredPitch = Math.atan2(dy, Math.max(0.001, horizDist));

    // Bounded turn rate per tick — an honest bot can't instantly snap.
    const maxTurnPerTick = (90 * Math.PI) / 180 / SIM_CONSTANTS.TICK_RATE_HZ;
    const yawDelta = wrapAngle(desiredYaw - self.yaw);
    yaw = wrapAngle(self.yaw + Math.max(-maxTurnPerTick, Math.min(maxTurnPerTick, yawDelta)));
    const pitchDelta = desiredPitch - self.pitch;
    pitch = self.pitch + Math.max(-maxTurnPerTick, Math.min(maxTurnPerTick, pitchDelta));
    pitch = Math.max(
      -SIM_CONSTANTS.PITCH_LIMIT_RAD,
      Math.min(SIM_CONSTANTS.PITCH_LIMIT_RAD, pitch)
    );

    const onTargetEnough = Math.abs(yawDelta) < (5 * Math.PI) / 180;
    const fireDraw = nextFloat(nextRng);
    nextRng = fireDraw.rng;
    fire = onTargetEnough && fireDraw.value < 0.8;
  }

  const input: PlayerInput = {
    tick: state.tick + 1,
    move: { x: strafe, z: target ? 0 : 1 },
    yaw,
    pitch,
    fire
  };

  return { input, rng: nextRng };
}
