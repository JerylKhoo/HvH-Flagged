/**
 * Colyseus Room: runs the authoritative `tick()` from `@flagged/sim` each
 * simulation step, broadcasts `ArenaRoomState` (schema.ts), and sends each
 * client its own LOS-gated `PlayerView` out-of-band (see the note in
 * `schema.ts` on why that can't just be read off the shared schema).
 *
 * WIRE PROTOCOL (binding contract with `packages/client/src/net.ts` — do
 * not rename/reshape without updating both sides):
 *
 *   LOBBY / MATCHMAKING (§7, Task #20 — see `lobbyCode.ts`, `lobbyErrors.ts`,
 *   `MatchmakingRoom.ts` for the full contract):
 *
 *     - Create Lobby: `client.create('arena', {})`. The server generates a
 *       unique, readable, case-insensitive room code server-side (never
 *       trusts a client-supplied code) and sends it back once as a
 *       'lobbyCreated' message: `{ roomCode: string }`. Share this code with
 *       a friend.
 *     - Join Lobby: `client.join('arena', { roomCode })`, where `roomCode`
 *       is the (already-trimmed/uppercased — case-insensitive matching is a
 *       UX nicety, so normalize before sending) code from Create Lobby.
 *       Rejected with a distinct, actionable `MatchMakeError.message`
 *       (parseable via `lobbyErrors.ts`'s `parseLobbyJoinError`) for:
 *       code not found, and lobby full / match already started. See
 *       `ArenaRoom.onAuth` (static) — this is where that validation lives.
 *     - Random Matchmaking: connect to the SEPARATE `matchmaking` room
 *       (`MatchmakingRoom.ts`), not `arena`, via
 *       `client.joinOrCreate('matchmaking', {})`. A match is created only
 *       once TWO clients are queued simultaneously; see that file's
 *       docblock for the exact pairing protocol and race handling.
 *
 *   Once actually connected to an `arena` room (by any of the three paths
 *   above): `ArenaRoomState` (schema.ts) syncs automatically over the
 *   Colyseus protocol as soon as the client joins — this is the FULL
 *   authoritative state of BOTH players (position, health, etc). See the
 *   CRITICAL note below: the client must never render enemy state from this
 *   synced schema directly.
 *
 *   Client -> Server messages:
 *     - 'input'  payload: PlayerInput (@flagged/sim) — sent once per client
 *       simulation frame (client may send faster or slower than 30Hz; the
 *       server buffers the latest input per player per tick and validates
 *       it before use, see `sanitizeAndAdmitInput` below).
 *
 *   Server -> Client messages (out-of-band, NOT on the shared schema):
 *     - 'lobbyCreated' payload: { roomCode: string } — sent once, only to
 *       the client that created the room via `client.create('arena', {})`,
 *       immediately after the server-generated code is assigned.
 *     - 'view'   payload: PlayerView (@flagged/sim) — sent to EACH client
 *       individually, once per tick, containing ONLY that client's own
 *       full state plus LOS-visible enemies. THIS is what the honest
 *       renderer and the SDK's `view` argument must read from — never the
 *       shared `ArenaRoomState` schema's enemy fields, which carry full
 *       ground truth for both players with no masking (§5 view gate,
 *       schema.ts's docblock).
 *     - 'matchStart' payload: { mapWalls: AABB[]; playerIds: [string,string] }
 *       sent once when the second player joins and the match begins.
 *     - 'rejected' payload: { tick: number; reason: string } — sent when an
 *       inbound 'input' message fails validation (malformed, replayed, or
 *       out-of-order) so the client can surface/debug it; the tick is
 *       simply dropped server-side, never crashes the room.
 *
 * Detector integration seam (Task #8, Wave 4b): `onTickEvents` is a plain
 * callback registered via `ArenaRoom.setTickEventListener()`, invoked once
 * per simulation tick with that tick's post-tick `WorldState` and that
 * tick's `TickEvent[]`. Wave 4b hooks detector inference here without this
 * file needing to import `detector.ts` or know anything about feature
 * extraction/ONNX.
 *
 * NOTE (Wave 4b correctness fix): the listener now fires on EVERY
 * simulation step, not only steps that produced a non-empty `events`
 * array, and it now receives the full `WorldState` alongside `events`.
 * The detector's windowed features (§8) — angular velocity, aim-onset
 * while occluded, fraction of ticks moving — depend on every tick's
 * yaw/pitch/position, not just fire/hit ticks; `TickEvent[]` alone cannot
 * reconstruct that for movement-only ticks. `events` is kept in the
 * callback (often `[]`) so listeners that only care about fires/hits/
 * kills don't need to re-derive them from `WorldState`.
 *
 * Detector ATTACHMENT (Wave 4b): rather than importing `detector.ts`
 * directly (which would couple this file to ONNX/feature-extraction
 * internals), a `DetectorRoomHook` factory is threaded through Colyseus's
 * own room-options mechanism: `index.ts` calls
 * `server.define('arena', ArenaRoom, { detectorHookFactory })`, and
 * Colyseus merges that into every room's `onCreate(options)` call (see
 * `@colyseus/core`'s `createRoom`: `room.onCreate(merge({}, clientOptions,
 * handler.options))`). `onCreate` below calls the factory (if present) to
 * get a fresh per-match hook, registers it via `setTickEventListener`, and
 * writes its per-tick suspicion snapshot into `state.suspicion` (the
 * `MapSchema<number>` `schema.ts` reserves for exactly this, §9 gauges).
 * If no factory is supplied (e.g. a unit test constructing `ArenaRoom`
 * directly), the room runs with no detector — same as a failed model load.
 *
 * MATCH-RESULT REPORTING (integration pass, gap #3, §4/§7.5): §4 requires
 * the realtime server to REPORT match results to `packages/api`, which
 * owns the database — this room must never write to a DB directly. Same
 * injection pattern as the detector hook: an optional `MatchResultReporter`
 * is threaded through room options (`server.define('arena', ArenaRoom, {
 * matchResultReporter })`, wired in `index.ts`). `runSimulationStep` calls
 * `reportMatchOnce()` after every step; it is a no-op until the match has
 * actually ended (`world.status === 'roundOver'`, i.e. a kill landed — v1
 * is single-round per match, §5/§10) OR either player has been flagged by
 * the detector (§8: "flag = round disqualification" — a flag ends the
 * round immediately, it does not wait for a kill), and reports at most
 * once per room (`matchReported` guards re-entry, since suspicion keeps
 * updating asynchronously after the round-ending tick). No reporter
 * configured (e.g. a unit test constructing `ArenaRoom` directly, or a
 * dev server run without `API_URL` set) is a silent no-op, matching the
 * detector's own graceful-degradation contract — never crashes the room,
 * never blocks the simulation loop.
 */

