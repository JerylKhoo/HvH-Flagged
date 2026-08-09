#!/usr/bin/env python3
"""Continuous-learning retrain orchestrator (Task #34, §8 "the headline
mechanic"). Wires together the pieces that already existed but were never
connected:

  human review (>=3 unanimous verdicts, reviews.ts)
        -> GET /reviews/labels (api)
        -> exportLabeledWindowsCli.ts (packages/server) turns each label
           into feature windows via the EXACT SAME replayToTickRecords() +
           extractFeatures() the live detector uses
        -> data/real_labeled_windows.csv
        -> THIS SCRIPT: generate.py (if needed) + train.py --real-data
           (blended synthetic + real, sample-weighted) -> out/model.onnx +
           out/model_meta.json, model_version bumped

TWO TRIGGERS (user decision, both required — task brief):
  1. MANUAL override: `python retrain.py --force` always retrains,
     regardless of how many new labels exist. A demo operator can always
     choose the moment the model swaps — it must never happen on its own
     mid-demo.
  2. AUTOMATIC: `python retrain.py` (no --force) only retrains once the
     number of derived labels has grown by at least `--auto-threshold`
     (default 5, override via DETECTOR_RETRAIN_LABEL_THRESHOLD env var or
     the flag) since the last retrain this script recorded. The threshold
     and its state are both explicit and inspectable (see
     `out/retrain_state.json`) — nothing retrains silently or by surprise;
     running this script with no --force on a quiet day where nothing
     crossed the threshold is a safe, visible no-op (prints why it did
     nothing and exits 0).

ZERO LABELS (the common case today): with 0 derived labels, both trigger
paths produce a SYNTHETIC-ONLY retrain (auto: threshold never crosses 0;
manual --force: exportLabeledWindowsCli.ts writes a header-only CSV,
train.py's --real-data handling treats that as "no real data", see
train.py's load_real_dataset). The detector never degrades and never
crashes from an absence of review data — it just keeps shipping the
synthetic model it already ships today.

Usage:
    # Manual override — always retrains now, operator's choice:
    python retrain.py --force --api-url http://localhost:3001

    # Automatic path — only retrains if unseen-label count >= threshold:
    python retrain.py --api-url http://localhost:3001

    # Check status without retraining:
    python retrain.py --check-only --api-url http://localhost:3001
"""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).parent
REPO_ROOT = HERE.parent.parent
DEFAULT_AUTO_THRESHOLD = 5


def read_state(state_path: Path) -> dict:
    if not state_path.exists():
        return {"last_retrain_label_count": 0, "last_retrain_model_version": None}
    try:
        with state_path.open() as f:
            return json.load(f)
    except (json.JSONDecodeError, OSError):
        return {"last_retrain_label_count": 0, "last_retrain_model_version": None}


def write_state(state_path: Path, label_count: int, model_version: str) -> None:
    state_path.parent.mkdir(parents=True, exist_ok=True)
    with state_path.open("w") as f:
        json.dump({"last_retrain_label_count": label_count, "last_retrain_model_version": model_version}, f, indent=2)


def fetch_current_label_count(api_url: str) -> int:
    """Query `GET {api_url}/reviews/labels` directly (no export needed just
    to COUNT) so the automatic-trigger check is cheap and side-effect-free.
    Raises on a transport failure -- the caller decides whether that's fatal
    (a --check-only or automatic run should not crash the caller's own
    workflow just because `api` is unreachable; see main()).
    """
    import urllib.error
    import urllib.request

    url = f"{api_url.rstrip('/')}/reviews/labels"
    with urllib.request.urlopen(url, timeout=15) as response:  # noqa: S310 -- fixed http(s) API URL, not user input
        body = json.loads(response.read())
    return len(body.get("data", []))


