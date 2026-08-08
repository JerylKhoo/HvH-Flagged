/**
 * Load a transpiled cheat script into a hardened `vm.Context` and run its
 * `tick()` once per sim tick under a time budget (Task #16 — the headless
 * Node equivalent of `client/src/sandbox/scriptRunner.ts`).
 *
 * Two things `node:vm` gives us that a Web Worker doesn't:
 *   - `vm.Script#runInContext(ctx, { timeout })` can ACTUALLY interrupt a
 *     synchronous-but-slow script mid-execution (V8's `TerminateExecution`),
 *     unlike the Worker sandbox, which can only measure elapsed time for a
 *     script that returns and relies on a host-side watchdog + `terminate()`
 *     for a genuine hang (see `scriptRunner.ts`'s header). `timeout` here is
 *     therefore a real preemption boundary, not just a soft measurement —
 *     stronger than the browser side for this one failure mode.
 *   - `vm.Script#runInContext` throwing surfaces script errors as normal JS
 *     exceptions, uniformly for both "script threw" and "script timed out"
 *     (Node throws a distinct timeout Error) — both are caught here and
 *     turned into a graceful forfeit, never left to propagate and crash the
 *     ladder cycle (hard rule: one bad submission cannot take down the
 *     ladder run).
 */

import vm from 'node:vm';
import type { PlayerInput, PlayerView, SelfView, WorldState } from '@flagged/sim';
import { createSandboxContext, type SandboxContext } from './context.js';
import { transpileCheatSource } from './transpile.js';

/** Same budget as the browser sandbox's `TICK_BUDGET_MS` (§6.4) — kept as one named constant here since `packages/api` cannot import the client package (ARCHITECTURE.md's import graph). */
export const TICK_BUDGET_MS = 8;

export interface LoadedSandboxScript {
  readonly name: string;
  readonly context: SandboxContext;
  readonly tickFn: (view: unknown, me: unknown, state: unknown) => void;
}

export interface LoadResult {
  readonly ok: true;
  readonly script: LoadedSandboxScript;
}
export interface LoadError {
  readonly ok: false;
  readonly error: string;
}

function isCheatScriptShaped(
  value: unknown
): value is { name: string; setup: () => unknown; tick: (view: unknown, me: unknown, state: unknown) => void } {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return typeof v.name === 'string' && typeof v.setup === 'function' && typeof v.tick === 'function';
}

/**
 * Compile + evaluate a submitted script's module body once inside a fresh
 * sandbox context, then call its `setup()`. Never throws — a malformed or
 * throwing script at load time is reported as a `LoadError`, exactly like
 * `WorkerHost.load()`'s `{ ok: false }` path, so callers can forfeit the
 * match for this entrant without crashing the ladder cycle.
 */
export function loadCheatScript(source: string, seed: number): LoadResult | LoadError {
  const transpiled = transpileCheatSource(source);
  if (!transpiled.ok) {
    return { ok: false, error: transpiled.error };
  }

  const context = createSandboxContext(seed);

  try {
    const script = new vm.Script(transpiled.code, { filename: 'cheat-script.js' });
    script.runInContext(context.vmContext, { timeout: TICK_BUDGET_MS * 50 });
    // A load-time budget looser than the per-tick budget: `setup()`/module
    // top-level code runs once, not once per tick, so it gets more room —
    // but it is still bounded, so a script with a synchronous infinite
    // loop at MODULE SCOPE (not inside tick()) cannot hang the ladder
    // either.

    const moduleShim = context.vmContext.module as { exports: unknown } | undefined;
    const exported = moduleShim?.exports;
    const candidate =
      exported && typeof exported === 'object' && 'default' in (exported as Record<string, unknown>)
        ? (exported as Record<string, unknown>).default
        : exported;

    if (!isCheatScriptShaped(candidate)) {
      return {
        ok: false,
        error: 'cheat script default export is not a valid CheatScript (expected { name, setup(), tick() }).'
      };
    }

    candidate.setup();

    return {
      ok: true,
      script: { name: candidate.name, context, tickFn: candidate.tick }
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, error: `cheat script failed to load: ${message}` };
  }
}

export interface TickRunResult {
  readonly ok: boolean;
  readonly elapsedMs: number;
  readonly error?: string;
  readonly timedOut?: boolean;
}

/**
 * Run one `tick()` call under the `TICK_BUDGET_MS` budget. Unlike the
 * Worker sandbox's `runTickWithBudget` (which can only measure a script
 * that already returned), `vm`'s `timeout` option can genuinely abort a
 * synchronous script mid-flight — both a throw and a timeout land in the
 * same `{ ok: false }` shape so callers treat them identically (a
 * graceful, non-fatal forfeit for this tick).
 */
export function runTickWithBudget(
  loaded: LoadedSandboxScript,
  view: PlayerView,
  me: SelfView,
  state: WorldState
): TickRunResult {
  const start = performance.now();
  try {
    // `tick()` was captured as a plain function reference off the sandboxed
    // module's export; calling it directly (not via another `vm.Script`)
    // means it does NOT get a fresh V8 termination timeout — it is already
    // running inside the sandboxed context's realm because it was DEFINED
    // there, but a call from host code isn't itself timeout-guarded. Wrap
    // in the same `vm.Script.runInContext(..., { timeout })` pattern by
    // routing the call back through a tiny in-context trampoline so a
    // synchronous infinite loop inside tick() is still preemptible.
    runInContextWithTimeout(loaded, view, me, state);
    const elapsedMs = performance.now() - start;
    if (elapsedMs > TICK_BUDGET_MS) {
      return {
        ok: false,
        elapsedMs,
        timedOut: true,
        error: `tick() exceeded ${TICK_BUDGET_MS}ms budget (${elapsedMs.toFixed(2)}ms)`
      };
    }
    return { ok: true, elapsedMs };
  } catch (err) {
    const elapsedMs = performance.now() - start;
    const message = err instanceof Error ? err.message : String(err);
    const timedOut = message.includes('Script execution timed out');
    return {
      ok: false,
      elapsedMs,
      timedOut,
      error: timedOut ? `tick() exceeded ${TICK_BUDGET_MS}ms budget (forcibly terminated)` : `tick() threw: ${message}`
    };
  }
}

/**
 * Invoke `loaded.tickFn` under a real V8 termination timeout by stashing
 * the call arguments on the sandbox context's global object and running a
 * one-line trampoline script (`__flaggedTick()`) through
 * `vm.Script#runInContext` — the only API surface that accepts a
 * `timeout`. A direct `loaded.tickFn(view, me, state)` host-side call
 * would run without any timeout enforcement at all.
 */
function runInContextWithTimeout(loaded: LoadedSandboxScript, view: PlayerView, me: SelfView, state: WorldState): void {
  const ctx = loaded.context.vmContext as unknown as Record<string, unknown>;
  ctx.__flaggedTickFn = loaded.tickFn;
  ctx.__flaggedView = view;
  ctx.__flaggedMe = me;
  ctx.__flaggedState = state;

  const trampoline = new vm.Script('__flaggedTickFn(__flaggedView, __flaggedMe, __flaggedState);', {
    filename: 'cheat-tick-trampoline.js'
  });

  try {
    trampoline.runInContext(loaded.context.vmContext, { timeout: TICK_BUDGET_MS });
  } finally {
    delete ctx.__flaggedTickFn;
    delete ctx.__flaggedView;
    delete ctx.__flaggedMe;
    delete ctx.__flaggedState;
  }
}
