/**
 * Integration tests for `ArenaRoom` (§7, §10 milestone 2 — "riskiest
 * component"). These boot a REAL Colyseus server on a real TCP port and
 * connect real `colyseus.js` WebSocket clients — no mocked transport —
 * because the wire protocol (schema sync + out-of-band 'view' messages)
 * is exactly what's under test.
 *
 * Covers:
 *  - two simulated clients can connect, send input, and receive
 *    authoritative state back;
 *  - the server clamps a speed-hacked move vector rather than trusting it;
 *  - the per-client LOS-gated `PlayerView` does NOT leak an occluded
 *    enemy's position (the single most important property of this task).
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Client as ColyseusClient, Room as ColyseusClientRoom } from 'colyseus.js';
import { SIM_CONSTANTS, type PlayerView } from '@flagged/sim';
import { createGameServer } from '../src/index.js';
import type { Server } from 'colyseus';
import type { ArenaRoomState } from '../src/schema.js';
import { bufferEarlyMessages, closeServerAndWait, listenEphemeral, waitForMessage } from './testServer.js';

// Each test gets an OS-assigned ephemeral port (see testServer.ts) rather
// than a fixed base+counter port number, and every connected room is wired
// through `bufferEarlyMessages`/`waitForMessage` rather than a raw
// `room.onMessage(...)` call — see that file's docblock for why (task #15:
// two independent races, one on port/socket teardown, one on message
// ordering around 'matchStart').
let testPort: number;

let server: Server;

async function connectClient(): Promise<ColyseusClientRoom<ArenaRoomState>> {
  const client = new ColyseusClient(`ws://localhost:${testPort}`);
  const room = await client.joinOrCreate<ArenaRoomState>('arena');
  bufferEarlyMessages(room);
  return room;
}

function waitForCondition(check: () => boolean, timeoutMs = 3000, intervalMs = 20): Promise<void> {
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

beforeEach(async () => {
  server = createGameServer();
  testPort = await listenEphemeral(server);
});

afterEach(async () => {
  await closeServerAndWait(server);
});

describe('ArenaRoom — connection and authoritative state sync', () => {
  it('two simulated clients can connect, send inputs, and receive authoritative state', async () => {
    const roomA = await connectClient();
    const roomB = await connectClient();

    // Both clients should have joined the SAME room (1v1, room-code style —
    // joinOrCreate on an empty pool creates one room and the second join
    // fills the second seat).
    expect(roomB.roomId).toBe(roomA.roomId);

    await waitForMessage(roomA, 'matchStart');

    // Wait for schema sync to reflect two players.
    await waitForCondition(() => roomA.state.players.size === 2);
    expect(roomA.state.players.size).toBe(2);
    expect(roomA.state.playerOrder.length).toBe(2);

    // Send an input from client A and confirm the tick counter advances
    // (proof the authoritative loop is actually running and consuming
    // client-sent input, not just idling).
    const tickBefore = roomA.state.tick;
    roomA.send('input', {
      tick: 1,
      move: { x: 0, z: 0 },
      yaw: 0,
      pitch: 0,
      fire: false
    });

    await waitForCondition(() => roomA.state.tick > tickBefore, 2000);
    expect(roomA.state.tick).toBeGreaterThan(tickBefore);

    roomA.leave();
    roomB.leave();
  }, 15000);

  it('rejects a malformed input message without crashing the room', async () => {
    const roomA = await connectClient();
    const roomB = await connectClient();
    await waitForMessage(roomA, 'matchStart');

    const rejectionPromise = waitForMessage<{ tick: number; reason: string }>(roomA, 'rejected');

    // Malformed: `move` is missing entirely, `fire` is a string not a
    // boolean — this must be rejected, not crash the server.
    roomA.send('input', { tick: 1, yaw: 'not-a-number', pitch: 0, fire: 'yes' });

    const rejection = await rejectionPromise;
    expect(rejection.reason).toBe('malformed');

    // The room must still be alive and responsive afterward.
    const tickBefore = roomA.state.tick;
    roomA.send('input', { tick: 2, move: { x: 0, z: 0 }, yaw: 0, pitch: 0, fire: false });
    await waitForCondition(() => roomA.state.tick > tickBefore, 2000);

    roomA.leave();
    roomB.leave();
  }, 15000);

  it('rejects a replayed/out-of-order input tick', async () => {
    const roomA = await connectClient();
    const roomB = await connectClient();
    await waitForMessage(roomA, 'matchStart');

    roomA.send('input', { tick: 5, move: { x: 0, z: 0 }, yaw: 0, pitch: 0, fire: false });
    await waitForCondition(() => roomA.state.tick > 0, 2000);

    const rejectionPromise = waitForMessage<{ tick: number; reason: string }>(roomA, 'rejected');
    // Replay tick 5 again (or send an older tick) — must be rejected as stale.
    roomA.send('input', { tick: 5, move: { x: 1, z: 0 }, yaw: 0, pitch: 0, fire: false });

    const rejection = await rejectionPromise;
    expect(rejection.reason).toBe('stale-or-replayed');

    roomA.leave();
    roomB.leave();
  }, 15000);

  it('clamps a speed-hacked move vector — server never trusts client-claimed magnitude', async () => {
    const roomA = await connectClient();
    const roomB = await connectClient();
    await waitForMessage(roomA, 'matchStart');

    const posBefore = { x: roomA.state.players.get(roomA.sessionId)!.pos.x, z: roomA.state.players.get(roomA.sessionId)!.pos.z };

    // Absurd magnitude "speed hack" attempt.
    roomA.send('input', { tick: 1, move: { x: 10000, z: 10000 }, yaw: 0, pitch: 0, fire: false });

    await waitForCondition(() => roomA.state.tick > 0, 2000);

    const player = roomA.state.players.get(roomA.sessionId)!;
    const dx = player.pos.x - posBefore.x;
    const dz = player.pos.z - posBefore.z;
    const distanceMoved = Math.sqrt(dx * dx + dz * dz);
    const maxDistancePerTick = SIM_CONSTANTS.MAX_MOVE_SPEED * SIM_CONSTANTS.TICK_DT_SECONDS;

    expect(distanceMoved).toBeLessThanOrEqual(maxDistancePerTick + 1e-6);

    roomA.leave();
    roomB.leave();
  }, 15000);
});

describe('ArenaRoom — per-client LOS-gated view (the critical property)', () => {
  it('does NOT leak an occluded enemy position via the out-of-band view, even though the shared schema carries full ground truth', async () => {
    const roomA = await connectClient();
    const roomB = await connectClient();
    await waitForMessage(roomA, 'matchStart');
    await waitForMessage(roomB, 'matchStart');

    // Spawn positions in ArenaRoom.ts place players at x=-6 and x=6, and
    // defaultMapGeometry() puts a dividing wall spanning z in
    // (-10,-1.5) and (1.5,10) at x in [-0.5, 0.5] — i.e. there's a solid
    // wall segment directly between the two spawn points EXCEPT for a
    // gap at z in [-1.5, 1.5], which is exactly between them (both spawn
    // at z=0), so by default they'd actually have LOS through the gap.
    // To force occlusion deterministically, walk player A away from the
    // gap in +z until they're behind the solid wall segment relative to
    // player B, then verify the view gate hides B for A once occluded —
    // AND prove the shared schema still carries B's true position
    // regardless, demonstrating why the schema alone is not the gate.

    let latestViewA: PlayerView | undefined;
    roomA.onMessage('view', (view: PlayerView) => {
      latestViewA = view;
    });

    // First: confirm the baseline — through the gap (z near 0), A can see B.
    await waitForCondition(() => latestViewA !== undefined, 2000);
    await waitForCondition(() => (latestViewA?.visibleEnemies.length ?? 0) === 1, 2000);
    expect(latestViewA!.visibleEnemies[0]!.id).toBe(roomB.sessionId);

    // Task #21: every round (including this one, the first) opens with a
    // 5-second frozen countdown — movement inputs are ignored server-side
    // during it (§21 hard rule). Wait for `status` to reach 'active' before
    // sending movement, or A's walk below would be silently dropped and
    // this test would time out waiting for a position change that can
    // never happen. `status` lives on the synced schema, so this is
    // observable the same way the rest of this test observes state.
    await waitForCondition(() => roomA.state.status === 'active', SIM_CONSTANTS.PRE_ROUND_COUNTDOWN_TICKS * 40);

    // Now move A behind the solid wall segment (large +z, out of the
    // z in [-1.5, 1.5] gap) so the wall occludes the line to B (who stays
    // at spawn, z=0).
    for (let i = 0; i < 60; i++) {
      roomA.send('input', {
        tick: i + 1,
        move: { x: 0, z: 1 },
        yaw: 0,
        pitch: 0,
        fire: false
      });
      await new Promise((r) => setTimeout(r, 34));
    }

    await waitForCondition(() => {
      const p = roomA.state.players.get(roomA.sessionId);
      return !!p && p.pos.z > 2;
    }, 4000);

    // Force a couple more ticks so the view message reflects the new position.
    await new Promise((r) => setTimeout(r, 200));

    // CRITICAL assertion: the per-client view must NOT include the enemy
    // once occluded — structurally absent, not present-with-a-flag.
    expect(latestViewA!.visibleEnemies.find((e) => e.id === roomB.sessionId)).toBeUndefined();

    // CRITICAL contrast: the SHARED schema (what Colyseus syncs to every
    // client automatically, with no per-client masking) still carries B's
    // TRUE position regardless of occlusion — proving the schema alone is
    // not a gate, and that ArenaRoom's separate 'view' message is doing
    // the actual gating work.
    const bTrueStateOnSchema = roomA.state.players.get(roomB.sessionId);
    expect(bTrueStateOnSchema).toBeDefined();
    expect(Number.isFinite(bTrueStateOnSchema!.pos.x)).toBe(true);
    expect(Number.isFinite(bTrueStateOnSchema!.pos.z)).toBe(true);

    roomA.leave();
    roomB.leave();
  }, 20000 + SIM_CONSTANTS.PRE_ROUND_COUNTDOWN_TICKS * 40);
});
