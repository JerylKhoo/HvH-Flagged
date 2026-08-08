/**
 * Detector adjudication seam (§7.5, §8, dependency note in Task #9's brief).
 *
 * `packages/api`'s async ladder (`ladder.ts`) needs to adjudicate headless
 * matches, but the actual detector (feature extraction + GBM inference) is
 * being built in parallel by Task #7 (detector) and Task #8 (inference
 * runtime) inside `packages/server/src/detector.ts`. This file defines the
 * CONTRACT those tasks must conform to, plus a deterministic stub so the
 * ladder is fully testable today without blocking on their work.
 *
 * Task #7/#8: implement `Detector.adjudicate` against this exact signature
 * (either directly, or via a thin wrapper around `server/detector.ts`'s
 * feature extraction + inference). Do not change the shape of
 * `DetectorAdjudication` without updating every caller in `ladder.ts` and
 * `ranking.ts`.
 */

import type { PlayerId, TickEvent } from '@flagged/sim';

/** One player's full recorded input/action stream for a match, keyed by tick. */
export interface PlayerInputLog {
  readonly playerId: PlayerId;
  /** Every `PlayerInput` this player sent, in tick order (see `replayStore.ts`). */
  readonly inputs: readonly {
    readonly tick: number;
    readonly move: { readonly x: number; readonly z: number };
    readonly yaw: number;
    readonly pitch: number;
    readonly fire: boolean;
  }[];
  /** The tick-indexed events this player was involved in (fires/hits/kills), for feature extraction (§8). */
  readonly events: readonly TickEvent[];
}

/** Per-player adjudication result for one match. */
export interface DetectorAdjudication {
  readonly playerId: PlayerId;
  /** True if this player's stream crossed the flag threshold — round DQ regardless of score (§7.5). */
  readonly flagged: boolean;
  /** Raw suspicion score in [0, 1], for the live gauge (§9) and leaderboard display. */
  readonly suspicion: number;
}

/**
 * The seam Tasks #7/#8 implement. `adjudicate` takes both players' input
 * logs for one completed match and returns a per-player verdict. Runs
 * server-side only (§2, §8) — this interface has no client-facing
 * counterpart.
 */
export interface Detector {
  readonly version: string;
  adjudicate(logs: readonly PlayerInputLog[]): Promise<readonly DetectorAdjudication[]>;
}

/**
 * Deterministic stub detector so `ladder.ts` is fully testable before
 * Tasks #7/#8 land. Flags a player when their `act`-style signal — approximated
 * here as fire-rate density (fires per tick) exceeding a fixed threshold —
 * looks inhuman. This is intentionally crude (no real feature extraction);
 * it exists ONLY to exercise the ladder/ranking pipeline end-to-end. Swap
 * in the real implementation by constructing `HttpDetector` (below) or any
 * other `Detector` once §8 ships.
 */
export class StubDetector implements Detector {
  readonly version: string;
  private readonly fireRateFlagThreshold: number;

  constructor(options?: { readonly version?: string; readonly fireRateFlagThreshold?: number }) {
    this.version = options?.version ?? 'stub-v0';
    this.fireRateFlagThreshold = options?.fireRateFlagThreshold ?? 0.5;
  }

  async adjudicate(logs: readonly PlayerInputLog[]): Promise<readonly DetectorAdjudication[]> {
    return logs.map((log) => {
      const fireCount = log.inputs.filter((i) => i.fire).length;
      const totalTicks = Math.max(1, log.inputs.length);
      const fireRate = fireCount / totalTicks;
      const suspicion = Math.min(1, fireRate / this.fireRateFlagThreshold);
      return {
        playerId: log.playerId,
        flagged: suspicion >= 1,
        suspicion
      };
    });
  }
}

/**
 * HTTP client adapter for calling a real detector service (e.g. the
 * inference runtime Task #8 stands up) once it exists. Kept here — not
 * implemented against any real endpoint yet — so `ladder.ts` can depend on
 * the `Detector` interface only and swap implementations with zero changes
 * to callers. Task #8: point `endpointUrl` at your service and this
 * adapter should work as-is, assuming your service accepts/returns exactly
 * `PlayerInputLog[]` / `DetectorAdjudication[]` as JSON.
 */
export class HttpDetector implements Detector {
  readonly version: string;
  private readonly endpointUrl: string;

  constructor(options: { readonly endpointUrl: string; readonly version: string }) {
    this.endpointUrl = options.endpointUrl;
    this.version = options.version;
  }

  async adjudicate(logs: readonly PlayerInputLog[]): Promise<readonly DetectorAdjudication[]> {
    const response = await fetch(this.endpointUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ logs })
    });
    if (!response.ok) {
      throw new Error(`Detector service responded with status ${response.status}`);
    }
    const body: unknown = await response.json();
    if (!Array.isArray(body)) {
      throw new Error('Detector service returned a non-array adjudication payload');
    }
    return body as readonly DetectorAdjudication[];
  }
}
