/**
 * Source-guard tests for `Scoreboard.tsx` — same technique
 * `hudLogic.test.ts` already established for browser-only React components
 * in this repo's node-environment (no jsdom) vitest config: strip comments,
 * then assert the executable code never references a health-shaped
 * identifier. This is the hard rule from the task brief, verbatim: "NEVER
 * show the opponent's health... The scoreboard shows kills/deaths/rounds-won/
 * suspicion only."
 */

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));

/** Strip `/** ... *\/`-style block comments and `//` line comments before scanning — doc comments are allowed to mention "health" when explaining the hard rule (as this file's header and `Scoreboard.tsx`'s own header do); the guard cares about the CODE, not the prose describing the rule. */
function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
}

describe('Scoreboard.tsx — structurally cannot render opponent (or own) health', () => {
  it('never references a health-shaped identifier in executable code', () => {
    const code = stripComments(readFileSync(resolve(here, './Scoreboard.tsx'), 'utf8'));
    expect(code).not.toMatch(/health/i);
    expect(code).not.toMatch(/\bhp\b/i);
  });

  it('only reads roundWins/kills/deaths/suspicion fields off a scoreboard row', () => {
    const code = stripComments(readFileSync(resolve(here, './Scoreboard.tsx'), 'utf8'));
    expect(code).toMatch(/row\.roundWins/);
    expect(code).toMatch(/row\.kills/);
    expect(code).toMatch(/row\.deaths/);
    expect(code).toMatch(/row\.suspicion/);
  });

  it('renders the resolved username (Task #23) — already fallback-safe, no separate name-lookup call', () => {
    const code = stripComments(readFileSync(resolve(here, './Scoreboard.tsx'), 'utf8'));
    // The row's own `username` field is rendered directly — `matchLogic.ts`'s
    // `buildScoreboardRows` is what resolves the fallback (server username,
    // else a shortened session id), so this component needs no lookup logic
    // of its own and cannot regress into rendering a raw, un-shortened id.
    expect(code).toMatch(/row\.username/);
  });

  it('still marks the local player with the YOU badge, keyed off row.isSelf', () => {
    const code = stripComments(readFileSync(resolve(here, './Scoreboard.tsx'), 'utf8'));
    expect(code).toMatch(/row\.isSelf/);
    expect(code).toMatch(/scoreboard-self-badge/);
  });
});

describe('MatchOverlays.tsx — never references health (round/score/countdown UI only)', () => {
  it('never references a health-shaped identifier in executable code', () => {
    const code = stripComments(readFileSync(resolve(here, './MatchOverlays.tsx'), 'utf8'));
    expect(code).not.toMatch(/health/i);
    expect(code).not.toMatch(/\bhp\b/i);
  });
});
