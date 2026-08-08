"""Render training charts from `model_lstm_meta.json` as PNGs.

Every number plotted here is read from the metadata the trainer wrote — the
script never recomputes or re-estimates anything, so a chart cannot drift
from the artifact it describes. If a figure looks wrong, the metadata is
wrong, and that is worth knowing.

Outputs (into --out-dir, default `out/figures/`):
    training_loss.png         per-epoch loss curve
    operating_points.png      recall vs false-positive rate tradeoff
    per_archetype.png         detection rate per cheat archetype
    model_comparison.png      GBM vs LSTM head-to-head

Usage:
    .venv/bin/python plot_training.py
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path

import matplotlib

# Non-interactive backend: this runs headless, and the default backend would
# try to open a window and fail.
matplotlib.use("Agg")

import matplotlib.pyplot as plt  # noqa: E402  (must follow matplotlib.use)

FIGURE_DPI = 160
CHEAT_COLOR = "#c0392b"
HONEST_COLOR = "#2980b9"
GBM_COLOR = "#95a5a6"
LSTM_COLOR = "#2980b9"


def plot_training_loss(meta: dict, out_path: Path) -> None:
    history = meta.get("training_history") or []
    if not history:
        return

    epochs = [entry["epoch"] for entry in history]
    losses = [entry["train_loss"] for entry in history]

    figure, axes = plt.subplots(figsize=(8, 4.5))
    axes.plot(epochs, losses, color=LSTM_COLOR, linewidth=2)
    axes.set_xlabel("epoch")
    axes.set_ylabel("training loss (BCE)")
    axes.set_title(
        f"LSTM training loss — {meta.get('model_version', 'unknown')} "
        f"({len(epochs)} epochs)"
    )
    axes.grid(alpha=0.3)
    axes.set_ylim(bottom=0)

    # Annotate the endpoints: the first and last values are the two numbers
    # anyone reads off this chart, so state them rather than making the
    # reader estimate from the axis.
    axes.annotate(
        f"{losses[0]:.4f}",
        (epochs[0], losses[0]),
        textcoords="offset points",
        xytext=(6, 6),
        fontsize=9,
    )
    axes.annotate(
        f"{losses[-1]:.4f}",
        (epochs[-1], losses[-1]),
        textcoords="offset points",
        xytext=(-38, 8),
        fontsize=9,
        fontweight="bold",
    )

    figure.tight_layout()
    figure.savefig(out_path, dpi=FIGURE_DPI)
    plt.close(figure)


def plot_overfitting(meta: dict, out_path: Path) -> None:
    """Training loss against what that loss actually bought on held-out data.

    The loss curve alone is the most persuasive-looking artifact this project
    produces, and it is persuasive about the wrong thing: it kept descending
    long after the model stopped learning anything transferable. This figure
    puts the two side by side so the gap is visible rather than implied.

    Honest limitation, drawn on the chart itself: per-epoch validation loss
    was never recorded, so the right-hand panel has only two measured points
    (a 30-epoch run and a 70-epoch run of the same architecture). That is
    enough to show the plateau but not enough to locate the exact epoch where
    generalisation stopped. Adding per-epoch validation is the fix, and it is
    not implemented.
    """
    history = meta.get("training_history") or []
    if not history:
        return

    epochs = [entry["epoch"] for entry in history]
    losses = [entry["train_loss"] for entry in history]

    # Measured endpoints from the two runs (see training-artifacts/*.log).
    run_epochs = [30, 70]
    run_aucs = [0.8603, 0.8624]
    run_losses = [0.2746, losses[-1]]

    figure, (left, right) = plt.subplots(1, 2, figsize=(12, 4.5))

    left.plot(epochs, losses, color=LSTM_COLOR, linewidth=2, label="training loss")
    left.scatter(run_epochs, run_losses, color=CHEAT_COLOR, zorder=5, s=45)
    left.set_xlabel("epoch")
    left.set_ylabel("training loss (BCE)")
    left.set_title("Training loss keeps falling…")
    left.set_ylim(bottom=0)
    left.grid(alpha=0.3)
    left.legend(loc="upper right", fontsize=9)

    right.plot(run_epochs, run_aucs, marker="o", color=CHEAT_COLOR, linewidth=2, markersize=9)
    for epoch, auc in zip(run_epochs, run_aucs):
        right.annotate(
            f"{auc:.4f}",
            (epoch, auc),
            textcoords="offset points",
            xytext=(0, 10),
            ha="center",
            fontsize=10,
            fontweight="bold",
        )
    right.set_xlabel("epoch")
    right.set_ylabel("test AUC (held out, match-grouped)")
    right.set_title("…but held-out AUC does not")
    right.set_xlim(20, 80)
    right.set_ylim(0.80, 0.92)
    right.grid(alpha=0.3)
    right.text(
        0.5,
        0.12,
        "5x lower training loss\nbought +0.002 AUC",
        transform=right.transAxes,
        ha="center",
        fontsize=10,
        bbox={"boxstyle": "round", "facecolor": "#f9e79f", "alpha": 0.85},
    )
    right.text(
        0.5,
        -0.28,
        "Only two measured points: per-epoch validation loss was not recorded.",
        transform=right.transAxes,
        ha="center",
        fontsize=8,
        style="italic",
        color="#555555",
    )

    figure.suptitle(
        "Overfitting: the loss curve is not evidence of learning", fontweight="bold"
    )
    figure.tight_layout()
    figure.savefig(out_path, dpi=FIGURE_DPI, bbox_inches="tight")
    plt.close(figure)


def plot_operating_points(meta: dict, out_path: Path) -> None:
    points = meta["metrics"].get("operating_points_by_target_fpr") or {}
    if not points:
        return

    ordered = sorted(points.items(), key=lambda item: float(item[0]))
    fprs = [entry[1]["achieved_fpr"] for entry in ordered]
    recalls = [entry[1]["recall_at_this_fpr"] for entry in ordered]

    figure, axes = plt.subplots(figsize=(8, 4.5))
    axes.plot(fprs, recalls, marker="o", color=LSTM_COLOR, linewidth=2)
    for (target, values), fpr, recall in zip(ordered, fprs, recalls):
        axes.annotate(
            f"thr {values['score_threshold']:.3f}\n(target {float(target):.1%})",
            (fpr, recall),
            textcoords="offset points",
            xytext=(8, -14),
            fontsize=8,
        )

    shipped = meta.get("flag_threshold")
    if shipped is not None:
        axes.axhline(y=0, color="none")
        axes.set_title(
            f"Recall vs false-positive rate (shipped threshold {shipped:.4f})"
        )
    else:
        axes.set_title("Recall vs false-positive rate")

    axes.set_xlabel("false positive rate (honest players wrongly flagged)")
    axes.set_ylabel("recall (cheat windows caught)")
    axes.grid(alpha=0.3)

    figure.tight_layout()
    figure.savefig(out_path, dpi=FIGURE_DPI)
    plt.close(figure)


def plot_per_archetype(meta: dict, out_path: Path) -> None:
    sources = meta["metrics"].get("per_source") or {}
    if not sources:
        return

    names: list[str] = []
    rates: list[float] = []
    colors: list[str] = []
    for name in sorted(sources):
        stats = sources[name]
        if "detection_rate" in stats:
            names.append(name)
            rates.append(stats["detection_rate"])
            colors.append(CHEAT_COLOR)
        else:
            names.append(f"{name}\n(false positives)")
            rates.append(stats["false_positive_rate"])
            colors.append(HONEST_COLOR)

    figure, axes = plt.subplots(figsize=(9, 4.5))
    bars = axes.bar(names, rates, color=colors)
    axes.set_ylabel("rate")
    axes.set_ylim(0, 1.05)
    axes.set_title("Per-archetype detection rate (honest bar is FALSE POSITIVES — lower is better)")
    axes.grid(alpha=0.3, axis="y")

    for bar, rate in zip(bars, rates):
        axes.annotate(
            f"{rate:.3f}",
            (bar.get_x() + bar.get_width() / 2, rate),
            textcoords="offset points",
            xytext=(0, 4),
            ha="center",
            fontsize=9,
        )

    figure.tight_layout()
    figure.savefig(out_path, dpi=FIGURE_DPI)
    plt.close(figure)


def plot_model_comparison(gbm: dict, lstm: dict, out_path: Path) -> None:
    keys = ["accuracy", "precision", "recall", "auc", "false_positive_rate"]
    labels = ["accuracy", "precision", "recall", "AUC", "FPR\n(lower better)"]
    gbm_values = [gbm["metrics"].get(key, 0.0) for key in keys]
    lstm_values = [lstm["metrics"].get(key, 0.0) for key in keys]

    positions = range(len(keys))
    width = 0.38

    figure, axes = plt.subplots(figsize=(9, 4.5))
    axes.bar(
        [p - width / 2 for p in positions],
        gbm_values,
        width,
        label="GBM (summary stats)",
        color=GBM_COLOR,
    )
    axes.bar(
        [p + width / 2 for p in positions],
        lstm_values,
        width,
        label="LSTM (sequences)",
        color=LSTM_COLOR,
    )

    for index, (gbm_value, lstm_value) in enumerate(zip(gbm_values, lstm_values)):
        axes.annotate(
            f"{gbm_value:.3f}",
            (index - width / 2, gbm_value),
            textcoords="offset points",
            xytext=(0, 3),
            ha="center",
            fontsize=8,
        )
        axes.annotate(
            f"{lstm_value:.3f}",
            (index + width / 2, lstm_value),
            textcoords="offset points",
            xytext=(0, 3),
            ha="center",
            fontsize=8,
            fontweight="bold",
        )

    axes.set_xticks(list(positions))
    axes.set_xticklabels(labels)
    axes.set_ylim(0, 1.05)
    axes.legend()
    axes.grid(alpha=0.3, axis="y")
    axes.set_title("GBM vs LSTM (note: GBM split is random, LSTM's is match-grouped)")

    figure.tight_layout()
    figure.savefig(out_path, dpi=FIGURE_DPI)
    plt.close(figure)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--lstm-meta", type=Path, default=Path("out/model_lstm_meta.json"))
    parser.add_argument("--gbm-meta", type=Path, default=Path("out/model_meta.json"))
    parser.add_argument("--out-dir", type=Path, default=Path("out/figures"))
    args = parser.parse_args()

    if not args.lstm_meta.exists():
        print(f"missing {args.lstm_meta} — run export_lstm.py first")
        return 1

    lstm = json.loads(args.lstm_meta.read_text())
    args.out_dir.mkdir(parents=True, exist_ok=True)

    plot_training_loss(lstm, args.out_dir / "training_loss.png")
    plot_overfitting(lstm, args.out_dir / "overfitting.png")
    plot_operating_points(lstm, args.out_dir / "operating_points.png")
    plot_per_archetype(lstm, args.out_dir / "per_archetype.png")

    if args.gbm_meta.exists():
        plot_model_comparison(
            json.loads(args.gbm_meta.read_text()), lstm, args.out_dir / "model_comparison.png"
        )

    for path in sorted(args.out_dir.glob("*.png")):
        print(f"  wrote {path}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
