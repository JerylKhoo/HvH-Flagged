import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchPlayerMatches, fetchReplay } from './replayApi.js';

function jsonResponse(body: unknown, status = 200): Response {
  return { ok: status >= 200 && status < 300, status, json: async () => body } as unknown as Response;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('fetchReplay', () => {
  it('resolves ok:true with the logs + initialState on success', async () => {
    const payload = {
      logs: [{ playerId: 'a', inputs: [{ tick: 0, move: { x: 0, z: 0 }, yaw: 0, pitch: 0, fire: false }] }],
      initialState: { rngSeed: 42, playerOrder: ['a', 'b'], startTick: 0 }
    };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ success: true, data: payload })));
    const result = await fetchReplay('http://localhost:3001', 'match-1');
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.data).toEqual(payload);
  });

  it('URL-encodes the match id', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(jsonResponse({ success: true, data: { logs: [{ playerId: 'a', inputs: [] }], initialState: null } }));
    vi.stubGlobal('fetch', fetchMock);
    await fetchReplay('http://localhost:3001', 'match/with slash');
    expect(fetchMock).toHaveBeenCalledWith('http://localhost:3001/replays/match%2Fwith%20slash', undefined);
  });

  it('surfaces a network failure with a real message', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
    const result = await fetchReplay('http://localhost:3001', 'match-1');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message.length).toBeGreaterThan(0);
  });

  it('treats an empty logs array as a not-found error, not a silent blank viewer', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ success: true, data: { logs: [], initialState: null } })));
    const result = await fetchReplay('http://localhost:3001', 'ghost-match');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toContain('ghost-match');
  });

  it('surfaces a non-2xx server error message', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ success: false, error: 'invalid match id' }, 400)));
    const result = await fetchReplay('http://localhost:3001', 'bad id');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toBe('invalid match id');
  });

  it('a match with no recorded initial state (e.g. a ladder match) still resolves ok, with initialState: null', async () => {
    const payload = { logs: [{ playerId: 'a', inputs: [{ tick: 0, move: { x: 0, z: 0 }, yaw: 0, pitch: 0, fire: false }] }], initialState: null };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ success: true, data: payload })));
    const result = await fetchReplay('http://localhost:3001', 'ladder-match');
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.data.initialState).toBeNull();
  });
});

describe('fetchPlayerMatches', () => {
  it('sends the bearer token and resolves the match rows', async () => {
    const rows = [
      {
        matchId: 'm1',
        opponentId: 'bob',
        opponentName: 'bob',
        result: 'won' as const,
        myScore: 12,
        opponentScore: 3,
        detectorVersion: 'v1',
        source: 'live' as const,
        playedAt: '2026-01-01T00:00:00.000Z',
        hasReplay: true
      }
    ];
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ success: true, data: rows }));
    vi.stubGlobal('fetch', fetchMock);

    const result = await fetchPlayerMatches('http://localhost:3001', 'alice', 'test-token');
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.data).toEqual(rows);
    expect(fetchMock).toHaveBeenCalledWith('http://localhost:3001/players/alice/matches', {
      headers: { Authorization: 'Bearer test-token' }
    });
  });

  it('surfaces a 403 (another player\'s history) as a real error message, not a crash', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(jsonResponse({ success: false, error: 'You may only view your own match history.' }, 403))
    );
    const result = await fetchPlayerMatches('http://localhost:3001', 'someone-else', 'test-token');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toContain('own match history');
  });
});