import { randomUUID } from 'node:crypto';
import { Room, matchMaker, type Client } from 'colyseus';
import {
  SIM_CONSTANTS,
  tick as simTick,
  viewFor,
  defaultMapGeometry,
  spawnPositions,
  spawnFacingYaw,
  type PlayerId,
  type PlayerInput,
  type PlayerState,
  type TickEvent,
  type WorldState,
  type MapGeometry
} from '@flagged/sim';
import {
  ArenaRoomState,
  PlayerStateSchema,
  Vec3Schema,
  AABBSchema,
  MapGeometrySchema,
  RoundResultSchema
} from './schema.js';
import { ReplayRecorder, type MatchReplay } from './replay.js';
import { generateUniqueRoomCode, normalizeRoomCode } from './lobbyCode.js';
import { LobbyJoinError } from './lobbyErrors.js';
import { fallbackDisplayName, sanitizeDisplayName } from './displayName.js';

/** 1v1 only for v1 (§7) — exactly two seats per room. */
const MAX_CLIENTS = 2;

/** Upper bound on an account player id (a UUID is 36 chars); anything longer is not one of ours. */
const MAX_ACCOUNT_PLAYER_ID_LENGTH = 64;

/**
 * Validate a client-supplied account player id at the room boundary (§5:
 * never trust anything off the wire). Returns null for anything that is not
 * a plausible id, in which case the match simply reports under the session
 * id as before — degraded, but never crashing and never attributing a match
 * to a forged account.
 */
/**
 * Coerce a detector suspicion reading into the [0,1] the API contract
 * requires. Guards against NaN/Infinity/undefined from inference — see the
 * call site in `reportMatchOnce` for why this matters more than it looks.
 */
export function safeSuspicion(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

export function sanitizeAccountPlayerId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_ACCOUNT_PLAYER_ID_LENGTH) return null;
  // Account ids are UUIDs; allow the conservative id charset only.
  if (!/^[A-Za-z0-9_-]+$/.test(trimmed)) return null;
  return trimmed;
}

// Map geometry and spawn construction now live in `@flagged/sim`
// (`packages/sim/src/arena.ts`) — shared by this room, the replay viewer,
// and tests, so they can all build the exact same starting `WorldState`.
// See that file's header for why this moved out of being module-private
// here (it used to be `defaultMapGeometry()`/`spawnPositions()`, both
// unexported, right at this spot).

/**
 * Minimal shape `detector.ts`'s `LiveDetectorTracker` satisfies. Declared
 * here (not imported from `detector.ts`) so this file stays decoupled from
 * ONNX/feature-extraction internals — see the detector-attachment note in
 * this file's docblock.
 */
export interface DetectorRoomHook {
  onTick(tick: number, world: WorldState, events: readonly TickEvent[]): Promise<void> | void;
  getSuspicion(playerId: PlayerId): number;
  /**
   * Progress toward a flag, 0..1 — what the on-screen gauge shows (§9).
   * NOT the raw model score (`getSuspicion`), which sits around 0.6-0.7 for
   * ordinary honest play and so reads as "nearly caught" to a player who is
   * nowhere near being disqualified. Optional so a hook that predates this
   * (or a test stub) still satisfies the interface; callers fall back to
   * `getSuspicion` when it is absent.
   */
  getGaugeValue?(playerId: PlayerId): number;
  getFlagged(playerId: PlayerId): boolean;
  readonly modelVersion: string | null;
}

/** One completed match's result, exactly the shape `packages/api`'s `POST /matches` (`matches.ts`'s `reportMatchSchema`) expects. */
export interface MatchResultPayload {
  readonly matchId: string;
  readonly playerAId: PlayerId;
  readonly playerBId: PlayerId;
  readonly scoreA: number;
  readonly scoreB: number;
  readonly flaggedA: boolean;
  readonly flaggedB: boolean;
  /** True when that player LEFT a live match. The API resolves a forfeit as a loss regardless of score. */
  readonly forfeitedA?: boolean;
  readonly forfeitedB?: boolean;
  readonly suspicionA: number;
  readonly suspicionB: number;
  readonly detectorVersion: string;
}

/**
 * The seam `ArenaRoom` reports through when a match ends (§4, integration
 * pass gap #3) — implemented by an HTTP-backed adapter in `index.ts` so
 * this file stays decoupled from `fetch`/API-URL/retry concerns. Declared
 * here (not imported from anywhere) for the same reason as
 * `DetectorRoomHook`: keeps this file's dependency surface to `@flagged/sim`
 * plus Colyseus only.
 */
export interface MatchResultReporter {
  reportMatch(payload: MatchResultPayload): Promise<void>;
}

/**
 * One player's recorded input log, exactly the shape `packages/api`'s
 * `POST /replays` (`replayStore.ts`'s `appendReplaySchema`) expects.
 */
export interface ReplayLogPayload {
  readonly playerId: PlayerId;
  readonly inputs: readonly PlayerInput[];
}

/**
 * The seam `ArenaRoom` reports a completed match's replay through (Task
 * #25 — replay viewer). Parallel to `MatchResultReporter`: implemented by
 * an HTTP-backed adapter in `index.ts` so this file never imports `fetch`/
 * API-URL concerns directly. Persisting BOTH the per-player input logs and
 * the exact starting `WorldState` (map is reconstructible via
 * `defaultMapGeometry()`, but the RNG seed and player order are per-match
 * and were never recorded anywhere before this) is what lets a client
 * later replay the match bit-exactly through `@flagged/sim`'s `tick()` —
 * see `replay.ts`'s `MatchReplay`/`replayMatch` for the reference replay
 * path this mirrors.
 */
export interface ReplayReporter {
  reportReplay(matchId: PlayerId, initialState: WorldState, logs: readonly ReplayLogPayload[]): Promise<void>;
}

/**
 * Options a client may pass when joining/creating the room, PLUS the
 * server-only `detectorHookFactory` injected via `server.define`'s
 * `defaultOptions` (never sent by a client — Colyseus merges server
 * options over client options, so a malicious client cannot override this
 * field with its own object).
 */
