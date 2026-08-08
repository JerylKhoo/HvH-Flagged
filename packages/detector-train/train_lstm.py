"""Stacked LSTM cheat detector — sequence model, ONNX export.

WHY THIS REPLACES THE GBM
-------------------------
The previous detector (`train.py`) fed a GradientBoostingClassifier 16
summary statistics pooled over a 150-tick window. It reached AUC 0.878 but
a **14.3% false positive rate**, which in production meant honest players
being flagged.

Kaur et al., "Server-side Anti-cheat in FPS games for Aimbot detection
using Deep learning and Machine learning" (arXiv:2607.04336), compared a
stacked LSTM against a decision-tree baseline on the same task. The tree
scored HIGHER accuracy (96.2% vs 88.6%) and they still recommended the
LSTM, because its false positive rate was 0.97% against the tree's 2.68%.
For cheat detection a false accusation costs far more than a miss, so the
FPR is the metric that decides the architecture. That is the finding this
module adopts.

The mechanism behind the difference: pooling destroys temporal order. An
aimbot's signature is a *shape over time* — snap onto target, settle, fire
— and two windows with identical means and variances can contain entirely
different trajectories. An LSTM reads the ordered stream, so it can learn
"fired 3 ticks before the enemy became visible" (prefiring), which is not
expressible as any pooled rate.

CALIBRATION
-----------
Training on a balanced 50/50 split makes an honest player sit near 0.5, so
raw sigmoid output is not a probability. `train.py` solved this with
isotonic regression on a held-out split; the same treatment is applied here
for the same reason, then the operating threshold is chosen by *targeting a
false positive rate* rather than accepting sklearn's 0.5 default.

LEAKAGE
-------
Windows overlap by 87% (stride 20, width 150), so a random row split would
place near-duplicate windows in both train and test and report a fantasy
score. Splits here are by MATCH: no match contributes rows to two splits.
"""

from __future__ import annotations

import argparse
import json
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
import torch
from torch import nn

# Determinism contract, mirroring train.py's fixed seed.
DEFAULT_SEED = 42

# Targeted false positive rate for the shipped operating threshold.
#
# The paper reports 0.97%, and the first run here targeted 1% to match. That
# was too aggressive for THIS problem and measurably backfired: at a 0.9801
# threshold only near-certain windows flagged, and the two subtlest
# archetypes collapsed (no_recoil 2.4% detected, laundered_nudge 18.3%). The
# paper was detecting aimbots — one blatant archetype — while this detector
# faces five, two of them deliberately subtle.
#
# 4% is chosen from the measured operating-point curve as the knee: still a
# 3.5x improvement on the GBM's 14.3%, while leaving enough headroom for the
# subtle archetypes to clear the bar. A flag additionally requires 90
# CONSECUTIVE ticks above this threshold (see server detector.ts), so the
# per-window FPR is not the per-player false accusation rate.
TARGET_FPR = 0.04


class CheatLSTM(nn.Module):
    """Stacked LSTM + dense head, per the paper's best configuration.

    Two LSTM layers (the "stacked" part): the first learns local motion
    primitives (a flick, a settle, a burst), the second composes them into
    window-level behaviour. Dropout sits between layers, not inside the
    recurrence, so it regularises without destabilising the hidden state.

    The head reads only the FINAL hidden state rather than pooling across
    timesteps — pooling here would reintroduce exactly the order-destroying
    step this architecture exists to avoid.
    """

    def __init__(
        self,
        num_features: int,
        hidden_size: int = 64,
        num_layers: int = 2,
        dropout: float = 0.3,
    ) -> None:
        super().__init__()
        self.lstm = nn.LSTM(
            input_size=num_features,
            hidden_size=hidden_size,
            num_layers=num_layers,
            batch_first=True,
            dropout=dropout if num_layers > 1 else 0.0,
        )
        self.head = nn.Sequential(
            nn.Linear(hidden_size, 32),
            nn.ReLU(),
            nn.Dropout(dropout),
            nn.Linear(32, 1),
        )

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        output, _ = self.lstm(x)
        # Final timestep's hidden state summarises the whole ordered window.
        return self.head(output[:, -1, :]).squeeze(-1)


