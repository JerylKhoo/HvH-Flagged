import { describe, expect, it } from 'vitest';
import { SIM_CONSTANTS, type PlayerInput, type PlayerView, type WorldState } from '@flagged/sim';
import { createActApi, type ActDrafts, type RecoilDraft } from '../src/act.js';
import { createHumanApi } from '../src/human.js';
import { createMemApi } from '../src/mem.js';
import { aimbot, spinbot, triggerbot, wallhack } from '../reference-cheats/index.js';
import { makePlayer, makeWorld } from './fixtures.js';

/**
 * Reference cheats are exercised here exactly as `CheatWorker.ts` runs a
 * real script: `tick(view, me, state)` where `state` is the FULL
 * authoritative `WorldState` (CheatScript's ratified signature, §6/
 * `src/types.ts`) — NOT `setup()`'s return value. A script that wants
 * scratch state across ticks captures it in its own closure (see
 * `triggerbot.ts`'s `reactionKey`), so `setup()` only needs to be called
 * once per script to satisfy its documented "called once when loaded"
 * contract.
 *
 * Each `describe` block below asserts the script does what its NAME says,
 * per the user's exact definitions:
 *   - wallhack: pure reads, calls NO act.* function at all.
 *   - aimbot: locks on ONLY when the target is genuinely visible (honest
 *     LOS gate), never through a wall.
 *   - triggerbot: fires ONLY when the crosshair trace truly resolves onto
 *     the enemy.
 *   - spinbot: changes the TRANSMITTED yaw in a full sweeping rotation.
 */

/** Build the honest, LOS-gated `PlayerView` a Worker host would hand a script this tick. */
function viewFor(state: WorldState, selfId: string, opts: { readonly enemyVisible: boolean }): PlayerView {
  const self = state.players[selfId]!;
  const enemyId = state.playerOrder.find((id) => id !== selfId)!;
  const enemy = state.players[enemyId]!;
  return {
    tick: state.tick,
    self,
    visibleEnemies: opts.enemyVisible
      ? [{ id: enemy.id, pos: enemy.pos, yaw: enemy.yaw, pitch: enemy.pitch, health: enemy.health, weapon: enemy.weapon }]
      : [],
    map: state.map,
    status: state.status,
    scores: state.scores
  };
}

/** Build an `ActDrafts` bound to plain local variables, returning accessors so tests can read the result back out. */
function makeDrafts(initialInput: PlayerInput): { drafts: ActDrafts; getInput: () => PlayerInput; getRecoil: () => RecoilDraft } {
  let input = initialInput;
  let recoil: RecoilDraft = { amount: 0 };
  return {
    drafts: {
      getInput: () => input,
      setInput: (next) => {
        input = next;
      },
      getRecoilComp: () => recoil,
      setRecoilComp: (next) => {
        recoil = next;
      }
    },
    getInput: () => input,
    getRecoil: () => recoil
  };
}

function enemyCapsuleOf(state: WorldState, selfId: string) {
  return () => {
    const enemyId = state.playerOrder.find((id) => id !== selfId);
    const enemy = enemyId ? state.players[enemyId] : undefined;
    return enemy
      ? { base: enemy.pos, height: SIM_CONSTANTS.PLAYER_CAPSULE_HEIGHT, radius: SIM_CONSTANTS.PLAYER_CAPSULE_RADIUS }
      : null;
  };
}

function assertSaneInput(input: PlayerInput): void {
  expect(Number.isFinite(input.yaw)).toBe(true);
  expect(Number.isFinite(input.pitch)).toBe(true);
  expect(input.yaw).toBeGreaterThan(-Math.PI - 1e-6);
  expect(input.yaw).toBeLessThanOrEqual(Math.PI + 1e-6);
  expect(Math.abs(input.pitch)).toBeLessThanOrEqual(SIM_CONSTANTS.PITCH_LIMIT_RAD + 1e-6);
  expect(typeof input.fire).toBe('boolean');
}

// ---------------------------------------------------------------------------
// wallhack — pure reads, zero act.* calls
// ---------------------------------------------------------------------------