interface ArenaRoomCreateOptions {
  readonly roomCode?: string;
  /**
   * The joining client's ACCOUNT player id (`session.playerId`, Task #18) —
   * distinct from `client.sessionId`, which is ephemeral and changes every
   * connection. The simulation keys everything off sessionId (it only needs
   * per-match identity), but a reported match result must be attributed to
   * the real account or it can never appear on that player's leaderboard row
   * or match history. Client-supplied, so validated at the boundary below.
   */
  readonly playerId?: unknown;
  /**
   * Client-supplied display name (Task #23 — Tab scoreboard usernames),
   * forwarded by `net.ts`'s `create`/`joinByCode`/`search` alongside the
   * existing `playerId`. Untrusted, arbitrary client text — `onJoin` below
   * is the ONLY place this is read, and it always passes through
   * `displayName.ts`'s `sanitizeDisplayName` before touching room state or
   * the synced schema; never used, logged, or stored raw.
   */
  readonly username?: unknown;
  readonly detectorHookFactory?: () => DetectorRoomHook;
  readonly matchResultReporter?: MatchResultReporter;
  readonly replayReporter?: ReplayReporter;
}

/**
 * Per-connection bookkeeping the room needs beyond what Colyseus's `Client`
 * already tracks. Kept out of `client.userData` typing gymnastics by using
 * a room-local Map keyed by `sessionId`.
 */
interface ConnectionState {
  readonly playerId: PlayerId;
  /** The account id this seat belongs to, or null for an unauthenticated/legacy client. See `ArenaRoomCreateOptions.playerId`. */
  readonly accountPlayerId: string | null;
  /** Highest `PlayerInput.tick` accepted so far from this client — used to reject replayed/out-of-order ticks. */
  lastAcceptedInputTick: number;
}

/**
 * Resolve the display name to store for a newly-joined client (Task #23):
 * the sanitized client-supplied `username` join option if it survives
 * `sanitizeDisplayName`, else a shortened-session-id fallback — so
 * `state.usernames` always has an entry for every seated player and callers
 * never need to null-check it.
 */
function resolveDisplayName(rawUsername: unknown, sessionId: string): string {
  return sanitizeDisplayName(rawUsername) ?? fallbackDisplayName(sessionId);
}

type TickEventListener = (tick: number, world: WorldState, events: readonly TickEvent[]) => void;

export class ArenaRoom extends Room<ArenaRoomState> {
  override maxClients = MAX_CLIENTS;

  /**
   * Static auth hook (§7, Task #20 — "Join by code" distinct errors).
   * Colyseus's matchmaker calls this BEFORE selecting/creating any room
   * instance, for `create`/`join`/`joinOrCreate` alike (`callOnAuth` in
   * `@colyseus/core`'s `MatchMaker.ts` resolves it off the ROOM CLASS, not
   * an instance) — this is the one seam that can reject a matchmake request
   * with a caller-chosen message before the generic "no rooms found with
   * provided criteria" (`join`) or silent room creation (`joinOrCreate`)
   * would otherwise happen. A thrown `Error`'s `.message` is forwarded
   * verbatim to the client as `MatchMakeError.message` (see
   * `colyseus.js`'s `Client.createMatchMakeRequest`) — `lobbyErrors.ts`
   * documents exactly how the `[CODE]` prefix survives that trip.
   *
   * Only validates when the client supplied `roomCode` — this is the
   * "Join Lobby" path. "Create Lobby" (`client.create`) always makes a
   * fresh room (nothing to validate against). Random matchmaking never
   * calls this room type directly (`MatchmakingRoom` reserves the seat on
   * the client's behalf via `matchMaker.reserveSeatFor`, which does not
   * re-run `onAuth`), so it is unaffected by this check.
   */
  static override async onAuth(_token: string, options: ArenaRoomCreateOptions): Promise<boolean> {
    const rawCode = options?.roomCode;
    if (rawCode === undefined || rawCode === null) return true; // Not a code-join — defer to normal matchmaking.
    if (typeof rawCode !== 'string' || normalizeRoomCode(rawCode).length === 0) {
      // Malformed/blank code from the boundary — never let it reach tick()
      // or a raw Colyseus query; treat it the same as "not found" so the
      // client gets an actionable message instead of a crash.
      throw new LobbyJoinError('CODE_NOT_FOUND');
    }

    const code = normalizeRoomCode(rawCode);
    const candidates = await matchMaker.query({ name: 'arena', roomCode: code } as Partial<{ name: string; roomCode: string }>);
    const room = candidates[0];
    if (!room) throw new LobbyJoinError('CODE_NOT_FOUND');

    // This room type locks the instant its 2nd seat is reserved (maxClients
    // = 2, §7 "1v1 only"), which is the exact same instant the match starts
    // — there is no "full but not yet started" state to distinguish here,
    // so `locked` alone is a precise signal. Report it as "already started"
    // since that is the more informative framing for a friend arriving
    // after their partner's match has begun.
    if (room.locked || room.clients >= room.maxClients) {
      throw new LobbyJoinError('MATCH_ALREADY_STARTED');
    }

    return true;
  }

  /** Authoritative world state — the single source of truth this room owns. Never mutated in place; every tick reassigns this to `tick()`'s `nextState`. */
  private world!: WorldState;

  /** Latest validated input per player, applied on the NEXT simulation step and then cleared (a player who sends nothing this tick is treated as "no new input" per `tick()`'s documented contract). */
  private pendingInputs: Partial<Record<PlayerId, PlayerInput>> = {};

  private connections = new Map<string, ConnectionState>();
  private playerIds: PlayerId[] = [];
  private replayRecorder: ReplayRecorder | null = null;
  private tickEventListener: TickEventListener | null = null;
  private matchStarted = false;
  private detectorHook: DetectorRoomHook | null = null;
  private matchResultReporter: MatchResultReporter | null = null;
  private replayReporter: ReplayReporter | null = null;
  /** Guards `reportMatchOnce()` re-entry — a match is reported at most once per room, even though suspicion keeps updating asynchronously after the round-ending tick (§4, gap #3). */
  private matchReported = false;
  /** Set when a player leaves a live match — reported so the API resolves it as a loss regardless of score. */
  private forfeitedPlayerId: PlayerId | null = null;
  /** This room's own match id, generated once at match start so replay rows (`api`'s `replay_logs`) and the reported result (`api`'s `matches` row) share the same key. */
  private matchId: string | null = null;
  /** Server-generated lobby code assigned in `onCreate` (§7, Task #20) — sent to the creating client via `'lobbyCreated'` on their `onJoin`. */
  private roomCode: string | null = null;

