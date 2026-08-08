/**
 * Fetch helpers for `packages/api`'s auth endpoints (Task #18: signup,
 * login, logout, "who am I"). Same never-throw `{ ok, ... }` contract as
 * `leaderboardApi.ts`/`replayApi.ts` — every failure path (network error,
 * non-2xx, unreadable body) resolves rather than throws, so callers never
 * need a try/catch around a render-path fetch.
 *
 * This file is deliberately self-contained (no dependency on `net.ts`'s
 * Colyseus wiring, no dependency on client UI shell files) so it can land
 * independently of Task #19's client shell rewrite — see `useSession.ts`
 * and `Login.tsx` in this same directory for the same reasoning.
 */

export interface AuthUser {
  readonly id: string;
  readonly username: string;
  readonly playerId: string;
  readonly createdAt: string;
}

export interface AuthSession {
  readonly user: AuthUser;
  readonly token: string;
}

interface ApiEnvelope<T> {
  readonly success: boolean;
  readonly data?: T;
  readonly error?: string;
}

export type AuthResult<T> = { readonly ok: true; readonly data: T } | { readonly ok: false; readonly message: string };

async function postJson<T>(url: string, body: unknown, token?: string): Promise<AuthResult<T>> {
  let response: Response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {})
      },
      body: JSON.stringify(body)
    });
  } catch {
    return { ok: false, message: 'Could not reach the API server. Is it running?' };
  }

  let parsed: ApiEnvelope<T>;
  try {
    parsed = (await response.json()) as ApiEnvelope<T>;
  } catch {
    return { ok: false, message: 'API returned an unreadable response.' };
  }

  if (!response.ok || !parsed.success || parsed.data === undefined) {
    return { ok: false, message: parsed.error ?? `Request failed (status ${response.status}).` };
  }

  return { ok: true, data: parsed.data };
}

async function getJson<T>(url: string, token: string): Promise<AuthResult<T>> {
  let response: Response;
  try {
    response = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  } catch {
    return { ok: false, message: 'Could not reach the API server. Is it running?' };
  }

  let parsed: ApiEnvelope<T>;
  try {
    parsed = (await response.json()) as ApiEnvelope<T>;
  } catch {
    return { ok: false, message: 'API returned an unreadable response.' };
  }

  if (!response.ok || !parsed.success || parsed.data === undefined) {
    return { ok: false, message: parsed.error ?? `Request failed (status ${response.status}).` };
  }

  return { ok: true, data: parsed.data };
}

/** `POST /auth/signup` — creates a user + linked player, returns a signed session token. */
export async function signup(apiUrl: string, username: string, password: string): Promise<AuthResult<AuthSession>> {
  return postJson<AuthSession>(`${apiUrl}/auth/signup`, { username, password });
}

/** `POST /auth/login` — returns the SAME generic error message for an unknown username and a wrong password (never a distinguishing signal). */
export async function login(apiUrl: string, username: string, password: string): Promise<AuthResult<AuthSession>> {
  return postJson<AuthSession>(`${apiUrl}/auth/login`, { username, password });
}

/** `POST /auth/logout` — stateless token contract: always succeeds server-side; the caller is responsible for discarding its stored token (see `useSession.ts`). */
export async function logout(apiUrl: string): Promise<AuthResult<{ loggedOut: boolean }>> {
  return postJson<{ loggedOut: boolean }>(`${apiUrl}/auth/logout`, {});
}

/** `GET /auth/me` — validates the token server-side and returns the identity it carries. Used on app load to confirm a stored token is still valid before trusting it. */
export async function fetchMe(
  apiUrl: string,
  token: string
): Promise<AuthResult<{ userId: string; playerId: string; username: string }>> {
  return getJson<{ userId: string; playerId: string; username: string }>(`${apiUrl}/auth/me`, token);
}
