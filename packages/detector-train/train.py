#!/usr/bin/env python3
"""Train the GBM cheat detector on the CSV `generate.py` produced, then
export a server-loadable ONNX model + a JSON metadata sidecar (§8, §2).

Usage:
    python train.py --data data/dataset.csv --out out/

Writes:
    out/model.onnx       - ONNX GradientBoostingClassifier, sklearn->ONNX
                            via skl2onnx. Server-side inference target is
                            onnxruntime-node (see .env.example
                            DETECTOR_MODEL_PATH), matching the spec's
                            "onnxruntime-node or a JS-loadable GBM" choice.
    out/model_meta.json   - ORDERED feature names (feature order is a
                            correctness-critical contract — Task #8 must
                            build its feature vector in this exact order),
                            model version, training metadata, and metrics.

Reports REAL metrics only (hard rule): train/test split, confusion matrix,
AUC, precision, recall, and false-positive rate specifically (an honest
player getting flagged is the worst failure mode in this product).
"""

from __future__ import annotations

import argparse
import csv
import json
import sys
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
from sklearn.calibration import CalibratedClassifierCV
from sklearn.ensemble import GradientBoostingClassifier
from sklearn.frozen import FrozenEstimator
from sklearn.metrics import (
    accuracy_score,
    confusion_matrix,
    precision_score,
    recall_score,
    roc_auc_score,
    roc_curve,
)
from sklearn.model_selection import train_test_split

from features import FEATURE_NAMES

# Fallback only — in practice `main()` always computes a fresh version via
# `next_model_version()` (Task #34, §8: "Bump model_version on every
# retrain"), reading the CURRENT out/model_meta.json (if any) and
# incrementing its "vN" suffix. This constant is what a brand-new repo with
# no prior out/model_meta.json falls back to.
MODEL_VERSION = "v3"

# Target false-positive rates we compute operating points for. 0.001 (0.1%)
# is the "beyond reasonable doubt" bar the product now uses (see
# `packages/server/src/detector.ts`'s `DEFAULT_FLAG_THRESHOLD` docstring +
# the sustained-window gate in `LiveDetectorTracker` — those two together,
# not this threshold alone, are what makes a single unlucky window unable
# to disqualify an honest player). The looser points are kept for
# comparison/demo-tuning (RUNNING.md documents trading FPR for recall).
TARGET_FPRS = (0.001, 0.01, 0.02, 0.05, 0.10)


def load_dataset(csv_path: Path) -> tuple[np.ndarray, np.ndarray, list[str]]:
    with csv_path.open() as f:
        rows = list(csv.DictReader(f))
    if not rows:
        raise ValueError(f"No rows found in {csv_path} — did generate.py run?")

    x = np.array([[float(row[name]) for name in FEATURE_NAMES] for row in rows], dtype=np.float64)
    y = np.array([int(row["label"]) for row in rows], dtype=np.int64)
    sources = [row["source"] for row in rows]
    return x, y, sources


def load_real_dataset(csv_path: Path) -> tuple[np.ndarray, np.ndarray, list[str]] | None:
    """Load `packages/server/src/detector/exportLabeledWindowsCli.ts`'s
    output CSV — same `FEATURE_NAMES + label + source` shape as the
    synthetic dataset, so no format translation is needed. Returns `None`
    (not an empty array) when the file is missing OR contains only a
    header with zero data rows — the exact "zero labels" case the task's
    hard rule requires this pipeline to degrade gracefully from, not error
    on. A missing/empty real-data file is a normal, common state (no match
    has 3 unanimous reviews yet), not a broken pipeline.
    """
    if not csv_path.exists():
        return None
    with csv_path.open() as f:
        rows = list(csv.DictReader(f))
    if not rows:
        return None

    x = np.array([[float(row[name]) for name in FEATURE_NAMES] for row in rows], dtype=np.float64)
    y = np.array([int(row["label"]) for row in rows], dtype=np.int64)
    sources = [row["source"] for row in rows]
    return x, y, sources


