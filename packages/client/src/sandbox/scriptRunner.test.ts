import { describe, expect, it } from 'vitest';
import { rewriteFlaggedImport, runTickWithBudget, TICK_BUDGET_MS, type LoadedCheatScript } from './scriptRunner.js';

function makeScript(tick: LoadedCheatScript['tick'], name = 'test-script'): LoadedCheatScript {
  return { name, setup: () => undefined, tick };
}

describe('runTickWithBudget — the ~8ms per-tick budget (§6.4)', () => {
  it('reports ok for a fast script well under budget', () => {
    const script = makeScript(() => {
      /* no-op — effectively instant */
    });
    const result = runTickWithBudget(script, {}, {}, undefined);
    expect(result.ok).toBe(true);
    expect(result.elapsedMs).toBeLessThan(TICK_BUDGET_MS);
  });

  it('forfeits a script that spins synchronously past the budget (the "infinite loop" case)', () => {
    // A script that busy-loops well past TICK_BUDGET_MS. This is exactly
    // the "infinite loop" tell §6.4 asks to prove gets caught: the script
    // never yields, runs long, and the runner must report it as NOT ok
    // with `timedOut: true` rather than silently accepting the tick.
    const script = makeScript(() => {
      const deadline = performance.now() + TICK_BUDGET_MS * 5;
      while (performance.now() < deadline) {
        // deliberately empty — simulates a hung/infinite-loop cheat script
      }
    });

    const result = runTickWithBudget(script, {}, {}, undefined);
    expect(result.ok).toBe(false);
    expect(result.timedOut).toBe(true);
    expect(result.elapsedMs).toBeGreaterThan(TICK_BUDGET_MS);
    expect(result.error).toMatch(/exceeded/i);
  });

  it('forfeits (does not crash the host) when tick() throws', () => {
    const script = makeScript(() => {
      throw new Error('boom: script tried to do something illegal');
    });
    const result = runTickWithBudget(script, {}, {}, undefined);
    expect(result.ok).toBe(false);
    expect(result.timedOut).toBeFalsy();
    expect(result.error).toMatch(/boom/);
  });

  it('forfeits when tick() calls a hardened-out global (fetch) and that throw propagates as a normal error', () => {
    // Composition proof: harden.ts nulls fetch on the real global scope;
    // this test proves that IF a script reaches for it anyway (say, via a
    // closure that still has a reference), the resulting throw is caught
    // by the same tick-budget error path as any other script error — the
    // sandbox doesn't need a special case for "network attempt," because
    // hardening + the tick runner's try/catch compose into one outcome:
    // forfeit.
    const fakeHardenedFetch = () => {
      throw new Error('flagged sandbox: "fetch" is disabled inside the cheat sandbox (§6.4) — no network, no DOM.');
    };
    const script = makeScript(() => {
      fakeHardenedFetch();
    });
    const result = runTickWithBudget(script, {}, {}, undefined);
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/disabled inside the cheat sandbox/i);
  });

  it('passes view/me/state through to tick() unchanged', () => {
    const view = { tick: 5 };
    const me = { id: 'p1' };
    const state = { engaged: true };
    let received: unknown[] = [];
    const script = makeScript((v, m, s) => {
      received = [v, m, s];
    });
    runTickWithBudget(script, view, me, state);
    expect(received).toEqual([view, me, state]);
  });
});

describe('rewriteFlaggedImport', () => {
  it('rewrites a single-quoted "flagged" specifier to the shim URL', () => {
    const source = `import { mem, act, human } from 'flagged';\nexport default {};`;
    const out = rewriteFlaggedImport(source, 'blob:http://localhost/abc-123');
    expect(out).toContain(`from 'blob:http://localhost/abc-123'`);
    expect(out).not.toContain(`'flagged'`);
  });

  it('rewrites a double-quoted "flagged" specifier', () => {
    const source = `import { mem } from "flagged";`;
    const out = rewriteFlaggedImport(source, 'blob:xyz');
    expect(out).toContain(`'blob:xyz'`);
  });

  it('does not touch unrelated string literals that merely contain the word "flagged"', () => {
    const source = `const msg = "this cheat is not flagged";\nimport { mem } from 'flagged';`;
    const out = rewriteFlaggedImport(source, 'blob:shim');
    expect(out).toContain('"this cheat is not flagged"');
    expect(out).toContain(`from 'blob:shim'`);
  });

  it('rewrites multiple occurrences (e.g. a re-export)', () => {
    const source = `import { mem } from 'flagged';\nexport { act } from 'flagged';`;
    const out = rewriteFlaggedImport(source, 'blob:shim');
    expect(out.match(/blob:shim/g)?.length).toBe(2);
    expect(out).not.toContain(`'flagged'`);
  });
});
