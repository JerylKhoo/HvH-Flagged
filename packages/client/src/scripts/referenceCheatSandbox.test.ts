import { describe, expect, it } from 'vitest';
import { createActApi, createHumanApi, createMemApi, type ActApi, type HumanApi, type MemApi } from '@flagged/sdk';
import { SIM_CONSTANTS, createRng, type PlayerInput, type PlayerView, type WorldState } from '@flagged/sim';
import { rewriteFlaggedImport, runTickWithBudget, type LoadedCheatScript } from '../sandbox/scriptRunner.js';
import { REFERENCE_CHEAT_SOURCES } from './referenceCheatSources.js';

/**
 * Proves the four paste-ready reference-cheat sources actually RUN through
 * the real sandbox machinery `CheatWorker.ts` uses in production
 * (`rewriteFlaggedImport` + dynamic ES module import of untrusted script
 * text + `runTickWithBudget`'s per-tick budget/error handling) — not merely
 * that they typecheck, and not just the separate factory-pattern proof in
 * `packages/sdk/test/referenceCheats.test.ts` (which calls the `tick()`
 * BODY directly without ever parsing the paste-ready module text).
 *
 * ENVIRONMENT NOTE: `scriptRunner.ts`'s production `loadCheatScript` builds
 * `blob:` URLs (`Blob` + `URL.createObjectURL`), which only resolve inside
 * a real browser/Worker's ESM loader — Node's `import()` rejects the
 * `blob:` scheme outright (`ERR_UNSUPPORTED_ESM_URL_SCHEME`), which is
 * exactly why this repo's existing `WorkerHost.test.ts` drives a FAKE
 * `Worker` rather than a real one, and `scriptRunner.test.ts` never calls
 * `loadCheatScript` itself. This test uses the same `rewriteFlaggedImport`
 * export `loadCheatScript` uses, but resolves the untrusted script text
 * via a `data:` URL instead of a `blob:` one — Node's ESM loader DOES
 * support `data:` imports — so the exact same "rewrite the `'flagged'`
 * specifier, then dynamically import untrusted module text, then validate
 * the CheatScript-shaped default export" pipeline runs for real, just over
 * a transport substitution forced by the headless test environment. The
 * shim-module/binding-cell mechanism (`buildShimModuleUrl` in
 * `scriptRunner.ts`) is internal to `loadCheatScript` and not reproducible
 * from outside it without a `blob:`-capable loader, so this test supplies
 * live `mem`/`act`/`human` directly as a `data:` shim module instead —
 * same shape, same live-binding-forwarding technique, different URL
 * scheme.
 */

/**
 * Monotonic counter so each call gets a UNIQUE global-binding key and a
 * byte-distinct `data:` URL. Node's ESM loader caches modules by URL
 * (matching real browser/Worker `import()` semantics for `blob:`/`data:`
 * URLs too) — reusing the exact same shim source across multiple calls in
 * one test file would silently return the FIRST call's cached module
 * (frozen to that call's `mem`/`act`/`human` instances) on every
 * subsequent call. A per-call nonce in both the global key and the module
 * source text defeats that cache, matching production's real behavior
 * where every `loadCheatScript()` call builds a fresh `Blob`/`URL` (a new
 * object identity every time, never reused).
 */
let shimCallCounter = 0;

function buildLiveShimDataUrl(bindings: { mem: MemApi; act: ActApi; human: HumanApi }): string {
  // Mirrors buildShimModuleUrl in scriptRunner.ts's live-binding-forwarding
  // technique, but closes over the bindings directly (no cross-Blob-URL
  // global needed) since this all runs in one Node process/module graph.
  shimCallCounter += 1;
  const bindingKey = `__testFlaggedSdkBindings_${shimCallCounter}`;
  (globalThis as unknown as Record<string, unknown>)[bindingKey] = bindings;
  const source = `
    // nonce: ${shimCallCounter}
    const cell = globalThis.${bindingKey};
    export const mem = cell.mem;
    export const act = cell.act;
    export const human = cell.human;
  `;
  return `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`;
}

