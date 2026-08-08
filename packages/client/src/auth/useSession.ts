/**
 * React hook owning the client-side auth session (Task #18). Persists to
 * `localStorage` (via `sessionStorage.ts`) so a page refresh doesn't force
 * a re-login, and re-validates the stored token against `GET /auth/me` on
 * mount so an expired/revoked token is caught immediately rather than
 * silently trusted until the first authenticated request fails.
 *
 * Deliberately a small, self-contained hook in its own file/directory
 * (`src/auth/`) rather than folded into the client shell — Task #19 is
 * rewriting `main.tsx`/the app shell concurrently; this hook only needs
 * `apiUrl` as a prop, so it can be wired into whatever shell shape that
 * task lands with a single `useSession(apiUrl)` call plus passing
 * `session.token` into API calls that need auth.
 */

import { useCallback, useEffect, useState } from 'react';
import { fetchMe, login as loginRequest, logout as logoutRequest, signup as signupRequest, type AuthSession } from './authApi.js';
import { clearStoredSession, loadStoredSession, saveStoredSession } from './sessionStorage.js';

export interface UseSessionResult {
  readonly session: AuthSession | null;
  /** True while the initial stored-token validation (or a login/signup call) is in flight. */
  readonly isLoading: boolean;
  /** Set on the most recent failed signup/login attempt; cleared on the next attempt or successful auth. */
  readonly error: string | null;
  readonly signup: (username: string, password: string) => Promise<boolean>;
  readonly login: (username: string, password: string) => Promise<boolean>;
  readonly logout: () => void;
}

export function useSession(apiUrl: string): UseSessionResult {
  const [session, setSession] = useState<AuthSession | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // On mount: if a session was persisted from a previous visit, re-validate
  // it against the server before trusting it (an expired/tampered token
  // must not silently appear "logged in" client-side).
  useEffect(() => {
    let cancelled = false;

    async function validateStoredSession(): Promise<void> {
      const stored = loadStoredSession(window.localStorage);
      if (!stored) {
        if (!cancelled) setIsLoading(false);
        return;
      }
      const result = await fetchMe(apiUrl, stored.token);
      if (cancelled) return;
      if (result.ok) {
        setSession(stored);
      } else {
        clearStoredSession(window.localStorage);
      }
      setIsLoading(false);
    }

    void validateStoredSession();
    return () => {
      cancelled = true;
    };
  }, [apiUrl]);

  const signup = useCallback(
    async (username: string, password: string): Promise<boolean> => {
      setIsLoading(true);
      setError(null);
      const result = await signupRequest(apiUrl, username, password);
      setIsLoading(false);
      if (!result.ok) {
        setError(result.message);
        return false;
      }
      saveStoredSession(window.localStorage, result.data);
      setSession(result.data);
      return true;
    },
    [apiUrl]
  );

  const login = useCallback(
    async (username: string, password: string): Promise<boolean> => {
      setIsLoading(true);
      setError(null);
      const result = await loginRequest(apiUrl, username, password);
      setIsLoading(false);
      if (!result.ok) {
        setError(result.message);
        return false;
      }
      saveStoredSession(window.localStorage, result.data);
      setSession(result.data);
      return true;
    },
    [apiUrl]
  );

  const logout = useCallback((): void => {
    clearStoredSession(window.localStorage);
    setSession(null);
    setError(null);
    // Fire-and-forget: logout is a stateless-token no-op server-side (see
    // authApi.ts's doc comment); the client-side state clear above is what
    // actually "logs the user out". No need to block the UI on the network
    // round trip, and a failed request here shouldn't re-show a logged-out
    // user's session.
    void logoutRequest(apiUrl);
  }, [apiUrl]);

  return { session, isLoading, error, signup, login, logout };
}
