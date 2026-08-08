import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SIM_CONSTANTS, type RoundResult } from '@flagged/sim';
import {
  autoReturnSecondsLeft,
  buildScoreboardRows,
  countdownReading,
  DEATH_FALL_DURATION_SECONDS,
  deathFallProgress,
  formatAutoReturnMessage,
  formatCountdownMessage,
  formatMatchOverMessage,
  formatMatchScore,
  formatNextRoundMessage,
  formatRoundHistory,
  formatRoundResult,
  formatRoundTimer,
  MATCH_OVER_AUTO_RETURN_SECONDS,
  matchOverReading,
  matchScoreReading,
  roundBreakReading,
  roundTimerSecondsLeft,
  SCOREBOARD_ROW_KEYS,
  secondsRemaining,
  secondsRemainingCeil,
  shortenPlayerId,
  startMatchOverAutoReturnTimer
} from './matchLogic.js';

const nameFor = (id: string): string => (id === 'p1' ? 'Alice' : id === 'p2' ? 'Bob' : id);

describe('secondsRemaining / secondsRemainingCeil', () => {
  it('derives seconds purely from (phaseEndTick - tick) / TICK_RATE_HZ', () => {
    expect(secondsRemaining(150, 0)).toBe(5);
    expect(secondsRemaining(150, 30)).toBe(4);
    expect(secondsRemaining(150, 149)).toBeCloseTo(1 / 30, 5);
  });

  it('returns 0 when there is no active timer (-1 sentinel)', () => {
    expect(secondsRemaining(-1, 100)).toBe(0);
    expect(secondsRemainingCeil(-1, 100)).toBe(0);
  });

  it('never returns negative when the phase has already elapsed', () => {
    expect(secondsRemaining(100, 150)).toBe(0);
    expect(secondsRemainingCeil(100, 150)).toBe(0);
  });

  it('ceils so the displayed number only ticks down, never skips (3 at the boundary, not 2)', () => {
    // One tick before the 3-second mark elapses: raw seconds is slightly
    // above 2, so ceil must read 3, not 2 or 4.
    const phaseEndTick = 90; // 3 seconds at 30Hz
    expect(secondsRemainingCeil(phaseEndTick, 61)).toBe(1); // 29 ticks = 0.966s -> ceil 1
    expect(secondsRemainingCeil(phaseEndTick, 60)).toBe(1); // exactly 1s -> ceil 1
    expect(secondsRemainingCeil(phaseEndTick, 31)).toBe(2); // 59 ticks = 1.966s -> ceil 2
    expect(secondsRemainingCeil(phaseEndTick, 0)).toBe(3); // exactly 3s -> ceil 3
  });
});

describe('countdownReading / formatCountdownMessage', () => {
  it('is null outside status "countdown"', () => {
    expect(countdownReading('active', 3, 200, 100)).toBeNull();
    expect(countdownReading('warmup', 3, 200, 100)).toBeNull();
    expect(countdownReading('roundBreak', 3, 200, 100)).toBeNull();
  });

  it('formats "Round 3 starts in 3..." exactly per the task brief', () => {
    const tick = 0;
    const phaseEndTick = SIM_CONSTANTS.PRE_ROUND_COUNTDOWN_TICKS; // 150 = 5s
    const reading = countdownReading('countdown', 3, phaseEndTick, tick);
    expect(reading).not.toBeNull();
    expect(formatCountdownMessage(reading!)).toBe('Round 3 starts in 5...');
  });

  it('counts down to 1 near the end of the countdown', () => {
    const reading = countdownReading('countdown', 1, 30, 5); // 25 ticks left = 0.83s -> ceil 1
    expect(formatCountdownMessage(reading!)).toBe('Round 1 starts in 1...');
  });
});

