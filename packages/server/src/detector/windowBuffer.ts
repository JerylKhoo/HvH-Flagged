/**
 * Per-player sliding tick window (§8). Holds the most recent
 * `FEATURE_WINDOW_TICKS` (150, mirrors `constants.py.FEATURE_WINDOW_TICKS`
 * / `model_meta.json.feature_window_ticks`) `TickRecord`s for one player,
 * oldest-first, ready to hand to `extractFeatures`.
 *
 * Immutable-by-convention: `push` returns nothing but the class encapsulates
 * its own buffer array rather than exposing it for external mutation —
 * callers only ever read a defensive snapshot via `snapshot()`.
 */

import type { TickRecord } from './tickRecord.js';

/** Sliding window width in ticks — MUST match `model_meta.json.feature_window_ticks` (150). */
export const FEATURE_WINDOW_TICKS = 150;

export class PlayerWindowBuffer {
  private readonly maxTicks: number;
  private records: TickRecord[] = [];

  constructor(maxTicks: number = FEATURE_WINDOW_TICKS) {
    this.maxTicks = maxTicks;
  }

  /** Append one tick's record, evicting the oldest once the window is full. */
  push(record: TickRecord): void {
    const next = [...this.records, record];
    this.records = next.length > this.maxTicks ? next.slice(next.length - this.maxTicks) : next;
  }

  /** Read-only snapshot of the current window, oldest-first. */
  snapshot(): readonly TickRecord[] {
    return this.records;
  }

  /** Number of ticks currently buffered (<= maxTicks). */
  size(): number {
    return this.records.length;
  }

  /** Whether the window has enough data for a meaningful feature vector (mirrors `extract_features`'s `len(window) < 2` guard). */
  isReady(): boolean {
    return this.records.length >= 2;
  }
}

/** Per-match registry of one `PlayerWindowBuffer` per player id. */
export class MatchWindowRegistry {
  private readonly buffers = new Map<string, PlayerWindowBuffer>();
  private readonly maxTicks: number;

  constructor(maxTicks: number = FEATURE_WINDOW_TICKS) {
    this.maxTicks = maxTicks;
  }

  bufferFor(playerId: string): PlayerWindowBuffer {
    let buf = this.buffers.get(playerId);
    if (!buf) {
      buf = new PlayerWindowBuffer(this.maxTicks);
      this.buffers.set(playerId, buf);
    }
    return buf;
  }
}
