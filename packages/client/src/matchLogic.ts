/**
 * Pure, headlessly-testable logic for the multi-round match UI (Task #22).
 *
 * The authoritative multi-round state (`MatchStatus`, `phaseEndTick`,
 * `roundHistory`, `scores`, `matchWinner`, ...) already exists on
 * `WorldState` (`packages/sim/src/state.ts`) and is synced to the client via
 * `net.ts`'s `toWorldState()`. This module ONLY formats/derives values from
 * that already-authoritative state for rendering — it never invents a local
 * timer. Every countdown/timer function here takes `(phaseEndTick, tick)`
 * and derives seconds via `SIM_CONSTANTS.TICK_RATE_HZ`, exactly per the task
 * brief's hard rule: "two clients would drift and disagree about when a
 * round ended" if a client ran its own `setInterval`.
 *
 * Kept separate from `hud/hudLogic.ts` (which is deliberately opponent-free,
 * §9 user-confirmed spec: own health/weapon/ammo/suspicion only) because the
 * match-flow concerns here (round timer, match score, scoreboard, round
 * history) are a different axis — round wins/kills/deaths/suspicion for BOTH
 * players is exactly what the Tab scoreboard is allowed to show, per the
 * task brief: "kills / deaths / rounds won for both players, each player's
 * suspicion... NEVER show the opponent's health." Health stays exclusively
 * in `hudLogic.ts`'s `HudReading`; nothing in this file's types carries a
 * health field for either player.
 */

import { SIM_CONSTANTS, type MatchStatus, type PlayerId, type RoundResult } from '@flagged/sim';

// ---------------------------------------------------------------------------
// Countdown / timer derivation — the load-bearing "never run a local timer" rule
// ---------------------------------------------------------------------------

/**
 * Seconds remaining in the current timed phase, derived purely from
 * `(phaseEndTick - tick) / TICK_RATE_HZ`, per the task brief's hard rule.
 * Returns 0 when there is no active timer (`phaseEndTick === -1`) or the
 * phase has already elapsed (never negative — a client rendering a stale
 * snapshot for one frame should read "0", not "-1").
 */
export function secondsRemaining(phaseEndTick: number, tick: number): number {
  if (phaseEndTick < 0) return 0;
  const ticksLeft = phaseEndTick - tick;
  if (ticksLeft <= 0) return 0;
  return ticksLeft / SIM_CONSTANTS.TICK_RATE_HZ;
}

/**
 * Whole seconds remaining, rounded UP so a countdown reads "3…2…1…0" rather
 * than skipping straight from "3" to "1" near a tick boundary (ceil means the
 * displayed number only ticks down, never appears to skip).
 */
export function secondsRemainingCeil(phaseEndTick: number, tick: number): number {
  return Math.ceil(secondsRemaining(phaseEndTick, tick));
}

// ---------------------------------------------------------------------------
// Pre-round countdown overlay ("Round 3 starts in 3...")
// ---------------------------------------------------------------------------

export interface CountdownReading {
  readonly round: number;
  readonly secondsLeft: number;
}

/** `null` when `status !== 'countdown'` — nothing to show. */
export function countdownReading(status: MatchStatus, round: number, phaseEndTick: number, tick: number): CountdownReading | null {
  if (status !== 'countdown') return null;
  return { round, secondsLeft: secondsRemainingCeil(phaseEndTick, tick) };
}

/** The exact copy the task brief specifies: "Round 3 starts in 3...". */
export function formatCountdownMessage(reading: CountdownReading): string {
  return `Round ${reading.round} starts in ${reading.secondsLeft}...`;
}

// ---------------------------------------------------------------------------
// Round timer (HUD, during `active`)
// ---------------------------------------------------------------------------

/** `null` when `status !== 'active'` — the round timer only renders during play. */
export function roundTimerSecondsLeft(status: MatchStatus, phaseEndTick: number, tick: number): number | null {
  if (status !== 'active') return null;
  return secondsRemainingCeil(phaseEndTick, tick);
}

