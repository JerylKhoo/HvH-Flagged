/**
 * Entry point for `@flagged/server`. Wires up the Colyseus `Server` +
 * `ArenaRoom` and listens on `process.env.GAME_SERVER_PORT` (see
 * `.env.example`). Config is read from `process.env` only — never a
 * hardcoded value, never a `.env` file read/printed directly (that's the
 * shell/dotenv loader's job, not this file's).
 */

import { Server } from 'colyseus';
import { WebSocketTransport } from '@colyseus/ws-transport';
import { pathToFileURL } from 'node:url';
import { ArenaRoom, type DetectorRoomHook, type MatchResultReporter, type ReplayReporter } from './ArenaRoom.js';
import { MatchmakingRoom } from './MatchmakingRoom.js';
import { createDetector, type DetectorBundle } from './detector.js';

export * from './schema.js';
export {
  ArenaRoom,
  type DetectorRoomHook,
  type MatchResultReporter,
  type ReplayReporter,
  type ReplayLogPayload
} from './ArenaRoom.js';
export { MatchmakingRoom } from './MatchmakingRoom.js';
export { generateUniqueRoomCode, normalizeRoomCode, RoomCodeGenerationError } from './lobbyCode.js';
export { LobbyJoinError, parseLobbyJoinError, type LobbyJoinErrorCode } from './lobbyErrors.js';
export { ReplayRecorder, replayMatch, type MatchReplay, type ReplayEntry } from './replay.js';
export {
  createDetector,
  OnnxDetector,
  LiveDetectorTracker,
  readFlagThreshold,
  DEFAULT_FLAG_THRESHOLD,
  type DetectorBundle,
  type DetectorAdjudication,
  type PlayerInputLog,
  type LiveSuspicion
} from './detector.js';

function readPort(): number {
  const raw = process.env.GAME_SERVER_PORT;
  if (!raw) {
    throw new Error('GAME_SERVER_PORT is not set. Copy .env.example to .env and configure it.');
  }
  const port = Number(raw);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`GAME_SERVER_PORT must be a valid TCP port number, got: "${raw}"`);
  }
  return port;
}

/**
 * Builds the Colyseus `Server` instance with `ArenaRoom` registered under
 * the `"arena"` room name, plus `MatchmakingRoom` under `"matchmaking"`
 * (§7 "Random Matchmaking", Task #20). Split out from `main()` so
 * integration tests can construct a server without also binding a real TCP
 * port.
 *
 * `detectorBundle` is optional and threaded into every room via Colyseus's
 * own `defaultOptions` mechanism (`server.define(name, klass, options)` —
 * merged into each room's `onCreate(options)`, see the detector-attachment
 * note in `ArenaRoom.ts`'s docblock). Omitting it (the default — existing
 * callers like `ArenaRoom.test.ts` do this) runs every room with the
 * detector disabled, same as a failed model load: the game still runs,
 * suspicion just stays 0 and nothing gets flagged.
 *
 * `.filterBy(['roomCode'])` on the `arena` handler is what makes a
 * client-supplied `roomCode` option participate in Colyseus's own room
 * matching (`findOneRoomAvailable`/`join`) — without it, `roomCode` would
 * be accepted into `onCreate`'s `options` but never used to disambiguate
 * rooms during matchmaking. See `ArenaRoom.ts`'s `onAuth` for the
 * distinct-error validation layered on top of this.
 */
export function createGameServer(
  detectorBundle?: DetectorBundle,
  matchResultReporter?: MatchResultReporter,
  replayReporter?: ReplayReporter
): Server {
  const transport = new WebSocketTransport({});
  const server = new Server({ transport });
  const detectorHookFactory = detectorBundle
    ? (): DetectorRoomHook => detectorBundle.createLiveTracker()
    : undefined;
  server.define('arena', ArenaRoom, { detectorHookFactory, matchResultReporter, replayReporter }).filterBy(['roomCode']);
  server.define('matchmaking', MatchmakingRoom);
  return server;
}

