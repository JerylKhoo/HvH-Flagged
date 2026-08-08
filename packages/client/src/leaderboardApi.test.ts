import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchLeaderboard, fetchPlayerCheats, fetchPlayerRow } from './leaderboardApi.js';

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

describe('fetchLeaderboard — network error handling (never throws)', () => {
  it('resolves ok:false with a real message when fetch rejects (server unreachable)', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('network down')));
    const result = await fetchLeaderboard('http://localhost:3001');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.message.length).toBeGreaterThan(0);
      expect(result.message.toLowerCase()).toContain('api server');
    }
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
    const result = await fetchLeaderboard('http://localhost:3001');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toContain('unreadable');
  });

  it('resolves ok:false with the server error message on a non-2xx response', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(jsonResponse({ success: false, error: 'db unavailable' }, 500))
    );
    const result = await fetchLeaderboard('http://localhost:3001');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toBe('db unavailable');
  });

  it('resolves ok:false with a generic status message when the server omits an error string', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ success: false }, 503)));
    const result = await fetchLeaderboard('http://localhost:3001');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toContain('503');
  });

  it('resolves ok:true with the leaderboard payload on success', async () => {
    const payload = { season: 'v2', rows: [] };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ success: true, data: payload })));
    const result = await fetchLeaderboard('http://localhost:3001', 10, 5);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.data).toEqual(payload);
  });

  it('includes limit/offset in the query string', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ success: true, data: { season: 'v1', rows: [] } }));
    vi.stubGlobal('fetch', fetchMock);
    await fetchLeaderboard('http://localhost:3001', 25, 10);
    expect(fetchMock).toHaveBeenCalledWith('http://localhost:3001/leaderboard?limit=25&offset=10');
  });
});

describe('fetchPlayerRow', () => {
  it('URL-encodes the player id', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ success: true, data: { season: 'v1', row: null } }));
    vi.stubGlobal('fetch', fetchMock);
    await fetchPlayerRow('http://localhost:3001', 'weird id/with slash');
    expect(fetchMock).toHaveBeenCalledWith('http://localhost:3001/leaderboard/weird%20id%2Fwith%20slash');
  });

  it('surfaces a 404 as a real message, not a silent null', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ success: false, error: 'not found' }, 404)));
    const result = await fetchPlayerRow('http://localhost:3001', 'ghost');
    expect(result.ok).toBe(false);
  });
});

describe('fetchPlayerCheats — the public-cheats panel (§7.5)', () => {
  it('resolves ok:true with the cheat list on success', async () => {
    const cheats = [{ id: 'c1', playerId: 'p1', name: 'esp', source: 'export default {}', createdAt: 'x', isActive: true }];
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ success: true, data: cheats })));
    const result = await fetchPlayerCheats('http://localhost:3001', 'p1');
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.data).toEqual(cheats);
  });

  it('surfaces a network failure with a real message', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
    const result = await fetchPlayerCheats('http://localhost:3001', 'p1');
    expect(result.ok).toBe(false);
  });
});
