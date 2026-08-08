/**
 * The "Play" button + dropdown (§9/§19 required menu shell): Create Lobby,
 * Join Lobby, Random Matchmaking. This component owns ONLY the
 * open/closed dropdown state and which of the three flows is currently
 * selected — the flows themselves (`CreateLobby.tsx`, `JoinLobby.tsx`,
 * `MatchmakingLobby.tsx`) own their own network/status state and report
 * back up via `onJoinTarget` once a match is ready to start.
 */

import { useEffect, useRef, useState } from 'react';
import { CreateLobby } from './CreateLobby.js';
import { JoinLobby } from './JoinLobby.js';
import { MatchmakingLobby } from './MatchmakingLobby.js';
import type { JoinTarget } from '../GameView.js';

export type PlayMenuOption = 'create' | 'join' | 'matchmaking';

export interface PlayMenuProps {
  readonly gameServerUrl: string;
  readonly playerId: string;
  /** The account's display name (Task #23) — see `Lobby.tsx`'s `LobbyProps.username` docblock. */
  readonly username: string;
  readonly onJoinTarget: (target: JoinTarget) => void;
}

export function PlayMenu({ gameServerUrl, playerId, username, onJoinTarget }: PlayMenuProps): JSX.Element {
  const [open, setOpen] = useState(false);
  const [activeOption, setActiveOption] = useState<PlayMenuOption | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    function handleClickOutside(event: MouseEvent): void {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    }
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  function selectOption(option: PlayMenuOption): void {
    setActiveOption(option);
    setOpen(false);
  }

  return (
    <div className="play-menu" ref={containerRef}>
      <button
        type="button"
        className="play-menu-button"
        onClick={() => setOpen((v) => !v)}
        aria-haspopup="menu"
        aria-expanded={open}
      >
        Play <span className="play-menu-caret">{open ? '▲' : '▼'}</span>
      </button>
      {open && (
        <div className="play-menu-dropdown" role="menu">
          <button type="button" role="menuitem" className="play-menu-item" onClick={() => selectOption('create')}>
            Create Lobby
          </button>
          <button type="button" role="menuitem" className="play-menu-item" onClick={() => selectOption('join')}>
            Join Lobby
          </button>
          <button type="button" role="menuitem" className="play-menu-item" onClick={() => selectOption('matchmaking')}>
            Random Matchmaking
          </button>
        </div>
      )}

      {activeOption === 'create' && (
        <CreateLobby
          gameServerUrl={gameServerUrl}
          playerId={playerId}
          username={username}
          onJoinTarget={onJoinTarget}
          onClose={() => setActiveOption(null)}
        />
      )}
      {activeOption === 'join' && (
        <JoinLobby
          gameServerUrl={gameServerUrl}
          playerId={playerId}
          username={username}
          onJoinTarget={onJoinTarget}
          onClose={() => setActiveOption(null)}
        />
      )}
      {activeOption === 'matchmaking' && (
        <MatchmakingLobby
          gameServerUrl={gameServerUrl}
          playerId={playerId}
          username={username}
          onJoinTarget={onJoinTarget}
          onClose={() => setActiveOption(null)}
        />
      )}
    </div>
  );
}
