import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  clampHealth,
  formatAmmo,
  healthFraction,
  HUD_READING_KEYS,
  isReloading,
  reloadTicksRemaining,
  weaponDisplayName
} from './hudLogic.js';

const here = dirname(fileURLToPath(import.meta.url));

describe('formatAmmo', () => {
  it('formats as "mag | reserve" per the task-required shape', () => {
    expect(formatAmmo(24, 48)).toBe('24 | 48');
  });

  it('formats a partially-spent magazine', () => {
    expect(formatAmmo(7, 24)).toBe('7 | 24');
  });

  it('formats an empty magazine and empty reserve', () => {
    expect(formatAmmo(0, 0)).toBe('0 | 0');
  });

  it('rounds fractional values (defensive — ammo is always integral in practice)', () => {
    expect(formatAmmo(23.9, 47.1)).toBe('24 | 47');
  });

  it('clamps negative/NaN network values to 0 rather than trusting them', () => {
    expect(formatAmmo(-5, Number.NaN)).toBe('0 | 0');
  });
});

describe('weaponDisplayName', () => {
  it('maps "rifle" to a human-readable label', () => {
    expect(weaponDisplayName('rifle')).toBe('Rifle');
  });
});

describe('clampHealth', () => {
  it('passes through an in-range value', () => {
    expect(clampHealth(55, 100)).toBe(55);
  });

  it('clamps above max down to max', () => {
    expect(clampHealth(150, 100)).toBe(100);
  });

  it('clamps below 0 up to 0', () => {
    expect(clampHealth(-10, 100)).toBe(0);
  });

  it('treats NaN/Infinity as 0, never trusting an untrusted network value', () => {
    expect(clampHealth(Number.NaN, 100)).toBe(0);
    expect(clampHealth(Number.POSITIVE_INFINITY, 100)).toBe(0);
  });
});

describe('healthFraction', () => {
  it('computes the fraction of max health remaining', () => {
    expect(healthFraction(50, 100)).toBe(0.5);
    expect(healthFraction(100, 100)).toBe(1);
    expect(healthFraction(0, 100)).toBe(0);
  });

  it('returns 0 when maxHealth is non-positive (defensive divide-by-zero guard)', () => {
    expect(healthFraction(50, 0)).toBe(0);
  });
});

describe('isReloading / reloadTicksRemaining', () => {
  it('is not reloading when reloadEndTick is the -1 sentinel', () => {
    expect(isReloading(-1, 100)).toBe(false);
    expect(reloadTicksRemaining(-1, 100)).toBe(0);
  });

  it('is reloading while currentTick is before reloadEndTick', () => {
    expect(isReloading(150, 100)).toBe(true);
    expect(reloadTicksRemaining(150, 100)).toBe(50);
  });

  it('is not reloading once currentTick reaches reloadEndTick', () => {
    expect(isReloading(100, 100)).toBe(false);
    expect(reloadTicksRemaining(100, 100)).toBe(0);
  });

  it('is not reloading once currentTick passes reloadEndTick', () => {
    expect(isReloading(90, 100)).toBe(false);
    expect(reloadTicksRemaining(90, 100)).toBe(0);
  });
});

describe('HudReading shape — never carries opponent data', () => {
  it('HUD_READING_KEYS contains no opponent/enemy-shaped field name', () => {
    const suspiciousPatterns = /enemy|opponent|other|away|remote/i;
    for (const key of HUD_READING_KEYS) {
      expect(key).not.toMatch(suspiciousPatterns);
    }
  });

  it('HUD_READING_KEYS is exactly the own-player fields the task requires (health, weapon, ammo, reload, own suspicion) — no more, no less', () => {
    expect([...HUD_READING_KEYS].sort()).toEqual(
      ['ammoInMag', 'ammoReserve', 'currentTick', 'flagged', 'health', 'maxHealth', 'reloadEndTick', 'suspicion', 'weapon'].sort()
    );
  });
});

describe('Hud.tsx source — structurally cannot render opponent health (source-guard, matching this repo\'s established technique for browser-only components, see GameView.wiring.test.ts)', () => {
  /** Strip `/** ... *\/`-style block comments and `//` line comments before scanning — doc comments are allowed to mention "opponent" when explaining a design decision (see Hud.tsx's own file header); this guard cares about the CODE, not the prose describing it. */
  function stripComments(source: string): string {
    return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  }

  it('does not reference any opponent/enemy field in the executable code (comments excluded)', () => {
    const code = stripComments(readFileSync(resolve(here, './Hud.tsx'), 'utf8'));
    // The component must only ever destructure/read from a single `reading`
    // prop typed as `HudReading` (opponent-free by construction) — assert
    // there is no second player-shaped prop or opponent/enemy identifier
    // used anywhere in the component's actual code.
    expect(code).not.toMatch(/opponent/i);
    expect(code).not.toMatch(/enemyHealth/i);
    expect(code).not.toMatch(/visibleEnemies/i);
  });

  it('imports HudReading (the opponent-free shape) as its prop type', () => {
    const source = readFileSync(resolve(here, './Hud.tsx'), 'utf8');
    expect(source).toMatch(/HudReading/);
  });
});
