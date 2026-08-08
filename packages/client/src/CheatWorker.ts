/**
 * Web Worker host (§6.4): runs the player's `CheatScript` per tick inside a
 * hardened sandbox — frozen API, no network/DOM, seeded RNG (never
 * `Math.random()`), ~8ms per-tick time budget, forfeit on timeout/throw.
 *
 * This file is the module that actually executes as the Worker's entry
 * point (loaded from the main thread via
 * `new Worker(new URL('./CheatWorker.ts', import.meta.url), { type: 'module' })`).
 * It owns only message-loop plumbing; hardening lives in `sandbox/harden.ts`,
 * script loading/execution in `sandbox/scriptRunner.ts` — kept separate so
 * each piece is independently testable without spinning up a real Worker.
 *
 * Message protocol (see `WorkerInboundMessage`/`WorkerOutboundMessage`
 * below — the single source of truth for both sides of the boundary):
 *   main -> worker: `load` (script source + seed), `tick` (this tick's
 *     honest view + self state + full WorldState + live PlayerInput draft
 *     to blend onto).
 *   worker -> main: `ready` (load succeeded), `loadError`, `result` (the
 *     modified PlayerInput + recoil-comp side channel for this tick), or
 *     `forfeit` (script threw or blew the time budget — the host should
 *     treat the round as forfeit for this player, per §6.4).
 *
 * Host-side watchdog note: a script stuck in a synchronous infinite loop
 * cannot be preempted from inside its own thread (see `scriptRunner.ts`'s
 * header). The caller that owns this Worker MUST run its own
 * `setTimeout`-based watchdog per tick and call `worker.terminate()` if no
 * `result`/`forfeit` message arrives in time — that is the only way to
 * actually kill a hung script. This file cannot do that to itself.
 */

import { createActApi, createHumanApi, createMemApi } from '@flagged/sdk';
import {
  SIM_CONSTANTS,
  type PlayerInput,
  type PlayerView,
  type SelfView,
  type Vec3,
  type WorldState
} from '@flagged/sim';
import { hardenGlobalScope } from './sandbox/harden.js';
import { createSeededRandom } from './sandbox/seededRandom.js';
import {
  loadCheatScript,
  runTickWithBudget,
  type LoadedCheatScript,
  type SdkBindingCell
} from './sandbox/scriptRunner.js';

export interface WorkerLoadMessage {
  readonly type: 'load';
  readonly scriptSource: string;
  /** Seed for BOTH `Math.random` replacement and `human.*` laundering — must match the match's seed for replay bit-exactness. */
  readonly seed: number;
}

export interface WorkerTickMessage {
  readonly type: 'tick';
  readonly tick: number;
  readonly view: PlayerView;
  readonly me: SelfView;
  readonly state: WorldState;
  /** The human's own live input for this tick, BEFORE any cheat write — `act.*` writes blend onto this, they don't start from a blank slate. */
  readonly organicInput: PlayerInput;
}

export type WorkerInboundMessage = WorkerLoadMessage | WorkerTickMessage;

export interface WorkerReadyMessage {
  readonly type: 'ready';
  readonly name: string;
}

export interface WorkerLoadErrorMessage {
  readonly type: 'loadError';
  readonly error: string;
}

export interface WorkerResultMessage {
  readonly type: 'result';
  readonly tick: number;
  readonly input: PlayerInput;
  readonly recoilComp: number;
  readonly elapsedMs: number;
}

export interface WorkerForfeitMessage {
  readonly type: 'forfeit';
  readonly tick: number;
  readonly reason: string;
  readonly elapsedMs: number;
}

export type WorkerOutboundMessage =
  | WorkerReadyMessage
  | WorkerLoadErrorMessage
  | WorkerResultMessage
  | WorkerForfeitMessage;

/** Everything about running a loaded script that needs to survive across ticks within one match. */
interface RunningScript {
  readonly script: LoadedCheatScript;
  /**
   * `setup()`'s return value. Per `CheatScript`'s ratified signature (§6,
   * `packages/sdk/src/types.ts`), `tick(view, me, state)` does NOT receive
   * this as a parameter — `state` there is the full authoritative
   * `WorldState`. This is kept only so `setup()` is observably called
   * exactly once per load (matching its documented contract); a script
   * that wants scratch state across ticks must capture it in its OWN
   * closure (typically by having `setup()` populate an object the script's
   * `tick` function already closes over), not rely on the host re-injecting
   * it.
   */
  readonly persistent: unknown;
  readonly bindings: SdkBindingCell;
}

/**
 * Constructs the closure that finds the enemy capsule for `act.traceHitsEnemy()`
 * and the wall list for `act`'s wall-occlusion check, both derived from the
 * same `WorldState` the tick message carries — kept here (not in `act.ts`)
 * since only the Worker host knows which of the two players is "self" for a
 * given tick's message.
 */
function enemyCapsuleFrom(state: WorldState, selfId: string) {
  return () => {
    const enemyId = state.playerOrder.find((id) => id !== selfId);
    const enemy = enemyId ? state.players[enemyId] : undefined;
    if (!enemy) return null;
    return {
      base: enemy.pos,
      height: SIM_CONSTANTS.PLAYER_CAPSULE_HEIGHT,
      radius: SIM_CONSTANTS.PLAYER_CAPSULE_RADIUS
    };
  };
}

