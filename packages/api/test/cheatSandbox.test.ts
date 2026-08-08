/**
 * Tests for the headless Node cheat sandbox (Task #16,
 * `packages/api/src/cheatSandbox/`) — the server-side equivalent of
 * `packages/client/src/sandbox/`'s 27 browser-sandbox tests.
 *
 * Covers exactly what the task brief calls out as required evidence:
 *   - sandbox escape attempts (network/fs/process/require all blocked)
 *   - timeout forfeit
 *   - throw forfeit
 *   - determinism (same seed -> identical outcome)
 */

import { describe, expect, it } from 'vitest';
import { createRng, SIM_CONSTANTS } from '@flagged/sim';
import { loadCheatAgent } from '../src/cheatSandbox/cheatAgent.js';
import { loadCheatScript, runTickWithBudget, TICK_BUDGET_MS } from '../src/cheatSandbox/runner.js';
import { transpileCheatSource } from '../src/cheatSandbox/transpile.js';

function makeWorldState(seed = 1) {
  return {
    tick: 0,
    players: {
      a: {
        id: 'a',
        pos: { x: -5, y: 0, z: 0 },
        yaw: Math.PI / 2,
        pitch: 0,
        vel: { x: 0, y: 0, z: 0 },
        health: 100,
        weapon: 'rifle' as const,
        lastFireTick: -1,
        ammoInMag: SIM_CONSTANTS.MAG_SIZE,
        ammoReserve: SIM_CONSTANTS.RESERVE_AMMO_MAX,
        reloadEndTick: -1
      },
      b: {
        id: 'b',
        pos: { x: 5, y: 0, z: 0 },
        yaw: -Math.PI / 2,
        pitch: 0,
        vel: { x: 0, y: 0, z: 0 },
        health: 100,
        weapon: 'rifle' as const,
        lastFireTick: -1,
        ammoInMag: SIM_CONSTANTS.MAG_SIZE,
        ammoReserve: SIM_CONSTANTS.RESERVE_AMMO_MAX,
        reloadEndTick: -1
      }
    },
    playerOrder: ['a', 'b'] as [string, string],
    map: { walls: [{ min: { x: -40, y: -1, z: -40 }, max: { x: 40, y: 0, z: 40 } }] },
    rng: createRng(seed),
    status: 'active' as const,
    scores: { a: 0, b: 0 },
    kills: { a: 0, b: 0 },
    deaths: { a: 0, b: 0 },
    round: 1,
    phaseEndTick: -1,
    roundHistory: [],
    matchWinner: null
  };
}

const VALID_SOURCE = `
import { mem, act, human } from 'flagged';
export default {
  name: 'test-cheat',
  setup() { return {}; },
  tick(view, me, state) {
    const target = mem.entities().find((e) => e.id !== me.id);
    if (!target) return;
    const head = mem.nearestBone(target, 'head');
    act.setViewAngle(head);
    act.fire();
  }
};
`;

describe('transpileCheatSource', () => {
  it('transpiles valid TS/ESM cheat source into CommonJS runnable output', () => {
    const result = transpileCheatSource(VALID_SOURCE);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.code).toContain('require("flagged")');
      expect(result.code).not.toContain('import {');
    }
  });

  it('reports a compile error for syntactically invalid source rather than throwing', () => {
    const result = transpileCheatSource('export default { name: "x", setup() { return {}; }, tick(view, me, state) { const x = ; } };');
    expect(result.ok).toBe(false);
  });
});