describe('roundTimerSecondsLeft / formatRoundTimer', () => {
  it('is null outside status "active"', () => {
    expect(roundTimerSecondsLeft('countdown', 1800, 0)).toBeNull();
    expect(roundTimerSecondsLeft('roundBreak', 1800, 0)).toBeNull();
  });

  it('derives the full 60s round timer from ROUND_DURATION_TICKS', () => {
    const secondsLeft = roundTimerSecondsLeft('active', SIM_CONSTANTS.ROUND_DURATION_TICKS, 0);
    expect(secondsLeft).toBe(60);
    expect(formatRoundTimer(secondsLeft!)).toBe('1:00');
  });

  it('formats sub-minute remaining time as 0:ss', () => {
    expect(formatRoundTimer(5)).toBe('0:05');
    expect(formatRoundTimer(0)).toBe('0:00');
  });

  it('formats multi-minute remaining time as m:ss (defensive, even though rounds are 60s)', () => {
    expect(formatRoundTimer(125)).toBe('2:05');
  });

  it('never renders negative time', () => {
    expect(formatRoundTimer(-5)).toBe('0:00');
  });
});

describe('matchScoreReading / formatMatchScore', () => {
  it('formats "7 — 5" exactly per the task brief example', () => {
    const reading = matchScoreReading({ p1: 7, p2: 5 }, 'p1', 'p2');
    // Bound to the constant, not a hardcoded 12: the match length is a
    // deliberate tunable (RUNNING.md documents dropping it for stage demos),
    // so hardcoding it here made a legitimate product change look like a
    // regression. What this test actually cares about is the FORMATTING.
    expect(reading.winsToWin).toBe(SIM_CONSTANTS.ROUND_WINS_TO_WIN_MATCH);
    expect(formatMatchScore(reading)).toBe('7 — 5');
  });

  it('defaults missing scores to 0', () => {
    const reading = matchScoreReading({}, 'p1', 'p2');
    expect(formatMatchScore(reading)).toBe('0 — 0');
  });

  it('handles a null opponent id (not yet seated) as 0', () => {
    const reading = matchScoreReading({ p1: 3 }, 'p1', null);
    expect(formatMatchScore(reading)).toBe('3 — 0');
  });
});

describe('formatRoundResult / formatRoundHistory', () => {
  const history: RoundResult[] = [
    { round: 1, winner: 'p1', endTick: 100 },
    { round: 2, winner: 'p2', endTick: 300 },
    { round: 3, winner: null, endTick: 500 }
  ];

  it('formats a single round result, including a draw as "Draw"', () => {
    expect(formatRoundResult(history[0]!, nameFor)).toBe('Round 1: Alice');
    expect(formatRoundResult(history[1]!, nameFor)).toBe('Round 2: Bob');
    expect(formatRoundResult(history[2]!, nameFor)).toBe('Round 3: Draw');
  });

  it('joins history with " · " exactly per the task brief example', () => {
    expect(formatRoundHistory(history, nameFor)).toBe('Round 1: Alice · Round 2: Bob · Round 3: Draw');
  });

  it('formats empty history as an empty string', () => {
    expect(formatRoundHistory([], nameFor)).toBe('');
  });
});