def run_export_labeled_windows(api_url: str, out_csv: Path) -> None:
    """Shell out to the TS exporter (packages/server/src/detector/
    exportLabeledWindowsCli.ts) via `npx tsx` -- the feature-window
    reconstruction logic (replayToTickRecords + extractFeatures) lives in
    TypeScript (packages/server), not Python, because it must reuse the
    EXACT SAME code the live detector runs inference through (see that
    file's docblock). This script deliberately does not reimplement it.
    """
    env = {**os.environ, "API_URL": api_url}
    result = subprocess.run(
        [
            "npx", "tsx",
            "packages/server/src/detector/exportLabeledWindowsCli.ts",
            "--out", str(out_csv),
        ],
        cwd=str(REPO_ROOT),
        env=env,
    )
    if result.returncode != 0:
        raise RuntimeError(f"exportLabeledWindowsCli.ts exited {result.returncode}")


def run_generate(seed: int, matches_per_class: int, out_csv: Path) -> None:
    result = subprocess.run(
        [sys.executable, "generate.py", "--seed", str(seed), "--matches-per-class", str(matches_per_class), "--out", str(out_csv)],
        cwd=str(HERE),
    )
    if result.returncode != 0:
        raise RuntimeError(f"generate.py exited {result.returncode}")


def run_train(synthetic_csv: Path, real_csv: Path, real_weight: float, out_dir: Path, seed: int) -> None:
    result = subprocess.run(
        [
            sys.executable, "train.py",
            "--data", str(synthetic_csv),
            "--real-data", str(real_csv),
            "--real-weight", str(real_weight),
            "--out", str(out_dir),
            "--seed", str(seed),
        ],
        cwd=str(HERE),
    )
    if result.returncode != 0:
        raise RuntimeError(f"train.py exited {result.returncode}")


