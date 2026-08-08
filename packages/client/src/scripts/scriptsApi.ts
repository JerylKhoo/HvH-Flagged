/**
 * Fetch helpers for the Scripts section's "save/list scripts" backing
 * store (Task #19). There is no separate "scripts" table server-side —
 * per the contracts this task must code against, saved scripts ARE
 * submitted cheats (`packages/api/src/submissions.ts`'s `cheats` table),
 * reusing `POST /cheats` (save/submit) and `GET /players/:playerId/cheats`
 * (list). Never invents a new endpoint. Same never-throw `{ ok, ... }`
 * contract as `leaderboardApi.ts`/`replayApi.ts`/`authApi.ts` — every
 * failure path resolves rather than throws.
 */

export interface SavedScript {
  readonly id: string;
  readonly playerId: string;
  readonly name: string;
  readonly source: string;
  readonly createdAt: string;
  readonly isActive: boolean;
}

interface ApiEnvelope<T> {
  readonly success: boolean;
  readonly data?: T;
  readonly error?: string;
}

export type ScriptsApiResult<T> = { readonly ok: true; readonly data: T } | { readonly ok: false; readonly message: string };

/** `GET /players/:playerId/cheats` — every script this player has saved, most recent first. */
export async function fetchSavedScripts(apiUrl: string, playerId: string): Promise<ScriptsApiResult<readonly SavedScript[]>> {
  let response: Response;
  try {
    response = await fetch(`${apiUrl}/players/${encodeURIComponent(playerId)}/cheats`);
  } catch {
    return { ok: false, message: 'Could not reach the API server. Is it running?' };
  }

  let body: ApiEnvelope<readonly SavedScript[]>;
  try {
    body = (await response.json()) as ApiEnvelope<readonly SavedScript[]>;
  } catch {
    return { ok: false, message: 'API returned an unreadable response.' };
  }

  if (!response.ok || !body.success || body.data === undefined) {
    return { ok: false, message: body.error ?? `Request failed (status ${response.status}).` };
  }
  return { ok: true, data: body.data };
}

/** `POST /cheats` — save a new script under `playerId` (§18: the real player identity, never invented/hardcoded). */
export async function saveScript(
  apiUrl: string,
  playerId: string,
  name: string,
  source: string
): Promise<ScriptsApiResult<SavedScript>> {
  let response: Response;
  try {
    response = await fetch(`${apiUrl}/cheats`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ playerId, name, source })
    });
  } catch {
    return { ok: false, message: 'Could not reach the API server. Is it running?' };
  }

  let body: ApiEnvelope<SavedScript>;
  try {
    body = (await response.json()) as ApiEnvelope<SavedScript>;
  } catch {
    return { ok: false, message: 'API returned an unreadable response.' };
  }

  if (!response.ok || !body.success || body.data === undefined) {
    return { ok: false, message: body.error ?? `Request failed (status ${response.status}).` };
  }
  return { ok: true, data: body.data };
}
