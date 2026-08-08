import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchMe, login, logout, signup } from './authApi.js';

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body
  } as unknown as Response;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('signup', () => {
  it('resolves ok:true with the session on success', async () => {
    const session = { user: { id: 'u1', username: 'alice', playerId: 'p1', createdAt: '2024-01-01' }, token: 'tok' };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ success: true, data: session }, 201)));
    const result = await signup('http://localhost:3001', 'alice', 'password123');
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.data).toEqual(session);
  });

  it('sends username/password as JSON body with a Content-Type header', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ success: true, data: {} }, 201));
    vi.stubGlobal('fetch', fetchMock);
    await signup('http://localhost:3001', 'alice', 'password123');
    expect(fetchMock).toHaveBeenCalledWith(
      'http://localhost:3001/auth/signup',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ username: 'alice', password: 'password123' })
      })
    );
  });

  it('resolves ok:false with the server error message on a 409 (duplicate username)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(jsonResponse({ success: false, error: 'That username is already taken.' }, 409))
    );
    const result = await signup('http://localhost:3001', 'alice', 'password123');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toBe('That username is already taken.');
  });

  it('resolves ok:false with a real message when fetch rejects (server unreachable)', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('network down')));
    const result = await signup('http://localhost:3001', 'alice', 'password123');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message.toLowerCase()).toContain('api server');
  });

  it('resolves ok:false when the response body is not valid JSON', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => {
          throw new Error('bad json');
        }
      } as unknown as Response)
    );
    const result = await signup('http://localhost:3001', 'alice', 'password123');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toContain('unreadable');
  });
});

describe('login', () => {
  it('resolves ok:true with the session on success', async () => {
    const session = { user: { id: 'u1', username: 'alice', playerId: 'p1', createdAt: '2024-01-01' }, token: 'tok' };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ success: true, data: session })));
    const result = await login('http://localhost:3001', 'alice', 'password123');
    expect(result.ok).toBe(true);
  });

  it('surfaces the generic error message verbatim on a 401 (never a distinguishing detail)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(jsonResponse({ success: false, error: 'Invalid username or password.' }, 401))
    );
    const result = await login('http://localhost:3001', 'alice', 'wrong');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toBe('Invalid username or password.');
  });

  it('surfaces a rate-limit message on a 429', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(jsonResponse({ success: false, error: 'Too many login attempts. Please try again shortly.' }, 429))
    );
    const result = await login('http://localhost:3001', 'alice', 'wrong');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toMatch(/too many/i);
  });
});

describe('logout', () => {
  it('resolves ok:true on success', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ success: true, data: { loggedOut: true } })));
    const result = await logout('http://localhost:3001');
    expect(result.ok).toBe(true);
  });
});

describe('fetchMe', () => {
  it('sends the token as a Bearer Authorization header', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse({ success: true, data: { userId: 'u1', playerId: 'p1', username: 'alice' } })
    );
    vi.stubGlobal('fetch', fetchMock);
    await fetchMe('http://localhost:3001', 'my-token');
    expect(fetchMock).toHaveBeenCalledWith(
      'http://localhost:3001/auth/me',
      expect.objectContaining({ headers: { Authorization: 'Bearer my-token' } })
    );
  });

  it('resolves ok:false on a 401 (expired/invalid token)', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ success: false, error: 'Session is invalid or has expired.' }, 401)));
    const result = await fetchMe('http://localhost:3001', 'bad-token');
    expect(result.ok).toBe(false);
  });
});
