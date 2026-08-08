/**
 * Colyseus client (§4, §7). Joins a room by code, sends `PlayerInput` each
 * tick, and receives both the shared `ArenaRoomState` schema AND the
 * client's own LOS-gated `PlayerView` (sent out-of-band per the note in
 * `server/schema.ts`: "Colyseus state sync has no per-client field masking
 * ... ArenaRoom MUST additionally send each client its own PlayerView").
 *
 * PROTOCOL ASSUMPTION (Task #4, built in parallel with Task #3's
 * `ArenaRoom`): as of writing, `packages/server/src/ArenaRoom.ts` is still
 * an unimplemented stub, so the exact room name / message names below are
 * this package's proposal, not yet a ratified contract. Everything
 * network-shape-specific is isolated to this one file (and
 * `ROOM_PROTOCOL` below) precisely so a mismatch with what Task #3 ships is
 * a one-file fix, not a redesign:
 *   - Room name: `"arena"`, joined via `client.joinOrCreate("arena", { roomCode })`.
 *   - Client -> server input message: type `"input"`, payload = `PlayerInput`.
 *   - Server -> client gated view message: type `"view"`, payload = `PlayerView`.
 * If Task #3 lands different names, update `ROOM_PROTOCOL` — nothing
 * outside this file references these strings.
 *
 * `VITE_GAME_SERVER_URL` (never hardcoded) points at the Colyseus
 * endpoint — see `.env.example`.
 */

import { Client, MatchMakeError, Room } from 'colyseus.js';
import type { SeatReservation } from 'colyseus.js';
import type {
  FireEvent,
  HitEvent,
  MatchStatus,
  PlayerInput,
  PlayerState,
  PlayerView,
  RoundResult,
  TickEvent,
  WeaponId,
  WorldState
} from '@flagged/sim';

/** Network-shape constants isolated here — see file header PROTOCOL ASSUMPTION. */
export const ROOM_PROTOCOL = {
  roomName: 'arena',
  matchmakingRoomName: 'matchmaking',
  clientInputMessage: 'input',
  serverViewMessage: 'view',
  /** Server -> client tick events (fire/hit/kill) for tracer/spark effects, §9. */
  serverEventsMessage: 'events',
  /** Sent once to the creating client, server-generated (§7/Task #20). */
  serverLobbyCreatedMessage: 'lobbyCreated'
} as const;

/**
 * Client-side structural mirror of `packages/server/src/schema.ts`'s
 * `ArenaRoomState` (and its nested schema classes). Deliberately NOT an
 * import of `@flagged/server` — ARCHITECTURE.md's import graph is explicit
 * that `client` and `server` "never import each other" (they talk only
 * over the network); pulling in `@colyseus/schema`-decorated classes here
 * would also drag in server-only `experimentalDecorators` tsconfig
 * assumptions. `colyseus.js`'s `Room<T>` only needs `T` to be structurally
 * compatible with what the wire actually delivers (plain proxied objects
 * with these fields), so a type-only mirror is the correct boundary. Keep
 * this in lockstep with `schema.ts` by hand; a mismatch only affects types,
 * never runtime behavior, since Colyseus schema sync doesn't care about TS
 * shapes.
 */
export interface NetVec3 {
  x: number;
  y: number;
  z: number;
}

export interface NetAABB {
  min: NetVec3;
  max: NetVec3;
}

export interface NetMapGeometry {
  walls: NetAABB[];
}

export interface NetPlayerState {
  id: string;
  pos: NetVec3;
  yaw: number;
  pitch: number;
  vel: NetVec3;
  health: number;
  weapon: string;
  lastFireTick: number;
  /** Ammo model (§5 user-confirmed spec) — mirrors `PlayerStateSchema.ammoInMag`/`ammoReserve`/`reloadEndTick` from `packages/server/src/schema.ts`. */
  ammoInMag: number;
  ammoReserve: number;
  reloadEndTick: number;
}

/**
 * Networked round-result entry. Mirrors `RoundResultSchema` from
 * `packages/server/src/schema.ts`. `winner` is `''` on the wire for a draw
 * — Colyseus schema primitives have no native null, so `toWorldState`
 * below is the one place that translates `''` back to `RoundResult.winner
 * === null`.
 */
