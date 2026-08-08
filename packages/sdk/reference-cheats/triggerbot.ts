/**
 * Reference cheat #3 — TRIGGERBOT. Medium end of the spectrum (§6.3).
 *
 * User's exact definition (do not drift from it): "the gun automatically
 * shoots when the crosshair is over an enemy with 100% accuracy, accounting
 * for aim inaccuracy." `act.traceHitsEnemy()` IS that primitive — a real
 * hitscan trace along the CURRENT aim direction (whatever it is, cheat-
 * assisted or not), including the spread cone the sim already applies. If
 * the trace resolves onto the enemy capsule, the shot would land — that is
 * "100% accuracy accounting for aim inaccuracy" exactly, not a guarantee
 * bolted on top of it.
 *
 * Composition: `act.traceHitsEnemy()` gates `act.fire()`, behind
 * `human.reacted(state, meanMs, jitterMs)` (a sampled reaction delay before
 * the trigger is allowed to fire at all — keeps a metronomic near-zero-
 * latency response from being the FIRST thing a detector notices) and
 * `human.missChance(p)` (deliberately withholds a small fraction of shots
 * that would have landed, so fire-interval variance isn't a perfectly flat
 * cadence). Both launderers are seeded from the same deterministic PRNG as
 * everything else in the sandbox (§6.4), so this is reproducible for
 * replay despite "looking" probabilistic.
 *
 * What this script does NOT do: it never touches `act.setViewAngle`/
 * `act.nudgeAim`. Aiming and firing are separate archetypes — composing
 * this with `aimbot.ts` in the same script (see
 * `test/referenceCheats.test.ts`) produces the classic "instant snap +
 * instant fire" combo, but neither primitive belongs baked into the other.
 *
 * Detector tells this leaks (§6.2, §8): `traceHitsEnemy()` still evaluates
 * against TRUE geometry, not the player's own honest LOS — so a script
 * that also aims via `mem.*` (or simply gets pre-aimed by an opponent's
 * wallhack-informed peek) can still gate a real fire request through
 * occlusion the honest client never rendered. The reaction-delay
 * distribution itself is also a tell if `meanMs`/`jitterMs` are tuned
 * unrealistically low — this cheat launders REACTION TIMING, not targeting
 * legitimacy. Composing it with `mem.visible()` (only trigger when the
 * shooter's OWN view also has honest LOS to the target) would close that
 * remaining gap — left as the natural next iteration for a player reading
 * this (compose it yourself; `mem.visible` is fully available in the SDK,
 * this reference script just doesn't ship the composed, pre-laundered
 * version).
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

import type { ActApi, CheatScript, HumanApi } from '../src/types.js';

export function triggerbot(act: ActApi, human: HumanApi): CheatScript {
  const withheld = human.missChance(0.12); // deliberately miss ~12% of shots that would have landed

  // Persistent per-match scratch state: `setup()`'s return value is not
  // re-injected into `tick()` (the third `tick` parameter is the full
  // authoritative WorldState, per CheatScript's ratified signature) — a
  // script that wants scratch state across ticks captures it in its own
  // closure, which is exactly what `reactionKey` is here.
  const reactionKey = {};

  return {
    name: 'triggerbot',
    setup: () => ({ reactionKey }),
    tick(_view, _me, _state) {
      const hasReacted = human.reacted(reactionKey, 180, 60); // ~180ms mean human reaction, +-60ms jitter
      const wouldHit = act.traceHitsEnemy(); // crosshair-on-target check, accounting for spread/aim inaccuracy
      const intendedFire = hasReacted && wouldHit;

      if (withheld(intendedFire)) {
        act.fire();
      }
    }
  };
}
