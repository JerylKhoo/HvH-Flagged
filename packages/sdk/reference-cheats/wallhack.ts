/**
 * Reference cheat #1 — WALLHACK. Pure reads, zero suspicion by construction
 * (§6.1, §9, §11's "zero-suspicion beginner cheat").
 *
 * Composition: `mem.entities()` ONLY. No `mem.nearestBone`/`mem.visible`/
 * `mem.leadPoint`, no `act.*` of any kind. This script's `tick()` never
 * calls a single `act.*` function — it doesn't touch the player's outgoing
 * `PlayerInput` at all. The actual "hack" (drawing boxes/outlines through
 * walls) happens entirely on the READ side: the client renders
 * `mem.entities()` as an ESP overlay (`packages/client/src/game/esp.ts`)
 * regardless of line of sight. This script exists to make that read a
 * player-authored choice — loading THIS script is what turns ESP on, not
 * "any script is loaded at all."
 *
 * Why this matches the user's definition exactly: "seeing the enemy through
 * obstacles, either an outline or a box around the enemy." Nothing here
 * fires, aims, or otherwise acts — it is the sanctioned memory-read bypass,
 * full stop.
 *
 * Detector tells this leaks (§6.1, §8): NONE. Reads never alter the
 * outgoing input stream, so a detector trained only on the input/action
 * stream structurally cannot distinguish a player running this script from
 * a player running nothing at all. This is intentional — it is the
 * beginner-friendly, zero-suspicion entry point a new player tries first,
 * and the reason the spec calls ESP "the beginner-friendly, zero-suspicion
 * cheat" (§6.1).
 *
 * DEPENDENCY-INJECTED FACTORY PATTERN (all reference cheats in this
 * directory follow it): production `CheatScript`s import `mem`/`act`/
 * `human` as top-level bindings from `'flagged'` (resolved inside the
 * Worker sandbox by `scriptRunner.ts`'s shim). These reference
 * implementations take the SAME `MemApi`/`ActApi`/`HumanApi` objects as
 * constructor arguments instead, so `test/referenceCheats.test.ts` can
 * exercise them against a real `createMemApi`/`createActApi`/`createHumanApi`
 * fixture directly — no Worker, no Blob import, no global mutation — while
 * the `tick()` BODY below is byte-for-byte what a player would paste into
 * Monaco after replacing the constructor args with a top-level `import`.
 */

import type { CheatScript, MemApi } from '../src/types.js';

export function wallhack(mem: MemApi): CheatScript {
  return {
    name: 'wallhack',
    setup: () => ({}),
    tick(_view, _me, _state) {
      // Reading true entity state is the entire cheat — the client's ESP
      // overlay draws whatever mem.entities() returns, through walls,
      // every frame this script is loaded. No act.* call belongs here: the
      // moment this script starts shaping outgoing input, it stops being a
      // wallhack and becomes something else (an aimbot, a triggerbot).
      mem.entities();
    }
  };
}
