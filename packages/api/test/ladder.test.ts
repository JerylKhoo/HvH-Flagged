import { describe, expect, it } from 'vitest';
import { openDatabase } from '../src/db.js';
import { StubDetector } from '../src/detectorAdapter.js';
import {
  buildPool,
  ensureBotGhost,
  pairByNearestRating,
  runHeadlessMatch,
  runLadderCycle,
  type PoolEntry
} from '../src/ladder.js';
import { submitCheat } from '../src/submissions.js';
import { getOrCreateRating } from '../src/ranking.js';

function entry(playerId: string, rating: number, isBot = false): PoolEntry {
  return { playerId, cheatId: isBot ? null : `${playerId}-cheat`, isBot, rating };
}

describe('pairByNearestRating (§7.5)', () => {
  it('pairs adjacent-by-rating entries together', () => {
    const pool = [entry('a', 1000), entry('b', 1500), entry('c', 1050), entry('d', 1490)];
    const pairs = pairByNearestRating(pool);
    // Sorted by rating: a(1000), c(1050), d(1490), b(1500)
    // Nearest pairing: (a,c) delta 50, (d,b) delta 10 -- greedy nearest-neighbor.
    const ids = pairs.map(([x, y]) => [x.playerId, y.playerId].sort());
    expect(ids).toContainEqual(['a', 'c']);
    expect(ids).toContainEqual(['b', 'd']);
  });

  it('drops an odd one out rather than pairing a player against themselves', () => {
    const pool = [entry('a', 1000), entry('b', 1100), entry('c', 1200)];
    const pairs = pairByNearestRating(pool);
    expect(pairs.length).toBe(1);
    for (const [x, y] of pairs) {
      expect(x.playerId).not.toBe(y.playerId);
    }
  });

  it('returns no pairs for an empty or single-entry pool', () => {
    expect(pairByNearestRating([])).toEqual([]);
    expect(pairByNearestRating([entry('solo', 1500)])).toEqual([]);
  });

  it('never pairs the same playerId with itself even if rating is identical', () => {
    const pool = [entry('x', 1500), entry('x', 1500)];
    // Same id twice is a degenerate case (shouldn't occur from buildPool),
    // but the pairing function must not produce a self-pair regardless.
    const pairs = pairByNearestRating(pool);
    for (const [a, b] of pairs) {
      expect(a).not.toBe(b);
    }
  });
});

describe('buildPool', () => {
  it('includes players with active cheats and registered bot ghosts', () => {
    const db = openDatabase(':memory:');
    submitCheat(db, 'alice', 'aimbot-v1', 'export default { name: "x", setup(){}, tick(){} }');
    ensureBotGhost(db, 'bot-1', 'Ghost One');

    const pool = buildPool(db);
    const ids = pool.map((p) => p.playerId).sort();
    expect(ids).toEqual(['alice', 'bot-1']);

    const alice = pool.find((p) => p.playerId === 'alice');
    expect(alice?.isBot).toBe(false);
    expect(alice?.cheatId).toBeTruthy();

    const bot = pool.find((p) => p.playerId === 'bot-1');
    expect(bot?.isBot).toBe(true);
  });
});

describe('runHeadlessMatch (headless tick() execution + detector adjudication)', () => {
  it('runs a full deterministic match and returns a result with logs for both players', async () => {
    const db = openDatabase(':memory:');
    const detector = new StubDetector({ version: 'test-v0' });
    const a = entry('ghost-a', 1500, true);
    const b = entry('ghost-b', 1500, true);

    const { result, logs } = await runHeadlessMatch(db, a, b, detector, 42);

    expect(result.playerAId).toBe('ghost-a');
    expect(result.playerBId).toBe('ghost-b');
    expect(typeof result.scoreA).toBe('number');
    expect(typeof result.scoreB).toBe('number');
    expect(typeof result.flaggedA).toBe('boolean');
    expect(typeof result.flaggedB).toBe('boolean');
    expect(logs).toHaveLength(2);
    expect(logs[0]?.inputs.length).toBeGreaterThan(0);
  });

  it('is deterministic: same seed and same pairing produce the same score', async () => {
    const db = openDatabase(':memory:');
    const detector = new StubDetector({ version: 'test-v0' });
    const a = entry('ghost-a', 1500, true);
    const b = entry('ghost-b', 1500, true);

    const run1 = await runHeadlessMatch(db, a, b, detector, 777);
    const run2 = await runHeadlessMatch(db, a, b, detector, 777);

    expect(run1.result.scoreA).toBe(run2.result.scoreA);
    expect(run1.result.scoreB).toBe(run2.result.scoreB);
  });
});

describe('runLadderCycle (end-to-end: pool -> pairing -> match -> ratings persisted)', () => {
  it('updates ratings and records matches after running a cycle', async () => {
    const db = openDatabase(':memory:');
    const detector = new StubDetector({ version: 'test-v0' });
    submitCheat(db, 'alice', 'aimbot-v1', 'export default { name: "x", setup(){}, tick(){} }');
    ensureBotGhost(db, 'bot-1', 'Ghost One');

    const results = await runLadderCycle(db, detector, 'test-v0', 10);
    expect(results.length).toBeGreaterThan(0);

    const matchCount = db.prepare('SELECT COUNT(*) as c FROM matches').get() as { c: number };
    expect(matchCount.c).toBe(results.length);

    const aliceRating = getOrCreateRating(db, 'alice');
    expect(aliceRating.gamesPlayed).toBe(1);
  });

  it('respects maxMatches bound', async () => {
    const db = openDatabase(':memory:');
    const detector = new StubDetector({ version: 'test-v0' });
    for (let i = 0; i < 6; i++) {
      submitCheat(db, `player-${i}`, 'cheat', 'export default { name: "x", setup(){}, tick(){} }');
    }
    const results = await runLadderCycle(db, detector, 'test-v0', 1);
    expect(results.length).toBeLessThanOrEqual(1);
  });
});