describe('buildScoreboardRows', () => {
  it('builds one row per player in playerOrder, marking isSelf correctly', () => {
    const rows = buildScoreboardRows(
      ['p1', 'p2'],
      'p2',
      { p1: 3, p2: 5 },
      { p1: 10, p2: 12 },
      { p1: 4, p2: 2 },
      { p1: 0.1, p2: 0.7 },
      { p1: 'Alice', p2: 'Bob' }
    );

    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual({
      playerId: 'p1',
      isSelf: false,
      username: 'Alice',
      roundWins: 3,
      kills: 10,
      deaths: 4,
      suspicion: 0.1
    });
    expect(rows[1]).toEqual({
      playerId: 'p2',
      isSelf: true,
      username: 'Bob',
      roundWins: 5,
      kills: 12,
      deaths: 2,
      suspicion: 0.7
    });
  });

  it('defaults missing per-id records to 0', () => {
    const rows = buildScoreboardRows(['p1', 'p2'], null, {}, {}, {}, {});
    for (const row of rows) {
      expect(row.roundWins).toBe(0);
      expect(row.kills).toBe(0);
      expect(row.deaths).toBe(0);
      expect(row.suspicion).toBe(0);
      expect(row.isSelf).toBe(false);
    }
  });

  it('falls back to a shortened player id when no username entry exists (spectator/bot/legacy client)', () => {
    const rows = buildScoreboardRows(['p1abcdefgh', 'p2'], null, {}, {}, {}, {}, {});
    expect(rows[0]!.username).toBe(shortenPlayerId('p1abcdefgh'));
    expect(rows[0]!.username).toBe('p1abcdef…');
    expect(rows[1]!.username).toBe('p2');
  });

  it('falls back to a shortened id even when the usernames map has a blank entry for that player', () => {
    const rows = buildScoreboardRows(['p1', 'p2'], null, {}, {}, {}, {}, { p1: '', p2: '   ' });
    expect(rows[0]!.username).toBe('p1');
    expect(rows[1]!.username).toBe('p2');
  });

  it('shortenPlayerId truncates ids over 8 chars with an ellipsis and leaves short ids unchanged', () => {
    expect(shortenPlayerId('IFJmLTbZxyz123')).toBe('IFJmLTbZ…');
    expect(shortenPlayerId('abc123')).toBe('abc123');
    expect(shortenPlayerId('12345678')).toBe('12345678');
  });

  it('SCOREBOARD_ROW_KEYS contains no health-shaped field name (hard rule: never show opponent health)', () => {
    const suspiciousPatterns = /health|hp\b/i;
    for (const key of SCOREBOARD_ROW_KEYS) {
      expect(key).not.toMatch(suspiciousPatterns);
    }
    expect([...SCOREBOARD_ROW_KEYS].sort()).toEqual(
      ['deaths', 'isSelf', 'kills', 'playerId', 'roundWins', 'suspicion', 'username'].sort()
    );
  });
});

describe('matchOverReading / formatMatchOverMessage', () => {
  it('is null outside status "matchOver"', () => {
    expect(matchOverReading('active', 'p1', { p1: 12, p2: 5 }, 'p1')).toBeNull();
  });

  it('reads a normal "reached 12" finish, self won', () => {
    const reading = matchOverReading('matchOver', 'p1', { p1: 12, p2: 5 }, 'p1');
    expect(reading).toEqual({ winnerId: 'p1', selfWon: true, reason: 'roundWins' });
    expect(formatMatchOverMessage(reading!, nameFor)).toBe('You win the match!');
  });

  it('reads a normal "reached 12" finish, self lost', () => {
    const reading = matchOverReading('matchOver', 'p2', { p1: 5, p2: 12 }, 'p1');
    expect(reading).toEqual({ winnerId: 'p2', selfWon: false, reason: 'roundWins' });
    expect(formatMatchOverMessage(reading!, nameFor)).toBe('Bob wins the match.');
  });

  it('reads a detector-flag finish (winner score below the round-wins threshold), self won', () => {
    // The opponent was flagged mid-match at 4 round wins — match ends
    // immediately, self (the un-flagged player) is declared the winner
    // despite not having reached 12.
    const reading = matchOverReading('matchOver', 'p1', { p1: 4, p2: 6 }, 'p1');
    expect(reading).toEqual({ winnerId: 'p1', selfWon: true, reason: 'flag' });
    expect(formatMatchOverMessage(reading!, nameFor)).toBe('You win — your opponent was flagged by the detector.');
  });

  it('reads a detector-flag finish, self was the one flagged (self lost)', () => {
    const reading = matchOverReading('matchOver', 'p2', { p1: 6, p2: 4 }, 'p1');
    expect(reading).toEqual({ winnerId: 'p2', selfWon: false, reason: 'flag' });
    expect(formatMatchOverMessage(reading!, nameFor)).toBe('Bob wins — you were flagged by the detector.');
  });

  it('reads a double-flag draw (matchWinner null)', () => {
    const reading = matchOverReading('matchOver', null, { p1: 4, p2: 6 }, 'p1');
    expect(reading).toEqual({ winnerId: null, selfWon: false, reason: 'draw' });
    expect(formatMatchOverMessage(reading!, nameFor)).toBe('Match ended in a draw.');
  });
});

