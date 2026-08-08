/**
 * MMR ranking table (§7.5, §9): rank, player, MMR, games, win-rate, and the
 * FLAGGED-specific column — the current detector version their top cheat
 * still survives.
 *
 * WHY THIS TABLE IS NOT A GENERIC SCOREBOARD (§7.5, stated here because the
 * framing IS the feature): a submitted cheat script aims perfectly, so this
 * ranking is never measuring aim skill. It measures how much performance a
 * player can extract while staying under the detector's threshold — a
 * flagged round is a loss regardless of score. That reframes the board as
 * "people the anti-cheat industry should hire": the "survives" column is
 * the credential, not a footnote, so it is rendered as its own labeled
 * column rather than buried in a tooltip.
 *
 * Honesty about uncertainty: Glicko-2 tracks rating deviation so a
 * few-game player's rank looks precise before it has converged. Rather
 * than silently rendering a number, a provisional player (`isProvisional`,
 * computed server-side in `leaderboard.ts`) gets a visible badge PLUS the
 * literal ±RD figure (`leaderboardLogic.ts`'s `formatDeviation`) — the goal
 * is to make the uncertainty legible, not to hide it behind a tooltip a
 * judge won't hover.
 *
 * The season indicator (`season` from the API response) ties the board to
 * the live detector patch (§8: "ship the detector in versioned patches").
 * When the detector retrains and archived cheats are re-run, the `season`
 * value changes and a re-fetch reshuffles the board — that reshuffle is
 * the demo beat §7.5 calls out; this component does not animate it
 * specially, it just always reflects live server state on refresh.
 *
 * Clicking a row expands the player's public cheats
 * (`GET /players/:playerId/cheats`) — the community artifact from the
 * pitch. `VITE_API_URL` is read from Vite env, never hardcoded (hard rule).
 *
 * LIVE UPDATES (replaces the old manual Refresh button): the table connects
 * to `GET /leaderboard/stream` (Server-Sent Events, `leaderboardStream.ts`)
 * on mount and re-renders on every push — a match landing anywhere
 * (`reportMatchResult` in `packages/api/src/matches.ts`) reshuffles this
 * table with no user action. If the stream can't be used at all (blocked,
 * unsupported runtime, or the connection is later reported closed), this
 * component falls back to a single `fetchLeaderboard` call so the board
 * still shows real data instead of sitting blank — degrade, don't break.
 * A subtle header badge ("Live" / "Updated Xs ago") is the only visible
 * trace of this; there is deliberately no spinner or flash on every push.
 */

import { useCallback, useEffect, useState } from 'react';
import {
  fetchLeaderboard,
  fetchPlayerCheats,
  type LeaderboardResponse
} from './leaderboardApi.js';
import {
  connectLeaderboardStream,
  type LeaderboardStreamState
} from './leaderboardStream.js';
import {
  formatDeviation,
  formatRating,
  formatSurvives,
  formatWinRate,
  gamesDecided,
  provisionalExplanation,
  provisionalLabel,
  type LeaderboardRow
} from './leaderboardLogic.js';
import type { CheatRecord } from './leaderboardTypes.js';

const API_URL = import.meta.env.VITE_API_URL as string | undefined;

type LoadState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'error'; readonly message: string }
  | { readonly kind: 'ready'; readonly response: LeaderboardResponse };

type CheatsState =
  | { readonly kind: 'idle' }
  | { readonly kind: 'loading' }
  | { readonly kind: 'error'; readonly message: string }
  | { readonly kind: 'ready'; readonly cheats: readonly CheatRecord[] };