async function loadViaRealPipeline(scriptSource: string, bindings: { mem: MemApi; act: ActApi; human: HumanApi }): Promise<LoadedCheatScript> {
  const shimUrl = buildLiveShimDataUrl(bindings);
  // The exact export scriptRunner.ts's real loadCheatScript uses to rewrite
  // the `'flagged'` specifier — unmodified, proving the paste-ready source
  // is valid input to the real rewrite step.
  const rewritten = rewriteFlaggedImport(scriptSource, shimUrl);
  shimCallCounter += 1;
  const scriptUrl = `data:text/javascript;base64,${Buffer.from(`// nonce: ${shimCallCounter}\n${rewritten}`).toString('base64')}`;
  const mod = (await import(/* @vite-ignore */ scriptUrl)) as { default?: unknown };
  const candidate = mod.default;
  if (
    !candidate ||
    typeof candidate !== 'object' ||
    typeof (candidate as { name?: unknown }).name !== 'string' ||
    typeof (candidate as { setup?: unknown }).setup !== 'function' ||
    typeof (candidate as { tick?: unknown }).tick !== 'function'
  ) {
    throw new Error('not a valid CheatScript-shaped default export');
  }
  return candidate as LoadedCheatScript;
}

function makeWorld(): WorldState {
  return {
    tick: 0,
    players: {
      p1: {
        id: 'p1',
        pos: { x: 0, y: 0, z: 0 },
        yaw: Math.PI / 2,
        pitch: 0,
        vel: { x: 0, y: 0, z: 0 },
        health: SIM_CONSTANTS.MAX_HEALTH,
        weapon: 'rifle',
        lastFireTick: -1,
        ammoInMag: SIM_CONSTANTS.MAG_SIZE,
        ammoReserve: SIM_CONSTANTS.RESERVE_AMMO_MAX,
        reloadEndTick: -1
      },
      p2: {
        id: 'p2',
        pos: { x: 5, y: 0, z: 0 },
        yaw: 0,
        pitch: 0,
        vel: { x: 0, y: 0, z: 0 },
        health: SIM_CONSTANTS.MAX_HEALTH,
        weapon: 'rifle',
        lastFireTick: -1,
        ammoInMag: SIM_CONSTANTS.MAG_SIZE,
        ammoReserve: SIM_CONSTANTS.RESERVE_AMMO_MAX,
        reloadEndTick: -1
      }
    },
    playerOrder: ['p1', 'p2'],
    map: { walls: [] },
    rng: createRng(7),
    status: 'active',
    scores: {},
    kills: {},
    deaths: {},
    round: 1,
    phaseEndTick: -1,
    roundHistory: [],
    matchWinner: null
  };
}

function viewFor(state: WorldState, enemyVisible: boolean): PlayerView {
  const self = state.players.p1!;
  const enemy = state.players.p2!;
  return {
    tick: state.tick,
    self,
    visibleEnemies: enemyVisible
      ? [{ id: enemy.id, pos: enemy.pos, yaw: enemy.yaw, pitch: enemy.pitch, health: enemy.health, weapon: enemy.weapon }]
      : [],
    map: state.map,
    status: state.status,
    scores: state.scores
  };
}

function findSource(name: string): string {
  const entry = REFERENCE_CHEAT_SOURCES.find((c) => c.name === name);
  if (!entry) throw new Error(`no reference cheat source named ${name}`);
  return entry.source;
}

