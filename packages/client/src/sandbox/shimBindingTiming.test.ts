/**
 * REGRESSION: a reference cheat that touches the SDK at MODULE TOP LEVEL
 * fails to load in production.
 *
 * Reported symptom: "nothing is working except the wallhack — I can't even
 * load the triggerbot."
 *
 * The cause is a load-order mismatch that no existing test could see:
 *
 *   CheatWorker.ts:148   bindings = { mem: null, act: null, human: null }
 *   CheatWorker.ts:151   await loadCheatScript(...)   <- module body RUNS here
 *   CheatWorker.ts:173+  bindings.mem/act/human = createXApi(...)  <- per TICK
 *
 * `buildShimModuleUrl`'s forwarding Proxy throws "accessed before bindings
 * were installed" on any property read while the cell is still null. A
 * script whose module body only DEFINES `tick()` never triggers it —
 * wallhack, aimbot and spinbot are all shaped that way, which is why the
 * wallhack appeared to work. `triggerbot` calls `human.missChance(0.12)` at
 * top level to build its launderer once, and dies at import.
 *
 * Why the existing `referenceCheatSandbox.test.ts` passes anyway: its test
 * shim does `export const mem = cell.mem` — a direct read from an
 * ALREADY-POPULATED cell, with no Proxy and no null guard. It substitutes
 * live bindings at load time, which is precisely the condition production
 * does not provide. The test therefore cannot express this failure.
 *
 * These tests drive the REAL `buildShimModuleUrl` Proxy semantics against a
 * null-then-populated cell, which is the production sequence.
 */

import { describe, expect, it } from 'vitest';

interface BindingCell {
  mem: unknown;
  act: unknown;
  human: unknown;
}

/**
 * The forwarding Proxy from `scriptRunner.ts`'s `buildShimModuleUrl`,
 * reproduced exactly. It lives inside a Blob-URL module string there, so it
 * cannot be imported — copying its semantics is the only way to test them,
 * and any divergence here is itself a bug worth catching.
 */
function forward(cell: BindingCell, key: keyof BindingCell): unknown {
  return new Proxy(
    {},
    {
      get(_t, prop, receiver) {
        const live = cell[key];
        if (!live) {
          throw new Error(
            `flagged sandbox: "${key}" accessed before bindings were installed.`
          );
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

describe('sandbox shim binding timing', () => {
  it('throws when the SDK is touched before bindings are installed (the production bug)', () => {
    // Exactly the state CheatWorker.ts is in when it calls loadCheatScript.
    const cell: BindingCell = { mem: null, act: null, human: null };
    const human = forward(cell, 'human') as { missChance(p: number): unknown };

    // This is what `TRIGGERBOT_SOURCE`'s module body does on line 3.
    expect(() => human.missChance(0.12)).toThrow(/before bindings were installed/);
  });

  it('works once bindings are installed — proving timing, not the API, is the fault', () => {
    const cell: BindingCell = { mem: null, act: null, human: null };
    const human = forward(cell, 'human') as { missChance(p: number): (f: boolean) => boolean };

    cell.human = { missChance: () => (intendedFire: boolean) => intendedFire };

    expect(() => human.missChance(0.12)).not.toThrow();
  });

  it('a module body that only DEFINES tick() never touches the cell — why wallhack survived', () => {
    const cell: BindingCell = { mem: null, act: null, human: null };
    const mem = forward(cell, 'mem') as { entities(): unknown[] };

    // Deferring every SDK read into a closure is the shape wallhack, aimbot
    // and spinbot all happen to have.
    const tick = (): unknown[] => mem.entities();

    expect(() => tick).not.toThrow();
    // ...and it only fails if actually CALLED before install:
    expect(() => tick()).toThrow(/before bindings were installed/);

    cell.mem = { entities: () => [{ id: 'e1' }] };
    expect(tick()).toEqual([{ id: 'e1' }]);
  });
});

describe('CheatWorker load-time bindings (the fix)', () => {
  it('installs `human` before the module body runs, so a top-level launderer loads', async () => {
    // Mirrors handleLoad's cell after the fix. `human` must be live at
    // import; `mem`/`act` must NOT be, because neither has a coherent
    // value outside a tick.
    const { createHumanApi } = await import('@flagged/sdk');
    const cell: BindingCell = { mem: null, act: null, human: createHumanApi(1234) };

    const human = forward(cell, 'human') as { missChance(p: number): (f: boolean) => boolean };
    const withheld = human.missChance(0.12);

    expect(typeof withheld).toBe('function');
    expect(typeof withheld(true)).toBe('boolean');
  });

  it('still refuses `mem`/`act` at module scope — those are genuinely per-tick', async () => {
    const { createHumanApi } = await import('@flagged/sdk');
    const cell: BindingCell = { mem: null, act: null, human: createHumanApi(1234) };

    const mem = forward(cell, 'mem') as { entities(): unknown[] };
    const act = forward(cell, 'act') as { fire(): void };

    expect(() => mem.entities()).toThrow(/before bindings were installed/);
    expect(() => act.fire()).toThrow(/before bindings were installed/);
  });
});
