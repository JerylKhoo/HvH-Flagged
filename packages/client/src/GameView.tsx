/**
 * Wires together `net.ts` (Colyseus connection), `game/Renderer.ts`
 * (camera-agnostic scene sync), a `CameraRig` (§2 — the only camera
 * choice made anywhere in the app lives HERE, in the app shell, never in
 * `Renderer.ts`), the cheat sandbox (`WorkerHost`, §6.4/§7), and the ESP
 * overlay (`game/esp.ts`, §9) into a running render loop for one match.
 *
 * This file is intentionally the ONE place that both imports a concrete
 * camera (`FirstPersonCamera`) and instantiates `Renderer` — everything
 * downstream of that choice (mesh sync, interpolation, effects) stays
 * camera-agnostic. Swapping to `SpectatorOrbitCamera` is a one-line change
 * to `createCameraRig` below.
 *
 * Input send rate: sends `PlayerInput` once per simulation tick
 * (`SIM_CONSTANTS.TICK_RATE_HZ`, 30Hz) via a fixed-interval timer,
 * decoupled from the 60fps Babylon render loop that reads/interpolates
 * state (§7: "render 60fps over 30Hz sim").
 *
 * CHEAT INTEGRATION (§7): every input tick, the camera's honest
 * `getInputIntent()` is packaged into a draft `PlayerInput` (`organicInput`)
 * and handed to `WorkerHost.runTick()` alongside that tick's LOS-gated
 * `PlayerView` and the full authoritative `WorldState` last received from
 * the server. The Worker's `act`/`human` writes may reshape `organicInput`
 * before it is sent — `sendInput` always transmits whatever `runTick`
 * returns (or the untouched organic input when no script is loaded, or on
 * forfeit/timeout, §6.4). The cheat never asserts an outcome; it only
 * shapes what gets sent, exactly like every other input source. If the
 * Worker forfeits (script threw or blew its time budget), this loop falls
 * back to the honest input for that tick rather than hanging.
 *
 * ESP (§9): a transparent 2D canvas is layered above the Babylon canvas.
 * Each render frame, `drawEspOverlay` is called with true entities read via
 * `createMemApi(...).entities()` against the last full `WorldState`
 * snapshot (never the gated `PlayerView` — ESP is the sanctioned bypass,
 * see `esp.ts`'s file header) and a `CameraProjection` built from the
 * active camera's Babylon view/projection matrices.
 *
 * MATCH-OVER AUTO-RETURN (Task #24): once synced state reports `status ===
 * 'matchOver'`, this view shows `MatchOverScreen` (as before) but now also
 * starts a `MATCH_OVER_AUTO_RETURN_SECONDS`-long client-side countdown
 * (`matchLogic.ts` — a presentation concern, unlike the authoritative round
 * timers derived from `phaseEndTick`) and, when it elapses, fires the new
 * `onMatchOver` callback prop so the app shell (`main.tsx`) can navigate back
 * to the lobby through the SAME path the "Leave match" button already uses
 * (`handleLeaveMatch`) — this file never mutates `screen`/`joinTarget`
 * itself, it only asks the shell to. The timer is owned by a `useEffect`
 * keyed on `matchOverlayReading?.status`, so it starts exactly once per
 * match-over (not once per state broadcast) and its cleanup — which fires on
 * unmount OR the instant `status` stops being `'matchOver'` — guarantees a
 * manual "Leave match" click (which unmounts this whole component) can never
 * leave a stale timeout to fire later and double-invoke `onMatchOver`.
 *
 * TASK #19 (UI rewrite) CHANGES from the previous version of this file:
 *   - The code editor is no longer embedded in this view (moved to the
 *     standalone Scripts section, `src/scripts/`) — this file now only
 *     accepts an already-loaded `WorkerHost` from wherever the caller keeps
 *     it (the app shell), it never mounts `<Editor>` itself.
 *   - The join contract is now a `JoinTarget` union covering all three
 *     lobby flows (Create / Join-by-code / consume a matchmaking seat
 *     reservation) instead of a single `roomCode` prop — the actual
 *     connect/create/join call happens HERE (this file already owned the
 *     `GameConnection` lifecycle tied to the canvas mount), the Lobby
 *     components upstream only decide WHICH of the three to request.
 *   - `Gauges` (both-players score/suspicion) is replaced by `Hud`
 *     (own-health/weapon/ammo/suspicion ONLY, §9 user-confirmed spec) —
 *     see `src/hud/`. This view now derives an `HudReading` for the LOCAL
 *     player alone from each state broadcast; nothing here ever reads or
 *     forwards the opponent's health.
 *   - "R" reload wiring: `FirstPersonCamera.getInputIntent()` now reports
 *     an edge-triggered `reload` flag (`game/cameras/types.ts`), threaded
 *     straight into the outgoing `PlayerInput.reload` field alongside
 *     move/yaw/pitch/fire, both on the honest path and the cheat-adjusted
 *     path (a script does not currently touch `reload`, so it always
 *     passes through unchanged either way).
 */

