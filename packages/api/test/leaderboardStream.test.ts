/**
 * Live integration tests for `GET /leaderboard/stream` (§7.5's leaderboard,
 * pushed instead of polled — see `leaderboard.ts` and `leaderboardEvents.ts`).
 * Unlike the rest of this package's HTTP tests (`http.test.ts`), these boot a
 * REAL listening `http.Server` around the Express app rather than using
 * `supertest` directly: `supertest` buffers a response until it ends, but an
 * SSE stream never ends on its own, so exercising "does an event arrive
 * without closing the connection" needs a real socket read with the global
 * `fetch`'s streaming `Response.body`.
 */

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';
import { reportMatchResult } from '../src/matches.js';
import { leaderboardEvents } from '../src/leaderboardEvents.js';
import type { ApiDatabase } from '../src/db.js';

let server: Server | null = null;

afterEach(async () => {
  if (server) {
    const closing = server;
    server = null;
    // `closeAllConnections` (Node 18.2+) forcibly terminates any still-open
    // keep-alive sockets from a prior test's stream — without this, a
    // connection whose test forgot (or raced) to call `events.close()`
    // lingers past its test, and the NEXT test's listener-count assertion
    // sees a leftover subscriber from an unrelated stream. This is test
    // hygiene only; production shutdown is out of scope here.
    closing.closeAllConnections?.();
    await new Promise<void>((resolve) => closing.close(() => resolve()));
  }
  // Belt-and-suspenders: the module-level `leaderboardEvents` bus is a
  // process-wide singleton (by design — see its docblock), so any listener
  // a test's route handler registered must be gone by the time the next
  // test runs, or listener-count assertions become order-dependent.
  leaderboardEvents.removeAllListeners('leaderboard:changed');
});

async function startTestServer(): Promise<{ readonly baseUrl: string; readonly db: ApiDatabase }> {
  const { app, db } = createApp({
    databaseUrl: ':memory:',
    detectorVersion: 'stream-test-v0',
    sessionSecret: 'test-only-session-secret-not-for-production-use'
  });
  server = createServer(app);
  await new Promise<void>((resolve) => server!.listen(0, resolve));
  const { port } = server.address() as AddressInfo;
  return { baseUrl: `http://127.0.0.1:${port}`, db };
}

interface SseEvent {
  readonly event: string;
  readonly data: unknown;
}

/**
 * Reads SSE frames off a fetch `Response.body` stream one at a time. Owns
 * the stream's reader directly (rather than an async generator wrapping
 * `body.getReader()`) so a test can close the connection via THIS reader's
 * `cancel()` without racing "the reader is still locked by an in-flight
 * generator" — calling `res.body.cancel()` while a generator elsewhere holds
 * the lock throws `Invalid state: ReadableStream is locked`.
 */
class SseReader {
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  private readonly decoder = new TextDecoder();
  private buffer = '';
  private readonly pending: SseEvent[] = [];

  constructor(body: ReadableStream<Uint8Array>) {
    this.reader = body.getReader();
  }

  /** Resolves with the next event, or `null` if the stream ended before one arrived. */
  async next(): Promise<SseEvent | null> {
    while (this.pending.length === 0) {
      const { value, done } = await this.reader.read();
      if (done) return null;
      this.buffer += this.decoder.decode(value, { stream: true });
      let boundary: number;
      while ((boundary = this.buffer.indexOf('\n\n')) !== -1) {
        const frame = this.buffer.slice(0, boundary);
        this.buffer = this.buffer.slice(boundary + 2);
        const lines = frame.split('\n');
        const eventLine = lines.find((l) => l.startsWith('event: '));
        const dataLine = lines.find((l) => l.startsWith('data: '));
        if (!eventLine || !dataLine) continue; // keep-alive comment lines have neither
        this.pending.push({ event: eventLine.slice('event: '.length), data: JSON.parse(dataLine.slice('data: '.length)) });
      }
    }
    return this.pending.shift() ?? null;
  }

  async close(): Promise<void> {
    await this.reader.cancel().catch(() => {});
  }
}