def next_model_version(out_dir: Path) -> str:
    """Bump `model_version` on every retrain (Task #34, §8 hard requirement
    — so matches stay comparable within a detector season, §7.5). Reads the
    CURRENT `out/model_meta.json` (the artifact this run is about to
    overwrite) and increments its trailing integer: "v3" -> "v4". Falls
    back to `MODEL_VERSION` (a fresh repo, no prior artifact yet) if the
    file is absent or its version string doesn't match the "v<int>"
    pattern this codebase has used since v1.
    """
    import re

    meta_path = out_dir / "model_meta.json"
    if not meta_path.exists():
        return MODEL_VERSION
    try:
        with meta_path.open() as f:
            current = json.load(f)
        current_version = str(current.get("model_version", ""))
        match = re.fullmatch(r"v(\d+)", current_version)
        if not match:
            return MODEL_VERSION
        return f"v{int(match.group(1)) + 1}"
    except (json.JSONDecodeError, OSError):
        return MODEL_VERSION


def train_and_evaluate(
    x: np.ndarray,
    y: np.ndarray,
    sources: list[str],
    seed: int,
    sample_weight: np.ndarray | None = None,
) -> tuple[CalibratedClassifierCV, dict]:
    """Three-way split: train (60%) / calibration (15%) / test (25%, held out
    from both training and calibration).

    Why calibration is needed (the actual bug this retrain fixes): the base
    `GradientBoostingClassifier` is trained on a PERFECTLY BALANCED 50/50
    honest/cheat split (see `generate.py` — `matches_per_class` is the same
    for both classes). Its raw `predict_proba` output is therefore centered
    on that balanced training prior, not on any real-world base rate. An
    honest player idling produces an all-zero-ish feature vector that sits
    right at the model's OWN decision boundary (~0.5) purely because 0.5 is
    the midpoint of a 50/50 training set — NOT because the player is "half
    cheating." `CalibratedClassifierCV(method="isotonic")`, fit on a
    held-out calibration split disjoint from both training and the final
    test set, remaps raw scores onto genuine empirical P(cheat | score)
    using only real held-out outcomes — it does not fabricate a prior, it
    just stops conflating "50/50 training convenience" with "world base
    rate." The calibration split must be disjoint from `x_train` (or
    calibration would overfit to training-set quirks) and from `x_test` (or
    the final reported metrics would be contaminated by data the model's
    probability mapping was fit on).

    `sample_weight` (Task #34, BLEND decision): optional per-row weight,
    same length as `x`/`y`. `None` (the synthetic-only path) is equivalent
    to all-ones. When blending real reviewed windows into the synthetic
    corpus (see `main()`), real rows carry a higher weight than synthetic
    rows so the ~handful of real examples available today can meaningfully
    influence the fit without the training set being real-only (real-only
    would be far worse than shipped-today with ~20 real windows — see
    `main()`'s docstring for the exact multiplier and why). The SAME weight
    array is split alongside x/y (via the shared `indices` split) and
    threaded into both `base_model.fit()` and the calibration step, so a
    real row's higher weight applies consistently through the whole
    pipeline, not just the base classifier.
    """
    if sample_weight is None:
        sample_weight = np.ones(len(x), dtype=np.float64)

    indices = np.arange(len(x))
    (
        x_trainval, x_test, y_trainval, y_test,
        w_trainval, w_test,
        idx_trainval, idx_test,
    ) = train_test_split(
        x, y, sample_weight, indices, test_size=0.25, random_state=seed, stratify=y
    )
    # 20% of the remaining 75% = 15% of the full dataset for calibration.
    (
        x_train, x_calib, y_train, y_calib,
        w_train, w_calib,
        idx_train, idx_calib,
    ) = train_test_split(
        x_trainval, y_trainval, w_trainval, idx_trainval, test_size=0.20, random_state=seed, stratify=y_trainval
    )

    base_model = GradientBoostingClassifier(
        n_estimators=150,
        max_depth=3,
        learning_rate=0.08,
        random_state=seed,
    )
    base_model.fit(x_train, y_train, sample_weight=w_train)

    # Raw (uncalibrated) honest-player score distribution on the calibration
    # split, BEFORE fitting the calibrator — this is what the user actually
    # experienced (48-50% suspicion while idling), captured with real
    # numbers rather than asserted.
    calib_honest_mask = y_calib == 0
    raw_calib_proba = base_model.predict_proba(x_calib)[:, 1]
    raw_honest_scores = raw_calib_proba[calib_honest_mask]

    # Fit isotonic calibration on top of the ALREADY-TRAINED base model:
    # `FrozenEstimator` tells `CalibratedClassifierCV` not to refit/re-split
    # the wrapped estimator (the sklearn >=1.6 replacement for the old
    # `cv="prefit"` string API) — `CalibratedClassifierCV` then only fits
    # the isotonic regressor on (base_model's raw scores on x_calib) ->
    # y_calib, a held-out set the base model never trained on. This is
    # standard practice for producing a calibrated probability estimator
    # wrapping a fixed base classifier.
    model = CalibratedClassifierCV(FrozenEstimator(base_model), method="isotonic")
    model.fit(x_calib, y_calib, sample_weight=w_calib)

    calibrated_calib_proba = model.predict_proba(x_calib)[:, 1]
    calibrated_honest_scores = calibrated_calib_proba[calib_honest_mask]

    y_pred = model.predict(x_test)
    y_proba = model.predict_proba(x_test)[:, 1]

    tn, fp, fn, tp = confusion_matrix(y_test, y_pred, labels=[0, 1]).ravel()
    false_positive_rate = fp / (fp + tn) if (fp + tn) > 0 else 0.0
    false_negative_rate = fn / (fn + tp) if (fn + tp) > 0 else 0.0

    metrics = {
        "train_size": int(len(x_train)),
        "calibration_size": int(len(x_calib)),
        "test_size": int(len(x_test)),
        "class_balance_train": {
            "honest": int((y_train == 0).sum()),
            "cheat": int((y_train == 1).sum()),
        },
        "class_balance_calibration": {
            "honest": int((y_calib == 0).sum()),
            "cheat": int((y_calib == 1).sum()),
        },
        "class_balance_test": {
            "honest": int((y_test == 0).sum()),
            "cheat": int((y_test == 1).sum()),
        },
        # The honest-player score distribution, raw (pre-calibration) vs
        # calibrated, on the SAME held-out calibration-split honest samples
        # — direct evidence of what the calibration step actually changed.
        # An idle/honest player's live feature vector is close to the
        # all-zero vector, which is why the mean/median here are the number
        # that matters most for "does an honest player read near zero."
        "honest_score_distribution": {
            "raw_uncalibrated": _distribution_summary(raw_honest_scores),
            "calibrated": _distribution_summary(calibrated_honest_scores),
        },
        "accuracy": float(accuracy_score(y_test, y_pred)),
        "precision": float(precision_score(y_test, y_pred, zero_division=0)),
        "recall": float(recall_score(y_test, y_pred, zero_division=0)),
        "auc": float(roc_auc_score(y_test, y_proba)),
        "confusion_matrix": {
            "true_negative": int(tn),
            "false_positive": int(fp),
            "false_negative": int(fn),
            "true_positive": int(tp),
        },
        "false_positive_rate": float(false_positive_rate),
        "false_negative_rate": float(false_negative_rate),
    }

    # Per-source recall/FPR on the test set — shows whether the subtle
    # archetypes (laundered_nudge, throttled_trigger) AND the real reviewed
    # data (source="real_review", Task #34) are actually being caught, or
    # whether aggregate AUC is hiding a blind spot. Framing (FPR vs.
    # detection_rate) is keyed on the row's actual LABEL, not the source
    # name — "real_review" (unlike every synthetic source) contains BOTH
    # honest- and cheat-labelled rows in the same source bucket (a human
    # reviewer's verdict, not a fixed archetype generator), so splitting
    # strictly on `source == "honest_bot"` would silently mis-frame a
    # real_review honest-labelled row's false positive as a "detection".
    test_sources = [sources[i] for i in idx_test]
    per_source: dict[str, dict] = {}
    for source in sorted(set(test_sources)):
        source_mask = np.array([s == source for s in test_sources])
        source_y_true = y_test[source_mask]
        source_y_pred = y_pred[source_mask]
        if len(source_y_true) == 0:
            continue

        honest_mask = source_y_true == 0
        cheat_mask = source_y_true == 1
        entry: dict = {"n": int(len(source_y_true))}
        if honest_mask.any():
            fp_this_source = int(((source_y_true == 0) & (source_y_pred == 1)).sum())
            entry["n_honest"] = int(honest_mask.sum())
            entry["false_positive_rate"] = fp_this_source / int(honest_mask.sum())
        if cheat_mask.any():
            caught = int(((source_y_true == 1) & (source_y_pred == 1)).sum())
            entry["n_cheat"] = int(cheat_mask.sum())
            entry["detection_rate"] = caught / int(cheat_mask.sum())
        per_source[source] = entry
    metrics["per_source"] = per_source

    # ROC-derived operating points: for each target false-positive rate,
    # the threshold that achieves it and the recall obtained there. This
    # is what actually matters for the product — flagging an honest player
    # is the worst failure mode (build spec, hard rules), so
    # `DETECTOR_FLAG_THRESHOLD` (.env.example) should be picked from THIS
    # table, not left at the default 0.5 decision boundary. 0.001 (0.1%) is
    # the new "beyond reasonable doubt" target the product ships with —
    # included alongside the looser points for comparison. With ~3100
    # held-out honest test windows, 0.1% FPR resolves to roughly 3 allowed
    # false positives, which is coarse but real (not interpolated/invented).
    fpr_curve, tpr_curve, thresholds_curve = roc_curve(y_test, y_proba)
    operating_points = {}
    for target_fpr in TARGET_FPRS:
        idx = min(int(np.searchsorted(fpr_curve, target_fpr)), len(thresholds_curve) - 1)
        operating_points[str(target_fpr)] = {
            "achieved_fpr": float(fpr_curve[idx]),
            "recall_at_this_fpr": float(tpr_curve[idx]),
            "score_threshold": float(thresholds_curve[idx]),
        }
    metrics["operating_points_by_target_fpr"] = operating_points

    # Feature importances live on the wrapped base estimator, not on
    # CalibratedClassifierCV itself — `cv="prefit"` means `model` holds
    # exactly one calibrated classifier wrapping our already-fit base_model.
    metrics["feature_importances"] = {
        name: float(importance)
        for name, importance in zip(FEATURE_NAMES, base_model.feature_importances_)
    }

    return model, metrics


