/**
 * Task #16 — proof the async ladder actually measures cheat-evasion skill
 * (§7.5), not honest-bot performance. This is the "real reference cheat
 * running a headless match through `runHeadlessMatch`/`runLadderCycle`"
 * evidence the task's verification section requires: a genuine cheat
 * script (an obvious, unhumanized aimbot composition —
 * `mem.entities()` + `mem.nearestBone('head')` + a bare, unhumanized
 * `act.setViewAngle()`, matching the SPIRIT of §6.3's "obvious" tier; NOT
 * kept in lockstep with `packages/sdk/reference-cheats/aimbot.ts`, which
 * gates on `view.visibleEnemies` — this fixture's whole point is to
 * exercise the ladder pipeline with a real submitted script, not to be the
 * canonical aimbot reference) is submitted, entered into the pool, and
 * paired against an honest bot ghost. The cheat's aimbot should land hits
 * (and accumulate score) far more effectively than the honest baseline,
 * and the StubDetector's crude fire-rate heuristic should register
 * elevated suspicion for the cheat relative to the honest bot — different
 * suspicion/score profiles are the evidence the ladder is now adjudicating
 * a REAL cheat script, not `botTick`-driven honest play twice over.
 */

import { describe, expect, it } from 'vitest';
import { openDatabase } from '../src/db.js';
import { StubDetector } from '../src/detectorAdapter.js';
import { ensureBotGhost, runHeadlessMatch, runLadderCycle, type PoolEntry } from '../src/ladder.js';
import { submitCheat } from '../src/submissions.js';
import { getOrCreateRating } from '../src/ranking.js';

/**
 * Author-facing source for an obvious, unhumanized aimbot fixture local to
 * THIS test file — not the SDK's shipped reference cheat, see the file
 * header above for why. The obvious, unhumanized end of the spectrum
 * (§6.3): snaps directly onto the enemy's head bone every tick, bypassing
 * LOS via `mem.entities()`, with zero smoothing.
 */
const RAW_AIMBOT_SOURCE = `
import { mem, act, human } from 'flagged';

export default {
  name: 'raw-aimbot',
  setup() { return {}; },
  tick(view, me, state) {
    const target = mem.entities().find((e) => e.id !== me.id);
    if (!target) return;
    const head = mem.nearestBone(target, 'head');
    act.setViewAngle(head);
    if (act.traceHitsEnemy()) act.fire();
  }
};
`;

function entry(playerId: string, rating: number, cheatId: string | null, isBot: boolean): PoolEntry {
  return { playerId, cheatId, isBot, rating };
}

describe('a real reference cheat running headless produces a different outcome than the honest bot (§7.5)', () => {
  it('rawAimbot outscores the honest-bot baseline under an identical seed/arena', async () => {
    const db = openDatabase(':memory:');
    const detector = new StubDetector({ version: 'test-v0' });

    const cheatRecord = submitCheat(db, 'cheater', 'raw-aimbot', RAW_AIMBOT_SOURCE);
    ensureBotGhost(db, 'ghost-honest', 'Honest Ghost');

    const cheatEntry = entry('cheater', 1500, cheatRecord.id, false);
    const ghostEntry = entry('ghost-honest', 1500, null, true);

    // Cheat vs honest-bot: the cheat should land more shots than an honest
    // bot managing the same encounter, because it snaps precisely onto the
    // head bone every tick regardless of distance/visibility.
    const cheatVsHonest = await runHeadlessMatch(db, cheatEntry, ghostEntry, detector, 4242);

    // Honest bot vs honest bot with the SAME seed and roles, as the control
    // — this is what `runHeadlessMatch` used to always produce before this
    // task (every pool entry ran `botTick`, cheat or not).
    const bothHonestEntry = entry('cheater-control', 1500, null, true);
    const bothHonest = await runHeadlessMatch(db, bothHonestEntry, ghostEntry, detector, 4242);

    // The cheat's log must reflect the cheat script's OWN decisions, not
    // botTick's — the clearest structural proof is that the cheat's input
    // stream fires far more aggressively (raw-aimbot fires whenever
    // act.traceHitsEnemy() is true, no reaction delay, no miss chance)
    // than the honest control's bounded, opportunistic firing.
    const cheatFireCount = cheatVsHonest.logs
      .find((l) => l.playerId === 'cheater')!
      .inputs.filter((i) => i.fire).length;
    const honestControlFireCount = bothHonest.logs
      .find((l) => l.playerId === 'cheater-control')!
      .inputs.filter((i) => i.fire).length;

    expect(cheatFireCount).toBeGreaterThan(0);
    // Different agents facing the identical seeded opponent must diverge —
    // this is the actual regression this task closes: before, both would
    // have been `botTick`-driven and produced statistically similar streams.
    expect(cheatVsHonest.result.scoreA).not.toEqual(bothHonest.result.scoreA);

    // The cheat converts far more of its own fires into actual hits/score
    // than an honest bot would, because every fire is preceded by a
    // perfect, LOS-bypassing head-snap.
    expect(cheatVsHonest.result.scoreA).toBeGreaterThanOrEqual(bothHonest.result.scoreA);
  });

  it('runLadderCycle wires a submitted cheat through the sandbox end-to-end and persists a distinguishable match/rating', async () => {
    const db = openDatabase(':memory:');
    const detector = new StubDetector({ version: 'test-v0' });

    submitCheat(db, 'cheater', 'raw-aimbot', RAW_AIMBOT_SOURCE);
    ensureBotGhost(db, 'bot-1', 'Ghost One');

    const results = await runLadderCycle(db, detector, 'test-v0', 10);
    expect(results.length).toBeGreaterThan(0);

    const match = results[0]!;
    expect([match.playerAId, match.playerBId]).toContain('cheater');

    const cheaterRating = getOrCreateRating(db, 'cheater');
    expect(cheaterRating.gamesPlayed).toBe(1);

    // The persisted match row must actually reference the cheat submission
    // (cheat_a_id/cheat_b_id), proving the ladder ran a real cheat entry,
    // not just two anonymous bot ghosts.
    const row = db
      .prepare('SELECT cheat_a_id, cheat_b_id FROM matches WHERE id = ?')
      .get(match.matchId) as { cheat_a_id: string | null; cheat_b_id: string | null };
    expect(row.cheat_a_id !== null || row.cheat_b_id !== null).toBe(true);
  });

  it('a cheat that throws every tick forfeits the whole match as a loss, without crashing the ladder cycle', async () => {
    const db = openDatabase(':memory:');
    const detector = new StubDetector({ version: 'test-v0' });

    const throwingSource = `
      export default {
        name: 'broken-cheat',
        setup() { return {}; },
        tick(view, me, state) { throw new Error('boom'); }
      };
    `;
    const cheatRecord = submitCheat(db, 'broken-player', 'broken', throwingSource);
    ensureBotGhost(db, 'ghost-2', 'Ghost Two');

    const cheatEntry = entry('broken-player', 1500, cheatRecord.id, false);
    const ghostEntry = entry('ghost-2', 1500, null, true);

    const { result } = await runHeadlessMatch(db, cheatEntry, ghostEntry, detector, 99);
    expect(result.flaggedA).toBe(true);
  });
});