/** `mm:ss` display for the round timer, e.g. 60 -> "1:00", 5 -> "0:05". */
export function formatRoundTimer(secondsLeft: number): string {
  const clamped = Math.max(0, Math.floor(secondsLeft));
  const minutes = Math.floor(clamped / 60);
  const seconds = clamped % 60;
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

// ---------------------------------------------------------------------------
// Match score ("7 — 5", first to 12)
// ---------------------------------------------------------------------------

export interface MatchScoreReading {
  readonly selfWins: number;
  readonly opponentWins: number;
  readonly winsToWin: number;
}

/**
 * Build the two-number match score for the HUD. Deliberately ROUND WINS
 * only (`scores`, capped at `SIM_CONSTANTS.ROUND_WINS_TO_WIN_MATCH`) — never
 * health, so this is safe to show for both players per the hard rule.
 */
export function matchScoreReading(
  scores: Readonly<Record<PlayerId, number>>,
  selfId: PlayerId,
  opponentId: PlayerId | null
): MatchScoreReading {
  return {
    selfWins: scores[selfId] ?? 0,
    opponentWins: opponentId ? (scores[opponentId] ?? 0) : 0,
    winsToWin: SIM_CONSTANTS.ROUND_WINS_TO_WIN_MATCH
  };
}

/** e.g. "7 — 5" — self score first, an em dash separator per the task brief's example. */
export function formatMatchScore(reading: MatchScoreReading): string {
  return `${reading.selfWins} — ${reading.opponentWins}`;
}

// ---------------------------------------------------------------------------
// Round history formatting ("Round 1: Alice · Round 2: Bob · Round 3: Draw")
// ---------------------------------------------------------------------------

/** Resolve a display name for a round-history entry: the winner's label, or "Draw" for `winner === null`. */
export function formatRoundResult(result: RoundResult, nameFor: (id: PlayerId) => string): string {
  const who = result.winner === null ? 'Draw' : nameFor(result.winner);
  return `Round ${result.round}: ${who}`;
}

/** Join formatted round-history entries with " · ", the exact separator the task brief's example uses. Empty history -> empty string (caller decides whether to render a placeholder). */
export function formatRoundHistory(history: readonly RoundResult[], nameFor: (id: PlayerId) => string): string {
  return history.map((r) => formatRoundResult(r, nameFor)).join(' · ');
}

// ---------------------------------------------------------------------------
// Scoreboard rows (Tab-held) — kills / deaths / rounds won / suspicion. NEVER health.
// ---------------------------------------------------------------------------

/**
 * One player's row in the Tab-held scoreboard. Deliberately has NO health
 * field anywhere in this shape — see this file's header and
 * `matchLogic.test.ts`'s shape guard. `isSelf` lets the UI distinguish "you"
 * from "opponent" without needing a separate name-resolution step.
 *
 * `username` (Task #23) is always a non-empty, already-display-safe string —
 * `buildScoreboardRows` below resolves it from the server's `usernames` map
 * (`ArenaRoomState.usernames`, already sanitized server-side) and falls back
 * to a shortened player id via `shortenPlayerId` when no entry exists (a
 * spectator/bot/legacy client, or a state snapshot that predates the
 * opponent's own join). Consumers never need to handle a missing/blank name.
 */
export interface ScoreboardRow {
  readonly playerId: PlayerId;
  readonly isSelf: boolean;
  readonly username: string;
  readonly roundWins: number;
  readonly kills: number;
  readonly deaths: number;
  readonly suspicion: number;
}

/** The exact field set a `ScoreboardRow` may carry — used by tests to assert no health-shaped field is ever added. */
export const SCOREBOARD_ROW_KEYS = ['playerId', 'isSelf', 'username', 'roundWins', 'kills', 'deaths', 'suspicion'] as const;

/**
 * Shortened-id fallback label, used whenever the server's `usernames` map has
 * no entry for a player (e.g. a spectator/bot/legacy client that never sent
 * one, or the very first broadcast before the opponent has fully joined).
 * Mirrors `packages/server/src/displayName.ts`'s `fallbackDisplayName`
 * exactly (kept as a separate small client-side copy rather than a shared
 * import — `client` and `server` never import each other, per
 * ARCHITECTURE.md's import graph; the two must simply be kept in lockstep by
 * hand, same as `net.ts`'s existing structural-mirror types).
 */
export function shortenPlayerId(playerId: PlayerId): string {
  return playerId.length > 8 ? `${playerId.slice(0, 8)}…` : playerId;
}

/**
 * Build both players' scoreboard rows from the raw per-id records already on
 * synced `WorldState`/net state. `playerOrder` fixes a stable left/right
 * ordering (matches `WorldState.playerOrder`) so the scoreboard doesn't
 * reorder itself from frame to frame.
 */
export function buildScoreboardRows(
  playerOrder: readonly [PlayerId, PlayerId],
  selfId: PlayerId | null,
  scores: Readonly<Record<PlayerId, number>>,
  kills: Readonly<Record<PlayerId, number>>,
  deaths: Readonly<Record<PlayerId, number>>,
  suspicion: Readonly<Record<PlayerId, number>>,
  usernames: Readonly<Record<PlayerId, string>> = {}
): readonly ScoreboardRow[] {
  return playerOrder.map((id) => {
    const rawUsername = usernames[id];
    const hasUsableUsername = typeof rawUsername === 'string' && rawUsername.trim().length > 0;
    return {
      playerId: id,
      isSelf: id === selfId,
      username: hasUsableUsername ? rawUsername : shortenPlayerId(id),
      roundWins: scores[id] ?? 0,
      kills: kills[id] ?? 0,
      deaths: deaths[id] ?? 0,
      suspicion: suspicion[id] ?? 0
    };
  });
}

// ---------------------------------------------------------------------------
// Match-over text ("reached 12" vs "opponent flagged")
// ---------------------------------------------------------------------------

export type MatchOverReason = 'roundWins' | 'flag' | 'draw';

export interface MatchOverReading {
  readonly winnerId: PlayerId | null;
  readonly selfWon: boolean;
  readonly reason: MatchOverReason;
}

/**
 * Determine the match-over reading. A detector flag ends the match
 * immediately (§7.5: "a detector flag ends the match immediately... regardless
 * of score") — that path must read correctly too, not just "someone reached
 * 12". We distinguish it from a normal "reached 12" finish by checking
 * whether the winner's `scores` entry actually reached
 * `ROUND_WINS_TO_WIN_MATCH`: if the match is over and the winner's score is
 * BELOW that threshold, the match must have ended via a flag (or, in the
 * pathological both-flagged case with no winner, a draw) rather than by
 * winning rounds outright — `sim`'s `tick()` never sets `matchWinner` any
 * other way, so a sub-threshold winner score is a reliable, purely
 * state-derived signal without needing a separate "was flagged" field wired
 * through from the server.
 */
export function matchOverReading(
  status: MatchStatus,
  matchWinner: PlayerId | null,
  scores: Readonly<Record<PlayerId, number>>,
  selfId: PlayerId | null
): MatchOverReading | null {
  if (status !== 'matchOver') return null;

  if (matchWinner === null) {
    return { winnerId: null, selfWon: false, reason: 'draw' };
  }

  const winnerScore = scores[matchWinner] ?? 0;
  const reason: MatchOverReason = winnerScore >= SIM_CONSTANTS.ROUND_WINS_TO_WIN_MATCH ? 'roundWins' : 'flag';
  return { winnerId: matchWinner, selfWon: matchWinner === selfId, reason };
}

/**
 * Human-readable match-over headline. Covers both paths the task brief
 * requires reading correctly: reaching `ROUND_WINS_TO_WIN_MATCH` round wins,
 * and a detector flag ending the match immediately regardless of score.
 */
export function formatMatchOverMessage(reading: MatchOverReading, nameFor: (id: PlayerId) => string): string {
  if (reading.reason === 'draw') return 'Match ended in a draw.';

  const winnerLabel = reading.winnerId ? nameFor(reading.winnerId) : 'Unknown';
  if (reading.reason === 'flag') {
    return reading.selfWon
      ? 'You win — your opponent was flagged by the detector.'
      : `${winnerLabel} wins — you were flagged by the detector.`;
  }

  // reason === 'roundWins'
  return reading.selfWon ? 'You win the match!' : `${winnerLabel} wins the match.`;
}

// ---------------------------------------------------------------------------
// Death sequence (camera fall + desaturate + "Next round in N...")
// ---------------------------------------------------------------------------

/**
 * How long the camera-fall animation runs, seconds. Matches the task brief's
 * "~0.8s" spec exactly — named here (not inline in the camera rig) so the
 * client-side death-sequence progress fraction (`deathFallProgress` below)
 * and the camera implementation can never drift apart.
 */
export const DEATH_FALL_DURATION_SECONDS = 0.8;

/**
 * 0..1 progress fraction for the camera-fall animation, given how many
 * seconds have elapsed since death was detected (client-tracked wall-clock
 * duration, NOT server tick-derived — the fall is a one-shot presentational
 * animation, not a state the two clients need to agree on; only the
 * `roundBreak` freeze/round-result text is derived from server ticks). Always
 * clamped to [0, 1] so a caller can safely multiply a fall angle by this
 * value without an out-of-range read.
 */
export function deathFallProgress(elapsedSeconds: number): number {
  if (!Number.isFinite(elapsedSeconds) || elapsedSeconds <= 0) return 0;
  if (elapsedSeconds >= DEATH_FALL_DURATION_SECONDS) return 1;
  return elapsedSeconds / DEATH_FALL_DURATION_SECONDS;
}

export interface RoundBreakReading {
  readonly secondsLeft: number;
  readonly resultText: string;
}

/**
 * "Next round in 5..." overlay reading, shown during the server's
 * `roundBreak` phase. `resultText` summarizes the round that just ended
 * (from the LAST entry of `roundHistory`, which `tick()` appends to on the
 * same transition that enters `roundBreak`) — falls back to a neutral string
 * if history is somehow empty (defensive; should not happen given `tick()`'s
 * contract).
 */
export function roundBreakReading(
  status: MatchStatus,
  phaseEndTick: number,
  tick: number,
  roundHistory: readonly RoundResult[],
  nameFor: (id: PlayerId) => string
): RoundBreakReading | null {
  if (status !== 'roundBreak') return null;
  const last = roundHistory[roundHistory.length - 1];
  const resultText = last ? formatRoundResult(last, nameFor) : 'Round complete';
  return { secondsLeft: secondsRemainingCeil(phaseEndTick, tick), resultText };
}

/** The exact "Next round in 5..." copy the task brief specifies. */
export function formatNextRoundMessage(reading: RoundBreakReading): string {
  return `Next round in ${reading.secondsLeft}...`;
}

// ---------------------------------------------------------------------------
// Match-over auto-return countdown ("Returning to menu in 3...")
// ---------------------------------------------------------------------------

/**
 * How long the victory/defeat screen (`MatchOverScreen`) stays up before
 * automatically navigating back to the lobby (Task #24). Unlike every other
 * timer in this file, this one is a pure PRESENTATION concern — there is no
 * `phaseEndTick` for "time spent looking at the result screen" on
 * `WorldState`, and the two clients do not need to agree on it (each player
 * returns to their own menu independently). A client-side `setTimeout` in
 * `GameView.tsx` is therefore the correct implementation, unlike the
 * round/countdown timers above which are authoritative and MUST be derived
 * from `phaseEndTick`/`tick` — do not confuse the two. Named here (not
 * inlined in `GameView.tsx`) so the timer duration and the countdown text
 * derivation below can never drift apart, and so it's trivially unit
 * testable without a real timer.
 */
export const MATCH_OVER_AUTO_RETURN_SECONDS = 5;

/**
 * Whole seconds remaining before the auto-return fires, given how many
 * seconds have elapsed (client-tracked wall-clock duration) since the
 * match-over screen first appeared. Rounds UP for the same "3…2…1…0" reason
 * as `secondsRemainingCeil`, and clamps to `[0, MATCH_OVER_AUTO_RETURN_SECONDS]`
 * so a caller can render this directly without an out-of-range read.
 */
export function autoReturnSecondsLeft(elapsedSeconds: number): number {
  if (!Number.isFinite(elapsedSeconds) || elapsedSeconds <= 0) return MATCH_OVER_AUTO_RETURN_SECONDS;
  const remaining = MATCH_OVER_AUTO_RETURN_SECONDS - elapsedSeconds;
  if (remaining <= 0) return 0;
  return Math.ceil(remaining);
}

/** The exact "Returning to menu in N..." copy shown under the match-over headline. */
export function formatAutoReturnMessage(secondsLeft: number): string {
  return `Returning to menu in ${secondsLeft}...`;
}

/** Callbacks `startMatchOverAutoReturnTimer` needs — kept minimal and injectable so it is real (not source-scan) testable with fake timers, with no React/DOM dependency. */
export interface MatchOverAutoReturnCallbacks {
  /** Called on a fixed cadence with elapsed seconds since the timer started, so a caller can drive a live countdown display. */
  readonly onTick: (elapsedSeconds: number) => void;
  /** Called exactly once, `MATCH_OVER_AUTO_RETURN_SECONDS` after the timer started, unless stopped first. */
  readonly onAutoReturn: () => void;
}

/** How often `onTick` fires while the auto-return timer is running — frequent enough for a smooth-reading countdown, far coarser than the render loop. */
const MATCH_OVER_TICK_INTERVAL_MS = 250;

/**
 * Start the match-over auto-return timer (Task #24): ticks `onTick` on a
 * fixed cadence and fires `onAutoReturn` exactly once after
 * `MATCH_OVER_AUTO_RETURN_SECONDS`. Returns a `stop()` function that clears
 * BOTH the interval and the timeout — calling it before the duration elapses
 * guarantees `onAutoReturn` never fires for this timer instance, which is
 * exactly what `GameView.tsx` relies on for its two hard requirements: no
 * stale timer surviving unmount, and no double-navigation from a manual
 * "Leave match" click racing the countdown.
 *
 * Pure w.r.t. React: takes plain callbacks and returns a plain cleanup
 * function, so `GameView.tsx`'s `useEffect` can wire it in directly (`return
 * startMatchOverAutoReturnTimer(...)`) while this function itself stays
 * unit-testable with fake timers, with no DOM/React test harness needed.
 */
export function startMatchOverAutoReturnTimer(callbacks: MatchOverAutoReturnCallbacks): () => void {
  const startedAtMs = performance.now();

  const tickIntervalId = setInterval(() => {
    callbacks.onTick((performance.now() - startedAtMs) / 1000);
  }, MATCH_OVER_TICK_INTERVAL_MS);

  const returnTimeoutId = setTimeout(() => {
    callbacks.onAutoReturn();
  }, MATCH_OVER_AUTO_RETURN_SECONDS * 1000);

  return function stop(): void {
    clearInterval(tickIntervalId);
    clearTimeout(returnTimeoutId);
  };
}