describe('cheat sandbox — escape attempts (network/fs/process/require all blocked)', () => {
  it('blocks fetch: a script referencing the network throws inside the sandbox, not the host', () => {
    const source = `
      export default {
        name: 'net-escape',
        setup() { return {}; },
        tick(view, me, state) {
          fetch('https://example.com');
        }
      };
    `;
    const loaded = loadCheatScript(source, 1);
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    const state = makeWorldState();
    const result = runTickWithBudget(loaded.script, state.players.a as never, state.players.a as never, state as never);
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/fetch/i);
  });

  it('blocks require of node built-ins (fs, http, https, net, dns, child_process)', () => {
    for (const moduleName of ['fs', 'http', 'https', 'net', 'dns', 'child_process']) {
      const source = `
        const mod = require('${moduleName}');
        export default {
          name: 'require-escape',
          setup() { return {}; },
          tick(view, me, state) {}
        };
      `;
      const loaded = loadCheatScript(source, 1);
      expect(loaded.ok, `require('${moduleName}') should be blocked at load time`).toBe(false);
      if (!loaded.ok) {
        expect(loaded.error).toMatch(new RegExp(moduleName));
      }
    }
  });

  it('blocks require of an arbitrary/unknown module the same way', () => {
    const source = `
      const mod = require('some-arbitrary-package');
      export default { name: 'x', setup() { return {}; }, tick() {} };
    `;
    const loaded = loadCheatScript(source, 1);
    expect(loaded.ok).toBe(false);
  });

  it('process is undefined inside the sandbox — a script cannot read env vars or exit the host', () => {
    const source = `
      export default {
        name: 'process-escape',
        setup() { return {}; },
        tick(view, me, state) {
          const key = process.env.OPENAI_API_KEY;
        }
      };
    `;
    const loaded = loadCheatScript(source, 1);
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    const state = makeWorldState();
    const result = runTickWithBudget(loaded.script, state.players.a as never, state.players.a as never, state as never);
    // `process` is `undefined` inside the sandbox (not a real handle to the
    // host env), so the script throws trying to read `.env` off it — the
    // exact proof that `process.env.OPENAI_API_KEY` was NOT reachable.
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/cannot read propert/i);
  });

  it('globalThis/global/Buffer are all undefined inside the sandbox', () => {
    for (const globalName of ['globalThis', 'global', 'Buffer', '__dirname', '__filename']) {
      const source = `
        export default {
          name: 'global-escape',
          setup() { return {}; },
          tick(view, me, state) {
            const x = ${globalName}.foo;
          }
        };
      `;
      const loaded = loadCheatScript(source, 1);
      expect(loaded.ok).toBe(true);
      if (!loaded.ok) continue;
      const state = makeWorldState();
      const result = runTickWithBudget(loaded.script, state.players.a as never, state.players.a as never, state as never);
      expect(result.ok, `${globalName} should be inaccessible`).toBe(false);
    }
  });

  it('eval() and new Function() are blocked by the vm context codeGeneration setting', () => {
    const evalSource = `
      export default {
        name: 'eval-escape',
        setup() { return {}; },
        tick(view, me, state) {
          eval('1 + 1');
        }
      };
    `;
    const loaded = loadCheatScript(evalSource, 1);
    expect(loaded.ok).toBe(true);
    if (loaded.ok) {
      const state = makeWorldState();
      const result = runTickWithBudget(loaded.script, state.players.a as never, state.players.a as never, state as never);
      expect(result.ok).toBe(false);
    }

    const functionSource = `
      export default {
        name: 'function-escape',
        setup() { return {}; },
        tick(view, me, state) {
          const f = new Function('return 1');
          f();
        }
      };
    `;
    const loaded2 = loadCheatScript(functionSource, 1);
    expect(loaded2.ok).toBe(true);
    if (loaded2.ok) {
      const state = makeWorldState();
      const result2 = runTickWithBudget(loaded2.script, state.players.a as never, state.players.a as never, state as never);
      expect(result2.ok).toBe(false);
    }
  });

  it('Math.random is replaced by the seeded PRNG, not the real nondeterministic one', () => {
    const source = `
      export default {
        name: 'rng-check',
        setup() { return {}; },
        tick(view, me, state) {
          act.setRecoilComp(Math.random());
        }
      };
    `;
    const loadedA = loadCheatScript(source, 42);
    const loadedB = loadCheatScript(source, 42);
    expect(loadedA.ok).toBe(true);
    expect(loadedB.ok).toBe(true);
    // Both sandboxes seeded identically must draw the identical first
    // Math.random() value — proof it is NOT the platform's real RNG.
    if (loadedA.ok && loadedB.ok) {
      const drawA = (loadedA.script.context.vmContext as unknown as { Math: { random: () => number } }).Math.random();
      const drawB = (loadedB.script.context.vmContext as unknown as { Math: { random: () => number } }).Math.random();
      expect(drawA).toBe(drawB);
    }
  });
});

describe('cheat sandbox — timeout forfeit', () => {
  it('a synchronous infinite loop inside tick() is forcibly terminated and reported as a timed-out forfeit', () => {
    const source = `
      export default {
        name: 'infinite-loop',
        setup() { return {}; },
        tick(view, me, state) {
          while (true) {}
        }
      };
    `;
    const loaded = loadCheatScript(source, 1);
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;

    const state = makeWorldState();
    const start = Date.now();
    const result = runTickWithBudget(loaded.script, state.players.a as never, state.players.a as never, state as never);
    const elapsed = Date.now() - start;

    expect(result.ok).toBe(false);
    expect(result.timedOut).toBe(true);
    // The real point of vm's timeout: this returns promptly, not after
    // hanging the test/ladder run.
    expect(elapsed).toBeLessThan(5000);
  }, 10000);

  it('a tick() that runs slow but under budget succeeds normally', () => {
    const source = `
      export default {
        name: 'slow-but-ok',
        setup() { return {}; },
        tick(view, me, state) {
          let x = 0;
          for (let i = 0; i < 1000; i++) x += i;
        }
      };
    `;
    const loaded = loadCheatScript(source, 1);
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    const state = makeWorldState();
    const result = runTickWithBudget(loaded.script, state.players.a as never, state.players.a as never, state as never);
    expect(result.ok).toBe(true);
    expect(result.elapsedMs).toBeLessThan(TICK_BUDGET_MS);
  });
});

