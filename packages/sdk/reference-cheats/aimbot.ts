/**
 * Reference cheat #2 — AIMBOT. Obvious end of the spectrum (§6.3).
 *
 * User's exact definition (do not drift from it): "the crosshair locks on
 * to the enemy when they are in your line of sight." That LOS qualifier is
 * load-bearing — it is what separates an aimbot from an aimbot-fused-with-
 * a-wallhack. This script therefore targets `view.visibleEnemies` (the
 * HONEST, LOS-gated view every honest client already renders from), never
 * `mem.entities()`. `mem.nearestBone` is still used for aim PRECISION (a
 * clean head-bone point), but the question "is there a target at all" is
 * answered by the honest view gate, not by the ground-truth read. An enemy
 * on the other side of a wall — invisible to `view.visibleEnemies` — is
 * structurally absent, so this script has nothing to lock onto and does
 * nothing that tick.
 *
 * Composition: `view.visibleEnemies[0]` (LOS gate) + `mem.nearestBone` (aim
 * precision) + a bare `act.setViewAngle()` call with NO humanizer — full
 * override, zero smoothing. This ships as the one clean aimbot example;
 * laundering it (bounded angular velocity, partial blend strength,
 * reaction delay) is left as an exercise composing `human.*` onto this —
 * every laundering primitive documented in §6.3 remains fully available in
 * the SDK, this reference script simply doesn't ship a pre-laundered
 * variant.
 *
 * Detector tells this leaks (§6.2, §8): instantaneous angular-velocity
 * spikes every tick a visible enemy exists; a perfectly discontinuous aim
 * path with zero natural jitter/overshoot; identical behavior regardless of
 * distance or target angular velocity (no honest-play degradation
 * whatsoever). What it does NOT leak (by construction — the fix this
 * archetype exists to demonstrate): aim-onset while the target is
 * occluded — because this script never even looks at an occluded target,
 * there is nothing there for that tell to fire on.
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

import type { ActApi, CheatScript, MemApi } from '../src/types.js';

export function aimbot(mem: MemApi, act: ActApi): CheatScript {
  return {
    name: 'aimbot',
    setup: () => ({}),
    tick(view, _me, _state) {
      // LOS gate FIRST: only ever consider an enemy your honest client
      // could actually see. `view.visibleEnemies` is structurally empty
      // for an occluded enemy — there is no "visible: false" flag to
      // accidentally target.
      const visible = view.visibleEnemies[0];
      if (!visible) return;

      // mem.entities() is used only to look up the SAME entity's full
      // record for precision aiming (mem.nearestBone needs an
      // EntityRecord) — never to discover a target the honest view
      // couldn't already see.
      const target = mem.entities().find((e) => e.id === visible.id);
      if (!target) return;

      const head = mem.nearestBone(target, 'head');
      act.setViewAngle(head); // no humanizer — the raw, obvious tell
    }
  };
}
