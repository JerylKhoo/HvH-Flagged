/**
 * Unit tests for the display-name validation boundary (Task #23). Covers
 * exactly the boundary cases the task brief calls out: over-long, empty,
 * non-string, whitespace-only — plus the fallback label used when no valid
 * name is available.
 */

import { describe, expect, it } from 'vitest';
import { DISPLAY_NAME_MAX_LENGTH, fallbackDisplayName, sanitizeDisplayName } from '../src/displayName.js';

describe('sanitizeDisplayName', () => {
  it('trims surrounding whitespace', () => {
    expect(sanitizeDisplayName('  Alice  ')).toBe('Alice');
  });

  it('caps length at DISPLAY_NAME_MAX_LENGTH (32, matching the auth schema)', () => {
    expect(DISPLAY_NAME_MAX_LENGTH).toBe(32);
    const tooLong = 'a'.repeat(200);
    const result = sanitizeDisplayName(tooLong);
    expect(result).not.toBeNull();
    expect(result!.length).toBe(DISPLAY_NAME_MAX_LENGTH);
    expect(result).toBe('a'.repeat(32));
  });

  it('accepts a name exactly at the cap unchanged', () => {
    const exact = 'b'.repeat(32);
    expect(sanitizeDisplayName(exact)).toBe(exact);
  });

  it('rejects an empty string as null', () => {
    expect(sanitizeDisplayName('')).toBeNull();
  });

  it('rejects a whitespace-only string as null', () => {
    expect(sanitizeDisplayName('   ')).toBeNull();
    expect(sanitizeDisplayName('\t\n  \t')).toBeNull();
  });

  it('rejects non-string input as null (never trust the wire shape)', () => {
    expect(sanitizeDisplayName(undefined)).toBeNull();
    expect(sanitizeDisplayName(null)).toBeNull();
    expect(sanitizeDisplayName(123)).toBeNull();
    expect(sanitizeDisplayName({ username: 'Alice' })).toBeNull();
    expect(sanitizeDisplayName(['Alice'])).toBeNull();
    expect(sanitizeDisplayName(true)).toBeNull();
  });

  it('strips control characters (including ones used to pad past the cap) before measuring length', () => {
    const withControlChars = `Alice${'\x00'.repeat(50)}`;
    expect(sanitizeDisplayName(withControlChars)).toBe('Alice');
  });

  it('strips embedded newlines/tabs so a display name can never inject a line break into rendered UI/logs', () => {
    expect(sanitizeDisplayName('Ali\nce')).toBe('Alice');
    expect(sanitizeDisplayName('Ali\tce')).toBe('Alice');
  });

  it('is null when a name becomes empty after stripping control characters', () => {
    expect(sanitizeDisplayName('\x00\x01\x02')).toBeNull();
  });

  it('preserves ordinary printable punctuation and unicode (permissive charset — not the account signup schema)', () => {
    expect(sanitizeDisplayName('xX_Sn1per_Xx')).toBe('xX_Sn1per_Xx');
    expect(sanitizeDisplayName('日本語プレイヤー')).toBe('日本語プレイヤー');
    expect(sanitizeDisplayName("O'Brien")).toBe("O'Brien");
  });
});

describe('fallbackDisplayName', () => {
  it('shortens a long Colyseus-style session id to 8 chars + ellipsis', () => {
    expect(fallbackDisplayName('IFJmLTbZxyz123')).toBe('IFJmLTbZ…');
  });

  it('leaves a short id unchanged', () => {
    expect(fallbackDisplayName('abc123')).toBe('abc123');
  });

  it('leaves an id exactly at the 8-char threshold unchanged', () => {
    expect(fallbackDisplayName('12345678')).toBe('12345678');
  });
});
