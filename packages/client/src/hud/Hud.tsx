/**
 * In-game HUD (Task #19, user-confirmed spec — see `hudLogic.ts`'s file
 * header for the exact quote). Renders ONLY the local player's own health,
 * weapon, ammo (`mag | reserve`), a reload indicator, and the local
 * player's OWN suspicion gauge. There is no prop on this component that
 * could carry opponent data — `HudProps.reading` is `hudLogic.ts`'s
 * `HudReading`, which is opponent-free by construction (see that file's
 * header and `hudLogic.test.ts`'s shape guard).
 *
 * Replaces the old `Gauges.tsx` two-player suspicion/score panel inside
 * the match view — this component is the ENTIRE in-game overlay for the
 * user's own status. The old both-players `Gauges` component still exists
 * for the leaderboard/spectator-style displays elsewhere if ever needed,
 * but `GameView.tsx` no longer mounts it.
 */

import {
  clampHealth,
  formatAmmo,
  healthFraction,
  isReloading,
  reloadTicksRemaining,
  weaponDisplayName,
  type HudReading
} from './hudLogic.js';
import { classifySuspicion, clampSuspicion, severityColor, SUSPICION_MAX, SUSPICION_MIN } from '../Gauges.js';

export interface HudProps {
  /** The local player's own reading only — see this file's header. `null` before the first server snapshot arrives (nothing to show yet). */
  readonly reading: HudReading | null;
}

export function Hud({ reading }: HudProps): JSX.Element | null {
  if (!reading) return null;

  const health = clampHealth(reading.health, reading.maxHealth);
  const healthPct = healthFraction(reading.health, reading.maxHealth) * 100;
  const reloading = isReloading(reading.reloadEndTick, reading.currentTick);
  const ticksLeft = reloadTicksRemaining(reading.reloadEndTick, reading.currentTick);
  const suspicion = clampSuspicion(reading.suspicion);
  const severity = reading.flagged ? 'flagged' : classifySuspicion(suspicion);

  return (
    <div className="hud" role="group" aria-label="Your status">
      <div className="hud-health">
        <div className="hud-health-bar" role="meter" aria-label="Your health" aria-valuemin={0} aria-valuemax={reading.maxHealth} aria-valuenow={health}>
          <div className="hud-health-fill" style={{ width: `${healthPct}%` }} />
        </div>
        <span className="hud-health-value">{Math.round(health)}</span>
      </div>

      <div className="hud-weapon">
        <span className="hud-weapon-name">{weaponDisplayName(reading.weapon)}</span>
        <span className="hud-ammo">{formatAmmo(reading.ammoInMag, reading.ammoReserve)}</span>
        {reloading && (
          <span className="hud-reload-indicator" role="status">
            Reloading… {(ticksLeft / 30).toFixed(1)}s
          </span>
        )}
      </div>

      <div className={`hud-suspicion hud-suspicion-${severity}`}>
        <span className="hud-suspicion-label">Suspicion</span>
        <div
          className="hud-suspicion-meter"
          role="meter"
          aria-label="Your suspicion"
          aria-valuemin={SUSPICION_MIN}
          aria-valuemax={SUSPICION_MAX}
          aria-valuenow={Number(suspicion.toFixed(3))}
        >
          <div className="hud-suspicion-fill" style={{ width: `${suspicion * 100}%`, backgroundColor: severityColor(severity) }} />
        </div>
        {reading.flagged && (
          <span className="hud-flagged-badge" role="alert">
            FLAGGED
          </span>
        )}
      </div>
    </div>
  );
}
