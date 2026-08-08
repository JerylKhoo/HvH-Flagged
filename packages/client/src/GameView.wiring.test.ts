import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { SpectatorOrbitCamera } from './game/cameras/spectatorOrbit.js';

/**
 * Regression test for the root-cause bug behind the "WASD does not move the
 * player" playtest report (see `firstPerson.ts`'s file header and
 * `Renderer.ts`'s `getLocalPlayerPose()` docblock for the full story).
 *
 * ROOT CAUSE: the authoritative server-side simulation always moved players
 * correctly — `packages/sim/src/tick.ts`'s `resolveMovement` was never
 * broken. The bug was entirely client-side: `FirstPersonCamera`'s
 * `UniversalCamera` was constructed once at a fixed spawn-relative position
 * and its `update(dt)` method only ever wrote to `camera.rotation`, never
 * `camera.position`. Nothing anywhere in the render loop fed the
 * interpolated authoritative position into the active camera rig, so the
 * player's own view never tracked their movement — visually
 * indistinguishable from "WASD does nothing," even though every server-side
 * tick was correct.
 *
 * THE FIX has three parts, each independently guarded here:
 *   1. `Renderer.getLocalPlayerPose()` exists and exposes the interpolated
 *      local-player pose `syncLocalPlayerMesh` already computed (previously
 *      computed and silently discarded — only the hidden local mesh read it).
 *   2. `CameraRig` (the seam every camera implements, §2) declares
 *      `setPosition(pos)`.
 *   3. `GameView.tsx`'s render loop actually calls
 *      `renderer.getLocalPlayerPose()` and feeds it into
 *      `camera.setPosition(...)` BEFORE `camera.update(dt)` every frame —
 *      this is the line that was missing entirely before the fix, and the
 *      one most likely to silently regress again (e.g. if the render loop
 *      is refactored) without a test pinning its presence.
 *
 * A real Babylon `Scene`/`Engine`/pointer-lock flow needs a browser and is
 * NOT exercised here (see `seam.test.ts`'s file header for the same
 * limitation) — this suite uses the same source-text-guard technique
 * `seam.test.ts` already established for exactly this class of
 * browser-only code, plus a real (no-DOM) exercise of the one camera method
 * that IS headlessly testable (`SpectatorOrbitCamera.setPosition`, a
 * deliberate no-op).
 */

const here = dirname(fileURLToPath(import.meta.url));

