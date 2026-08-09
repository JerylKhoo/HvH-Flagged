"""Continuous-learning retrain for the SHIPPED sequence detector.

`retrain.py` drives the GBM (`train.py`). This drives the LSTM
(`export_lstm.py`), which is what the server actually loads by default. The
two are kept as separate scripts rather than one branching script because
their data shapes genuinely differ — pooled CSV rows versus ordered
`[T, F]` sequences — and a single script pretending otherwise would need a
branch in every step.

THE PIPELINE
------------
    GET /reviews/labels          >= 3 UNANIMOUS human reviews per label
      -> exportLabeledWindowsCli.ts writes *_sequences.jsonl
      -> blended with the synthetic corpus at --real-weight
      -> export_lstm.py trains + exports out/model_lstm.onnx

TRIGGERS
--------
  1. MANUAL:    `python retrain_lstm.py --force` always retrains.
  2. AUTOMATIC: `python retrain_lstm.py` retrains only once the derived-label
     count has grown by `--auto-threshold` (default 5) since the last
     retrain this script recorded.

A label needs >= 3 unanimous reviews, so the default threshold is roughly 15
unanimous reviews end to end.

ZERO REAL DATA IS A NORMAL STATE, NOT AN ERROR
----------------------------------------------
With no labels yet (a fresh DB, or before any match reaches 3 unanimous
reviews) this trains SYNTHETIC-ONLY and says so. `--force` on an empty
database is a clean, documented no-op rather than a crash — the detector
never degrades because the review queue is empty.
"""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
from pathlib import Path

import numpy as np

HERE = Path(__file__).parent
REPO_ROOT = HERE.parent.parent
DEFAULT_AUTO_THRESHOLD = 5

# How much more a real, human-labelled window counts than a synthetic one.
# Mirrors `train.py --real-weight`. Real windows are vastly outnumbered
# (tens against ~25k synthetic rows), so unweighted blending would let them
# vanish into the average; too high and a handful of contested-but-unanimous
# reviews could yank the model. 8 is the same compromise the GBM path uses.
DEFAULT_REAL_WEIGHT = 8.0


def read_state(state_path: Path) -> dict:
    if not state_path.exists():
        return {"last_retrain_label_count": 0, "last_retrain_model_version": None}
    try:
        with state_path.open() as f:
            return json.load(f)
    except (json.JSONDecodeError, OSError):
        # A corrupt state file must not block retraining — treat it as "never
        # retrained" rather than refusing to run.
        return {"last_retrain_label_count": 0, "last_retrain_model_version": None}


def write_state(state_path: Path, label_count: int, model_version: str) -> None:
    state_path.parent.mkdir(parents=True, exist_ok=True)
    with state_path.open("w") as f:
        json.dump(
            {
                "last_retrain_label_count": label_count,
                "last_retrain_model_version": model_version,
            },
            f,
            indent=2,
        )


def fetch_current_label_count(api_url: str) -> int:
    """Count derived labels without running a full export."""
    import urllib.request

    url = f"{api_url.rstrip('/')}/reviews/labels"
    with urllib.request.urlopen(url, timeout=15) as response:  # noqa: S310 -- fixed API URL
        body = json.loads(response.read())
    return len(body.get("data", []))