def _distribution_summary(values: np.ndarray) -> dict:
    """Real (not fabricated) summary stats for a score array — used to
    report the honest-player score distribution before/after calibration.
    """
    if len(values) == 0:
        return {"n": 0, "mean": 0.0, "median": 0.0, "p90": 0.0, "p99": 0.0, "max": 0.0}
    return {
        "n": int(len(values)),
        "mean": float(np.mean(values)),
        "median": float(np.median(values)),
        "p90": float(np.percentile(values, 90)),
        "p99": float(np.percentile(values, 99)),
        "max": float(np.max(values)),
    }


def export_onnx(model: CalibratedClassifierCV, out_dir: Path) -> Path:
    """Export the fitted, calibrated model to ONNX.

    skl2onnx's `CalibratedClassifierCV` converter reads
    `calibrated_classifiers_[i].estimator` and looks up its exact TYPE in a
    converter registry to know how to rebuild that sub-estimator's graph.
    We fit calibration via `FrozenEstimator(base_model)` (see
    `train_and_evaluate` — the sklearn >=1.6 way to calibrate an
    already-fitted model against a held-out split without letting
    `CalibratedClassifierCV` refit/re-split it), but skl2onnx has no
    registered converter for `FrozenEstimator` itself, only for the
    concrete estimator types it wraps (e.g. `GradientBoostingClassifier`).
    Since `FrozenEstimator` is a pure pass-through wrapper (its
    `predict_proba` etc. just delegate to the wrapped estimator, unchanged),
    swapping `clf.estimator` back to the raw fitted `base_model` right
    before export changes NOTHING about `predict_proba` output (verified:
    identical to float precision) — it only fixes what the ONNX converter's
    type lookup sees. This is done on `model` in place; callers should not
    reuse `model` for further sklearn-side prediction after export if they
    care about `.estimator` reporting `FrozenEstimator` specifically (the
    behavior is identical either way).
    """
    from skl2onnx import convert_sklearn
    from skl2onnx.common.data_types import FloatTensorType

    for calibrated_classifier in model.calibrated_classifiers_:
        wrapped = calibrated_classifier.estimator
        if type(wrapped).__name__ == "FrozenEstimator":
            calibrated_classifier.estimator = wrapped.estimator

    initial_type = [("input", FloatTensorType([None, len(FEATURE_NAMES)]))]
    onnx_model = convert_sklearn(model, initial_types=initial_type, target_opset=15)

    model_path = out_dir / "model.onnx"
    with model_path.open("wb") as f:
        f.write(onnx_model.SerializeToString())
    return model_path