import { useEffect, useRef, useState } from 'react';
import { SIM_CONSTANTS, type FireEvent, type HitEvent, type PlayerId, type PlayerInput, type PlayerView, type WorldState } from '@flagged/sim';
import { createMemApi } from '@flagged/sdk';
import { Renderer } from './game/Renderer.js';
import { FirstPersonCamera } from './game/cameras/firstPerson.js';
import type { CameraRig } from './game/cameras/types.js';
import { drawEspOverlay, type CameraProjection } from './game/esp.js';
import {
  GameConnection,
  toWorldState,
  type ConnectionStatus,
  type NetArenaRoomState,
  type SeatReservation
} from './net.js';
import type { WorkerHost } from './sandbox/WorkerHost.js';
import { SUSPICION_FLAG_THRESHOLD } from './Gauges.js';
import { Hud } from './hud/Hud.js';
import type { HudReading } from './hud/hudLogic.js';
import { CountdownOverlay, MatchOverScreen, MatchScore, RoundBreakOverlay, RoundTimer, type MatchOverlayReading } from './hud/MatchOverlays.js';
import { Scoreboard, type ScoreboardReading } from './hud/Scoreboard.js';
import { buildScoreboardRows, deathFallProgress, shortenPlayerId, startMatchOverAutoReturnTimer } from './matchLogic.js';

/** The one place a concrete camera rig is chosen (§2). Swap this to change the active camera. */
function createCameraRig(): CameraRig {
  return new FirstPersonCamera();
}

/**
 * `CheatScript.name` of the reference wallhack script
 * (`packages/sdk/reference-cheats/wallhack.ts`) — the ONLY script name that
 * enables the ESP overlay below. Loading any other script (aimbot,
 * triggerbot, spinbot, or a player's own custom script under a different
 * name) never draws ESP, matching the wallhack's own design: it is a pure
 * read with no act.* calls, and ESP is the client-side presentation of
 * exactly that read (§6.1, §9).
 */
const ESP_SCRIPT_NAME = 'wallhack';

/**
 * Scripts whose rewritten aim must NOT be mirrored into the cheater's own
 * camera.
 *
 * A spinbot spins the yaw it TRANSMITS so enemies see a whirling, hard-to-hit
 * model — but the whole point is that the cheater's own view stays steady
 * enough to aim. Feeding the transmitted yaw back into the local camera makes
 * the screen spin, which is the opposite of the cheat: it is a self-inflicted
 * handicap rather than an advantage.
 *
 * Every other aim-rewriting script (an aimbot) wants exactly the reverse — the
 * crosshair should visibly snap, or the cheat is invisible to its own user.
 * That is a per-script intent difference that cannot be inferred from the
 * input diff alone, so it is named here.
 */
const VIEW_DECOUPLED_SCRIPT_NAMES: readonly string[] = ['spinbot'];

/**
 * How this match's `arena` room connection should be established — decided
 * upstream by the Play menu / lobby flow (§7/Task #20), executed here.
 */
export type JoinTarget =
  | { readonly kind: 'create'; readonly playerId?: string; readonly username?: string }
  | { readonly kind: 'code'; readonly roomCode: string; readonly playerId?: string; readonly username?: string }
  | { readonly kind: 'reservation'; readonly reservation: SeatReservation };

export interface GameViewProps {
  readonly gameServerUrl: string;
  readonly joinTarget: JoinTarget;
  readonly onStatusChange: (status: ConnectionStatus, detail?: string) => void;
  /** The currently-loaded cheat sandbox (from the Scripts section's `onWorkerReady`), or `null` if no script is loaded — the game must work with no script (§7). */
  readonly workerHost: WorkerHost | null;
  /**
   * The loaded script's own `CheatScript.name` (from `WorkerHost.load()`'s
   * `ready` outcome), or `null` if no script is loaded. Used ONLY to decide
   * whether to draw the ESP overlay this frame (`drawEspFrame` below) —
   * ESP is a cheat (§9, §6.1), not a feature every loaded script gets for
   * free. Gating on the literal name `'wallhack'` (the reference wallhack
   * script's `CheatScript.name`) is what makes loading that specific script
   * the mechanism that turns ESP on, rather than "any script is loaded at
   * all," which is what this used to key off of and which quietly gave a
   * pure aimbot/triggerbot/spinbot ESP for free.
   */
  readonly loadedScriptName: string | null;
  /** Fired once, only for the room's creator, with the server-generated room code to share (§7/Task #20). */
  readonly onLobbyCreated?: (roomCode: string) => void;
  /**
   * Fired once, `MATCH_OVER_AUTO_RETURN_SECONDS` after `status` first becomes
   * `'matchOver'` (Task #24) — the app shell should treat this exactly like a
   * manual "Leave match" click (reuse `handleLeaveMatch`, do not invent a
   * second navigation mechanism). Never fired if the match ends and this
   * component unmounts (e.g. the user already left) before the countdown
   * completes.
   */
  readonly onMatchOver?: () => void;
}

