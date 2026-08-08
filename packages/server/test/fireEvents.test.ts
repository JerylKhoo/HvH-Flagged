/**
 * Regression test: the server must broadcast fire/hit events on the
 * `'events'` channel.
 *
 * The bug this guards against: `net.ts` has always listened for an
 * `'events'` message (`ROOM_PROTOCOL.serverEventsMessage`), and `tick()` has
 * always produced `result.events` — but `ArenaRoom` never sent them. Shots
 * were fully simulated (ammo decremented, hits registered) while producing
 * ZERO visual feedback, because the client's tracer, muzzle flash and impact
 * sparks are all driven by these events (§9 shooting feel).
 *
 * That failure mode is invisible to every other test in the suite: the sim
 * was correct, the schema was correct, the view gate was correct. Only an
 * end-to-end check of what actually crosses the wire catches it — which is
 * exactly what this file does, with a real server and a real client.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Client as ColyseusClient } from 'colyseus.js';
import type { Server } from 'colyseus';
import { createGameServer } from '../src/index.js';
import { closeServerAndWait, listenEphemeral } from './testServer.js';

let server: Server;
let port: number;

beforeEach(async () => {
  server = createGameServer();
  port = await listenEphemeral(server);
});

afterEach(async () => {
  await closeServerAndWait(server);
});

describe('ArenaRoom — fire events reach the client', () => {
  it("broadcasts a 'fire' event when a player shoots", async () => {
    const client = new ColyseusClient(`ws://localhost:${port}`);
    const room = await client.create('arena', {});
    const received: unknown[] = [];
    // Register the listener BEFORE any await, so nothing is missed; the
    // room's own `onMessage` is enough here (we are not racing a message
    // sent during join, which is what `bufferEarlyMessages` exists for).
    room.onMessage('events', (events: unknown) => {
      received.push(events);
    });

    // Fire for a spell of ticks. The sim runs with a single player present
    // (warmup), so this exercises the exact solo path a player hits when
    // they create a lobby and shoot while waiting for an opponent.
    for (let tick = 1; tick <= 30; tick += 1) {
      room.send('input', {
        tick,
        move: { x: 0, z: 0 },
        yaw: 0,
        pitch: 0,
        fire: true
      });
      await new Promise((r) => setTimeout(r, 40));
    }

    await new Promise((r) => setTimeout(r, 400));
    await room.leave();

    expect(received.length).toBeGreaterThan(0);

    const flat = received.flat() as ReadonlyArray<{ kind?: string }>;
    expect(flat.some((e) => e.kind === 'fire')).toBe(true);
  }, 20000);

  it('sends nothing on the events channel while the player is idle', async () => {
    const client = new ColyseusClient(`ws://localhost:${port}`);
    const room = await client.create('arena', {});
    const received: unknown[] = [];
    // Register the listener BEFORE any await, so nothing is missed; the
    // room's own `onMessage` is enough here (we are not racing a message
    // sent during join, which is what `bufferEarlyMessages` exists for).
    room.onMessage('events', (events: unknown) => {
      received.push(events);
    });

    for (let tick = 1; tick <= 15; tick += 1) {
      room.send('input', {
        tick,
        move: { x: 0, z: 0 },
        yaw: 0,
        pitch: 0,
        fire: false
      });
      await new Promise((r) => setTimeout(r, 40));
    }

    await new Promise((r) => setTimeout(r, 300));
    await room.leave();

    // An empty tick must not spam the channel — the server skips the
    // broadcast entirely when there is nothing renderable.
    expect(received).toHaveLength(0);
  }, 20000);
});
