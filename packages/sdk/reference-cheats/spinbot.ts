/**
 * Reference cheat #4 — SPINBOT. Obvious end of the spectrum (§6.3) — the
 * one whose whole point is being visually unmistakable to an OPPONENT,
 * never to the player running it.
 *
 * User's exact definition (do not drift from it): "the entire character
 * spinning, but not in the first-person view — only for the enemy's view —
 * so they can't hit me as my head is constantly spinning. They should see
 * the gun constantly spinning, but for me I shouldn't be spinning."
 *
 * WHY THIS WORKS (verified against the real render path, not assumed —
 * see `packages/client/src/game/cameras/firstPerson.ts` and
 * `packages/client/src/game/Renderer.ts`):
 *   - `act.setViewAngle`/`act.nudgeAim` mutate the OUTGOING `PlayerInput`
 *     draft (`yaw`/`pitch`) that gets sent to the server this tick
 *     (`act.ts`'s `withInput`). That transmitted yaw is what the server
 *     broadcasts back as authoritative state, and it is exactly what
 *     `Renderer.ts`'s `placeCapsule(mesh, enemy.pos, enemy.yaw)` uses to
 *     rotate the OTHER player's capsule mesh (`mesh.rotation.y = yaw`) —
 *     including their held weapon, which is parented to that mesh. An
 *     opponent watching you WILL see your character and gun spin.
 *   - `FirstPersonCamera` (the local player's own view) renders from its
 *     OWN LOCAL `this.yaw`/`this.pitch` fields (`update()`:
 *     `camera.rotation.set(this.pitch + ..., this.yaw + ..., ...)`), which
 *     are driven EXCLUSIVELY by real pointer-lock mouse deltas
 *     (`handleMouseMove`). Nothing in that class ever reads the
 *     transmitted/server yaw back into local rotation — `setPosition()`
 *     only ever touches POSITION, and `adoptSpawnYaw()` is a one-shot
 *     pre-first-mouse-move sync that a script cannot trigger (it only
 *     fires once, from the server's SPAWN yaw, before the player has ever
 *     moved their mouse). This script's writes to `act.setViewAngle`
 *     therefore change what is TRANSMITTED and what OTHER players render,
 *     but never touch the fields the local camera actually reads. The
 *     player running this script keeps their own steady view; the
 *     opponent sees a whirling head and gun.
 *
 * Composition: derive a spin angle purely from `view.tick` (the
 * deterministic authoritative tick counter every honest client already
 * receives — NOT wall-clock time, which would break replay determinism per
 * §6.4/§7) and construct a world-space point that circles around the
 * player's own eye position at that angle. Feed that point into
 * `act.setViewAngle` every tick — no humanizer, because a spinbot has no
 * "organic" version to launder toward; its entire signature IS the
 * rotation.
 *
 * Detector tells this leaks (§6.2, §8): the most extreme angular-velocity
 * signature possible — a full 360-degree sweep every `SPIN_PERIOD_TICKS`
 * ticks, forever, with a perfectly constant angular rate and zero
 * correlation to any target's position. No honest player's mouse-look ever
 * looks like this; it is intentionally the least laundered reference cheat
 * in this set (there is no partial/subtle spin — the mechanic only works
 * at all if the rotation is unmistakable to an opponent).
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

import type { ActApi, CheatScript } from '../src/types.js';

/** Ticks per full 360-degree rotation. At 30Hz (SIM_CONSTANTS.TICK_RATE_HZ) this is a 1-second spin. */
const SPIN_PERIOD_TICKS = 30;
/** Arbitrary radius (world units) for the point the spin sweeps around the player's own position — only the ANGLE matters, since act.setViewAngle derives yaw/pitch from direction, not distance. */
const SPIN_RADIUS = 5;

export function spinbot(act: ActApi): CheatScript {
  return {
    name: 'spinbot',
    setup: () => ({}),
    tick(view, me, _state) {
      // Deterministic spin angle from the authoritative tick counter — NOT
      // Date.now()/performance.now(), so this replays bit-exact (§6.4).
      const angle = ((view.tick % SPIN_PERIOD_TICKS) / SPIN_PERIOD_TICKS) * 2 * Math.PI;

      // A world-space point circling the player's own eye position at
      // `angle`. act.setViewAngle only cares about the DIRECTION from the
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
}
