/**
 * Barrel for the FLAGGED reference cheats (§6.1-6.3, §8, §9, §11) — our own
 * cheats, one clean example per named archetype, used as:
 *   - proof the `mem`/`act`/`human` primitives actually compose into real
 *     cheat archetypes (verified in `test/referenceCheats.test.ts`);
 *   - the positive-class fixtures `packages/detector-train` trains against
 *     (Task #7 — not yet built; these are written to be trivially
 *     replayable against `@flagged/sim`'s `tick()` once that harness
 *     exists, since each factory here takes plain `MemApi`/`ActApi`/
 *     `HumanApi` instances rather than reaching into Worker/global state).
 *     The detector's own SYNTHETIC training data separately includes
 *     laundered variants (e.g. `laundered_nudge`, `no_recoil` classes) —
 *     those are generated directly by `detector-train`, not shipped here as
 *     player-facing example scripts;
 *   - worked examples a player can paste into Monaco (replace the
 *     constructor-argument pattern with a top-level
 *     `import { mem, act, human } from 'flagged'`, see each file's header).
 *
 * Exactly four scripts, one per named archetype the user defined — no
 * laundered/subtle variant ships as an example (a player who wants
 * laundering composes `human.*` onto any of these themselves; every
 * `human.*` primitive documented in §6.3 remains fully available in the
 * SDK):
 *   1. wallhack     — pure reads (mem.entities()), zero act.* calls
 *   2. aimbot       — locks on only when the target is honestly visible
 *   3. triggerbot   — fires only when the crosshair truly resolves onto a hit
 *   4. spinbot      — spins the TRANSMITTED yaw, not the local camera
 */

export { wallhack } from './wallhack.js';
export { aimbot } from './aimbot.js';
export { triggerbot } from './triggerbot.js';
export { spinbot } from './spinbot.js';