export function GameView({
  gameServerUrl,
  joinTarget,
  onStatusChange,
  workerHost,
  loadedScriptName,
  onLobbyCreated,
  onMatchOver
}: GameViewProps): JSX.Element {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const espCanvasRef = useRef<HTMLCanvasElement | null>(null);
  /**
   * Whether the browser currently holds pointer lock. Read from the document
   * rather than the camera rig so it stays true regardless of which rig is
   * active (§2 camera seam — this component must not assume a concrete rig),
   * and so releasing lock with Esc immediately re-shows the prompt.
   */
  const [pointerLocked, setPointerLocked] = useState(false);

  useEffect(() => {
    const onChange = (): void => setPointerLocked(document.pointerLockElement !== null);
    document.addEventListener('pointerlockchange', onChange);
    onChange();
    return () => document.removeEventListener('pointerlockchange', onChange);
  }, []);

  // Tab-held scoreboard (§5). Tab is a browser focus key — `preventDefault()`
  // it while in a match so it never tabs focus away from the canvas instead
  // of opening the scoreboard. Released on keyup, AND on window blur/
  // visibilitychange, so an OS-level focus steal (alt-tab, a browser dialog)
  // that swallows the keyup can never leave the scoreboard stuck open.
  useEffect(() => {
    const hide = (): void => setScoreboardVisible(false);
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.code !== 'Tab') return;
      event.preventDefault();
      setScoreboardVisible(true);
    };
    const onKeyUp = (event: KeyboardEvent): void => {
      if (event.code !== 'Tab') return;
      event.preventDefault();
      hide();
    };
    const onVisibilityChange = (): void => {
      if (document.hidden) hide();
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', hide);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', hide);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, []);

  const [fatalError, setFatalError] = useState<string | null>(null);
  const [hudReading, setHudReading] = useState<HudReading | null>(null);
  // Multi-round match state (Task #22): countdown/round-timer/match-score/
  // round-break/match-over overlays are ALL derived from these two readings,
  // themselves derived purely from the authoritative synced state on every
  // `onState` broadcast — never from a client-side timer (see `matchLogic.ts`'s
  // file header for the hard rule this exists to satisfy).
  const [matchOverlayReading, setMatchOverlayReading] = useState<MatchOverlayReading | null>(null);
  const [scoreboardReading, setScoreboardReading] = useState<ScoreboardReading | null>(null);
  // Tab-held scoreboard (§5): a plain boolean toggled by keydown/keyup —
  // deliberately reset on blur/visibility-change too so losing focus (e.g.
  // switching tabs, an OS dialog stealing the keyup) can never leave it
  // stuck open with a stale `keyup` never delivered.
  const [scoreboardVisible, setScoreboardVisible] = useState(false);
  // Death-sequence desaturation (§1): a CSS class toggled on the canvas
  // while the local player is dead during `roundBreak`. The camera FALL
  // itself is driven imperatively (every render frame, via the CameraRig
  // seam) from a ref below — see the render loop.
  const [desaturated, setDesaturated] = useState(false);

  // Kept in refs (not React state) so the render/input/network closures
  // below always read the LATEST prop without re-running the connection
  // effect (which would tear down and reconnect the match) on every
  // parent re-render (a cheat resubmit, a callback identity change).
  const workerHostRef = useRef<WorkerHost | null>(workerHost);
  useEffect(() => {
    workerHostRef.current = workerHost;
  }, [workerHost]);

  const loadedScriptNameRef = useRef<string | null>(loadedScriptName);
  useEffect(() => {
    loadedScriptNameRef.current = loadedScriptName;
  }, [loadedScriptName]);

  const onLobbyCreatedRef = useRef(onLobbyCreated);
  useEffect(() => {
    onLobbyCreatedRef.current = onLobbyCreated;
  }, [onLobbyCreated]);

  const onMatchOverRef = useRef(onMatchOver);
  useEffect(() => {
    onMatchOverRef.current = onMatchOver;
  }, [onMatchOver]);

  // Match-over auto-return (Task #24): "the user spends 5 seconds on the
  // victory/defeat screen and then back to the main page." This is a
  // PRESENTATION timer (see `matchLogic.ts`'s `startMatchOverAutoReturnTimer`
  // docblock for why a client-side timer is correct here, unlike the
  // authoritative round timers elsewhere in this file) — deliberately kept as
  // its own small effect, separate from the giant connection effect below, so
  // it can key off `matchOverlayReading?.status` alone without re-running the
  // network/render setup. The actual `setInterval`/`setTimeout` wiring lives
  // in `startMatchOverAutoReturnTimer` (real, headlessly unit-tested with
  // fake timers in `matchLogic.test.ts`) — this effect only starts/stops it.
  //
  // Keyed on `status` (not the whole `matchOverlayReading` object, which is a
  // new reference every state broadcast) so this effect — and the timer it
  // owns — starts exactly ONCE per match-over, not once per broadcast tick.
  // React's cleanup contract guarantees `stop()` runs both when this
  // component unmounts (e.g. the user clicks "Leave match", which unmounts
  // `GameView` entirely per `main.tsx`'s `handleLeaveMatch`) and the instant
  // `status` changes away from `'matchOver'` — either way, a stale timer can
  // never fire and there is no path that calls `onMatchOver` twice.
  const matchOverStatus = matchOverlayReading?.status ?? null;
  const [matchOverElapsedSeconds, setMatchOverElapsedSeconds] = useState(0);
  useEffect(() => {
    if (matchOverStatus !== 'matchOver') {
      setMatchOverElapsedSeconds(0);
      return undefined;
    }

    setMatchOverElapsedSeconds(0);
    return startMatchOverAutoReturnTimer({
      onTick: setMatchOverElapsedSeconds,
      onAutoReturn: () => onMatchOverRef.current?.()
    });
  }, [matchOverStatus]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    let disposed = false;
    let renderer: Renderer | null = null;
    let camera: CameraRig | null = null;
    let connection: GameConnection | null = null;
    let inputIntervalId: ReturnType<typeof setInterval> | null = null;
    let localPlayerId: string | null = null;
    let latestView: PlayerView | null = null;
    let latestWorldState: WorldState | null = null;
    let pendingSnapshot: NetArenaRoomState | null = null;
    let recentEvents: (FireEvent | HitEvent)[] = [];
    // Guards against overlapping `runTick()` calls if the Worker host is
    // slower than the input tick interval — a tick already in flight is
    // allowed to finish; we simply skip starting a new one until it does.
    let cheatTickInFlight = false;
    // Death sequence (§1): wall-clock ms timestamp the local player's death
    // was first observed this life, or `null` while alive/not yet dead this
    // `roundBreak`. Read every render frame to derive `deathFallProgress`
    // and fed into the active camera rig via the seam (`playDeathFall`) —
    // never a server-tick-derived value, since the ~0.8s fall is a one-shot
    // PRESENTATION effect the two clients do not need to agree on (unlike
    // the round-break freeze itself, which IS server-tick-derived).
    let deathObservedAtMs: number | null = null;
    let wasDeadLastFrame = false;

    async function start(): Promise<void> {
      try {
        renderer = new Renderer(canvas!);
        camera = createCameraRig();
        camera.attach({ scene: renderer.scene, canvas: canvas!, localPlayerId: '' });
        if (camera instanceof FirstPersonCamera) {
          camera.setShakeSource(() => renderer!.getShakeOffset());
        }

        connection = new GameConnection(gameServerUrl, {
          onState: (state) => {
            pendingSnapshot = state;
            latestWorldState = toWorldState(state);
            // Build wall meshes from the FIRST state that carries them.
            // `Renderer.buildMap` self-guards against running twice.
            //
            // BUG FIX: nothing called this before, so walls were never
            // rendered at all — the server still collided against them, so
            // players were blocked by obstacles they could not see. Sourcing
            // from the synced schema (rather than the `matchStart` message,
            // which only fires once BOTH seats are filled) means the arena is
            // visible immediately, including while waiting for an opponent.
            if (latestWorldState.map.walls.length > 0) {
              renderer?.buildMap(latestWorldState.map);
            }
            if (localPlayerId) {
              setHudReading(hudReadingFromNetState(state, localPlayerId));
              const opponentId = otherPlayerId(latestWorldState.playerOrder, localPlayerId);
              const usernames = usernamesFromNetState(state);
              setMatchOverlayReading(
                matchOverlayReadingFromWorldState(latestWorldState, localPlayerId, opponentId, usernames)
              );
              setScoreboardReading(scoreboardReadingFromWorldState(state, latestWorldState, localPlayerId, usernames));
            }
          },
          onView: (view) => {
            latestView = view;
          },
          onEvents: (events) => {
            recentEvents = recentEvents.concat(events);
          },
          onStatusChange,
          onLobbyCreated: (roomCode) => onLobbyCreatedRef.current?.(roomCode)
        });

        await connectByTarget(connection, joinTarget);
        localPlayerId = connection.sessionId;
        if (localPlayerId) renderer.setLocalPlayerId(localPlayerId);

        // Send input intent at the simulation's own tick rate — the camera never decides
        // what's sent (§7); this loop reads whatever the active rig currently reports.
        let inputTickCounter = 0;
        inputIntervalId = setInterval(() => {
          if (!connection || !camera) return;
          const intent = camera.getInputIntent();
          inputTickCounter += 1;
          const organicInput: PlayerInput = {
            tick: inputTickCounter,
            move: intent.move,
            yaw: intent.yaw,
            pitch: intent.pitch,
            fire: intent.fire,
            reload: intent.reload,
            jump: intent.jump
          };

          const host = workerHostRef.current;
          const view = latestView;
          const world = latestWorldState;

          // No script loaded, no view/world yet, or a tick already in
          // flight: send the honest input unchanged — the game must work
          // with no cheat (§7) and must never block the render/input loop
          // waiting on the sandbox.
          if (!host || !view || !world || !localPlayerId || cheatTickInFlight) {
            connection.sendInput(organicInput);
            return;
          }

          cheatTickInFlight = true;
          host
            .runTick({
              tick: inputTickCounter,
              view,
              me: view.self,
              state: world,
              organicInput
            })
            .then((outcome) => {
              cheatTickInFlight = false;
              if (!connection) return;
              if (outcome.kind === 'result') {
                // A cheat script never touches `reload` (not part of the
                // SDK's `act` surface) — preserve the organic reload
                // request regardless of what the sandbox returns.
                connection.sendInput({ ...outcome.input, reload: organicInput.reload });

                // Make an aim-assisting write VISIBLE to the player using it.
                //
                // `act.setViewAngle`/`nudgeAim` rewrite the outgoing input, so
                // the server has always aimed where the script pointed and
                // shots landed — but the player's own camera never turned, so
                // an aim assist was invisible to its own user (§6.2: a write
                // reshapes YOUR input; you should watch your crosshair get
                // dragged).
                //
                // Applied ONLY when the script actually changed the aim.
                // Comparing against the organic input this rig just produced
                // means an honest player — no script, or a script that only
                // reads (`wallhack`) or only fires (`triggerbot`) — never has
                // their mouse fought.
                const aimWasRewritten =
                  outcome.input.yaw !== organicInput.yaw ||
                  outcome.input.pitch !== organicInput.pitch;
                // A spinbot rewrites the TRANSMITTED yaw so enemies see a
                // spinning model, while the cheater's own view must stay
                // where their mouse put it — mirroring it locally would
                // spin their screen and make the cheat a handicap.
                const viewIsDecoupled = VIEW_DECOUPLED_SCRIPT_NAMES.includes(
                  loadedScriptNameRef.current ?? ''
                );
                if (aimWasRewritten && !viewIsDecoupled && camera) {
                  camera.setLook(outcome.input.yaw, outcome.input.pitch);
                }
              } else {
                // Forfeit (timeout/throw) or load error: fall back to the
                // honest input for this tick rather than hanging (§6.4) —
                // a forfeited sandbox is a lost round for cheat purposes,
                // not a frozen match.
                connection.sendInput(organicInput);
              }
            })
            .catch(() => {
              cheatTickInFlight = false;
              connection?.sendInput(organicInput);
            });
        }, 1000 / SIM_CONSTANTS.TICK_RATE_HZ);

        renderer.engine.runRenderLoop(() => {
          if (disposed || !renderer || !camera) return;
          const nowMs = performance.now();
          const dt = renderer.engine.getDeltaTime() / 1000;

          let newSnapshot = null;
          if (pendingSnapshot) {
            newSnapshot = { receivedAtMs: nowMs, state: toWorldState(pendingSnapshot) };
            pendingSnapshot = null;
          }

          renderer.update(
            { newSnapshot, latestView, recentEvents },
            nowMs,
            dt
          );
          recentEvents = [];

          // Root-cause fix (see firstPerson.ts's file header): feed the
          // authoritative/interpolated local-player position into the
          // active rig BEFORE rotation update, every render frame. Without
          // this the camera rotates in place but never tracks movement —
          // this line is what makes WASD visually do anything.
          const localPose = renderer.getLocalPlayerPose();
          if (localPose) {
            camera.setPosition(localPose.pos);
            // Face the way the server spawned us (seat 1 spawns at yaw π).
            // The rig applies this only on the first pose and never fights
            // the player's own mouse look afterwards.
            camera.adoptSpawnYaw(localPose.yaw);
          }

          // Death sequence (§1): the camera fall goes through the CameraRig
          // seam ONLY — `playDeathFall`/`resetDeathFall` — never reaching
          // into Babylon from this file.
          //
          // "Dead" cannot be read off live `health` during `roundBreak`:
          // `sim`'s `resolveRoundOver` respawns BOTH players (full health)
          // the instant `roundBreak` is entered (see `tick.ts`'s
          // `respawnPlayers` docblock — "so they're ready the instant
          // `active` begins"), so by the time this broadcast reaches the
          // client, `health` already reads full again. Instead, derive death
          // from the round-history entry the just-ended round appended: the
          // local player died THIS round iff that round had a winner and it
          // was the OTHER player (a draw/timer-expiry round has `winner ===
          // null` and never plays the death sequence — nobody died).
          const world = latestWorldState;
          const lastRound = world?.roundHistory[world.roundHistory.length - 1] ?? null;
          const localPlayerDiedLastRound = Boolean(
            lastRound && lastRound.winner !== null && lastRound.winner !== localPlayerId
          );
          const isDead = Boolean(world?.status === 'roundBreak' && localPlayerDiedLastRound);

          if (isDead && !wasDeadLastFrame) {
            deathObservedAtMs = nowMs;
          } else if (!isDead && wasDeadLastFrame) {
            deathObservedAtMs = null;
            camera.resetDeathFall();
            setDesaturated(false);
          }
          wasDeadLastFrame = isDead;

          // BUG FIX (playtest: "spawning back in should reset it but it
          // doesn't... the person spawns in with a tilted camera").
          //
          // The transition branch above is not enough on its own. `isDead` is
          // derived from `roundHistory`, whose last entry PERSISTS after the
          // round ends — so a player who lost the previous round can still
          // satisfy `localPlayerDiedLastRound` when the next round starts,
          // and the `isDead -> !isDead` edge that clears the tilt may never
          // fire cleanly. The result was a permanently tilted camera for the
          // rest of the match.
          //
          // Once a round is actually being played (or counting down to one),
          // nobody is dead by definition. Reset unconditionally rather than
          // depending on catching a single frame's edge — this is idempotent
          // (`resetDeathFall` just zeroes a number) and cannot get stuck.
          const roundIsLive = world?.status === 'active' || world?.status === 'countdown';
          if (roundIsLive) {
            deathObservedAtMs = null;
            camera.resetDeathFall();
            setDesaturated(false);
          }

          if (isDead && deathObservedAtMs !== null) {
            const elapsedSeconds = (nowMs - deathObservedAtMs) / 1000;
            camera.playDeathFall(deathFallProgress(elapsedSeconds));
            // `setState` with the same value is a documented no-op re-render
            // guard in React — safe to call every frame without checking a
            // (potentially stale, since this closure captures render-time
            // state) local flag first.
            setDesaturated(true);
          }

          camera.update(dt);
          renderer.render();

          // ESP is a CHEAT, not a feature: only draw it when the player has
          // actually loaded the wallhack reference script BY NAME. Drawing
          // it for "any script is loaded at all" (the previous gate) gave
          // every player who loaded a pure aimbot/triggerbot/spinbot a free
          // wallhack alongside it and made the view gate (§5) meaningless —
          // the whole premise is that seeing an enemy through a wall
          // requires actually running `mem.entities()` yourself, i.e.
          // loading `wallhack.ts` (or a script whose name matches it).
          if (workerHostRef.current && loadedScriptNameRef.current === ESP_SCRIPT_NAME) {
            drawEspFrame(camera, espCanvasRef.current, latestWorldState, localPlayerId);
          } else if (espCanvasRef.current) {
            // No script loaded, or a loaded script that isn't the wallhack
            // — make sure no stale overlay lingers.
            const ctx = espCanvasRef.current.getContext('2d');
            ctx?.clearRect(0, 0, espCanvasRef.current.width, espCanvasRef.current.height);
          }
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (!disposed) setFatalError(`Could not start the match: ${message}`);
      }
    }

    void start();

    return () => {
      disposed = true;
      if (inputIntervalId) clearInterval(inputIntervalId);
      camera?.dispose();
      connection?.leave();
      renderer?.dispose();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gameServerUrl, joinTarget]);

  return (
    <div className="game-view">
      <canvas ref={canvasRef} className={desaturated ? 'game-canvas game-canvas-desaturated' : 'game-canvas'} />
      <canvas ref={espCanvasRef} className="esp-overlay-canvas" />
      {/* Crosshair: without one there is no aim reference at all, which makes
          shooting feel unresponsive even when shots are landing. */}
      <div className="crosshair" aria-hidden="true" />
      {/* Pointer lock must be acquired by clicking the viewport before mouse
          look works. Nothing said so, so a player could be looking at a live
          match with no idea why the mouse did nothing. */}
      {!pointerLocked && (
        <div className="pointer-lock-prompt">
          <p>Click to play</p>
          <p className="pointer-lock-prompt-keys">WASD move · Mouse look · Left click fire · R reload · Esc release</p>
        </div>
      )}
      <Hud reading={hudReading} />
      {matchOverlayReading && (
        <>
          <RoundTimer reading={matchOverlayReading} />
          <MatchScore reading={matchOverlayReading} />
          <CountdownOverlay reading={matchOverlayReading} />
          <RoundBreakOverlay reading={matchOverlayReading} />
          <MatchOverScreen reading={matchOverlayReading} elapsedSecondsSinceMatchOver={matchOverElapsedSeconds} />
        </>
      )}
      <Scoreboard visible={scoreboardVisible} reading={scoreboardReading} />
      {fatalError && (
        <div className="game-error-overlay" role="alert">
          <p>{fatalError}</p>
        </div>
      )}
    </div>
  );
}

/** Dispatch to the right `GameConnection` method for the requested join flow (§7/Task #20 — see `JoinTarget`'s docblock for the three flows). */
async function connectByTarget(connection: GameConnection, target: JoinTarget): Promise<void> {
  switch (target.kind) {
    case 'create':
      return connection.create(target.playerId, target.username);
    case 'code':
      return connection.joinByCode(target.roomCode, target.playerId, target.username);
    case 'reservation':
      return connection.joinReservation(target.reservation);
    default: {
      const exhaustive: never = target;
      throw new Error(`Unknown join target: ${JSON.stringify(exhaustive)}`);
    }
  }
}

/**
 * Build an `HudReading` for the LOCAL player ONLY from a raw
 * `NetArenaRoomState` broadcast (§9 user-confirmed spec: "only show the
 * user's own health... along with gun and bullets" / own suspicion only).
 * Deliberately reads `state.players` keyed by `localPlayerId` alone — there
 * is no code path here that reads the opponent's entry for anything
 * rendered to the HUD. Returns `null` if the local player isn't in the
 * synced state yet (e.g. the very first broadcast before seating).
 */
function hudReadingFromNetState(state: NetArenaRoomState, localPlayerId: string): HudReading | null {
  const playersById = new Map(state.players);
  const self = playersById.get(localPlayerId);
  if (!self) return null;

  const suspicionById = new Map(state.suspicion);
  const suspicion = suspicionById.get(localPlayerId) ?? 0;

  return {
    health: self.health,
    maxHealth: SIM_CONSTANTS.MAX_HEALTH,
    weapon: self.weapon as HudReading['weapon'],
    ammoInMag: self.ammoInMag,
    ammoReserve: self.ammoReserve,
    reloadEndTick: self.reloadEndTick,
    currentTick: state.tick,
    suspicion,
    flagged: suspicion >= SUSPICION_FLAG_THRESHOLD
  };
}

/**
 * The other player's id, given the fixed two-player `playerOrder` and the
 * local player's own id. Returns `null` before the opponent has seated
 * (`playerOrder` still only contains the local id, or is empty this early).
 */
function otherPlayerId(playerOrder: readonly [string, string], localPlayerId: string): PlayerId | null {
  const other = playerOrder.find((id) => id && id !== localPlayerId);
  return other ?? null;
}

/**
 * Display name resolver for match UI (Task #22, extended by Task #23). The
 * local player always reads as "You" regardless of what the server's
 * `usernames` map holds for their own id (a player never needs to see their
 * own username reflected back at them). For any other id: the server's
 * sanitized `usernames` entry (`ArenaRoomState.usernames`,
 * §23) if present, else `matchLogic.ts`'s `shortenPlayerId` fallback — the
 * exact same fallback the Tab scoreboard itself uses
 * (`buildScoreboardRows`), so round-history/match-over copy and the
 * scoreboard table never disagree about what to call an unnamed opponent.
 */
function makeNameFor(localPlayerId: string | null, usernames: Readonly<Record<PlayerId, string>> = {}): (id: PlayerId) => string {
  return (id: PlayerId): string => {
    if (id === localPlayerId) return 'You';
    const name = usernames[id];
    return name && name.trim().length > 0 ? name : shortenPlayerId(id);
  };
}

/**
 * Build the `MatchOverlayReading` the countdown/round-timer/match-score/
 * round-break/match-over overlays render from — every timing field here is
 * read straight off already-authoritative `WorldState` (never invented
 * client-side), per `matchLogic.ts`'s file header. `usernames` (Task #23)
 * comes from the same synced `ArenaRoomState.usernames` map the scoreboard
 * reads, so "Round 2: Alice" and the scoreboard's "Alice" row never diverge.
 */
function matchOverlayReadingFromWorldState(
  world: WorldState,
  selfId: string,
  opponentId: PlayerId | null,
  usernames: Readonly<Record<PlayerId, string>>
): MatchOverlayReading {
  return {
    status: world.status,
    round: world.round,
    tick: world.tick,
    phaseEndTick: world.phaseEndTick,
    scores: world.scores,
    roundHistory: world.roundHistory,
    matchWinner: world.matchWinner,
    selfId,
    opponentId,
    nameFor: makeNameFor(selfId, usernames)
  };
}

/**
 * Extract this broadcast's per-player display names (Task #23) into a plain
 * record, straight off the synced schema's `ArenaRoomState.usernames` map —
 * already validated/sanitized server-side (`ArenaRoom.ts`'s
 * `displayName.ts`) before ever reaching the wire, so nothing client-side
 * needs to re-validate it. Built once per state broadcast and shared by both
 * `matchOverlayReadingFromWorldState` and `scoreboardReadingFromWorldState`
 * so round-history/match-over copy and the scoreboard table read the exact
 * same names.
 */
function usernamesFromNetState(net: NetArenaRoomState): Record<PlayerId, string> {
  const usernames: Record<string, string> = {};
  for (const [id, name] of net.usernames) usernames[id] = name;
  return usernames;
}

/**
 * Build the Tab-held scoreboard's reading (§5): kills/deaths/rounds-won/
 * suspicion for BOTH players, plus round history. Reads `state.suspicion`
 * (both entries, unlike `hudReadingFromNetState` which deliberately reads
 * only the local id) because the scoreboard is explicitly allowed to show
 * both players' suspicion per the task brief — never health, which this
 * function has no field for at all (`ScoreboardRow` carries none).
 */
function scoreboardReadingFromWorldState(
  net: NetArenaRoomState,
  world: WorldState,
  localPlayerId: string,
  usernames: Readonly<Record<PlayerId, string>>
): ScoreboardReading {
  const suspicion: Record<string, number> = {};
  for (const [id, v] of net.suspicion) suspicion[id] = v;

  const rows = buildScoreboardRows(
    world.playerOrder,
    localPlayerId,
    world.scores,
    world.kills,
    world.deaths,
    suspicion,
    usernames
  );
  return { rows, roundHistory: world.roundHistory, nameFor: makeNameFor(localPlayerId, usernames) };
}

/**
 * Draw one ESP overlay frame: true entities (`mem.entities()`, bypassing
 * the view gate entirely — §5, §6.1) projected through the ACTIVE camera's
 * real Babylon matrices, built into the camera-agnostic `CameraProjection`
 * shape `esp.ts` expects. No-ops when there is no world snapshot yet, no
 * local player id, or the active rig has no attached Babylon camera
 * (e.g. mid-teardown).
 */
function drawEspFrame(
  camera: CameraRig,
  espCanvas: HTMLCanvasElement | null,
  world: WorldState | null,
  localPlayerId: string | null
): void {
  if (!espCanvas || !world || !localPlayerId) return;
  const babylonCamera = camera.babylonCamera;
  if (!babylonCamera) return;

  const width = espCanvas.clientWidth || espCanvas.width;
  const height = espCanvas.clientHeight || espCanvas.height;
  if (width <= 0 || height <= 0) return;
  if (espCanvas.width !== width) espCanvas.width = width;
  if (espCanvas.height !== height) espCanvas.height = height;

  const ctx = espCanvas.getContext('2d');
  if (!ctx) return;
  ctx.clearRect(0, 0, width, height);

  const projection: CameraProjection = {
    viewMatrix: babylonCamera.getViewMatrix().m,
    projectionMatrix: babylonCamera.getProjectionMatrix().m,
    viewportWidthPx: width,
    viewportHeightPx: height
  };

  // Ground-truth read, exactly the sanctioned `mem.entities()` bypass — see
  // this file's header and `esp.ts`'s file header for why this must never
  // be conflated with `PlayerView.visibleEnemies`.
  const entities = createMemApi(world, localPlayerId).entities();
  drawEspOverlay(ctx, entities, localPlayerId, projection);
}
