/**
 * Full 3D replay playback (Task #25): re-runs a recorded match through
 * `@flagged/sim`'s deterministic `tick()` and renders it with the existing,
 * camera-agnostic `Renderer` (`game/Renderer.ts`) — exactly why
 * `arena.ts`'s map/spawn construction moved into `packages/sim` (see
 * `replayLogic.ts`'s file header). Owns:
 *   - the Babylon `Renderer` + wall-mesh build (once, from the shared map);
 *   - the ACTIVE camera rig — the one place in this component tree a
 *     concrete camera (`FirstPersonCamera` / `SpectatorOrbitCamera`) is
 *     instantiated, mirroring `GameView.tsx`'s `createCameraRig` seam (§2:
 *     swapping rigs is the app shell's job, never `Renderer.ts`'s);
 *   - play/pause/seek via `replayPlaybackLogic.ts`'s pure clock, driving a
 *     `ReplaySimCache` (`replaySimCache.ts`) so scrubbing/playing does not
 *     re-simulate from tick 0 on every frame — see that file's header for
 *     why naive re-simulation would jank.
 *
 * PERFORMANCE (the task brief's explicit ask — "just don't do it
 * synchronously on every drag frame if it janks"): a scrub-bar `<input
 * type="range">` fires `onChange` on every pixel of drag. This component
 * does NOT re-simulate on every one of those events — it only updates a
 * lightweight `pendingSeekTick` React state value per drag event, and the
 * actual `ReplaySimCache.resolve()` call happens at most once per Babylon
 * render frame (via `engine.runRenderLoop`, same cadence `GameView.tsx`
 * already uses for live play), reading whatever the LATEST pending seek is
 * that frame. A fast drag therefore collapses to one simulation pass per
 * frame (~60fps) instead of one per drag event (which can fire hundreds of
 * times a second on some browsers/pointing devices).
 */

import { useEffect, useRef, useState } from 'react';
import { SIM_CONSTANTS, type FireEvent, type HitEvent, type PlayerId, type WorldState } from '@flagged/sim';
import { Renderer } from './game/Renderer.js';
import { FirstPersonCamera } from './game/cameras/firstPerson.js';
import { SpectatorOrbitCamera } from './game/cameras/spectatorOrbit.js';
import type { CameraRig } from './game/cameras/types.js';
import {
  buildInitialWorldState,
  firstLiveTick,
  groupInputsByTick,
  tickRange,
  type PlayerReplayLog,
  type ReplayInitialStateInfo
} from './replayLogic.js';
import { createReplaySimCache, type ReplaySimCache } from './replaySimCache.js';
import {
  REPLAY_CAMERA_CHOICES,
  cameraChoiceLabel,
  hudReadingForCameraChoice,
  localPlayerIdFor,
  viewForCameraChoice,
  type ReplayCameraChoice
} from './replayCameraLogic.js';
import { advancePlayback, initialPlaybackState, pause, play, seekTo, type PlaybackClockState } from './replayPlaybackLogic.js';
import { clampTick } from './replayLogic.js';
import { Hud } from './hud/Hud.js';
import type { HudReading } from './hud/hudLogic.js';

export interface ReplayPlaybackProps {
  readonly logs: readonly PlayerReplayLog[];
  readonly initialStateInfo: ReplayInitialStateInfo;
  /**
   * When set, locks playback to exactly this camera and hides the
   * camera-switch buttons entirely — the reviewer never sees a UI control
   * that could switch to the other player's view or a free spectator
   * camera (Task #28: "Show ONE player's first-person view... reuses
   * ReplayPlayback.tsx"). Omitted (the default) preserves the existing
   * three-way switch used by the regular replay viewer (`ReplayViewer.tsx`).
   */
  readonly lockedCamera?: ReplayCameraChoice;
}

/** The ONE place a concrete camera rig is chosen for replay playback (§2 — mirrors `GameView.tsx`'s `createCameraRig`). */
function createReplayCameraRig(choice: ReplayCameraChoice): CameraRig {
  if (choice === 'spectator') return new SpectatorOrbitCamera();
  return new FirstPersonCamera();
}

