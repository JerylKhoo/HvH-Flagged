/**
 * Multi-round match UI (Task #22): pre-round countdown, round timer, match
 * score, the "Next round in N..." death/round-break overlay, and the
 * match-over screen. Kept separate from `Hud.tsx` (own health/weapon/ammo/
 * suspicion only, §9 user-confirmed spec) — none of the readings this file
 * renders ever include a health field for EITHER player; round wins/
 * kills/deaths/suspicion are explicitly allowed to show both players per the
 * task brief ("Match score... Tab-held scoreboard: kills / deaths / rounds
 * won for both players, each player's suspicion").
 *
 * All timing is derived from `matchLogic.ts`'s pure functions, which in turn
 * read only `phaseEndTick`/`tick` off already-authoritative synced state —
 * this component runs no `setInterval` of its own for game state (the hard
 * rule: "two clients would drift and disagree about when a round ended").
 */

import {
  autoReturnSecondsLeft,
  countdownReading,
  formatAutoReturnMessage,
  formatCountdownMessage,
  formatMatchOverMessage,
  formatMatchScore,
  formatNextRoundMessage,
  formatRoundTimer,
  matchOverReading,
  matchScoreReading,
  roundBreakReading,
  roundTimerSecondsLeft,
  type MatchOverReading
} from '../matchLogic.js';
import type { MatchStatus, PlayerId, RoundResult } from '@flagged/sim';

/** Everything these overlays need from the current match snapshot. Deliberately no health field anywhere in this shape. */
export interface MatchOverlayReading {
  readonly status: MatchStatus;
  readonly round: number;
  readonly tick: number;
  readonly phaseEndTick: number;
  readonly scores: Readonly<Record<PlayerId, number>>;
  readonly roundHistory: readonly RoundResult[];
  readonly matchWinner: PlayerId | null;
  readonly selfId: PlayerId | null;
  readonly opponentId: PlayerId | null;
  /** Resolve a display label for a player id (falls back to the id itself upstream if no nicer label exists). */
  readonly nameFor: (id: PlayerId) => string;
}

/** Pre-round freeze overlay ("Round 3 starts in 3..."). Renders nothing outside `status === 'countdown'`. */
export function CountdownOverlay({ reading }: { readonly reading: MatchOverlayReading }): JSX.Element | null {
  const countdown = countdownReading(reading.status, reading.round, reading.phaseEndTick, reading.tick);
  if (!countdown) return null;

  return (
    <div className="match-countdown-overlay" role="status" aria-live="polite">
      <p className="match-countdown-message">{formatCountdownMessage(countdown)}</p>
      <p className="match-countdown-hint">Get ready — movement is frozen until the round starts.</p>
    </div>
  );
}

/** The round-break "Next round in N..." + last-round result overlay, plus the death fall/desaturate visual is driven separately in `GameView.tsx` via the camera seam. Renders nothing outside `status === 'roundBreak'`. */
export function RoundBreakOverlay({ reading }: { readonly reading: MatchOverlayReading }): JSX.Element | null {
  const breakReading = roundBreakReading(reading.status, reading.phaseEndTick, reading.tick, reading.roundHistory, reading.nameFor);
  if (!breakReading) return null;

  return (
    <div className="match-round-break-overlay" role="status" aria-live="polite">
      <p className="match-round-break-result">{breakReading.resultText}</p>
      <p className="match-round-break-message">{formatNextRoundMessage(breakReading)}</p>
    </div>
  );
}

/** Round timer, shown top-center during `active` — 60s counting down. Renders nothing outside `status === 'active'`. */
export function RoundTimer({ reading }: { readonly reading: MatchOverlayReading }): JSX.Element | null {
  const secondsLeft = roundTimerSecondsLeft(reading.status, reading.phaseEndTick, reading.tick);
  if (secondsLeft === null) return null;

  return (
    <div className="match-round-timer" role="timer" aria-label="Round time remaining">
      {formatRoundTimer(secondsLeft)}
    </div>
  );
}

/** Match score ("7 — 5", first to 12), always visible once a round has started (round >= 1). */
export function MatchScore({ reading }: { readonly reading: MatchOverlayReading }): JSX.Element | null {
  if (!reading.selfId || reading.round < 1) return null;
  const score = matchScoreReading(reading.scores, reading.selfId, reading.opponentId);

  return (
    <div className="match-score" aria-label="Match score">
      <span className="match-score-value">{formatMatchScore(score)}</span>
      <span className="match-score-target">first to {score.winsToWin}</span>
    </div>
  );
}

/**
 * Full-screen match-over overlay. Renders nothing outside `status ===
 * 'matchOver'`. Reads correctly for both a "reached 12" finish AND a
 * detector-flag finish (§7.5).
 *
 * `elapsedSecondsSinceMatchOver` (Task #24) is optional and purely
 * presentational: when supplied, renders a "Returning to menu in N..."
 * countdown so the auto-navigation `GameView.tsx` performs after
 * `MATCH_OVER_AUTO_RETURN_SECONDS` doesn't feel like the app crashed. Omitted
 * entirely when not supplied (e.g. a caller that only wants the static
 * result) so this component stays usable without a timer wired up.
 */
export function MatchOverScreen({
  reading,
  elapsedSecondsSinceMatchOver
}: {
  readonly reading: MatchOverlayReading;
  readonly elapsedSecondsSinceMatchOver?: number;
}): JSX.Element | null {
  const over = matchOverReading(reading.status, reading.matchWinner, reading.scores, reading.selfId);
  if (!over) return null;

  return (
    <div className="match-over-overlay" role="alertdialog" aria-label="Match result">
      <div className="match-over-panel">
        <p className={matchOverHeadlineClass(over)}>{matchOverHeadline(over)}</p>
        <p className="match-over-message">{formatMatchOverMessage(over, reading.nameFor)}</p>
        <p className="match-over-score">{formatMatchScore(matchScoreReading(reading.scores, reading.selfId ?? '', reading.opponentId))}</p>
        {elapsedSecondsSinceMatchOver !== undefined && (
          <p className="match-over-auto-return" role="status" aria-live="polite">
            {formatAutoReturnMessage(autoReturnSecondsLeft(elapsedSecondsSinceMatchOver))}
          </p>
        )}
      </div>
    </div>
  );
}

function matchOverHeadline(over: MatchOverReading): string {
  if (over.reason === 'draw') return 'DRAW';
  return over.selfWon ? 'VICTORY' : 'DEFEAT';
}

function matchOverHeadlineClass(over: MatchOverReading): string {
  const outcome = over.reason === 'draw' ? 'draw' : over.selfWon ? 'win' : 'loss';
  return `match-over-headline match-over-headline-${outcome}`;
}