  /**
   * Registers a callback invoked once per simulation tick with that tick's
   * events. This is the detector-inference seam (Wave 4b) — `ArenaRoom`
   * has no knowledge of what the listener does with the events.
   */
  setTickEventListener(listener: TickEventListener | null): void {
    this.tickEventListener = listener;
  }

  /** Snapshot of the recorded input log for this match so far, for persistence via `packages/api`. */
  getReplay(): MatchReplay | null {
    return this.replayRecorder?.toReplay() ?? null;
  }

  /** Whether `playerId` has crossed the detector's flag threshold this match (round DQ, §7.5/§8) — false if no detector is attached. */
  isPlayerFlagged(playerId: PlayerId): boolean {
    return this.detectorHook?.getFlagged(playerId) ?? false;
  }

  /** The detector model version this room's suspicion scores were produced under (§7.5 — recorded on the match for detector-season comparability), or `null` if no detector is attached. */
  getDetectorVersion(): string | null {
    return this.detectorHook?.modelVersion ?? null;
  }

  override async onCreate(options: ArenaRoomCreateOptions): Promise<void> {
    const map = defaultMapGeometry();
    this.world = {
      tick: 0,
      players: {},
      playerOrder: ['__pending_a__', '__pending_b__'],
      map,
      rng: { seed: (Date.now() ^ 0x9e3779b9) >>> 0 },
      status: 'warmup',
      scores: {},
      kills: {},
      deaths: {},
      round: 1,
      phaseEndTick: -1,
      roundHistory: [],
      matchWinner: null
    };

    this.state = new ArenaRoomState();
    this.state.map = mapGeometryToSchema(map);

    // Lobby code assignment (§7, Task #20 — "Create Lobby"). ALWAYS
    // server-generated, NEVER a client-supplied value (hard rule: never
    // trust client claims about lobby state) — a client that passed its
    // own `roomCode` (e.g. a stale test fixture) is silently overridden.
    // Random-matchmaking-created rooms (via `MatchmakingRoom`) get a code
    // too even though nobody needs to type it in; it's harmless and keeps
    // every `arena` room uniformly joinable/inspectable by code.
    //
    // Written directly onto `this.listing` (NOT via `setMetadata`, which
    // nests under `.metadata` — `filterBy(['roomCode'])`/`getFilterOptions`
    // compare a TOP-LEVEL listing field, see `RegisteredHandler.getFilterOptions`
    // and `Query.filter`'s flat `room[field] !== conditions[field]`). Set
    // before this method returns so `handleCreateRoom`'s subsequent
    // `room.listing.save()` persists it — a later `join`'s
    // `matchMaker.query`/`onAuth` check needs to see it immediately.
    const roomCode = await generateUniqueRoomCode(async (candidate) => {
      const existing = await matchMaker.query({ name: 'arena', roomCode: candidate } as Partial<{
        name: string;
        roomCode: string;
      }>);
      return existing.length > 0;
    });
    (this.listing as unknown as { roomCode: string }).roomCode = roomCode;
    this.roomCode = roomCode;

    this.onMessage('input', (client: Client, message: unknown) => {
      this.handleInputMessage(client, message);
    });

    // Match-result / replay reporting seams (§4, §7.5, Task #25). Server-only
    // options — never trust a client-supplied reporter (Colyseus merges
    // server `defaultOptions` over client-supplied ones, so a client cannot
    // override these). BUG FIX: these fields were previously declared but
    // never assigned from `options` anywhere in this method, so
    // `reportMatchOnce()`'s `!this.matchResultReporter` guard was always
    // true for every live room — a live 1v1 never reported a match result or
    // a replay to `packages/api` regardless of what `index.ts` wired up.
    if (options.matchResultReporter) {
      this.matchResultReporter = options.matchResultReporter;
    }
    if (options.replayReporter) {
      this.replayReporter = options.replayReporter;
    }

    // Detector attachment (Wave 4b) — see this file's docblock. Server-only
    // option; never trust a client-supplied `detectorHookFactory` (Colyseus
    // merges server `defaultOptions` over client-supplied ones, so this is
    // safe, but we also never read it from anywhere else).
    if (options.detectorHookFactory) {
      this.detectorHook = options.detectorHookFactory();
      this.setTickEventListener((tickNumber, world, events) => {
        // Inference is async (ONNX session.run), but the simulation loop
        // itself is not gated on it — a slow/hung inference call must
        // never stall the authoritative tick. We fire-and-track via a
        // promise and sync the gauge once it resolves, rather than
        // awaiting inline here (this callback's own signature is
        // fire-and-forget per `TickEventListener`, see its declaration).
        const hook = this.detectorHook;
        if (!hook) return;
        Promise.resolve(hook.onTick(tickNumber, world, events))
          .then(() => this.syncSuspicionFromDetector())
          .catch((err: unknown) => this.logServerError('detector hook onTick failed', err));
      });
    }

    // Fixed 30Hz authoritative tick (§5, §7) — Colyseus's own
    // `setSimulationInterval` drives the loop; we still pace ourselves off
    // wall-clock so drift doesn't accumulate the way a naive fixed counter
    // would under event-loop jitter.
    this.setSimulationInterval(() => this.runSimulationStep(), 1000 / SIM_CONSTANTS.TICK_RATE_HZ);
  }

