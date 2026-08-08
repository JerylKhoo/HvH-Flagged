/**
 * "Join Lobby" flow (§7/Task #20): `client.join('arena', { roomCode })`.
 * The client MUST trim+uppercase the code before sending — Colyseus's
 * `.filterBy` match is case-sensitive server-side (`lobbyLogic.ts`'s
 * `normalizeRoomCode`, mirroring `packages/server/src/lobbyCode.ts`).
 *
 * This panel only normalizes/validates the code shape locally and hands a
 * `JoinTarget` up to the shell — the actual join attempt (and therefore
 * the specific CODE_NOT_FOUND / LOBBY_FULL / MATCH_ALREADY_STARTED
 * failure, parsed via `parseLobbyJoinError`) happens in `GameView.tsx`'s
 * connection effect; the shell surfaces that failure via its existing
 * connection-status banner so a typo'd code never looks like a generic
 * "failed" (task brief: "a generic 'failed' makes the demo look broken
 * when it's really a typo'd code").
 */

import { useState } from 'react';
import { isPlausibleRoomCode, normalizeRoomCode } from './lobbyLogic.js';
import type { JoinTarget } from '../GameView.js';

export interface JoinLobbyProps {
  readonly gameServerUrl: string;
  readonly playerId: string;
  /** The account's display name (Task #23) — see `Lobby.tsx`'s `LobbyProps.username` docblock. */
  readonly username: string;
  readonly onJoinTarget: (target: JoinTarget) => void;
  readonly onClose: () => void;
}

export function JoinLobby({ playerId, username, onJoinTarget, onClose }: JoinLobbyProps): JSX.Element {
  const [roomCode, setRoomCode] = useState('');

  const normalized = normalizeRoomCode(roomCode);
  const plausible = isPlausibleRoomCode(normalized);

  function handleSubmit(event: React.FormEvent): void {
    event.preventDefault();
    if (!normalized) return;
    onJoinTarget({ kind: 'code', roomCode: normalized, playerId, username });
    onClose();
  }

  return (
    <div className="play-menu-panel" role="dialog" aria-label="Join Lobby">
      <h3>Join Lobby</h3>
      <form onSubmit={handleSubmit} className="play-menu-panel-form">
        <input
          type="text"
          value={roomCode}
          onChange={(e) => setRoomCode(e.target.value)}
          placeholder="Room code (e.g. 7K9M2P)"
          maxLength={16}
          autoFocus
        />
        <button type="submit" disabled={!plausible}>
          Join
        </button>
      </form>
      {roomCode.length > 0 && !plausible && (
        <p className="play-menu-panel-hint">Room codes are 6 characters, e.g. 7K9M2P.</p>
      )}
      <button type="button" className="play-menu-panel-cancel" onClick={onClose}>
        Cancel
      </button>
    </div>
  );
}