export function ReplayPlayback({ logs, initialStateInfo, lockedCamera }: ReplayPlaybackProps): JSX.Element {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const { minTick, maxTick } = tickRange(logs);
  // Task #31 bug fix: open on the first LIVE tick, not the log's raw first
  // tick (which sits inside the 5s frozen pre-round countdown — see
  // `firstLiveTick`'s docblock). Without this every replay opened on two
  // motionless players and looked broken for the first 5 seconds of
  // playback.
  const openingTick = firstLiveTick(initialStateInfo, minTick, maxTick);

  const [cameraChoice, setCameraChoice] = useState<ReplayCameraChoice>(lockedCamera ?? 'spectator');
  const [playback, setPlayback] = useState<PlaybackClockState>(() => initialPlaybackState(openingTick));
  const [displayTick, setDisplayTick] = useState(openingTick);
  // The followed player's health/weapon/ammo (Task #31: the replay viewer
  // previously mounted no HUD at all). `null` for the spectator choice or
  // before the first frame resolves — see `hudReadingForCameraChoice`'s
  // docblock for why spectator has no single "own" reading to show.
  const [hudReading, setHudReading] = useState<HudReading | null>(null);

  // Kept in a ref, not React state, so the render-loop closure below always
  // reads the LATEST value without re-running the mount effect (which
  // would tear down and rebuild the Renderer/camera) on every playback
  // tick — same pattern GameView.tsx uses for workerHostRef/onLobbyCreatedRef.
  const cameraChoiceRef = useRef(cameraChoice);
  useEffect(() => {
    cameraChoiceRef.current = cameraChoice;
  }, [cameraChoice]);

  const playbackRef = useRef(playback);
  useEffect(() => {
    playbackRef.current = playback;
  }, [playback]);

  const [fatalError, setFatalError] = useState<string | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    let disposed = false;
    let renderer: Renderer | null = null;
    let camera: CameraRig | null = null;
    let activeCameraKind: ReplayCameraChoice | null = null;
    let lastFrameMs: number | null = null;

    const initialState = buildInitialWorldState(initialStateInfo);
    const inputsByTick = groupInputsByTick(logs);
    let simCache: ReplaySimCache = createReplaySimCache(initialState, inputsByTick);

    function attachCameraFor(choice: ReplayCameraChoice): void {
      if (!renderer) return;
      camera?.dispose();
      camera = createReplayCameraRig(choice);
      camera.attach({ scene: renderer.scene, canvas: canvas!, localPlayerId: localPlayerIdFor(choice, initialStateInfo.playerOrder) });
      // Task #31 bug fix: a free spectator is not inside anyone's head, so
      // (unlike first-person) it wants the "local" anchor's own body mesh
      // drawn too — otherwise whichever player `localPlayerIdFor` picked as
      // the spectator's arbitrary anchor renders as permanently invisible.
      // See `Renderer.setLocalMeshVisible`'s docblock.
      renderer.setLocalMeshVisible(choice === 'spectator');
      activeCameraKind = choice;
    }

    try {
      renderer = new Renderer(canvas);
      renderer.buildMap(initialState.map);
      renderer.setLocalPlayerId(localPlayerIdFor(cameraChoiceRef.current, initialStateInfo.playerOrder));
      attachCameraFor(cameraChoiceRef.current);

      renderer.engine.runRenderLoop(() => {
        if (disposed || !renderer || !camera) return;
        const nowMs = performance.now();
        const dtSeconds = renderer.engine.getDeltaTime() / 1000;

        // Camera choice can change between frames (a button click) — swap
        // the rig here, once per frame, rather than reacting to React state
        // directly inside a render-loop callback registered once at mount.
        if (activeCameraKind !== cameraChoiceRef.current) {
          renderer.setLocalPlayerId(localPlayerIdFor(cameraChoiceRef.current, initialStateInfo.playerOrder));
          attachCameraFor(cameraChoiceRef.current);
        }

        // Advance playback (if playing) by real elapsed time, at the sim's
        // own tick rate — see replayPlaybackLogic.ts's file header.
        const elapsedMs = lastFrameMs === null ? 0 : nowMs - lastFrameMs;
        lastFrameMs = nowMs;
        const advanced = advancePlayback(playbackRef.current, elapsedMs, maxTick);
        if (advanced !== playbackRef.current) {
          playbackRef.current = advanced;
          setPlayback(advanced);
        }

        // Resolve the WorldState for the current tick via the cache (see
        // this file's header for why this is the ONE simulation pass per
        // frame, not per drag event). `events` is every fire/hit/kill the
        // ticks just simulated to get here produced (Task #31 bug fix —
        // previously hardcoded to `[]`, so tracers/muzzle flashes/impact
        // sparks never played during replay even though the underlying
        // sim genuinely emits them).
        const { state, events, cache } = simCache.resolve(playbackRef.current.tick);
        simCache = cache;
        setDisplayTick(state.tick);
        setHudReading(hudReadingForCameraChoice(state, cameraChoiceRef.current, initialStateInfo.playerOrder));

        const view = viewForCameraChoice(state, cameraChoiceRef.current, initialStateInfo.playerOrder);
        // `Renderer.playEvent` only understands fire/hit (tracers/sparks) —
        // filter out KillEvent, which has no visual of its own here (the
        // live path doesn't play one either; kills already show up via the
        // health/round-history data the scoreboard reads).
        const renderableEvents = events.filter((e): e is FireEvent | HitEvent => e.kind === 'fire' || e.kind === 'hit');
        renderer.update(
          {
            newSnapshot: { receivedAtMs: nowMs, state },
            latestView: view,
            recentEvents: renderableEvents
          },
          nowMs,
          dtSeconds
        );

        const localPose = renderer.getLocalPlayerPose();
        if (localPose && camera.kind === 'first-person') {
          camera.setPosition(localPose.pos);
          // Drive the look direction from the re-simulated pose EVERY frame.
          //
          // This used to call `adoptSpawnYaw`, which latches after its first
          // call by design (so it can never fight a live player's mouse). In
          // a replay there is no mouse — the recorded orientation IS the
          // truth — so the latch meant the camera stayed frozen at the spawn
          // facing while the body moved around it. That is the "screen
          // doesn't turn / doesn't show the person's view" bug.
          camera.setLook(localPose.yaw, localPose.pitch);
        }

        camera.update(dtSeconds);
        renderer.render();
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (!disposed) setFatalError(`Could not start replay playback: ${message}`);
    }

    return () => {
      disposed = true;
      camera?.dispose();
      renderer?.dispose();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [logs, initialStateInfo]);

  const clampedDisplayTick = clampTick(displayTick, minTick, maxTick);

  return (
    <div className="replay-playback">
      <div className="replay-playback-viewport">
        <canvas ref={canvasRef} className="replay-playback-canvas" />
        {/* Task #31: the replay viewer previously mounted no HUD at all —
            "no hud, no hp" from the bug report. Reuses the exact same
            opponent-free `Hud` component the live match uses, fed the
            FOLLOWED player's own state for the active first-person choice;
            hidden (via `null`) for the free spectator, which isn't anchored
            to either player. Wrapped in its own positioned viewport div
            (rather than relying on `.replay-playback` itself) so the HUD's
            `position: absolute` anchors to the CANVAS, not the whole stack
            of controls/camera-buttons/hint text below it. */}
        <Hud reading={hudReading} />
      </div>
      {fatalError && (
        <div className="replay-playback-error" role="alert">
          {fatalError}
        </div>
      )}
      <div className="replay-playback-controls">
        <button
          type="button"
          onClick={() => setPlayback((p) => (p.playing ? pause(p) : play(clampedDisplayTick >= maxTick ? { ...p, tick: openingTick } : p)))}
        >
          {playback.playing ? 'Pause' : 'Play'}
        </button>
        <input
          type="range"
          min={minTick}
          max={maxTick}
          value={clampedDisplayTick}
          onChange={(e) => setPlayback((p) => seekTo(p, clampTick(Number(e.target.value), minTick, maxTick)))}
        />
        <span className="replay-playback-tick">
          Tick {clampedDisplayTick} / {maxTick}
        </span>
      </div>
      {!lockedCamera && (
        <div className="replay-playback-cameras">
          {REPLAY_CAMERA_CHOICES.map((choice) => (
            <button
              key={choice}
              type="button"
              className={choice === cameraChoice ? 'replay-camera-button replay-camera-button-active' : 'replay-camera-button'}
              onClick={() => setCameraChoice(choice)}
            >
              {cameraChoiceLabel(choice, initialStateInfo.playerOrder)}
            </button>
          ))}
        </div>
      )}
      {!lockedCamera && cameraChoice === 'spectator' && (
        <p className="replay-playback-hint">Drag to look around · WASD to fly · Space/Shift up-down · scroll to dolly</p>
      )}
    </div>
  );
}

// Re-exported so consumers/tests can reference the tick-rate-derived clock
// contract without importing SIM_CONSTANTS separately.
export const REPLAY_TICK_RATE_HZ = SIM_CONSTANTS.TICK_RATE_HZ;
export type { PlayerId, WorldState };
