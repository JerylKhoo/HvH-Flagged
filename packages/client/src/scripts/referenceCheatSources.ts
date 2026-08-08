/**
 * Player-paste-ready source for the four reference cheats shown on the
 * Guide tab (§6.1-6.3, §8, §9, §11). The user's explicit complaint was that
 * the guide only described the reference cheats in prose and never showed
 * the actual code — this file is the fix: real, runnable `CheatScript`
 * source a player can copy straight into the Monaco editor
 * (`ScriptEditor.tsx`) or load there with one click (`Tutorial.tsx`'s "Load
 * into editor").
 *
 * SOURCE OF TRUTH: `packages/sdk/reference-cheats/*.ts`. Those files use a
 * dependency-injected factory pattern (`mem`/`act`/`human` as constructor
 * arguments) so they're unit-testable without a Worker — see each file's
 * header comment: "the `tick()` BODY below is byte-for-byte what a player
 * would paste into Monaco after replacing the constructor args with a
 * top-level `import`." This file performs exactly that mechanical
 * transform: swap the factory signature for
 * `import { mem, act, human } from 'flagged'` + `export default { ... }`,
 * and keep the `tick()` body byte-for-byte identical.
 *
 * Exactly four scripts, one clean example per named archetype — no
 * laundered/subtle variant ships as an example (players can still compose
 * `human.*` onto any of these themselves; every laundering primitive stays
 * fully available in the SDK, this file just doesn't ship a pre-laundered
 * worked example).
 *
 * ANTI-DRIFT: `referenceCheatSources.test.ts` extracts the `tick(...)`
 * body from each real file in `packages/sdk/reference-cheats/` and asserts
 * it is byte-for-byte contained in the corresponding entry below. If a
 * reference cheat's logic changes upstream and this file isn't updated to
 * match, that test fails — this file cannot silently drift from the real
 * implementation the detector is actually trained against.
 */

export interface ReferenceCheatSource {
  readonly name: string;
  readonly file: string;
  readonly source: string;
}

export const WALLHACK_SOURCE = `import { mem, act, human } from 'flagged';

export default {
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
`;

export const AIMBOT_SOURCE = `import { mem, act, human } from 'flagged';

export default {
  name: 'aimbot',
  setup: () => ({}),
  tick(view, _me, _state) {
    // LOS gate FIRST: only ever consider an enemy your honest client
    // could actually see. \`view.visibleEnemies\` is structurally empty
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
`;

export const TRIGGERBOT_SOURCE = `import { mem, act, human } from 'flagged';

const withheld = human.missChance(0.12); // deliberately miss ~12% of shots that would have landed
const reactionKey = {};

export default {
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
`;

export const SPINBOT_SOURCE = `import { mem, act, human } from 'flagged';

const SPIN_PERIOD_TICKS = 30;
const SPIN_RADIUS = 5;

export default {
  name: 'spinbot',
  setup: () => ({}),
  tick(view, me, _state) {
    // Deterministic spin angle from the authoritative tick counter — NOT
    // Date.now()/performance.now(), so this replays bit-exact (§6.4).
    const angle = ((view.tick % SPIN_PERIOD_TICKS) / SPIN_PERIOD_TICKS) * 2 * Math.PI;

    // A world-space point circling the player's own eye position at
    // \`angle\`. act.setViewAngle only cares about the DIRECTION from the
    // player's eye to this point, so the exact radius/height are
    // arbitrary — what matters is that the direction itself sweeps a
    // full circle over SPIN_PERIOD_TICKS ticks.
    const sweepPoint = {
      x: me.pos.x + Math.sin(angle) * SPIN_RADIUS,
      y: me.pos.y,
      z: me.pos.z + Math.cos(angle) * SPIN_RADIUS
    };

    // No humanizer: the spin IS the raw signal, not something to launder.
    act.setViewAngle(sweepPoint);
  }
};
`;

/** Ordered matching `packages/sdk/reference-cheats/index.ts`: wallhack -> aimbot -> triggerbot -> spinbot. */
export const REFERENCE_CHEAT_SOURCES: readonly ReferenceCheatSource[] = [
  { name: 'wallhack', file: 'wallhack.ts', source: WALLHACK_SOURCE },
  { name: 'aimbot', file: 'aimbot.ts', source: AIMBOT_SOURCE },
  { name: 'triggerbot', file: 'triggerbot.ts', source: TRIGGERBOT_SOURCE },
  { name: 'spinbot', file: 'spinbot.ts', source: SPINBOT_SOURCE }
];
