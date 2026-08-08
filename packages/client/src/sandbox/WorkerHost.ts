/**
 * Main-thread owner of one `CheatWorker` instance (§6.4). Two jobs:
 *   1. Provide a typed `load()`/`runTick()` API over `CheatWorker.ts`'s
 *      postMessage protocol, so callers (`Editor.tsx`, the game loop) never
 *      touch raw `Worker` messages.
 *   2. Own the watchdog: `CheatWorker.ts`'s own per-tick budget can only
 *      catch a script that THREW or returned slow — a script stuck in a
 *      synchronous infinite loop never posts back at all, and nothing
 *      inside that Worker's own thread can interrupt it. This class is the
 *      thing that actually kills it, by racing every `runTick()` against a
 *      timer and calling `worker.terminate()` (+ spinning up a fresh
 *      Worker) if the deadline passes with no response.
 */

import type {
  WorkerForfeitMessage,
  WorkerInboundMessage,
  WorkerLoadErrorMessage,
  WorkerOutboundMessage,
  WorkerReadyMessage,
  WorkerResultMessage
} from '../CheatWorker.js';
import type { PlayerInput, PlayerView, SelfView, WorldState } from '@flagged/sim';

/**
 * Generous vs. the SDK-side ~8ms tick budget (`TICK_BUDGET_MS` in
 * `scriptRunner.ts`): this is the HOST's outer deadline for "did the
 * Worker respond at all," which must cover message-passing overhead on
 * top of the script's own budget, or a merely-slightly-slow (but honest)
 * tick would spuriously terminate the Worker.
 */
export const WATCHDOG_TIMEOUT_MS = 50;

export type WorkerHostOutcome =
  | { readonly kind: 'result'; readonly input: PlayerInput; readonly recoilComp: number; readonly elapsedMs: number }
  | { readonly kind: 'forfeit'; readonly reason: string }
  | { readonly kind: 'loadError'; readonly error: string };

export interface WorkerHostOptions {
  /** Factory so tests can inject a fake `Worker`; production callers omit this and get a real `new Worker(...)`. */
  readonly createWorker?: () => Worker;
}

/** Default production factory: the real Worker, loaded as an ES module. */
function defaultWorkerFactory(): Worker {
  return new Worker(new URL('../CheatWorker.ts', import.meta.url), { type: 'module' });
}

export class WorkerHost {
  private worker: Worker;
  private readonly createWorker: () => Worker;
  private forfeited = false;

  constructor(options: WorkerHostOptions = {}) {
    this.createWorker = options.createWorker ?? defaultWorkerFactory;
    this.worker = this.createWorker();
  }

  /** True once a script hang has been observed — a forfeited round never re-loads a script (§6.4/§7.5: a flagged/forfeit round is a loss). */
  get isForfeited(): boolean {
    return this.forfeited;
  }

  /** Load a script into the sandbox. Resolves with `ready` info or a `loadError` outcome — never throws for a script-authored error. */
  async load(scriptSource: string, seed: number): Promise<{ ok: true; name: string } | { ok: false; error: string }> {
    return new Promise((resolve) => {
      const onMessage = (event: MessageEvent<WorkerOutboundMessage>) => {
        const msg = event.data;
        if (msg.type === 'ready') {
          this.worker.removeEventListener('message', onMessage);
          resolve({ ok: true, name: (msg as WorkerReadyMessage).name });
        } else if (msg.type === 'loadError') {
          this.worker.removeEventListener('message', onMessage);
          resolve({ ok: false, error: (msg as WorkerLoadErrorMessage).error });
        }
      };
      this.worker.addEventListener('message', onMessage);
      const loadMsg: WorkerInboundMessage = { type: 'load', scriptSource, seed };
      this.worker.postMessage(loadMsg);
    });
  }

  /**
   * Run one tick with a hard host-side deadline. On timeout, terminates
   * and replaces the underlying Worker (a hung Worker can never recover —
   * there is no way to cancel a synchronous infinite loop other than
   * killing the thread) and marks this host `forfeited`.
   */
  async runTick(params: {
    readonly tick: number;
    readonly view: PlayerView;
    readonly me: SelfView;
    readonly state: WorldState;
    readonly organicInput: PlayerInput;
  }): Promise<WorkerHostOutcome> {
    if (this.forfeited) {
      return { kind: 'forfeit', reason: 'sandbox already forfeited this round' };
    }

    return new Promise((resolve) => {
      let settled = false;

      const timeoutHandle = setTimeout(() => {
        if (settled) return;
        settled = true;
        this.worker.removeEventListener('message', onMessage);
        this.terminateAndReplace();
        this.forfeited = true;
        resolve({ kind: 'forfeit', reason: `sandbox did not respond within ${WATCHDOG_TIMEOUT_MS}ms (likely an infinite loop)` });
      }, WATCHDOG_TIMEOUT_MS);

      const onMessage = (event: MessageEvent<WorkerOutboundMessage>) => {
        const msg = event.data;
        if (msg.type !== 'result' && msg.type !== 'forfeit') return;
        if (settled) return;
        settled = true;
        clearTimeout(timeoutHandle);
        this.worker.removeEventListener('message', onMessage);

        if (msg.type === 'result') {
          const result = msg as WorkerResultMessage;
          resolve({ kind: 'result', input: result.input, recoilComp: result.recoilComp, elapsedMs: result.elapsedMs });
        } else {
          const forfeit = msg as WorkerForfeitMessage;
          this.forfeited = true;
          resolve({ kind: 'forfeit', reason: forfeit.reason });
        }
      };

      this.worker.addEventListener('message', onMessage);
      const tickMsg: WorkerInboundMessage = {
        type: 'tick',
        tick: params.tick,
        view: params.view,
        me: params.me,
        state: params.state,
        organicInput: params.organicInput
      };
      this.worker.postMessage(tickMsg);
    });
  }

  private terminateAndReplace(): void {
    this.worker.terminate();
    this.worker = this.createWorker();
  }

  dispose(): void {
    this.worker.terminate();
  }
}
