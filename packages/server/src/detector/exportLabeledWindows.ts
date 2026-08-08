/**
 * Label -> feature-windows pipeline (Task #34, §8's continuous-learning
 * mechanic, §12: "the detector must classify from movement, aim, visibility
 * and timing — NEVER from whether a script was loaded").
 *
 * WHY THIS LIVES IN `packages/server`, NOT `packages/api`: turning a
 * `(matchId, subjectPlayerId, label)` verdict into feature windows needs
 * `replayToTickRecords()` (replays the stored input log through
 * `@flagged/sim`'s deterministic `tick()`) and `extractFeatures()` — both
 * already live in `packages/server/src/detector/` (Task #7/#8). Per
 * `ARCHITECTURE.md`'s import graph, `packages/api` may not import
 * `packages/server` code, so this module instead calls `api` over HTTP
 * (`GET /reviews/labels`, `GET /replays/:matchId`) — the exact same
 * `API_URL` + `fetch` pattern `packages/server/src/index.ts`'s
 * `createMatchResultReporter`/`createReplayReporter` already use to talk to
 * `api`, just in the opposite direction (pull instead of push).
 *
 * THE EXACT PATH from a human review to a training row:
 *   1. `GET {API_URL}/reviews/labels` -> every (matchId, subjectPlayerId,
 *      label) pair with >= 3 unanimous human reviews (`reviews.ts`'s
 *      `listDerivedLabels`, SQL-enforced unanimity — this module trusts it
 *      completely and re-derives nothing).
 *   2. `GET {API_URL}/replays/:matchId` -> that match's full tick-indexed
 *      input log for BOTH players, plus the starting RNG seed + player
 *      order `replayToTickRecords` needs to re-simulate deterministically.
 *   3. `replayToTickRecords(logs, seed)` replays both players' inputs
 *      through `tick()` and reconstructs the SUBJECT's per-tick
 *      `TickRecord[]` (position, look angle, visibility, fire/hit —
 *      exactly what `features.ts`/`features.py` consume). This is
 *      SERVER-OBSERVABLE BEHAVIOUR reconstructed from the authoritative
 *      input stream — nothing here reads `cheats.source` or any signal
 *      about how the subject's client was built (§12's hard rule).
 *   4. The subject's tick stream is sliced into overlapping
 *      `FEATURE_WINDOW_TICKS`-wide windows (same stride convention as
 *      `generate.py`'s `windows_from_match`) and each window is reduced to
 *      the ordered 16-feature vector via `extractFeatures()` — the exact
 *      same function `LiveDetectorTracker`/`OnnxDetector` use for
 *      inference, so a labeled training row and a live inference vector
 *      can never structurally diverge.
 *   5. Windows from a `cheat`-labelled subject become positive (label=1)
 *      rows; windows from an `honest`-labelled subject become negative
 *      (label=0) rows. `source` is fixed to `real_review` so
 *      `train.py`/`diagnose.py`'s per-source breakdown can separate real
 *      human-labelled data from synthetic archetypes in reported metrics.
 *   6. Rows are written as a CSV in the exact `FEATURE_NAMES + label +
 *      source` shape `generate.py` already produces, so `train.py` can
 *      concatenate the two files directly with no format translation.
 *
 * ZERO-LABELS CASE (must degrade gracefully, not crash — task hard rule):
 * `exportLabeledWindows` returns an empty row list when `listDerivedLabels`
 * returns nothing (e.g. a fresh DB, or before any match has 3 unanimous
 * reviews) or when `API_URL` is unset. `writeLabeledWindowsCsv` still
 * writes a valid header-only CSV in that case, and `train.py`'s
 * `--real-data` handling (see that file) treats an empty/absent real CSV
 * as "train synthetic-only" rather than erroring.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { extractFeatures, FEATURE_NAMES } from './features.js';
import { replayToTickRecords, type ReplayInputLog } from './replayToTickRecords.js';
import type { TickRecord } from './tickRecord.js';
import {
  SEQUENCE_FEATURE_COUNT,
  SequenceWindow,
  type SequenceTickInput
} from './sequenceWindow.js';

/** `TickRecord` -> the field names `SequenceWindow` expects. Mirrors `modelAdapter.ts`'s converter. */
function sequenceInputFrom(record: TickRecord): SequenceTickInput {
  return {
    yaw: record.yaw,
    pitch: record.pitch,
    posX: record.posX,
    posZ: record.posZ,
    enemyPosX: record.enemyPosX,
    enemyPosZ: record.enemyPosZ,
    enemyVisible: record.enemyVisible,
    targetOccluded: record.targetOccluded,
    moveSpeed: record.moveSpeed,
    fired: record.fired,
    didHit: record.didHit,
    distanceToEnemy: record.distanceToEnemy
  };
}

