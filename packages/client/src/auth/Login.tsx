/**
 * Signup/login screen gating the app (Task #18). A small, self-contained
 * component — only depends on `useSession`'s callbacks/state via props, no
 * dependency on the surrounding app shell — so it can be dropped into
 * whatever shape Task #19's client shell rewrite lands (e.g. rendered
 * before the lobby when `session` is null) with minimal coupling.
 *
 * Mirrors `Lobby.tsx`'s conventions: plain controlled inputs, a status
 * line for errors, disable-while-loading.
 */

import { useState } from 'react';

export type AuthMode = 'login' | 'signup';

export interface LoginProps {
  readonly mode: AuthMode;
  readonly onModeChange: (mode: AuthMode) => void;
  readonly onSubmit: (username: string, password: string) => Promise<boolean>;
  readonly isLoading: boolean;
  readonly error: string | null;
}

export function Login({ mode, onModeChange, onSubmit, isLoading, error }: LoginProps): JSX.Element {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');

  const handleSubmit = (event: React.FormEvent): void => {
    event.preventDefault();
    if (!username.trim() || !password) return;
    void onSubmit(username.trim(), password);
  };

  return (
    <div className="auth-screen">
      <h1>FLAGGED</h1>
      <p className="auth-subtitle">
        {mode === 'login' ? 'Log in to continue.' : 'Create an account to start playing.'}
      </p>
      <form onSubmit={handleSubmit} className="auth-form">
        <input
          type="text"
          value={username}
          onChange={(e) => setUsername(e.target.value)}
          placeholder="Username"
          maxLength={32}
          autoFocus
          disabled={isLoading}
          autoComplete="username"
        />
        {mode === 'signup' && (
          <p className="auth-hint">3–32 characters: letters, numbers, “_” or “-”.</p>
        )}
        <input
          type="password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          placeholder="Password"
          maxLength={72}
          disabled={isLoading}
          autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
        />
        {/* Signup-only: the server enforces these, and a user who cannot see
            them just gets rejected with no idea why. Login shows nothing —
            hinting at password rules there would leak them for existing
            accounts and is useless anyway (the password is already set). */}
        {mode === 'signup' && <p className="auth-hint">At least 8 characters.</p>}
        <button type="submit" disabled={isLoading || !username.trim() || !password}>
          {isLoading ? 'Please wait…' : mode === 'login' ? 'Log in' : 'Sign up'}
        </button>
      </form>
      {error && (
        <p className="auth-status" role="alert">
          {error}
        </p>
      )}
      <button
        type="button"
        className="auth-mode-toggle"
        onClick={() => onModeChange(mode === 'login' ? 'signup' : 'login')}
        disabled={isLoading}
      >
        {mode === 'login' ? "Don't have an account? Sign up" : 'Already have an account? Log in'}
      </button>
    </div>
  );
}
