import { describe, expect, it } from 'vitest';
import { clearStoredSession, loadStoredSession, saveStoredSession, SESSION_STORAGE_KEY } from './sessionStorage.js';
import type { AuthSession } from './authApi.js';

/** Minimal in-memory Storage stand-in — this package's vitest config runs in a `node` environment (no real `localStorage`), matching `leaderboardApi.test.ts`'s DOM-free approach. */
function makeFakeStorage(): Storage {
  const store = new Map<string, string>();
  return {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value);
    },
    removeItem: (key: string) => {
      store.delete(key);
    },
    clear: () => store.clear(),
    key: () => null,
    length: 0
  } as unknown as Storage;
}

const sampleSession: AuthSession = {
  user: { id: 'u1', username: 'alice', playerId: 'p1', createdAt: '2024-01-01T00:00:00.000Z' },
  token: 'signed-token-value'
};

describe('sessionStorage', () => {
  it('returns null when nothing is stored', () => {
    const storage = makeFakeStorage();
    expect(loadStoredSession(storage)).toBeNull();
  });

  it('round-trips a saved session', () => {
    const storage = makeFakeStorage();
    saveStoredSession(storage, sampleSession);
    expect(loadStoredSession(storage)).toEqual(sampleSession);
  });

  it('stores under the expected key', () => {
    const storage = makeFakeStorage();
    saveStoredSession(storage, sampleSession);
    expect(storage.getItem(SESSION_STORAGE_KEY)).toBeTruthy();
  });

  it('clears a stored session', () => {
    const storage = makeFakeStorage();
    saveStoredSession(storage, sampleSession);
    clearStoredSession(storage);
    expect(loadStoredSession(storage)).toBeNull();
  });

  it('returns null for corrupted JSON rather than throwing', () => {
    const storage = makeFakeStorage();
    storage.setItem(SESSION_STORAGE_KEY, 'not valid json{{{');
    expect(loadStoredSession(storage)).toBeNull();
  });

  it('returns null for a valid-JSON but shape-mismatched value', () => {
    const storage = makeFakeStorage();
    storage.setItem(SESSION_STORAGE_KEY, JSON.stringify({ nope: true }));
    expect(loadStoredSession(storage)).toBeNull();
  });
});
