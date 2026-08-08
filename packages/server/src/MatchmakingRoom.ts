/**
 * Random-matchmaking queue (§7 "Random Matchmaking", Task #20).
 *
 * WIRE PROTOCOL (binding contract with the client, mirrors `ArenaRoom.ts`'s
 * docblock style — do not rename/reshape without updating both sides):
 *
 *   Join the queue: `client.joinOrCreate('matchmaking', {})`. No options
 *   required. Resolves as soon as the client is queued — being queued is
 *   NOT the same as being matched (see below).
 *
 *   Server -> Client messages:
 *     - 'queued'  payload: {} — sent immediately once the client is waiting
 *       for an opponent (i.e. they are the ONLY client in this queue room
 *       so far). A client that only ever receives 'queued' and no 'matched'
 *       is, correctly, still waiting — this is the "one player queuing
 *       alone does NOT get a match" contract, enforced structurally: this
 *       room's `maxClients = 2`, so pairing logic only ever runs once a
 *       SECOND client has actually joined this same room instance.
 *     - 'matched' payload: `SeatReservation` (colyseus.js's own type —
 *       `{ room: { name, roomId, processId, publicAddress? }, sessionId,
 *       reconnectionToken? }`) — sent to BOTH queued clients once a second
 *       player joins. The client passes this directly to
 *       `client.consumeSeatReservation(reservation)` (colyseus.js) to
 *       connect to the freshly-created `arena` match room, THEN calls
 *       `room.leave()` on this matchmaking room (it does not disconnect
 *       itself — see below for why).
 *
 *   Client -> Server: no messages. Cancelling the search is just
 *   `room.leave()` (colyseus.js) — see `onLeave` below, same code path as
 *   an ungraceful disconnect.
 *
 * WHY THIS ROOM DOES NOT FORCE-DISCONNECT CLIENTS AFTER PAIRING: an earlier
 * version called `this.disconnect()` immediately after sending both
 * 'matched' messages. That is a genuine race, reproduced in testing: Node's
 * `client.send()` enqueues a WebSocket frame but does not guarantee it has
 * been flushed to the socket before the next synchronous statement runs,
 * and `Room.disconnect()` (`@colyseus/core`) force-closes every client's
 * transport via `_forciblyCloseClient` right away — one client's 'matched'
 * frame reliably arrived, the other's was intermittently lost, dropped by
 * the forced close racing its own send. Rather than paper over this with a
 * fixed delay (still a race, just a narrower one), this room instead relies
 * on Colyseus's own `autoDispose` (default true): once both clients have
 * voluntarily left (after consuming their reservation and calling
 * `room.leave()` client-side), the now-empty room disposes itself
 * naturally — no forced close ever competes with an in-flight send. A
 * short server-side safety-net timeout (`MATCH_CLEANUP_TIMEOUT_MS`) still
 * disconnects the room if a client's UI never calls `leave()`, so a stuck
 * client can never pin a matchmaking room open forever.
 *
 * WHY A SEPARATE ROOM TYPE (not `arena` with a "waiting" mode): Colyseus's
 * own seat-reservation machinery is a genuine matchmaking primitive — a
 * room's `onJoin` calls are strictly serialized (single Node event loop,
 * `_reserveSeat`/`onJoin` run to completion before the next client's join
 * is processed for the SAME room instance), so "exactly two clients ever
 * end up in one `MatchmakingRoom` instance, and pairing logic runs exactly
 * once, the instant the second one arrives" falls out of `maxClients = 2`
 * and Colyseus's existing join serialization for free — no hand-rolled
 * queue table, lock, or polling loop needed (per the task's explicit ask:
 * "Colyseus has matchmaking primitives; use them where they genuinely fit
 * rather than hand-rolling a parallel system").
 *
 * RACE HANDLING:
 *   - Two players arriving "simultaneously": Colyseus's matchmaker resolves
 *     `joinOrCreate('matchmaking', {})` by finding-or-creating exactly one
 *     unlocked room and reserving a seat in it, and seat reservation for a
 *     given room instance is serialized (see above) — there is no window
 *     where two concurrent `joinOrCreate` calls both create separate rooms
 *     AND both see themselves as "first" once Colyseus's own
 *     `concurrentJoinOrCreateRoomLock` (in `@colyseus/core`'s
 *     `MatchMaker.ts`) has resolved. Once both are in the SAME room
 *     instance, `onJoin` firing for the 2nd is what triggers pairing —
 *     never a re-check of "is anyone else waiting" that could double-fire.
 *   - A THIRD client cannot join a matched (2-seat-full) room — `maxClients
 *     = 2` locks it the instant the 2nd seat is reserved, same guarantee
 *     `ArenaRoom` relies on for 1v1.
 *   - Explicit cancel (`room.leave()`) or an ungraceful disconnect while
 *     still alone in the queue: both funnel through `onLeave` below, which
 *     just lets Colyseus's own `autoDispose` clean up the now-empty room.
 *     No match is ever created from a room that only ever had one client —
 *     pairing logic lives ENTIRELY in `onJoin`'s "did this join bring us to
 *     2 clients" check, which a lone leaver can never trigger. No ghost
 *     entry is left anywhere to pair against later, because there is no
 *     separate queue data structure at all — the room instance itself IS
 *     the queue entry, and it's gone the moment its one occupant leaves.
 */

import { Room, matchMaker, type Client } from 'colyseus';