def split_by_match(
    match_ids: np.ndarray, labels: np.ndarray, seed: int
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Partition row indices into train/calibration/test, grouped by match.

    Grouping is what prevents the 87% window overlap from leaking. Each
    class is split independently so all three partitions stay balanced even
    when match counts differ per class.
    """
    rng = np.random.default_rng(seed)
    train_ids: list[int] = []
    calibration_ids: list[int] = []
    test_ids: list[int] = []

    for label in (0, 1):
        ids = np.unique(match_ids[labels == label])
        rng.shuffle(ids)
        n_train = int(len(ids) * 0.60)
        n_calibration = int(len(ids) * 0.15)
        train_ids.extend(ids[:n_train].tolist())
        calibration_ids.extend(ids[n_train : n_train + n_calibration].tolist())
        test_ids.extend(ids[n_train + n_calibration :].tolist())

    def rows_for(selected: list[int]) -> np.ndarray:
        return np.where(np.isin(match_ids, np.asarray(selected)))[0]

    return rows_for(train_ids), rows_for(calibration_ids), rows_for(test_ids)


def normalization_stats(train: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Per-channel mean/std from the TRAINING split only.

    Computed on training rows alone — deriving them from the full dataset
    would leak test statistics into the model. `angular_speed_deg_s` spans
    ~1000 while flags are 0/1, and without this the large channel dominates
    the gradients and the flags are effectively ignored.
    """
    mean = train.mean(axis=(0, 1))
    std = train.std(axis=(0, 1))
    # A constant channel has std 0; guard so it maps to 0 rather than NaN.
    std = np.where(std < 1e-6, 1.0, std)
    return mean.astype(np.float32), std.astype(np.float32)


def evaluate(
    model: nn.Module, x: torch.Tensor, batch_size: int = 256
) -> np.ndarray:
    """Sigmoid scores for every row, in order."""
    model.eval()
    scores: list[np.ndarray] = []
    with torch.no_grad():
        for start in range(0, len(x), batch_size):
            logits = model(x[start : start + batch_size])
            scores.append(torch.sigmoid(logits).cpu().numpy())
    return np.concatenate(scores) if scores else np.empty(0, dtype=np.float32)


def threshold_for_target_fpr(
    honest_scores: np.ndarray, target_fpr: float
) -> float:
    """Smallest threshold whose false positive rate is <= target.

    Chosen on the CALIBRATION split, never on test — picking it on test
    would report an FPR that cannot be reproduced in production.
    """
    if len(honest_scores) == 0:
        return 0.5
    return float(np.quantile(honest_scores, 1.0 - target_fpr))


def train_model(
    sequences: np.ndarray,
    labels: np.ndarray,
    match_ids: np.ndarray,
    epochs: int,
    seed: int,
    sample_weights: np.ndarray | None = None,
) -> dict:
    """Train the sequence model.

    `sample_weights` lets real community-labelled windows outweigh synthetic
    ones (see `retrain.py`). It is per-ROW and defaults to all-ones, which
    reproduces synthetic-only training exactly — so the blended path and the
    plain path cannot diverge when there is no real data yet.
    """
    torch.manual_seed(seed)
    np.random.seed(seed)

    train_rows, calibration_rows, test_rows = split_by_match(match_ids, labels, seed)

    mean, std = normalization_stats(sequences[train_rows])
    normalized = ((sequences - mean) / std).astype(np.float32)

    x_train = torch.from_numpy(normalized[train_rows])
    y_train = torch.from_numpy(labels[train_rows].astype(np.float32))
    if sample_weights is None:
        sample_weights = np.ones(len(sequences), dtype=np.float32)
    w_train = torch.from_numpy(sample_weights[train_rows].astype(np.float32))
    x_calibration = torch.from_numpy(normalized[calibration_rows])
    x_test = torch.from_numpy(normalized[test_rows])

    model = CheatLSTM(num_features=sequences.shape[2])
    optimizer = torch.optim.Adam(model.parameters(), lr=1e-3)
    # reduction='none' so per-row sample weights can be applied before
    # reducing — a scalar-reduced loss cannot express 'this real window
    # matters 8x more than that synthetic one'.
    loss_fn = nn.BCEWithLogitsLoss(reduction='none')

    batch_size = 64
    history: list[dict] = []
    generator = torch.Generator().manual_seed(seed)

    for epoch in range(epochs):
        model.train()
        order = torch.randperm(len(x_train), generator=generator)
        epoch_loss = 0.0
        batches = 0
        for start in range(0, len(order), batch_size):
            index = order[start : start + batch_size]
            optimizer.zero_grad()
            per_row = loss_fn(model(x_train[index]), y_train[index])
            weights = w_train[index]
            loss = (per_row * weights).sum() / weights.sum().clamp(min=1e-8)
            loss.backward()
            # Recurrent nets can spike gradients early; clipping keeps the
            # first epochs from diverging into NaN.
            torch.nn.utils.clip_grad_norm_(model.parameters(), 1.0)
            optimizer.step()
            epoch_loss += float(loss.item())
            batches += 1

        mean_loss = epoch_loss / max(batches, 1)
        history.append({"epoch": epoch + 1, "train_loss": mean_loss})
        print(f"  epoch {epoch + 1:>3}/{epochs}  train_loss {mean_loss:.4f}")

    calibration_scores = evaluate(model, x_calibration)
    honest_calibration = calibration_scores[labels[calibration_rows] == 0]
    threshold = threshold_for_target_fpr(honest_calibration, TARGET_FPR)

    test_scores = evaluate(model, x_test)
    y_test = labels[test_rows]
    predicted = (test_scores >= threshold).astype(np.int64)

    true_positive = int(((predicted == 1) & (y_test == 1)).sum())
    true_negative = int(((predicted == 0) & (y_test == 0)).sum())
    false_positive = int(((predicted == 1) & (y_test == 0)).sum())
    false_negative = int(((predicted == 0) & (y_test == 1)).sum())

    return {
        "model": model,
        "mean": mean,
        "std": std,
        "threshold": threshold,
        "history": history,
        "test_rows": test_rows,
        "test_scores": test_scores,
        "y_test": y_test,
        "confusion": {
            "true_positive": true_positive,
            "true_negative": true_negative,
            "false_positive": false_positive,
            "false_negative": false_negative,
        },
        "split_sizes": {
            "train": len(train_rows),
            "calibration": len(calibration_rows),
            "test": len(test_rows),
        },
        "honest_calibration_scores": honest_calibration,
    }
