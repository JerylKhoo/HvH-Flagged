/**
 * Loads and runs one player's `CheatScript` inside the hardened Worker
 * (§6.4). Two responsibilities kept separate from `harden.ts`
 * (global-scope hardening) and `CheatWorker.ts` (message-loop plumbing):
 *
 *   1. Resolve `import ... from 'flagged'` inside untrusted script text to
 *      the SDK runtime, without giving the script access to anything
 *      wider than the frozen `mem`/`act`/`human` surface.
 *   2. Enforce the ~8ms per-tick time budget (§6.4) for the "script ran
 *      long but returned" case. A script stuck in a synchronous infinite
 *      loop cannot be preempted from inside its own thread — JS has no
 *      cooperative yield point to interrupt — so that failure mode is
 *      handled by the HOST's watchdog (`CheatWorker.ts` posts a
 *      heartbeat per tick; the main-thread caller terminates the Worker
 *      if a tick doesn't answer in time). This module only guarantees the
 *      budget is *measured and reported* for scripts that do return.
 *
 * Module-worker import-map support for resolving bare specifiers like
 * `'flagged'` is inconsistent across current browser engines for
 * DedicatedWorkerGlobalScope. To keep the "resolve `from 'flagged'`" contract
 * working everywhere without depending on that, this loader rewrites the
 * literal specifier `'flagged'` / `"flagged"` in the script's import
 * statement to a Blob URL for a small in-memory shim module before
 * dynamically `import()`-ing the script — same end result (a bundled
 * shim, zero install, real ES module semantics), different resolution
 * mechanism. If broader import-map support lands, this rewrite can be
 * deleted in favor of a real `importmap` with no change to the public
 * interface below.
 */

import type { ActApi, HumanApi, MemApi } from '@flagged/sdk';

/** The exact shape a loaded script must export as `default` (mirrors `@flagged/sdk`'s `CheatScript`). */
export interface LoadedCheatScript {
  readonly name: string;
  setup(): unknown;
  tick(view: unknown, me: unknown, state: unknown): void;
}

/**
 * Live SDK bindings the shim module reads from on every property access.
 * The host mutates `current` once per tick (fresh `mem`/`act`/`human`
 * bound to that tick's frozen state/draft) BEFORE calling `tick()` — the
 * script's static `import { mem, act, human } from 'flagged'` binding
 * therefore always sees this tick's live instances despite ES module
 * bindings being resolved once at import time, because what's exported is
 * a proxy that forwards through this mutable cell, not the instances
 * themselves.
 */
export interface SdkBindingCell {
  mem: MemApi | null;
  act: ActApi | null;
  human: HumanApi | null;
}

/** Build the in-memory shim module source for `'flagged'`, closing over `cell`. */
function buildShimModuleUrl(cell: SdkBindingCell): string {
  // The shim can't literally close over `cell` as a JS object across a
  // Blob-URL module boundary (it has no shared scope with this file), so
  // instead it reads from a well-known global the host installs BEFORE
  // importing the shim: `self.__flaggedSdkBindings`. That global is set
  // once, points at the same mutable `cell` object the host mutates every
  // tick, and is never exposed to the loaded cheat script itself (the
  // script only ever sees `mem`/`act`/`human` re-exported from 'flagged',
  // never the raw global).
  const source = `
    const cell = self.__flaggedSdkBindings;
    function forward(key) {
      return new Proxy({}, {
        get(_t, prop, receiver) {
          const live = cell[key];
          if (!live) throw new Error('flagged sandbox: "' + key + '" accessed before bindings were installed.');
          return Reflect.get(live, prop, receiver);
        },
        has(_t, prop) {
          const live = cell[key];
          return live ? Reflect.has(live, prop) : false;
        }
      });
    }
    export const mem = forward('mem');
    export const act = forward('act');
    export const human = forward('human');
  `;
  const blob = new Blob([source], { type: 'text/javascript' });
  return URL.createObjectURL(blob);
}

const FLAGGED_IMPORT_PATTERN = /(['"])flagged\1/g;

/**
 * Rewrite every `from 'flagged'` (or `"flagged"`) specifier in `scriptSource`
 * to point at `shimUrl`. Deliberately a plain string replace, not a full
 * parse — the untrusted script never executes anything from this module
 * beyond string rewriting, and a script that doesn't import the literal
 * string `'flagged'` simply won't get SDK access (it still runs, just with
 * no `mem`/`act`/`human` — a script author error, not a sandbox escape).
 */
export function rewriteFlaggedImport(scriptSource: string, shimUrl: string): string {
  return scriptSource.replace(FLAGGED_IMPORT_PATTERN, `'${shimUrl}'`);
}

export interface LoadScriptOptions {
  readonly scriptSource: string;
  readonly bindings: SdkBindingCell;
}

/**
 * Dynamically import untrusted script text as an ES module inside the
 * (already-hardened, per `harden.ts`) Worker global scope, and return its
 * `default` export. Throws if the module has no valid `CheatScript`-shaped
 * default export — callers should treat that as a load failure, not run
 * `setup()`/`tick()` on a malformed object.
 */
export async function loadCheatScript(options: LoadScriptOptions): Promise<LoadedCheatScript> {
  const { scriptSource, bindings } = options;

  const shimUrl = buildShimModuleUrl(bindings);
  (self as unknown as Record<string, unknown>).__flaggedSdkBindings = bindings;

  const rewritten = rewriteFlaggedImport(scriptSource, shimUrl);
  const scriptBlob = new Blob([rewritten], { type: 'text/javascript' });
  const scriptUrl = URL.createObjectURL(scriptBlob);

  try {
    const mod = (await import(/* @vite-ignore */ scriptUrl)) as { default?: unknown };
    const candidate = mod.default;
    if (!isCheatScriptShaped(candidate)) {
      throw new Error(
        'flagged sandbox: script default export is not a valid CheatScript (expected { name, setup(), tick() }).'
      );
    }
    return candidate;
  } finally {
    URL.revokeObjectURL(scriptUrl);
    URL.revokeObjectURL(shimUrl);
  }
}

function isCheatScriptShaped(value: unknown): value is LoadedCheatScript {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return typeof v.name === 'string' && typeof v.setup === 'function' && typeof v.tick === 'function';
}

export const TICK_BUDGET_MS = 8;

export interface TickRunResult {
  readonly ok: boolean;
  readonly elapsedMs: number;
  readonly error?: string;
  /** True when the script returned but exceeded `TICK_BUDGET_MS` — a soft forfeit, distinct from a throw. */
  readonly timedOut?: boolean;
}

/**
 * Run one `tick()` call under the ~8ms budget (§6.4). Measures wall-clock
 * time with `performance.now()` and reports `timedOut: true` if the
 * script's own (synchronous, completed) execution exceeded the budget.
 * This does NOT preempt a still-running script — see file header for why
 * that's structurally impossible from inside the Worker, and why a
 * genuine hang is instead the host's `terminate()` responsibility.
 */
export function runTickWithBudget(script: LoadedCheatScript, view: unknown, me: unknown, state: unknown): TickRunResult {
  const start = performance.now();
  try {
    script.tick(view, me, state);
    const elapsedMs = performance.now() - start;
    if (elapsedMs > TICK_BUDGET_MS) {
      return { ok: false, elapsedMs, timedOut: true, error: `tick() exceeded ${TICK_BUDGET_MS}ms budget (${elapsedMs.toFixed(2)}ms)` };
    }
    return { ok: true, elapsedMs };
  } catch (err) {
    const elapsedMs = performance.now() - start;
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, elapsedMs, error: `tick() threw: ${message}` };
  }
}