/** Exactly two players get paired per match (§7 "1v1 only for v1"). */
const MAX_CLIENTS = 2;

/**
 * The subset of `net.ts`'s `search(playerId, username)` join options this
 * room cares about — just enough to relay `username` (Task #23) into the
 * `arena` room's seat reservation below. Declared locally (not imported
 * from `ArenaRoom.ts`) to avoid coupling this file to `ArenaRoom`'s full
 * option surface; `matchMaker.reserveSeatFor` only needs a plain object.
 */
interface MatchmakingJoinOptions {
  readonly playerId?: unknown;
  readonly username?: unknown;
}

/**
 * Safety-net only (see file header): if a client's UI never calls
 * `room.leave()` after receiving 'matched' (e.g. it crashed, or a bug),
 * this room would otherwise sit open forever since `autoDispose` only
 * fires once BOTH clients have left. Force-closing here is safe (unlike
 * doing so immediately after `send`) because by this point both 'matched'
 * messages are long since flushed.
 */
const MATCH_CLEANUP_TIMEOUT_MS = 10_000;

export class MatchmakingRoom extends Room {
  override maxClients = MAX_CLIENTS;
  /** Guards against attempting to pair twice if `onJoin` were ever re-entered for the same room (defense in depth — Colyseus's own join serialization already prevents this). */
  private pairingStarted = false;
  /**
   * Each queued client's own join options, captured here because
   * `client.consumeSeatReservation` (colyseus.js) does NOT forward the
   * original join options through to the `arena` room's `onJoin` — it only
   * ever sends `{ sessionId, reconnectionToken }` (see `Client.js`'s
   * `consumeSeatReservation`). Without re-supplying `username` (Task #23)
   * here via `matchMaker.reserveSeatFor`'s own options argument, a
   * matched-via-matchmaking player would always show as a raw session id
   * on the opponent's scoreboard, even though the direct create/join-by-code
   * paths carry it correctly.
   */
  private joinOptionsBySessionId = new Map<string, MatchmakingJoinOptions>();

  override onCreate(): void {
    // No synchronized state — this room only ever exchanges the two
    // messages documented in the file header. Leaving `this.state` unset
    // keeps Colyseus on its default `NoneSerializer` (no schema diffing
    // overhead for a room that lives for a few hundred milliseconds).
  }

  override onJoin(client: Client, options?: MatchmakingJoinOptions): void {
    this.joinOptionsBySessionId.set(client.sessionId, options ?? {});

    if (this.clients.length === 1) {
      client.send('queued', {});
      return;
    }

    if (this.clients.length === MAX_CLIENTS && !this.pairingStarted) {
      this.pairingStarted = true;
      void this.pairQueuedClients();
    }
  }

  override onLeave(client: Client): void {
    this.joinOptionsBySessionId.delete(client.sessionId);
    // Explicit cancel (Task #20: "a player leaving the queue") and an
    // ungraceful disconnect (Task #20: "a player disconnecting while
    // queued") both arrive here identically — colyseus.js's `room.leave()`
    // and a dropped socket both fire the server's `onLeave`. Nothing to do:
    // this room has no queue data structure separate from `this.clients`,
    // so a departed client simply stops existing as a pairing candidate.
    // If this was the only client, `autoDispose` (default true) tears the
    // room down; a still-present other client just keeps waiting for a NEW
    // second player, per the "lone player waits" contract. After a
    // successful pairing, this is also how the room cleans up in the
    // NORMAL case: both matched clients call `leave()` client-side once
    // they've moved on to their `arena` room, and the second `onLeave`
    // leaves `this.clients` empty, so `autoDispose` tears this room down
    // with no forced close ever racing an in-flight `send`.
  }

  /**
   * Creates a fresh `arena` room, reserves a seat in it for each of this
   * room's exactly-two clients, and hands each client its own
   * `SeatReservation` to consume. Runs exactly once per `MatchmakingRoom`
   * instance (`pairingStarted` + the `maxClients` lock together make a
   * second invocation unreachable).
   *
   * Does NOT force-disconnect clients after sending — see this file's
   * header for the send/close race that caused. Instead arms a bounded
   * safety-net timeout so a client that never calls `leave()` (e.g. a
   * crashed tab) cannot pin this room open indefinitely; if both clients
   * leave normally first, `onLeave`'s `autoDispose` wins the race instead
   * and this timeout is cleared.
   */
  private async pairQueuedClients(): Promise<void> {
    const clients = [...this.clients];
    try {
      const arenaListing = await matchMaker.createRoom('arena', {});
      const reservations = await Promise.all(
        clients.map((client) =>
          matchMaker.reserveSeatFor(arenaListing, this.joinOptionsBySessionId.get(client.sessionId) ?? {})
        )
      );

      clients.forEach((client, index) => {
        client.send('matched', reservations[index]);
      });
    } catch (err) {
      // Never leave a matched pair hanging on a silently-broken promise —
      // tell both clients the match could not be formed so their UI can
      // retry, and log the detail server-side.
      // eslint-disable-next-line no-console -- server-side diagnostic detail only, never sent to a client.
      console.error('[MatchmakingRoom] failed to pair queued clients', err);
      for (const client of clients) {
        client.send('matchmakingFailed', { reason: 'internal-error' });
      }
    }

    this.clock.setTimeout(() => {
      void this.disconnect();
    }, MATCH_CLEANUP_TIMEOUT_MS);
  }
}
