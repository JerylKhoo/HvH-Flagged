/**
 * The "organic" input draft a submitted cheat script's `act.*` writes
 * blend onto (Task #16). Mirrors `CheatWorker.ts`'s `organicInput` field:
 * on the browser side that's the human's own live mouse-look/WASD input
 * for the tick; headless on the server there is no human, so this
 * produces the same bounded-turn-rate, imperfect-aim baseline
 * `botAgent.ts`'s `botTick` uses for the honest-ghost case — reused here
 * as "what an honest human would roughly be doing before any cheat write
 * touches it," not as a competing agent implementation.
 *
 * Deliberately NOT a re-export of `botTick` itself: `botTick` returns a
 * complete decision (including whether to fire) for an HONEST agent, while
 * this only needs the aim/move baseline a cheat's `nudgeAim`/`setViewAngle`
 * partially or fully overrides — keeping them separate means a change to
 * one doesn't silently change the other's contract.
 */

import { viewFor, nextFloat, SIM_CONSTANTS, type PlayerId, type PlayerInput, type RngState, type WorldState } from '@flagged/sim';

function wrapAngle(a: number): number {
  let wrapped = a % (2 * Math.PI);
  if (wrapped > Math.PI) wrapped -= 2 * Math.PI;
  if (wrapped <= -Math.PI) wrapped += 2 * Math.PI;
  return wrapped;
}

/**
 * Produce a bounded-turn-rate, honest-looking baseline input for
 * `playerId` this tick — the pre-cheat "organic" signal. Never fires on
 * its own (firing is left entirely to the script's `act.fire()`/
 * `act.traceHitsEnemy()` composition, since deciding whether to shoot is
 * squarely the cheat's job, not the baseline's).
 */
export function buildOrganicInput(
  state: WorldState,
  playerId: PlayerId,
  rng: RngState
): { readonly input: PlayerInput; readonly rng: RngState } {
  const view = viewFor(state, playerId);
  const self = view.self;
  const target = view.visibleEnemies[0];

  const strafeDraw = nextFloat(rng);
  const strafe = strafeDraw.value > 0.5 ? 1 : -1;
  const nextRng = strafeDraw.rng;

  let yaw = self.yaw;
  let pitch = self.pitch;

  if (target) {
    const dx = target.pos.x - self.pos.x;
    const dz = target.pos.z - self.pos.z;
    const desiredYaw = Math.atan2(dx, dz);
    const dy = target.pos.y - self.pos.y;
    const horizDist = Math.sqrt(dx * dx + dz * dz);
    const desiredPitch = Math.atan2(dy, Math.max(0.001, horizDist));

    const maxTurnPerTick = (90 * Math.PI) / 180 / SIM_CONSTANTS.TICK_RATE_HZ;
    const yawDelta = wrapAngle(desiredYaw - self.yaw);
    yaw = wrapAngle(self.yaw + Math.max(-maxTurnPerTick, Math.min(maxTurnPerTick, yawDelta)));
    const pitchDelta = desiredPitch - self.pitch;
    pitch = self.pitch + Math.max(-maxTurnPerTick, Math.min(maxTurnPerTick, pitchDelta));
    pitch = Math.max(-SIM_CONSTANTS.PITCH_LIMIT_RAD, Math.min(SIM_CONSTANTS.PITCH_LIMIT_RAD, pitch));
  }

  const input: PlayerInput = {
    tick: state.tick + 1,
    move: { x: strafe, z: target ? 0 : 1 },
    yaw,
    pitch,
    fire: false
  };

  return { input, rng: nextRng };
}
