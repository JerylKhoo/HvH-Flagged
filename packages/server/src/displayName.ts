/**
 * Server-side validation for a client-supplied display name (Task #23 — Tab
 * scoreboard usernames). `net.ts` forwards the account's `username` as a
 * join option alongside the existing `playerId`; it is client-supplied text
 * arriving at a network boundary, so it must be validated here exactly like
 * any other inbound field (§5/§7 hard rule: never trust magnitudes or shapes
 * off the wire) — never trusted, never allowed to crash the room.
 *
 * The length cap (32) mirrors `packages/api/src/schemas.ts`'s `usernameSchema`
 * so a real account's username always round-trips unchanged; this function
 * does NOT enforce that schema's charset/min-length rules, though, because a
 * display name arriving here is not necessarily a validated account username
 * (see the two-tier fallback below) — it only needs to be safe to render in
 * a plain-text HTML table cell, not a valid signup credential.
 */

/** Matches `usernameSchema`'s `.max(32, ...)` in `packages/api/src/schemas.ts` — keep these in sync. */
export const DISPLAY_NAME_MAX_LENGTH = 32;

/** Smallest char code kept by `stripControlChars` — everything below this (0x00-0x1F) is a C0 control character. */
const MIN_PRINTABLE_CHAR_CODE = 0x20;
/** The DEL character (0x7F) — also stripped even though it's above the C0 range. */
const DEL_CHAR_CODE = 0x7f;

/**
 * Remove ASCII control characters (C0 range + DEL) — implemented as an
 * explicit char-code filter rather than a regex literal containing raw
 * control bytes, so this source file itself never carries unprintable
 * characters. A client could otherwise pad a short name with control bytes
 * to dodge the length cap's intent, or inject a newline into server logs/UI
 * text.
 */
function stripControlChars(input: string): string {
  let result = '';
  for (const ch of input) {
    const code = ch.codePointAt(0) ?? 0;
    if (code < MIN_PRINTABLE_CHAR_CODE || code === DEL_CHAR_CODE) continue;
    result += ch;
  }
  return result;
}

/**
 * Sanitize one client-supplied display name candidate. Returns `null` if the
 * input is not a usable display name at all (wrong type, empty after
 * trimming, or entirely control/whitespace characters) — callers must fall
 * back to a session-id-derived label in that case (see
 * `ArenaRoom.ts`'s `onJoin`), never render `null`/`undefined` directly.
 *
 * Deliberately permissive on charset (unlike `packages/api`'s signup
 * `usernameSchema`, which restricts to `[a-zA-Z0-9_-]`): a spectator/bot/
 * legacy client, or a future non-account guest flow, may send a display name
 * that never passed account signup validation. This function's only job is
 * "safe to put in a scoreboard cell" — trim, cap length, strip control
 * characters — not "is a valid account username."
 */
export function sanitizeDisplayName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;

  const trimmed = stripControlChars(raw).trim();
  if (trimmed.length === 0) return null;

  return trimmed.slice(0, DISPLAY_NAME_MAX_LENGTH);
}

/**
 * Shortened session-id fallback label, used whenever no valid display name
 * is available (missing, empty, non-string, or a spectator/bot/legacy
 * client that never sent one) — mirrors the truncation `GameView.tsx`'s
 * previous client-only `makeNameFor` used, kept here too so the SERVER's
 * own `usernames` map never carries a raw, un-shortened session id either.
 */
export function fallbackDisplayName(sessionId: string): string {
  return sessionId.length > 8 ? `${sessionId.slice(0, 8)}…` : sessionId;
}