describe('camera position wiring (regression: "WASD does not move the player")', () => {
  it('GameView.tsx reads Renderer.getLocalPlayerPose() and calls camera.setPosition() before camera.update()', () => {
    const source = readFileSync(resolve(here, './GameView.tsx'), 'utf8');

    expect(source).toMatch(/renderer\.getLocalPlayerPose\(\)/);
    expect(source).toMatch(/camera\.setPosition\(/);

    // Order matters: setPosition must be called before update() each frame,
    // or the camera would rotate this frame around last frame's position —
    // a subtler version of the same bug. Assert the call sites appear in
    // that relative order within the render loop.
    const setPositionIndex = source.indexOf('camera.setPosition(');
    const updateIndex = source.indexOf('camera.update(dt)');
    expect(setPositionIndex).toBeGreaterThan(-1);
    expect(updateIndex).toBeGreaterThan(-1);
    expect(setPositionIndex).toBeLessThan(updateIndex);
  });

  it('Renderer.ts exposes getLocalPlayerPose() (previously computed internally and discarded)', () => {
    const source = readFileSync(resolve(here, './game/Renderer.ts'), 'utf8');
    expect(source).toMatch(/getLocalPlayerPose\(\)/);
  });

  it('CameraRig (the seam every camera implements) declares setPosition(pos)', () => {
    const source = readFileSync(resolve(here, './game/cameras/types.ts'), 'utf8');
    expect(source).toMatch(/setPosition\(pos: Vec3\): void/);
  });

  it('FirstPersonCamera.setPosition offsets by SIM_CONSTANTS.EYE_HEIGHT, matching sim\'s eyePosition() convention', () => {
    const source = readFileSync(resolve(here, './game/cameras/firstPerson.ts'), 'utf8');
    expect(source).toMatch(/setPosition\(pos: Vec3\): void/);
    expect(source).toMatch(/SIM_CONSTANTS\.EYE_HEIGHT/);
  });

  it('SpectatorOrbitCamera.setPosition is a real (headlessly testable) no-op: it never throws and never affects the camera before attach()', () => {
    const rig = new SpectatorOrbitCamera();
    expect(() => rig.setPosition({ x: 1, y: 2, z: 3 })).not.toThrow();
    expect(rig.babylonCamera).toBeNull();
  });
});

/**
 * Death-sequence wiring guard (Task #22 §1). `GameView.tsx` cannot detect
 * "the local player died" from live `health` during `roundBreak` — `sim`'s
 * `respawnPlayers` resets BOTH players to full health the instant
 * `roundBreak` is entered (see `packages/sim/src/tick.ts`'s
 * `resolveRoundOver`/`respawnPlayers`), so by the time a `roundBreak`
 * broadcast reaches the client, `health` already reads full again. The
 * correct signal is the just-appended `roundHistory` entry: the local
 * player died this round iff that round had a winner and it was the OTHER
 * player (a draw has `winner === null` and must never play the death
 * sequence — nobody died). This is exactly the kind of "looks obviously
 * right, is actually wrong" bug a review can miss silently, hence pinned
 * here with a source guard (a real Babylon render loop needs a browser, see
 * this file's header for the established limitation/technique).
 */
describe('death-sequence detection wiring (Task #22 §1 — must NOT key off live health during roundBreak)', () => {
  it('GameView.tsx derives death from roundHistory, not from a live health reading, during roundBreak', () => {
    const source = readFileSync(resolve(here, './GameView.tsx'), 'utf8');
    expect(source).toMatch(/roundHistory/);
    expect(source).toMatch(/lastRound\.winner/);
    // Must gate on status === 'roundBreak' (the phase the task brief specifies).
    expect(source).toMatch(/status === 'roundBreak'/);
  });

  it('GameView.tsx drives the fall/reset exclusively through the CameraRig seam (playDeathFall/resetDeathFall), never a direct Babylon reference', () => {
    const source = readFileSync(resolve(here, './GameView.tsx'), 'utf8');
    expect(source).toMatch(/camera\.playDeathFall\(/);
    expect(source).toMatch(/camera\.resetDeathFall\(/);
  });
});

/**
 * Match-over auto-return wiring (Task #24: "after a game, the user spends 5
 * second on the victory or defeat screen and then back to the main page").
 *
 * A real 5-second `setTimeout` and a real unmount cannot be exercised without
 * a browser/DOM (this repo's client vitest config runs `.test.ts` files in a
 * plain Node environment, no jsdom — see `vitest.config.ts`'s file header),
 * so — consistent with every other browser-only behaviour in this file —
 * this suite pins the SOURCE-LEVEL guarantees that make the two required
 * safety properties true by construction:
 *
 *   1. No stale timer: the effect that owns the timer/interval returns a
 *      cleanup that clears BOTH, so unmounting `GameView` (which is exactly
 *      what happens on a manual "Leave match" click — `main.tsx` swaps
 *      `screen` away from `'match'`) always tears the timer down before it
 *      can fire.
 *   2. No double-navigation: `onMatchOver` is invoked from inside that same
 *      cleanup-guarded effect, through a ref (`onMatchOverRef`) — never
 *      called directly from render, and never wired to more than the one
 *      `setTimeout` callback — so there is exactly one call site that can
 *      ever invoke it per match-over.
 */
describe('match-over auto-return wiring (Task #24)', () => {
  const source = readFileSync(resolve(here, './GameView.tsx'), 'utf8');

  it('delegates the actual timer to startMatchOverAutoReturnTimer (real, fake-timer-tested in matchLogic.test.ts) rather than inlining setInterval/setTimeout here', () => {
    expect(source).toMatch(/startMatchOverAutoReturnTimer\(\{/);
    expect(source).toMatch(/onTick: setMatchOverElapsedSeconds/);
    expect(source).toMatch(/onAutoReturn: \(\) => onMatchOverRef\.current\?\.\(\)/);
  });

  it('the effect that starts the timer is keyed on matchOverStatus (derived from status alone), not the whole matchOverlayReading object', () => {
    // `matchOverlayReading` is a brand-new object reference on every state
    // broadcast even when status hasn't changed — keying the effect on it
    // directly would restart (and thus indefinitely postpone) the 5s timer
    // on every broadcast instead of running it once per match-over.
    expect(source).toMatch(/const matchOverStatus = matchOverlayReading\?\.status \?\? null;/);
    expect(source).toMatch(/\}, \[matchOverStatus\]\);/);
  });

  it('the timer effect returns startMatchOverAutoReturnTimer\'s own stop() as its cleanup (no stale timer survives unmount or a status change)', () => {
    const effectMatch = source.match(/useEffect\(\(\) => \{\s*if \(matchOverStatus !== 'matchOver'\)[\s\S]*?\n {2}\}, \[matchOverStatus\]\);/);
    expect(effectMatch).not.toBeNull();
    const effectSource = effectMatch![0];
    expect(effectSource).toMatch(/return startMatchOverAutoReturnTimer\(\{/);
  });

  it('onMatchOver is read through a ref (onMatchOverRef), matching the same stale-closure-avoidance pattern already used for onLobbyCreated', () => {
    expect(source).toMatch(/const onMatchOverRef = useRef\(onMatchOver\);/);
    expect(source).toMatch(/onMatchOverRef\.current = onMatchOver;/);
  });

  it('GameViewProps declares onMatchOver as an optional callback (the game must still work with no listener attached)', () => {
    expect(source).toMatch(/readonly onMatchOver\?: \(\) => void;/);
  });

  it('MatchOverScreen is rendered with elapsedSecondsSinceMatchOver so the countdown text is actually visible, not just scheduled', () => {
    expect(source).toMatch(/<MatchOverScreen reading=\{matchOverlayReading\} elapsedSecondsSinceMatchOver=\{matchOverElapsedSeconds\} \/>/);
  });
});

/**
 * Confirms `main.tsx` reuses the EXISTING navigation path
 * (`handleLeaveMatch`, already wired to the "Leave match" button) for the
 * auto-return callback, rather than inventing a second way back to the lobby
 * — the task brief's explicit hard requirement.
 */
describe('main.tsx wires GameView.onMatchOver to the same handleLeaveMatch the Leave button uses (Task #24)', () => {
  it('passes onMatchOver={handleLeaveMatch}', () => {
    const mainSource = readFileSync(resolve(here, './main.tsx'), 'utf8');
    expect(mainSource).toMatch(/onMatchOver=\{handleLeaveMatch\}/);
    // Same handler reference also drives the manual Leave button — one
    // navigation mechanism, two triggers.
    expect(mainSource).toMatch(/className="match-leave-button" onClick=\{handleLeaveMatch\}/);
  });
});

/**
 * Playtest: "dying changes the tilt of the camera, spawning back in should
 * reset it but it doesn't... the person spawns in with a tilted camera."
 *
 * The original code only called `resetDeathFall()` on the `isDead -> !isDead`
 * EDGE. But `isDead` is derived from `roundHistory`, whose last entry persists
 * after the round ends — so a player who lost the previous round could keep
 * satisfying the death condition into the next round and never hit that edge,
 * leaving the camera tilted for the rest of the match.
 *
 * The fix resets unconditionally whenever a round is live. These are source
 * guards (matching this file's existing style) because the behaviour lives
 * inside a Babylon render loop that cannot run headlessly.
 */
describe('death-fall reset wiring (regression: camera stays tilted after respawn)', () => {
  const source = readFileSync(resolve(here, './GameView.tsx'), 'utf8');

  it('resets the death fall whenever a round is live, not only on the death edge', () => {
    expect(source).toMatch(/roundIsLive/);
    // Both live phases must clear it: 'countdown' (frozen pre-round) and
    // 'active' (the round itself).
    expect(source).toMatch(/roundIsLive\s*=\s*world\?\.status === 'active' \|\| world\?\.status === 'countdown'/);
  });

  it('calls resetDeathFall inside the roundIsLive branch', () => {
    const branch = source.slice(source.indexOf('const roundIsLive'));
    expect(branch).toMatch(/camera\.resetDeathFall\(\)/);
    expect(branch).toMatch(/setDesaturated\(false\)/);
  });

  it('still goes through the camera seam rather than touching Babylon directly', () => {
    // §2: GameView may pick a rig, but must never reach into the camera's
    // rotation itself to undo the tilt.
    expect(source).not.toMatch(/babylonCamera\.rotation/);
  });
});