export interface NetRoundResult {
  round: number;
  winner: string;
  endTick: number;
}

/**
 * Mirrors `ArenaRoomState` from `packages/server/src/schema.ts`. Colyseus
 * `MapSchema`/`ArraySchema` instances are iterable and index-assignable
 * like native `Map`/`Array`, so this structural shape is enough to satisfy
 * both the real proxied schema object at runtime and `toWorldState` below.
 */
export interface NetArenaRoomState {
  tick: number;
  players: Iterable<[string, NetPlayerState]>;
  playerOrder: Iterable<string>;
  map: NetMapGeometry;
  status: string;
  scores: Iterable<[string, number]>;
  /** Per-player total kill count this match (Task #21 — Tab scoreboard). */
  kills: Iterable<[string, number]>;
  /** Per-player total death count this match (Task #21 — Tab scoreboard). */
  deaths: Iterable<[string, number]>;
  /** 1-indexed current round number. */
  round: number;
  /** Tick the current timed phase (countdown/round-timer/round-break) ends on, or -1 if none — render any countdown/timer purely from this, never a client-invented timer. */
  phaseEndTick: number;
  /** Completed rounds so far, oldest first. */
  roundHistory: Iterable<NetRoundResult>;
  /** Match winner once `status === 'matchOver'`, else `''`. */
  matchWinner: string;
  suspicion: Iterable<[string, number]>;
  /**
   * Per-player DISPLAY NAME, keyed by playerId (Task #23 — Tab scoreboard
   * usernames). Mirrors `ArenaRoomState.usernames` from
   * `packages/server/src/schema.ts` — always has an entry for every seated
   * player (server-side fallback to a shortened session id when no valid
   * name was supplied), so client code reading this never needs to handle
   * a missing entry as anything other than "not seated yet."
   */
  usernames: Iterable<[string, string]>;
}

/**
 * Convert one `NetArenaRoomState` snapshot into a plain `@flagged/sim`
 * `WorldState`, so `Renderer.ts`'s interpolation buffer (which is typed
 * against `WorldState`, not the network schema) can consume it directly.
 * This is the ONE place client-side that reaches into the shared schema's
 * full player map — used only to place the LOCAL player's own mesh and to
 * drive interpolation math, never to read an enemy's fields for rendering
 * (see the honesty contract in `Renderer.ts`'s file header).
 */
export function toWorldState(net: NetArenaRoomState): WorldState {
  const players: Record<string, PlayerState> = {};
  for (const [id, p] of net.players) {
    players[id] = {
      id: p.id,
      pos: { x: p.pos.x, y: p.pos.y, z: p.pos.z },
      yaw: p.yaw,
      pitch: p.pitch,
      vel: { x: p.vel.x, y: p.vel.y, z: p.vel.z },
      health: p.health,
      weapon: p.weapon as WeaponId,
      lastFireTick: p.lastFireTick,
      ammoInMag: p.ammoInMag,
      ammoReserve: p.ammoReserve,
      reloadEndTick: p.reloadEndTick
    };
  }

  const playerOrder = Array.from(net.playerOrder) as [string, string];
  const scores: Record<string, number> = {};
  for (const [id, v] of net.scores) scores[id] = v;
  const kills: Record<string, number> = {};
  for (const [id, v] of net.kills) kills[id] = v;
  const deaths: Record<string, number> = {};
  for (const [id, v] of net.deaths) deaths[id] = v;

  const roundHistory: RoundResult[] = [];
  for (const entry of net.roundHistory) {
    roundHistory.push({
      round: entry.round,
      winner: entry.winner === '' ? null : entry.winner,
      endTick: entry.endTick
    });
  }

  return {
    tick: net.tick,
    players,
    playerOrder,
    map: {
      walls: net.map.walls.map((w) => ({
        min: { x: w.min.x, y: w.min.y, z: w.min.z },
        max: { x: w.max.x, y: w.max.y, z: w.max.z }
      }))
    },
    // The client never runs its own RNG stream off this snapshot — `rng` is present only to
    // satisfy `WorldState`'s shape; render-side code must never consume it.
    rng: { seed: 0 },
    status: net.status as MatchStatus,
    scores,
    kills,
    deaths,
    round: net.round,
    phaseEndTick: net.phaseEndTick,
    roundHistory,
    matchWinner: net.matchWinner === '' ? null : net.matchWinner
  };
}

