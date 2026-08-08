/**
 * Regression tests for `reportMatchResult` — the shared "a match finished"
 * pipeline used by BOTH the live realtime server (§4: `ArenaRoom` reports,
 * the API owns the DB) and the async ladder (§7.5).
 *
 * The bug these guard against: `submitCheat` auto-registered players but this
 * path did not, so a live 1v1 between two players who had never submitted a
 * cheat failed the `matches -> players` foreign key and 500'd. Live matches
 * would silently never update ratings — the ranking pipeline looked wired but
 * was dead for exactly the case §7 cares about most.
 */

import { describe, expect, it } from 'vitest';
import { openDatabase } from '../src/db.js';
import { reportMatchResult } from '../src/matches.js';
import { getOrCreateRating } from '../src/ranking.js';

function baseResult(overrides: Record<string, unknown> = {}) {
  return {
    matchId: 'match-regression-1',
    playerAId: 'never-seen-a',
    playerBId: 'never-seen-b',
    cheatAId: null,
    cheatBId: null,
    scoreA: 3,
    scoreB: 1,
    flaggedA: false,
    flaggedB: false,
    suspicionA: 0.1,
    suspicionB: 0.2,
    detectorVersion: 'v1',
    // These tests model the live realtime-server path (§4) — the case the
    // auto-registration bug actually broke.
    source: 'live' as const,
    ...overrides
  };
}

describe('reportMatchResult — player auto-registration', () => {
  it('reports a match for two players who never submitted a cheat, without an FK failure', () => {
    const db = openDatabase(':memory:');

    expect(() => reportMatchResult(db, baseResult())).not.toThrow();

    const players = db
      .prepare('SELECT id FROM players ORDER BY id')
      .all() as ReadonlyArray<{ id: string }>;
    expect(players.map((p) => p.id)).toEqual(['never-seen-a', 'never-seen-b']);
  });

  it('persists the match row with its detector_version (§7.5 season comparability)', () => {
    const db = openDatabase(':memory:');
    reportMatchResult(db, baseResult());

    const row = db
      .prepare('SELECT detector_version, score_a, score_b FROM matches WHERE id = ?')
      .get('match-regression-1') as { detector_version: string; score_a: number; score_b: number };

    expect(row.detector_version).toBe('v1');
    expect(row.score_a).toBe(3);
    expect(row.score_b).toBe(1);
  });

  it('applies the rating update — the winner ends above the loser', () => {
    const db = openDatabase(':memory:');
    reportMatchResult(db, baseResult());

    const winner = getOrCreateRating(db, 'never-seen-a');
    const loser = getOrCreateRating(db, 'never-seen-b');

    expect(winner.rating).toBeGreaterThan(loser.rating);
    expect(winner.gamesPlayed).toBe(1);
    expect(loser.gamesPlayed).toBe(1);
  });

  it('is idempotent about registration — a second match for the same players does not duplicate rows', () => {
    const db = openDatabase(':memory:');
    reportMatchResult(db, baseResult());
    reportMatchResult(db, baseResult({ matchId: 'match-regression-2' }));

    const count = db.prepare('SELECT COUNT(*) AS n FROM players').get() as { n: number };
    expect(count.n).toBe(2);
  });

  it('treats a flagged player as a loss regardless of score (§7.5 hard rule)', () => {
    const db = openDatabase(':memory:');
    // A outscores B but is flagged — B must come out ahead.
    reportMatchResult(
      db,
      baseResult({ matchId: 'match-flagged', scoreA: 9, scoreB: 0, flaggedA: true })
    );

    const flagged = getOrCreateRating(db, 'never-seen-a');
    const clean = getOrCreateRating(db, 'never-seen-b');

    expect(clean.rating).toBeGreaterThan(flagged.rating);
  });
});
