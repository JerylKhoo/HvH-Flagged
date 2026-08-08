/**
 * Room-code generation for "Create Lobby" (§7, Task #20).
 *
 * Codes are user-facing and get read aloud / typed by a friend, so:
 *  - Readable charset: Crockford-ish, excludes `0/O`, `1/I/L` (ambiguous on
 *    screen and when spoken).
 *  - Long enough (6 chars from a 32-symbol alphabet ⇒ 32^6 ≈ 1.07e9
 *    combinations) that a *blind* collision is vanishingly unlikely — but we
 *    still never trust randomness alone (see `generateUniqueRoomCode`).
 *  - Case-insensitive: callers normalize to uppercase before both generating
 *    and looking up a code (`normalizeRoomCode`), so "abcd" and "ABCD" match.
 */

const CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
const CODE_LENGTH = 6;
const MAX_GENERATION_ATTEMPTS = 20;

/** Normalizes user- or caller-supplied room code text for case-insensitive comparison/storage. */
export function normalizeRoomCode(raw: string): string {
  return raw.trim().toUpperCase();
}

function randomCode(): string {
  let code = '';
  for (let i = 0; i < CODE_LENGTH; i++) {
    const index = Math.floor(Math.random() * CODE_ALPHABET.length);
    code += CODE_ALPHABET[index];
  }
  return code;
}

/**
 * Thrown when `MAX_GENERATION_ATTEMPTS` consecutive random codes all
 * collided with a live room. Astronomically unlikely at this alphabet/length
 * (32^6 combinations) unless something is fundamentally wrong (e.g. the
 * uniqueness check itself is broken) — surfaced as a distinct error rather
 * than silently handing out a colliding code.
 */
export class RoomCodeGenerationError extends Error {
  constructor() {
    super('Could not generate a unique room code — please try again.');
    this.name = 'RoomCodeGenerationError';
  }
}

/**
 * Generates a random, readable room code and verifies it against LIVE rooms
 * via `isCodeTaken` rather than trusting randomness alone (Hard rule: never
 * trust client-observable state as ground truth — here the equivalent is
 * "never assume no collision without checking").
 *
 * `isCodeTaken` is injected (rather than this module importing
 * `matchMaker` directly) so the generation logic is unit-testable without a
 * running Colyseus matchmaker.
 */
export async function generateUniqueRoomCode(
  isCodeTaken: (code: string) => Promise<boolean>
): Promise<string> {
  for (let attempt = 0; attempt < MAX_GENERATION_ATTEMPTS; attempt++) {
    const candidate = randomCode();
    const taken = await isCodeTaken(candidate);
    if (!taken) return candidate;
  }
  throw new RoomCodeGenerationError();
}
