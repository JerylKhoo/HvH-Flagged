/**
 * `reviewApi.ts`'s fetch contract (Task #28). Same discipline as
 * `replayApi.test.ts`/`leaderboardApi.test.ts`: every branch resolves
 * `{ ok, ... }` rather than throwing, and requests carry the bearer token
 * exactly as the server's `requireAuth` middleware expects.
 *
 * Also covers the anonymity contract at the TYPE level: `ReviewReplayPayload`
 * has no field for playerId/username/MMR/suspicion/result, so a round-trip
 * through this module structurally cannot carry one even if a test server
 * mistakenly sent it as extra JSON (an extra field silently exists on the
 * parsed object but nothing in this codebase reads it — the real guarantee
 * is server-side, see `packages/api/test/reviews.test.ts`'s anonymity
 * assertions on the actual wire payload).
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchReviewQueue, fetchReviewReplay, submitReview } from './reviewApi.js';

function jsonResponse(body: unknown, status = 200): Response {
  return { ok: status >= 200 && status < 300, status, json: async () => body } as unknown as Response;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('fetchReviewQueue', () => {
  it('sends the bearer token and resolves an available item', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(jsonResponse({ success: true, data: { available: true, reviewToken: 'tok-123' } }));
    vi.stubGlobal('fetch', fetchMock);

    const result = await fetchReviewQueue('http://localhost:3001', 'test-token');
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.data).toEqual({ available: true, reviewToken: 'tok-123' });
    expect(fetchMock).toHaveBeenCalledWith('http://localhost:3001/reviews/queue', {
      headers: { Authorization: 'Bearer test-token' }
    });
  });

  it('resolves ok:true with available:false when the queue is empty', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ success: true, data: { available: false } })));
    const result = await fetchReviewQueue('http://localhost:3001', 'test-token');
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.data.available).toBe(false);
  });

  it('surfaces the eligibility-gate 403 as a real, readable message', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        jsonResponse({ success: false, error: 'You need at least 10 games played to review matches (you have 3).' }, 403)
      )
    );
    const result = await fetchReviewQueue('http://localhost:3001', 'test-token');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toContain('10 games');
  });

  it('surfaces a network failure with a real message, never throws', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
    const result = await fetchReviewQueue('http://localhost:3001', 'test-token');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message.length).toBeGreaterThan(0);
  });
});

describe('fetchReviewReplay', () => {
  it('URL-encodes the review token and sends the bearer token', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(jsonResponse({ success: true, data: { logs: [], initialState: null } }));
    vi.stubGlobal('fetch', fetchMock);

    await fetchReviewReplay('http://localhost:3001', 'test-token', 'tok/with slash');
    expect(fetchMock).toHaveBeenCalledWith('http://localhost:3001/reviews/tok%2Fwith%20slash/replay', {
      headers: { Authorization: 'Bearer test-token' }
    });
  });

  it('resolves the anonymized payload — only subject/opponent placeholder ids ever appear', async () => {
    const payload = {
      logs: [
        { playerId: 'subject', inputs: [{ tick: 0, move: { x: 0, z: 0 }, yaw: 0, pitch: 0, fire: false }] },
        { playerId: 'opponent', inputs: [{ tick: 0, move: { x: 0, z: 0 }, yaw: 1, pitch: 0, fire: true }] }
      ],
      initialState: { rngSeed: 7, playerOrder: ['subject', 'opponent'], startTick: 0 }
    };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ success: true, data: payload })));
    const result = await fetchReviewReplay('http://localhost:3001', 'test-token', 'tok-1');
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data).toEqual(payload);
      for (const log of result.data.logs) {
        expect(['subject', 'opponent']).toContain(log.playerId);
      }
    }
  });

  it('surfaces a 404 for an unknown/consumed token as a real message', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(jsonResponse({ success: false, error: 'Review token not found or expired.' }, 404))
    );
    const result = await fetchReviewReplay('http://localhost:3001', 'test-token', 'stale-token');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toContain('not found');
  });
});

describe('submitReview', () => {
  it('POSTs the reviewToken + verdict with the bearer token, no other fields', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ success: true, data: { recorded: true } }));
    vi.stubGlobal('fetch', fetchMock);

    const result = await submitReview('http://localhost:3001', 'test-token', 'tok-1', 'cheat');
    expect(result.ok).toBe(true);

    expect(fetchMock).toHaveBeenCalledWith('http://localhost:3001/reviews', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-token' },
      body: JSON.stringify({ reviewToken: 'tok-1', verdict: 'cheat' })
    });
  });

  it('surfaces a 409 (already reviewed) as a real message', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(jsonResponse({ success: false, error: 'You have already reviewed this match-player.' }, 409))
    );
    const result = await submitReview('http://localhost:3001', 'test-token', 'tok-1', 'honest');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toContain('already reviewed');
  });

  it('surfaces a network failure without throwing', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
    const result = await submitReview('http://localhost:3001', 'test-token', 'tok-1', 'cheat');
    expect(result.ok).toBe(false);
  });
});