/** Sliding-window width, ticks. MUST match `constants.py.FEATURE_WINDOW_TICKS` / `model_meta.json.feature_window_ticks` (150). */
const FEATURE_WINDOW_TICKS = 150;
/** Stride between successive window samples. MUST match `constants.py.FEATURE_WINDOW_STRIDE_TICKS` (20) — denser overlap = more training signal per match. */
const FEATURE_WINDOW_STRIDE_TICKS = 20;

/** `source` value stamped on every row this module produces — lets `train.py`/`diagnose.py` separate real human-labelled data from synthetic archetypes in per-source metrics. */
export const REAL_REVIEW_SOURCE = 'real_review';

export interface DerivedLabelDto {
  readonly matchId: string;
  readonly subjectPlayerId: string;
  readonly label: 'cheat' | 'honest';
  readonly reviewCount: number;
}

interface ReplayLogDto {
  readonly playerId: string;
  readonly inputs: ReplayInputLog['inputs'];
}

interface ReplayResponseDto {
  readonly logs: readonly ReplayLogDto[];
  readonly initialState: {
    readonly rngSeed: number;
    readonly playerOrder: readonly [string, string];
    readonly startTick: number;
  } | null;
}

/** One CSV row: the ordered 16 features, plus label (1=cheat, 0=honest) and source. */
export interface LabeledWindowRow {
  readonly features: readonly number[];
  readonly label: 0 | 1;
  readonly source: string;
}

export interface ExportSummary {
  readonly rows: readonly LabeledWindowRow[];
  /** The SAME windows as `rows`, kept as ordered per-tick sequences for the LSTM. */
  readonly sequences: readonly LabeledSequence[];
  readonly labelsConsidered: number;
  readonly labelsSkipped: readonly { readonly matchId: string; readonly subjectPlayerId: string; readonly reason: string }[];
}

function baseUrlFrom(apiUrl: string): string {
  return apiUrl.replace(/\/+$/, '');
}

async function fetchDerivedLabels(apiUrl: string): Promise<readonly DerivedLabelDto[]> {
  const response = await fetch(`${baseUrlFrom(apiUrl)}/reviews/labels`);
  if (!response.ok) {
    throw new Error(`api responded ${response.status} ${response.statusText} fetching /reviews/labels`);
  }
  const body = (await response.json()) as { readonly data: readonly DerivedLabelDto[] };
  return body.data;
}

async function fetchReplay(apiUrl: string, matchId: string): Promise<ReplayResponseDto> {
  const response = await fetch(`${baseUrlFrom(apiUrl)}/replays/${encodeURIComponent(matchId)}`);
  if (!response.ok) {
    throw new Error(`api responded ${response.status} ${response.statusText} fetching /replays/${matchId}`);
  }
  const body = (await response.json()) as { readonly data: ReplayResponseDto };
  return body.data;
}

/** Slice one player's tick stream into overlapping fixed-width windows, mirroring `generate.py`'s `windows_from_match`. */
function windowsFromRecords(records: readonly TickRecord[]): readonly (readonly TickRecord[])[] {
  const windows: (readonly TickRecord[])[] = [];
  for (let i = 0; i + FEATURE_WINDOW_TICKS <= records.length; i += FEATURE_WINDOW_STRIDE_TICKS) {
    windows.push(records.slice(i, i + FEATURE_WINDOW_TICKS));
  }
  return windows;
}

/**
 * Turn one derived label into its feature-window training rows. Returns an
 * empty array (never throws) when the match has no recorded replay, the
 * replay doesn't include the subject, or the subject's window is too short
 * for even one full `FEATURE_WINDOW_TICKS` slice — all real conditions for
 * an early/short match, not error states worth aborting the whole export
 * over. Callers (`exportLabeledWindows`) collect the reason for reporting.
 */