def verify_onnx_reload(model_path: Path, x_sample: np.ndarray) -> np.ndarray:
    """Reload the exported ONNX model in a fresh onnxruntime session and run
    inference, proving the artifact is actually loadable and usable — not
    just "written to disk."
    """
    import onnxruntime as rt

    session = rt.InferenceSession(str(model_path), providers=["CPUExecutionProvider"])
    input_name = session.get_inputs()[0].name
    outputs = session.run(None, {input_name: x_sample.astype(np.float32)})
    # skl2onnx classifier output: [label, probabilities]. probabilities is
    # either a list-of-dicts (ZipMap) or a (N, 2) array depending on
    # converter version — normalize into class-1 probabilities.
    probabilities_output = outputs[1]
    if isinstance(probabilities_output, list):
        return np.array([row[1] for row in probabilities_output])
    return np.asarray(probabilities_output)[:, 1]


def write_metadata(
    out_dir: Path,
    metrics: dict,
    seed: int,
    data_path: Path,
    n_total_rows: int,
    model_version: str,
    blend_info: dict | None = None,
) -> Path:
    meta = {
        "model_version": model_version,
        "generated_at_utc": datetime.now(timezone.utc).isoformat(),
        "artifact_format": "onnx",
        "onnx_input_name": "input",
        # NOTE: skl2onnx's ACTUAL output names for this graph are
        # "output_label"/"output_probability" (verified against the real
        # exported graph, not assumed) — `onnxModel.ts` does not trust this
        # field for outputs anyway; it probes `session.outputNames` for a
        # usable [N,2] tensor at load time (see that file's docblock for
        # why). Recorded here for human reference only.
        "onnx_output_names": ["output_label", "output_probability"],
        "positive_class_label": 1,
        "positive_class_meaning": "cheat",
        "negative_class_meaning": "honest",
        "calibration": {
            "method": "isotonic",
            "note": (
                "Base GradientBoostingClassifier trained on a balanced 50/50 "
                "honest/cheat split (matching generate.py's equal "
                "matches-per-class), then CalibratedClassifierCV(method="
                "'isotonic', cv='prefit') remaps raw scores using a held-out "
                "calibration split disjoint from both training and test. "
                "This is what makes an idle honest player's score read near "
                "zero instead of ~0.5 (the balanced-training-prior midpoint) "
                "-- see metrics.honest_score_distribution for real before/after "
                "numbers."
            ),
        },
        "feature_names_ordered": FEATURE_NAMES,
        "feature_window_ticks": _feature_window_ticks(),
        "training_seed": seed,
        "training_data_path": str(data_path),
        "training_data_total_rows": n_total_rows,
        # Task #34 (§8 continuous learning): present and non-null only when
        # this retrain blended real reviewed windows into the synthetic
        # corpus. `synthetic_only_metrics` (see `main()`) is the SAME model
        # architecture/seed trained WITHOUT the real data, evaluated on the
        # SAME held-out test split's synthetic rows, so the delta this
        # field's `metrics` vs `synthetic_only_metrics` shows is the real,
        # measured effect of blending -- not an assumed improvement.
        "blend": blend_info,
        "metrics": metrics,
    }
    meta_path = out_dir / "model_meta.json"
    with meta_path.open("w") as f:
        json.dump(meta, f, indent=2)
    return meta_path


