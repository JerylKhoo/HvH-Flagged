/**
 * Vite/React entry point — Task #19 full UI rewrite.
 *
 * STRUCTURE (per the rewrite's required structure):
 *   - Menu shell: a "Play" button opening a dropdown (Create Lobby / Join
 *     Lobby / Random Matchmaking) — `Lobby.tsx` + `src/lobby/PlayMenu.tsx`.
 *   - Scripts section: separate from the game entirely — list of saved
 *     scripts, Monaco editor, SDK tutorial/guide, and the prompt-authoring
 *     box all live in `src/scripts/ScriptsSection.tsx`. This file no
 *     longer mounts `<Editor>` inside the match view.
 *   - HUD (in-game only): own health/weapon/ammo/suspicion — NOTHING about
 *     the opponent (`src/hud/Hud.tsx`, mounted inside `GameView.tsx`
 *     itself, not here).
 *
 * PRESERVED, unchanged in substance, per the task's "contracts you must
 * code against":
 *   1. `if (!session) return <Login .../>` ahead of every other view.
 *   2. `useSession(API_URL)` providing session/login/signup/logout/
 *      isLoading/error.
 *   3. `VITE_API_URL` / `VITE_GAME_SERVER_URL` read from Vite env, same
 *      discipline as before — never hardcoded.
 *   4. `session.playerId` threaded into the room join (`net.ts`'s
 *      `GameConnection.create`/`joinByCode`/`MatchmakingConnection.search`)
 *      and into cheat submission (`ScriptsSection`'s `ScriptEditor`) — the
 *      real player identity, never invented/hardcoded, per Task #18.
 */