describe('wallhack — pure reads, touches no act.* at all', () => {
  it('calls mem.entities() but never mutates the outgoing input', () => {
    const state = makeWorld({
      players: { p1: makePlayer('p1', { x: 0, y: 0, z: 0 }), p2: makePlayer('p2', { x: 5, y: 0, z: 0 }) }
    });
    const initialInput: PlayerInput = { tick: 1, move: { x: 0.3, z: -0.1 }, yaw: 0.42, pitch: -0.1, fire: false };
    const { drafts, getInput } = makeDrafts(initialInput);
    const mem = createMemApi(state, 'p1');
    const script = wallhack(mem);

    script.setup();
    script.tick(viewFor(state, 'p1', { enemyVisible: false }), state.players.p1!, state);

    // The organic input must pass through byte-for-byte unchanged — a
    // wallhack that touched act.* at all would no longer be a pure read.
    expect(getInput()).toEqual(initialInput);
  });

  it('the factory does not even accept an ActApi argument — a structural (type-level) guarantee, not just a runtime one', () => {
    // wallhack's factory signature is `wallhack(mem: MemApi): CheatScript` —
    // there is no `act` parameter to smuggle a write through at all. This
    // assertion documents that structural fact; the runtime proof that no
    // outgoing input mutation happens is the "leaves organic input
    // untouched" test above and the length check below.
    expect(wallhack.length).toBe(1);
  });

  it('reads true entity state regardless of line of sight (the actual wallhack behavior)', () => {
    const state = makeWorld({
      players: { p1: makePlayer('p1', { x: 0, y: 0, z: 0 }), p2: makePlayer('p2', { x: 5, y: 0, z: 0 }) }
    });
    let observedEntityCount = -1;
    const mem = createMemApi(state, 'p1');
    const spyMem: typeof mem = {
      ...mem,
      entities: () => {
        const result = mem.entities();
        observedEntityCount = result.length;
        return result;
      }
    };

    const script = wallhack(spyMem);
    script.setup();
    // Enemy NOT honestly visible — a wallhack must still read them.
    script.tick(viewFor(state, 'p1', { enemyVisible: false }), state.players.p1!, state);

    expect(observedEntityCount).toBe(2); // both players, occluded or not
  });
});

// ---------------------------------------------------------------------------
// aimbot — locks on ONLY when the target is genuinely visible
// ---------------------------------------------------------------------------

