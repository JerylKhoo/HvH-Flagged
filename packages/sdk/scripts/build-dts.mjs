#!/usr/bin/env node
/**
 * Bundles the SDK's author-facing type surface into a single, dependency-free
 * `dist/flagged.d.ts` (§6.4).
 *
 * Why hand-assembled instead of running `tsc` output through a bundler like
 * dts-bundle-generator: the two consumers of this exact file are (1) Monaco's
 * `addExtraLib`, which needs a self-contained module with no unresolved
 * imports, and (2) the LLM prompt-authoring path, which is fed this file
 * verbatim as grounding context — the smaller and more self-explanatory it
 * is, the fewer real functions get missed and the more effectively an
 * identifier allowlist can be run over the LLM's output (§6.4). Neither
 * consumer benefits from re-deriving `@flagged/sim`'s full internal type
 * graph, so this script inlines only the fields the SDK surface actually
 * touches, declares the `mem`/`act`/`human` runtime singletons the Worker
 * sandbox binds into scope, and declares module `'flagged'` directly rather
 * than `@flagged/sdk` — matching the import a cheat script author writes.
 *
 * Run via `npm run build:dts` (invoked from `npm run build`). Fails loudly
 * (non-zero exit) if `src/types.ts` is missing any of the function names
 * this file hardcodes, so a future SDK function addition can't silently
 * drift out of the shipped `.d.ts` without this script erroring first.
 */

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const sdkRoot = join(here, '..');
const typesSource = readFileSync(join(sdkRoot, 'src', 'types.ts'), 'utf8');

// Every author-facing function name that MUST appear in src/types.ts. If one
// goes missing (renamed, deleted) this script fails the build instead of
// silently shipping a stale/wrong flagged.d.ts.
const REQUIRED_FUNCTIONS = [
  'entities',
  'visible',
  'nearestBone',
  'viewAngle',
  'leadPoint',
  'setViewAngle',
  'nudgeAim',
  'fire',
  'traceHitsEnemy',
  'setRecoilComp',
  'smooth',
  'reacted',
  'missChance',
  'jitter'
];

const missing = REQUIRED_FUNCTIONS.filter((name) => !typesSource.includes(`${name}(`));
if (missing.length > 0) {
  console.error(
    `build-dts: src/types.ts is missing expected function signature(s): ${missing.join(', ')}. ` +
      'Update scripts/build-dts.mjs (and check spec §12 scope) before regenerating dist/flagged.d.ts.'
  );
  process.exit(1);
}