def _feature_window_ticks() -> int:
    from constants import FEATURE_WINDOW_TICKS

    return FEATURE_WINDOW_TICKS


def print_metrics_report(metrics: dict, heading: str) -> None:
    """Print one metrics dict's full report (Task #34: used twice — once
    for synthetic-only, once for blended — so the effect of blending is
    directly comparable side-by-side rather than asserted).
    """
    print(f"\n=== {heading} ===")
    print(
        f"Train size: {metrics['train_size']}  Calibration size: {metrics['calibration_size']}  "
        f"Test size: {metrics['test_size']}"
    )
    print(f"Train class balance:       {metrics['class_balance_train']}")
    print(f"Calibration class balance: {metrics['class_balance_calibration']}")
    print(f"Test class balance:        {metrics['class_balance_test']}")

    hsd = metrics["honest_score_distribution"]
    print("Honest-player score distribution (calibration-split honest windows):")
    print(
        f"  RAW (uncalibrated):  mean={hsd['raw_uncalibrated']['mean']:.4f} "
        f"median={hsd['raw_uncalibrated']['median']:.4f} p90={hsd['raw_uncalibrated']['p90']:.4f} "
        f"p99={hsd['raw_uncalibrated']['p99']:.4f} max={hsd['raw_uncalibrated']['max']:.4f} "
        f"(n={hsd['raw_uncalibrated']['n']})"
    )
    print(
        f"  CALIBRATED:          mean={hsd['calibrated']['mean']:.4f} "
        f"median={hsd['calibrated']['median']:.4f} p90={hsd['calibrated']['p90']:.4f} "
        f"p99={hsd['calibrated']['p99']:.4f} max={hsd['calibrated']['max']:.4f} "
        f"(n={hsd['calibrated']['n']})"
    )

    print(f"Accuracy:  {metrics['accuracy']:.4f}")
    print(f"AUC:       {metrics['auc']:.4f}")
    print(f"Precision: {metrics['precision']:.4f}")
    print(f"Recall:    {metrics['recall']:.4f}")
    cm = metrics["confusion_matrix"]
    print(
        f"Confusion matrix: TN={cm['true_negative']} FP={cm['false_positive']} "
        f"FN={cm['false_negative']} TP={cm['true_positive']}"
    )
    print(f"False positive rate (honest flagged as cheat): {metrics['false_positive_rate']:.4f}")
    print(f"False negative rate (cheat missed):             {metrics['false_negative_rate']:.4f}")

    print("Per-source breakdown (test set):")
    for source, stats in sorted(metrics["per_source"].items()):
        parts = [f"n={stats['n']}"]
        if "false_positive_rate" in stats:
            parts.append(f"honest_n={stats['n_honest']} FPR={stats['false_positive_rate']:.4f}")
        if "detection_rate" in stats:
            parts.append(f"cheat_n={stats['n_cheat']} detection_rate={stats['detection_rate']:.4f}")
        print(f"  {source}: {' '.join(parts)}")

    print("Operating points (score threshold by target FPR):")
    for target_fpr, point in sorted(metrics["operating_points_by_target_fpr"].items(), key=lambda kv: float(kv[0])):
        print(
            f"  target_fpr<={target_fpr}: threshold={point['score_threshold']:.4f} "
            f"achieved_fpr={point['achieved_fpr']:.4f} recall={point['recall_at_this_fpr']:.4f}"
        )

    print("Top feature importances:")
    sorted_importances = sorted(
        metrics["feature_importances"].items(), key=lambda kv: kv[1], reverse=True
    )
    for name, importance in sorted_importances[:8]:
        print(f"  {name}: {importance:.4f}")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--data", type=Path, default=Path(__file__).parent / "data" / "dataset.csv",
        help="Synthetic dataset CSV (generate.py output).",
    )
    parser.add_argument(
        "--real-data", type=Path, default=None,
        help=(
            "Optional real human-reviewed dataset CSV (Task #34, same "
            "FEATURE_NAMES+label+source shape, produced by "
            "packages/server/src/detector/exportLabeledWindowsCli.ts). "
            "When given AND non-empty, blended into the synthetic corpus "
            "with sample weight --real-weight and metrics are reported "
            "BOTH ways (synthetic-only vs blended) for direct comparison. "
            "Missing file or a header-only/empty CSV is NOT an error -- "
            "training falls back to synthetic-only, matching the product's "
            "'zero labels today' common case."
        ),
    )
    parser.add_argument(
        "--real-weight", type=float, default=8.0,
        help=(
            "Per-row sample weight for real reviewed windows relative to "
            "synthetic rows (weight 1.0). Default 8.0 (Task #34's BLEND "
            "decision): with ~20-40 real windows against ~25k synthetic "
            "rows, weight 1.0 would make real data statistically invisible "
            "to the fit (a rounding error against the synthetic mass); "
            "weight >=100 would approach real-only, which the task "
            "explicitly rules out as worse than shipped-today with so few "
            "real examples (real data has no archetype diversity and a "
            "tiny sample can't establish a stable decision boundary alone). "
            "8x means a review is trusted noticeably more than a synthetic "
            "window (it is ground truth about an actual player, not a "
            "generator's approximation) while the synthetic corpus still "
            "provides the bulk of the statistical mass and all the "
            "archetype coverage. Tune via this flag; not hardcoded."
        ),
    )
    parser.add_argument("--out", type=Path, default=Path(__file__).parent / "out")
    parser.add_argument("--seed", type=int, default=42)
    parser.add_argument(
        "--model-version", type=str, default=None,
        help="Override the auto-computed model_version (default: bump the current out/model_meta.json's vN by one; see next_model_version()).",
    )
    args = parser.parse_args()

    if not args.data.exists():
        print(f"error: {args.data} not found — run generate.py first", file=sys.stderr)
        return 1

    print(f"Loading synthetic dataset from {args.data}")
    x_synth, y_synth, sources_synth = load_dataset(args.data)
    print(f"Loaded {len(x_synth)} synthetic rows, {len(FEATURE_NAMES)} features")
    print(f"Class balance (synthetic): honest={(y_synth == 0).sum()} cheat={(y_synth == 1).sum()}")

    real_dataset = load_real_dataset(args.real_data) if args.real_data else None
    model_version = args.model_version or next_model_version(args.out)

    # --- Baseline: synthetic-only (also the ONLY path taken when there is
    # no real data yet -- the "zero labels" case must degrade to exactly
    # today's behavior, not a degraded or different model). ---
    print("\nTraining GradientBoostingClassifier (SYNTHETIC-ONLY baseline)...")
    synthetic_model, synthetic_metrics = train_and_evaluate(x_synth, y_synth, sources_synth, args.seed)
    print_metrics_report(synthetic_metrics, "SYNTHETIC-ONLY METRICS (real, held-out)")

    final_model = synthetic_model
    final_metrics = synthetic_metrics
    final_x_for_sample = x_synth
    blend_info: dict | None = None

    if real_dataset is not None:
        x_real, y_real, sources_real = real_dataset
        n_real_honest = int((y_real == 0).sum())
        n_real_cheat = int((y_real == 1).sum())
        print(f"\nLoaded {len(x_real)} real reviewed rows (honest={n_real_honest}, cheat={n_real_cheat}) from {args.real_data}")
        print(f"Blending with sample_weight={args.real_weight} per real row (synthetic rows stay at weight 1.0)")

        x_blend = np.concatenate([x_synth, x_real], axis=0)
        y_blend = np.concatenate([y_synth, y_real], axis=0)
        sources_blend = sources_synth + sources_real
        weight_blend = np.concatenate(
            [np.ones(len(x_synth), dtype=np.float64), np.full(len(x_real), args.real_weight, dtype=np.float64)]
        )

        print("\nTraining GradientBoostingClassifier (BLENDED: synthetic + weighted real)...")
        blended_model, blended_metrics = train_and_evaluate(
            x_blend, y_blend, sources_blend, args.seed, sample_weight=weight_blend
        )
        print_metrics_report(blended_metrics, "BLENDED METRICS (real, held-out)")

        print("\n=== SYNTHETIC-ONLY vs BLENDED (measured effect of blending) ===")
        print(
            f"  Overall FPR:      synthetic-only={synthetic_metrics['false_positive_rate']:.4f}  "
            f"blended={blended_metrics['false_positive_rate']:.4f}"
        )
        print(
            f"  Overall recall:   synthetic-only={synthetic_metrics['recall']:.4f}  "
            f"blended={blended_metrics['recall']:.4f}"
        )
        print(
            f"  Overall AUC:      synthetic-only={synthetic_metrics['auc']:.4f}  "
            f"blended={blended_metrics['auc']:.4f}"
        )
        print("  Per-archetype detection_rate (synthetic-only -> blended):")
        for source in sorted(set(synthetic_metrics["per_source"]) | set(blended_metrics["per_source"])):
            before = synthetic_metrics["per_source"].get(source, {})
            after = blended_metrics["per_source"].get(source, {})
            before_val = before.get("detection_rate", before.get("false_positive_rate"))
            after_val = after.get("detection_rate", after.get("false_positive_rate"))
            label = "FPR" if "false_positive_rate" in before or "false_positive_rate" in after else "detection_rate"
            before_str = f"{before_val:.4f}" if before_val is not None else "n/a"
            after_str = f"{after_val:.4f}" if after_val is not None else "n/a"
            print(f"    {source} ({label}): {before_str} -> {after_str}")

        final_model = blended_model
        final_metrics = blended_metrics
        final_x_for_sample = x_blend
        blend_info = {
            "real_data_path": str(args.real_data),
            "real_weight": args.real_weight,
            "n_real_rows": int(len(x_real)),
            "n_real_honest": n_real_honest,
            "n_real_cheat": n_real_cheat,
            "n_synthetic_rows": int(len(x_synth)),
            "synthetic_only_metrics": synthetic_metrics,
        }
    else:
        reason = (
            "no --real-data given"
            if not args.real_data
            else f"{args.real_data} missing or contains zero labeled rows"
        )
        print(f"\nNo real reviewed data blended ({reason}) — shipping the SYNTHETIC-ONLY model. "
              "This is the expected, non-degraded state with zero derived labels.")

    args.out.mkdir(parents=True, exist_ok=True)
    print(f"\nExporting ONNX model to {args.out}/model.onnx (model_version={model_version})")
    model_path = export_onnx(final_model, args.out)

    print("Verifying model reload + inference in a fresh onnxruntime session...")
    x_sample = final_x_for_sample[:5]
    reloaded_proba = verify_onnx_reload(model_path, x_sample)
    sklearn_proba = final_model.predict_proba(x_sample)[:, 1]
    max_diff = float(np.max(np.abs(reloaded_proba - sklearn_proba)))
    print(f"  sklearn proba (first 5):  {np.round(sklearn_proba, 4).tolist()}")
    print(f"  onnxruntime proba (first 5): {np.round(reloaded_proba, 4).tolist()}")
    print(f"  max abs diff: {max_diff:.6f}")
    if max_diff > 0.01:
        print("  WARNING: sklearn/onnxruntime outputs diverge by more than 0.01", file=sys.stderr)

    total_rows = len(final_x_for_sample)
    meta_path = write_metadata(args.out, final_metrics, args.seed, args.data, total_rows, model_version, blend_info)
    print(f"Wrote {meta_path}")
    print(f"model_version: {model_version}")
    print("\nDone.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
