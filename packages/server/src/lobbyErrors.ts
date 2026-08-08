/**
 * Distinct, actionable error codes for the lobby-by-code join flow (§7,
 * Task #20). A generic "failed to join" message makes user error (typo'd
 * code, friend already started) look like a server bug — so every rejected
 * join carries a stable machine-readable `code` plus a human-readable
 * `message`, both serialized into the `Error` thrown from
 * `ArenaRoom.onAuth` (static). Colyseus's matchmaking HTTP layer forwards
 * `Error.message` verbatim to the client as `MatchMakeError.message`
 * (`colyseus.js`'s `Client.createMatchMakeRequest`), so `message` is exactly
 * what a UI's `catch` block sees — `code` is additionally embedded as a
 * `[CODE]` prefix (parsed back out by `parseLobbyJoinError`) since
 * `MatchMakeError.code` is a Colyseus protocol error code, not ours, and
 * `onAuth`'s thrown `Error` has no room to carry a second field through that
 * pipe.
 */

export type LobbyJoinErrorCode = 'CODE_NOT_FOUND' | 'LOBBY_FULL' | 'MATCH_ALREADY_STARTED';

const LOBBY_JOIN_ERROR_MESSAGES: Record<LobbyJoinErrorCode, string> = {
  CODE_NOT_FOUND: 'No lobby found with that code. Double-check it with your friend.',
  LOBBY_FULL: 'That lobby is already full.',
  MATCH_ALREADY_STARTED: 'That match has already started.'
};

/** Machine-parseable prefix embedded in the thrown `Error.message` — see module docblock. */
const CODE_PREFIX_RE = /^\[(CODE_NOT_FOUND|LOBBY_FULL|MATCH_ALREADY_STARTED)\]\s*/;

export class LobbyJoinError extends Error {
  readonly code: LobbyJoinErrorCode;

  constructor(code: LobbyJoinErrorCode) {
    super(`[${code}] ${LOBBY_JOIN_ERROR_MESSAGES[code]}`);
    this.name = 'LobbyJoinError';
    this.code = code;
  }
}

/**
 * Client-side (or test-side) helper: recover the structured `{ code,
 * message }` shape from a `MatchMakeError`/`Error.message` string produced
 * by `LobbyJoinError`. Falls back to a generic code if the message wasn't
 * one of ours (e.g. a network-level failure) so callers never have to
 * special-case "unparseable" separately from "unknown error".
 */
export function parseLobbyJoinError(message: string): { code: LobbyJoinErrorCode | 'UNKNOWN'; message: string } {
  const match = CODE_PREFIX_RE.exec(message);
  if (!match) return { code: 'UNKNOWN', message };
  const code = match[1] as LobbyJoinErrorCode;
  return { code, message: message.slice(match[0].length) };
}
