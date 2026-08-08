/**
 * Task #21 (single-round -> first-to-12-round match) — server-level
 * integration coverage for the ONE property that can't be tested from
 * `packages/sim` alone: a detector flag ending the whole match immediately
 * (§7.5 hard loss for the flagged player, regardless of score). The
 * detector lives in `packages/server`, not `sim`, so this has to be an
 * `ArenaRoom` test, wired the same way `ArenaRoom.test.ts`/
 * `detector/arenaRoomWiring.test.ts` already boot a real Colyseus server —
 * except here the detector hook is a small in-test fake (not the real ONNX
 * model) so the test can force a flag deterministically and fast, instead
 * of waiting on real inference over a 150-tick window.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { Client as ColyseusClient, Room as ColyseusClientRoom } from 'colyseus.js';
import { Server } from 'colyseus';
import { WebSocketTransport } from '@colyseus/ws-transport';
import type { PlayerId, TickEvent, WorldState } from '@flagged/sim';
import { ArenaRoom, type DetectorRoomHook } from '../src/ArenaRoom.js';
import { MatchmakingRoom } from '../src/MatchmakingRoom.js';
import type { ArenaRoomState } from '../src/schema.js';
import { bufferEarlyMessages, closeServerAndWait, listenEphemeral, waitForMessage } from './testServer.js';

let testPort: number;
let server: Server;

/**
 * A `DetectorRoomHook` fake that flags `flaggedPlayerId` the instant its
 * `onTick` has been called `flagAfterTicks` times — deterministic and fast,
 * standing in for the real `LiveDetectorTracker`'s "suspicion crosses
 * threshold" logic (see `detector.ts`) without needing a real ONNX model or
 * a full 150-tick feature window.
 */
function makeFakeDetectorHook(flaggedPlayerId: PlayerId, flagAfterTicks: number): DetectorRoomHook {
  let ticksSeen = 0;
  let flagged = false;
  return {
    onTick(_tick: number, _world: WorldState, _events: readonly TickEvent[]): void {
      ticksSeen += 1;
      if (ticksSeen >= flagAfterTicks) flagged = true;
    },
    getSuspicion: (playerId: PlayerId) => (playerId === flaggedPlayerId && flagged ? 1 : 0),
    getFlagged: (playerId: PlayerId) => playerId === flaggedPlayerId && flagged,
    modelVersion: 'fake-test-hook'
  };
}

function createTestServer(detectorHookFactory?: () => DetectorRoomHook): Server {
  const transport = new WebSocketTransport({});
  const s = new Server({ transport });
  s.define('arena', ArenaRoom, { detectorHookFactory }).filterBy(['roomCode']);
  s.define('matchmaking', MatchmakingRoom);
  return s;
}

async function connectClient(): Promise<ColyseusClientRoom<ArenaRoomState>> {
  const client = new ColyseusClient(`ws://localhost:${testPort}`);
  const room = await client.joinOrCreate<ArenaRoomState>('arena');
  bufferEarlyMessages(room);
  return room;
}

function waitForCondition(check: () => boolean, timeoutMs = 8000, intervalMs = 20): Promise<void> {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const interval = setInterval(() => {
      if (check()) {
        clearInterval(interval);
        resolve();
      } else if (Date.now() - start > timeoutMs) {
        clearInterval(interval);
        reject(new Error('timed out waiting for condition'));
      }
    }, intervalMs);
  });
}

afterEach(async () => {
  await closeServerAndWait(server);
});

