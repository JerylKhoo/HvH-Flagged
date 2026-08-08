"""Metrics, ONNX export, and CLI for the LSTM detector.

Split from `train_lstm.py` so each file stays focused: that module owns the
architecture and the training loop, this one owns everything that turns a
trained model into a shippable artifact.

THE NORMALIZATION IS BAKED IN
-----------------------------
Per-channel mean/std are folded into the exported graph as a leading
subtract-and-divide rather than published as numbers for the server to
apply. The GBM shipped its scaling as metadata and it silently drifted out
of sync with the server more than once. A graph that normalizes its own
input cannot drift: the server feeds raw per-tick features and gets a
probability back.
"""

from __future__ import annotations

import argparse
import json
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
import torch
from torch import nn

from sequence_features import SEQUENCE_FEATURE_NAMES
from train_lstm import DEFAULT_SEED, TARGET_FPR, train_model


class DeployableDetector(nn.Module):
    """Trained model + baked-in normalization + sigmoid.

    Exported graph contract:
        input   "input"        float32 [N, T, F]  raw per-tick features
        output  "probability"  float32 [N]        P(cheat)

    A single probability column, not sklearn's [N,2] pair — the ZipMap
    workaround in `packages/server/src/detector/onnxModel.ts` exists because
    the GBM export produced a map output that onnxruntime-node could not
    read. A plain tensor avoids that class of problem entirely.
    """

    def __init__(self, model: nn.Module, mean: np.ndarray, std: np.ndarray) -> None:
        super().__init__()
        self.model = model
        self.register_buffer("mean", torch.from_numpy(mean).view(1, 1, -1))
        self.register_buffer("std", torch.from_numpy(std).view(1, 1, -1))

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        return torch.sigmoid(self.model((x - self.mean) / self.std))


def roc_auc(scores: np.ndarray, labels: np.ndarray) -> float:
    """AUC via the rank identity (no sklearn dependency for one number)."""
    positive = scores[labels == 1]
    negative = scores[labels == 0]
    if len(positive) == 0 or len(negative) == 0:
        return float("nan")
    order = np.argsort(np.concatenate([positive, negative]))
    ranks = np.empty(len(order), dtype=np.float64)
    ranks[order] = np.arange(1, len(order) + 1)
    rank_sum = ranks[: len(positive)].sum()
    return float(
        (rank_sum - len(positive) * (len(positive) + 1) / 2)
        / (len(positive) * len(negative))
    )


def per_source_rates(
    scores: np.ndarray, labels: np.ndarray, sources: np.ndarray, threshold: float
) -> dict:
    """Detection rate per cheat archetype, false positive rate for honest.

    Per-source numbers are what caught `throttled_trigger` sitting at 0%
    while the headline accuracy looked healthy. Aggregates hide dead
    archetypes; this does not.
    """
    result: dict[str, dict] = {}
    for name in sorted(set(sources.tolist())):
        mask = sources == name
        if not mask.any():
            continue
        flagged = float((scores[mask] >= threshold).mean())
        is_honest = int(labels[mask][0]) == 0
        result[name] = {
            "n": int(mask.sum()),
            ("false_positive_rate" if is_honest else "detection_rate"): flagged,
        }
    return result


def operating_points(scores: np.ndarray, labels: np.ndarray) -> dict:
    """Recall achievable at several target false positive rates.

    Lets the report state the tradeoff explicitly instead of defending one
    hardcoded threshold.
    """
    honest = scores[labels == 0]
    cheat = scores[labels == 1]
    points: dict[str, dict] = {}
    for target in (0.001, 0.005, 0.01, 0.05):
        if len(honest) == 0:
            continue
        threshold = float(np.quantile(honest, 1.0 - target))
        points[str(target)] = {
            "score_threshold": threshold,
            "achieved_fpr": float((honest >= threshold).mean()),
            "recall_at_this_fpr": float((cheat >= threshold).mean()),
        }
    return points