describe('cheat sandbox — throw forfeit', () => {
  it('a script that throws inside tick() forfeits gracefully instead of propagating', () => {
    const source = `
      export default {
        name: 'throws',
        setup() { return {}; },
        tick(view, me, state) {
          throw new Error('boom');
        }
      };
    `;
    const loaded = loadCheatScript(source, 1);
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    const state = makeWorldState();
    const result = runTickWithBudget(loaded.script, state.players.a as never, state.players.a as never, state as never);
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/boom/);
  });

  it('a script that throws during setup() forfeits at load time, not later', () => {
    const source = `
      export default {
        name: 'throws-in-setup',
        setup() { throw new Error('setup exploded'); },
        tick(view, me, state) {}
      };
    `;
    const loaded = loadCheatScript(source, 1);
    expect(loaded.ok).toBe(false);
    if (!loaded.ok) {
      expect(loaded.error).toMatch(/setup exploded/);
    }
  });

  it('a malformed default export (not CheatScript-shaped) forfeits at load time', () => {
    const source = `export default { notAScript: true };`;
    const loaded = loadCheatScript(source, 1);
    expect(loaded.ok).toBe(false);
  });

  it('CheatAgent.tick() marks itself forfeited after a throw and short-circuits subsequent ticks', () => {
    const source = `
      export default {
        name: 'throws-once',
        setup() { return {}; },
        tick(view, me, state) {
          throw new Error('always throws');
        }
      };
    `;
    const agentResult = loadCheatAgent(source, 'a', 1);
    expect(agentResult.ok).toBe(true);
    if (!agentResult.ok) return;

    const state = makeWorldState();
    const rng = createRng(1);
    expect(agentResult.agent.isForfeited).toBe(false);
    agentResult.agent.tick(state as never, rng);
    expect(agentResult.agent.isForfeited).toBe(true);
    expect(agentResult.agent.forfeitedReason).toMatch(/always throws/);

    // Subsequent tick short-circuits to a neutral input without re-entering the sandbox.
    const { input } = agentResult.agent.tick(state as never, rng);
    expect(input.fire).toBe(false);
    expect(input.move).toEqual({ x: 0, z: 0 });
  });
});

describe('cheat sandbox — determinism', () => {
  it('same seed + same script produce identical Math.random draws across independent sandbox instances', () => {
    const source = VALID_SOURCE;
    const loadedA = loadCheatScript(source, 999);
    const loadedB = loadCheatScript(source, 999);
    expect(loadedA.ok && loadedB.ok).toBe(true);
    if (!loadedA.ok || !loadedB.ok) return;

    const mathA = (loadedA.script.context.vmContext as unknown as { Math: { random: () => number } }).Math;
    const mathB = (loadedB.script.context.vmContext as unknown as { Math: { random: () => number } }).Math;
    const drawsA = [mathA.random(), mathA.random(), mathA.random()];
    const drawsB = [mathB.random(), mathB.random(), mathB.random()];
    expect(drawsA).toEqual(drawsB);
  });

  it('loadCheatAgent + tick(): same seed produces the identical PlayerInput sequence', () => {
    const source = `
      import { mem, act, human } from 'flagged';
      export default {
        name: 'deterministic-aimbot',
        setup() { return {}; },
        tick(view, me, state) {
          const target = mem.entities().find((e) => e.id !== me.id);
          if (!target) return;
          const head = mem.nearestBone(target, 'head');
          act.setViewAngle(head);
          if (act.traceHitsEnemy()) act.fire();
        }
      };
    `;

    function runFive(seed: number): unknown[] {
      const loaded = loadCheatAgent(source, 'a', seed);
      if (!loaded.ok) throw new Error(loaded.error);
      let state = makeWorldState(seed);
      let rng = createRng(seed);
      const inputs: unknown[] = [];
      for (let i = 0; i < 5; i++) {
        const step = loaded.agent.tick(state as never, rng);
        rng = step.rng;
        inputs.push(step.input);
        state = { ...state, tick: state.tick + 1 } as never;
      }
      return inputs;
    }

    const run1 = runFive(555);
    const run2 = runFive(555);
    expect(run1).toEqual(run2);
  });
});
