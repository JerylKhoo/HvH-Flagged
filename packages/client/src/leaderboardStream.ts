/**
 * Live leaderboard updates over Server-Sent Events (replaces the old manual
 * Refresh button — the user asked for push, not polling). Talks to
 * `GET /leaderboard/stream` (`packages/api/src/leaderboard.ts`), which sends
 * an initial snapshot on connect and one further snapshot each time a match
 * result actually changes ratings (`reportMatchResult` in `matches.ts`).
 *
 * Why SSE and not a raw WebSocket: this data flow is strictly server -> client
 * (§7.5's leaderboard never needs to send anything back over the same
 * connection), and the browser's native `EventSource` already provides
 * automatic reconnection with backoff — `Leaderboard.tsx` does not have to
 * hand-roll a reconnect loop the way a raw `WebSocket` would require.
 *
 * Same never-throw design as `leaderboardApi.ts`: every failure path (the
 * stream failing to open at all, a malformed event) resolves through the
 * `onError`/`onFallback` callbacks rather than throwing, so a caller never
 * needs a try/catch around subscribing.
 */

import type { LeaderboardResponse } from './leaderboardLogic.js';

export interface LeaderboardStreamHandlers {
  /** Called once per snapshot: the initial one on connect, then one per live update. */
  readonly onSnapshot: (response: LeaderboardResponse) => void;
  /**
   * Called when the stream cannot be used at all (construction threw — e.g.
   * `EventSource` unavailable in this runtime) or a received event's payload
   * doesn't parse as a `LeaderboardResponse`. The caller is expected to fall
   * back to a one-off `fetchLeaderboard` so the board still shows data
   * (degrade gracefully, per the product requirement) instead of staying
   * blank forever.
   */
  readonly onFallback: (reason: string) => void;
  /**
   * Called on every connection-state change the browser reports, so the UI
   * can show a subtle live/stale indicator. `EventSource` moves through
   * these states on its own (including its built-in reconnect-with-backoff
   * after a drop), so this is purely informational — the caller must not
   * try to drive reconnection itself.
   */
  readonly onConnectionStateChange?: (state: LeaderboardStreamState) => void;
}

export type LeaderboardStreamState = 'connecting' | 'open' | 'closed';

export interface LeaderboardStreamHandle {
  /** Closes the underlying connection and stops all further callbacks. Idempotent — safe to call more than once (e.g. an unmount racing a manual disconnect). */
  readonly close: () => void;
}

/** Minimal structural shape of the platform `EventSource` this module needs — lets tests inject a fake without depending on a DOM lib being present in the plain-`node` Vitest environment (`vitest.config.ts`'s file header). */
export interface EventSourceLike {
  onopen: ((this: EventSourceLike, ev: unknown) => unknown) | null;
  onerror: ((this: EventSourceLike, ev: unknown) => unknown) | null;
  addEventListener(type: string, listener: (event: { readonly data: string }) => void): void;
  close(): void;
}

export type EventSourceFactory = (url: string) => EventSourceLike;

function defaultEventSourceFactory(url: string): EventSourceLike {
  const ctor = (globalThis as { EventSource?: new (url: string) => EventSourceLike }).EventSource;
  if (!ctor) {
    throw new Error('EventSource is not available in this environment.');
  }
  return new ctor(url);
}

/** Structural validation of an incoming SSE payload — never trust data off the wire (hard rule), even though it originates from our own API. */
function isLeaderboardResponse(value: unknown): value is LeaderboardResponse {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.season === 'string' && Array.isArray(candidate.rows);
}

/**
 * Open a live connection to `GET {apiUrl}/leaderboard/stream` and invoke
 * `handlers.onSnapshot` for the initial snapshot and every subsequent push.
 * Returns a handle whose `close()` must be called on unmount to avoid
 * leaking the connection (and, server-side, its listener — see
 * `leaderboardEvents.ts`'s docblock).
 */
export function connectLeaderboardStream(
  apiUrl: string,
  handlers: LeaderboardStreamHandlers,
  eventSourceFactory: EventSourceFactory = defaultEventSourceFactory
): LeaderboardStreamHandle {
  let closed = false;
  let source: EventSourceLike | null = null;

  try {
    source = eventSourceFactory(`${apiUrl}/leaderboard/stream`);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Live updates are unavailable.';
    handlers.onFallback(message);
    return { close: () => {} };
  }

  handlers.onConnectionStateChange?.('connecting');

  source.onopen = () => {
    if (closed) return;
    handlers.onConnectionStateChange?.('open');
  };

  // `EventSource` fires `onerror` both for a genuinely fatal failure (the
  // stream could never open — e.g. server unreachable, CORS rejection) and
  // for a transient drop it is about to auto-retry. It does not distinguish
  // these in the event object, but `readyState` does: `CLOSED` (2) means the
  // browser gave up (only after construction failed outright, since
  // `EventSource` retries indefinitely otherwise); `CONNECTING` (0) means a
  // retry is already in flight and no action is needed from this module.
  source.onerror = () => {
    if (closed) return;
    const readyState = (source as unknown as { readyState?: number }).readyState;
    if (readyState === 2 /* CLOSED */) {
      handlers.onConnectionStateChange?.('closed');
      handlers.onFallback('Live connection closed; falling back to a one-off fetch.');
      return;
    }
    // Still retrying — surface as a transient "closed" state for the UI
    // (e.g. drop the "Live" badge) without giving up on the stream.
    handlers.onConnectionStateChange?.('closed');
  };

  source.addEventListener('leaderboard', (event) => {
    if (closed) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(event.data);
    } catch {
      handlers.onFallback('Received an unreadable live update.');
      return;
    }
    if (!isLeaderboardResponse(parsed)) {
      handlers.onFallback('Received a malformed live update.');
      return;
    }
    handlers.onConnectionStateChange?.('open');
    handlers.onSnapshot(parsed);
  });

  return {
    close: () => {
      if (closed) return;
      closed = true;
      source?.close();
    }
  };
}