def export_onnx(
    model: nn.Module,
    mean: np.ndarray,
    std: np.ndarray,
    num_ticks: int,
    num_features: int,
    out_path: Path,
) -> None:
    deployable = DeployableDetector(model, mean, std).eval()
    example = torch.zeros(1, num_ticks, num_features, dtype=torch.float32)
    torch.onnx.export(
        deployable,
        (example,),
        str(out_path),
        input_names=["input"],
        output_names=["probability"],
        # Batch is dynamic (the server scores several players at once);
        # the tick axis is fixed, because the window width is part of the
        # detector contract and a variable-length window would change what
        # the score means.
        dynamic_axes={"input": {0: "batch"}, "probability": {0: "batch"}},
        opset_version=17,
        dynamo=False,
    )


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data", type=Path, default=Path("data/sequences.npz"))
    parser.add_argument("--out-dir", type=Path, default=Path("out"))
    parser.add_argument("--epochs", type=int, default=30)
    parser.add_argument("--seed", type=int, default=DEFAULT_SEED)
    parser.add_argument(
        "--model-name",
        default="model_lstm.onnx",
        help="Written alongside the existing GBM rather than over it, so a "
        "regression can be rolled back by pointing DETECTOR_MODEL_PATH back.",
    )
    args = parser.parse_args()

    data = np.load(args.data, allow_pickle=False)
    sequences = data["sequences"]
    labels = data["labels"]
    sources = data["sources"]
    match_ids = data["match_ids"]

    print(f"data      : {sequences.shape} from {args.data}")
    print(f"honest    : {int((labels == 0).sum())}   cheat: {int((labels == 1).sum())}")
    print("training  :")

    result = train_model(sequences, labels, match_ids, args.epochs, args.seed)

    scores = result["test_scores"]
    y_test = result["y_test"]
    threshold = result["threshold"]
    confusion = result["confusion"]

    honest_total = confusion["true_negative"] + confusion["false_positive"]
    cheat_total = confusion["true_positive"] + confusion["false_negative"]
    predicted_positive = confusion["true_positive"] + confusion["false_positive"]

    accuracy = (confusion["true_positive"] + confusion["true_negative"]) / max(
        len(y_test), 1
    )
    precision = confusion["true_positive"] / max(predicted_positive, 1)
    recall = confusion["true_positive"] / max(cheat_total, 1)
    false_positive_rate = confusion["false_positive"] / max(honest_total, 1)

    args.out_dir.mkdir(parents=True, exist_ok=True)
    model_path = args.out_dir / args.model_name
    export_onnx(
        result["model"],
        result["mean"],
        result["std"],
        sequences.shape[1],
        sequences.shape[2],
        model_path,
    )

    test_sources = sources[result["test_rows"]]
    metadata = {
        "model_version": "lstm-v1",
        "generated_at_utc": datetime.now(timezone.utc).isoformat(),
        "artifact_format": "onnx",
        "architecture": {
            "type": "stacked_lstm",
            "hidden_size": 64,
            "num_layers": 2,
            "dropout": 0.3,
            "dense_head": [32, 1],
            "citation": "Kaur et al., arXiv:2607.04336 — stacked LSTM chosen "
            "over tree baseline on false-positive rate (0.97% vs 2.68%), "
            "despite the tree's higher raw accuracy.",
        },
        "onnx_input_name": "input",
        "onnx_output_name": "probability",
        "onnx_input_shape": ["batch", int(sequences.shape[1]), int(sequences.shape[2])],
        "normalization": {
            "applied": "baked into the exported graph",
            "mean": result["mean"].tolist(),
            "std": result["std"].tolist(),
        },
        "sequence_feature_names": SEQUENCE_FEATURE_NAMES,
        "feature_window_ticks": int(sequences.shape[1]),
        "training_seed": args.seed,
        "training_data_path": str(args.data),
        "epochs": args.epochs,
        "training_history": result["history"],
        "flag_threshold": threshold,
        "flag_threshold_rationale": (
            f"Chosen on a held-out calibration split targeting {TARGET_FPR:.1%} "
            "false positive rate, not sklearn's 0.5 default. Splits are grouped "
            "by match so 87%-overlapping windows cannot leak across them."
        ),
        "metrics": {
            "split_sizes": result["split_sizes"],
            "accuracy": accuracy,
            "precision": precision,
            "recall": recall,
            "auc": roc_auc(scores, y_test),
            "false_positive_rate": false_positive_rate,
            "false_negative_rate": confusion["false_negative"] / max(cheat_total, 1),
            "confusion_matrix": confusion,
            "per_source": per_source_rates(scores, y_test, test_sources, threshold),
            "operating_points_by_target_fpr": operating_points(scores, y_test),
            "final_train_loss": result["history"][-1]["train_loss"]
            if result["history"]
            else None,
        },
    }

    meta_path = args.out_dir / (model_path.stem + "_meta.json")
    meta_path.write_text(json.dumps(metadata, indent=2) + "\n")

    print()
    print(f"  wrote {model_path}")
    print(f"  wrote {meta_path}")
    print()
    print(f"  threshold {threshold:.4f}  (target FPR {TARGET_FPR:.1%})")
    print(f"  accuracy  {accuracy:.4f}")
    print(f"  precision {precision:.4f}")
    print(f"  recall    {recall:.4f}")
    print(f"  AUC       {metadata['metrics']['auc']:.4f}")
    print(f"  FPR       {false_positive_rate:.4f}")
    print()
    for name, stats in metadata["metrics"]["per_source"].items():
        rate = stats.get("detection_rate", stats.get("false_positive_rate"))
        kind = "detect" if "detection_rate" in stats else "FPR   "
        print(f"    {name:<20} {kind} {rate:.4f}  (n={stats['n']})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