import { StrictMode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { AuthMode, Login } from './auth/Login.js';
import { useSession } from './auth/useSession.js';
import { GameView, type JoinTarget } from './GameView.js';
import { Leaderboard } from './Leaderboard.js';
import { Lobby } from './Lobby.js';
import { ReplayViewer } from './ReplayViewer.js';
import { ReviewScreen } from './ReviewScreen.js';
import { ScriptsSection } from './scripts/ScriptsSection.js';
import type { ConnectionStatus } from './net.js';
import type { WorkerHost } from './sandbox/WorkerHost.js';
import './index.css';

const GAME_SERVER_URL = import.meta.env.VITE_GAME_SERVER_URL as string | undefined;
// Task #18 (user accounts): same env-var discipline as GAME_SERVER_URL —
// never hardcoded, read once at module scope. `useSession` (src/auth/) is
// the only consumer; see that file for the signup/login/token contract.
const API_URL = (import.meta.env.VITE_API_URL as string | undefined) ?? '';

type Screen = 'lobby' | 'scripts' | 'match' | 'leaderboard' | 'replays' | 'review';

/**
 * Connection status as a user-facing line, or `null` to show nothing.
 *
 * `hasAttempted` distinguishes "never connected yet" from "was connected and
 * dropped". Both report `disconnected`, but on the landing screen — before
 * the user has picked Create/Join/Matchmaking — there is nothing to be
 * disconnected FROM, and showing "Disconnected from the game server." there
 * reads as a broken app on first login. Only surface a disconnect the user
 * could actually have experienced.
 */
function statusToMessage(
  status: ConnectionStatus,
  detail?: string,
  hasAttempted = true
): string | null {
  switch (status) {
    case 'connecting':
      return 'Connecting to game server…';
    case 'connected':
      return null;
    case 'disconnected':
      return hasAttempted ? (detail ?? 'Disconnected from the game server.') : null;
    case 'error':
      return detail ?? 'Failed to connect to the game server.';
    default:
      return null;
  }
}

/**
 * Deterministic per-session seed for the cheat sandbox's `Math.random`
 * replacement / `human.*` laundering (§6.4). Derived from a stable string
 * (never `Date.now()`) so the sandbox's laundering noise stays
 * reproducible within a session. Room-code-derived (when known) so
 * re-joining the same room reproduces the same noise, matching the
 * previous version's rationale; the Scripts section (reachable before any
 * room code exists) falls back to a fixed seed string instead — the
 * sandbox itself does not require server-identical determinism (§6.4: only
 * needs to be internally deterministic across a script's own ticks).
 */
function seedFromString(input: string): number {
  let hash = 0x811c9dc5; // FNV-1a offset basis
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function App(): JSX.Element {
  const [screen, setScreen] = useState<Screen>('lobby');
  const [joinTarget, setJoinTarget] = useState<JoinTarget | null>(null);
  const [status, setStatus] = useState<ConnectionStatus>('disconnected');
  const [statusDetail, setStatusDetail] = useState<string | undefined>(undefined);
  const [lobbyCode, setLobbyCode] = useState<string | null>(null);
  const [workerHost, setWorkerHost] = useState<WorkerHost | null>(null);
  /** The loaded script's own `CheatScript.name` (e.g. 'wallhack') — threaded through so `GameView` can gate the ESP overlay on the specific wallhack reference script rather than "any script is loaded at all" (see `ScriptEditor.tsx`'s `onWorkerReady` docblock). */
  const [loadedScriptName, setLoadedScriptName] = useState<string | null>(null);

  // Task #18: signup/login gate. `useSession` owns token persistence +
  // validation (see src/auth/useSession.ts); this component only reads its
  // result and renders <Login/> in place of the rest of the app until a
  // session exists.
  const { session, isLoading: isAuthLoading, error: authError, signup, login, logout } = useSession(API_URL);
  const [authMode, setAuthMode] = useState<AuthMode>('login');

  const handleStatusChange = useCallback((next: ConnectionStatus, detail?: string) => {
    setStatus(next);
    setStatusDetail(detail);
  }, []);

  const handleJoinTarget = useCallback((target: JoinTarget) => {
    setLobbyCode(null);
    setLobbyCodeTimedOut(false);
    setJoinTarget(target);
    setScreen('match');
  }, []);

  const handleLobbyCreated = useCallback((roomCode: string) => {
    setLobbyCode(roomCode);
    setLobbyCodeTimedOut(false);
  }, []);

  // KNOWN LIMITATION (verified against a live server, not a hypothesis):
  // the server sends 'lobbyCreated' synchronously from within
  // `ArenaRoom.onJoin`, which — over a real network hop — can arrive and
  // be dispatched by colyseus.js before ANY client-side `room.onMessage`
  // handler can possibly be registered (registration only becomes possible
  // once `client.create()`'s promise resolves, which happens strictly
  // after that same `onJoin` has already run and already sent the
  // message). This reproduced 100% of the time in live testing against
  // the real game server (not client-side flakiness) — colyseus.js does
  // not buffer/replay messages sent before a listener exists. The correct
  // fix is server-side (defer the send by a tick in `ArenaRoom.onJoin`,
  // e.g. via `this.clock.setTimeout(() => client.send(...), 0)`), which is
  // out of this task's scope (`packages/server` is a contract this task
  // codes against, not modifies). This timeout exists so a `Create Lobby`
  // that loses the message still shows the user a real, honest message
  // instead of silently waiting forever for a room code that already came
  // and went — see the final report for the full investigation.
  const [lobbyCodeTimedOut, setLobbyCodeTimedOut] = useState(false);
  useEffect(() => {
    if (joinTarget?.kind !== 'create' || lobbyCode) return undefined;
    const timer = setTimeout(() => setLobbyCodeTimedOut(true), 4000);
    return () => clearTimeout(timer);
  }, [joinTarget, lobbyCode]);

  /**
   * Take ownership of a freshly-loaded cheat sandbox.
   *
   * Ownership lives HERE, not in `ScriptEditor`, because this component
   * outlives every screen. The editor unmounts the moment the player
   * navigates to the game — if it owned the Worker's lifetime it would
   * terminate the sandbox at precisely the point it starts mattering, which
   * is exactly the bug this replaced (only the wallhack appeared to work,
   * because its ESP is drawn from a string rather than from the Worker).
   *
   * Disposing the OUTGOING host here is what keeps a resubmit from leaking
   * Workers now that the editor no longer cleans up on unmount.
   */
  const handleWorkerReady = useCallback((host: WorkerHost, scriptName: string) => {
    setWorkerHost((previous) => {
      if (previous && previous !== host) previous.dispose();
      return host;
    });
    setLoadedScriptName(scriptName);
  }, []);

  // Terminate the sandbox when the whole app unmounts. The ref (rather than
  // `workerHost` in the dep array) is deliberate: depending on the state would
  // re-run this effect on every load and dispose the host that was just
  // installed. Replacement is handled in `handleWorkerReady`; this is only for
  // teardown of the last one.
  const workerHostForCleanupRef = useRef<WorkerHost | null>(null);
  useEffect(() => {
    workerHostForCleanupRef.current = workerHost;
  }, [workerHost]);
  useEffect(() => {
    return () => {
      workerHostForCleanupRef.current?.dispose();
    };
  }, []);

  const handleLeaveMatch = useCallback(() => {
    setJoinTarget(null);
    setScreen('lobby');
  }, []);

  const seed = useMemo(() => {
    if (joinTarget?.kind === 'code') return seedFromString(joinTarget.roomCode);
    if (lobbyCode) return seedFromString(lobbyCode);
    return seedFromString(session?.user.playerId ?? 'flagged-default-seed');
  }, [joinTarget, lobbyCode, session]);

  if (!GAME_SERVER_URL) {
    return (
      <div className="config-error">
        <p>
          VITE_GAME_SERVER_URL is not configured. Copy <code>.env.example</code> to{' '}
          <code>.env</code> and set it, then restart the dev server.
        </p>
      </div>
    );
  }

  // Task #18: gate the whole app behind auth. Checked after the env-config
  // guard above (a missing server URL is a config problem, not an auth
  // problem) but before every other view, so nothing past this point ever
  // renders without a validated session.
  if (!session) {
    return (
      <Login
        mode={authMode}
        onModeChange={setAuthMode}
        onSubmit={authMode === 'login' ? login : signup}
        isLoading={isAuthLoading}
        error={authError}
      />
    );
  }

  const playerId = session.user.playerId;
  const username = session.user.username;

  return (
    <div className="app-shell">
      <header className="top-bar">
        <button type="button" className="top-bar-brand" onClick={() => setScreen('lobby')}>
          FLAGGED
        </button>
        <nav className="top-bar-nav">
          <button type="button" className="top-bar-link" onClick={() => setScreen('scripts')}>
            Scripts
          </button>
          <button type="button" className="top-bar-link" onClick={() => setScreen('leaderboard')}>
            Leaderboard
          </button>
          <button type="button" className="top-bar-link" onClick={() => setScreen('replays')}>
            Replays
          </button>
          <button type="button" className="top-bar-link" onClick={() => setScreen('review')}>
            Review Matches
          </button>
        </nav>
        <div className="top-bar-account">
          <span className="top-bar-username">{session.user.username}</span>
          <button type="button" className="auth-logout-link" onClick={logout}>
            Log out
          </button>
        </div>
      </header>

      <main className="app-main">
        {screen === 'lobby' && (
          <Lobby
            gameServerUrl={GAME_SERVER_URL}
            playerId={playerId}
            username={username}
            onJoinTarget={handleJoinTarget}
            statusMessage={statusToMessage(status, statusDetail, joinTarget !== null)}
            onShowLeaderboard={() => setScreen('leaderboard')}
            onShowReplayViewer={() => setScreen('replays')}
            onShowScripts={() => setScreen('scripts')}
          />
        )}

        {screen === 'scripts' && <ScriptsSection playerId={playerId} seed={seed} onWorkerReady={handleWorkerReady} />}

        {screen === 'leaderboard' && (
          <div className="leaderboard-shell">
            <button type="button" className="leaderboard-back" onClick={() => setScreen('lobby')}>
              ← Back to lobby
            </button>
            <Leaderboard />
          </div>
        )}

        {screen === 'replays' && (
          <div className="leaderboard-shell">
            <button type="button" className="leaderboard-back" onClick={() => setScreen('lobby')}>
              ← Back to lobby
            </button>
            <ReplayViewer playerId={playerId} token={session.token} />
          </div>
        )}

        {screen === 'review' && (
          <div className="leaderboard-shell">
            <button type="button" className="leaderboard-back" onClick={() => setScreen('lobby')}>
              ← Back to lobby
            </button>
            <ReviewScreen token={session.token} />
          </div>
        )}

        {screen === 'match' && joinTarget && (
          <div className="match-shell">
            <div className="match-viewport-pane">
              {lobbyCode && (
                <div className="lobby-code-banner" role="status">
                  Room code: <strong>{lobbyCode}</strong> — share it with a friend.
                </div>
              )}
              {joinTarget.kind === 'create' && !lobbyCode && lobbyCodeTimedOut && (
                <div className="lobby-code-banner lobby-code-banner-warn" role="alert">
                  Couldn't retrieve your room code — this can happen on a slow connection. The match is still
                  live; ask your friend to try Join Lobby again in a moment, or use Random Matchmaking instead.
                </div>
              )}
              <GameView
                gameServerUrl={GAME_SERVER_URL}
                joinTarget={joinTarget}
                onStatusChange={handleStatusChange}
                workerHost={workerHost}
                loadedScriptName={loadedScriptName}
                onLobbyCreated={handleLobbyCreated}
                onMatchOver={handleLeaveMatch}
              />
              {status !== 'connected' && status !== 'connecting' && (
                <div className="connection-banner" role="alert">
                  {statusToMessage(status, statusDetail)}
                </div>
              )}
              <button type="button" className="match-leave-button" onClick={handleLeaveMatch}>
                ← Leave match
              </button>
            </div>
          </div>
        )}
      </main>
    </div>
  );
}

const container = document.getElementById('root');
if (!container) {
  throw new Error('#root element not found in index.html');
}

createRoot(container).render(
  <StrictMode>
    <App />
  </StrictMode>
);
