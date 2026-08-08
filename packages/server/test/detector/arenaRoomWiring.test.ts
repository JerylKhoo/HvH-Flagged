/**
 * End-to-end wiring test: `createGameServer(detectorBundle)` ->
 * `server.define('arena', ArenaRoom, { detectorHookFactory })` ->
 * `ArenaRoom.onCreate` attaches the hook -> per-tick suspicion gets
 * written into the synced `state.suspicion` MapSchema clients actually
 * receive. This proves the detector is genuinely reachable from a real
 * Colyseus room, not just unit-testable in isolation.
 *
 * Uses the REAL model (not a mock) so a full round-trip — sim tick ->
 * TickRecord -> feature extraction -> ONNX inference -> schema sync ->
 * client-visible state — is exercised with actual numbers.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { Client as ColyseusClient, Room as ColyseusClientRoom } from 'colyseus.js';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import type { Server } from 'colyseus';
import { createGameServer } from '../../src/index.js';
import { createDetector } from '../../src/detector.js';
import type { ArenaRoomState } from '../../src/schema.js';
import { bufferEarlyMessages, closeServerAndWait, listenEphemeral, waitForMessage } from '../testServer.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REAL_MODEL_PATH = join(__dirname, '../../../detector-train/out/model.onnx');

// OS-assigned ephemeral port (see testServer.ts) rather than a fixed
// base+counter port number, and every connected room is wired through
// `bufferEarlyMessages`/`waitForMessage` rather than a raw
// `room.onMessage(...)` call — see testServer.ts's docblock for why (task
// #15: two independent races, one on port/socket teardown, one on message
// ordering around 'matchStart'; this file originally had neither fix,
// which is why it failed even after the port race alone was closed).
let testPort: number;
let server: Server;

async function connectClient(): Promise<ColyseusClientRoom<ArenaRoomState>> {
  const client = new ColyseusClient(`ws://localhost:${testPort}`);
  const room = await client.joinOrCreate<ArenaRoomState>('arena');
  bufferEarlyMessages(room);
  return room;
}

function waitForCondition(check: () => boolean, timeoutMs = 5000, intervalMs = 20): Promise<void> {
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

describe('ArenaRoom + detector wiring (real model, real room)', () => {
  it('populates state.suspicion for both players once their windows fill, using the real ONNX model', async () => {
    const detectorBundle = await createDetector({
      DETECTOR_MODEL_PATH: REAL_MODEL_PATH,
      DETECTOR_FLAG_THRESHOLD: '0.826'
    } as unknown as NodeJS.ProcessEnv);
    expect(detectorBundle.modelAvailable).toBe(true);

    server = createGameServer(detectorBundle);
    testPort = await listenEphemeral(server);

    const roomA = await connectClient();
    const roomB = await connectClient();
    await waitForMessage(roomA, 'matchStart', 10000);
    await waitForMessage(roomB, 'matchStart', 10000);

    // state.suspicion starts empty (no scores yet — window not full).
    expect(roomA.state.suspicion.size).toBe(0);

    // Drive >150 ticks of input from both clients so the live window fills
    // and a real inference actually runs. Sim is 30Hz (~33ms/tick); send
    // slightly faster than that so we don't starve the server of input.
    let t = 0;
    const driveInterval = setInterval(() => {
      t += 1;
      const yawA = Math.sin(t * 0.1) * 0.2;
      const yawB = Math.PI + Math.sin(t * 0.13) * 0.2;
      roomA.send('input', { tick: t, move: { x: 0, z: 0 }, yaw: yawA, pitch: 0, fire: t % 7 === 0 });
      roomB.send('input', { tick: t, move: { x: 0, z: 0 }, yaw: yawB, pitch: 0, fire: t % 9 === 0 });
    }, 20);

    try {
      // 150 ticks at 30Hz is 5s of sim time; give generous wall-clock slack.
      await waitForCondition(() => roomA.state.suspicion.size === 2, 15000);
    } finally {
      clearInterval(driveInterval);
    }

    const playerAId = roomA.sessionId;
    const playerBId = roomB.sessionId;
    const suspicionA = roomA.state.suspicion.get(playerAId);
    const suspicionB = roomA.state.suspicion.get(playerBId);

    expect(typeof suspicionA).toBe('number');
    expect(typeof suspicionB).toBe('number');
    expect(suspicionA).toBeGreaterThanOrEqual(0);
    expect(suspicionA).toBeLessThanOrEqual(1);
    expect(suspicionB).toBeGreaterThanOrEqual(0);
    expect(suspicionB).toBeLessThanOrEqual(1);

    roomA.leave();
    roomB.leave();
  }, 25000);

  it('runs the room normally (no crash) with no detectorBundle supplied — detector disabled', async () => {
    server = createGameServer(); // No bundle — same call shape ArenaRoom.test.ts already uses.
    testPort = await listenEphemeral(server);

    const roomA = await connectClient();
    const roomB = await connectClient();
    await waitForMessage(roomA, 'matchStart', 10000);

    const tickBefore = roomA.state.tick;
    roomA.send('input', { tick: 1, move: { x: 0, z: 0 }, yaw: 0, pitch: 0, fire: false });
    await waitForCondition(() => roomA.state.tick > tickBefore, 5000);

    expect(roomA.state.suspicion.size).toBe(0); // No detector attached — never populated, never crashes.

    roomA.leave();
    roomB.leave();
  }, 15000);
});
