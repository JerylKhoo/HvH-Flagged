import { describe, expect, it, vi } from 'vitest';
import { connectLeaderboardStream, type EventSourceLike } from './leaderboardStream.js';
import type { LeaderboardResponse } from './leaderboardLogic.js';

/** Minimal fake `EventSource` — a plain object implementing `EventSourceLike`, driven manually by the test instead of a real network connection. Mirrors the DOM `EventSource` state model (`readyState`: 0 connecting, 1 open, 2 closed) closely enough for `connectLeaderboardStream`'s branching logic. */
class FakeEventSource implements EventSourceLike {
  onopen: ((this: EventSourceLike, ev: unknown) => unknown) | null = null;
  onerror: ((this: EventSourceLike, ev: unknown) => unknown) | null = null;
  readyState = 0;
  closed = false;
  private readonly listeners = new Map<string, Array<(event: { readonly data: string }) => void>>();

  addEventListener(type: string, listener: (event: { readonly data: string }) => void): void {
    const existing = this.listeners.get(type) ?? [];
    this.listeners.set(type, [...existing, listener]);
  }

  close(): void {
    this.closed = true;
    this.readyState = 2;
  }

  // --- test-driver helpers, not part of EventSourceLike ---

  simulateOpen(): void {
    this.readyState = 1;
    this.onopen?.call(this, {});
  }

  simulateMessage(eventType: string, data: unknown): void {
    for (const listener of this.listeners.get(eventType) ?? []) {
      listener({ data: JSON.stringify(data) });
    }
  }

  simulateRawMessage(eventType: string, rawData: string): void {
    for (const listener of this.listeners.get(eventType) ?? []) {
      listener({ data: rawData });
    }
  }

  simulateTransientError(): void {
    this.readyState = 0; // browser is retrying
    this.onerror?.call(this, {});
  }

  simulateFatalError(): void {
    this.readyState = 2; // browser gave up
    this.onerror?.call(this, {});
  }
}

const sampleResponse: LeaderboardResponse = {
  season: 'v1',
  rows: [
    {
      rank: 1,
      playerId: 'alice',
      displayName: 'Alice',
      rating: 1500,
      rd: 80,
      gamesPlayed: 3,
      wins: 2,
      losses: 1,
      draws: 0,
      winRate: 0.66,
      isProvisional: false,
      survivesDetectorVersion: 'v1'
    }
  ]
};

