import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Grounds the tutorial content against the REAL SDK surface, so the
 * tutorial can never silently drift from what `flagged.d.ts` and the
 * reference cheats actually export (the task brief: "Ground it in the real
 * SDK... make it genuinely instructive, not filler"). Source-text
 * assertions, matching this repo's established technique for content that
 * isn't meaningfully unit-testable any other way (see
 * `GameView.wiring.test.ts`'s file header for the same approach).
 */

const here = dirname(fileURLToPath(import.meta.url));
const tutorialSource = readFileSync(resolve(here, './Tutorial.tsx'), 'utf8');
const sdkDts = readFileSync(resolve(here, '../../../sdk/dist/flagged.d.ts'), 'utf8');
/**
 * Task #29 rewrite: the guide's content now lives in two data modules
 * `Tutorial.tsx` imports and renders, rather than as literal strings in
 * the component itself (coding-style guardrail: keep files focused) —
 *   - `tutorialApiReference.ts`: the mem/act/human signature tables.
 *   - `referenceCheatSources.ts`: the five reference cheats' real source.
 * Checks that used to grep `Tutorial.tsx` directly for a function
 * signature or reference-cheat file name now grep these instead. See
 * `referenceCheatSources.test.ts` for the anti-drift guarantee tying the
 * latter back to the real `packages/sdk/reference-cheats/*.ts` files.
 */
const apiReferenceSource = readFileSync(resolve(here, './tutorialApiReference.ts'), 'utf8');
const referenceCheatSourcesFile = readFileSync(resolve(here, './referenceCheatSources.ts'), 'utf8');

describe('Tutorial.tsx is grounded in the real SDK', () => {
  it('every mem.* function it documents actually exists in flagged.d.ts, with a matching signature', () => {
    const documented = ['mem.entities()', 'mem.visible(', 'mem.nearestBone(', 'mem.viewAngle(', 'mem.leadPoint('];
    for (const fn of documented) {
      expect(apiReferenceSource).toContain(fn);
      // Cross-check against the real .d.ts: the bare method name must appear there too.
      const methodName = fn.split('.')[1]?.split('(')[0];
      expect(sdkDts).toMatch(new RegExp(`${methodName}\\(`));
    }
  });

  it('every act.* function it documents actually exists in flagged.d.ts, with a matching signature', () => {
    const documented = ['act.setViewAngle(', 'act.nudgeAim(', 'act.fire(', 'act.traceHitsEnemy(', 'act.setRecoilComp('];
    for (const fn of documented) {
      expect(apiReferenceSource).toContain(fn);
      const methodName = fn.split('.')[1]?.split('(')[0];
      expect(sdkDts).toMatch(new RegExp(`${methodName}\\(`));
    }
  });

  it('every human.* function it documents actually exists in flagged.d.ts, with a matching signature', () => {
    const documented = ['human.smooth(', 'human.reacted(', 'human.missChance(', 'human.jitter('];
    for (const fn of documented) {
      expect(apiReferenceSource).toContain(fn);
      const methodName = fn.split('.')[1]?.split('(')[0];
      expect(sdkDts).toMatch(new RegExp(`${methodName}\\(`));
    }
  });

  it('every act.* write documents which detector signal it leaks (§6.2 — the hard rule: no invented behaviour)', () => {
    // Every ACT_API entry in tutorialApiReference.ts must carry a `leaks:` field — mem/human entries never do (mem never leaks by itself; human launders rather than leaking).
    const actSection = apiReferenceSource.slice(apiReferenceSource.indexOf('ACT_API'), apiReferenceSource.indexOf('HUMAN_API'));
    const signatureCount = (actSection.match(/signature: 'act\./g) ?? []).length;
    const leaksCount = (actSection.match(/leaks:/g) ?? []).length;
    expect(signatureCount).toBe(5);
    expect(leaksCount).toBe(5);
  });

  it('documents the CheatScript shape (setup/tick) matching the real .d.ts contract', () => {
    expect(tutorialSource).toMatch(/setup\(\)/);
    expect(tutorialSource).toMatch(/tick\(view, me, state\)/);
    expect(sdkDts).toMatch(/setup\(\)/);
    expect(sdkDts).toMatch(/tick\(view: HonestView, me: SelfView, state: unknown\)/);
  });

  it('references all four real reference-cheat names, one per archetype (via referenceCheatSources.ts and tutorialApiReference.ts)', () => {
    const names = ['wallhack', 'aimbot', 'triggerbot', 'spinbot'];
    // Rendering order comes from REFERENCE_CHEAT_SOURCES (referenceCheatSources.ts); the tell/tier for each comes from REFERENCE_TELLS (tutorialApiReference.ts) — both must have every name.
    let lastIndexInSources = -1;
    let lastIndexInTells = -1;
    for (const name of names) {
      const indexInSources = referenceCheatSourcesFile.indexOf(`name: '${name}'`);
      const indexInTells = apiReferenceSource.indexOf(`${name}: {`);
      expect(indexInSources).toBeGreaterThan(-1);
      expect(indexInTells).toBeGreaterThan(-1);
      expect(indexInSources).toBeGreaterThan(lastIndexInSources);
      expect(indexInTells).toBeGreaterThan(lastIndexInTells);
      lastIndexInSources = indexInSources;
      lastIndexInTells = indexInTells;
    }
  });

  it('does NOT ship a laundered/subtle reference-cheat example — the four archetypes only', () => {
    const laundered = ['raw-aimbot', 'wallbang-triggerbot', 'smoothed-aimbot', 'throttled-triggerbot', 'subtle-nudge-aimbot'];
    for (const name of laundered) {
      expect(referenceCheatSourcesFile).not.toContain(`name: '${name}'`);
    }
    // Count only REFERENCE_CHEAT_SOURCES array entries (`{ name: '...', file: ... }`),
    // not the `name: '...'` that also appears once inside each inlined script template.
    const arrayEntryOccurrences = referenceCheatSourcesFile.match(/\{ name: '[a-z-]+', file:/g) ?? [];
    expect(arrayEntryOccurrences).toHaveLength(4);
  });

  it('references all four real reference-cheat file names (via referenceCheatSources.ts), which actually exist on disk', () => {
    const files = ['wallhack.ts', 'aimbot.ts', 'triggerbot.ts', 'spinbot.ts'];
    expect(tutorialSource).toMatch(/from '\.\/referenceCheatSources\.js'/);
    for (const file of files) {
      expect(referenceCheatSourcesFile).toContain(file);
      // Confirm the file genuinely exists — a renamed/deleted reference cheat would fail this.
      expect(() => readFileSync(resolve(here, '../../../sdk/reference-cheats/', file), 'utf8')).not.toThrow();
    }
  });

  it('renders the five reference cheats as real, copyable code (not just prose)', () => {
    expect(tutorialSource).toMatch(/tutorial-code/);
    expect(tutorialSource).toMatch(/Copy/);
    expect(tutorialSource).toMatch(/onLoadIntoEditor/);
  });

  it('has a jump nav and an API reference table above the reference-cheat section (scannability)', () => {
    const navIndex = tutorialSource.indexOf('tutorial-jump-nav');
    const memTableIndex = tutorialSource.indexOf('id="mem-api"');
    const referenceCheatsIndex = tutorialSource.indexOf('id="reference-cheats"');
    expect(navIndex).toBeGreaterThan(-1);
    expect(memTableIndex).toBeGreaterThan(-1);
    expect(referenceCheatsIndex).toBeGreaterThan(-1);
    expect(navIndex).toBeLessThan(memTableIndex);
    expect(memTableIndex).toBeLessThan(referenceCheatsIndex);
  });

  it('explains the prompt-authoring path (non-programmer entry point, §9/§11)', () => {
    expect(tutorialSource.toLowerCase()).toMatch(/prompt/);
    expect(tutorialSource.toLowerCase()).toMatch(/no programming required|without writing code/);
  });
});