describe('death sequence — deathFallProgress', () => {
  it('is 0 at/below 0 elapsed seconds', () => {
    expect(deathFallProgress(0)).toBe(0);
    expect(deathFallProgress(-1)).toBe(0);
  });

  it('is a linear fraction of DEATH_FALL_DURATION_SECONDS (~0.8s per the task brief)', () => {
    expect(DEATH_FALL_DURATION_SECONDS).toBe(0.8);
    expect(deathFallProgress(0.4)).toBeCloseTo(0.5, 5);
  });

  it('clamps to 1 once the fall duration has elapsed', () => {
    expect(deathFallProgress(0.8)).toBe(1);
    expect(deathFallProgress(5)).toBe(1);
  });

  it('treats non-finite input defensively as 0', () => {
    expect(deathFallProgress(Number.NaN)).toBe(0);
  });
});

describe('roundBreakReading / formatNextRoundMessage', () => {
  const history: RoundResult[] = [
    { round: 1, winner: 'p1', endTick: 100 },
    { round: 2, winner: null, endTick: 300 }
  ];

  it('is null outside status "roundBreak"', () => {
    expect(roundBreakReading('active', 300, 100, history, nameFor)).toBeNull();
  });

  it('formats "Next round in 5..." exactly per the task brief, summarizing the LAST completed round', () => {
    const phaseEndTick = 300 + SIM_CONSTANTS.POST_ROUND_BREAK_TICKS;
    const reading = roundBreakReading('roundBreak', phaseEndTick, 300, history, nameFor);
    expect(reading).not.toBeNull();
    expect(reading!.resultText).toBe('Round 2: Draw');
    expect(formatNextRoundMessage(reading!)).toBe('Next round in 5...');
  });

  it('falls back to a neutral result string if history is somehow empty', () => {
    const reading = roundBreakReading('roundBreak', 150, 0, [], nameFor);
    expect(reading!.resultText).toBe('Round complete');
  });
});

describe('autoReturnSecondsLeft / formatAutoReturnMessage (Task #24 — "Returning to menu in N...")', () => {
  it('MATCH_OVER_AUTO_RETURN_SECONDS is exactly 5, per the task brief ("spends 5 second on the victory or defeat screen")', () => {
    expect(MATCH_OVER_AUTO_RETURN_SECONDS).toBe(5);
  });

  it('reads the full duration at/below 0 elapsed seconds', () => {
    expect(autoReturnSecondsLeft(0)).toBe(5);
    expect(autoReturnSecondsLeft(-1)).toBe(5);
  });

  it('counts down as elapsed time increases, rounding UP so it reads 5…4…3…2…1…0 without skipping', () => {
    expect(autoReturnSecondsLeft(0.1)).toBe(5);
    expect(autoReturnSecondsLeft(1)).toBe(4);
    expect(autoReturnSecondsLeft(1.5)).toBe(4);
    expect(autoReturnSecondsLeft(3.2)).toBe(2);
    expect(autoReturnSecondsLeft(4.9)).toBe(1);
  });

  it('clamps to 0 once the full duration has elapsed, never goes negative', () => {
    expect(autoReturnSecondsLeft(5)).toBe(0);
    expect(autoReturnSecondsLeft(9.5)).toBe(0);
  });

  it('treats non-finite input defensively as the full duration, same defensive convention as deathFallProgress', () => {
    expect(autoReturnSecondsLeft(Number.NaN)).toBe(5);
  });

  it('formats the exact "Returning to menu in N..." copy', () => {
    expect(formatAutoReturnMessage(5)).toBe('Returning to menu in 5...');
    expect(formatAutoReturnMessage(0)).toBe('Returning to menu in 0...');
  });
});

