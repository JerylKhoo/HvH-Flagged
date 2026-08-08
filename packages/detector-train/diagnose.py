#!/usr/bin/env python3
"""Diagnostic script (NOT part of the shipped pipeline): measures (1)
per-feature separation (AUC) between honest and each cheat archetype, and
(2) the REAL product-level detection rate — i.e. what fraction of matches
of each archetype actually trip `LiveDetectorTracker`'s sustained-evidence
gate (threshold=0.938, 90 consecutive ticks) — using held-out synthetic
matches generated with a seed disjoint from the training seed (42), so
these numbers are not contaminated by anything the model trained on.

Usage:
    python diagnose.py --seed 4242 --matches-per-class 40
"""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

import numpy as np
import onnxruntime as rt
from sklearn.metrics import roc_auc_score

from constants import ARENA_WALL_MAX, ARENA_WALL_MIN, FEATURE_WINDOW_TICKS
from features import FEATURE_NAMES, extract_features
from geometry import AABB, Vec3
from honest_bot import generate_honest_match
from reference_cheats import CHEAT_GENERATORS
from rng import Rng

TICKS_PER_MATCH = 1800
FEATURE_WINDOW_STRIDE_TICKS = 20

# Must match packages/server/src/detector.ts's DEFAULT_FLAG_THRESHOLD /
# SUSTAINED_FLAG_WINDOW_TICKS exactly — these are the real product gates.
PRODUCT_THRESHOLD = 0.9437
PRODUCT_SUSTAINED_TICKS = 90


def build_walls() -> list[AABB]:
    return [AABB(min=Vec3(*ARENA_WALL_MIN), max=Vec3(*ARENA_WALL_MAX))]


def windows_from_match(records) -> list[list]:
    windows = []
    i = 0
    while i + FEATURE_WINDOW_TICKS <= len(records):
        windows.append(records[i : i + FEATURE_WINDOW_TICKS])
        i += FEATURE_WINDOW_STRIDE_TICKS
    return windows


def load_model(model_path: Path):
    session = rt.InferenceSession(str(model_path), providers=["CPUExecutionProvider"])
    input_name = session.get_inputs()[0].name

    # Find a usable [N,2] float tensor output (same probing logic as
    # onnxModel.ts, since the raw ZipMap output cannot be read here either
    # if the fix wasn't applied — but train.py's own verify step already
    # proves proba works in Python's onnxruntime, so just take the second
    # output directly here for the diagnostic).
    def predict(features: list[float]) -> float:
        x = np.array([features], dtype=np.float32)
        outputs = session.run(None, {input_name: x})
        proba = outputs[1]
        if isinstance(proba, list):
            return float(proba[0][1])
        return float(np.asarray(proba)[0, 1])

    return predict


