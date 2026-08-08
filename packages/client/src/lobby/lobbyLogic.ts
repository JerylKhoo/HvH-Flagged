/**
 * Pure, headlessly-testable logic backing the Play menu's three lobby flows
 * (§7, Task #19/#20 contract): Create Lobby, Join Lobby, Random
 * Matchmaking. Kept separate from the React components in this directory
 * so the room-code normalization and error-mapping rules — both
 * load-bearing per the task brief ("client MUST trim+uppercase before
 * sending"; "show the user the specific reason, not a generic failed") —
 * are unit-testable without a browser or a running Colyseus server.
 *
 * MIRRORS (does not import) `packages/server/src/lobbyCode.ts` /
 * `lobbyErrors.ts`: the client package must never import server code
 * (ARCHITECTURE.md's import graph — client and server talk only over the
 * network), so the normalization rule and the `[CODE]`-prefix parsing
 * scheme are duplicated here deliberately, matching the same contract
 * `net.ts`'s file header already documents for the room-protocol strings.
 */

/** Same alphabet as `packages/server/src/lobbyCode.ts` — Crockford-ish, excludes ambiguous 0/O/1/I/L. Used only for input validation UX (length/charset hinting), never to generate a code client-side (the server is the sole generator). */
export const ROOM_CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
export const ROOM_CODE_LENGTH = 6;

/**
 * Trim + uppercase a user-typed room code before it is sent to the server.
 * Colyseus's `.filterBy(['roomCode'])` matching is case-sensitive server
 * side, so a client that sends "abcd12" will never match a room registered
 * as "ABCD12" — this normalization is load-bearing, not cosmetic.
 */
export function normalizeRoomCode(raw: string): string {
  return raw.trim().toUpperCase();
}

/** True once a normalized code is non-empty and looks like a real code (right length, in-alphabet chars) — used only to enable/disable the Join button early, never as a substitute for the server's authoritative check. */
export function isPlausibleRoomCode(normalized: string): boolean {
  if (normalized.length !== ROOM_CODE_LENGTH) return false;
  return [...normalized].every((ch) => ROOM_CODE_ALPHABET.includes(ch));
}

// ---------------------------------------------------------------------------
// Join-error mapping (mirrors packages/server/src/lobbyErrors.ts)
// ---------------------------------------------------------------------------

export type LobbyJoinErrorCode = 'CODE_NOT_FOUND' | 'LOBBY_FULL' | 'MATCH_ALREADY_STARTED' | 'UNKNOWN';

export interface ParsedLobbyJoinError {
  readonly code: LobbyJoinErrorCode;
  readonly message: string;
}

const CODE_PREFIX_RE = /^\[(CODE_NOT_FOUND|LOBBY_FULL|MATCH_ALREADY_STARTED)\]\s*/;

const FALLBACK_MESSAGES: Record<Exclude<LobbyJoinErrorCode, 'UNKNOWN'>, string> = {
  CODE_NOT_FOUND: 'No lobby found with that code. Double-check it with your friend.',
  LOBBY_FULL: 'That lobby is already full.',
  MATCH_ALREADY_STARTED: 'That match has already started.'
};

/**
 * Recover `{ code, message }` from a `MatchMakeError.message` (or any raw
 * `Error.message`) produced by the server's `LobbyJoinError` — see
 * `packages/server/src/lobbyErrors.ts`'s docblock for exactly how the
 * `[CODE]` prefix survives the trip through Colyseus's matchmaking HTTP
 * layer. Never throws: an unparseable message (e.g. a network-level
 * failure, or the server being unreachable) falls back to `UNKNOWN` with
 * the original text so the caller can still show *something* real rather
 * than crash trying to parse it.
 */
export function parseLobbyJoinError(rawMessage: string): ParsedLobbyJoinError {
  const message = rawMessage || 'Failed to join the lobby.';
  const match = CODE_PREFIX_RE.exec(message);
  if (!match) return { code: 'UNKNOWN', message };
  const code = match[1] as Exclude<LobbyJoinErrorCode, 'UNKNOWN'>;
  const stripped = message.slice(match[0].length);
  return { code, message: stripped || FALLBACK_MESSAGES[code] };
}

/** Turn any thrown join failure (a `MatchMakeError`, a plain `Error`, or a non-Error throw) into a parsed, user-facing shape. Never throws itself. */
export function describeLobbyJoinFailure(err: unknown): ParsedLobbyJoinError {
  const rawMessage = err instanceof Error ? err.message : String(err);
  return parseLobbyJoinError(rawMessage);
}

// ---------------------------------------------------------------------------
// Random matchmaking state machine (queued -> matched -> consume -> leave)
// ---------------------------------------------------------------------------

export type MatchmakingState =
  | { readonly kind: 'idle' }
  | { readonly kind: 'connecting' }
  | { readonly kind: 'queued' }
  | { readonly kind: 'matched' }
  | { readonly kind: 'error'; readonly message: string }
  | { readonly kind: 'cancelled' };

export type MatchmakingEvent =
  | { readonly type: 'START' }
  | { readonly type: 'QUEUED' }
  | { readonly type: 'MATCHED' }
  | { readonly type: 'FAILED'; readonly message: string }
  | { readonly type: 'CANCEL' };

/**
 * Pure transition function for the matchmaking search UI (§7 "Random
 * Matchmaking... Give the user a visible searching state and a cancel").
 * Modeled as an explicit reducer (rather than ad hoc `useState` calls
 * scattered through the component) so every transition — including the
 * ones that only matter under a real server (queued -> matched) — is
 * exercised by a headless test without needing a live `MatchmakingRoom`.
 *
 * Deliberately does NOT model "consume the SeatReservation" or "leave the
 * matchmaking room" as states of their own: those are side effects the
 * caller performs upon entering `matched` (see `MatchmakingLobby.tsx`),
 * not additional UI states — the task brief's "queued -> matched -> consume
 * -> leave" sequence is the call order the component performs when it sees
 * `matched`, not a fourth/fifth state a user would ever perceive.
 */
export function matchmakingReducer(state: MatchmakingState, event: MatchmakingEvent): MatchmakingState {
  switch (event.type) {
    case 'START':
      return { kind: 'connecting' };
    case 'QUEUED':
      // Only a 'connecting' search can become 'queued' — an event arriving
      // after cancellation/error/match must not resurrect a stale search.
      return state.kind === 'connecting' ? { kind: 'queued' } : state;
    case 'MATCHED':
      return state.kind === 'connecting' || state.kind === 'queued' ? { kind: 'matched' } : state;
    case 'FAILED':
      return { kind: 'error', message: event.message };
    case 'CANCEL':
      return state.kind === 'matched' ? state : { kind: 'cancelled' };
    default:
      return state;
  }
}

export const INITIAL_MATCHMAKING_STATE: MatchmakingState = { kind: 'idle' };
