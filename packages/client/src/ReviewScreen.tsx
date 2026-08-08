/**
 * Community match review (Task #28, §8's continuous-learning input): a
 * reviewer watches ONE anonymized player's first-person view of a match
 * they had no part in, and casts a cheat/honest verdict from what they
 * observe — never from any claim about the player's identity or how their
 * input was produced (§8's "labels must come from observed behaviour,
 * never client self-reporting").
 *
 * REUSES `ReplayPlayback.tsx` (locked to the subject's first-person
 * camera, no camera-switch UI — see that component's `lockedCamera` prop)
 * rather than building a second 3D player, per the task brief's explicit
 * instruction.
 *
 * ANONYMITY: this component never receives, stores, or could display a
 * real playerId/username/MMR/suspicion/match-result — `reviewApi.ts`'s
 * `ReviewReplayPayload` type has no such fields at all, so there is
 * nothing here to accidentally render. The subject is referred to only as
 * "the player" throughout this UI.
 *
 * ELIGIBILITY: server-enforced (`>= 10 games played`, checked against
 * `ratings.games_played` — never a client claim, see `reviews.ts`). This
 * component's only job on a 403 is to show that reason clearly, per the
 * task brief ("show a clear... state rather than hiding the feature
 * silently") — it never tries to compute eligibility itself.
 */

import { useCallback, useEffect, useState } from 'react';
import { ReplayPlayback } from './ReplayPlayback.js';
import {
  fetchReviewQueue,
  fetchReviewReplay,
  submitReview,
  type ReviewReplayPayload,
  type ReviewVerdict
} from './reviewApi.js';

export interface ReviewScreenProps {
  readonly token: string;
}

type ScreenState =
  | { readonly kind: 'loading-queue' }
  | { readonly kind: 'ineligible'; readonly message: string }
  | { readonly kind: 'empty' }
  | { readonly kind: 'error'; readonly message: string }
  | { readonly kind: 'loading-replay'; readonly reviewToken: string }
  | { readonly kind: 'reviewing'; readonly reviewToken: string; readonly payload: ReviewReplayPayload }
  | { readonly kind: 'submitting'; readonly reviewToken: string; readonly payload: ReviewReplayPayload; readonly verdict: ReviewVerdict }
  | { readonly kind: 'submitted'; readonly verdict: ReviewVerdict };

const API_URL = import.meta.env.VITE_API_URL as string | undefined;

export function ReviewScreen({ token }: ReviewScreenProps): JSX.Element {
  const [state, setState] = useState<ScreenState>({ kind: 'loading-queue' });

  const loadNext = useCallback(async () => {
    if (!API_URL) {
      setState({ kind: 'error', message: 'VITE_API_URL is not configured. Copy .env.example to .env and set it.' });
      return;
    }
    setState({ kind: 'loading-queue' });

    const queueResult = await fetchReviewQueue(API_URL, token);
    if (!queueResult.ok) {
      // The eligibility gate (< 10 games) is the one 403 this endpoint
      // returns; surface it verbatim rather than a generic error, per the
      // task brief's explicit ask for a clear eligibility state.
      setState({ kind: 'ineligible', message: queueResult.message });
      return;
    }
    if (!queueResult.data.available) {
      setState({ kind: 'empty' });
      return;
    }

    const { reviewToken } = queueResult.data;
    setState({ kind: 'loading-replay', reviewToken });

    const replayResult = await fetchReviewReplay(API_URL, token, reviewToken);
    if (!replayResult.ok) {
      setState({ kind: 'error', message: replayResult.message });
      return;
    }
    if (!replayResult.data.initialState) {
      setState({ kind: 'error', message: 'This match has no recorded starting state, so it cannot be reviewed.' });
      return;
    }
    setState({ kind: 'reviewing', reviewToken, payload: replayResult.data });
  }, [token]);

  useEffect(() => {
    void loadNext();
    // Only re-run when the token itself changes — loadNext is stable across
    // re-renders that don't change `token` (useCallback dep is [token]).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token]);

  const castVerdict = useCallback(
    async (verdict: ReviewVerdict) => {
      if (state.kind !== 'reviewing') return;
      if (!API_URL) return;
      const { reviewToken, payload } = state;
      setState({ kind: 'submitting', reviewToken, payload, verdict });

      const result = await submitReview(API_URL, token, reviewToken, verdict);
      if (!result.ok) {
        setState({ kind: 'error', message: result.message });
        return;
      }
      setState({ kind: 'submitted', verdict });
    },
    [state, token]
  );

  return (
    <div className="review-screen">
      <h2>Review a match</h2>
      <p className="review-screen-subtitle">
        You'll see one player's first-person view of a match you had no part in — no name, no rank, no result. Judge only
        what you observe: does this look like cheating, or honest play?
      </p>

      {state.kind === 'loading-queue' && <p className="review-screen-status">Finding a match to review…</p>}

      {state.kind === 'ineligible' && (
        <p className="review-screen-status review-screen-status-gate" role="alert">
          {state.message}
        </p>
      )}

      {state.kind === 'empty' && (
        <div className="review-screen-status">
          <p>Nothing left to review right now — check back once more matches have been played.</p>
          <button type="button" onClick={() => void loadNext()}>
            Check again
          </button>
        </div>
      )}

      {state.kind === 'error' && (
        <div className="review-screen-status review-screen-status-error" role="alert">
          <p>{state.message}</p>
          <button type="button" onClick={() => void loadNext()}>
            Try again
          </button>
        </div>
      )}

      {state.kind === 'loading-replay' && <p className="review-screen-status">Loading replay…</p>}

      {(state.kind === 'reviewing' || state.kind === 'submitting') && (
        <div className="review-screen-playback">
          <ReplayPlayback logs={state.payload.logs} initialStateInfo={state.payload.initialState!} lockedCamera="player1-fps" />
          <div className="review-screen-verdict-bar">
            <button
              type="button"
              className="review-verdict-button review-verdict-honest"
              disabled={state.kind === 'submitting'}
              onClick={() => void castVerdict('honest')}
            >
              Honest
            </button>
            <button
              type="button"
              className="review-verdict-button review-verdict-cheat"
              disabled={state.kind === 'submitting'}
              onClick={() => void castVerdict('cheat')}
            >
              Cheat
            </button>
          </div>
        </div>
      )}

      {state.kind === 'submitted' && (
        <div className="review-screen-status">
          <p>Verdict recorded: {state.verdict === 'cheat' ? 'Cheat' : 'Honest'}. Thank you.</p>
          <button type="button" onClick={() => void loadNext()}>
            Review another match
          </button>
        </div>
      )}
    </div>
  );
}
