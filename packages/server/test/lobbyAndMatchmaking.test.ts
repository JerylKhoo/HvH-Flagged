/**
 * Integration tests for lobby codes + random matchmaking (§7, Task #20).
 * Same real-server, real-client approach as `ArenaRoom.test.ts` — boots an
 * actual Colyseus server on an OS-assigned ephemeral port and connects real
 * `colyseus.js` WebSocket clients, reusing `testServer.ts`'s helpers (see
 * that file's docblock for the two races they close: port/socket teardown
 * and early-message buffering).
 *
 * Covers:
 *  - create -> join by code -> both players land in the same room
 *  - joining a bad code fails with CODE_NOT_FOUND
 *  - joining a full/started lobby fails with MATCH_ALREADY_STARTED (distinct
 *    from CODE_NOT_FOUND)
 *  - one player queuing alone in random matchmaking does NOT get matched
 *  - two players queuing DO get paired into the same arena room
 *  - a queued player who disconnects doesn't leave a phantom for the next
 *    arrival to pair against
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Client as ColyseusClient, Room as ColyseusClientRoom, MatchMakeError } from 'colyseus.js';
import { createGameServer } from '../src/index.js';
import { parseLobbyJoinError } from '../src/lobbyErrors.js';
import type { Server } from 'colyseus';
import type { ArenaRoomState } from '../src/schema.js';
import { bufferEarlyMessages, closeServerAndWait, listenEphemeral, waitForMessage } from './testServer.js';

let testPort: number;
let server: Server;

function newClient(): ColyseusClient {
  return new ColyseusClient(`ws://localhost:${testPort}`);
}

beforeEach(async () => {
  server = createGameServer();
  testPort = await listenEphemeral(server);
});

afterEach(async () => {
  await closeServerAndWait(server);
});

describe('Lobby codes — create, join, distinct errors', () => {
  it('create -> join by code -> both players land in the same room', async () => {
    const creator = newClient();
    const createdRoom = await creator.create<ArenaRoomState>('arena', {});
    bufferEarlyMessages(createdRoom);

    const { roomCode } = await waitForMessage<{ roomCode: string }>(createdRoom, 'lobbyCreated');
    expect(roomCode).toMatch(/^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{6}$/);

    const joiner = newClient();
    const joinedRoom = await joiner.join<ArenaRoomState>('arena', { roomCode });
    bufferEarlyMessages(joinedRoom);

    expect(joinedRoom.roomId).toBe(createdRoom.roomId);
    await waitForMessage(createdRoom, 'matchStart');

    createdRoom.leave();
    joinedRoom.leave();
  }, 15000);

  // NOTE ON CASE-INSENSITIVITY: `ArenaRoom.onAuth` (the distinct-error
  // validation layer) normalizes and matches case-insensitively — see
  // `normalizeRoomCode` usage in `ArenaRoom.ts`. However, Colyseus's OWN
  // room-selection step (`matchMaker.join`'s `findOneRoomAvailable`, which
  // runs AFTER `onAuth` resolves) filters on the RAW, un-normalized
  // `clientOptions.roomCode` via a flat `room[field] !== conditions[field]`
  // equality check (`@colyseus/core`'s `Query.filter` — see `ArenaRoom.ts`'s
  // `onCreate` docblock) — there is no seam to normalize that value before
  // Colyseus's built-in matching runs. The server therefore ALWAYS stores/
  // generates codes uppercase, and the contract is: the CLIENT normalizes
  // (trim + uppercase) before sending `roomCode` to `join`/`joinOrCreate`
  // (exactly what `packages/client/src/Lobby.tsx`'s `normalizeRoomCode`
  // already does). `onAuth`'s own normalization is defense-in-depth for a
  // non-conforming caller (e.g. a raw script) — it still produces the
  // correct CODE_NOT_FOUND/MATCH_ALREADY_STARTED verdict for a mismatched
  // case, but Colyseus's OWN subsequent room-selection may independently
  // fail to find the (correctly-cased) room first. This test therefore
  // asserts the REAL contract: an already-normalized (uppercase) code
  // joins successfully.
  it('joining with the exact server-issued (uppercase) code finds the room', async () => {
    const creator = newClient();
    const createdRoom = await creator.create<ArenaRoomState>('arena', {});
    bufferEarlyMessages(createdRoom);
    const { roomCode } = await waitForMessage<{ roomCode: string }>(createdRoom, 'lobbyCreated');
    expect(roomCode).toBe(roomCode.toUpperCase());

    const joiner = newClient();
    // Simulate a client that received the code with incidental leading/
    // trailing whitespace (e.g. pasted from a chat message) but otherwise
    // normalizes per the documented contract.
    const joinedRoom = await joiner.join<ArenaRoomState>('arena', { roomCode: `  ${roomCode}  `.trim() });
    bufferEarlyMessages(joinedRoom);

    expect(joinedRoom.roomId).toBe(createdRoom.roomId);

    createdRoom.leave();
    joinedRoom.leave();
  }, 15000);

  it('joining a code that was never created fails with CODE_NOT_FOUND', async () => {
    const joiner = newClient();
    let caught: unknown;
    try {
      await joiner.join<ArenaRoomState>('arena', { roomCode: 'ZZZZZZ' });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(MatchMakeError);
    const parsed = parseLobbyJoinError((caught as MatchMakeError).message);
    expect(parsed.code).toBe('CODE_NOT_FOUND');
  }, 15000);

  it('joining an already-full/started lobby fails with MATCH_ALREADY_STARTED — distinct from CODE_NOT_FOUND', async () => {
    const creator = newClient();
    const createdRoom = await creator.create<ArenaRoomState>('arena', {});
    bufferEarlyMessages(createdRoom);
    const { roomCode } = await waitForMessage<{ roomCode: string }>(createdRoom, 'lobbyCreated');

    const secondPlayer = newClient();
    const secondRoom = await secondPlayer.join<ArenaRoomState>('arena', { roomCode });
    bufferEarlyMessages(secondRoom);
    await waitForMessage(createdRoom, 'matchStart');

    // A third player tries the same code — the lobby is now full/started.
    const thirdPlayer = newClient();
    let caught: unknown;
    try {
      await thirdPlayer.join<ArenaRoomState>('arena', { roomCode });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(MatchMakeError);
    const parsed = parseLobbyJoinError((caught as MatchMakeError).message);
    expect(parsed.code).toBe('MATCH_ALREADY_STARTED');

    createdRoom.leave();
    secondRoom.leave();
  }, 15000);
});

describe('Random matchmaking — pairing, solo wait, disconnect', () => {
  it('one player queuing alone does NOT get matched', async () => {
    const solo = newClient();
    const soloRoom = await solo.joinOrCreate('matchmaking', {});
    bufferEarlyMessages(soloRoom);

    await waitForMessage(soloRoom, 'queued');

    // Give the room plenty of time to (incorrectly) fire a 'matched' event
    // if pairing logic were buggy — it must not, since nobody else joined.
    let matched = false;
    soloRoom.onMessage('matched', () => {
      matched = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 500));

    expect(matched).toBe(false);
    expect(soloRoom.connection.isOpen).toBe(true);

    soloRoom.leave();
  }, 15000);

  it('two players queuing DO get paired into one arena room', async () => {
    const p1 = newClient();
    const p2 = newClient();

    const room1 = await p1.joinOrCreate('matchmaking', {});
    bufferEarlyMessages(room1);
    await waitForMessage(room1, 'queued');

    const room2 = await p2.joinOrCreate('matchmaking', {});
    bufferEarlyMessages(room2);

    const [matched1, matched2] = await Promise.all([
      waitForMessage<{ room: { roomId: string; name: string } }>(room1, 'matched'),
      waitForMessage<{ room: { roomId: string; name: string } }>(room2, 'matched')
    ]);

    expect(matched1.room.name).toBe('arena');
    expect(matched2.room.name).toBe('arena');
    expect(matched1.room.roomId).toBe(matched2.room.roomId);

    // Both clients can actually consume the reservation and land in the
    // same real arena room.
    const arenaRoom1 = await p1.consumeSeatReservation<ArenaRoomState>(matched1 as never);
    bufferEarlyMessages(arenaRoom1);
    const arenaRoom2 = await p2.consumeSeatReservation<ArenaRoomState>(matched2 as never);
    bufferEarlyMessages(arenaRoom2);

    expect(arenaRoom1.roomId).toBe(arenaRoom2.roomId);
    await waitForMessage(arenaRoom1, 'matchStart');

    arenaRoom1.leave();
    arenaRoom2.leave();
  }, 15000);

  it('a queued player who disconnects does not leave a phantom for the next arrival to pair against', async () => {
    const leaver = newClient();
    const leaverRoom = await leaver.joinOrCreate('matchmaking', {});
    bufferEarlyMessages(leaverRoom);
    await waitForMessage(leaverRoom, 'queued');

    // Explicit cancel / disconnect while queued.
    await leaverRoom.leave();

    // A fresh player joins matchmaking afterward — must be queued alone
    // (waiting for a NEW second player), never instantly "matched" against
    // the departed client.
    const freshPlayer = newClient();
    const freshRoom = await freshPlayer.joinOrCreate('matchmaking', {});
    bufferEarlyMessages(freshRoom);

    let matched = false;
    freshRoom.onMessage('matched', () => {
      matched = true;
    });

    await waitForMessage(freshRoom, 'queued');
    await new Promise((resolve) => setTimeout(resolve, 300));

    expect(matched).toBe(false);

    freshRoom.leave();
  }, 15000);

  it('two players arriving nearly simultaneously get paired exactly once — no double-pairing, no lost player', async () => {
    const p1 = newClient();
    const p2 = newClient();

    // Buffer each room's early messages as part of the SAME promise chain
    // that resolves the join — not after `Promise.all` settles both. A
    // 'matched' message can arrive (Colyseus's own join-serialization
    // guarantees pairing fires the instant the 2nd client joins the SAME
    // room instance) before test code gets a chance to call
    // `bufferEarlyMessages` on the OTHER promise's result, so registering
    // it late here would be exactly the race `testServer.ts`'s docblock
    // documents `bufferEarlyMessages`/`waitForMessage` as existing to close.
    const [room1, room2] = await Promise.all([
      p1.joinOrCreate('matchmaking', {}).then((room) => {
        bufferEarlyMessages(room);
        return room;
      }),
      p2.joinOrCreate('matchmaking', {}).then((room) => {
        bufferEarlyMessages(room);
        return room;
      })
    ]);

    const [matched1, matched2] = await Promise.all([
      waitForMessage<{ room: { roomId: string; name: string }; sessionId: string }>(room1, 'matched'),
      waitForMessage<{ room: { roomId: string; name: string }; sessionId: string }>(room2, 'matched')
    ]);

    // Exactly one pairing happened, both landed in the SAME arena room, and
    // each got a distinct sessionId (no lost player, no duplicate seat).
    expect(matched1.room.roomId).toBe(matched2.room.roomId);
    expect(matched1.sessionId).not.toBe(matched2.sessionId);

    room1.leave();
    room2.leave();
  }, 15000);
});
