import { describe, expect, it } from 'vitest';
import { openDatabase } from '../src/db.js';
import { applyMatchResult, getOrCreateRating } from '../src/ranking.js';
import { getLeaderboard, getPlayerRow } from '../src/leaderboard.js';

function seedPlayer(db: ReturnType<typeof openDatabase>, id: string, name: string): void {
  db.prepare('INSERT OR IGNORE INTO players (id, display_name, is_bot) VALUES (?, ?, 0)').run(id, name);
}

describe('leaderboard queries (§7.5)', () => {
  it('ranks players by rating descending', () => {
    const db = openDatabase(':memory:');
    seedPlayer(db, 'alice', 'Alice');
    seedPlayer(db, 'bob', 'Bob');
    applyMatchResult(
      db,
      { playerId: 'alice', score: 10, flagged: false },
      { playerId: 'bob', score: 1, flagged: false }
    );

    const rows = getLeaderboard(db, 50, 0);
    expect(rows[0]?.playerId).toBe('alice');
    expect(rows[0]?.rank).toBe(1);
    expect(rows[1]?.playerId).toBe('bob');
    expect(rows[1]?.rank).toBe(2);
  });

  it('marks a brand-new player as provisional (high RD)', () => {
    const db = openDatabase(':memory:');
    seedPlayer(db, 'newbie', 'Newbie');
    applyMatchResult(
      db,
      { playerId: 'newbie', score: 1, flagged: false },
      { playerId: 'opponent', score: 0, flagged: false }
    );
    const row = getPlayerRow(db, 'newbie');
    expect(row?.isProvisional).toBe(true);
  });

  it('computes win-rate from win/loss/draw records', () => {
    const db = openDatabase(':memory:');
    seedPlayer(db, 'alice', 'Alice');
    seedPlayer(db, 'bob', 'Bob');
    seedPlayer(db, 'carol', 'Carol');
    applyMatchResult(
      db,
      { playerId: 'alice', score: 10, flagged: false },
      { playerId: 'bob', score: 1, flagged: false }
    );
    applyMatchResult(
      db,
      { playerId: 'alice', score: 1, flagged: false },
      { playerId: 'carol', score: 10, flagged: false }
    );
    // `applyMatchResult` (ranking.ts) only updates Glicko-2 ratings — win/
    // loss/draw stats for the leaderboard are read from the `matches`
    // table, which `ladder.ts`/live-match reporting populate separately.
    // Insert the corresponding match rows here to exercise that read path.
    db.prepare(
      `INSERT INTO matches
        (id, player_a_id, player_b_id, score_a, score_b, flagged_a, flagged_b,
         suspicion_a, suspicion_b, outcome_a, outcome_b, detector_version, source)
       VALUES ('m1','alice','bob', 10, 1, 0, 0, 0, 0, 1, 0, 'v1', 'ladder')`
    ).run();
    db.prepare(
      `INSERT INTO matches
        (id, player_a_id, player_b_id, score_a, score_b, flagged_a, flagged_b,
         suspicion_a, suspicion_b, outcome_a, outcome_b, detector_version, source)
       VALUES ('m2','alice','carol', 1, 10, 0, 0, 0, 0, 0, 1, 'v1', 'ladder')`
    ).run();

    const row = getPlayerRow(db, 'alice');
    expect(row?.wins).toBe(1);
    expect(row?.losses).toBe(1);
    expect(row?.winRate).toBeCloseTo(0.5);
  });

  it('reports the most recent detector version a player survived (un-flagged) under', () => {
    const db = openDatabase(':memory:');
    seedPlayer(db, 'alice', 'Alice');
    seedPlayer(db, 'bob', 'Bob');
    getOrCreateRating(db, 'alice');

    const db2 = db;
    db2
      .prepare(
        `INSERT INTO matches
          (id, player_a_id, player_b_id, score_a, score_b, flagged_a, flagged_b,
           suspicion_a, suspicion_b, outcome_a, outcome_b, detector_version, source)
         VALUES ('m1','alice','bob', 5, 1, 0, 0, 0.1, 0.1, 1, 0, 'v1', 'ladder')`
      )
      .run();
    db2
      .prepare(
        `INSERT INTO matches
          (id, player_a_id, player_b_id, score_a, score_b, flagged_a, flagged_b,
           suspicion_a, suspicion_b, outcome_a, outcome_b, detector_version, source)
         VALUES ('m2','alice','bob', 5, 1, 1, 0, 0.9, 0.1, 0, 1, 'v2', 'ladder')`
      )
      .run();

    const row = getPlayerRow(db, 'alice');
    // Most recent match (v2) flagged alice, so their surviving version is v1.
    expect(row?.survivesDetectorVersion).toBe('v1');
  });

  it('a player who has never survived returns null for survivesDetectorVersion', () => {
    const db = openDatabase(':memory:');
    seedPlayer(db, 'alice', 'Alice');
    seedPlayer(db, 'bob', 'Bob');
    getOrCreateRating(db, 'alice');
    db.prepare(
      `INSERT INTO matches
        (id, player_a_id, player_b_id, score_a, score_b, flagged_a, flagged_b,
         suspicion_a, suspicion_b, outcome_a, outcome_b, detector_version, source)
       VALUES ('m1','alice','bob', 5, 1, 1, 0, 0.9, 0.1, 0, 1, 'v1', 'ladder')`
    ).run();
    const row = getPlayerRow(db, 'alice');
    expect(row?.survivesDetectorVersion).toBeNull();
  });

  it('returns null for an unknown player', () => {
    const db = openDatabase(':memory:');
    expect(getPlayerRow(db, 'ghost-who-never-played')).toBeNull();
  });
});
