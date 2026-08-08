import { describe, expect, it } from 'vitest';
import { openDatabase } from '../src/db.js';
import { applyMatchResult, getOrCreateRating, resolveMatchOutcome } from '../src/ranking.js';

describe('resolveMatchOutcome (§7.5 rule table)', () => {
  it('neither flagged, A scores higher => A wins', () => {
    const result = resolveMatchOutcome({ score: 10, flagged: false }, { score: 5, flagged: false });
    expect(result).toEqual({ outcomeA: 1, outcomeB: 0 });
  });

  it('neither flagged, B scores higher => B wins', () => {
    const result = resolveMatchOutcome({ score: 3, flagged: false }, { score: 8, flagged: false });
    expect(result).toEqual({ outcomeA: 0, outcomeB: 1 });
  });

  it('neither flagged, equal score => draw', () => {
    const result = resolveMatchOutcome({ score: 7, flagged: false }, { score: 7, flagged: false });
    expect(result).toEqual({ outcomeA: 0.5, outcomeB: 0.5 });
  });

  it('A flagged, B not => B wins regardless of raw score', () => {
    const result = resolveMatchOutcome({ score: 100, flagged: true }, { score: 1, flagged: false });
    expect(result).toEqual({ outcomeA: 0, outcomeB: 1 });
  });

  it('B flagged, A not => A wins regardless of raw score', () => {
    const result = resolveMatchOutcome({ score: 1, flagged: false }, { score: 100, flagged: true });
    expect(result).toEqual({ outcomeA: 1, outcomeB: 0 });
  });

  it('both flagged => double loss / draw-down (neither wins)', () => {
    const result = resolveMatchOutcome({ score: 50, flagged: true }, { score: 20, flagged: true });
    expect(result).toEqual({ outcomeA: 0, outcomeB: 0 });
  });

  it('both flagged, even with equal score, is still a double loss (not a draw)', () => {
    const result = resolveMatchOutcome({ score: 10, flagged: true }, { score: 10, flagged: true });
    expect(result).toEqual({ outcomeA: 0, outcomeB: 0 });
  });
});

describe('applyMatchResult (persistence + Glicko-2 wiring)', () => {
  it('creates provisional rating rows for new players on first match', () => {
    const db = openDatabase(':memory:');
    const before = getOrCreateRating(db, 'alice');
    expect(before.rating).toBe(1500);
    expect(before.rd).toBe(350);
    expect(before.gamesPlayed).toBe(0);
  });

  it('a win raises rating, a loss lowers it, both games_played increment', () => {
    const db = openDatabase(':memory:');
    const { ratingA, ratingB } = applyMatchResult(
      db,
      { playerId: 'winner', score: 10, flagged: false },
      { playerId: 'loser', score: 2, flagged: false }
    );
    expect(ratingA.rating).toBeGreaterThan(1500);
    expect(ratingB.rating).toBeLessThan(1500);

    const winnerRow = getOrCreateRating(db, 'winner');
    const loserRow = getOrCreateRating(db, 'loser');
    expect(winnerRow.gamesPlayed).toBe(1);
    expect(loserRow.gamesPlayed).toBe(1);
  });

  it('a flagged player loses rating even if their raw score was higher', () => {
    const db = openDatabase(':memory:');
    const { ratingA, ratingB } = applyMatchResult(
      db,
      { playerId: 'cheater', score: 999, flagged: true },
      { playerId: 'clean', score: 1, flagged: false }
    );
    expect(ratingA.rating).toBeLessThan(1500);
    expect(ratingB.rating).toBeGreaterThan(1500);
  });

  it('both flagged: both ratings drop (double loss)', () => {
    const db = openDatabase(':memory:');
    const { ratingA, ratingB } = applyMatchResult(
      db,
      { playerId: 'a', score: 5, flagged: true },
      { playerId: 'b', score: 5, flagged: true }
    );
    expect(ratingA.rating).toBeLessThan(1500);
    expect(ratingB.rating).toBeLessThan(1500);
  });

  it('RD shrinks after a rated match (more games => more certainty)', () => {
    const db = openDatabase(':memory:');
    const { ratingA } = applyMatchResult(
      db,
      { playerId: 'a', score: 5, flagged: false },
      { playerId: 'b', score: 3, flagged: false }
    );
    expect(ratingA.rd).toBeLessThan(350);
  });
});