const dts = `/**
 * FLAGGED cheat SDK — public API.
 *
 * Fed to Monaco (via addExtraLib) for autocomplete/hover, and to the LLM
 * prompt-authoring path as grounding context (§6.4) — an identifier
 * allowlist is run over LLM output against exactly this surface before it
 * reaches a Worker.
 *
 * This SDK exposes read/write PRIMITIVES, not named cheats (§2). There is
 * no \`hax.aimbot()\`. Compose \`mem.nearestBone()\` + \`act.setViewAngle()\`
 * yourself — named cheats emerge from composition, they are never shipped
 * as one function.
 *
 * Author-facing shape (one function, one tick):
 *
 *   import { mem, act, human } from 'flagged';
 *
 *   export default {
 *     name: 'my-cheat',
 *     setup() { return {}; },
 *     tick(view, me, state) {
 *       // view  = honest, LOS-gated info (what you'd legitimately see)
 *       // mem.* = reads that bypass the gate
 *       // act.* = writes that feed into YOUR input before it's sent
 *       // human.* = launder writes to look organic
 *     }
 *   };
 */
declare module 'flagged' {
  // ---------------------------------------------------------------------
  // Core math / world shapes
  // ---------------------------------------------------------------------

  /** A point or vector in 3D space. x/z are the ground plane; y is up. */
  export interface Vec3 {
    readonly x: number;
    readonly y: number;
    readonly z: number;
  }

  export type PlayerId = string;
  export type WeaponId = 'rifle';
  export type MatchStatus = 'warmup' | 'active' | 'roundOver' | 'matchOver';

  /** Static arena geometry: axis-aligned box walls/cover. */
  export interface MapGeometry {
    readonly walls: ReadonlyArray<{ readonly min: Vec3; readonly max: Vec3 }>;
  }

  /** Per-player score bookkeeping for the current match. */
  export interface ScoreState {
    readonly [playerId: string]: number;
  }

  /** Everything about YOUR OWN player — never gated, since the view gate only restricts knowledge of enemies. */
  export interface SelfView {
    readonly id: PlayerId;
    readonly pos: Vec3;
    /** Look yaw, radians. */
    readonly yaw: number;
    /** Look pitch, radians. */
    readonly pitch: number;
    readonly vel: Vec3;
    /** 0..100. 0 = dead. */
    readonly health: number;
    readonly weapon: WeaponId;
    /** Tick index of your most recent fire, or -1 if you haven't fired yet. */
    readonly lastFireTick: number;
  }

  /** An enemy as your HONEST client is entitled to see them — present ONLY when in your line of sight. */
  export interface EnemyView {
    readonly id: PlayerId;
    readonly pos: Vec3;
    readonly yaw: number;
    readonly pitch: number;
    readonly health: number;
    readonly weapon: WeaponId;
  }

  /**
   * The honest, LOS-gated view passed into \`tick()\` as \`view\`. This is
   * what your honest client renders from — an occluded enemy is simply
   * absent from \`visibleEnemies\`, never present-but-flagged-hidden.
   */
  export interface HonestView {
    readonly tick: number;
    readonly self: SelfView;
    readonly visibleEnemies: readonly EnemyView[];
    readonly map: MapGeometry;
    readonly status: MatchStatus;
    readonly scores: ScoreState;
  }

  // ---------------------------------------------------------------------
  // mem — READS that bypass the honest view gate (§6.1)
  // ---------------------------------------------------------------------

  /**
   * True (ground-truth) state of one entity, as read by \`mem.entities()\`.
   * Unlike \`EnemyView\`, this is NOT gated by line of sight — it is the
   * full authoritative record for every player, visible or not. This is
   * the sanctioned "memory read" bypass.
   */
  export interface EntityRecord {
    readonly id: PlayerId;
    readonly pos: Vec3;
    readonly yaw: number;
    readonly pitch: number;
    readonly health: number;
    readonly team: string;
    readonly weapon: WeaponId;
  }

  /** Named target points on a player capsule, for precision aim primitives. */
  export type BoneName = 'head' | 'body';

  export interface MemApi {
    /**
     * True \`{pos,yaw,pitch,health,team,weapon}\` of ALL players, visible or
     * not. Reads never alter your outgoing input, so this NEVER trips the
     * detector by itself — it is the zero-suspicion, beginner-friendly
     * read. All suspicion comes from acting on what you read.
     */
    entities(): readonly EntityRecord[];

    /** Real 3D line-of-sight between two world points — bypasses the view gate. */
    visible(from: Vec3, target: Vec3): boolean;

    /** Precise 3D point on the given bone of the given entity's capsule. */
    nearestBone(entity: EntityRecord, bone: BoneName): Vec3;

    /** Where an enemy entity is truly looking right now, as yaw/pitch. */
    viewAngle(entity: EntityRecord): { readonly yaw: number; readonly pitch: number };

    /**
     * Perfect lead point for a moving target given a projectile/hitscan
     * speed (units/sec — pass a very large value to approximate instant
     * hitscan, which degrades this toward "aim at their current position").
     */
    leadPoint(target: EntityRecord, projSpeed: number): Vec3;
  }

  /** The running \`mem\` instance, bound to the current tick's true world state. */
  export const mem: MemApi;

  // ---------------------------------------------------------------------
  // act — WRITES that modify YOUR OWN input before it is sent (§6.2)
  // ---------------------------------------------------------------------

  /**
   * Optional humanizer hook accepted by some \`act\` writes: pipes the raw
   * synthetic yaw/pitch through a \`human.*\` launderer in-line. Omitting it
   * applies the write raw — the obvious, unlaundered tell.
   */
  export type Humanizer = (
    rawYawPitch: { readonly yaw: number; readonly pitch: number }
  ) => { readonly yaw: number; readonly pitch: number };

  export interface ActApi {
    /**
     * Override your look angle to point directly at \`point\` (optionally
     * laundered). This OVERWRITES your organic mouse-look for this tick.
     * Leaks: aim-path smoothness, angular-velocity spikes, aim-onset while
     * the target is occluded from your honest view.
     */
    setViewAngle(point: Vec3, humanizer?: Humanizer): void;

    /**
     * Blend your current look angle toward \`point\` by \`strength\` (0..1) —
     * a partial aimbot. At strength 0 your own organic input for this tick
     * passes through untouched; at strength 1 it fully snaps, same as
     * \`setViewAngle\`. This is the hybrid-signal primitive: a synthetic
     * correction WELDED ONTO your live mouse-look, not a pure robot input.
     * Leaks: the seam between organic and synthetic motion.
     */
    nudgeAim(point: Vec3, strength: number, humanizer?: Humanizer): void;

    /** Request a fire this tick (still subject to the server's fire-rate clamp). Leaks: reaction latency (visible -> fire). */
    fire(): void;

    /**
     * True if a hitscan trace along your CURRENT aim direction would land
     * on an enemy right now. Read-only trigger-logic helper — does NOT
     * itself fire or assert a hit.
     */
    traceHitsEnemy(): boolean;

    /**
     * Cancel spread-cone growth by \`amount\` (0 = no compensation, 1 = full).
     * Leaks: accuracy that never degrades under spray/movement — a
     * detector tell with no legitimate honest-play explanation.
     */
    setRecoilComp(amount: number): void;
  }

  /** The running \`act\` instance, bound to your outgoing input draft for this tick. */
  export const act: ActApi;

  // ---------------------------------------------------------------------
  // human — LAUNDERING that decides whether a write survives detection (§6.3)
  // ---------------------------------------------------------------------

  /** Config for \`human.smooth\` — turns a raw snap into a flick with overshoot + settle. */
  export interface SmoothConfig {
    readonly maxDegPerSec: number;
    /** 0 = no overshoot (critically damped approach). >0 = overshoot-then-settle fraction. */
    readonly overshoot: number;
  }

  export interface HumanApi {
    /** Returns a \`Humanizer\` that turns a snap into a flick: bounded angular velocity + overshoot/settle. */
    smooth(config: SmoothConfig): Humanizer;

    /**
     * Gates an action behind a sampled reaction delay. Returns true once
     * the delay (drawn from a distribution around \`meanMs\` with
     * \`jitterMs\` spread, floored at 0) has elapsed since the first call
     * for this \`state\` key. Pass any stable per-trigger value as \`state\`
     * (e.g. an object you keep in your script's \`setup()\` state) so
     * independent triggers react on independent timers.
     */
    reacted(state: unknown, meanMs: number, jitterMs: number): boolean;

    /** Returns a function that, given an intended fire, deliberately withholds it a fraction \`p\` (0..1) of the time. */
    missChance(p: number): (intendedFire: boolean) => boolean;

    /** Returns a \`Humanizer\` that adds organic angular noise of up to \`deg\` degrees. */
    jitter(deg: number): Humanizer;
  }

  /** The running \`human\` instance, seeded deterministically for this match. */
  export const human: HumanApi;

  // ---------------------------------------------------------------------
  // Author-facing cheat script shape
  // ---------------------------------------------------------------------

  /**
   * The shape every cheat script exports as \`default\`. Runs inside a
   * hardened Web Worker (no network, no DOM, ~8ms/tick budget) alongside
   * the frozen \`mem\`/\`act\`/\`human\` bound to the current match.
   */
  export interface CheatScript<TPersistent = unknown> {
    readonly name: string;
    /** Called once when the script is loaded. Return value becomes \`state\` in every \`tick()\` call. */
    setup(): TPersistent;
    /** Called once per simulation tick, before your input is sent to the server. */
    tick(view: HonestView, me: SelfView, state: unknown): void;
  }
}
`;

const distDir = join(sdkRoot, 'dist');
mkdirSync(distDir, { recursive: true });
writeFileSync(join(distDir, 'flagged.d.ts'), dts, 'utf8');

console.log(`build-dts: wrote ${join('dist', 'flagged.d.ts')} (${dts.length} bytes)`);