/** Thrown/reported when the connection cannot be established or drops. Never a blank screen. */
export class GameConnectionError extends Error {
  constructor(
    message: string,
    override readonly cause?: unknown
  ) {
    super(message);
    this.name = 'GameConnectionError';
  }
}

export type ConnectionStatus = 'connecting' | 'connected' | 'disconnected' | 'error';

export interface GameConnectionHandlers {
  /** Fired on every authoritative state broadcast (schema patch applied). */
  onState?: (state: NetArenaRoomState) => void;
  /** Fired whenever a fresh LOS-gated view arrives for the local player. */
  onView?: (view: PlayerView) => void;
  /** Fired with tick events (fire/hit/kill) since the last broadcast, for shooting-feel effects (§9). */
  onEvents?: (events: readonly (FireEvent | HitEvent)[]) => void;
  /** Fired on connect/disconnect/error transitions, for UI to show a real message. */
  onStatusChange?: (status: ConnectionStatus, detail?: string) => void;
  /** Fired once, only for the client that created the room (§7/Task #20), with the server-generated room code to share. */
  onLobbyCreated?: (roomCode: string) => void;
}

/**
 * Thin wrapper around a `colyseus.js` `Room` connection. Owns exactly one
 * room at a time. All failure paths report through `onStatusChange` rather
 * than throwing into a render loop, so a dropped connection is always
 * user-visible (per the "never a blank screen" hard rule).
 *
 * Three ways to end up connected to an `arena` room (§7/Task #20 contract,
 * mirrors `ArenaRoom.ts`'s file header exactly):
 *   1. `create()` — Create Lobby. `client.create('arena', {})`; the SERVER
 *      generates the room code, delivered via `onLobbyCreated`.
 *   2. `joinByCode(roomCode)` — Join Lobby. `client.join('arena', { roomCode
 *      })`, where `roomCode` MUST already be trimmed+uppercased by the
 *      caller (`lobbyLogic.ts`'s `normalizeRoomCode`) — Colyseus's
 *      `.filterBy` match is case-sensitive server-side. On failure, throws
 *      a `GameConnectionError` whose `.rawMessage` is exactly the
 *      `MatchMakeError.message` a caller can feed to `parseLobbyJoinError`
 *      for a specific, actionable reason (never a generic "failed").
 *   3. `joinReservation(reservation)` — Random Matchmaking. Consumes a
 *      `SeatReservation` obtained from `MatchmakingConnection` below.
 */
export class GameConnection {
  private room: Room<NetArenaRoomState> | null = null;
  private readonly client: Client;

  constructor(
    gameServerUrl: string,
    private readonly handlers: GameConnectionHandlers
  ) {
    if (!gameServerUrl) {
      throw new GameConnectionError(
        'VITE_GAME_SERVER_URL is not set. Copy .env.example to .env and set it.'
      );
    }
    this.client = new Client(gameServerUrl);
  }

  get sessionId(): string | null {
    return this.room?.sessionId ?? null;
  }

