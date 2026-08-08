/**
 * Structural mirror of `packages/api/src/submissions.ts`'s `CheatRecord`
 * (§7.5's "clicking a player shows their public cheats" — the community
 * artifact from the pitch). Not imported directly: `client` never imports
 * `api` source, same boundary `net.ts` draws against `server`.
 */
export interface CheatRecord {
  readonly id: string;
  readonly playerId: string;
  readonly name: string;
  readonly source: string;
  readonly createdAt: string;
  readonly isActive: boolean;
}
