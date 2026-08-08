#!/usr/bin/env node
/**
 * CLI entrypoint for `exportLabeledWindows.ts` (Task #34). Pulls every
 * derived label from a running `packages/api` instance, converts each to
 * feature windows, and writes a CSV `packages/detector-train/train.py
 * --real-data` can consume directly.
 *
 * Usage (from repo root, api running and reachable):
 *   API_URL=http://localhost:3001 \
 *     npx tsx packages/server/src/detector/exportLabeledWindowsCli.ts \
 *     --out packages/detector-train/data/real_labeled_windows.csv
 *
 * Exits 0 and writes a header-only CSV when there are zero derived labels
 * (the common case today) — this is graceful degradation, not a failure
 * (see `exportLabeledWindows.ts`'s docblock and the task's hard rule that
 * zero labels must never crash or produce a worse model).
 */

import {
  exportLabeledWindows,
  writeLabeledWindowsCsv,
  writeLabeledSequencesJsonl
} from './exportLabeledWindows.js';

function parseArgs(argv: readonly string[]): { readonly outPath: string; readonly apiUrl: string } {
  let outPath = 'packages/detector-train/data/real_labeled_windows.csv';
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--out' && argv[i + 1]) {
      outPath = argv[i + 1]!;
      i++;
    }
  }
  const apiUrl = process.env.API_URL?.trim();
  if (!apiUrl) {
    throw new Error('API_URL environment variable is required (e.g. API_URL=http://localhost:3001)');
  }
  return { outPath, apiUrl };
}

async function main(): Promise<number> {
  const { outPath, apiUrl } = parseArgs(process.argv.slice(2));

  console.log(`Fetching derived labels from ${apiUrl}/reviews/labels ...`);
  const summary = await exportLabeledWindows(apiUrl);

  console.log(`Derived labels considered: ${summary.labelsConsidered}`);
  if (summary.labelsSkipped.length > 0) {
    console.log(`Skipped ${summary.labelsSkipped.length} label(s):`);
    for (const skip of summary.labelsSkipped) {
      console.log(`  ${skip.matchId}/${skip.subjectPlayerId}: ${skip.reason}`);
    }
  }

  const cheatRows = summary.rows.filter((r) => r.label === 1).length;
  const honestRows = summary.rows.filter((r) => r.label === 0).length;
  console.log(`Feature-window rows produced: ${summary.rows.length} (cheat=${cheatRows}, honest=${honestRows})`);

  writeLabeledWindowsCsv(summary.rows, outPath);
  console.log(`Wrote ${outPath}`);

  // The same windows, kept ordered, for the sequence model. Written
  // alongside the CSV rather than instead of it: the GBM remains a
  // supported rollback target, so both models must stay retrainable from
  // one export rather than from two runs that could drift apart.
  const sequencePath = outPath.replace(/\.csv$/, '') + '_sequences.jsonl';
  writeLabeledSequencesJsonl(summary.sequences, sequencePath);
  console.log(`Wrote ${sequencePath} (${summary.sequences.length} sequences)`);

  if (summary.rows.length === 0) {
    console.log('No real labeled windows available yet — this is expected with zero unanimous reviews. ' +
      'train.py will fall back to synthetic-only training when pointed at this file.');
  }

  return 0;
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error('[exportLabeledWindowsCli] failed:', err instanceof Error ? err.message : err);
    process.exit(1);
  });