  /**
   * Create a brand-new lobby (§7 "Create Lobby"). The server assigns the
   * room code; it arrives via `onLobbyCreated` once the room confirms
   * (mirrors `ArenaRoom.onJoin`'s `'lobbyCreated'` message, sent to the
   * first — creating — client only). `playerId` (the caller's real
   * `session.playerId`, per Task #18) is forwarded as a join option so the
   * server has it available even though the current `ArenaRoom` derives its
   * own `PlayerId` from `client.sessionId` — see this method's call sites
   * for why this is still the correct thing to send. `username` (the
   * account's display name, per Task #23) is forwarded the same way — the
   * server validates/sanitizes it independently
   * (`ArenaRoom.ts`'s `displayName.ts`), so this method does no local
   * validation beyond letting the caller omit it entirely.
   *
   * KNOWN RACE (verified against a live server — see Task #19's final
   * report for the full investigation, not a hypothesis): `ArenaRoom`
   * currently calls `client.send('lobbyCreated', ...)` synchronously from
   * within its server-side `onJoin`, which — over a real network hop —
   * reliably (100% reproduction across repeated live trials) arrives and
   * is dispatched by `colyseus.js` before this method's `await` can
   * resolve and hand back a `Room` object a caller could ever attach
   * `onLobbyCreated` to. `colyseus.js` does not buffer/replay messages
   * sent before a listener exists (confirmed by reading its `nanoevents`
   * dispatcher), so this is not something a client-side retry or
   * eager-registration pattern can close — even the exact
   * `bufferEarlyMessages`-style early-buffer pattern
   * `packages/server/test/testServer.ts` uses (which only reliably works
   * in that suite's same-process, same-tick test environment, not over a
   * real socket) was verified to still lose the message live. The correct
   * fix is server-side: defer the send by a tick in `ArenaRoom.onJoin`
   * (e.g. `this.clock.setTimeout(() => client.send(...), 0)`), which is
   * out of this task's scope — `packages/server` is a contract this task
   * codes against, not modifies. `main.tsx` adds a bounded client-side
   * timeout so a lost room code surfaces a real, honest message instead of
   * an infinite silent wait.
   */
  async create(playerId?: string, username?: string): Promise<void> {
    await this.connectVia(
      (client) => client.create<NetArenaRoomState>(ROOM_PROTOCOL.roomName, { playerId, username }),
      'Failed to create a lobby'
    );
  }

  /**
   * Join an existing lobby by its (already normalized) room code (§7 "Join
   * Lobby"). Rejects with a `GameConnectionError` carrying the server's
   * specific `MatchMakeError.message` — parse it with
   * `lobbyLogic.ts`'s `parseLobbyJoinError` to distinguish CODE_NOT_FOUND /
   * LOBBY_FULL / MATCH_ALREADY_STARTED and show the user the real reason.
   */
  async joinByCode(normalizedRoomCode: string, playerId?: string, username?: string): Promise<void> {
    await this.connectVia(
      (client) =>
        client.join<NetArenaRoomState>(ROOM_PROTOCOL.roomName, { roomCode: normalizedRoomCode, playerId, username }),
      `Failed to join room "${normalizedRoomCode}"`
    );
  }

  /**
   * Consume a `SeatReservation` obtained from `MatchmakingConnection`'s
   * `'matched'` message (§7 "Random Matchmaking"). This is the `arena`
   * connection step of the "queued -> matched -> consume -> leave"
   * sequence the task brief specifies — the caller is responsible for
   * calling `matchmakingRoom.leave()` on the SEPARATE matchmaking
   * connection afterward (the matchmaking room does not self-disconnect).
   */
  async joinReservation(reservation: SeatReservation): Promise<void> {
    await this.connectVia(
      (client) => client.consumeSeatReservation<NetArenaRoomState>(reservation),
      'Failed to join the matched game'
    );
  }

  /** Shared connect/wire-up logic for all three join paths above — one place that attaches handlers and reports failures, so the three public methods stay one-liners. */
  private async connectVia(
    connect: (client: Client) => Promise<Room<NetArenaRoomState>>,
    failureContext: string
  ): Promise<void> {
    this.handlers.onStatusChange?.('connecting');
    try {
      const room = await connect(this.client);
      this.room = room;

      room.onStateChange((state) => {
        this.handlers.onState?.(state);
      });

      room.onMessage(ROOM_PROTOCOL.serverViewMessage, (view: PlayerView) => {
        this.handlers.onView?.(view);
      });

      room.onMessage(ROOM_PROTOCOL.serverEventsMessage, (events: readonly TickEvent[]) => {
        const fireAndHit = events.filter(
          (e): e is FireEvent | HitEvent => e.kind === 'fire' || e.kind === 'hit'
        );
        this.handlers.onEvents?.(fireAndHit);
      });

      room.onMessage(ROOM_PROTOCOL.serverLobbyCreatedMessage, (payload: { roomCode: string }) => {
        this.handlers.onLobbyCreated?.(payload.roomCode);
      });

      room.onLeave((code) => {
        this.handlers.onStatusChange?.(
          'disconnected',
          `Disconnected from game server (code ${code}). The match cannot continue.`
        );
      });

      room.onError((code, message) => {
        this.handlers.onStatusChange?.('error', message ?? `Game server error (code ${code}).`);
      });

      this.handlers.onStatusChange?.('connected');
    } catch (err) {
      // A `MatchMakeError` (thrown by `ArenaRoom.onAuth`, e.g. a
      // `LobbyJoinError`) carries the specific `[CODE] message` text in
      // `.message` — pass it through verbatim rather than re-wrapping it,
      // so `parseLobbyJoinError` at the call site can recover the code.
      const detail = err instanceof Error ? err.message : String(err);
      this.handlers.onStatusChange?.('error', `${failureContext}: ${detail}`);
      throw new GameConnectionError(`${failureContext}: ${detail}`, err);
    }
  }

