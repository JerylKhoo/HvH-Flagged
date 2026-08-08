/**
 * API reference data backing the Guide tab's `mem`/`act`/`human` tables
 * (`Tutorial.tsx`). Split out from the component (Task #29, coding-style
 * guardrail: keep files focused, ~400 lines typical) so the component file
 * stays about rendering, not data.
 *
 * Every signature/param/return/leak description here is transcribed from
 * the real docblocks in `packages/sdk/dist/flagged.d.ts` — no invented
 * behavior. `Tutorial.test.ts` cross-checks every documented function name
 * against that `.d.ts` file.
 */

export interface ApiEntry {
  readonly signature: string;
  readonly does: string;
  readonly params?: readonly { readonly name: string; readonly means: string }[];
  readonly returns: string;
  /** Only `act.*` writes leak a detector signal (§6.2) — `mem.*` reads never do, and `human.*` functions launder rather than leak. */
  readonly leaks?: string;
}

export const MEM_API: readonly ApiEntry[] = [
  {
    signature: 'mem.entities(): readonly EntityRecord[]',
    does: 'True {pos, yaw, pitch, health, team, weapon} of ALL players, visible or not — the sanctioned memory-read bypass of the honest view gate.',
    returns: 'Every player in the match as an EntityRecord, whether or not they are in your line of sight.'
  },
  {
    signature: 'mem.visible(from: Vec3, target: Vec3): boolean',
    does: 'Real 3D line-of-sight between two world points, bypassing the view gate.',
    params: [
      { name: 'from', means: 'World-space origin point to check LOS from.' },
      { name: 'target', means: 'World-space point to check LOS to.' }
    ],
    returns: 'true if nothing occludes a straight line between the two points.'
  },
  {
    signature: 'mem.nearestBone(entity: EntityRecord, bone: BoneName): Vec3',
    does: "Precise 3D point on the given bone of the given entity's capsule.",
    params: [
      { name: 'entity', means: 'An EntityRecord from mem.entities().' },
      { name: 'bone', means: `'head' | 'body' — which target point on the capsule to return.` }
    ],
    returns: 'A Vec3 world-space point on that bone — what most aim primitives target.'
  },
  {
    signature: 'mem.viewAngle(entity: EntityRecord): { yaw: number; pitch: number }',
    does: 'Where an enemy entity is truly looking right now.',
    params: [{ name: 'entity', means: 'An EntityRecord from mem.entities().' }],
    returns: "The entity's true look angle — useful for peek prediction."
  },
  {
    signature: 'mem.leadPoint(target: EntityRecord, projSpeed: number): Vec3',
    does: 'Perfect lead point for a moving target given a projectile/hitscan speed.',
    params: [
      { name: 'target', means: 'An EntityRecord from mem.entities().' },
      {
        name: 'projSpeed',
        means: 'Units/sec — pass a very large value to approximate instant hitscan, which degrades this toward "aim at their current position."'
      }
    ],
    returns: 'A Vec3 world-space point to aim at that accounts for target motion.'
  }
];

export const ACT_API: readonly ApiEntry[] = [
  {
    signature: 'act.setViewAngle(point: Vec3, humanizer?: Humanizer): void',
    does: 'Override your look angle to point directly at `point` (optionally laundered). This OVERWRITES your organic mouse-look for this tick.',
    params: [
      { name: 'point', means: 'World-space point to look at.' },
      {
        name: 'humanizer',
        means: 'Optional Humanizer (e.g. from human.smooth/jitter) to launder the raw yaw/pitch before it is applied. Omitting it applies the write raw.'
      }
    ],
    returns: 'void — mutates your outgoing input draft for this tick.',
    leaks: 'Aim-path smoothness, angular-velocity spikes, aim-onset while the target is occluded from your honest view.'
  },
  {
    signature: 'act.nudgeAim(point: Vec3, strength: number, humanizer?: Humanizer): void',
    does: 'Blend your current look angle toward `point` by `strength` — a partial aimbot welded onto your live mouse-look rather than replacing it.',
    params: [
      { name: 'point', means: 'World-space point to blend toward.' },
      { name: 'strength', means: '0..1. At 0, your own input passes through untouched; at 1, it fully snaps (same as setViewAngle).' },
      { name: 'humanizer', means: 'Optional Humanizer to launder the blend target/motion.' }
    ],
    returns: 'void — mutates your outgoing input draft for this tick.',
    leaks: 'The seam between organic and synthetic motion — a sustained low-grade correction is itself detectable.'
  },
  {
    signature: 'act.fire(): void',
    does: 'Request a fire this tick (still subject to the server’s fire-rate clamp).',
    returns: 'void — sets fire intent for this tick.',
    leaks: 'Reaction latency (visible -> fire) and fire-interval variance.'
  },
  {
    signature: 'act.traceHitsEnemy(): boolean',
    does: 'Read-only trigger-logic helper: true if a hitscan trace along your CURRENT aim direction would land on an enemy right now. Does not fire by itself.',
    returns: 'true/false. Evaluated against true geometry — gating fire on this alone can still trigger through occlusion the honest client could not see.',
    leaks: 'Evaluated against TRUE geometry, not your honest view — gating act.fire() on this alone (with no independent mem.visible() check) still fires through occlusion the honest client never rendered.'
  },
  {
    signature: 'act.setRecoilComp(amount: number): void',
    does: 'Cancel spread-cone growth.',
    params: [{ name: 'amount', means: '0 = no compensation, 1 = full compensation.' }],
    returns: 'void — mutates how much spread applies to your next shots.',
    leaks: 'Accuracy that never degrades under spray/movement — no legitimate honest-play explanation for amount = 1.'
  }
];