export function Leaderboard(): JSX.Element {
  const [state, setState] = useState<LoadState>({ kind: 'loading' });
  const [expandedPlayerId, setExpandedPlayerId] = useState<string | null>(null);
  const [cheatsState, setCheatsState] = useState<CheatsState>({ kind: 'idle' });
  const [streamState, setStreamState] = useState<LeaderboardStreamState>('connecting');
  const [lastUpdatedAt, setLastUpdatedAt] = useState<Date | null>(null);

  // One-off fetch — used for the very first paint before the stream's
  // initial snapshot arrives, AND as the fallback path when the stream
  // cannot be used at all. Kept as a ref-stable callback so the stream
  // effect below can call it without re-subscribing on every render.
  const fetchOnce = useCallback(async () => {
    if (!API_URL) {
      setState({ kind: 'error', message: 'VITE_API_URL is not configured. Copy .env.example to .env and set it.' });
      return;
    }
    const result = await fetchLeaderboard(API_URL);
    if (!result.ok) {
      setState({ kind: 'error', message: result.message });
      return;
    }
    setState({ kind: 'ready', response: result.data });
    setLastUpdatedAt(new Date());
  }, []);

  useEffect(() => {
    if (!API_URL) {
      setState({ kind: 'error', message: 'VITE_API_URL is not configured. Copy .env.example to .env and set it.' });
      return;
    }

    let fellBack = false;

    const handle = connectLeaderboardStream(API_URL, {
      onSnapshot: (response) => {
        setState({ kind: 'ready', response });
        setLastUpdatedAt(new Date());
      },
      onFallback: () => {
        // The stream gave up (construction failed, or the browser reported
        // the connection permanently closed) — degrade to a plain fetch so
        // the board still shows data rather than staying blank. Guarded so
        // a flaky stream reporting "closed" more than once doesn't spam
        // redundant fetches.
        if (fellBack) return;
        fellBack = true;
        setStreamState('closed');
        void fetchOnce();
      },
      onConnectionStateChange: setStreamState
    });

    return () => handle.close();
  }, [fetchOnce]);

  const handleRowClick = useCallback(
    async (playerId: string) => {
      if (expandedPlayerId === playerId) {
        setExpandedPlayerId(null);
        return;
      }
      setExpandedPlayerId(playerId);
      if (!API_URL) {
        setCheatsState({ kind: 'error', message: 'VITE_API_URL is not configured.' });
        return;
      }
      setCheatsState({ kind: 'loading' });
      const result = await fetchPlayerCheats(API_URL, playerId);
      if (!result.ok) {
        setCheatsState({ kind: 'error', message: result.message });
        return;
      }
      setCheatsState({ kind: 'ready', cheats: result.data });
    },
    [expandedPlayerId]
  );

  return (
    <div className="leaderboard">
      <LeaderboardHeader state={state} streamState={streamState} lastUpdatedAt={lastUpdatedAt} />
      {state.kind === 'loading' && <p className="leaderboard-status">Loading leaderboard…</p>}
      {state.kind === 'error' && (
        <p className="leaderboard-status leaderboard-status-error" role="alert">
          {state.message}
        </p>
      )}
      {state.kind === 'ready' && (
        <LeaderboardTable
          rows={state.response.rows}
          season={state.response.season}
          expandedPlayerId={expandedPlayerId}
          cheatsState={cheatsState}
          onRowClick={handleRowClick}
        />
      )}
    </div>
  );
}

/** Understated live/updated badge — the only visible trace of the push connection (no spinner, no flash on every event). */
function LiveIndicator({
  streamState,
  lastUpdatedAt
}: {
  readonly streamState: LeaderboardStreamState;
  readonly lastUpdatedAt: Date | null;
}): JSX.Element {
  if (streamState === 'open') {
    return (
      <span
        className="leaderboard-live leaderboard-live-connected"
        title="Connected — this table updates automatically when a match changes the ranking."
      >
        <span className="leaderboard-live-dot" aria-hidden="true" />
        Live
      </span>
    );
  }

  const label = lastUpdatedAt ? `Updated ${formatRelativeTime(lastUpdatedAt)}` : 'Connecting…';
  return (
    <span className="leaderboard-live leaderboard-live-stale" title="Live updates unavailable — showing the last fetched snapshot.">
      {label}
    </span>
  );
}

/** Coarse "Xs/Xm ago" — good enough for an understated badge, not a precision clock. */
function formatRelativeTime(date: Date): string {
  const seconds = Math.max(0, Math.round((Date.now() - date.getTime()) / 1000));
  if (seconds < 5) return 'just now';
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.round(seconds / 60);
  return `${minutes}m ago`;
}

function LeaderboardHeader({
  state,
  streamState,
  lastUpdatedAt
}: {
  readonly state: LoadState;
  readonly streamState: LeaderboardStreamState;
  readonly lastUpdatedAt: Date | null;
}): JSX.Element {
  const season = state.kind === 'ready' ? state.response.season : null;
  return (
    <div className="leaderboard-header">
      <div>
        <h2>Leaderboard</h2>
        <p className="leaderboard-subtitle">
          Ranked by cheat-evasion skill: how much performance survives under the detector, not raw aim.
        </p>
      </div>
      <div className="leaderboard-header-right">
        {season && (
          <span className="leaderboard-season" title="Detector patch this board is currently scored under (§8).">
            Season: {season}
          </span>
        )}
        <LiveIndicator streamState={streamState} lastUpdatedAt={lastUpdatedAt} />
      </div>
    </div>
  );
}