  /**
   * Send this tick's input INTENT to the server. Never asserts an outcome —
   * `PlayerInput` is intent-only by construction (§5), and this method does
   * no local validation/clamping beyond what the type already guarantees;
   * all authority is server-side.
   */
  sendInput(input: PlayerInput): void {
    if (!this.room) return;
    this.room.send(ROOM_PROTOCOL.clientInputMessage, input);
  }

  leave(): void {
    void this.room?.leave();
    this.room = null;
  }
}

// ---------------------------------------------------------------------------
// Random matchmaking (§7 "Random Matchmaking", Task #20's MatchmakingRoom)
// ---------------------------------------------------------------------------

/** Re-exported type-only (imported above) so callers (lobby components) don't need a direct `colyseus.js` import just for this shape. This IS colyseus.js's own `SeatReservation` — not a hand-rolled mirror, since `Client.consumeSeatReservation` requires the exact shape (`RoomAvailable`'s `clients`/`maxClients` fields included). */
export type { SeatReservation };

export interface MatchmakingHandlers {
  /** Sent immediately once this client is waiting alone for an opponent. */
  onQueued?: () => void;
  /** Sent to both clients once a second player joins — pass straight to `GameConnection.joinReservation`. */
  onMatched?: (reservation: SeatReservation) => void;
  /** Sent if the server failed to pair/create the match after both clients queued. */
  onFailed?: (reason: string) => void;
  onStatusChange?: (status: ConnectionStatus, detail?: string) => void;
}

/**
 * Thin wrapper around the `matchmaking` room (`packages/server/src/MatchmakingRoom.ts`).
 * A SEPARATE Colyseus room from `arena` — see that file's docblock for the
 * full pairing/race-handling contract this class only relays.
 */
export class MatchmakingConnection {
  private room: Room | null = null;
  private readonly client: Client;

  constructor(
    gameServerUrl: string,
    private readonly handlers: MatchmakingHandlers
  ) {
    if (!gameServerUrl) {
      throw new GameConnectionError('VITE_GAME_SERVER_URL is not set. Copy .env.example to .env and set it.');
    }
    this.client = new Client(gameServerUrl);
  }

  /** Join the matchmaking queue. Resolves once queued — NOT once matched (see `onMatched`). */
  async search(playerId?: string, username?: string): Promise<void> {
    this.handlers.onStatusChange?.('connecting');
    try {
      const room = await this.client.joinOrCreate(ROOM_PROTOCOL.matchmakingRoomName, { playerId, username });
      this.room = room;

      room.onMessage('queued', () => {
        this.handlers.onStatusChange?.('connected');
        this.handlers.onQueued?.();
      });

      room.onMessage('matched', (reservation: SeatReservation) => {
        this.handlers.onMatched?.(reservation);
      });

      room.onMessage('matchmakingFailed', (payload: { reason?: string }) => {
        this.handlers.onFailed?.(payload?.reason ?? 'Matchmaking failed for an unknown reason.');
      });

      room.onError((code, message) => {
        this.handlers.onStatusChange?.('error', message ?? `Matchmaking server error (code ${code}).`);
      });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      this.handlers.onStatusChange?.('error', `Failed to join matchmaking: ${detail}`);
      throw new GameConnectionError(`Failed to join matchmaking: ${detail}`, err);
    }
  }

  /**
   * Leave the matchmaking room. MUST be called after consuming a
   * `SeatReservation` (§7/Task #20: "the room does not self-disconnect") —
   * also doubles as "cancel search" while still queued/connecting.
   */
  leave(): void {
    void this.room?.leave();
    this.room = null;
  }
}

/** Re-exported for callers that want to distinguish a `MatchMakeError` (server-rejected join) from a plain network failure without importing `colyseus.js` directly. */
export { MatchMakeError };