def sustained_flag(records, predict) -> tuple[bool, int, float]:
    """Returns (flagged, max_consecutive_above_threshold, max_score) using
    the EXACT sliding-window + streak logic LiveDetectorTracker uses.
    """
    streak = 0
    max_streak = 0
    max_score = 0.0
    for end in range(FEATURE_WINDOW_TICKS, len(records) + 1, 1):
        window = records[end - FEATURE_WINDOW_TICKS : end]
        feats = extract_features(window)
        score = predict(feats)
        max_score = max(max_score, score)
        if score >= PRODUCT_THRESHOLD:
            streak += 1
            max_streak = max(max_streak, streak)
        else:
            streak = 0
        if max_streak >= PRODUCT_SUSTAINED_TICKS:
            return True, max_streak, max_score
    return False, max_streak, max_score


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--seed", type=int, default=4242, help="Held-out seed, disjoint from training seed 42.")
    parser.add_argument("--matches-per-class", type=int, default=40)
    parser.add_argument("--model", type=Path, default=Path(__file__).parent / "out" / "model.onnx")
    parser.add_argument("--sustained-sample", type=int, default=15, help="How many matches per archetype to run the (slow) full sustained-window sweep on.")
    args = parser.parse_args()

    walls = build_walls()
    root_rng = Rng(args.seed)

    print(f"=== Generating held-out data: seed={args.seed} (disjoint from training seed 42) ===\n")

    # --- Per-feature AUC: honest vs. each archetype, computed on windows ---
    honest_rows = []
    for i in range(args.matches_per_class):
        match_rng = root_rng.spawn_child(salt=i + 1)
        records = generate_honest_match(match_rng, TICKS_PER_MATCH, 12.0, walls)
        for w in windows_from_match(records):
            honest_rows.append(extract_features(w))
    honest_x = np.array(honest_rows)
    print(f"honest_bot: {len(honest_rows)} windows from {args.matches_per_class} matches")

    cheat_rows_by_archetype: dict[str, list] = {}
    cheat_matches_by_archetype: dict[str, list] = {}
    for name, gen in sorted(CHEAT_GENERATORS.items()):
        rows = []
        matches = []
        for i in range(args.matches_per_class):
            match_rng = root_rng.spawn_child(salt=200_000 + hash(name) % 10_000 + i + 1)
            records = gen(match_rng, TICKS_PER_MATCH, 12.0, walls)
            matches.append(records)
            for w in windows_from_match(records):
                rows.append(extract_features(w))
        cheat_rows_by_archetype[name] = rows
        cheat_matches_by_archetype[name] = matches
        print(f"{name}: {len(rows)} windows from {args.matches_per_class} matches")

    print("\n=== PER-FEATURE AUC: honest vs. EACH archetype (0.5=no signal, 1.0=perfect separation) ===")
    header = f"{'feature':38s}" + "".join(f"{name[:14]:>16s}" for name in sorted(CHEAT_GENERATORS.keys())) + f"{'ALL_CHEATS':>16s}"
    print(header)

    all_cheat_rows = [r for rows in cheat_rows_by_archetype.values() for r in rows]
    all_cheat_x = np.array(all_cheat_rows)

    feature_aucs_all = {}
    for fi, fname in enumerate(FEATURE_NAMES):
        line = f"{fname:38s}"
        for name in sorted(CHEAT_GENERATORS.keys()):
            cx = np.array(cheat_rows_by_archetype[name])
            y = np.concatenate([np.zeros(len(honest_x)), np.ones(len(cx))])
            x = np.concatenate([honest_x[:, fi], cx[:, fi]])
            try:
                auc = roc_auc_score(y, x)
                auc = max(auc, 1 - auc)  # direction-agnostic separation
            except ValueError:
                auc = float("nan")
            line += f"{auc:16.3f}"
        y_all = np.concatenate([np.zeros(len(honest_x)), np.ones(len(all_cheat_x))])
        x_all = np.concatenate([honest_x[:, fi], all_cheat_x[:, fi]])
        auc_all = roc_auc_score(y_all, x_all)
        auc_all = max(auc_all, 1 - auc_all)
        feature_aucs_all[fname] = auc_all
        line += f"{auc_all:16.3f}"
        print(line)

    print("\nFeatures ranked by separation vs ALL cheats combined (low = likely dead weight):")
    for fname, auc in sorted(feature_aucs_all.items(), key=lambda kv: kv[1]):
        tag = "WEAK" if auc < 0.6 else ("MODERATE" if auc < 0.75 else "STRONG")
        print(f"  {fname:38s} auc={auc:.3f}  [{tag}]")

    # --- Real product-level detection: sustained-window gate ---
    if not args.model.exists():
        print(f"\nmodel not found at {args.model}, skipping product-level sustained-gate eval")
        return 0

    predict = load_model(args.model)

    print(f"\n=== PRODUCT-LEVEL sustained-evidence detection (threshold={PRODUCT_THRESHOLD}, sustained_ticks={PRODUCT_SUSTAINED_TICKS}) ===")
    print(f"(sampling {args.sustained_sample} matches/archetype -- full sliding-window sweep is O(ticks) inferences/match)\n")

    n_sample = min(args.sustained_sample, args.matches_per_class)

    honest_flags = 0
    honest_max_streaks = []
    for records in [
        generate_honest_match(root_rng.spawn_child(salt=900_000 + i + 1), TICKS_PER_MATCH, 12.0, walls)
        for i in range(n_sample)
    ]:
        flagged, max_streak, max_score = sustained_flag(records, predict)
        honest_flags += int(flagged)
        honest_max_streaks.append(max_streak)
    print(f"honest_bot: {honest_flags}/{n_sample} matches flagged (FPR={honest_flags/n_sample:.3f}), max_streak seen={max(honest_max_streaks)}")

    for name in sorted(CHEAT_GENERATORS.keys()):
        matches = cheat_matches_by_archetype[name][:n_sample]
        flags = 0
        max_streaks = []
        max_scores = []
        for records in matches:
            flagged, max_streak, max_score = sustained_flag(records, predict)
            flags += int(flagged)
            max_streaks.append(max_streak)
            max_scores.append(max_score)
        print(
            f"{name}: {flags}/{n_sample} matches flagged (detection_rate={flags/n_sample:.3f}), "
            f"max_streak_seen={max(max_streaks)}, max_score_seen={max(max_scores):.3f}"
        )

    return 0


if __name__ == "__main__":
    sys.exit(main())
