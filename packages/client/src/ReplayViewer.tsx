/**
 * Replay viewer (Task #25). Supersedes the previous minimal input-log
 * scrubber (see git history for that version's "SCOPE, stated honestly"
 * header) now that the blocker it documented — map/spawn construction
 * being private to the server — is gone (`@flagged/sim`'s `arena.ts`).
 *
 * Per the user-confirmed spec this task implements:
 *   - "the past games of the user... no need to remember or input match
 *     id" -> lists the logged-in player's OWN matches automatically via
 *     `GET /players/:playerId/matches` (auth-gated server-side), never a
 *     free-text match-id box.
 *   - "swap the different views" -> selecting a match mounts
 *     `<ReplayPlayback>`, which owns the camera-switch UI (player 1 FPS /
 *     player 2 FPS / free spectator).
 *   - Full 3D playback with a scrub bar (play/pause + seek) -> delegated
 *     entirely to `ReplayPlayback.tsx` once a match's replay data is
 *     fetched.
 *
 * A match whose `hasReplay` is `false` (a ladder match — see
 * `ladder.ts`'s file header for why those never get full 3D playback, or a
 * live match whose replay report failed/hasn't landed yet) is still LISTED
 * here (the match happened, the player should see it in their history) but
 * its "Watch replay" action is disabled with an honest explanation rather
 * than silently 404ing once clicked.
 */

import { useCallback, useEffect, useState } from 'react';
import { ReplayPlayback } from './ReplayPlayback.js';
import { fetchPlayerMatches, fetchReplay, type PlayerMatchRow } from './replayApi.js';
import type { PlayerReplayLog, ReplayInitialStateInfo } from './replayLogic.js';

const API_URL = import.meta.env.VITE_API_URL as string | undefined;

export interface ReplayViewerProps {
  readonly playerId: string;
  readonly token: string;
}

type ListState =
  | { readonly kind: 'idle' }
  | { readonly kind: 'loading' }
  | { readonly kind: 'error'; readonly message: string }
  | { readonly kind: 'ready'; readonly rows: readonly PlayerMatchRow[] };

type PlaybackDataState =
  | { readonly kind: 'idle' }
  | { readonly kind: 'loading'; readonly matchId: string }
  | { readonly kind: 'error'; readonly matchId: string; readonly message: string }
  | {
      readonly kind: 'ready';
      readonly matchId: string;
      readonly logs: readonly PlayerReplayLog[];
      readonly initialState: ReplayInitialStateInfo;
    };

export function ReplayViewer({ playerId, token }: ReplayViewerProps): JSX.Element {
  const [listState, setListState] = useState<ListState>({ kind: 'idle' });
  const [playbackState, setPlaybackState] = useState<PlaybackDataState>({ kind: 'idle' });

  const loadMatches = useCallback(async () => {
    if (!API_URL) {
      setListState({ kind: 'error', message: 'VITE_API_URL is not configured. Copy .env.example to .env and set it.' });
      return;
    }
    setListState({ kind: 'loading' });
    const result = await fetchPlayerMatches(API_URL, playerId, token);
    if (!result.ok) {
      setListState({ kind: 'error', message: result.message });
      return;
    }
    setListState({ kind: 'ready', rows: result.data });
  }, [playerId, token]);

  useEffect(() => {
    void loadMatches();
  }, [loadMatches]);

  const watchReplay = useCallback(async (matchId: string) => {
    if (!API_URL) {
      setPlaybackState({ kind: 'error', matchId, message: 'VITE_API_URL is not configured.' });
      return;
    }
    setPlaybackState({ kind: 'loading', matchId });
    const result = await fetchReplay(API_URL, matchId);
    if (!result.ok) {
      setPlaybackState({ kind: 'error', matchId, message: result.message });
      return;
    }
    if (!result.data.initialState) {
      setPlaybackState({
        kind: 'error',
        matchId,
        message: 'This match has no recorded starting state, so full 3D playback is unavailable for it.'
      });
      return;
    }
    setPlaybackState({
      kind: 'ready',
      matchId,
      logs: result.data.logs,
      initialState: result.data.initialState
    });
  }, []);

  return (
    <div className="replay-viewer">
      <h2>Your matches</h2>
      <p className="replay-viewer-subtitle">Full 3D playback of your past games — scrub the timeline, switch between both players' first-person views or a free spectator camera.</p>

      {listState.kind === 'loading' && <p className="replay-viewer-status">Loading your matches…</p>}
      {listState.kind === 'error' && (
        <p className="replay-viewer-status replay-viewer-status-error" role="alert">
          {listState.message}
        </p>
      )}
      {listState.kind === 'ready' && listState.rows.length === 0 && (
        <p className="replay-viewer-status">You haven't played any matches yet.</p>
      )}
      {listState.kind === 'ready' && listState.rows.length > 0 && (
        <MatchList rows={listState.rows} onWatch={(matchId) => void watchReplay(matchId)} />
      )}

      {playbackState.kind === 'loading' && <p className="replay-viewer-status">Loading replay…</p>}
      {playbackState.kind === 'error' && (
        <p className="replay-viewer-status replay-viewer-status-error" role="alert">
          {playbackState.message}
        </p>
      )}
      {playbackState.kind === 'ready' && (
        <ReplayPlayback logs={playbackState.logs} initialStateInfo={playbackState.initialState} />
      )}
    </div>
  );
}

function MatchList({
  rows,
  onWatch
}: {
  readonly rows: readonly PlayerMatchRow[];
  readonly onWatch: (matchId: string) => void;
}): JSX.Element {
  return (
    <table className="replay-match-list">
      <thead>
        <tr>
          <th>Opponent</th>
          <th>Result</th>
          <th>Score</th>
          <th>Date</th>
          <th>Detector</th>
          <th />
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => (
          <tr key={row.matchId}>
            <td>{row.opponentName}</td>
            <td className={`replay-match-result replay-match-result-${row.result}`}>{formatResult(row.result)}</td>
            <td>
              {row.myScore} – {row.opponentScore}
            </td>
            <td>{formatDate(row.playedAt)}</td>
            <td>{row.detectorVersion}</td>
            <td>
              {row.hasReplay ? (
                <button type="button" onClick={() => onWatch(row.matchId)}>
                  Watch replay
                </button>
              ) : (
                <span className="replay-match-no-replay" title="No recorded starting state for this match (e.g. an async ladder match) — full 3D playback is unavailable.">
                  No replay
                </span>
              )}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function formatResult(result: PlayerMatchRow['result']): string {
  switch (result) {
    case 'won':
      return 'Won';
    case 'lost':
      return 'Lost';
    case 'flagged':
      return 'Flagged';
    default: {
      const exhaustive: never = result;
      return exhaustive;
    }
  }
}

function formatDate(iso: string): string {
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return iso;
  return parsed.toLocaleString();
}