describe('GET /leaderboard/stream (SSE live push)', () => {
  it('sends an initial snapshot immediately on connect', async () => {
    const { baseUrl, db } = await startTestServer();
    db.prepare('INSERT OR IGNORE INTO players (id, display_name, is_bot) VALUES (?, ?, 0)').run('alice', 'Alice');

    const res = await fetch(`${baseUrl}/leaderboard/stream`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    expect(res.body).toBeTruthy();

    const events = new SseReader(res.body!);
    const first = await events.next();
    expect(first).not.toBeNull();
    const payload = first!.data as { season: string; rows: unknown[] };
    expect(first!.event).toBe('leaderboard');
    expect(payload.season).toBe('stream-test-v0');
    expect(Array.isArray(payload.rows)).toBe(true);

    await events.close();
  });

  it('pushes a new snapshot when a match changes ratings, with no client request', async () => {
    const { baseUrl, db } = await startTestServer();

    const res = await fetch(`${baseUrl}/leaderboard/stream`);
    const events = new SseReader(res.body!);

    // Consume the initial snapshot first.
    const initial = await events.next();
    expect(initial).not.toBeNull();

    // Report a match through the SAME pipeline the live game server and the
    // ladder use (`reportMatchResult`) — this is the sole broadcast trigger.
    reportMatchResult(db, {
      matchId: 'stream-match-1',
      playerAId: 'stream-alice',
      playerBId: 'stream-bob',
      cheatAId: null,
      cheatBId: null,
      scoreA: 10,
      scoreB: 2,
      flaggedA: false,
      flaggedB: false,
      suspicionA: 0.1,
      suspicionB: 0.2,
      detectorVersion: 'stream-test-v0',
      source: 'live'
    });

    const pushed = await events.next();
    expect(pushed).not.toBeNull();
    const payload = pushed!.data as { rows: ReadonlyArray<{ playerId: string }> };
    const playerIds = payload.rows.map((r) => r.playerId);
    expect(playerIds).toContain('stream-alice');
    expect(playerIds).toContain('stream-bob');

    await events.close();
  });

  it('does not push anything when nothing has changed (no interval polling)', async () => {
    const { baseUrl } = await startTestServer();
    const res = await fetch(`${baseUrl}/leaderboard/stream`);
    const events = new SseReader(res.body!);

    await events.next(); // initial snapshot

    // Race the next event against a timeout — since nothing changed, no
    // second "leaderboard" event should arrive within a short window (the
    // only other traffic on the wire is the harmless keep-alive comment,
    // which SseReader already filters out).
    const timeout = new Promise<{ timedOut: true }>((resolve) =>
      setTimeout(() => resolve({ timedOut: true }), 300)
    );
    const nextEvent = events.next().then((r) => ({ timedOut: false as const, result: r }));
    const outcome = await Promise.race([timeout, nextEvent]);
    expect(outcome.timedOut).toBe(true);

    await events.close();
  });

  it('cleans up its listener when the client disconnects (no leaked listeners)', async () => {
    const { baseUrl, db } = await startTestServer();

    const before = countLeaderboardListeners();

    const res = await fetch(`${baseUrl}/leaderboard/stream`);
    const events = new SseReader(res.body!);
    await events.next(); // wait for the connection to be fully established

    expect(countLeaderboardListeners()).toBe(before + 1);

    // Disconnect from the client side.
    await events.close();

    // Give the server a tick to observe the socket close and run cleanup.
    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(countLeaderboardListeners()).toBe(before);

    // Sanity: the bus still works for a fresh subscriber after cleanup.
    db.prepare('INSERT OR IGNORE INTO players (id, display_name, is_bot) VALUES (?, ?, 0)').run('post', 'Post');
    expect(() =>
      reportMatchResult(db, {
        matchId: 'after-cleanup',
        playerAId: 'post-a',
        playerBId: 'post-b',
        cheatAId: null,
        cheatBId: null,
        scoreA: 1,
        scoreB: 0,
        flaggedA: false,
        flaggedB: false,
        suspicionA: 0,
        suspicionB: 0,
        detectorVersion: 'stream-test-v0',
        source: 'live'
      })
    ).not.toThrow();
  });

  it('multiple concurrent clients each receive the push independently', async () => {
    const { baseUrl, db } = await startTestServer();

    const resA = await fetch(`${baseUrl}/leaderboard/stream`);
    const resB = await fetch(`${baseUrl}/leaderboard/stream`);
    const eventsA = new SseReader(resA.body!);
    const eventsB = new SseReader(resB.body!);

    await eventsA.next();
    await eventsB.next();

    reportMatchResult(db, {
      matchId: 'multi-client-match',
      playerAId: 'multi-a',
      playerBId: 'multi-b',
      cheatAId: null,
      cheatBId: null,
      scoreA: 5,
      scoreB: 1,
      flaggedA: false,
      flaggedB: false,
      suspicionA: 0,
      suspicionB: 0,
      detectorVersion: 'stream-test-v0',
      source: 'live'
    });

    const [pushedA, pushedB] = await Promise.all([eventsA.next(), eventsB.next()]);
    expect(pushedA).not.toBeNull();
    expect(pushedB).not.toBeNull();

    await eventsA.close();
    await eventsB.close();
  });
});

/** Introspects the shared event bus's listener count for the exact event this module uses — a proxy for "how many SSE connections are currently subscribed," used to assert no leak across connect/disconnect. */
function countLeaderboardListeners(): number {
  return leaderboardEvents.listenerCount('leaderboard:changed');
}
