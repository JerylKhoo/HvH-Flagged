/**
 * Pure, headlessly-testable formatting logic for the in-game HUD
 * (Task #19, user-confirmed spec):
 *
 *   "do not show the opponent's health... only show the user's own health
 *   in their hud along with gun and bullets"
 *
 * The HUD reads ONLY the local player's own `PlayerState` slice — health,
 * weapon, ammo (`mag | reserve`), and the player's OWN suspicion reading.
 * There is deliberately no function anywhere in this file that accepts an
 * opponent id or an "other player" record — the type signatures themselves
 * make rendering opponent data impossible from this module, not just a
 * convention a caller has to remember to follow. See `Hud.tsx` for the
 * component and `hudLogic.test.ts` for a shape-level assertion that
 * `HudReading` carries no opponent-shaped field.
 */

import type { WeaponId } from '@flagged/sim';

/** Weapon display names — extend alongside `WeaponId` if more weapons ship. */
const WEAPON_DISPLAY_NAMES: Record<WeaponId, string> = {
  rifle: 'Rifle'
};

/** Human-readable label for a weapon id, falling back to the raw id for forward-compat with an unrecognized value from the wire. */
export function weaponDisplayName(weapon: WeaponId): string {
  return WEAPON_DISPLAY_NAMES[weapon] ?? String(weapon);
}

/** Format ammo as `mag | reserve`, per the task's exact required shape (e.g. "24 | 48"). Never trusts negative/NaN network values — clamps to 0. */
export function formatAmmo(ammoInMag: number, ammoReserve: number): string {
  const mag = Number.isFinite(ammoInMag) ? Math.max(0, Math.round(ammoInMag)) : 0;
  const reserve = Number.isFinite(ammoReserve) ? Math.max(0, Math.round(ammoReserve)) : 0;
  return `${mag} | ${reserve}`;
}

/** Clamp a raw health value into the valid 0..maxHealth range — never trust the network value blindly (same discipline as `Gauges.tsx`'s `clampSuspicion`). */
export function clampHealth(health: number, maxHealth: number): number {
  if (!Number.isFinite(health)) return 0;
  return Math.min(maxHealth, Math.max(0, health));
}

/** Fraction (0..1) of max health remaining, for a health-bar fill width. */
export function healthFraction(health: number, maxHealth: number): number {
  if (maxHealth <= 0) return 0;
  return clampHealth(health, maxHealth) / maxHealth;
}

/**
 * True while a manual reload (bound to "R", §5 ammo model) is in progress
 * — `reloadEndTick` is a real future tick, not the sentinel `-1` "not
 * reloading" value. `currentTick` comes from the same authoritative
 * snapshot as `reloadEndTick` so this never depends on wall-clock time.
 */
export function isReloading(reloadEndTick: number, currentTick: number): boolean {
  return reloadEndTick >= 0 && currentTick < reloadEndTick;
}

/** Ticks remaining until a reload completes, floored at 0. Returns 0 (not reloading) when `reloadEndTick` is the `-1` sentinel. */
export function reloadTicksRemaining(reloadEndTick: number, currentTick: number): number {
  if (!isReloading(reloadEndTick, currentTick)) return 0;
  return reloadEndTick - currentTick;
}

/**
 * The complete, deliberately opponent-free shape the HUD renders from.
 * Every field describes the LOCAL player only. `hudReadingHasNoOpponentField`
 * in the test file introspects these exact key names to guard against a
 * future edit accidentally widening this shape to include enemy data.
 */
export interface HudReading {
  readonly health: number;
  readonly maxHealth: number;
  readonly weapon: WeaponId;
  readonly ammoInMag: number;
  readonly ammoReserve: number;
  readonly reloadEndTick: number;
  readonly currentTick: number;
  /** The local player's OWN live detector suspicion reading (§8/§9) — never the opponent's. */
  readonly suspicion: number;
  readonly flagged: boolean;
}

/** Keys an `HudReading` is allowed to carry — used by the test suite to assert no opponent-shaped field (e.g. `enemyHealth`, `opponentHealth`) is ever added. */
export const HUD_READING_KEYS = [
  'health',
  'maxHealth',
  'weapon',
  'ammoInMag',
  'ammoReserve',
  'reloadEndTick',
  'currentTick',
  'suspicion',
  'flagged'
] as const;