def run_export(api_url: str, out_csv: Path) -> Path:
    """Shell out to the TS exporter; returns the sequences JSONL path.

    The window reconstruction (`replayToTickRecords` + `SequenceWindow`)
    lives in TypeScript because it MUST be the same code the live detector
    feeds at inference. Reimplementing it here would create exactly the
    train/serve skew this pipeline exists to avoid.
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
        check=False,
    )
    if result.returncode != 0:
        raise RuntimeError(f"exportLabeledWindowsCli.ts exited {result.returncode}")
    return out_csv.with_name(out_csv.stem + "_sequences.jsonl")


def load_real_sequences(
    jsonl_path: Path, expected_features: int
) -> tuple[np.ndarray, np.ndarray] | None:
    """Load real labelled sequences, or None when there are none.

    Returns None (never raises) for a missing or empty file — the common
    zero-labels case. Rows whose shape does not match the synthetic corpus
    are dropped with a warning rather than silently reshaped: a channel-count
    mismatch means the exporter and trainer disagree, and quietly padding it
    would train the model on misaligned columns.
    """
    if not jsonl_path.exists():
        return None

    sequences: list[list[list[float]]] = []
    labels: list[int] = []
    skipped = 0

    with jsonl_path.open() as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            entry = json.loads(line)
            sequence = entry.get("sequence") or []
            if not sequence or len(sequence[0]) != expected_features:
                skipped += 1
                continue
            sequences.append(sequence)
            labels.append(int(entry["label"]))

    if skipped:
        print(f"  warning: skipped {skipped} real sequences with a mismatched shape")
    if not sequences:
        return None

    return (
        np.asarray(sequences, dtype=np.float32),
        np.asarray(labels, dtype=np.int64),
    )


def blend(
    synthetic_path: Path, real: tuple[np.ndarray, np.ndarray] | None, real_weight: float
) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    """Concatenate synthetic + real into one training set.

    Returns (sequences, labels, match_ids, sources, sample_weights).

    Real windows get synthetic-disjoint match_ids so `split_by_match` keeps
    them from leaking across splits, exactly as it does for synthetic
    matches. They are NOT forced into the training split: a real window in
    the test set is the only honest way to see how the model does on real
    play.
    """
    data = np.load(synthetic_path, allow_pickle=False)
    sequences = data["sequences"]
    labels = data["labels"]
    match_ids = data["match_ids"]
    sources = data["sources"]
    weights = np.ones(len(sequences), dtype=np.float32)

    if real is None:
        return sequences, labels, match_ids, sources, weights

    real_sequences, real_labels = real
    if real_sequences.shape[1:] != sequences.shape[1:]:
        raise ValueError(
            f"real sequences are {real_sequences.shape[1:]} but the synthetic corpus is "
            f"{sequences.shape[1:]} — refusing to blend mismatched shapes"
        )

    # One synthetic-disjoint match id per real window. Each real window is
    # treated as its own "match" because the exporter does not report which
    # match a window came from; that is conservative (it cannot under-split)
    # and costs nothing at this data volume.
    next_id = int(match_ids.max()) + 1 if len(match_ids) else 0
    real_match_ids = np.arange(next_id, next_id + len(real_sequences), dtype=np.int64)

    return (
        np.concatenate([sequences, real_sequences]),
        np.concatenate([labels, real_labels]),
        np.concatenate([match_ids, real_match_ids]),
        np.concatenate([sources, np.full(len(real_sequences), "real_review", dtype=sources.dtype)]),
        np.concatenate([weights, np.full(len(real_sequences), real_weight, dtype=np.float32)]),
    )


def run_lstm_retrain(
    *,
    api_url: str,
    data_dir: Path,
    out_dir: Path,
    epochs: int,
    seed: int,
    real_weight: float,
    matches_per_class: int,
    regenerate_synthetic: bool,
    current_label_count: int,
    state_path: Path,
) -> int:
    """Train the sequence detector on synthetic + real blended data.

    Called by `retrain.py` (the single entry point) once it has decided a
    retrain should happen. The trigger logic, label counting and state file
    live there and are shared with the GBM path — only the data shape and
    trainer differ.
    """
    synthetic = data_dir / "sequences.npz"
    if regenerate_synthetic or not synthetic.exists():
        print(f"\nGenerating synthetic sequences (seed={seed}, matches_per_class={matches_per_class})...")
        result = subprocess.run(
            [
                sys.executable, "generate_sequences.py",
                "--seed", str(seed),
                "--matches-per-class", str(matches_per_class),
                "--out", str(synthetic),
            ],
            cwd=str(HERE),
            check=False,
        )
        if result.returncode != 0:
            raise RuntimeError(f"generate_sequences.py exited {result.returncode}")

    real = None
    try:
        sequences_path = run_export(api_url, data_dir / "real_labeled_windows.csv")
        expected = int(np.load(synthetic, allow_pickle=False)["sequences"].shape[2])
        real = load_real_sequences(sequences_path, expected)
    except Exception as err:  # noqa: BLE001 -- export failure degrades to synthetic-only
        print(f"warning: export failed ({err}); continuing SYNTHETIC-ONLY.", file=sys.stderr)

    if real is None:
        print("No real labelled sequences available — training SYNTHETIC-ONLY.")
    else:
        print(f"Blending {len(real[0])} real windows at weight {real_weight} (synthetic stay at 1.0)")

    sequences, labels, match_ids, sources, weights = blend(synthetic, real, real_weight)

    from export_lstm import export_onnx, per_source_rates, roc_auc  # noqa: PLC0415
    from train_lstm import train_model  # noqa: PLC0415

    print(f"Training on {len(sequences)} windows ({epochs} epochs)...")
    result = train_model(sequences, labels, match_ids, epochs, seed, weights)

    out_dir.mkdir(parents=True, exist_ok=True)
    model_path = out_dir / "model_lstm.onnx"
    export_onnx(
        result["model"], result["mean"], result["std"],
        sequences.shape[1], sequences.shape[2], model_path,
    )

    scores, y_test, confusion = result["test_scores"], result["y_test"], result["confusion"]
    honest_total = confusion["true_negative"] + confusion["false_positive"]
    cheat_total = confusion["true_positive"] + confusion["false_negative"]

    print()
    print(f"  wrote {model_path}")
    print(f"  threshold {result['threshold']:.4f}")
    print(f"  AUC       {roc_auc(scores, y_test):.4f}")
    print(f"  FPR       {confusion['false_positive'] / max(honest_total, 1):.4f}")
    print(f"  recall    {confusion['true_positive'] / max(cheat_total, 1):.4f}")
    for name, stats in per_source_rates(scores, y_test, sources[result["test_rows"]], result["threshold"]).items():
        rate = stats.get("detection_rate", stats.get("false_positive_rate"))
        print(f"    {name:<20} {rate:.4f}  (n={stats['n']})")

    write_state(state_path, current_label_count, "lstm-v1")
    print(f"\nState written to {state_path}")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--api-url", default=os.environ.get("API_URL", "http://localhost:3001"))
    parser.add_argument("--force", action="store_true", help="Retrain now regardless of the automatic threshold.")
    parser.add_argument("--check-only", action="store_true", help="Report whether the trigger is armed; train nothing.")
    parser.add_argument(
        "--auto-threshold",
        type=int,
        default=int(os.environ.get("DETECTOR_RETRAIN_LABEL_THRESHOLD", DEFAULT_AUTO_THRESHOLD)),
    )
    parser.add_argument("--real-weight", type=float, default=DEFAULT_REAL_WEIGHT)
    parser.add_argument("--epochs", type=int, default=70)
    parser.add_argument("--seed", type=int, default=42)
    parser.add_argument("--synthetic", type=Path, default=HERE / "data" / "sequences.npz")
    parser.add_argument("--out-dir", type=Path, default=HERE / "out")
    parser.add_argument("--state", type=Path, default=HERE / "out" / "retrain_lstm_state.json")
    args = parser.parse_args()

    state = read_state(args.state)
    last_count = int(state.get("last_retrain_label_count", 0))

    try:
        current_count = fetch_current_label_count(args.api_url)
    except Exception as err:  # noqa: BLE001 -- an unreachable API must not crash the caller
        print(f"warning: could not reach {args.api_url} ({err}); assuming 0 labels.", file=sys.stderr)
        current_count = 0

    new_labels = max(0, current_count - last_count)
    should_retrain = args.force or new_labels >= args.auto_threshold

    print(f"Derived labels: current={current_count} last_retrain={last_count} new={new_labels} threshold={args.auto_threshold}")
    print(f"Decision: {'RETRAIN' if should_retrain else 'skip'}{' (--force)' if args.force else ''}")

    if args.check_only or not should_retrain:
        return 0

    if not args.synthetic.exists():
        print(f"error: {args.synthetic} not found — run generate_sequences.py first", file=sys.stderr)
        return 1

    real = None
    try:
        sequences_path = run_export(args.api_url, HERE / "data" / "real_labeled_windows.csv")
        expected_features = int(np.load(args.synthetic, allow_pickle=False)["sequences"].shape[2])
        real = load_real_sequences(sequences_path, expected_features)
    except Exception as err:  # noqa: BLE001 -- export failure degrades to synthetic-only, never fatal
        print(f"warning: export failed ({err}); continuing SYNTHETIC-ONLY.", file=sys.stderr)

    if real is None:
        print("No real labelled sequences available — training SYNTHETIC-ONLY.")
    else:
        print(f"Blending {len(real[0])} real windows at weight {args.real_weight} (synthetic stay at 1.0)")

    sequences, labels, match_ids, sources, weights = blend(args.synthetic, real, args.real_weight)

    # Imported here rather than at module scope so `--check-only` stays fast
    # and does not pay torch's import cost just to print a decision.
    from export_lstm import export_onnx, operating_points, per_source_rates, roc_auc  # noqa: PLC0415
    from train_lstm import train_model  # noqa: PLC0415

    print(f"Training on {len(sequences)} windows ({args.epochs} epochs)...")
    result = train_model(sequences, labels, match_ids, args.epochs, args.seed, weights)

    args.out_dir.mkdir(parents=True, exist_ok=True)
    model_path = args.out_dir / "model_lstm.onnx"
    export_onnx(
        result["model"],
        result["mean"],
        result["std"],
        sequences.shape[1],
        sequences.shape[2],
        model_path,
    )

    scores = result["test_scores"]
    y_test = result["y_test"]
    confusion = result["confusion"]
    honest_total = confusion["true_negative"] + confusion["false_positive"]
    cheat_total = confusion["true_positive"] + confusion["false_negative"]

    print()
    print(f"  wrote {model_path}")
    print(f"  threshold {result['threshold']:.4f}")
    print(f"  AUC       {roc_auc(scores, y_test):.4f}")
    print(f"  FPR       {confusion['false_positive'] / max(honest_total, 1):.4f}")
    print(f"  recall    {confusion['true_positive'] / max(cheat_total, 1):.4f}")
    for name, stats in per_source_rates(scores, y_test, sources[result["test_rows"]], result["threshold"]).items():
        rate = stats.get("detection_rate", stats.get("false_positive_rate"))
        print(f"    {name:<20} {rate:.4f}  (n={stats['n']})")

    write_state(args.state, current_count, "lstm-v1")
    print(f"\nState written to {args.state}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