  override onJoin(client: Client, options?: ArenaRoomCreateOptions): void {
    if (this.playerIds.length >= MAX_CLIENTS) {
      // maxClients should already prevent this, but never trust the
      // transport layer alone — fail closed.
      client.leave();
      return;
    }

    const playerId: PlayerId = client.sessionId;
    this.playerIds.push(playerId);
    const accountPlayerId = sanitizeAccountPlayerId(options?.playerId);
    this.connections.set(client.sessionId, {
      playerId,
      accountPlayerId,
      lastAcceptedInputTick: -1
    });

    // Task #23: validate the client-supplied display name at THIS boundary
    // (never trust it further up/downstream) and mirror the sanitized
    // result — never the raw value — into the synced schema so both
    // clients can render it. A missing/invalid name (spectator/bot/legacy
    // client) falls back to a shortened session id rather than leaving the
    // map without an entry for this player.
    this.state.usernames.set(playerId, resolveDisplayName(options?.username, client.sessionId));

    if (this.playerIds.length === 1 && this.roomCode) {
      // First joiner is the room's creator (Create Lobby, §7/Task #20) —
      // tell them the server-generated code so they can share it. The
      // second joiner (arriving via Join Lobby or matched via
      // MatchmakingRoom) already knows/doesn't need the code.
      //
      // DEFERRED BY A TICK, deliberately. `onJoin` runs before the client's
      // own `create()`/`join()` promise resolves, so a synchronous send here
      // lands before the caller has had any chance to register an
      // `onMessage('lobbyCreated')` handler — and colyseus.js does not buffer
      // messages that arrive with no listener attached. The message was
      // therefore dropped 100% of the time over a real socket (it only
      // "worked" in in-process tests), leaving the creator with no code to
      // share. `setImmediate` pushes the send past the current macrotask, by
      // which point the client's promise has resolved and its handler is
      // attached.
      const roomCode = this.roomCode;
      setImmediate(() => {
        // The creator may have disconnected during that tick.
        if (this.connections.has(client.sessionId)) {
          client.send('lobbyCreated', { roomCode });
        }
      });
    }

    const [posA, posB] = spawnPositions();
    const seatIndex: 0 | 1 = this.playerIds.length === 1 ? 0 : 1;
    const spawnPos = seatIndex === 0 ? posA : posB;
    const facingYaw = spawnFacingYaw(seatIndex);

    const newPlayer: PlayerState = {
      id: playerId,
      pos: spawnPos,
      yaw: facingYaw,
      pitch: 0,
      vel: { x: 0, y: 0, z: 0 },
      health: SIM_CONSTANTS.MAX_HEALTH,
      weapon: 'rifle',
      lastFireTick: -1,
      // Ammo model (§5 user-confirmed spec): every match starts with a full
      // magazine and full reserve — 24 + (24*2) = 72 rounds total.
      ammoInMag: SIM_CONSTANTS.MAG_SIZE,
      ammoReserve: SIM_CONSTANTS.RESERVE_AMMO_MAX,
      reloadEndTick: -1
    };

    this.world = {
      ...this.world,
      players: { ...this.world.players, [playerId]: newPlayer },
      playerOrder: this.buildPlayerOrder()
    };

    this.syncSchemaFromWorld();

    if (this.playerIds.length === MAX_CLIENTS && !this.matchStarted) {
      this.matchStarted = true;
      // Task #21: every round (including the first) opens with a 5-second
      // frozen countdown, not straight into 'active' — `tick()`'s own
      // Pass 3 would eventually make this same transition on its next call
      // if left at 'warmup' (see tick.ts's docblock), but setting it here
      // explicitly keeps this room's match-start moment self-contained and
      // matches this method's pre-existing pattern of driving `status`
      // directly rather than relying on tick()'s fallback.
      this.world = {
        ...this.world,
        status: 'countdown',
        phaseEndTick: this.world.tick + SIM_CONSTANTS.PRE_ROUND_COUNTDOWN_TICKS
      };
      this.replayRecorder = new ReplayRecorder(this.roomId, this.world);
      // BUG FIX: this field was previously declared (`private matchId:
      // string | null = null`) but never assigned anywhere in this class,
      // so `reportMatchOnce()`'s `!this.matchId` guard was always true —
      // no live 1v1 match was ever reported to `packages/api`, regardless
      // of whether a reporter was wired up. Generated once, here, at the
      // exact moment both seats are filled and the replay recorder starts,
      // so the match-result row and the replay's rows share one key.
      this.matchId = randomUUID();
      const playerIdsTuple = this.world.playerOrder;
      for (const c of this.clients) {
        c.send('matchStart', {
          mapWalls: this.world.map.walls,
          playerIds: playerIdsTuple
        });
      }
    }
  }

  override onLeave(client: Client): void {
    const conn = this.connections.get(client.sessionId);
    this.connections.delete(client.sessionId);
    // 1v1: a client leaving mid-match ends it. We don't remove the player
    // from `world` (so the remaining client still sees a consistent final
    // state/replay) — we just stop admitting further input from them by
    // virtue of `connections` no longer having an entry.
    if (conn) this.forfeitOnLeave(conn.playerId);
  }

  /**
   * Leaving a live match is a LOSS for the leaver and a win for whoever
   * stayed (user rule: "leaving a game automatically counts as a loss...
   * it doesn't create a new player bot player or what not"). No bot
   * substitution — a 1v1 that loses a player is simply over.
   *
   * Previously `onLeave` only stopped admitting input, so a rage-quit left
   * the match hanging forever: never `matchOver`, never reported, no rating
   * change for EITHER player, and the remaining client stuck staring at a
   * frozen opponent. Quitting was strictly better than losing, which is the
   * one outcome a ranked ladder must never allow.
   *
   * Deliberately mirrors `forceMatchOverOnFlagIfNeeded`'s shape: force
   * `matchOver`, name the winner, sync the schema, then let the normal
   * `reportMatchOnce()` path record it (so Glicko-2, match history and the
   * replay all behave exactly as they do for a played-out match).
   *
   * No-ops when the match never started or has already ended, so leaving
   * from the lobby, after a legitimate finish, or as the second player to
   * disconnect can never rewrite a settled result.
   */
  private forfeitOnLeave(leaverId: PlayerId): void {
    if (!this.matchStarted) return;
    if (this.world.status === 'matchOver') return;

    this.forfeitedPlayerId = leaverId;

    const winner = this.world.playerOrder.find((id) => id !== leaverId) ?? null;
    this.world = {
      ...this.world,
      status: 'matchOver',
      phaseEndTick: -1,
      matchWinner: winner
    };
    this.syncSchemaFromWorld();
    this.reportMatchOnce();
  }

  override onDispose(): void {
    this.setTickEventListener(null);
    this.detectorHook = null;
  }

  /**
   * Copy the detector hook's latest per-player suspicion into
   * `state.suspicion` (the `MapSchema<number>` `schema.ts` reserves for
   * the live gauge, §9). Safe to call with no players present yet — the
   * hook simply has nothing to report.
   */
  private syncSuspicionFromDetector(): void {
    if (!this.detectorHook) return;
    for (const playerId of this.world.playerOrder) {
      if (!this.world.players[playerId]) continue;
      // Publish the GAUGE value, not the raw score — see `getGaugeValue`'s
      // docblock on `DetectorRoomHook`.
      const gauge = this.detectorHook.getGaugeValue
        ? this.detectorHook.getGaugeValue(playerId)
        : this.detectorHook.getSuspicion(playerId);
      this.state.suspicion.set(playerId, gauge);
    }

    // The detector resolves asynchronously, so a flag (or a round that
    // ended on a previous tick) may only become known just now.
    this.forceMatchOverOnFlagIfNeeded();

    // No-op if the match was already reported (§4/§7.5 — see this method's
    // docblock for why this only fires on `matchOver`, not every `roundOver`).
    this.reportMatchOnce();
  }