def run_fix_onnx_zipmap(model_path: Path) -> None:
    """MUST run after every train.py invocation -- onnxruntime-node cannot
    read skl2onnx's default ZipMap-wrapped probability output (see
    onnxModel.ts's docblock and fix_onnx_zipmap.py's docblock). Skipping
    this step produces a model.onnx that trains fine and passes train.py's
    OWN reload check (Python onnxruntime can read ZipMap) but silently
    fails to load in the actual Node server, degrading to "detector
    DISABLED" -- exactly the kind of quiet regression this task must not
    ship.
    """
    result = subprocess.run(
        [sys.executable, "fix_onnx_zipmap.py", "--model", str(model_path)],
        cwd=str(HERE),
    )
    if result.returncode != 0:
        raise RuntimeError(f"fix_onnx_zipmap.py exited {result.returncode}")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--api-url", type=str, default=os.environ.get("API_URL", "http://localhost:3001"))
    parser.add_argument("--force", action="store_true", help="Manual override: retrain now regardless of the automatic threshold.")
    parser.add_argument("--check-only", action="store_true", help="Report the current derived-label count and whether a retrain would trigger, then exit without doing anything.")
    parser.add_argument(
        "--auto-threshold", type=int,
        default=int(os.environ.get("DETECTOR_RETRAIN_LABEL_THRESHOLD", DEFAULT_AUTO_THRESHOLD)),
        help=f"Automatic trigger fires once (current label count - last retrain's label count) >= this. Default {DEFAULT_AUTO_THRESHOLD} (env: DETECTOR_RETRAIN_LABEL_THRESHOLD).",
    )
    parser.add_argument("--real-weight", type=float, default=8.0, help="Sample weight for real reviewed rows vs synthetic (see train.py --real-weight).")
    parser.add_argument("--synthetic-seed", type=int, default=42)
    parser.add_argument("--matches-per-class", type=int, default=150)
    parser.add_argument("--regenerate-synthetic", action="store_true", help="Regenerate data/dataset.csv even if it already exists (default: reuse existing synthetic data, only pull fresh real labels).")
    parser.add_argument("--epochs", type=int, default=70, help="LSTM only: training epochs.")
    parser.add_argument("--out", type=Path, default=HERE / "out")
    parser.add_argument("--data-dir", type=Path, default=HERE / "data")
    args = parser.parse_args()

    state_path = args.out / "retrain_state.json"
    state = read_state(state_path)
    last_count = int(state.get("last_retrain_label_count", 0))

    try:
        current_count = fetch_current_label_count(args.api_url)
    except Exception as err:  # noqa: BLE001 -- report and treat as "cannot determine trigger", not a crash
        print(f"warning: could not reach {args.api_url}/reviews/labels ({err})", file=sys.stderr)
        if not args.force:
            print("Cannot evaluate the automatic trigger without reaching the API. "
                  "Pass --force to retrain anyway (it will ship synthetic-only if the API stays unreachable), "
                  "or start the API and retry.", file=sys.stderr)
            return 1
        current_count = last_count  # --force path doesn't need this number to proceed.

    new_labels = current_count - last_count
    should_retrain = args.force or new_labels >= args.auto_threshold

    print(f"Derived labels: current={current_count} last_retrain={last_count} new_since_last_retrain={new_labels} threshold={args.auto_threshold}")
    print(f"Trigger: {'MANUAL (--force)' if args.force else 'AUTOMATIC'} -> {'RETRAIN' if should_retrain else 'no-op (threshold not met)'}")

    if args.check_only:
        return 0

    if not should_retrain:
        print(f"Not enough new labels ({new_labels} < {args.auto_threshold}) since the last retrain — skipping. "
              "Use --force to override and retrain now regardless.")
        return 0

    args.data_dir.mkdir(parents=True, exist_ok=True)
    args.out.mkdir(parents=True, exist_ok=True)

    # The LSTM is the shipped detector, so it is the default path. Delegating
    # rather than duplicating: the trigger logic, state file and label export
    # above are identical for both models — only the data SHAPE and trainer
    # differ (pooled CSV rows vs ordered [T,F] sequences).
    # The LSTM is the detector the server loads, and the only retrain target.
    # Imported here rather than at module scope so `--check-only` does not pay
    # torch's import cost just to print a decision.
    from retrain_lstm import run_lstm_retrain  # noqa: PLC0415

    return run_lstm_retrain(
        api_url=args.api_url,
        data_dir=args.data_dir,
        out_dir=args.out,
        epochs=args.epochs,
        seed=args.synthetic_seed,
        real_weight=args.real_weight,
        matches_per_class=args.matches_per_class,
        regenerate_synthetic=args.regenerate_synthetic,
        current_label_count=current_count,
        state_path=state_path,
    )
    synthetic_csv = args.data_dir / "dataset.csv"
    real_csv = args.data_dir / "real_labeled_windows.csv"

    if args.regenerate_synthetic or not synthetic_csv.exists():
        print(f"\nGenerating synthetic dataset (seed={args.synthetic_seed}, matches_per_class={args.matches_per_class})...")
        run_generate(args.synthetic_seed, args.matches_per_class, synthetic_csv)
    else:
        print(f"\nReusing existing synthetic dataset at {synthetic_csv} (pass --regenerate-synthetic to force regeneration).")

    print(f"\nExporting real labeled windows from {args.api_url} ...")
    try:
        run_export_labeled_windows(args.api_url, real_csv)
    except Exception as err:  # noqa: BLE001
        print(f"warning: exportLabeledWindowsCli.ts failed ({err}); continuing SYNTHETIC-ONLY.", file=sys.stderr)
        real_csv.write_text("")  # empty file -> load_real_dataset() treats as "no real data"

    print(f"\nTraining (synthetic={synthetic_csv}, real={real_csv}, real_weight={args.real_weight})...")
    run_train(synthetic_csv, real_csv, args.real_weight, args.out, args.synthetic_seed)

    model_path = args.out / "model.onnx"
    print(f"\nFixing ONNX ZipMap output for onnxruntime-node compatibility ({model_path})...")
    run_fix_onnx_zipmap(model_path)

    meta_path = args.out / "model_meta.json"
    with meta_path.open() as f:
        meta = json.load(f)
    new_version = meta["model_version"]

    write_state(state_path, current_count, new_version)
    print(f"\nRetrain complete. model_version={new_version}. State recorded at {state_path}.")
    print("Restart packages/server (or reload the model) to pick up the new artifact — "
          "it never swaps into a live room automatically.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