/**
 * Build the HTTP-backed `MatchResultReporter` that closes the §4 loop: the
 * realtime server reports a finished match, `packages/api` owns the database
 * and applies the Glicko-2 update. The game server never writes the DB itself.
 *
 * Returns `undefined` when `API_URL` is unset, which leaves `ArenaRoom`'s
 * reporting a documented no-op — a local dev server with no API running still
 * works, it just does not record ranked results. Reporting is best-effort by
 * design: a non-2xx or a network failure is logged and swallowed inside
 * `ArenaRoom`, never crashing a live room over a bookkeeping call.
 */
export function createMatchResultReporter(
  env: NodeJS.ProcessEnv = process.env
): MatchResultReporter | undefined {
  const apiUrl = env.API_URL?.trim();
  if (!apiUrl) return undefined;

  const endpoint = `${apiUrl.replace(/\/+$/, '')}/matches`;

  return {
    async reportMatch(payload): Promise<void> {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...payload, source: 'live' })
      });

      if (!response.ok) {
        // Include the API's own explanation AND the payload that was
        // rejected. A bare status told us a match had been dropped but never
        // why — and a dropped match means no leaderboard row and no replay
        // for a game the player actually finished, so the cost of guessing
        // here is high.
        const detail = await response.text().catch(() => '<no body>');
        throw new Error(
          `api responded ${response.status} ${response.statusText}: ${detail.slice(0, 300)} ` +
            `| payload=${JSON.stringify(payload)}`
        );
      }
    }
  };
}

/**
 * Build the HTTP-backed `ReplayReporter` (Task #25) that persists a
 * completed live match's replay — starting `WorldState` (RNG seed + player
 * order) plus each player's tick-indexed input log — to `packages/api` so
 * the client's replay viewer can re-simulate the match through
 * `@flagged/sim`'s `tick()`. Same graceful-degradation contract as
 * `createMatchResultReporter`: returns `undefined` when `API_URL` is
 * unset, and a failed HTTP call is thrown back to `ArenaRoom`, which logs
 * and swallows it rather than crashing the room.
 *
 * Two calls per match: one `POST /replays` per player (the input log), then
 * one `POST /replays/:matchId/initial-state` (the seed + player order) —
 * mirroring `replayStore.ts`'s two-table split (`replay_logs` /
 * `replay_matches`).
 */
export function createReplayReporter(env: NodeJS.ProcessEnv = process.env): ReplayReporter | undefined {
  const apiUrl = env.API_URL?.trim();
  if (!apiUrl) return undefined;

  const base = apiUrl.replace(/\/+$/, '');

  return {
    async reportReplay(matchId, initialState, logs): Promise<void> {
      for (const log of logs) {
        if (log.inputs.length === 0) continue; // Nothing to append — an empty batch would fail appendReplaySchema's min(1).
        const response = await fetch(`${base}/replays`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ matchId, playerId: log.playerId, inputs: log.inputs })
        });
        if (!response.ok) {
          throw new Error(`api responded ${response.status} ${response.statusText} appending replay inputs`);
        }
      }

      const response = await fetch(`${base}/replays/${encodeURIComponent(matchId)}/initial-state`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          rngSeed: initialState.rng.seed,
          playerOrder: initialState.playerOrder,
          startTick: initialState.tick
        })
      });
      if (!response.ok) {
        throw new Error(`api responded ${response.status} ${response.statusText} saving replay initial state`);
      }
    }
  };
}

async function main(): Promise<void> {
  const port = readPort();
  const detectorBundle = await createDetector();
  const server = createGameServer(detectorBundle, createMatchResultReporter(), createReplayReporter());

  try {
    await server.listen(port);
    // eslint-disable-next-line no-console -- startup banner, not per-request logging.
    console.log(`[flagged/server] ArenaRoom listening on ws://localhost:${port}`);
  } catch (err) {
    console.error('[flagged/server] failed to start', err);
    process.exitCode = 1;
  }
}

// Only auto-start when this module is the actual process entry point (not
// when imported by a test harness or another module). Compares via
// `pathToFileURL` rather than a raw `file://${argv[1]}` template string —
// the latter breaks whenever the path contains characters `import.meta.url`
// percent-encodes (spaces, apostrophes, etc.), which silently made this
// guard always false — and therefore the server never actually started —
// on any checkout under a path with such characters.
const isDirectRun = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isDirectRun) {
  void main();
}
