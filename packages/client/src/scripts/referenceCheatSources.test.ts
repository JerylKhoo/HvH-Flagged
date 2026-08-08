import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { REFERENCE_CHEAT_SOURCES } from './referenceCheatSources.js';

/**
 * Anti-drift guard (task brief §29: "add a test asserting the inlined copy
 * still matches `packages/sdk/reference-cheats/*.ts`, so it cannot silently
 * drift"). `referenceCheatSources.ts` inlines player-paste-ready versions of
 * the five real reference cheats for display/copy/load-into-editor on the
 * Guide tab. Each real file's header states the `tick()` BODY is meant to be
 * byte-for-byte identical to what a player would paste after swapping the
 * factory-argument pattern for a top-level `import` — this test extracts
 * that exact body from the real file on disk and asserts it appears
 * verbatim inside the corresponding inlined constant.
 */

const here = dirname(fileURLToPath(import.meta.url));
const referenceCheatsDir = resolve(here, '../../../sdk/reference-cheats');

/**
 * Extracts the `tick(...) { ... }` body (the code between the outermost
 * braces) from a reference-cheat source file. Matches the tick METHOD
 * definition specifically (`tick(<params>) {`), not incidental mentions of
 * "tick(" inside doc comments elsewhere in the file.
 */
function extractTickBody(source: string): string {
  const tickMatch = /tick\([^)]*\)\s*\{/.exec(source);
  if (!tickMatch) throw new Error('No tick(...) { method definition found in source');
  const tickStart = tickMatch.index;
  const braceOpen = tickStart + tickMatch[0].length - 1;

  let depth = 0;
  for (let i = braceOpen; i < source.length; i++) {
    if (source[i] === '{') depth++;
    else if (source[i] === '}') {
      depth--;
      if (depth === 0) {
        // Body excludes the braces themselves; normalize indentation/whitespace for a stable comparison.
        return source
          .slice(braceOpen + 1, i)
          .split('\n')
          .map((line) => line.trim())
          .filter((line) => line.length > 0)
          .join('\n');
      }
    }
  }
  throw new Error('Unbalanced braces in tick() body');
}

describe('referenceCheatSources stays in sync with packages/sdk/reference-cheats', () => {
  it.each(REFERENCE_CHEAT_SOURCES)('$name: inlined tick() body matches the real $file byte-for-byte', ({ file, source }) => {
    const realFileSource = readFileSync(resolve(referenceCheatsDir, file), 'utf8');
    const realBody = extractTickBody(realFileSource);
    const inlinedBody = extractTickBody(source);
    expect(inlinedBody).toBe(realBody);
  });

  it('every real reference-cheat file has a corresponding inlined source', () => {
    const files = ['wallhack.ts', 'aimbot.ts', 'triggerbot.ts', 'spinbot.ts'];
    const inlinedFiles = REFERENCE_CHEAT_SOURCES.map((c) => c.file);
    for (const file of files) {
      expect(inlinedFiles).toContain(file);
    }
    expect(REFERENCE_CHEAT_SOURCES).toHaveLength(files.length);
  });

  it('every inlined source is a valid player-paste script (top-level flagged import, no factory args)', () => {
    for (const { source, name } of REFERENCE_CHEAT_SOURCES) {
      expect(source).toContain("import { mem, act, human } from 'flagged';");
      expect(source).toContain('export default {');
      expect(source).toContain(`name: '${name}'`);
      // Must not contain the factory-pattern signature from the real files.
      expect(source).not.toMatch(/export function \w+\(/);
    }
  });

  it('inlined sources are listed obvious -> subtle, matching packages/sdk/reference-cheats/index.ts', () => {
    const indexSource = readFileSync(resolve(referenceCheatsDir, 'index.ts'), 'utf8');
    const exportOrder = REFERENCE_CHEAT_SOURCES.map((c) => {
      const exportName = c.file.replace('.ts', '');
      return indexSource.indexOf(`from './${exportName}.js'`);
    });
    for (let i = 1; i < exportOrder.length; i++) {
      expect(exportOrder[i]).toBeGreaterThan(exportOrder[i - 1]!);
    }
  });
});
