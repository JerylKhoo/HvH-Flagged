/**
 * Tab-held scoreboard (Task #22 §5): kills / deaths / rounds won for both
 * players, each player's suspicion, and per-round history. Hold Tab to
 * show, release to hide — the actual key handling/`preventDefault` lives in
 * `GameView.tsx` (Tab is a browser focus key, so it must be captured while
 * in a match); this component only renders given a boolean `visible`.
 *
 * HARD RULE (task brief, verbatim): "NEVER show the opponent's health."
 * `ScoreboardRow` (`matchLogic.ts`) has no health field in its type at all —
 * this component only ever destructures `roundWins`/`kills`/`deaths`/
 * `suspicion`/`username` off it, so there is no field to accidentally render
 * even if a caller tried. See `matchLogic.test.ts`'s `SCOREBOARD_ROW_KEYS`
 * shape guard and this file's own `Scoreboard.test.ts` source-guard for the
 * two layers that keep this true.
 *
 * DISPLAY NAME (Task #23): `row.username` is ALREADY the fully-resolved
 * label to render — server-sanitized real username, or a shortened-session-id
 * fallback if none was available (`matchLogic.ts`'s `buildScoreboardRows`).
 * This is a display name only, never used for lookups/keys (`row.playerId`
 * still owns that) — the only new information this component renders beyond
 * the pre-existing rounds/kills/deaths/suspicion columns.
 */

import { formatRoundHistory, type ScoreboardRow } from '../matchLogic.js';
import { clampSuspicion } from '../Gauges.js';
import type { PlayerId, RoundResult } from '@flagged/sim';

export interface ScoreboardReading {
  readonly rows: readonly ScoreboardRow[];
  readonly roundHistory: readonly RoundResult[];
  readonly nameFor: (id: PlayerId) => string;
}

export interface ScoreboardProps {
  readonly visible: boolean;
  readonly reading: ScoreboardReading | null;
}

export function Scoreboard({ visible, reading }: ScoreboardProps): JSX.Element | null {
  if (!visible || !reading) return null;

  const historyText = formatRoundHistory(reading.roundHistory, reading.nameFor);

  return (
    <div className="scoreboard-overlay" role="dialog" aria-label="Scoreboard">
      <table className="scoreboard-table">
        <thead>
          <tr>
            <th scope="col">Player</th>
            <th scope="col">Rounds</th>
            <th scope="col">Kills</th>
            <th scope="col">Deaths</th>
            <th scope="col">Suspicion</th>
          </tr>
        </thead>
        <tbody>
          {reading.rows.map((row) => (
            <ScoreboardRowView key={row.playerId} row={row} />
          ))}
        </tbody>
      </table>
      {historyText && (
        <p className="scoreboard-history" aria-label="Round history">
          {historyText}
        </p>
      )}
    </div>
  );
}

function ScoreboardRowView({ row }: { readonly row: ScoreboardRow }): JSX.Element {
  const suspicion = clampSuspicion(row.suspicion);
  return (
    <tr className={row.isSelf ? 'scoreboard-row scoreboard-row-self' : 'scoreboard-row'}>
      <td>
        {row.username}
        {row.isSelf && <span className="scoreboard-self-badge">you</span>}
      </td>
      <td className="scoreboard-num">{row.roundWins}</td>
      <td className="scoreboard-num">{row.kills}</td>
      <td className="scoreboard-num">{row.deaths}</td>
      <td className="scoreboard-num">{Math.round(suspicion * 100)}%</td>
    </tr>
  );
}