describe('ArenaRoom — a detector flag ends the whole match immediately (§7.5)', () => {
  it('forces status to matchOver with the OTHER player as winner as soon as one player is flagged, even mid-round with no kill', async () => {
    let flaggedPlayerId: PlayerId | null = null;
    server = createTestServer(() => {
      // The hook doesn't know which sessionId it'll be tracking until the
      // room assigns them; flag playerOrder[0] once BOTH real players have
      // actually joined (not the `__pending_a__`/`__pending_b__`
      // placeholders `ArenaRoom.onCreate` seeds the world with, and not
      // just player A alone — the simulation already ticks with only ONE
      // real player connected per ArenaRoom's documented "runs as soon as
      // one player is present" behavior, so checking player A alone here
      // raced against player B's join and could flag a placeholder id).
      return {
        onTick(_tick, world) {
          if (flaggedPlayerId) return;
          const [a, b] = world.playerOrder;
          if (a && b && world.players[a] && world.players[b]) {
            flaggedPlayerId = a;
          }
        },
        getSuspicion: (playerId) => (playerId === flaggedPlayerId ? 1 : 0),
        getFlagged: (playerId) => playerId === flaggedPlayerId,
        modelVersion: 'fake-test-hook'
      };
    });
    testPort = await listenEphemeral(server);

    const roomA = await connectClient();
    const roomB = await connectClient();
    await waitForMessage(roomA, 'matchStart');
    await waitForMessage(roomB, 'matchStart');

    // Drive input from both so the room actually ticks (countdown is
    // frozen either way, but the detector hook is fed every tick
    // regardless of status — see ArenaRoom.runSimulationStep). Increments
    // its own tick counter each send — a repeated/stale tick number would
    // be silently rejected by the server's anti-replay check and not
    // actually reach `pendingInputs`, though the sim keeps advancing either
    // way (an idle tick is a valid "no new input" per tick.ts's contract).
    let driveTick = 0;
    const driveInterval = setInterval(() => {
      driveTick += 1;
      roomA.send('input', { tick: driveTick, move: { x: 0, z: 0 }, yaw: 0, pitch: 0, fire: false });
      roomB.send('input', { tick: driveTick, move: { x: 0, z: 0 }, yaw: 0, pitch: 0, fire: false });
    }, 20);

    try {
      // Generous timeout — under parallel test-suite CPU contention, a real
      // Colyseus room's 30Hz simulation interval can lag well behind
      // wall-clock (same class of slack `arenaRoomWiring.test.ts` already
      // budgets 15-25s for). The condition itself only needs a handful of
      // ticks (the fake hook flags as soon as `world.players[a]` exists,
      // i.e. tick 1) — this bound is for scheduler slack, not simulation
      // work.
      await waitForCondition(() => roomA.state.status === 'matchOver', 20000);
    } finally {
      clearInterval(driveInterval);
    }

    expect(roomA.state.status).toBe('matchOver');
    // The flagged player must NOT be the recorded winner — a flag is a hard
    // loss regardless of score (§7.5), and no round was ever won by anyone
    // here (0 kills, still inside the pre-round countdown).
    expect(roomA.state.matchWinner).not.toBe('');
    expect(roomA.state.matchWinner).not.toBe(flaggedPlayerId);
    expect([roomA.sessionId, roomB.sessionId]).toContain(roomA.state.matchWinner);

    roomA.leave();
    roomB.leave();
  }, 25000);

  it('runs a match to completion (no flag) staying below matchOver — control case, detector never flags anyone', async () => {
    server = createTestServer(() => makeFakeDetectorHook('nobody', Number.POSITIVE_INFINITY));
    testPort = await listenEphemeral(server);

    const roomA = await connectClient();
    const roomB = await connectClient();
    await waitForMessage(roomA, 'matchStart');
    await waitForMessage(roomB, 'matchStart');

    let driveTick = 0;
    const driveInterval = setInterval(() => {
      driveTick += 1;
      roomA.send('input', { tick: driveTick, move: { x: 0, z: 0 }, yaw: 0, pitch: 0, fire: false });
      roomB.send('input', { tick: driveTick, move: { x: 0, z: 0 }, yaw: 0, pitch: 0, fire: false });
    }, 20);

    try {
      await waitForCondition(() => roomA.state.tick > 30, 15000);
    } finally {
      clearInterval(driveInterval);
    }

    expect(roomA.state.status).not.toBe('matchOver');
    expect(roomA.state.matchWinner).toBe('');

    roomA.leave();
    roomB.leave();
  }, 25000);
});
