/**
 * Pure (DOM-free-testable) persistence helpers for the auth session, kept
 * separate from `useSession.ts`'s React hook so the storage-key contract
 * and JSON parsing can be unit tested without a React renderer (this
 * package's vitest config only runs pure `.ts` logic, not `.tsx`
 * components — see `packages/client/vitest.config.ts`).
 *
 * Storage: `localStorage`, not a cookie — this is a Bearer-token scheme
 * (the token is sent explicitly via `Authorization` header, see
 * `authApi.ts`), not a cookie-session scheme, so there's no CSRF surface
 * from using localStorage here the way there would be for an
 * automatically-sent cookie.
 */

import type { AuthSession } from './authApi.js';

export const SESSION_STORAGE_KEY = 'flagged.session.v1';

export function loadStoredSession(storage: Pick<Storage, 'getItem'>): AuthSession | null {
  const raw = storage.getItem(SESSION_STORAGE_KEY);
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      'token' in parsed &&
      'user' in parsed &&
      typeof (parsed as { token: unknown }).token === 'string'
    ) {
      return parsed as AuthSession;
    }
    return null;
  } catch {
    return null;
  }
}

export function saveStoredSession(storage: Pick<Storage, 'setItem'>, session: AuthSession): void {
  storage.setItem(SESSION_STORAGE_KEY, JSON.stringify(session));
}

export function clearStoredSession(storage: Pick<Storage, 'removeItem'>): void {
  storage.removeItem(SESSION_STORAGE_KEY);
}
