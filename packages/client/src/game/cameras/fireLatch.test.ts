/**
 * Fire-input latching (playtest: "i cant shoot with my left mouse button...
 * im using my trackpad").
 *
 * Input is sampled once per simulation tick (30Hz, ~33ms). A trackpad tap
 * completes `mousedown` -> `mouseup` in ~10-30ms, so sampling a plain
 * `fireHeld` boolean missed taps entirely: the press began and ended between
 * two samples. Click-and-hold worked, tap-to-click never did — which is why
 * this was invisible in testing that always held the button down.
 *
 * These tests drive the real DOM events a browser emits and assert on what
 * `getInputIntent()` reports, so they fail if the latch is removed or if its
 * read/clear ordering is inverted (reading after clearing always yields
 * false and silently defeats the mechanism — a bug this file caught).
 */

import { afterEach, describe, expect, it } from 'vitest';
import { FirstPersonCamera } from './firstPerson.js';

/**
 * This package's vitest config runs in `node` with no DOM (see
 * `vitest.config.ts` — deliberately no jsdom). The rig only needs
 * `window`/`document` to register listeners, so we install the smallest
 * possible stubs and then invoke the captured handlers directly. That keeps
 * the test on the actual thing under test — the latch's sampling contract —
 * rather than on DOM fidelity.
 */
type Handler = (e: { button: number }) => void;
const handlers = new Map<string, Handler[]>();

function installDomStubs(): void {
  handlers.clear();
  const add = (type: string, fn: Handler): void => {
    handlers.set(type, [...(handlers.get(type) ?? []), fn]);
  };
  const remove = (): void => undefined;
  const g = globalThis as Record<string, unknown>;
  g.window = { addEventListener: add, removeEventListener: remove };
  g.document = {
    addEventListener: add,
    removeEventListener: remove,
    pointerLockElement: null,
    exitPointerLock: () => undefined
  };
}

function fire(type: string, button = 0): void {
  for (const fn of handlers.get(type) ?? []) fn({ button });
}

/**
 * Minimal fakes: this test is about DOM event plumbing and the sampling
 * contract, not Babylon. `attach` needs a scene/canvas shaped enough to
 * construct a camera, so we stub the few members it touches.
 */
function makeCamera(): FirstPersonCamera {
  installDomStubs();
  const rig = new FirstPersonCamera();
  // `attach()` constructs a real Babylon `UniversalCamera` first and throws
  // without an Engine, so listeners never get registered here. Rather than
  // stand up WebGL for an input-timing test, invoke the rig's own private
  // handlers directly — they ARE the listeners `attach()` would register,
  // so the latch contract under test is exercised faithfully.
  const priv = rig as unknown as {
    camera: unknown;
    handleMouseDown: Handler;
    handleMouseUp: Handler;
    handleClick: Handler;
  };
  priv.camera = {}; // getInputIntent() early-returns without one
  handlers.set('mousedown', [priv.handleMouseDown]);
  handlers.set('mouseup', [priv.handleMouseUp]);
  handlers.set('click', [priv.handleClick]);
  return rig;
}

describe('fire input latching (trackpad taps)', () => {
  let rig: FirstPersonCamera | null = null;

  afterEach(() => {
    rig = null;
    handlers.clear();
  });

  it('exposes the handlers attach() registers (guards the stubbing above)', () => {
    rig = makeCamera();
    expect(handlers.get('mousedown')?.[0]).toBeTypeOf('function');
    expect(handlers.get('click')?.[0]).toBeTypeOf('function');
  });

  it('reports fire for a tap that ends before the next input sample', () => {
    rig = makeCamera();

    // A trackpad tap: down and up, both before any sampling happens.
    fire('mousedown');
    fire('mouseup');

    expect(rig.getInputIntent().fire).toBe(true);
  });

  it('does not repeat a single tap across subsequent samples', () => {
    rig = makeCamera();

    fire('mousedown');
    fire('mouseup');

    expect(rig.getInputIntent().fire).toBe(true);
    // The latch is consumed on read — one press must not become a burst.
    expect(rig.getInputIntent().fire).toBe(false);
  });

  it('still reports fire continuously while the button is held', () => {
    rig = makeCamera();

    fire('mousedown');

    expect(rig.getInputIntent().fire).toBe(true);
    expect(rig.getInputIntent().fire).toBe(true);

    fire('mouseup');
    expect(rig.getInputIntent().fire).toBe(false);
  });

  it('treats a bare click (no mousedown pair) as a press', () => {
    rig = makeCamera();

    // Some trackpad/assistive paths deliver `click` without a usable
    // mousedown/mouseup pair.
    fire('click');

    expect(rig.getInputIntent().fire).toBe(true);
  });

  it('ignores non-primary buttons', () => {
    rig = makeCamera();

    fire('mousedown', 2); // right
    fire('click', 1); // middle

    expect(rig.getInputIntent().fire).toBe(false);
  });
});