describe('reference-cheat paste-ready sources run through the real sandbox pipeline', () => {
  it('every REFERENCE_CHEAT_SOURCES entry loads as a valid CheatScript via rewriteFlaggedImport + dynamic import', async () => {
    for (const { name, source } of REFERENCE_CHEAT_SOURCES) {
      const state = makeWorld();
      const draft: { input: PlayerInput; recoil: { amount: number } } = {
        input: { tick: 1, move: { x: 0, z: 0 }, yaw: 0.1, pitch: -0.05, fire: false },
        recoil: { amount: 0 }
      };
      const mem = createMemApi(state, 'p1');
      const act = createActApi(
        {
          getInput: () => draft.input,
          setInput: (next) => {
            draft.input = next;
          },
          getRecoilComp: () => draft.recoil,
          setRecoilComp: (next) => {
            draft.recoil = next;
          }
        },
        () => state.players.p1!.pos,
        () => ({ base: state.players.p2!.pos, height: SIM_CONSTANTS.PLAYER_CAPSULE_HEIGHT, radius: SIM_CONSTANTS.PLAYER_CAPSULE_RADIUS }),
        () => state.map.walls
      );
      const human = createHumanApi(1);

      const script = await loadViaRealPipeline(source, { mem, act, human });
      expect(script.name).toBe(name);
      expect(typeof script.setup).toBe('function');
      expect(typeof script.tick).toBe('function');

      script.setup();
      // Run through the real per-tick budget/error-handling wrapper
      // (runTickWithBudget), unmodified — this is what CheatWorker.ts calls
      // in production.
      const view = viewFor(state, true);
      const result = runTickWithBudget(script, view, state.players.p1!, state);
      expect(result.ok).toBe(true);
      expect(result.elapsedMs).toBeLessThan(50); // generous vs the real 8ms budget — proves no runaway loop
    }
  });

  it('wallhack runs clean through the pipeline and never mutates the draft input', async () => {
    const state = makeWorld();
    const initialInput: PlayerInput = { tick: 1, move: { x: 0.2, z: 0.1 }, yaw: 0.33, pitch: -0.1, fire: false };
    const draft = { input: initialInput, recoil: { amount: 0 } };
    const mem = createMemApi(state, 'p1');
    const act = createActApi(
      {
        getInput: () => draft.input,
        setInput: (next) => {
          draft.input = next;
        },
        getRecoilComp: () => draft.recoil,
        setRecoilComp: (next) => {
          draft.recoil = next;
        }
      },
      () => state.players.p1!.pos,
      () => null,
      () => []
    );
    const human = createHumanApi(1);

    const script = await loadViaRealPipeline(findSource('wallhack'), { mem, act, human });
    script.setup();
    const result = runTickWithBudget(script, viewFor(state, false), state.players.p1!, state);

    expect(result.ok).toBe(true);
    expect(draft.input).toEqual(initialInput); // untouched — proves the real module never called act.*
  });

  it('spinbot runs through the pipeline and produces a transmitted yaw that sweeps across ticks', async () => {
    const state = makeWorld();
    const draft = { input: { tick: 1, move: { x: 0, z: 0 }, yaw: 0, pitch: 0, fire: false } as PlayerInput, recoil: { amount: 0 } };
    const mem = createMemApi(state, 'p1');
    const act = createActApi(
      {
        getInput: () => draft.input,
        setInput: (next) => {
          draft.input = next;
        },
        getRecoilComp: () => draft.recoil,
        setRecoilComp: (next) => {
          draft.recoil = next;
        }
      },
      () => state.players.p1!.pos,
      () => null,
      () => []
    );
    const human = createHumanApi(1);

    const script = await loadViaRealPipeline(findSource('spinbot'), { mem, act, human });
    script.setup();

    const observedYaws: number[] = [];
    for (let t = 0; t < 30; t++) {
      const tickedState = { ...state, tick: t };
      const view = { ...viewFor(tickedState, false), tick: t };
      const result = runTickWithBudget(script, view, state.players.p1!, tickedState);
      expect(result.ok).toBe(true);
      observedYaws.push(draft.input.yaw);
    }

    const min = Math.min(...observedYaws);
    const max = Math.max(...observedYaws);
    expect(max - min).toBeGreaterThan(Math.PI);
  });
});
