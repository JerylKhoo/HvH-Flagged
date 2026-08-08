/**
 * Camera-switch state for the replay viewer (Task #25, spec §2's flagship
 * architectural claim): which of the three swappable views — player 1
 * FPS, player 2 FPS, or a free spectator — is active, and what
 * `localPlayerId`/`PlayerView` `Renderer.ts` should be fed for each choice.
 *
 * Kept as pure logic (no React, no Babylon) so the actual "which camera
 * rig to instantiate" decision is unit-testable without a browser — same
 * discipline as `matchLogic.ts`/`replayLogic.ts`. `ReplayPlayback.tsx` is
 * the only consumer: it owns the actual `CameraRig` instantiation (the one
 * place a concrete camera is chosen, mirroring `GameView.tsx`'s
 * `createCameraRig` seam, §2) and calls into this module purely for "given
 * this choice and this WorldState, what view/localPlayerId does the
 * renderer need this frame."
 */

import { SIM_CONSTANTS, viewFor, type PlayerId, type PlayerView, type WorldState } from '@flagged/sim';
import { spectatorView } from './replayLogic.js';
import type { HudReading } from './hud/hudLogic.js';

/** The three swappable views the task brief requires (§2, §9). */
export type ReplayCameraChoice = 'player1-fps' | 'player2-fps' | 'spectator';

/** Human-readable label for UI controls (camera-switch buttons). */
export function cameraChoiceLabel(choice: ReplayCameraChoice, playerOrder: readonly [PlayerId, PlayerId]): string {
  switch (choice) {
    case 'player1-fps':
      return `${playerOrder[0]} (first-person)`;
    case 'player2-fps':
      return `${playerOrder[1]} (first-person)`;
    case 'spectator':
      return 'Free spectator';
    default: {
      const exhaustive: never = choice;
      throw new Error(`Unknown camera choice: ${JSON.stringify(exhaustive)}`);
    }
  }
}

/** All three choices, in the stable order the UI renders switch buttons — kept as one source of truth so a test can assert nothing was forgotten. */
export const REPLAY_CAMERA_CHOICES: readonly ReplayCameraChoice[] = ['player1-fps', 'player2-fps', 'spectator'];

/**
 * Which player id `Renderer.setLocalPlayerId` should be told about for a
 * given choice. For an FPS choice this is literally that player (their own
 * mesh renders unconditionally, exactly like a live match — see
 * `Renderer.ts`'s "HONESTY CONTRACT" docblock). For the spectator choice,
 * this is an arbitrary anchor (player 1) purely so `Renderer`'s existing
 * "local mesh always renders, enemy meshes render only from
 * `view.visibleEnemies`" split has SOMEWHERE to anchor — `spectatorView`
 * (`replayLogic.ts`) is what actually makes the OTHER player visible too,
 * unconditionally, so in practice both players render regardless of which
 * one is nominally "local" here.
 */
export function localPlayerIdFor(choice: ReplayCameraChoice, playerOrder: readonly [PlayerId, PlayerId]): PlayerId {
  switch (choice) {
    case 'player1-fps':
      return playerOrder[0];
    case 'player2-fps':
      return playerOrder[1];
    case 'spectator':
      return playerOrder[0];
    default: {
      const exhaustive: never = choice;
      throw new Error(`Unknown camera choice: ${JSON.stringify(exhaustive)}`);
    }
  }
}

/**
 * The `PlayerView` `Renderer.update()` should render enemies from THIS
 * frame, for the active camera choice.
 *
 * - `player1-fps`/`player2-fps`: `viewFor(state, thatPlayerId)` — the EXACT
 *   same LOS-gated view a live honest client would have seen. This is
 *   deliberate: watching the match from a player's own first-person view
 *   should show only what that player could actually see, wallhacks and
 *   all (i.e. an occluded enemy stays hidden even during replay — a
 *   first-person replay view is not automatically an ESP view).
 * - `spectator`: `spectatorView(state, anchorId)` — full visibility,
 *   regardless of LOS (§9: "the match is over... full visibility is
 *   legitimate here — that is the point of a spectator view"). This is the
 *   ONLY code path in this module that bypasses LOS, and it only ever runs
 *   against a client-reconstructed replay `WorldState` — never the live
 *   `viewFor`/`ArenaRoom` path, which this function does not touch at all.
 */
export function viewForCameraChoice(state: WorldState, choice: ReplayCameraChoice, playerOrder: readonly [PlayerId, PlayerId]): PlayerView {
  switch (choice) {
    case 'player1-fps':
      return viewFor(state, playerOrder[0]);
    case 'player2-fps':
      return viewFor(state, playerOrder[1]);
    case 'spectator':
      return spectatorView(state, localPlayerIdFor(choice, playerOrder));
    default: {
      const exhaustive: never = choice;
      throw new Error(`Unknown camera choice: ${JSON.stringify(exhaustive)}`);
    }
  }
}

/**
 * The in-game HUD (health/weapon/ammo, `hud/Hud.tsx`) reads ONLY the local
 * player's own state — never an opponent's (see `hudLogic.ts`'s file
 * header). For a first-person replay choice that "local player" is exactly
 * whichever player's view is being watched, so the SAME HUD component can
 * show that player's health/ammo during replay (Task #31: the replay viewer
 * previously mounted no HUD at all — "no hud, no hp" from the bug report).
 *
 * Returns `null` for the `spectator` choice: a free spectator is not
 * anchored to either player (see `localPlayerIdFor`'s docblock — it picks
 * an arbitrary anchor purely for mesh-visibility bookkeeping), so there is
 * no single "your own health" to show; the HUD stays hidden exactly like
 * `Hud.tsx` already does for a `null` reading.
 *
 * `suspicion`/`flagged` are always `0`/`false` — a finished replay has no
 * live detector run attached to it (the match already happened and was
 * scored once), so there is nothing honest to show in that slot.
 */
export function hudReadingForCameraChoice(state: WorldState, choice: ReplayCameraChoice, playerOrder: readonly [PlayerId, PlayerId]): HudReading | null {
  if (choice === 'spectator') return null;

  const playerId = localPlayerIdFor(choice, playerOrder);
  const self = state.players[playerId];
  if (!self) return null;

  return {
    health: self.health,
    maxHealth: SIM_CONSTANTS.MAX_HEALTH,
    weapon: self.weapon,
    ammoInMag: self.ammoInMag,
    ammoReserve: self.ammoReserve,
    reloadEndTick: self.reloadEndTick,
    currentTick: state.tick,
    suspicion: 0,
    flagged: false
  };
}