async function windowsForLabel(
  apiUrl: string,
  label: DerivedLabelDto
): Promise<{
  readonly rows: readonly LabeledWindowRow[];
  readonly sequences: readonly LabeledSequence[];
  readonly skipReason: string | null;
}> {
  const replay = await fetchReplay(apiUrl, label.matchId);
  if (!replay.initialState) {
    return { rows: [], sequences: [], skipReason: 'no recorded starting state (rngSeed/playerOrder) for this match' };
  }
  if (replay.logs.length !== 2) {
    return { rows: [], sequences: [], skipReason: `expected exactly 2 player logs, found ${replay.logs.length}` };
  }
  if (!replay.logs.some((log) => log.playerId === label.subjectPlayerId)) {
    return { rows: [], sequences: [], skipReason: `subject player ${label.subjectPlayerId} has no recorded input log for this match` };
  }

  // ORDER MATTERS (real bug found + fixed during this task's verification
  // run, not a theoretical concern): `GET /replays/:matchId`'s `logs` array
  // comes from `listReplayPlayers`'s `SELECT DISTINCT player_id ... WHERE
  // match_id = ?` with NO `ORDER BY` (`replayStore.ts`) — SQLite does not
  // guarantee that ordering matches the match's actual seat assignment.
  // `replayToTickRecords` positionally assigns `logs[0]`/`logs[1]` to
  // spawn seat A/B (`makeReplayInitialState`), so an arbitrary DB row order
  // can silently swap which real player occupies which seat relative to
  // how the live match actually ran. That doesn't corrupt physics (the
  // arena is left-right symmetric either way), but it DOES corrupt any
  // per-tick yaw/position pairing recorded relative to the ORIGINAL seat —
  // reconstructing with the wrong seat assignment produced a measured
  // near-zero accuracy feature for a stream that should show high accuracy
  // (verified against this exact bug on a scratch DB before this fix).
  // `initialState.playerOrder` is the one authoritative, explicitly
  // persisted record of which seat each real player actually occupied
  // (`saveReplayInitialState`, Task #25) — reordering `replay.logs` to
  // match it before calling `replayToTickRecords` is what makes
  // reconstruction seat-faithful.
  const logsByPlayerId = new Map(replay.logs.map((log) => [log.playerId, log] as const));
  const orderedLogs = replay.initialState.playerOrder
    .map((playerId) => logsByPlayerId.get(playerId))
    .filter((log): log is ReplayLogDto => log !== undefined);
  if (orderedLogs.length !== 2) {
    return { rows: [], sequences: [], skipReason: 'playerOrder does not match the recorded replay logs (data inconsistency)' };
  }

  const replayLogs: ReplayInputLog[] = orderedLogs.map((log) => ({ playerId: log.playerId, inputs: log.inputs }));
  const recordsByPlayer = replayToTickRecords(replayLogs, replay.initialState.rngSeed);
  const subjectRecords = recordsByPlayer.get(label.subjectPlayerId) ?? [];

  const windows = windowsFromRecords(subjectRecords);
  if (windows.length === 0) {
    return {
      rows: [],
      sequences: [],
      skipReason: `subject's replayed stream (${subjectRecords.length} ticks) is shorter than one feature window (${FEATURE_WINDOW_TICKS} ticks)`
    };
  }

  const rowLabel: 0 | 1 = label.label === 'cheat' ? 1 : 0;
  const rows = windows.map((window) => ({
    features: extractFeatures(window),
    label: rowLabel,
    source: REAL_REVIEW_SOURCE
  }));
  // Same windows, kept ordered for the sequence model. Built through the
  // production `SequenceWindow` rather than a parallel implementation, so
  // real training data cannot drift from what the server feeds at inference.
  const sequences = windows.map((window) => {
    const buffer = new SequenceWindow(window.length);
    for (const record of window) buffer.push(sequenceInputFrom(record));
    const flat = buffer.toTensorData();
    const sequence: number[][] = [];
    if (flat) {
      for (let tick = 0; tick < window.length; tick += 1) {
        sequence.push(
          Array.from(flat.slice(tick * SEQUENCE_FEATURE_COUNT, (tick + 1) * SEQUENCE_FEATURE_COUNT))
        );
      }
    }
    return { sequence, label: rowLabel, source: REAL_REVIEW_SOURCE };
  });
  return { rows, sequences, skipReason: null };
}

/**
 * Pull every derived label from `api` and turn each into feature-window
 * training rows. Never throws on a per-label problem (a match missing its
 * replay, etc.) — those are collected into `labelsSkipped` and reported,
 * not fatal. DOES throw on a genuine transport failure talking to `api`
 * (unreachable host, non-2xx on `/reviews/labels` itself) since that means
 * the whole export has no data to work with, not just one row.
 *
 * ZERO LABELS: if `/reviews/labels` returns an empty array (the common case
 * today — no match has 3 unanimous reviews yet), this returns
 * `{ rows: [], labelsConsidered: 0, labelsSkipped: [] }`. This is not an
 * error; see this file's docblock and `retrain.py`'s handling of an
 * empty/absent real-data CSV.
 */
