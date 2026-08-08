import { describe, expect, it } from 'vitest';
import {
  formatDeviation,
  formatRating,
  formatSurvives,
  formatWinRate,
  gamesDecided,
  provisionalExplanation,
  provisionalLabel,
  survivesCurrentSeason,
  type LeaderboardRow
} from './leaderboardLogic.js';

function makeRow(overrides: Partial<LeaderboardRow> = {}): LeaderboardRow {
  return {
    rank: 1,
    playerId: 'p1',
    displayName: 'Player One',
    rating: 1500,
    rd: 350,
    gamesPlayed: 0,
    wins: 0,
    losses: 0,
    draws: 0,
    winRate: 0,
    isProvisional: true,
    survivesDetectorVersion: null,
    ...overrides
  };
}

describe('formatRating', () => {
  it('rounds to the nearest whole number', () => {
    expect(formatRating(1523.7)).toBe('1524');
    expect(formatRating(1500)).toBe('1500');
  });
});

describe('formatDeviation', () => {
  it('formats with a leading plus-minus sign', () => {
    expect(formatDeviation(350)).toBe('±350');
    expect(formatDeviation(45.4)).toBe('±45');
  });
});

describe('formatWinRate', () => {
  it('renders an em-dash when no games have been decided', () => {
    expect(formatWinRate(0, 0)).toBe('—');
  });

  it('renders a whole-number percentage when games are decided', () => {
    expect(formatWinRate(0.5, 4)).toBe('50%');
    expect(formatWinRate(1, 3)).toBe('100%');
    expect(formatWinRate(0.333, 3)).toBe('33%');
  });

  it('never claims a rate from zero decided games even if winRate is nonzero (defensive)', () => {
    expect(formatWinRate(0.75, 0)).toBe('—');
  });
});

describe('gamesDecided', () => {
  it('sums wins, losses, and draws', () => {
    expect(gamesDecided(makeRow({ wins: 3, losses: 2, draws: 1 }))).toBe(6);
    expect(gamesDecided(makeRow())).toBe(0);
  });
});

describe('formatSurvives — the FLAGGED-specific column (§7.5)', () => {
  it('shows the detector version when the player has a surviving match', () => {
    expect(formatSurvives('v3')).toBe('v3');
  });

  it('renders a real, non-blank status when every match flagged the player', () => {
    const result = formatSurvives(null);
    expect(result).not.toBe('');
    expect(result.toLowerCase()).toContain('flagged');
  });
});

describe('survivesCurrentSeason', () => {
  it('true when the survived version matches the live season', () => {
    expect(survivesCurrentSeason(makeRow({ survivesDetectorVersion: 'v3' }), 'v3')).toBe(true);
  });

  it('false when the survived version predates the live season', () => {
    expect(survivesCurrentSeason(makeRow({ survivesDetectorVersion: 'v2' }), 'v3')).toBe(false);
  });

  it('false when the player has never survived any version', () => {
    expect(survivesCurrentSeason(makeRow({ survivesDetectorVersion: null }), 'v3')).toBe(false);
  });
});

describe('provisional labeling — honest uncertainty (§7.5)', () => {
  it('provisionalLabel is a non-empty, stable string', () => {
    expect(provisionalLabel().length).toBeGreaterThan(0);
  });

  it('provisionalExplanation surfaces the actual RD number, not just a generic badge', () => {
    const explanation = provisionalExplanation(makeRow({ rd: 280 }));
    expect(explanation).toContain('280');
  });
});