export const HUMAN_API: readonly ApiEntry[] = [
  {
    signature: 'human.smooth(config: SmoothConfig): Humanizer',
    does: 'Returns a Humanizer that turns a snap into a flick: bounded angular velocity + overshoot/settle.',
    params: [
      { name: 'config.maxDegPerSec', means: 'Angular speed cap for the flick.' },
      { name: 'config.overshoot', means: '0 = no overshoot (critically damped approach). >0 = overshoot-then-settle fraction.' }
    ],
    returns: 'A Humanizer function to pass as the humanizer? argument to setViewAngle/nudgeAim.'
  },
  {
    signature: 'human.reacted(state: unknown, meanMs: number, jitterMs: number): boolean',
    does: 'Gates an action behind a sampled reaction delay drawn around meanMs with jitterMs spread, floored at 0, measured from the first call for this state key.',
    params: [
      {
        name: 'state',
        means: 'Any stable per-trigger value (e.g. an object kept in your closure) so independent triggers react on independent timers.'
      },
      { name: 'meanMs', means: 'Mean reaction delay in milliseconds.' },
      { name: 'jitterMs', means: 'Spread around the mean, in milliseconds.' }
    ],
    returns: 'true once the sampled delay has elapsed since the first call for this state key, else false.'
  },
  {
    signature: 'human.missChance(p: number): (intendedFire: boolean) => boolean',
    does: 'Returns a function that, given an intended fire, deliberately withholds it a fraction of the time.',
    params: [{ name: 'p', means: '0..1 — the fraction of would-be hits to deliberately withhold.' }],
    returns: 'A function (intendedFire: boolean) => boolean — call it with your intended-fire decision each tick.'
  },
  {
    signature: 'human.jitter(deg: number): Humanizer',
    does: 'Returns a Humanizer that adds organic angular noise.',
    params: [{ name: 'deg', means: 'Maximum degrees of noise to add to the look angle.' }],
    returns: 'A Humanizer function to pass as the humanizer? argument to setViewAngle/nudgeAim.'
  }
];

export interface ReferenceCheatTell {
  readonly tier: 'Obvious' | 'Medium' | 'Subtle';
  readonly tell: string;
}

/**
 * Detector-tell descriptions for each reference cheat, transcribed from
 * each file's header docblock in `packages/sdk/reference-cheats/`. Exactly
 * four archetypes ship as example scripts — one clean example per named
 * archetype the user defined. No pre-laundered/subtle variant is shipped as
 * an example; a player who wants to launder any of these composes
 * `human.*` themselves (every laundering primitive documented above stays
 * fully available).
 */
export const REFERENCE_TELLS: Record<string, ReferenceCheatTell> = {
  wallhack: {
    tier: 'Subtle',
    tell: 'None, by construction — reads never alter the outgoing input stream, so a detector trained on the input/action stream cannot distinguish this from a player running no script at all. Zero suspicion is the entire point.'
  },
  aimbot: {
    tier: 'Obvious',
    tell: 'Instant angular-velocity spikes and zero natural jitter every tick a HONESTLY VISIBLE enemy exists. Because it only ever targets view.visibleEnemies, it does not leak aim-onset-through-walls — but the raw setViewAngle snap itself is still an unmistakable tell the detector catches immediately.'
  },
  triggerbot: {
    tier: 'Medium',
    tell: "Reaction-delay distribution can still be tuned unrealistically low, and traceHitsEnemy() evaluates against TRUE geometry — gating fire on it alone (no independent mem.visible() check) can still fire through occlusion the honest client couldn't see."
  },
  spinbot: {
    tier: 'Obvious',
    tell: 'The most extreme angular-velocity signature possible — a full 360-degree sweep of TRANSMITTED yaw every second, forever, with zero correlation to any target. Unmistakable the moment an opponent looks at you; there is no subtle version of a spinbot.'
  }
};