  /**
   * §7.5: "A detector flag ends the WHOLE match immediately" — a hard loss
   * for the flagged player regardless of score/round. Checked every tick
   * (see both call sites above) since a flag can land at any point, not
   * just a round boundary. No-op once the match is already over (idempotent
   * — safe to call unconditionally every tick) or if no detector is
   * attached (matches this room's existing graceful-degradation contract:
   * a room with no detector simply never flags anyone).
   *
   * Deliberately does NOT touch `scores`/`kills`/`deaths`/`roundHistory` —
   * the flagged player's round wins so far stand, they just no longer
   * matter, since `matchWinner` overrides them for match-outcome purposes.
   * If BOTH players are flagged (edge case), the one earlier in
   * `playerOrder` is treated as the "primary" flag for `matchWinner`
   * purposes — §7.5's "both flagged -> double loss / draw-down" is a
   * ranking-layer (`packages/api`) concern, not a `WorldState` one; this
   * room only needs to stop the match and report both `flaggedA`/`flaggedB`
   * as true, which `reportMatchOnce()`'s payload already does independently
   * of `matchWinner`.
   */
  private forceMatchOverOnFlagIfNeeded(): void {
    if (!this.detectorHook) return;
    if (this.world.status === 'matchOver') return;

    const flaggedPlayerId = this.world.playerOrder.find((id) => this.detectorHook?.getFlagged(id) ?? false);
    if (!flaggedPlayerId) return;

    const winner = this.world.playerOrder.find((id) => id !== flaggedPlayerId) ?? null;
    this.world = {
      ...this.world,
      status: 'matchOver',
      phaseEndTick: -1,
      matchWinner: winner
    };
    this.syncSchemaFromWorld();
  }

  /**
   * Report this room's completed match to the API exactly once (§4, §7.5).
   *
   * The realtime server never writes the database directly — it reports the
   * result and `packages/api` owns persistence + the Glicko-2 update. That
   * split keeps match latency off the DB (§4).
   *
   * A no-op until the MATCH has actually ended (`status === 'matchOver'`) —
   * NOT every `roundOver` (Task #21 fix: a 1v1 is now first-to-12 ROUNDS,
   * so `status` passes through `roundOver` up to 23 times over the course
   * of one match; reporting on every one of those would both spam the API
   * with partial results and let `matchReported` latch closed after round
   * one, silently dropping every subsequent round's real final result).
   * `matchOver` is reached either by a player winning 12 rounds (`tick()`
   * itself) or by `forceMatchOverOnFlag()` below immediately ending the
   * match on a detector flag (§7.5 hard loss, regardless of score).
   *
   * `matchReported` guards re-entry because this is called from two places:
   * synchronously after each simulation step (catching the score-based
   * match end, which does not depend on the detector) and again after each
   * async detector sync (so the reported suspicion/flag values reflect the
   * detector's final word rather than a stale mid-match reading).
   *
   * Reporting is best-effort: a failed HTTP call is logged server-side and
   * swallowed. An unreachable API must never crash a live room or surface
   * as an unhandled rejection — the match already happened, and the players
   * should finish it regardless of whether the ladder recorded it.
   */
  /**
   * Map a simulation player id (a Colyseus session id) to the account id that
   * seat belongs to, falling back to the session id when the client never
   * supplied a valid one. See `reportMatchOnce` for why this translation
   * exists.
   */
  private accountIdFor(simPlayerId: PlayerId): string {
    for (const conn of this.connections.values()) {
      if (conn.playerId === simPlayerId) return conn.accountPlayerId ?? simPlayerId;
    }
    return simPlayerId;
  }