function LeaderboardTable({
  rows,
  season,
  expandedPlayerId,
  cheatsState,
  onRowClick
}: {
  readonly rows: readonly LeaderboardRow[];
  readonly season: string;
  readonly expandedPlayerId: string | null;
  readonly cheatsState: CheatsState;
  readonly onRowClick: (playerId: string) => void;
}): JSX.Element {
  if (rows.length === 0) {
    return <p className="leaderboard-status">No ranked players yet.</p>;
  }

  return (
    <table className="leaderboard-table">
      <thead>
        <tr>
          <th>Rank</th>
          <th>Player</th>
          <th>MMR</th>
          <th>Games</th>
          <th>Win rate</th>
          <th title="Current detector version their top cheat still survives (§7.5) — the credential.">Survives</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => (
          <LeaderboardRowGroup
            key={row.playerId}
            row={row}
            season={season}
            isExpanded={expandedPlayerId === row.playerId}
            cheatsState={cheatsState}
            onClick={() => onRowClick(row.playerId)}
          />
        ))}
      </tbody>
    </table>
  );
}

function LeaderboardRowGroup({
  row,
  season,
  isExpanded,
  cheatsState,
  onClick
}: {
  readonly row: LeaderboardRow;
  readonly season: string;
  readonly isExpanded: boolean;
  readonly cheatsState: CheatsState;
  readonly onClick: () => void;
}): JSX.Element {
  const decided = gamesDecided(row);
  const survivesCurrent = row.survivesDetectorVersion === season;

  return (
    <>
      <tr
        className={`leaderboard-row${isExpanded ? ' leaderboard-row-expanded' : ''}`}
        onClick={onClick}
        role="button"
        tabIndex={0}
        aria-expanded={isExpanded}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            onClick();
          }
        }}
      >
        <td>{row.rank}</td>
        <td className="leaderboard-player-cell">
          {row.displayName}
          {row.isProvisional && (
            <span className="leaderboard-provisional-badge" title={provisionalExplanation(row)}>
              {provisionalLabel()}
            </span>
          )}
        </td>
        <td className="leaderboard-numeric">
          {formatRating(row.rating)}
          <span className="leaderboard-rd"> {formatDeviation(row.rd)}</span>
        </td>
        <td className="leaderboard-numeric">{row.gamesPlayed}</td>
        <td className="leaderboard-numeric">{formatWinRate(row.winRate, decided)}</td>
        <td className={`leaderboard-survives${survivesCurrent ? ' leaderboard-survives-current' : ''}`}>
          {formatSurvives(row.survivesDetectorVersion)}
        </td>
      </tr>
      {isExpanded && (
        <tr className="leaderboard-detail-row">
          <td colSpan={6}>
            <PlayerCheatsPanel cheatsState={cheatsState} />
          </td>
        </tr>
      )}
    </>
  );
}

function PlayerCheatsPanel({ cheatsState }: { readonly cheatsState: CheatsState }): JSX.Element {
  if (cheatsState.kind === 'idle' || cheatsState.kind === 'loading') {
    return <p className="leaderboard-status">Loading public cheats…</p>;
  }
  if (cheatsState.kind === 'error') {
    return (
      <p className="leaderboard-status leaderboard-status-error" role="alert">
        {cheatsState.message}
      </p>
    );
  }
  if (cheatsState.cheats.length === 0) {
    return <p className="leaderboard-status">No public cheats submitted yet.</p>;
  }
  return (
    <ul className="leaderboard-cheats-list">
      {cheatsState.cheats.map((cheat) => (
        <li key={cheat.id} className="leaderboard-cheat-item">
          <div className="leaderboard-cheat-name">
            {cheat.name}
            {!cheat.isActive && <span className="leaderboard-cheat-inactive"> (inactive)</span>}
          </div>
          <pre className="leaderboard-cheat-source">{cheat.source}</pre>
        </li>
      ))}
    </ul>
  );
}
