import { describe, expect, it } from 'vitest';
import { openDatabase } from '../src/db.js';
import { getCheat, listActiveCheats, listCheatsForPlayer, submitCheat } from '../src/submissions.js';

describe('submissions (store/fetch cheats)', () => {
  it('stores a cheat and auto-registers the player', () => {
    const db = openDatabase(':memory:');
    const record = submitCheat(db, 'alice', 'my-cheat', 'export default { name: "x" };');
    expect(record.playerId).toBe('alice');
    expect(record.name).toBe('my-cheat');
    expect(record.isActive).toBe(true);

    const player = db.prepare('SELECT id FROM players WHERE id = ?').get('alice');
    expect(player).toBeTruthy();
  });

  it('fetches a cheat by id', () => {
    const db = openDatabase(':memory:');
    const record = submitCheat(db, 'alice', 'my-cheat', 'source-code-here');
    const fetched = getCheat(db, record.id);
    expect(fetched?.source).toBe('source-code-here');
  });

  it('returns null for an unknown cheat id', () => {
    const db = openDatabase(':memory:');
    expect(getCheat(db, 'does-not-exist')).toBeNull();
  });

  it('lists cheats for a player, most recent first', async () => {
    const db = openDatabase(':memory:');
    submitCheat(db, 'alice', 'first', 'source-1');
    await new Promise((resolve) => setTimeout(resolve, 5));
    submitCheat(db, 'alice', 'second', 'source-2');
    const list = listCheatsForPlayer(db, 'alice');
    expect(list).toHaveLength(2);
    expect(list[0]?.name).toBe('second');
  });

  it('lists only active cheats across all players', () => {
    const db = openDatabase(':memory:');
    submitCheat(db, 'alice', 'a1', 'src');
    submitCheat(db, 'bob', 'b1', 'src');
    const active = listActiveCheats(db);
    expect(active.map((c) => c.playerId).sort()).toEqual(['alice', 'bob']);
  });

  it('preserves cheat source verbatim, including SQL-shaped strings, without corrupting persistence', () => {
    const db = openDatabase(':memory:');
    const malicious = "'; DROP TABLE cheats; --";
    const record = submitCheat(db, 'attacker', 'evil', malicious);
    const fetched = getCheat(db, record.id);
    expect(fetched?.source).toBe(malicious);
    // Table must still exist and be queryable.
    const count = db.prepare('SELECT COUNT(*) as c FROM cheats').get() as { c: number };
    expect(count.c).toBe(1);
  });
});