describe('startMatchOverAutoReturnTimer (Task #24 — real timer behaviour, fake-timer tested)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('fires onAutoReturn exactly once, after MATCH_OVER_AUTO_RETURN_SECONDS', () => {
    const onAutoReturn = vi.fn();
    const onTick = vi.fn();
    startMatchOverAutoReturnTimer({ onTick, onAutoReturn });

    vi.advanceTimersByTime(MATCH_OVER_AUTO_RETURN_SECONDS * 1000 - 1);
    expect(onAutoReturn).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(onAutoReturn).toHaveBeenCalledTimes(1);

    // Time continuing to pass after the fire must not cause a second call —
    // this is a one-shot timeout, not a repeating interval.
    vi.advanceTimersByTime(MATCH_OVER_AUTO_RETURN_SECONDS * 1000);
    expect(onAutoReturn).toHaveBeenCalledTimes(1);
  });

  it('calls onTick repeatedly with increasing elapsed-seconds values while running', () => {
    const onTick = vi.fn();
    startMatchOverAutoReturnTimer({ onTick, onAutoReturn: vi.fn() });

    vi.advanceTimersByTime(1000);
    expect(onTick).toHaveBeenCalled();
    const callCount = onTick.mock.calls.length;
    expect(callCount).toBeGreaterThan(0);

    // Every recorded elapsed value must be non-negative and non-decreasing —
    // this is what the countdown text derivation (`autoReturnSecondsLeft`)
    // assumes about its input.
    const elapsedValues = onTick.mock.calls.map((call) => call[0] as number);
    for (let i = 1; i < elapsedValues.length; i += 1) {
      expect(elapsedValues[i]).toBeGreaterThanOrEqual(elapsedValues[i - 1]!);
    }
    expect(elapsedValues.every((v) => v >= 0)).toBe(true);
  });

  it('stop() clears BOTH the interval and the timeout — the load-bearing guarantee for "no stale timer fires after unmount"', () => {
    const onAutoReturn = vi.fn();
    const onTick = vi.fn();
    const stop = startMatchOverAutoReturnTimer({ onTick, onAutoReturn });

    // Simulate an early manual "Leave match" partway through the countdown.
    vi.advanceTimersByTime(2000);
    const tickCallsBeforeStop = onTick.mock.calls.length;
    stop();

    // Advance well past when onAutoReturn would otherwise have fired.
    vi.advanceTimersByTime(10_000);

    expect(onAutoReturn).not.toHaveBeenCalled();
    // No further ticks either — the interval must be dead, not just the timeout.
    expect(onTick.mock.calls.length).toBe(tickCallsBeforeStop);
  });

  it('calling stop() after onAutoReturn already fired is a safe no-op (guards against a double-invoke race)', () => {
    const onAutoReturn = vi.fn();
    const stop = startMatchOverAutoReturnTimer({ onTick: vi.fn(), onAutoReturn });

    vi.advanceTimersByTime(MATCH_OVER_AUTO_RETURN_SECONDS * 1000);
    expect(onAutoReturn).toHaveBeenCalledTimes(1);

    expect(() => stop()).not.toThrow();
    vi.advanceTimersByTime(10_000);
    expect(onAutoReturn).toHaveBeenCalledTimes(1);
  });

  it('two independently-started timers do not interfere with each other\'s stop()', () => {
    const first = vi.fn();
    const second = vi.fn();
    const stopFirst = startMatchOverAutoReturnTimer({ onTick: vi.fn(), onAutoReturn: first });
    startMatchOverAutoReturnTimer({ onTick: vi.fn(), onAutoReturn: second });

    stopFirst();
    vi.advanceTimersByTime(MATCH_OVER_AUTO_RETURN_SECONDS * 1000);

    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
  });
});
