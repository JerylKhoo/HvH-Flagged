/**
 * Shared helpers for integration tests that boot a REAL Colyseus server on
 * a real TCP socket (`ArenaRoom.test.ts`, `detector/arenaRoomWiring.test.ts`).
 *
 * Fixes task #15 (flaky `arenaRoomWiring.test.ts` in isolation, ~1 run in 3).
 * Measured TWO independent races, both fixed here:
 *
 * RACE 1 — TEARDOWN, not startup. `Server.listen()` already returns a
 * promise that only resolves once the underlying `http.Server` has
 * genuinely fired its `'listening'` event (see `@colyseus/core`'s
 * `Server.listen`), so `await server.listen(port)` was already a real
 * readiness gate — "clients connect before the server is listening" was
 * NOT what was happening. The actual race was on teardown:
 * `Server.gracefullyShutdown()` calls `this.transport.shutdown()`
 * synchronously and without awaiting it, and `WebSocketTransport.shutdown()`
 * itself just calls `this.server.close()` (Node's `http.Server.close()`)
 * without waiting for the callback/`'close'` event — `close()` stops
 * accepting new connections but only actually releases the OS socket once
 * it fires. So a test's `afterEach` could resolve — and the NEXT test's
 * `beforeEach` could start binding a new server — before the previous
 * socket had genuinely been released. Under a fixed, hand-rolled
 * `BASE_PORT + counter` scheme this is intermittent (a leftover socket
 * from a PREVIOUS process/run on the same port range collides), producing
 * EADDRINUSE / ECONNRESET / stalled handshakes depending on exact timing.
 *
 * FIX: `listenEphemeral()` binds with port `0` (OS-assigned free port)
 * instead of a fixed base+counter port number — there is never a fixed
 * port to collide with a leftover socket from a previous run or another
 * test file. `closeServerAndWait()` additionally awaits the underlying
 * `http.Server`'s real `'close'` event (not just Colyseus's fire-and-forget
 * `gracefullyShutdown`) before resolving, so a test's `afterEach` never
 * returns until the OS socket is actually released. Belt-and-suspenders:
 * either alone would remove this race.
 *
 * RACE 2 — MESSAGE ORDERING, independent of the port/socket race above,
 * and the one that was still reproducing (1 failure in 12 isolated runs)
 * after fixing race 1 alone. The server can broadcast a message like
 * `'matchStart'` the instant the second client's WebSocket joins
 * (synchronously inside `ArenaRoom.onJoin`) — potentially before that
 * client's OWN `joinOrCreate()` promise has resolved back to test code,
 * let alone before the test gets around to calling
 * `room.onMessage('matchStart', ...)`. `ArenaRoom.test.ts` already worked
 * around this with an early-message buffer; `arenaRoomWiring.test.ts` did
 * not, and that gap — not the port scheme — was the actual cause of its
 * "timed out waiting for 'matchStart' message" failures.
 *
 * FIX: `bufferEarlyMessages()` + `waitForMessage()` below, extracted from
 * `ArenaRoom.test.ts`'s original ad hoc copy so both integration test files
 * share one implementation instead of one of them silently lacking it.
 */

import type { Server } from 'colyseus';
import type { AddressInfo } from 'node:net';
import type { Room as ColyseusClientRoom } from 'colyseus.js';

/**
 * Starts `server` on an OS-assigned ephemeral port (`listen(0)`) and
 * returns the concrete port that was actually bound, read back from the
 * underlying `http.Server`'s real socket address once `'listening'` has
 * genuinely fired. Never guesses or reuses a fixed port number.
 */
export async function listenEphemeral(server: Server): Promise<number> {
  await server.listen(0);

  const nodeServer = server.transport.server;
  if (!nodeServer) {
    throw new Error('listenEphemeral: transport has no underlying net.Server after listen() resolved.');
  }

  const address = nodeServer.address() as AddressInfo | string | null;
  if (address === null || typeof address === 'string') {
    throw new Error(`listenEphemeral: expected a TCP AddressInfo, got ${JSON.stringify(address)}.`);
  }

  return address.port;
}

/**
 * Shuts `server` down and waits for the underlying `http.Server`'s real
 * `'close'` event before resolving — closing the exact race
 * `gracefullyShutdown(false)` leaves open (see module docblock). Safe to
 * call with `server` possibly undefined (e.g. a test's `beforeEach` threw
 * before assigning it).
 */
export async function closeServerAndWait(server: Server | undefined): Promise<void> {
  if (!server) return;

  const nodeServer = server.transport.server;
  const closed = nodeServer
    ? new Promise<void>((resolve) => nodeServer.once('close', () => resolve()))
    : Promise.resolve();

  await server.gracefullyShutdown(false);
  await closed;
}

/**
 * SECOND independent race this file's helpers close (distinct from the
 * teardown race above): the server can broadcast a message like
 * `'matchStart'` the instant the second client's WebSocket joins
 * (synchronously inside `onJoin`) — potentially before that client's own
 * `joinOrCreate()` promise has even resolved back to test code, let alone
 * before the test gets a chance to call `room.onMessage('matchStart', ...)`.
 * Subscribing AFTER the message already arrived would otherwise hang
 * forever (exactly the "timed out waiting for 'matchStart' message"
 * failure mode task #15 also reported). Every room returned by
 * `bufferEarlyMessages` gets a catch-all `'*'` buffer registered the
 * instant the room object is available to test code, and `waitForMessage`
 * drains that buffer first before falling back to a live subscription —
 * so a message that arrived in the gap is never lost.
 */
const earlyMessages = new WeakMap<ColyseusClientRoom, Map<string, unknown[]>>();

/** Registers the early-message buffer described above. Call this on every room returned from `connectClient`-style helpers before awaiting anything else. */
export function bufferEarlyMessages(room: ColyseusClientRoom): void {
  const buffers = new Map<string, unknown[]>();
  earlyMessages.set(room, buffers);
  room.onMessage('*', (type: string | number, message: unknown) => {
    const key = String(type);
    const bucket = buffers.get(key) ?? [];
    bucket.push(message);
    buffers.set(key, bucket);
  });
}

/**
 * Resolves with the next message of `type` on `room`, checking the
 * early-message buffer (see `bufferEarlyMessages`) first so a message that
 * arrived before this call was made is never missed.
 */
export function waitForMessage<T>(room: ColyseusClientRoom, type: string, timeoutMs = 3000): Promise<T> {
  const buffers = earlyMessages.get(room);
  const bucket = buffers?.get(type);
  if (bucket && bucket.length > 0) {
    return Promise.resolve(bucket.shift() as T);
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out waiting for '${type}' message`)), timeoutMs);
    room.onMessage(type, (message: T) => {
      clearTimeout(timer);
      resolve(message);
    });
  });
}
