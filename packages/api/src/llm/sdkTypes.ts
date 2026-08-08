/**
 * Loads `packages/sdk/dist/flagged.d.ts` as grounding context for the LLM
 * (§6.4, §9) — the same file Monaco loads via `addExtraLib` on the client,
 * so the model and the editor's autocomplete are grounded in the identical
 * SDK surface. Resolved via Node's package resolution against
 * `@flagged/sdk` (a real workspace dependency of this package, see
 * `package.json`) rather than a hardcoded relative path, so this keeps
 * working regardless of where `packages/api` is invoked from.
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';

export class SdkTypesLoadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SdkTypesLoadError';
  }
}

let cached: string | null = null;

/** Reads and caches `flagged.d.ts` source text. Cached after first successful read since the file is a build artifact that does not change within a process lifetime. */
export function loadFlaggedDts(): string {
  if (cached !== null) return cached;

  let sdkEntryPath: string;
  try {
    // `@flagged/sdk`'s package.json declares `main: ./dist/index.js` —
    // resolve that specifier to a real file path, then walk to its sibling
    // `flagged.d.ts` (both live in packages/sdk/dist, see sdk/package.json).
    // `createRequire` is used instead of `import.meta.resolve` because the
    // latter is unimplemented under Vitest's SSR module transform (throws
    // "__vite_ssr_import_meta__.resolve is not a function") while
    // `createRequire(...).resolve` works identically under plain Node,
    // `tsx`, and Vitest.
    const require = createRequire(import.meta.url);
    sdkEntryPath = require.resolve('@flagged/sdk');
  } catch (error) {
    throw new SdkTypesLoadError(
      `Could not resolve @flagged/sdk to load flagged.d.ts. Has "npm run build -w @flagged/sdk" been run? (${
        error instanceof Error ? error.message : 'unknown resolution error'
      })`
    );
  }

  const sdkDistDir = dirname(sdkEntryPath);
  const dtsPath = join(sdkDistDir, 'flagged.d.ts');

  try {
    const contents = readFileSync(dtsPath, 'utf-8');
    cached = contents;
    return contents;
  } catch (error) {
    throw new SdkTypesLoadError(
      `Could not read ${dtsPath}. Has "npm run build -w @flagged/sdk" been run to produce dist/flagged.d.ts? (${
        error instanceof Error ? error.message : 'unknown read error'
      })`
    );
  }
}

/** Test-only: reset the module-level cache so tests can point at a fresh fixture. */
export function _resetCacheForTests(): void {
  cached = null;
}
