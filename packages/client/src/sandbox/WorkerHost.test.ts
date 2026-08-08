import { describe, expect, it, vi } from 'vitest';
import { WorkerHost, WATCHDOG_TIMEOUT_MS } from './WorkerHost.js';
import type { PlayerInput, PlayerView, SelfView, WorldState } from '@flagged/sim';

/**
 * Minimal fake `Worker` implementing just the surface `WorkerHost` touches
 * (`postMessage`, `addEventListener('message', ...)`, `removeEventListener`,
 * `terminate`). Two behaviors are exercised across the suite below:
 *   - a "well-behaved" fake that answers every `tick` message immediately
 *   - a "hung" fake that NEVER answers a `tick` message (simulating a
 *     script stuck in a synchronous infinite loop, which never gets a
 *     chance to postMessage back) — this is what proves the host-side
 *     watchdog in `WorkerHost.ts` is the thing that actually kills it,
 *     since nothing inside such a Worker could ever self-report.
 */
class FakeWorker {
  listeners: Array<(event: MessageEvent) => void> = [];
  terminated = false;
  posted: unknown[] = [];

  constructor(private readonly behavior: 'echoResult' | 'hang' | 'echoReady') {}

  addEventListener(_type: 'message', cb: (event: MessageEvent) => void): void {
    this.listeners.push(cb);
  }

  removeEventListener(_type: 'message', cb: (event: MessageEvent) => void): void {
    this.listeners = this.listeners.filter((l) => l !== cb);
  }

  postMessage(msg: unknown): void {
    this.posted.push(msg);
    const typed = msg as { type: string };

    if (typed.type === 'load') {
      this.emit({ type: 'ready', name: 'fake-script' });
      return;
    }

    if (typed.type === 'tick') {
      if (this.behavior === 'hang') {
        return; // Never responds — this is the case the watchdog must catch.
      }
      this.emit({
        type: 'result',
        tick: (typed as unknown as { tick: number }).tick,
        input: { tick: 1, move: { x: 0, z: 0 }, yaw: 0, pitch: 0, fire: false },
        recoilComp: 0,
        elapsedMs: 1
      });
    }
  }

  terminate(): void {
    this.terminated = true;
  }

  protected emit(data: unknown): void {
    for (const cb of [...this.listeners]) {
      cb({ data } as MessageEvent);
    }
  }
}

const dummyView = {} as PlayerView;
const dummyMe = { id: 'p1', pos: { x: 0, y: 0, z: 0 } } as unknown as SelfView;
const dummyState = { tick: 1 } as unknown as WorldState;
const dummyInput: PlayerInput = { tick: 1, move: { x: 0, z: 0 }, yaw: 0, pitch: 0, fire: false };

describe('WorkerHost.runTick — happy path', () => {
  it('resolves with a result when the Worker answers promptly', async () => {
    const fake = new FakeWorker('echoResult');
    const host = new WorkerHost({ createWorker: () => fake as unknown as Worker });
    await host.load('export default {}', 1);

    const outcome = await host.runTick({ tick: 1, view: dummyView, me: dummyMe, state: dummyState, organicInput: dummyInput });
    expect(outcome.kind).toBe('result');
    expect(host.isForfeited).toBe(false);
  });
});

describe('WorkerHost.runTick — watchdog kills a hung sandbox (§6.4 infinite-loop requirement)', () => {
  it('forfeits and terminates the Worker when no response arrives within the watchdog timeout', async () => {
    vi.useFakeTimers();
    try {
      const fake = new FakeWorker('hang');
      const host = new WorkerHost({ createWorker: () => fake as unknown as Worker });
      await host.load('export default {}', 1);

      const outcomePromise = host.runTick({
        tick: 1,
        view: dummyView,
        me: dummyMe,
        state: dummyState,
        organicInput: dummyInput
      });

      // Advance past the watchdog deadline — the hung fake Worker never
      // calls back on its own, so only the timer can resolve this.
      await vi.advanceTimersByTimeAsync(WATCHDOG_TIMEOUT_MS + 1);

      const outcome = await outcomePromise;
      expect(outcome.kind).toBe('forfeit');
      if (outcome.kind === 'forfeit') {
        expect(outcome.reason).toMatch(/did not respond/i);
      }
      expect(fake.terminated).toBe(true);
      expect(host.isForfeited).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a forfeited host refuses further ticks without touching the Worker again', async () => {
    vi.useFakeTimers();
    try {
      const fake = new FakeWorker('hang');
      const host = new WorkerHost({ createWorker: () => fake as unknown as Worker });
      await host.load('export default {}', 1);

      const first = host.runTick({ tick: 1, view: dummyView, me: dummyMe, state: dummyState, organicInput: dummyInput });
      await vi.advanceTimersByTimeAsync(WATCHDOG_TIMEOUT_MS + 1);
      await first;

      const postedBefore = fake.posted.length;
      const second = await host.runTick({ tick: 2, view: dummyView, me: dummyMe, state: dummyState, organicInput: dummyInput });
      expect(second.kind).toBe('forfeit');
      // The replacement Worker (post-terminate) should not have been sent
      // a tick message either — a forfeited round stays forfeited (§7.5:
      // a flagged/forfeit round is a loss, it does not get retried mid-round).
      expect(fake.posted.length).toBe(postedBefore);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('WorkerHost.load', () => {
  it('resolves ok:false on a loadError message instead of throwing', async () => {
    class LoadErrorWorker extends FakeWorker {
      override postMessage(msg: unknown): void {
        const typed = msg as { type: string };
        if (typed.type === 'load') {
          this.emit({ type: 'loadError', error: 'SyntaxError: bad script' });
        }
      }
    }
    const fake = new LoadErrorWorker('echoReady');
    const host = new WorkerHost({ createWorker: () => fake as unknown as Worker });
    const result = await host.load('this is not valid', 1);
    expect(result.ok).toBe(false);
  });
});
