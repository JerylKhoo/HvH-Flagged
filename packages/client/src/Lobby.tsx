/**
 * Menu shell landing screen (§9/Task #19 required structure: "A Play
 * button opening a dropdown: Create Lobby, Join Lobby, Random
 * Matchmaking"). The three flows themselves live in `src/lobby/` —
 * `PlayMenu.tsx` owns the dropdown, `CreateLobby.tsx`/`JoinLobby.tsx`/
 * `MatchmakingLobby.tsx` own each flow's own state, and all three report
 * back up to this screen's caller (the app shell) via `onJoinTarget` once
 * a match is ready to start (see `GameView.tsx`'s `JoinTarget` union).
 */

import { PlayMenu } from './lobby/PlayMenu.js';
import type { JoinTarget } from './GameView.js';

export interface LobbyProps {
  readonly gameServerUrl: string;
  readonly playerId: string;
  /** The account's display name (Task #23), forwarded to the join flows so the opponent's Tab scoreboard row shows a real name instead of a raw session id. */
  readonly username: string;
  readonly onJoinTarget: (target: JoinTarget) => void;
  /** Non-null while a join attempt is in flight or has failed — surfaced so a dropped/failed connection is always a real message, never a blank screen. */
  readonly statusMessage: string | null;
  /** Navigate to the standalone leaderboard view (§7.5), reachable without joining a match. */
  readonly onShowLeaderboard: () => void;
  /** Navigate to the standalone replay viewer (§7/§9), reachable without joining a match. */
  readonly onShowReplayViewer: () => void;
  /** Navigate to the Scripts section (§9/§19 required structure), reachable without joining a match. */
  readonly onShowScripts: () => void;
}

export function Lobby({
  gameServerUrl,
  playerId,
  username,
  onJoinTarget,
  statusMessage,
  onShowLeaderboard,
  onShowReplayViewer,
  onShowScripts
}: LobbyProps): JSX.Element {
  return (
    <div className="lobby">
      <h1>FLAGGED</h1>
      <p className="lobby-subtitle">Duel in a 1v1 arena, then write the cheat that gets you there.</p>

      <PlayMenu gameServerUrl={gameServerUrl} playerId={playerId} username={username} onJoinTarget={onJoinTarget} />

      {statusMessage && (
        <p className="lobby-status" role="status">
          {statusMessage}
        </p>
      )}

      <div className="lobby-links">
        <button type="button" className="lobby-leaderboard-link" onClick={onShowScripts}>
          Scripts
        </button>
        <button type="button" className="lobby-leaderboard-link" onClick={onShowLeaderboard}>
          View leaderboard
        </button>
        <button type="button" className="lobby-leaderboard-link" onClick={onShowReplayViewer}>
          Replay viewer
        </button>
      </div>
    </div>
  );
}