function wallsFrom(state: WorldState) {
  return () => state.map.walls;
}

let running: RunningScript | null = null;

/** Handle a `load` message: install hardening (once) + load the script fresh (every load call). */
async function handleLoad(msg: WorkerLoadMessage, post: (m: WorkerOutboundMessage) => void): Promise<void> {
  const seeded = createSeededRandom(msg.seed);
  hardenGlobalScope(self as unknown as Parameters<typeof hardenGlobalScope>[0], seeded.next);

  // `human` is installed BEFORE the script's module body runs, because a
  // script may legitimately build a launderer once at module top level
  // rather than rebuilding it every tick:
  //
  //     const withheld = human.missChance(0.12);   // <- module top level
  //     export default { tick() { if (withheld(...)) act.fire(); } };
  //
  // That is the shape `triggerbot` uses, and with all three bindings left
  // null until the first tick the forwarding Proxy threw
  // "human accessed before bindings were installed" at import time — the
  // script failed to LOAD at all. wallhack/aimbot/spinbot only touch the
  // SDK inside `tick()`, which is why they appeared to work and the
  // triggerbot did not.
  //
  // `mem` and `act` stay null here deliberately: both are bound to ONE
  // tick's world state and draft input, so there is no correct value for
  // them at load time. A script that reads them at module scope is asking
  // for a snapshot that cannot exist, and the Proxy's error is the right
  // answer. `human` has no such dependency — it is seeded per tick, but
  // its factories are pure — so a load-time instance is coherent.
  const bindings: SdkBindingCell = {
    mem: null,
    act: null,
    human: createHumanApi(msg.seed)
  };

  try {
    const script = await loadCheatScript({ scriptSource: msg.scriptSource, bindings });
    const persistent = script.setup();
    running = { script, persistent, bindings };
    post({ type: 'ready', name: script.name });
  } catch (err) {
    running = null;
    const message = err instanceof Error ? err.message : String(err);
    post({ type: 'loadError', error: message });
  }
}

/** Handle a `tick` message: bind fresh `mem`/`act`/`human` for this tick, run it under budget, report the result. */
function handleTick(msg: WorkerTickMessage, post: (m: WorkerOutboundMessage) => void): void {
  if (!running) {
    post({ type: 'forfeit', tick: msg.tick, reason: 'no script loaded', elapsedMs: 0 });
    return;
  }

  let draftInput: PlayerInput = msg.organicInput;
  let draftRecoil = { amount: 0 };

  const selfId = msg.me.id;
  running.bindings.mem = createMemApi(msg.state, selfId);
  running.bindings.act = createActApi(
    {
      getInput: () => draftInput,
      setInput: (next) => {
        draftInput = next;
      },
      getRecoilComp: () => draftRecoil,
      setRecoilComp: (next) => {
        draftRecoil = next;
      }
    },
    () => msg.me.pos as Vec3,
    enemyCapsuleFrom(msg.state, selfId),
    wallsFrom(msg.state)
  );
  // `human` is deliberately NOT rebuilt here — it is installed once in
  // `handleLoad` and persists for the whole match.
  //
  // The humanizers are stateful ACROSS ticks by design. `reacted()` closes
  // over a synthetic clock that advances one tick per call and compares it to
  // a sampled deadline (~180ms = ~5-6 ticks). Rebuilding the api every tick
  // reset that clock to zero on every call, so it advanced 33.3ms, compared
  // against 180ms, and returned false — on every tick, forever. Measured: 0
  // out of 200 ticks (`packages/sdk/test/reactedTiming.test.ts`).
  //
  // `triggerbot` gates firing on `reacted()`, so it never fired a single
  // shot. `smooth()` has the same shape of state (its "current facing"
  // memory), so per-tick recreation silently degraded it into a no-op snap
  // as well.
  //
  // Determinism is preserved: the seed is fixed at load from the match seed,
  // and the humanizers draw from that one seeded stream in tick order, so a
  // replay of the same match produces the same draws.

  // Third argument to tick() is the FULL authoritative WorldState (§6,
  // CheatScript's ratified signature) — NOT setup()'s persistent scratch.
  // A script that wants scratch state across ticks captures whatever
  // setup() returned in its own closure (setup()'s return value is called
  // once and its purpose is exactly that: something for the script's OWN
  // tick closure to have already captured by the time tick() runs, not
  // something the host re-injects as a parameter).
  const result = runTickWithBudget(running.script, msg.view, msg.me, msg.state);

  if (!result.ok) {
    post({
      type: 'forfeit',
      tick: msg.tick,
      reason: result.error ?? 'unknown tick failure',
      elapsedMs: result.elapsedMs
    });
    return;
  }

  post({
    type: 'result',
    tick: msg.tick,
    input: draftInput,
    recoilComp: draftRecoil.amount,
    elapsedMs: result.elapsedMs
  });
}

self.onmessage = (event: MessageEvent<WorkerInboundMessage>) => {
  const msg = event.data;
  const post = (m: WorkerOutboundMessage) => self.postMessage(m);

  if (msg.type === 'load') {
    void handleLoad(msg, post);
    return;
  }
  if (msg.type === 'tick') {
    handleTick(msg, post);
    return;
  }
};
