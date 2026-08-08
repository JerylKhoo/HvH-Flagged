/**
 * Task #25 (replay viewer) regression coverage for two bugs found while
 * building the replay viewer's match list / full-3D-playback endpoints:
 *
 *   1. `ArenaRoom`'s `matchId` field was declared but never assigned
 *      anywhere, so `reportMatchOnce()`'s `!this.matchId` guard was always
 *      true — no live 1v1 match was ever reported to `packages/api`,
 *      regardless of whether a `matchResultReporter` was wired up.
 *   2. `options.matchResultReporter` was likewise never copied onto
 *      `this.matchResultReporter` in `onCreate` — even fixing (1) alone
 *      would still never call the reporter.
 *
 * Both are fixed by assigning `this.matchId`/`this.matchResultReporter`/
 * `this.replayReporter` from `onCreate`'s options. This file proves BOTH
 * the match-result reporter AND the new replay reporter are actually
 * invoked, with the correct payload shape, once a match ends — using the
 * same fast fake-detector-hook technique as `matchFlow.test.ts` so the
 * match reaches `matchOver` in a handful of ticks instead of a real
 * first-to-12-rounds match.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { Client as ColyseusClient, Room as ColyseusClientRoom } from 'colyseus.js';
import { Server } from 'colyseus';
import { WebSocketTransport } from '@colyseus/ws-transport';
import type { PlayerId, TickEvent, WorldState } from '@flagged/sim';
import {
  ArenaRoom,
  type DetectorRoomHook,
  type MatchResultReporter,
  type MatchResultPayload,
  type ReplayReporter,
  type ReplayLogPayload
} from '../src/ArenaRoom.js';
import { MatchmakingRoom } from '../src/MatchmakingRoom.js';
import type { ArenaRoomState } from '../src/schema.js';
import { bufferEarlyMessages, closeServerAndWait, listenEphemeral, waitForMessage } from './testServer.js';

let testPort: number;
let server: Server;

function createTestServer(
  detectorHookFactory: () => DetectorRoomHook,
  matchResultReporter: MatchResultReporter,
  replayReporter: ReplayReporter
): Server {
  const transport = new WebSocketTransport({});
  const s = new Server({ transport });
  s.define('arena', ArenaRoom, { detectorHookFactory, matchResultReporter, replayReporter }).filterBy(['roomCode']);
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

describe('ArenaRoom — matchId assignment + reporter wiring (Task #25 regression)', () => {
  it('calls matchResultReporter.reportMatch AND replayReporter.reportReplay exactly once, with a real matchId, once the match ends', async () => {
    let flaggedPlayerId: PlayerId | null = null;
    const detectorHookFactory = (): DetectorRoomHook => ({
      onTick(_tick: number, world: WorldState, _events: readonly TickEvent[]): void {
        if (flaggedPlayerId) return;
        const [a, b] = world.playerOrder;
        if (a && b && world.players[a] && world.players[b]) {
          flaggedPlayerId = a;
        }
      },
      getSuspicion: (playerId: PlayerId) => (playerId === flaggedPlayerId ? 1 : 0),
      getFlagged: (playerId: PlayerId) => playerId === flaggedPlayerId,
      modelVersion: 'fake-test-hook'
    });

    const reportMatch = vi.fn<(payload: MatchResultPayload) => Promise<void>>().mockResolvedValue(undefined);
    const reportReplay = vi
      .fn<(matchId: string, initialState: WorldState, logs: readonly ReplayLogPayload[]) => Promise<void>>()
      .mockResolvedValue(undefined);

    server = createTestServer(detectorHookFactory, { reportMatch }, { reportReplay });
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
      await waitForCondition(() => roomA.state.status === 'matchOver', 20000);
      // Reporting fires from an async detector-sync callback in addition to
      // the synchronous post-tick check — give it a moment to actually land.
      await waitForCondition(() => reportMatch.mock.calls.length > 0, 5000);
      await waitForCondition(() => reportReplay.mock.calls.length > 0, 5000);
    } finally {
      clearInterval(driveInterval);
    }

    // matchResultReporter: called exactly once (matchReported latches),
    // with a real (non-empty, non-placeholder) matchId and both real
    // session ids.
    expect(reportMatch).toHaveBeenCalledTimes(1);
    const matchPayload = reportMatch.mock.calls[0]![0];
    expect(matchPayload.matchId).toBeTruthy();
    expect(matchPayload.matchId).not.toBe('__pending_a__');
    expect([matchPayload.playerAId, matchPayload.playerBId].sort()).toEqual(
      [roomA.sessionId, roomB.sessionId].sort()
    );

    // replayReporter: same matchId, a real starting WorldState (tick 0,
    // both real players present, an RNG seed), and at least one player's
    // recorded input log (both clients sent input above).
    expect(reportReplay).toHaveBeenCalledTimes(1);
    const [replayMatchId, initialState, logs] = reportReplay.mock.calls[0]!;
    expect(replayMatchId).toBe(matchPayload.matchId);
    expect(initialState.tick).toBe(0);
    expect(Object.keys(initialState.players).sort()).toEqual([roomA.sessionId, roomB.sessionId].sort());
    expect(typeof initialState.rng.seed).toBe('number');
    // The fake hook flags as soon as both real players exist (tick ~1),
    // which can land before or after any input this test drove was
    // actually validated/recorded by the room (the match opens in a
    // frozen `countdown` phase, and `ReplayRecorder.record` only sees
    // inputs the room already accepted) — so an empty log set here is a
    // legitimate outcome of exactly how fast this fake hook flags, not a
    // bug. What matters for this regression test is that the CALL happened
    // with the right shape; `logs` being an array (never undefined/thrown)
    // and every entry (if any) carrying real per-tick inputs is what's
    // actually asserted.
    expect(Array.isArray(logs)).toBe(true);
    for (const log of logs) {
      expect(log.inputs.length).toBeGreaterThan(0);
    }

    roomA.leave();
    roomB.leave();
  }, 25000);

  it('records a non-empty replay input log once the countdown has passed and real ticks were driven', async () => {
    // Flag after enough ticks that the pre-round countdown
    // (SIM_CONSTANTS.PRE_ROUND_COUNTDOWN_TICKS = 150) has cleared and
    // `active`-phase inputs have actually been accepted/recorded, proving
    // the replay log is populated with real data end to end, not just an
    // empty array satisfying the type.
    let ticksSeen = 0;
    let flagged = false;
    const detectorHookFactory = (): DetectorRoomHook => ({
      onTick(_tick: number, world: WorldState): void {
        if (flagged) return;
        ticksSeen += 1;
        if (ticksSeen > 200 && world.status === 'active') flagged = true;
      },
      getSuspicion: (playerId: PlayerId) => (playerId === firstPlayerId && flagged ? 1 : 0),
      getFlagged: (playerId: PlayerId) => playerId === firstPlayerId && flagged,
      modelVersion: 'fake-test-hook'
    });
    let firstPlayerId: PlayerId | null = null;

    const reportReplay = vi
      .fn<(matchId: string, initialState: WorldState, logs: readonly ReplayLogPayload[]) => Promise<void>>()
      .mockResolvedValue(undefined);
    const reportMatch = vi.fn<(payload: MatchResultPayload) => Promise<void>>().mockResolvedValue(undefined);

    server = createTestServer(detectorHookFactory, { reportMatch }, { reportReplay });
    testPort = await listenEphemeral(server);

    const roomA = await connectClient();
    const roomB = await connectClient();
    await waitForMessage(roomA, 'matchStart');
    await waitForMessage(roomB, 'matchStart');
    firstPlayerId = roomA.sessionId;

    let driveTick = 0;
    const driveInterval = setInterval(() => {
      driveTick += 1;
      roomA.send('input', { tick: driveTick, move: { x: 0, z: 0 }, yaw: 0.1, pitch: 0, fire: false });
      roomB.send('input', { tick: driveTick, move: { x: 0, z: 0 }, yaw: 0.1, pitch: 0, fire: false });
    }, 20);

    try {
      await waitForCondition(() => roomA.state.status === 'matchOver', 20000);
      await waitForCondition(() => reportReplay.mock.calls.length > 0, 5000);
    } finally {
      clearInterval(driveInterval);
    }

    const [, , logs] = reportReplay.mock.calls[0]!;
    expect(logs.length).toBeGreaterThan(0);
    for (const log of logs) {
      expect(log.inputs.length).toBeGreaterThan(0);
    }

    roomA.leave();
    roomB.leave();
  }, 25000);
});