export async function exportLabeledWindows(apiUrl: string): Promise<ExportSummary> {
  const labels = await fetchDerivedLabels(apiUrl);
  const rows: LabeledWindowRow[] = [];
  const sequences: LabeledSequence[] = [];
  const labelsSkipped: { matchId: string; subjectPlayerId: string; reason: string }[] = [];

  for (const label of labels) {
    const { rows: labelRows, sequences: labelSequences, skipReason } = await windowsForLabel(apiUrl, label);
    if (skipReason) {
      labelsSkipped.push({ matchId: label.matchId, subjectPlayerId: label.subjectPlayerId, reason: skipReason });
      continue;
    }
    rows.push(...labelRows);
    sequences.push(...labelSequences);
  }

  return { rows, sequences, labelsConsidered: labels.length, labelsSkipped };
}

/**
 * Write rows as a CSV in the exact shape `generate.py`'s `write_csv`
 * produces (`FEATURE_NAMES` columns, then `label`, then `source`) so
 * `train.py --real-data <this file>` can load it with the same
 * `load_dataset` function used for the synthetic CSV — no format
 * translation needed on the Python side. Writes a valid header-only CSV
 * when `rows` is empty (the zero-labels case) rather than an empty file,
 * so a downstream `csv.DictReader` never chokes on it.
 */
export function writeLabeledWindowsCsv(rows: readonly LabeledWindowRow[], outPath: string): void {
  mkdirSync(dirname(outPath), { recursive: true });
  const header = [...FEATURE_NAMES, 'label', 'source'].join(',');
  const lines = rows.map((row) => [...row.features.map(csvNumber), String(row.label), row.source].join(','));
  writeFileSync(outPath, [header, ...lines].join('\n') + '\n', 'utf-8');
}

function csvNumber(n: number): string {
  if (!Number.isFinite(n)) return '0'; // Defensive: extractFeatures can theoretically emit Infinity (aim_path_curvature's documented edge case) — a CSV field must stay numeric-parseable.
  return String(n);
}

// ---------------------------------------------------------------------------
// Sequence export — the LSTM's input shape
// ---------------------------------------------------------------------------

/**
 * One labelled window as an ORDERED per-tick sequence, `[T][F]`.
 *
 * The pooled `LabeledWindowRow` above collapses a window into 16 summary
 * statistics for the GBM. The shipped detector is a sequence model, which
 * needs the ticks in order — pooling is precisely the information loss it
 * exists to avoid. Both shapes are derived from the SAME `TickRecord`
 * windows and the same derived labels, so the two models are always
 * retrained from identical evidence.
 */
export interface LabeledSequence {
  readonly sequence: readonly (readonly number[])[];
  readonly label: 0 | 1;
  readonly source: string;
}

/**
 * Write sequences as JSON Lines: one `{sequence, label, source}` object per
 * line.
 *
 * JSONL rather than `.npz` because writing NumPy's binary container from
 * TypeScript would mean hand-rolling its format for no benefit — the Python
 * side already has to read this file, and `retrain_lstm.py` converts it to
 * arrays in one pass. One object per line also means a truncated write costs
 * the last window rather than the whole file.
 *
 * Writes an empty file (not a malformed one) when `sequences` is empty — the
 * common zero-labels case, which downstream code must treat as "no real data
 * yet", never as an error.
 */
export function writeLabeledSequencesJsonl(
  sequences: readonly LabeledSequence[],
  outPath: string
): void {
  mkdirSync(dirname(outPath), { recursive: true });
  const lines = sequences.map((entry) =>
    JSON.stringify({
      // Non-finite values would serialise as `null` and become NaN on the
      // Python side, poisoning training silently — substitute 0 here, the
      // same rule `SequenceWindow.toTensorData` applies at inference.
      sequence: entry.sequence.map((tick) =>
        tick.map((value) => (Number.isFinite(value) ? value : 0))
      ),
      label: entry.label,
      source: entry.source
    })
  );
  writeFileSync(outPath, lines.length > 0 ? lines.join('\n') + '\n' : '', 'utf-8');
}
