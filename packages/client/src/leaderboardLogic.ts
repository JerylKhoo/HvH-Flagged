/**
 * Pure formatting/derivation logic for the leaderboard (§7.5, §9), split
 * out of `Leaderboard.tsx` so it is unit-testable headlessly (the client's
 * Vitest config runs in a plain `node` environment with no DOM — see
 * `vitest.config.ts`'s file header — so anything worth testing here must
 * not touch React or the DOM).
 *
 * The API (`packages/api/src/leaderboard.ts`) already sorts rows by rating
 * descending and computes rank/win-rate/provisional/survivesDetectorVersion
 * server-side — this module does NOT re-derive ranking (never invent a
 * client-side sort that could disagree with the server's), it only formats
 * what the API returns for display, and centralizes the "what does this
 * field mean" text in one place instead of scattering it through JSX.
 */

/** Mirrors `LeaderboardRow` from `packages/api/src/leaderboard.ts` — kept as a structural type (not an import) since `client` never imports `api` source (mirrors the same boundary `net.ts` draws against `server`). */
export interface LeaderboardRow {
  readonly rank: number;
  readonly playerId: string;
  readonly displayName: string;
  readonly rating: number;
  readonly rd: number;
  readonly gamesPlayed: number;
  readonly wins: number;
  readonly losses: number;
  readonly draws: number;
  readonly winRate: number;
  readonly isProvisional: boolean;
  readonly survivesDetectorVersion: string | null;
}

export interface LeaderboardResponse {
  readonly season: string;
  readonly rows: readonly LeaderboardRow[];
}

export interface PlayerRowResponse {
  readonly season: string;
  readonly row: LeaderboardRow | null;
}

/** Format a Glicko-2 rating for display: whole-number MMR, no decimals — the deviation is shown separately via `formatDeviation`/`isProvisional`. */
export function formatRating(rating: number): string {
  return Math.round(rating).toString();
}

/** Format rating deviation (±RD) the way Glicko-2 is conventionally displayed, so a provisional player's uncertainty is legible as a number, not just a badge. */
export function formatDeviation(rd: number): string {
  return `±${Math.round(rd)}`;
}

/** Win-rate as a whole-percentage string. `0/0` games renders as "—" (undefined, not misleadingly "0%"). */
export function formatWinRate(winRate: number, gamesDecided: number): string {
  if (gamesDecided === 0) return '—';
  return `${Math.round(winRate * 100)}%`;
}

export function gamesDecided(row: LeaderboardRow): number {
  return row.wins + row.losses + row.draws;
}

/**
 * The FLAGGED-specific column (§7.5): "current detector version their top
 * cheat still survives." `null` means every recorded match flagged this
 * player — that is meaningfully different from "no data" and must read as
 * a real (if grim) status, never a blank cell.
 */
export function formatSurvives(survivesDetectorVersion: string | null): string {
  return survivesDetectorVersion ?? 'none (always flagged)';
}

/**
 * True when the currently-displayed season (the live detector version the
 * API is running) differs from the version a player's best result was
 * measured under — i.e. their credential predates a retrain and hasn't
 * been proven against the current patch yet. Purely informational; the API
 * does not re-run old matches automatically (§8's "re-run archived cheats"
 * is a separate, explicit operation), so this is a hint, not a claim that
 * they would fail today.
 */
export function survivesCurrentSeason(row: LeaderboardRow, currentSeason: string): boolean {
  return row.survivesDetectorVersion === currentSeason;
}

/** Short human label for the provisional badge — kept as a function (not inlined JSX text) so its wording is covered by a test, not just eyeballed. */
export function provisionalLabel(): string {
  return 'Provisional';
}

/**
 * Tooltip/title text explaining WHY a player is marked provisional —
 * §7.5's "show that uncertainty honestly rather than implying false
 * precision." Surfacing the actual RD number (not just the badge) is what
 * makes this honest rather than decorative.
 */
export function provisionalExplanation(row: LeaderboardRow): string {
  return `Rating deviation ${formatDeviation(row.rd)} — fewer games played, rating not yet converged.`;
}