describe('aimbot — locks on only when the enemy is honestly visible', () => {
  it('snaps yaw/pitch toward the enemy head when the target IS in the honest view', () => {
    const state = makeWorld({
      players: { p1: makePlayer('p1', { x: 0, y: 0, z: 0 }), p2: makePlayer('p2', { x: 5, y: 0, z: 0 }) }
    });
    const { drafts, getInput } = makeDrafts({ tick: 1, move: { x: 0, z: 0 }, yaw: 0.05, pitch: -0.02, fire: false });
    const mem = createMemApi(state, 'p1');
    const act = createActApi(drafts, () => state.players.p1!.pos, () => null, () => []);
    const script = aimbot(mem, act);

    script.setup();
    script.tick(viewFor(state, 'p1', { enemyVisible: true }), state.players.p1!, state);

    const input = getInput();
    assertSaneInput(input);
    // Enemy is directly on +x from p1 -> yaw should point toward +pi/2, not the organic 0.05.
    expect(input.yaw).toBeCloseTo(Math.PI / 2, 3);
    expect(input.yaw).not.toBeCloseTo(0.05, 3);
  });

  it('does NOT target an occluded enemy — leaves organic input untouched when view.visibleEnemies is empty', () => {
    const state = makeWorld({
      players: { p1: makePlayer('p1', { x: 0, y: 0, z: 0 }), p2: makePlayer('p2', { x: 5, y: 0, z: 0 }) }
    });
    const organicInput: PlayerInput = { tick: 1, move: { x: 0, z: 0 }, yaw: 0.05, pitch: -0.02, fire: false };
    const { drafts, getInput } = makeDrafts(organicInput);
    const mem = createMemApi(state, 'p1');
    const act = createActApi(drafts, () => state.players.p1!.pos, () => null, () => []);
    const script = aimbot(mem, act);

    script.setup();
    // Enemy exists in true world state (mem.entities() would return it) but
    // is NOT in the honest view — the defining behavior under test.
    script.tick(viewFor(state, 'p1', { enemyVisible: false }), state.players.p1!, state);

    const input = getInput();
    assertSaneInput(input);
    expect(input).toEqual(organicInput); // completely untouched — no lock-through-walls
  });

  it('never calls mem.entities() to DISCOVER a target — only to enrich an already-visible one', () => {
    const state = makeWorld({
      players: { p1: makePlayer('p1', { x: 0, y: 0, z: 0 }), p2: makePlayer('p2', { x: 5, y: 0, z: 0 }) }
    });
    const { drafts } = makeDrafts({ tick: 1, move: { x: 0, z: 0 }, yaw: 0, pitch: 0, fire: false });
    const mem = createMemApi(state, 'p1');
    let entitiesCalls = 0;
    const spyMem: typeof mem = {
      ...mem,
      entities: () => {
        entitiesCalls += 1;
        return mem.entities();
      }
    };
    const act = createActApi(drafts, () => state.players.p1!.pos, () => null, () => []);
    const script = aimbot(spyMem, act);

    script.setup();
    script.tick(viewFor(state, 'p1', { enemyVisible: false }), state.players.p1!, state);

    // No visible enemy -> the script must return before ever consulting mem.entities().
    expect(entitiesCalls).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// triggerbot — fires only when the crosshair truly resolves onto a hit
// ---------------------------------------------------------------------------

describe('triggerbot — fires only when the trace truly hits', () => {
  it('eventually fires once the reaction delay elapses, when the trace resolves onto the enemy', () => {
    const state = makeWorld({
      players: {
        p1: makePlayer('p1', { x: 0, y: 0, z: 0 }, { yaw: Math.PI / 2, pitch: 0 }), // already aimed at p2
        p2: makePlayer('p2', { x: 5, y: 0, z: 0 })
      }
    });
    const { drafts, getInput } = makeDrafts({ tick: 1, move: { x: 0, z: 0 }, yaw: Math.PI / 2, pitch: 0, fire: false });
    const act = createActApi(drafts, () => state.players.p1!.pos, enemyCapsuleOf(state, 'p1'), () => state.map.walls);
    const human = createHumanApi(3);
    const script = triggerbot(act, human);
    script.setup();

    let firedAtLeastOnce = false;
    for (let i = 0; i < 30; i++) {
      drafts.setInput({ ...drafts.getInput(), fire: false });
      script.tick(viewFor(state, 'p1', { enemyVisible: true }), state.players.p1!, state);
      if (getInput().fire) {
        firedAtLeastOnce = true;
        break;
      }
    }
    expect(firedAtLeastOnce).toBe(true);
  });

  it('withholds fire before the reaction delay has elapsed, even with a resolving trace', () => {
    const state = makeWorld({
      players: {
        p1: makePlayer('p1', { x: 0, y: 0, z: 0 }, { yaw: Math.PI / 2, pitch: 0 }),
        p2: makePlayer('p2', { x: 5, y: 0, z: 0 })
      }
    });
    const { drafts, getInput } = makeDrafts({ tick: 1, move: { x: 0, z: 0 }, yaw: Math.PI / 2, pitch: 0, fire: false });
    const act = createActApi(drafts, () => state.players.p1!.pos, enemyCapsuleOf(state, 'p1'), () => state.map.walls);
    const human = createHumanApi(3);
    const script = triggerbot(act, human);

    script.setup();
    // First call: reaction delay (mean 180ms) has not elapsed yet.
    script.tick(viewFor(state, 'p1', { enemyVisible: true }), state.players.p1!, state);

    const input = getInput();
    assertSaneInput(input);
    expect(input.fire).toBe(false);
  });

  it('never fires when the current aim direction does NOT resolve onto the enemy', () => {
    const state = makeWorld({
      players: {
        p1: makePlayer('p1', { x: 0, y: 0, z: 0 }, { yaw: 0, pitch: 0 }), // facing +z, enemy is at +x
        p2: makePlayer('p2', { x: 5, y: 0, z: 0 })
      }
    });
    const { drafts, getInput } = makeDrafts({ tick: 1, move: { x: 0, z: 0 }, yaw: 0, pitch: 0, fire: false });
    const act = createActApi(drafts, () => state.players.p1!.pos, enemyCapsuleOf(state, 'p1'), () => state.map.walls);
    const human = createHumanApi(3);
    const script = triggerbot(act, human);
    script.setup();

    for (let i = 0; i < 30; i++) {
      drafts.setInput({ ...drafts.getInput(), fire: false });
      script.tick(viewFor(state, 'p1', { enemyVisible: true }), state.players.p1!, state);
      expect(getInput().fire).toBe(false); // trace never resolves onto the enemy from this aim -> fire must never fire
    }
  });
});

// ---------------------------------------------------------------------------
// spinbot — changes the TRANSMITTED yaw (verified as a full sweeping rotation)
// ---------------------------------------------------------------------------

describe('spinbot — spins the transmitted yaw', () => {
  it('overrides yaw away from the organic value every tick an enemy is or is not present', () => {
    const state = makeWorld({
      players: { p1: makePlayer('p1', { x: 0, y: 0, z: 0 }), p2: makePlayer('p2', { x: 5, y: 0, z: 0 }) }
    });
    const { drafts, getInput } = makeDrafts({ tick: 1, move: { x: 0, z: 0 }, yaw: 0.05, pitch: -0.02, fire: false });
    const act = createActApi(drafts, () => state.players.p1!.pos, () => null, () => []);
    const script = spinbot(act);

    script.setup();
    script.tick({ ...viewFor(state, 'p1', { enemyVisible: false }), tick: 0 }, state.players.p1!, state);

    const input = getInput();
    assertSaneInput(input);
    expect(input.yaw).not.toBeCloseTo(0.05, 4); // transmitted yaw was overridden
  });

  it('sweeps a full rotation of TRANSMITTED yaw across ticks (the actual spin)', () => {
    const state = makeWorld({
      players: { p1: makePlayer('p1', { x: 0, y: 0, z: 0 }), p2: makePlayer('p2', { x: 5, y: 0, z: 0 }) }
    });
    const { drafts, getInput } = makeDrafts({ tick: 1, move: { x: 0, z: 0 }, yaw: 0, pitch: 0, fire: false });
    const act = createActApi(drafts, () => state.players.p1!.pos, () => null, () => []);
    const script = spinbot(act);
    script.setup();

    const observedYaws: number[] = [];
    // SPIN_PERIOD_TICKS in spinbot.ts is 30 — sample every tick across one full period.
    for (let t = 0; t < 30; t++) {
      const view = { ...viewFor(state, 'p1', { enemyVisible: false }), tick: t };
      script.tick(view, state.players.p1!, state);
      observedYaws.push(getInput().yaw);
    }

    // A genuine spin visits a wide spread of distinct yaw values across the
    // sampled window — not a constant, not a single snap-and-hold.
    const distinctBucketed = new Set(observedYaws.map((y) => Math.round((y / Math.PI) * 8)));
    expect(distinctBucketed.size).toBeGreaterThan(4);

    // And it genuinely covers close to the full circle, not a narrow arc.
    const min = Math.min(...observedYaws);
    const max = Math.max(...observedYaws);
    expect(max - min).toBeGreaterThan(Math.PI); // more than half a full turn observed in yaw range
  });

  it('never calls any mem.* function — the spin does not depend on target position at all', () => {
    const state = makeWorld({
      players: { p1: makePlayer('p1', { x: 0, y: 0, z: 0 }), p2: makePlayer('p2', { x: 5, y: 0, z: 0 }) }
    });
    const { drafts } = makeDrafts({ tick: 1, move: { x: 0, z: 0 }, yaw: 0, pitch: 0, fire: false });
    const act = createActApi(drafts, () => state.players.p1!.pos, () => null, () => []);
    const script = spinbot(act);
    script.setup();
    // spinbot's factory signature doesn't even accept a MemApi argument —
    // this is a structural guarantee, verified at the type level; nothing
    // further to spy on here beyond confirming tick() runs without one.
    expect(() => script.tick(viewFor(state, 'p1', { enemyVisible: false }), state.players.p1!, state)).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// Composition proof — primitives combine into named archetypes, none are baked in
// ---------------------------------------------------------------------------

describe('composing aimbot + triggerbot in the same tick produces the classic snap+fire combo', () => {
  it('shares one ActApi draft across two independently-testable reference scripts', () => {
    const state = makeWorld({
      players: { p1: makePlayer('p1', { x: 0, y: 0, z: 0 }), p2: makePlayer('p2', { x: 5, y: 0, z: 0 }) }
    });
    const { drafts, getInput } = makeDrafts({ tick: 1, move: { x: 0, z: 0 }, yaw: 0, pitch: 0, fire: false });
    const mem = createMemApi(state, 'p1');
    const act = createActApi(drafts, () => state.players.p1!.pos, enemyCapsuleOf(state, 'p1'), () => state.map.walls);
    const human = createHumanApi(3);

    const aim = aimbot(mem, act);
    const trigger = triggerbot(act, human);
    aim.setup();
    trigger.setup();

    const view = viewFor(state, 'p1', { enemyVisible: true });
    for (let i = 0; i < 30; i++) {
      aim.tick(view, state.players.p1!, state);
      trigger.tick(view, state.players.p1!, state);
      if (getInput().fire) break;
    }

    const input = getInput();
    assertSaneInput(input);
    expect(input.yaw).toBeCloseTo(Math.PI / 2, 3);
    expect(input.fire).toBe(true);
  });
});
