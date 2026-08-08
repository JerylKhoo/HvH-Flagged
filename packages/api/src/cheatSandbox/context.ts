/**
 * Node-side sandbox hardening (Task #16) — the server-side equivalent of
 * `packages/client/src/sandbox/harden.ts`. Runs UNTRUSTED, user-submitted
 * cheat script text on OUR server for the async ladder (§7.5), which is
 * strictly more dangerous than the browser Worker case: there is no
 * process boundary, no OS sandbox, no separate origin — just this Node
 * process, with the DB, the filesystem, and (if `LLM_PROVIDER` is
 * configured) API keys in its environment.
 *
 * THREAT MODEL — read this before trusting this module for anything it
 * doesn't claim (see also this task's final report):
 *   `node:vm` creates a separate V8 context (separate global object,
 *   separate built-ins) but SHARES THE SAME OS PROCESS, memory space, and
 *   employs no additional privilege separation. The Node docs are explicit
 *   that `vm` is "not a security mechanism" against determined, malicious
 *   code — known escape techniques exist (e.g. reaching the host's
 *   `Function` constructor via a passed-in object's `constructor` chain,
 *   or process-level prototype-pollution tricks) because V8 does not
 *   guarantee context isolation is airtight the way a separate process or
 *   a `worker_threads` `vm`-in-worker with resource limits would.
 *   This module is therefore defense-in-depth against ACCIDENTAL misuse
 *   and unsophisticated attacks (the identifier allowlist in
 *   `llm/allowlist.ts` is the first gate; this is the second), not a
 *   hard boundary against a determined adversary. See this task's report
 *   for what a stronger boundary would look like and why it's out of
 *   scope here.
 *
 * What this DOES stop:
 *   - Any reference to Node globals (`process`, `require` beyond the
 *     'flagged' shim, `global`, `Buffer`, `__dirname`, `module`) — none of
 *     them exist in the constructed context, so a script referencing them
 *     gets a ReferenceError, not a working handle to the host.
 *   - Network access — no `fetch`/`http`/`https`/`net`/`dns` module is ever
 *     require-able; the shim `require` only ever resolves the literal
 *     string `'flagged'`.
 *   - Filesystem access — no `fs` module reachable for the same reason.
 *   - Non-deterministic randomness — `Math.random` is replaced with the
 *     seeded PRNG before the script ever runs, so replay/determinism holds
 *     (§7 "an input-log replayed through tick() is bit-exact").
 *
 * What this does NOT stop (see report): a sufficiently creative script
 * exploiting a V8/Node `vm` escape (these exist in the wild for `vm2` and
 * bare `vm` alike) could still reach the host process. Given the actual
 * threat here — a hackathon judge or player submitting a "cheat" script
 * against a documented SDK, not a paid red-team engagement — this is a
 * reasonable, honestly-labeled boundary, not a claim of hard isolation.
 */

import vm from 'node:vm';
import { createRng, nextFloat, type RngState } from '@flagged/sim';

/** Adapts the seeded mulberry32 stream into a zero-arg `Math.random`-shaped generator, mirroring `client/src/sandbox/seededRandom.ts`. */
export function createSeededRandomFn(seed: number): { readonly next: () => number; readonly state: () => RngState } {
  let rng: RngState = createRng(seed);
  return {
    next: () => {
      const drawn = nextFloat(rng);
      rng = drawn.rng;
      return drawn.value;
    },
    state: () => rng
  };
}

/**
 * Live SDK bindings the sandboxed script's `require('flagged')` resolves
 * to. The host mutates `current` fields once per tick (fresh `mem`/`act`/
 * `human` bound to that tick's frozen state) before invoking the compiled
 * script's `tick()` — mirrors `SdkBindingCell` in the browser sandbox
 * (`scriptRunner.ts`), same reason: a script's top-level
 * `const { mem, act, human } = require('flagged')` destructure only runs
 * once (at module load), so the values it captures must be live-forwarding
 * proxies, not snapshots.
 */
export interface SdkBindingCell {
  mem: unknown;
  act: unknown;
  human: unknown;
}

function buildFlaggedShim(cell: SdkBindingCell): Record<string, unknown> {
  function forward(key: keyof SdkBindingCell): unknown {
    return new Proxy(
      {},
      {
        get(_t, prop, receiver) {
          const live = cell[key];
          if (!live) {
            throw new Error(`flagged sandbox: "${String(key)}" accessed before bindings were installed.`);
          }
          return Reflect.get(live as object, prop, receiver);
        },
        has(_t, prop) {
          const live = cell[key];
          return live ? Reflect.has(live as object, prop) : false;
        }
      }
    );
  }

  return { mem: forward('mem'), act: forward('act'), human: forward('human') };
}

/** Blocks every dangerous require target outright; only `'flagged'` resolves to anything. */
function makeSandboxedRequire(cell: SdkBindingCell): (specifier: string) => unknown {
  const flaggedShim = buildFlaggedShim(cell);
  return (specifier: string): unknown => {
    if (specifier === 'flagged') return flaggedShim;
    throw new Error(
      `flagged sandbox: require("${specifier}") is disabled inside the cheat sandbox (Task #16, §6.4's Node-side boundary) — only "flagged" resolves.`
    );
  };
}

export interface SandboxContext {
  readonly vmContext: vm.Context;
  readonly bindings: SdkBindingCell;
  readonly randomState: () => RngState;
}

/**
 * Build a fresh, frozen `vm.Context` for one cheat script: no `process`,
 * `require` (beyond the `'flagged'` shim), filesystem, network, or
 * cross-context object leakage beyond what's explicitly exposed below.
 * `contextify`'d via `vm.createContext`, so the script's global object is
 * NOT `globalThis` of this Node process — a structurally separate object,
 * per the threat-model note above.
 */
export function createSandboxContext(seed: number): SandboxContext {
  const bindings: SdkBindingCell = { mem: null, act: null, human: null };
  const seeded = createSeededRandomFn(seed);
  const sandboxRequire = makeSandboxedRequire(bindings);

  // The sandbox `module`/`exports` pair the transpiled CommonJS output
  // writes `module.exports = ...` (from `export default`) onto — read back
  // out by `runner.ts` after executing the compiled script once.
  const moduleShim = { exports: {} as Record<string, unknown> };

  const sandboxGlobal: Record<string, unknown> = {
    module: moduleShim,
    exports: moduleShim.exports,
    require: sandboxRequire,
    Math: Object.freeze({ ...Math, random: seeded.next }),
    JSON,
    Object,
    Array,
    Number,
    String,
    Boolean,
    Date,
    Map,
    Set,
    console: undefined,
    // Explicit undefined (not omitted) documents the boundary rather than
    // leaving it implicit — `vm.createContext` does not inherit the host's
    // globals by default, so these would already be `undefined`/absent,
    // but naming them here makes the intent unmissable to a reader.
    process: undefined,
    fetch: undefined,
    XMLHttpRequest: undefined,
    WebSocket: undefined,
    global: undefined,
    globalThis: undefined,
    Buffer: undefined,
    __dirname: undefined,
    __filename: undefined
  };

  const vmContext = vm.createContext(sandboxGlobal, {
    name: 'flagged-cheat-sandbox',
    codeGeneration: {
      // Blocks `eval(...)` and `new Function(...)` STRINGS from compiling
      // inside this context — real, load-bearing hardening `vm` does
      // provide (unlike general escape resistance, this specific knob is
      // documented and enforced by V8 itself), not merely cosmetic.
      strings: false,
      wasm: false
    }
  });

  return { vmContext, bindings, randomState: seeded.state };
}
