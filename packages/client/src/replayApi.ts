/**
 * Fetch helpers for the replay viewer (Task #25). Same never-throw
 * `{ ok, ... }` contract as `leaderboardApi.ts`/`auth/authApi.ts` — every
 * failure path (network error, non-2xx, unreadable body) resolves rather
 * than throws, so a caller never needs a try/catch around a render-path
 * fetch, and a dropped API server always surfaces a real message instead
 * of a blank screen.
 */

import type { PlayerId } from '@flagged/sim';
import type { PlayerReplayLog, ReplayInitialStateInfo } from './replayLogic.js';

interface ApiEnvelope<T> {
  readonly success: boolean;
  readonly data?: T;
  readonly error?: string;
}

export type FetchResult<T> = { readonly ok: true; readonly data: T } | { readonly ok: false; readonly message: string };

async function getJson<T>(url: string, token?: string): Promise<FetchResult<T>> {
  let response: Response;
  try {
    response = await fetch(url, token ? { headers: { Authorization: `Bearer ${token}` } } : undefined);
  } catch {
    return { ok: false, message: 'Could not reach the API server. Is it running?' };
  }

  let body: ApiEnvelope<T>;
  try {
    body = (await response.json()) as ApiEnvelope<T>;
  } catch {
    return { ok: false, message: 'API returned an unreadable response.' };
  }

  if (!response.ok || !body.success || body.data === undefined) {
    return { ok: false, message: body.error ?? `Request failed (status ${response.status}).` };
  }

  return { ok: true, data: body.data };
}

/** One row of `GET /players/:playerId/matches` — mirrors `packages/api/src/matches.ts`'s `PlayerMatchRow`. */
export interface PlayerMatchRow {
  readonly matchId: string;
  readonly opponentId: PlayerId;
  readonly opponentName: string;
  readonly result: 'won' | 'lost' | 'flagged';
  readonly myScore: number;
  readonly opponentScore: number;
  readonly detectorVersion: string;
  readonly source: 'ladder' | 'live';
  readonly playedAt: string;
  readonly hasReplay: boolean;
}

/**
 * `GET /players/:playerId/matches` (Task #25's match list — "no need to
 * remember or input match id"): the logged-in player's own match history,
 * auth-gated server-side. `token` is the session bearer token from
 * `useSession`/`AuthSession` — required, since the endpoint 401s without one.
 */
export async function fetchPlayerMatches(
  apiUrl: string,
  playerId: PlayerId,
  token: string
): Promise<FetchResult<readonly PlayerMatchRow[]>> {
  return getJson<readonly PlayerMatchRow[]>(`${apiUrl}/players/${encodeURIComponent(playerId)}/matches`, token);
}

/** The full payload `GET /replays/:matchId` returns: every player's tick log, plus the match's starting state (null if never recorded — e.g. a ladder match, see `replayLogic.ts`'s file header). */
export interface ReplayPayload {
  readonly logs: readonly PlayerReplayLog[];
  readonly initialState: ReplayInitialStateInfo | null;
}

/** `GET /replays/:matchId` — the recorded input log(s) plus starting-state facts for full 3D reconstruction. */
export async function fetchReplay(apiUrl: string, matchId: string): Promise<FetchResult<ReplayPayload>> {
  const result = await getJson<ReplayPayload>(`${apiUrl}/replays/${encodeURIComponent(matchId)}`);
  if (!result.ok) return result;
  if (result.data.logs.length === 0) {
    return { ok: false, message: `No replay found for match "${matchId}".` };
  }
  return result;
}
