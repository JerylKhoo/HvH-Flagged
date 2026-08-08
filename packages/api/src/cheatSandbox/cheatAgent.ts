/**
 * Headless cheat-script agent (Task #16). Same `(WorldState, PlayerId,
 * RngState) -> { input, rng }` contract shape as `botAgent.ts`'s `botTick`
 * — this is the seam `ladder.ts` was designed for (see its "stubbed" note,
 * now closed) — but drives a REAL submitted `CheatScript`'s `tick()`
 * running inside the `node:vm` sandbox (`context.ts`/`runner.ts`) instead
 * of hand-written honest-bot logic.
 *
 * Per-tick flow, mirroring `CheatWorker.ts`'s `handleTick` on the browser
 * side:
 *   1. Compute this tick's honest view (`viewFor`) and an "organic" input
 *      (a mild honest-bot baseline — see `organicBaseline.ts`) that the
 *      script's `act.*` writes blend onto, exactly like the browser
 *      sandbox seeds the draft from the human's own live input before
 *      running the script (§6.2 "hybrid-signal insight" — a submitted
 *      cheat is still supposed to be laundering an underlying organic
 *      stream, not appearing from nothing).
 *   2. Bind fresh `mem`/`act`/`human` SDK instances to this tick's frozen
 *      `WorldState` snapshot and install them into the sandbox's binding
 *      cell.
 *   3. Run `tick()` under the time budget. A throw or timeout is a
 *      graceful forfeit for this player (never propagated) — the caller
 *      (`ladder.ts`) is expected to treat a forfeited entrant as an
 *      automatic flag/loss for that match, same as any other forfeit path
 *      in the spec (§6.4, §7.5).
 */

import { createActApi, createHumanApi, createMemApi } from '@flagged/sdk';
import {
  SIM_CONSTANTS,
  viewFor,
  nextFloat,
  type PlayerId,
  type PlayerInput,
  type RngState,
  type Vec3,
  type WorldState
} from '@flagged/sim';
import { loadCheatScript, runTickWithBudget, type LoadedSandboxScript } from './runner.js';
import { buildOrganicInput } from './organicBaseline.js';

export interface CheatAgentLoadResult {
  readonly ok: true;
  readonly agent: CheatAgent;
}
export interface CheatAgentLoadError {
  readonly ok: false;
  readonly error: string;
}

/**
 * One loaded, ready-to-tick cheat script bound to one player for one
 * match. Constructed once per match via `loadCheatAgent`; `tick()` is then
 * called once per sim tick, same cadence as `botTick`.
 */
export class CheatAgent {
  private forfeited = false;
  private forfeitReason: string | null = null;

  constructor(
    private readonly loaded: LoadedSandboxScript,
    private readonly playerId: PlayerId
  ) {}

  get isForfeited(): boolean {
    return this.forfeited;
  }

  get forfeitedReason(): string | null {
    return this.forfeitReason;
  }

  /**
   * Produce this tick's input. Once forfeited, every subsequent call
   * short-circuits to a neutral (no-move, no-fire) input rather than
   * re-entering the sandbox — mirrors `WorkerHost.runTick`'s
   * "already forfeited this round" short-circuit (§6.4: a forfeited round
   * never resumes running the script).
   */
  tick(state: WorldState, rng: RngState): { readonly input: PlayerInput; readonly rng: RngState } {
    if (this.forfeited) {
      return { input: neutralInput(state.tick), rng };
    }

    const view = viewFor(state, this.playerId);
    const self = view.self;
    const organicDraw = buildOrganicInput(state, this.playerId, rng);
    let draftInput: PlayerInput = organicDraw.input;
    const nextRng = organicDraw.rng;
    let draftRecoil = { amount: 0 };

    this.loaded.context.bindings.mem = createMemApi(state, this.playerId);
    this.loaded.context.bindings.act = createActApi(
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
      () => self.pos as Vec3,
      enemyCapsuleFrom(state, this.playerId),
      () => state.map.walls
    );
    this.loaded.context.bindings.human = createHumanApi(state.tick ^ state.rng.seed);

    const result = runTickWithBudget(this.loaded, view, self, state);

    if (!result.ok) {
      this.forfeited = true;
      this.forfeitReason = result.error ?? 'unknown tick failure';
      return { input: neutralInput(state.tick), rng: nextRng };
    }

    // `setRecoilComp` has no field on `PlayerInput` by design (see
    // `sdk/src/act.ts`'s `RecoilDraft` doc) — the headless ladder has no
    // downstream consumer for it yet (no live net layer here), so it is
    // intentionally read-and-discarded rather than smuggled onto
    // `PlayerInput`. Kept as a local read (not `void draftRecoil`) so a
    // future wiring point is obvious without changing this function's
    // signature.
    void draftRecoil;

    return { input: draftInput, rng: nextRng };
  }
}

function neutralInput(tick: number): PlayerInput {
  return { tick: tick + 1, move: { x: 0, z: 0 }, yaw: 0, pitch: 0, fire: false };
}

function enemyCapsuleFrom(state: WorldState, selfId: PlayerId) {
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

/** Re-exported so `loadCheatAgent` can advance a caller-owned RNG stream past setup, matching `botTick`'s "returns the rng it consumed" contract. */
export function drawSeedTick(rng: RngState): { readonly value: number; readonly rng: RngState } {
  return nextFloat(rng);
}

/**
 * Compile + load a submitted cheat's source into a fresh sandbox and
 * return a ready `CheatAgent`, or a load error the caller should treat as
 * an immediate forfeit for this entrant (never a thrown exception — one
 * bad submission cannot take down the ladder run).
 */
export function loadCheatAgent(source: string, playerId: PlayerId, seed: number): CheatAgentLoadResult | CheatAgentLoadError {
  const loaded = loadCheatScript(source, seed);
  if (!loaded.ok) {
    return { ok: false, error: loaded.error };
  }
  return { ok: true, agent: new CheatAgent(loaded.script, playerId) };
}
