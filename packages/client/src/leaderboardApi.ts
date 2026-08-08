/**
 * Fetch helpers for `packages/api`'s leaderboard + cheats endpoints
 * (§7.5, §9). Same never-throw `{ ok, ... }` contract as `Editor.tsx`'s
 * `requestGeneratedCheat` — every failure path (network error, non-2xx,
 * unreadable body) resolves rather than throws, so a caller never needs a
 * try/catch around a render-path fetch, and a dropped API server always
 * surfaces a real message instead of a blank leaderboard.
 */

import type { CheatRecord } from './leaderboardTypes.js';
import type { LeaderboardResponse, LeaderboardRow, PlayerRowResponse } from './leaderboardLogic.js';

interface ApiEnvelope<T> {
  readonly success: boolean;
  readonly data?: T;
  readonly error?: string;
}

export type FetchResult<T> = { readonly ok: true; readonly data: T } | { readonly ok: false; readonly message: string };

async function fetchJson<T>(url: string): Promise<FetchResult<T>> {
  let response: Response;
  try {
    response = await fetch(url);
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

/** `GET /leaderboard` — the ranked table (§7.5). */
export async function fetchLeaderboard(apiUrl: string, limit = 50, offset = 0): Promise<FetchResult<LeaderboardResponse>> {
  return fetchJson<LeaderboardResponse>(`${apiUrl}/leaderboard?limit=${limit}&offset=${offset}`);
}

/** `GET /leaderboard/:playerId` — one player's row (used to refresh detail state; the table already carries most of this). */
export async function fetchPlayerRow(apiUrl: string, playerId: string): Promise<FetchResult<PlayerRowResponse>> {
  return fetchJson<PlayerRowResponse>(`${apiUrl}/leaderboard/${encodeURIComponent(playerId)}`);
}

/** `GET /players/:playerId/cheats` — public cheats, the community artifact from the pitch (§7.5's "clicking a player shows their public cheats"). */
export async function fetchPlayerCheats(apiUrl: string, playerId: string): Promise<FetchResult<readonly CheatRecord[]>> {
  return fetchJson<readonly CheatRecord[]>(`${apiUrl}/players/${encodeURIComponent(playerId)}/cheats`);
}

export type { LeaderboardResponse, LeaderboardRow, PlayerRowResponse };
