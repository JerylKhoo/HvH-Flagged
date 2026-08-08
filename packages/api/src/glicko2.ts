/**
 * Glicko-2 rating algorithm (§3, §7.5), implemented directly from the
 * published reference: Mark Glickman, "Example of the Glicko-2 system"
 * (http://www.glicko.net/glicko/glicko2.pdf). Function/step names below
 * follow the paper's own step numbering (Step 1-8) so the implementation
 * can be checked line-by-line against it.
 *
 * Chosen over plain Elo because it tracks rating deviation (RD): a
 * provisional player (high RD) converges toward their true rating in far
 * fewer games than Elo needs, which matters when a demo has few games
 * played (§7.5).
 *
 * Pure functions only — no I/O, no DB. `ranking.ts` is the caller that
 * wires this to persistence and to match-outcome semantics.
 */

/** One player's Glicko-2 rating state, in the system's native (non-Glicko) scale. */
export interface GlickoRating {
  readonly rating: number;
  readonly rd: number;
  readonly volatility: number;
}

/** One completed game from the perspective of the player being updated. `score` is 1 (win), 0.5 (draw), or 0 (loss). */
export interface GlickoGameResult {
  readonly opponent: GlickoRating;
  readonly score: number;
}

/** Glicko-2 system constant `tau`, constrains volatility change magnitude. Reference suggests 0.3-1.2; we use the paper's own worked-example value. */
const DEFAULT_TAU = 0.5;
/** Convergence tolerance for the Illinois algorithm root-find in Step 5. */
const CONVERGENCE_EPSILON = 0.000001;

const GLICKO2_SCALE = 173.7178;

function toGlicko2Scale(rating: GlickoRating): { readonly mu: number; readonly phi: number } {
  return {
    mu: (rating.rating - 1500) / GLICKO2_SCALE,
    phi: rating.rd / GLICKO2_SCALE
  };
}

function fromGlicko2Scale(mu: number, phi: number): { readonly rating: number; readonly rd: number } {
  return {
    rating: mu * GLICKO2_SCALE + 1500,
    rd: phi * GLICKO2_SCALE
  };
}

/** Step 3's `g(phi)` function. */
function g(phi: number): number {
  return 1 / Math.sqrt(1 + (3 * phi * phi) / (Math.PI * Math.PI));
}

/** Step 3's `E(mu, mu_j, phi_j)` function — expected score against one opponent. */
function expectedScore(mu: number, muOpponent: number, phiOpponent: number): number {
  return 1 / (1 + Math.exp(-g(phiOpponent) * (mu - muOpponent)));
}

/**
 * Update a single player's rating after zero or more games in one rating
 * period, following the paper's Step 1-8 exactly.
 *
 * A player with zero games in the period only has phi (RD) increased per
 * Step 6 (uncertainty grows when a player doesn't compete) — volatility
 * and rating are left unchanged, per the paper's explicit guidance.
 */
export function updateGlickoRating(
  player: GlickoRating,
  games: readonly GlickoGameResult[],
  tau: number = DEFAULT_TAU
): GlickoRating {
  const { mu, phi } = toGlicko2Scale(player);
  const sigma = player.volatility;

  if (games.length === 0) {
    // Step 6: no games played this period — RD grows toward uncertainty,
    // rating and volatility are unchanged.
    const phiStar = Math.sqrt(phi * phi + sigma * sigma);
    const back = fromGlicko2Scale(mu, phiStar);
    return { rating: back.rating, rd: back.rd, volatility: sigma };
  }

  // Step 3: compute the estimated variance of the rating over the games (v).
  let vInvSum = 0;
  // Step 4: compute the estimated improvement in rating (delta), via its
  // own intermediate sum.
  let deltaSum = 0;
  for (const { opponent, score } of games) {
    const opp = toGlicko2Scale(opponent);
    const gPhiJ = g(opp.phi);
    const eVal = expectedScore(mu, opp.mu, opp.phi);
    vInvSum += gPhiJ * gPhiJ * eVal * (1 - eVal);
    deltaSum += gPhiJ * (score - eVal);
  }
  const v = 1 / vInvSum;
  const delta = v * deltaSum;

  // Step 5: determine the new volatility sigma' via the Illinois algorithm
  // root-find on f(x) as defined in the paper.
  const a = Math.log(sigma * sigma);
  const f = (x: number): number => {
    const ex = Math.exp(x);
    const num = ex * (delta * delta - phi * phi - v - ex);
    const den = 2 * (phi * phi + v + ex) * (phi * phi + v + ex);
    return num / den - (x - a) / (tau * tau);
  };

  let A = a;
  let B: number;
  if (delta * delta > phi * phi + v) {
    B = Math.log(delta * delta - phi * phi - v);
  } else {
    let k = 1;
    while (f(a - k * tau) < 0) {
      k += 1;
    }
    B = a - k * tau;
  }

  let fA = f(A);
  let fB = f(B);
  while (Math.abs(B - A) > CONVERGENCE_EPSILON) {
    const C = A + ((A - B) * fA) / (fB - fA);
    const fC = f(C);
    if (fC * fB <= 0) {
      A = B;
      fA = fB;
    } else {
      fA = fA / 2;
    }
    B = C;
    fB = fC;
  }
  const newSigma = Math.exp(A / 2);

  // Step 6: update rating deviation to the new pre-rating-period value phiStar.
  const phiStar = Math.sqrt(phi * phi + newSigma * newSigma);

  // Step 7: update rating and RD to the new values.
  const newPhi = 1 / Math.sqrt(1 / (phiStar * phiStar) + vInvSum);
  const newMu = mu + newPhi * newPhi * deltaSum;

  // Step 8: convert back to the original (Glicko) scale.
  const back = fromGlicko2Scale(newMu, newPhi);
  return { rating: back.rating, rd: back.rd, volatility: newSigma };
}
