import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchSavedScripts, saveScript } from './scriptsApi.js';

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

const sampleScript = {
  id: 'c1',
  playerId: 'p1',
  name: 'my-cheat',
  source: 'export default {};',
  createdAt: '2024-01-01T00:00:00.000Z',
  isActive: true
};

describe('fetchSavedScripts', () => {
  it('resolves ok:true with the list on success', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ success: true, data: [sampleScript] })));
    const result = await fetchSavedScripts('http://localhost:3001', 'p1');
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.data).toEqual([sampleScript]);
  });

  it('calls GET /players/:playerId/cheats with the encoded player id', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ success: true, data: [] }));
    vi.stubGlobal('fetch', fetchMock);
    await fetchSavedScripts('http://localhost:3001', 'p1/weird id');
    expect(fetchMock).toHaveBeenCalledWith('http://localhost:3001/players/p1%2Fweird%20id/cheats');
  });

  it('resolves ok:false when fetch rejects', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('network down')));
    const result = await fetchSavedScripts('http://localhost:3001', 'p1');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message.toLowerCase()).toContain('api server');
  });

  it('resolves ok:false on a non-2xx with the server error message', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ success: false, error: 'Invalid player id.' }, 400)));
    const result = await fetchSavedScripts('http://localhost:3001', 'p1');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toBe('Invalid player id.');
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
    const result = await fetchSavedScripts('http://localhost:3001', 'p1');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toContain('unreadable');
  });
});

describe('saveScript', () => {
  it('resolves ok:true with the saved record on success', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ success: true, data: sampleScript }, 201)));
    const result = await saveScript('http://localhost:3001', 'p1', 'my-cheat', 'export default {};');
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.data).toEqual(sampleScript);
  });

  it('sends playerId/name/source as JSON body to POST /cheats', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ success: true, data: sampleScript }, 201));
    vi.stubGlobal('fetch', fetchMock);
    await saveScript('http://localhost:3001', 'p1', 'my-cheat', 'export default {};');
    expect(fetchMock).toHaveBeenCalledWith(
      'http://localhost:3001/cheats',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({ 'content-type': 'application/json' }),
        body: JSON.stringify({ playerId: 'p1', name: 'my-cheat', source: 'export default {};' })
      })
    );
  });

  it('resolves ok:false with a real message when fetch rejects', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('network down')));
    const result = await saveScript('http://localhost:3001', 'p1', 'my-cheat', 'export default {};');
    expect(result.ok).toBe(false);
  });

  it('resolves ok:false on a 400 (invalid submission) with the server message', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ success: false, error: 'Invalid cheat submission.' }, 400)));
    const result = await saveScript('http://localhost:3001', 'p1', '', '');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toBe('Invalid cheat submission.');
  });
});