  private reportMatchOnce(): void {
    if (this.matchReported) return;
    if (this.world.status !== 'matchOver') return;
    if (!this.matchId) return;

    const [playerAId, playerBId] = this.world.playerOrder;
    if (!playerAId || !playerBId) return;

    // Report under the ACCOUNT ids, not the ephemeral Colyseus session ids
    // the simulation runs on. Reporting session ids created a throwaway
    // `players` row per match ("PI6FlFAbL"), so a real account never got a
    // leaderboard row or a match-history entry no matter how many matches
    // it played. Falls back to the session id for an unauthenticated client
    // so a match is still recorded rather than silently dropped.
    const reportedA = this.accountIdFor(playerAId);
    const reportedB = this.accountIdFor(playerBId);

    // Latch BEFORE the await so a second call during the in-flight request
    // cannot double-report.
    this.matchReported = true;

    if (this.matchResultReporter) {
      const payload: MatchResultPayload = {
        matchId: this.matchId,
        playerAId: reportedA,
        playerBId: reportedB,
        scoreA: this.world.scores[playerAId] ?? 0,
        scoreB: this.world.scores[playerBId] ?? 0,
        flaggedA: this.detectorHook?.getFlagged(playerAId) ?? false,
        flaggedB: this.detectorHook?.getFlagged(playerBId) ?? false,
        forfeitedA: this.forfeitedPlayerId === playerAId,
        forfeitedB: this.forfeitedPlayerId === playerBId,
        // `?? 0` is NOT enough here: it only catches null/undefined, and a
        // NaN from inference passes straight through. The API validates
        // suspicion as a number in [0,1], and a NaN body is rejected by
        // Express's JSON layer BEFORE Zod runs — surfacing as a bare
        // "400 Bad Request" with no error detail, which silently dropped
        // every finished match (no leaderboard row, no replay). Clamp here so
        // a bad inference can never cost a player their recorded match.
        suspicionA: safeSuspicion(this.detectorHook?.getSuspicion(playerAId)),
        suspicionB: safeSuspicion(this.detectorHook?.getSuspicion(playerBId)),
        // §7.5: ratings stay comparable only within a detector season, so the
        // version that adjudicated THIS match is recorded on it. A room running
        // without a loaded model reports 'none' rather than silently claiming a
        // version it never ran.
        detectorVersion: this.detectorHook?.modelVersion ?? 'none',
      };

      void Promise.resolve(this.matchResultReporter.reportMatch(payload)).catch((error: unknown) => {
        this.logServerError('failed to report match result to api', {
          matchId: payload.matchId,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    }

    // Replay persistence (Task #25 — full 3D replay playback needs the
    // exact starting `WorldState` plus every accepted input, not just the
    // match's final score). `this.replayRecorder` is only non-null once
    // both seats have filled (see the match-start block above), which is
    // always true by the time `world.status === 'matchOver'` can be
    // reached, but a defensive null-check costs nothing.
    if (this.replayReporter && this.replayRecorder) {
      const replay = this.replayRecorder.toReplay();
      const matchId = this.matchId;
      const logsByPlayer = new Map<PlayerId, PlayerInput[]>();
      for (const entry of replay.entries) {
        const bucket = logsByPlayer.get(entry.playerId) ?? [];
        bucket.push(entry.input);
        logsByPlayer.set(entry.playerId, bucket);
      }
      const logs: ReplayLogPayload[] = [...logsByPlayer.entries()].map(([playerId, inputs]) => ({
        playerId,
        inputs
      }));

      void Promise.resolve(this.replayReporter.reportReplay(matchId, replay.initialState, logs)).catch(
        (error: unknown) => {
          this.logServerError('failed to report replay to api', {
            matchId,
            error: error instanceof Error ? error.message : String(error)
          });
        }
      );
    }
  }

  /**
   * Validates and admits one client's inbound 'input' message. This is the
   * server boundary (§5, §7): never trust magnitudes, never let a
   * malformed payload crash the room. Rejects (log + safe client message,
   * drop the tick) rather than throwing on:
   *   - malformed shape (missing/wrong-typed fields)
   *   - non-finite numbers (NaN/Infinity injected to break clamps downstream)
   *   - replayed or out-of-order ticks (tick <= lastAcceptedInputTick for
   *     this connection)
   *
   * Magnitude clamping itself (speed/pitch/fire-rate) is `sim`'s job inside
   * `tick()` — this layer's job is structural validity + anti-replay, so a
   * garbage payload never reaches `tick()` at all.
   */
  private handleInputMessage(client: Client, message: unknown): void {
    const conn = this.connections.get(client.sessionId);
    if (!conn) return; // Unknown/left client — ignore rather than throw.

    const validated = validatePlayerInput(message);
    if (!validated) {
      this.logServerError('rejected malformed input', { sessionId: client.sessionId, message });
      client.send('rejected', { tick: -1, reason: 'malformed' });
      return;
    }

    if (validated.tick <= conn.lastAcceptedInputTick) {
      // Replayed or out-of-order — silently drop per-connection state is
      // already caught up; still tell the client so a buggy client can see
      // its own clock is behind.
      client.send('rejected', { tick: validated.tick, reason: 'stale-or-replayed' });
      return;
    }

    conn.lastAcceptedInputTick = validated.tick;
    this.pendingInputs = { ...this.pendingInputs, [conn.playerId]: validated };
  }

  /** One fixed-timestep simulation step: advance `tick()`, sync schema, record replay, send per-client views, hand events to the detector seam. */
  private runSimulationStep(): void {
    if (this.playerIds.length === 0) {
      return; // Nobody connected — nothing to simulate.
    }

    // NOTE: the simulation runs as soon as ONE player is present, rather than
    // waiting for both seats.
    //
    // Previously this returned early until `playerIds.length === MAX_CLIENTS`,
    // which froze the world for a lone player: no movement, no firing, ammo
    // stuck at full, no view updates. A playtest reported exactly that as
    // "i cannot run and cannot shoot" — the client was fine, the server
    // simply never ticked.
    //
    // Match SEMANTICS are unchanged: `world.status` only becomes 'active'
    // once both seats fill (see `onJoin`), so a solo player is warming up in
    // a live arena — they can move, shoot walls and learn the map, but the
    // round itself has not begun and nothing is scored or reported.

    // Record the exact (already-validated) inputs being applied this step
    // BEFORE calling tick(), so the replay log reflects what was actually
    // fed to the simulation.
    if (this.replayRecorder) {
      for (const playerId of this.world.playerOrder) {
        const input = this.pendingInputs[playerId];
        if (input) this.replayRecorder.record(playerId, input);
      }
    }

    const result = simTick(this.world, this.pendingInputs);
    this.world = result.nextState;
    this.pendingInputs = {};

    this.syncSchemaFromWorld();
    this.sendPerClientViews();
    this.broadcastTickEvents(result.events);

    if (this.tickEventListener) {
      // Fires every tick (events is often []) — see the detector-seam note
      // in this file's docblock for why per-tick WorldState is required.
      this.tickEventListener(this.world.tick, this.world, result.events);
    }

    // §7.5: a detector flag ends the WHOLE match immediately, regardless of
    // score/round — checked every tick (not just on round boundaries),
    // since a flag can land mid-round. `tickEventListener` above is what
    // actually feeds this tick's events into the detector (async), so a
    // flag from a PREVIOUS tick's inference resolving just now is exactly
    // what this catches; `syncSuspicionFromDetector` (below) re-checks
    // after each async resolution for the same reason.
    this.forceMatchOverOnFlagIfNeeded();

    // Catches the kill-based round end, which does not depend on the
    // detector. No-op until `status === 'roundOver'`, and guarded against
    // double-reporting by `matchReported`.
    this.reportMatchOnce();
  }

  /**
   * Send each connected client its own LOS-gated `PlayerView` (§5 view
   * gate). CRITICAL: this is the ONLY channel that should ever carry a
   * gated view to a client — never derive it from the shared schema, which
   * (per schema.ts's docblock) carries full ground truth for both players
   * with no per-client masking.
   */
  /**
   * Broadcast this tick's fire/hit events on the `'events'` channel that
   * `net.ts` (`ROOM_PROTOCOL.serverEventsMessage`) has always listened for.
   *
   * BUG FIX: this room previously produced `result.events` every tick and
   * simply dropped them — nothing ever sent an `'events'` message. The
   * client's tracer, muzzle flash and impact sparks are all driven by these
   * events (§9 shooting feel), so shots were fully simulated and ammo
   * decremented correctly while producing NO visible feedback whatsoever.
   * That is what the "left click doesn't shoot" playtest report was actually
   * seeing: the gun fired, the screen just never showed it.
   *
   * Broadcast rather than per-client: a fire/hit is a world event, and both
   * players legitimately see tracers and impacts. Note this deliberately
   * carries no enemy POSITION beyond the shot geometry itself, so it does
   * not widen what the view gate exposes.
   */
  private broadcastTickEvents(events: readonly TickEvent[]): void {
    if (events.length === 0) return;
    const renderable = events.filter((e) => e.kind === 'fire' || e.kind === 'hit');
    if (renderable.length === 0) return;
    this.broadcast('events', renderable);
  }

  private sendPerClientViews(): void {
    for (const client of this.clients) {
      const conn = this.connections.get(client.sessionId);
      if (!conn) continue;
      if (!this.world.players[conn.playerId]) continue;
      const view = viewFor(this.world, conn.playerId);
      client.send('view', view);
    }
  }

  private syncSchemaFromWorld(): void {
    this.state.tick = this.world.tick;
    this.state.status = this.world.status;

    // playerOrder: replace contents in place (ArraySchema mutation is how
    // Colyseus diffs it — this mutability is confined to schema.ts/this
    // file per schema.ts's docblock; @flagged/sim's `world` stays
    // immutable/readonly throughout).
    this.state.playerOrder.clear();
    for (const id of this.world.playerOrder) {
      if (this.world.players[id]) this.state.playerOrder.push(id);
    }

    for (const id of this.world.playerOrder) {
      const p = this.world.players[id];
      if (!p) continue;
      let schemaPlayer = this.state.players.get(id);
      if (!schemaPlayer) {
        schemaPlayer = new PlayerStateSchema();
        this.state.players.set(id, schemaPlayer);
      }
      schemaPlayer.id = p.id;
      schemaPlayer.pos.x = p.pos.x;
      schemaPlayer.pos.y = p.pos.y;
      schemaPlayer.pos.z = p.pos.z;
      schemaPlayer.yaw = p.yaw;
      schemaPlayer.pitch = p.pitch;
      schemaPlayer.vel.x = p.vel.x;
      schemaPlayer.vel.y = p.vel.y;
      schemaPlayer.vel.z = p.vel.z;
      schemaPlayer.health = p.health;
      schemaPlayer.weapon = p.weapon;
      schemaPlayer.lastFireTick = p.lastFireTick;
      schemaPlayer.ammoInMag = p.ammoInMag;
      schemaPlayer.ammoReserve = p.ammoReserve;
      schemaPlayer.reloadEndTick = p.reloadEndTick;
    }

    for (const [playerId, score] of Object.entries(this.world.scores)) {
      this.state.scores.set(playerId, score);
    }
    for (const [playerId, count] of Object.entries(this.world.kills)) {
      this.state.kills.set(playerId, count);
    }
    for (const [playerId, count] of Object.entries(this.world.deaths)) {
      this.state.deaths.set(playerId, count);
    }

    this.state.round = this.world.round;
    this.state.phaseEndTick = this.world.phaseEndTick;
    // '' wire sentinel for null (see RoundResultSchema/ArenaRoomState docblocks).
    this.state.matchWinner = this.world.matchWinner ?? '';

    // roundHistory only ever grows (append-only within a match) — resync
    // by length rather than rebuilding every tick, cheap and avoids
    // Colyseus re-diffing entries that haven't changed.
    for (let i = this.state.roundHistory.length; i < this.world.roundHistory.length; i++) {
      const entry = this.world.roundHistory[i];
      if (!entry) continue;
      const schemaEntry = new RoundResultSchema();
      schemaEntry.round = entry.round;
      schemaEntry.winner = entry.winner ?? '';
      schemaEntry.endTick = entry.endTick;
      this.state.roundHistory.push(schemaEntry);
    }
  }

  private buildPlayerOrder(): [PlayerId, PlayerId] {
    const [a, b] = this.playerIds;
    return [a ?? '__pending_a__', b ?? '__pending_b__'];
  }

  /**
   * Server-side detail logging for a rejected/malformed message. Never
   * throws, never leaks internal detail back to the client — the client
   * only ever receives the safe `{ tick, reason }` shape sent by the
   * caller.
   */
  private logServerError(context: string, detail: unknown): void {
    // eslint-disable-next-line no-console -- server-side diagnostic detail only, never sent to a client.
    console.error(`[ArenaRoom:${this.roomId}] ${context}`, detail);
  }
}

/**
 * Structural + range validation for an inbound 'input' message. Returns a
 * well-typed `PlayerInput` on success or `null` on ANY structural problem
 * (missing field, wrong type, non-finite number) — callers must treat
 * `null` as "drop this message," never throw further up. This exists
 * ahead of `tick()`'s own clamping so a garbage/hostile payload can never
 * reach the simulation at all (defense in depth — `tick()`'s clamps are
 * the second, not the only, line of defense).
 */
function validatePlayerInput(message: unknown): PlayerInput | null {
  if (typeof message !== 'object' || message === null) return null;
  const m = message as Record<string, unknown>;

  if (!isFiniteNumber(m.tick) || m.tick < 0) return null;
  if (typeof m.move !== 'object' || m.move === null) return null;
  const move = m.move as Record<string, unknown>;
  if (!isFiniteNumber(move.x) || !isFiniteNumber(move.z)) return null;
  if (!isFiniteNumber(m.yaw)) return null;
  if (!isFiniteNumber(m.pitch)) return null;
  if (typeof m.fire !== 'boolean') return null;
  // `reload` is optional on the wire (§5 ammo model) — absent/omitted means
  // "not requesting a reload this tick," never a validation failure. If
  // present it must be a real boolean, same as `fire` — never trust a
  // truthy-but-wrong-typed value off the wire.
  if (m.reload !== undefined && typeof m.reload !== 'boolean') return null;
  // `jump` follows the same optional-but-strictly-typed rule as `reload`.
  // The sim additionally only honours a jump while grounded, so a client
  // sending `jump: true` every tick still cannot fly (§5).
  if (m.jump !== undefined && typeof m.jump !== 'boolean') return null;

  return {
    tick: m.tick,
    move: { x: move.x, z: move.z },
    yaw: m.yaw,
    pitch: m.pitch,
    fire: m.fire,
    reload: m.reload === true,
    jump: m.jump === true
  };
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

function mapGeometryToSchema(map: MapGeometry): MapGeometrySchema {
  const schema = new MapGeometrySchema();
  for (const wall of map.walls) {
    const wallSchema = new AABBSchema();
    wallSchema.min = vec3Schema(wall.min);
    wallSchema.max = vec3Schema(wall.max);
    schema.walls.push(wallSchema);
  }
  return schema;
}

function vec3Schema(v: { x: number; y: number; z: number }): Vec3Schema {
  const s = new Vec3Schema();
  s.x = v.x;
  s.y = v.y;
  s.z = v.z;
  return s;
}
