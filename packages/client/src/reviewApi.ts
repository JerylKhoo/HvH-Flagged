/**
 * Fetch helpers for community match review (Task #28, §8's continuous-
 * learning input). Same never-throw `{ ok, ... }` contract as
 * `replayApi.ts`/`leaderboardApi.ts` — every failure path resolves rather
 * than throws.
 *
 * ANONYMITY CONTRACT (hard requirement — read before touching this file):
 * every response type below is written to match EXACTLY what the server
 * sends (`packages/api/src/reviews.ts`), which never includes the
 * subject's real playerId, username, MMR, suspicion score, or match
 * result — only an opaque `reviewToken` and, once resolved, a replay
 * payload keyed by the two fixed placeholder ids `'subject'`/`'opponent'`.
 * Do not add a field to `ReviewReplayPayload` unless the server actually
 * sends it — this module is the client's only account of "what the server
 * can possibly tell us," and widening it silently would be exactly the
 * anonymity regression the task brief warns about ("filtering it in the
 * component is not enough").
 */

import type { PlayerReplayLog, ReplayInitialStateInfo } from './replayLogic.js';

interface ApiEnvelope<T> {
  readonly success: boolean;
  readonly data?: T;
  readonly error?: string;
}

export type FetchResult<T> = { readonly ok: true; readonly data: T } | { readonly ok: false; readonly message: string };

async function getJson<T>(url: string, token: string): Promise<FetchResult<T>> {
  let response: Response;
  try {
    response = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  } catch {
    return { ok: false, message: 'Could not reach the API server. Is it running?' };
  }

  let body: ApiEnvelope<T>;
  try {
    body = (await response.json()) as ApiEnvelope<T>;
  } catch {
    return { ok: false, message: 'API returned an unreadable response.' };
  }

  if (!response.ok || !body.success || body.data === undefined) {
    return { ok: false, message: body.error ?? `Request failed (status ${response.status}).` };
  }

  return { ok: true, data: body.data };
}

async function postJson<T>(url: string, token: string, payload: unknown): Promise<FetchResult<T>> {
  let response: Response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(payload)
    });
  } catch {
    return { ok: false, message: 'Could not reach the API server. Is it running?' };
  }

  let body: ApiEnvelope<T>;
  try {
    body = (await response.json()) as ApiEnvelope<T>;
  } catch {
    return { ok: false, message: 'API returned an unreadable response.' };
  }

  if (!response.ok || !body.success || body.data === undefined) {
    return { ok: false, message: body.error ?? `Request failed (status ${response.status}).` };
  }

  return { ok: true, data: body.data };
}

/** `GET /reviews/queue` result when a reviewable item exists. */
export interface ReviewQueueAvailable {
  readonly available: true;
  readonly reviewToken: string;
}

/** `GET /reviews/queue` result when the queue is empty for this reviewer right now. */
export interface ReviewQueueEmpty {
  readonly available: false;
}

export type ReviewQueueResult = ReviewQueueAvailable | ReviewQueueEmpty;

/**
 * `GET /reviews/queue` — the next (match, subject player) pair for the
 * authenticated player to review, as an opaque token. A 403 (ineligible —
 * fewer than the required games played) surfaces as `ok: false` with the
 * server's exact message, which the caller shows verbatim as the
 * eligibility-gate UI state (§ task brief: "show a clear... state rather
 * than hiding the feature silently").
 */
export async function fetchReviewQueue(apiUrl: string, token: string): Promise<FetchResult<ReviewQueueResult>> {
  return getJson<ReviewQueueResult>(`${apiUrl}/reviews/queue`, token);
}

/** The anonymized replay payload for one review item — see this file's header for the anonymity contract this type encodes. */
export interface ReviewReplayPayload {
  readonly logs: readonly PlayerReplayLog[];
  readonly initialState: ReplayInitialStateInfo | null;
}

/** `GET /reviews/:reviewToken/replay` — resolves an opaque token to the anonymized replay data to watch. */
export async function fetchReviewReplay(
  apiUrl: string,
  token: string,
  reviewToken: string
): Promise<FetchResult<ReviewReplayPayload>> {
  return getJson<ReviewReplayPayload>(`${apiUrl}/reviews/${encodeURIComponent(reviewToken)}/replay`, token);
}

export type ReviewVerdict = 'cheat' | 'honest';

/** `POST /reviews` — submit a verdict for the (match, subject) pair `reviewToken` resolves to. */
export async function submitReview(
  apiUrl: string,
  token: string,
  reviewToken: string,
  verdict: ReviewVerdict
): Promise<FetchResult<{ readonly recorded: true }>> {
  return postJson<{ readonly recorded: true }>(`${apiUrl}/reviews`, token, { reviewToken, verdict });
}