describe('connectLeaderboardStream', () => {
  it('delivers the initial snapshot pushed by the server', () => {
    let fake!: FakeEventSource;
    const onSnapshot = vi.fn();
    connectLeaderboardStream('http://localhost:3001', { onSnapshot, onFallback: vi.fn() }, (url) => {
      expect(url).toBe('http://localhost:3001/leaderboard/stream');
      fake = new FakeEventSource();
      return fake;
    });

    fake.simulateOpen();
    fake.simulateMessage('leaderboard', sampleResponse);

    expect(onSnapshot).toHaveBeenCalledWith(sampleResponse);
  });

  it('delivers each subsequent push as its own snapshot (no polling, no batching)', () => {
    let fake!: FakeEventSource;
    const onSnapshot = vi.fn();
    connectLeaderboardStream('http://localhost:3001', { onSnapshot, onFallback: vi.fn() }, () => {
      fake = new FakeEventSource();
      return fake;
    });

    fake.simulateOpen();
    fake.simulateMessage('leaderboard', sampleResponse);
    const second: LeaderboardResponse = { season: 'v2', rows: [] };
    fake.simulateMessage('leaderboard', second);

    expect(onSnapshot).toHaveBeenCalledTimes(2);
    expect(onSnapshot).toHaveBeenLastCalledWith(second);
  });

  it('reports connection state transitions for the live indicator', () => {
    let fake!: FakeEventSource;
    const states: string[] = [];
    connectLeaderboardStream(
      'http://localhost:3001',
      { onSnapshot: vi.fn(), onFallback: vi.fn(), onConnectionStateChange: (s) => states.push(s) },
      () => {
        fake = new FakeEventSource();
        return fake;
      }
    );

    expect(states).toEqual(['connecting']);
    fake.simulateOpen();
    expect(states).toEqual(['connecting', 'open']);
  });

  it('falls back when EventSource construction throws (unsupported/blocked environment)', () => {
    const onFallback = vi.fn();
    const onSnapshot = vi.fn();
    const handle = connectLeaderboardStream('http://localhost:3001', { onSnapshot, onFallback }, () => {
      throw new Error('EventSource is not available in this environment.');
    });

    expect(onFallback).toHaveBeenCalledTimes(1);
    expect(onFallback.mock.calls[0]?.[0]).toContain('not available');
    expect(onSnapshot).not.toHaveBeenCalled();
    // Handle must still be safely closable even though nothing opened.
    expect(() => handle.close()).not.toThrow();
  });

  it('falls back when the browser reports the connection permanently closed', () => {
    let fake!: FakeEventSource;
    const onFallback = vi.fn();
    connectLeaderboardStream('http://localhost:3001', { onSnapshot: vi.fn(), onFallback }, () => {
      fake = new FakeEventSource();
      return fake;
    });

    fake.simulateFatalError();

    expect(onFallback).toHaveBeenCalledTimes(1);
  });

  it('does NOT fall back on a transient error while the browser is still retrying (native reconnect)', () => {
    let fake!: FakeEventSource;
    const onFallback = vi.fn();
    const states: string[] = [];
    connectLeaderboardStream(
      'http://localhost:3001',
      { onSnapshot: vi.fn(), onFallback, onConnectionStateChange: (s) => states.push(s) },
      () => {
        fake = new FakeEventSource();
        return fake;
      }
    );

    fake.simulateOpen();
    fake.simulateTransientError(); // readyState stays CONNECTING (0) — the browser is retrying on its own

    expect(onFallback).not.toHaveBeenCalled();
    // UI still reflects the drop (so a "Live" badge disappears) without giving up on the stream.
    expect(states[states.length - 1]).toBe('closed');
  });

  it('recovers to "open" and resumes snapshots after a transient drop reconnects', () => {
    let fake!: FakeEventSource;
    const onSnapshot = vi.fn();
    connectLeaderboardStream('http://localhost:3001', { onSnapshot, onFallback: vi.fn() }, () => {
      fake = new FakeEventSource();
      return fake;
    });

    fake.simulateOpen();
    fake.simulateTransientError();
    // The native EventSource reconnects and starts delivering events again
    // without any code in this module having to drive it.
    fake.simulateMessage('leaderboard', sampleResponse);

    expect(onSnapshot).toHaveBeenCalledWith(sampleResponse);
  });

  it('falls back on an unparseable event payload rather than crashing', () => {
    let fake!: FakeEventSource;
    const onFallback = vi.fn();
    connectLeaderboardStream('http://localhost:3001', { onSnapshot: vi.fn(), onFallback }, () => {
      fake = new FakeEventSource();
      return fake;
    });

    fake.simulateRawMessage('leaderboard', 'not json');

    expect(onFallback).toHaveBeenCalledTimes(1);
    expect(onFallback.mock.calls[0]?.[0]).toContain('unreadable');
  });

  it('falls back on a structurally invalid payload (never trusts data off the wire)', () => {
    let fake!: FakeEventSource;
    const onFallback = vi.fn();
    connectLeaderboardStream('http://localhost:3001', { onSnapshot: vi.fn(), onFallback }, () => {
      fake = new FakeEventSource();
      return fake;
    });

    fake.simulateMessage('leaderboard', { unexpected: 'shape' });

    expect(onFallback).toHaveBeenCalledTimes(1);
    expect(onFallback.mock.calls[0]?.[0]).toContain('malformed');
  });

  it('close() stops further callbacks and is idempotent (no leak, no double-invoke)', () => {
    let fake!: FakeEventSource;
    const onSnapshot = vi.fn();
    const handle = connectLeaderboardStream('http://localhost:3001', { onSnapshot, onFallback: vi.fn() }, () => {
      fake = new FakeEventSource();
      return fake;
    });

    fake.simulateOpen();
    handle.close();
    handle.close(); // must not throw or double-close the underlying source

    expect(fake.closed).toBe(true);

    // Any late event firing after close (e.g. a message already in flight)
    // must not reach the caller.
    fake.simulateMessage('leaderboard', sampleResponse);
    expect(onSnapshot).not.toHaveBeenCalled();
  });
});
