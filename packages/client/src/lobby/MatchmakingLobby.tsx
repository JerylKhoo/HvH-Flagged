/**
 * "Random Matchmaking" flow (§7/Task #20): joins the SEPARATE
 * `matchmaking` room (`MatchmakingConnection` in `net.ts`, mirroring
 * `packages/server/src/MatchmakingRoom.ts`). Sequence, exactly as the task
 * brief specifies: search -> queued (visible waiting state) -> matched (a
 * `SeatReservation`) -> hand the reservation up to the shell as a
 * `JoinTarget` so `GameView` can `consumeSeatReservation` on the real
 * `arena` connection -> once `GameView` reports it's connected, THIS
 * component calls `matchmakingRoom.leave()` (the matchmaking room does not
 * self-disconnect — task brief, load-bearing).
 *
 * State transitions are driven entirely by `lobbyLogic.ts`'s
 * `matchmakingReducer` — this component only dispatches events from the
 * `MatchmakingConnection` callbacks and renders whatever state comes back,
 * so the actual transition logic stays independently unit-testable without
 * a live server (see `lobbyLogic.test.ts`).
 */

import { useEffect, useReducer, useRef } from 'react';
import { INITIAL_MATCHMAKING_STATE, matchmakingReducer } from './lobbyLogic.js';
import { describeLobbyJoinFailure } from './lobbyLogic.js';
import { MatchmakingConnection, type SeatReservation } from '../net.js';
import type { JoinTarget } from '../GameView.js';

export interface MatchmakingLobbyProps {
  readonly gameServerUrl: string;
  readonly playerId: string;
  /** The account's display name (Task #23) — see `Lobby.tsx`'s `LobbyProps.username` docblock. */
  readonly username: string;
  readonly onJoinTarget: (target: JoinTarget) => void;
  readonly onClose: () => void;
}

export function MatchmakingLobby({ gameServerUrl, playerId, username, onJoinTarget, onClose }: MatchmakingLobbyProps): JSX.Element {
  const [state, dispatch] = useReducer(matchmakingReducer, INITIAL_MATCHMAKING_STATE);
  const connectionRef = useRef<MatchmakingConnection | null>(null);

  useEffect(() => {
    let cancelled = false;
    const connection = new MatchmakingConnection(gameServerUrl, {
      onQueued: () => {
        if (!cancelled) dispatch({ type: 'QUEUED' });
      },
      onMatched: (reservation: SeatReservation) => {
        if (cancelled) return;
        dispatch({ type: 'MATCHED' });
        // Hand the reservation up to the shell — it drives GameView's
        // `joinReservation`. This matchmaking room is left explicitly by
        // the caller (see the "Leave queue" / auto-close behavior below),
        // never by this connection self-disconnecting.
        onJoinTarget({ kind: 'reservation', reservation });
      },
      onFailed: (reason: string) => {
        if (!cancelled) dispatch({ type: 'FAILED', message: reason });
      },
      onStatusChange: (status, detail) => {
        if (cancelled) return;
        if (status === 'error') {
          dispatch({ type: 'FAILED', message: detail ?? describeLobbyJoinFailure(detail).message });
        }
      }
    });
    connectionRef.current = connection;
    dispatch({ type: 'START' });
    void connection.search(playerId, username);

    return () => {
      cancelled = true;
      connection.leave();
      connectionRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gameServerUrl, playerId, username]);

  // Once matched and the reservation has been handed off, this panel's job
  // is done — close it so the match shell (GameView) takes over the
  // screen. The matchmaking room itself is torn down by the cleanup above
  // when this component unmounts (§7/Task #20: "call
  // matchmakingRoom.leave() — the room does not self-disconnect").
  useEffect(() => {
    if (state.kind === 'matched') onClose();
  }, [state.kind, onClose]);

  function handleCancel(): void {
    connectionRef.current?.leave();
    dispatch({ type: 'CANCEL' });
    onClose();
  }

  return (
    <div className="play-menu-panel" role="dialog" aria-label="Random Matchmaking">
      <h3>Random Matchmaking</h3>
      {(state.kind === 'connecting' || state.kind === 'queued') && (
        <div className="matchmaking-searching">
          <span className="matchmaking-spinner" aria-hidden="true" />
          <p role="status">{state.kind === 'connecting' ? 'Connecting…' : 'Searching for an opponent…'}</p>
        </div>
      )}
      {state.kind === 'error' && (
        <p className="play-menu-panel-hint play-menu-panel-error" role="alert">
          {state.message}
        </p>
      )}
      <button type="button" className="play-menu-panel-cancel" onClick={handleCancel}>
        Cancel
      </button>
    </div>
  );
}
