/**
 * "Create Lobby" flow (§7/Task #20): `client.create('arena', {})` — the
 * SERVER generates the room code. This panel only kicks off the join
 * (handing a `JoinTarget` up to the shell, which owns the actual
 * `GameConnection`/`GameView` lifecycle) — the resulting room code is
 * displayed by the match shell once `GameView`'s `onLobbyCreated` fires,
 * since the code doesn't exist until the server assigns it after connect.
 */

import type { JoinTarget } from '../GameView.js';

export interface CreateLobbyProps {
  readonly gameServerUrl: string;
  readonly playerId: string;
  /** The account's display name (Task #23) — see `Lobby.tsx`'s `LobbyProps.username` docblock. */
  readonly username: string;
  readonly onJoinTarget: (target: JoinTarget) => void;
  readonly onClose: () => void;
}

export function CreateLobby({ playerId, username, onJoinTarget, onClose }: CreateLobbyProps): JSX.Element {
  function handleCreate(): void {
    onJoinTarget({ kind: 'create', playerId, username });
    onClose();
  }

  return (
    <div className="play-menu-panel" role="dialog" aria-label="Create Lobby">
      <h3>Create Lobby</h3>
      <p className="play-menu-panel-copy">
        We'll create a new match and give you a room code to share with a friend.
      </p>
      <div className="play-menu-panel-actions">
        <button type="button" onClick={handleCreate}>
          Create
        </button>
        <button type="button" className="play-menu-panel-cancel" onClick={onClose}>
          Cancel
        </button>
      </div>
    </div>
  );
}
