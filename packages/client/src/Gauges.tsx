/**
 * Score + live suspicion gauges per player (§9) — "the audience's window
 * into the detector arms race." Always visible alongside the 3D viewport.
 *
 * Suspicion is the live detector output (§8: a 0..1-ish score the server
 * computes per player over a sliding tick window; flagged = round DQ).
 * This component does not compute suspicion itself — it is fed
 * `GaugeReading[]` by whichever caller owns the network wiring (Task #4's
 * `GameView.tsx`/`net.ts`, not this file — see the task brief's "do not
 * touch" list). Keeping the pure threshold/severity logic exported and
 * side-effect-free (`classifySuspicion`, `didCrossThreshold`) is what makes
 * "threshold-crossing is visually obvious" independently testable without a
 * browser (see `Gauges.test.ts`).
 */

import { useEffect, useRef, useState } from 'react';

// ---------------------------------------------------------------------------
// Tunable constants (no hardcoded magic numbers elsewhere in this file)
// ---------------------------------------------------------------------------

/** Suspicion is reported on a 0..1 scale by the detector (§8). */
export const SUSPICION_MIN = 0;
export const SUSPICION_MAX = 1;

/** At/above this fraction, a player is one detector tick from a flag — "warning" band. */
export const SUSPICION_WARN_THRESHOLD = 0.6;
/** At/above this fraction, the round-ending flag has landed (§8: "flag = round disqualification"). */
export const SUSPICION_FLAG_THRESHOLD = 0.85;

/** How long the threshold-crossing flash animation plays, ms. Drives the CSS class lifetime. */
const CROSSING_FLASH_DURATION_MS = 1400;

const SEVERITY_COLOR: Record<SuspicionSeverity, string> = {
  safe: '#39d97a',
  warn: '#e8c93a',
  flagged: '#e0473f'
};

// ---------------------------------------------------------------------------
// Pure logic — testable headlessly (see Gauges.test.ts)
// ---------------------------------------------------------------------------

export type SuspicionSeverity = 'safe' | 'warn' | 'flagged';

/** Clamp a raw suspicion reading into the valid 0..1 range — never trust the network value blindly. */
export function clampSuspicion(value: number): number {
  if (!Number.isFinite(value)) return SUSPICION_MIN;
  return Math.min(SUSPICION_MAX, Math.max(SUSPICION_MIN, value));
}

/** Map a suspicion fraction to a discrete severity band, per the thresholds above. */
export function classifySuspicion(value: number): SuspicionSeverity {
  const clamped = clampSuspicion(value);
  if (clamped >= SUSPICION_FLAG_THRESHOLD) return 'flagged';
  if (clamped >= SUSPICION_WARN_THRESHOLD) return 'warn';
  return 'safe';
}

/** The color a gauge should render at for a given suspicion severity. */
export function severityColor(severity: SuspicionSeverity): string {
  return SEVERITY_COLOR[severity];
}

/**
 * True exactly when `next` crosses INTO a higher (or equal-but-different)
 * severity band than `previous` — the dramatic beat the spec calls out
 * ("make threshold-crossing visually obvious"). Crossing back down is never
 * a "crossing" event (no flash on de-escalation) — only escalation is a
 * beat worth flagging to the audience.
 */
export function didCrossThreshold(previous: number | null, next: number): boolean {
  if (previous === null) return false;
  const prevSeverity = classifySuspicion(previous);
  const nextSeverity = classifySuspicion(next);
  const rank: Record<SuspicionSeverity, number> = { safe: 0, warn: 1, flagged: 2 };
  return rank[nextSeverity] > rank[prevSeverity];
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

/** One player's gauge reading for a single render frame. */
export interface GaugeReading {
  readonly playerId: string;
  /** Display name/label; falls back to `playerId` if a caller has no nicer label yet. */
  readonly label: string;
  readonly score: number;
  /** Raw 0..1 detector suspicion output for this player, this tick (§8). */
  readonly suspicion: number;
  /** True once this player has been flagged (round DQ) — rendered as a persistent hard state, not just a threshold color. */
  readonly flagged: boolean;
}

export interface GaugesProps {
  readonly readings: readonly GaugeReading[];
}

/**
 * Renders one row per player: score + a suspicion meter. A meter that
 * newly crosses into a higher severity band gets a `.gauge-flash` class for
 * `CROSSING_FLASH_DURATION_MS`, driving the "obviously dramatic" crossing
 * beat via CSS (see `index.css`'s `.gauge-flash` keyframes).
 */
export function Gauges({ readings }: GaugesProps): JSX.Element {
  return (
    <div className="gauges" role="group" aria-label="Score and suspicion">
      {readings.map((reading) => (
        <PlayerGauge key={reading.playerId} reading={reading} />
      ))}
    </div>
  );
}

function PlayerGauge({ reading }: { readonly reading: GaugeReading }): JSX.Element {
  const suspicion = clampSuspicion(reading.suspicion);
  const severity = reading.flagged ? 'flagged' : classifySuspicion(suspicion);
  const previousSuspicionRef = useRef<number | null>(null);
  const [flashing, setFlashing] = useState(false);

  useEffect(() => {
    const previous = previousSuspicionRef.current;
    if (didCrossThreshold(previous, suspicion)) {
      setFlashing(true);
      const timer = setTimeout(() => setFlashing(false), CROSSING_FLASH_DURATION_MS);
      previousSuspicionRef.current = suspicion;
      return () => clearTimeout(timer);
    }
    previousSuspicionRef.current = suspicion;
    return undefined;
  }, [suspicion]);

  const meterClassName = ['gauge-meter-fill', flashing ? 'gauge-flash' : null].filter(Boolean).join(' ');

  return (
    <div className={`gauge-row gauge-severity-${severity}`}>
      <div className="gauge-label">
        <span className="gauge-player-name">{reading.label}</span>
        {reading.flagged && (
          <span className="gauge-flagged-badge" role="alert">
            FLAGGED
          </span>
        )}
      </div>
      <div className="gauge-score" aria-label={`${reading.label} score`}>
        {reading.score}
      </div>
      <div
        className="gauge-meter"
        role="meter"
        aria-label={`${reading.label} suspicion`}
        aria-valuemin={SUSPICION_MIN}
        aria-valuemax={SUSPICION_MAX}
        aria-valuenow={Number(suspicion.toFixed(3))}
      >
        <div
          className={meterClassName}
          style={{ width: `${suspicion * 100}%`, backgroundColor: severityColor(severity) }}
        />
      </div>
    </div>
  );
}
