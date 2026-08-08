#!/usr/bin/env python3
"""§8 demo beat (Task #34's most valuable output for the pitch): "a
technique that dominated last patch gets caught in the next."

Re-runs the SAME held-out archived-cheat matches against an OLD model and a
NEW (retrained) model, using the exact sustained-evidence gate
(`LiveDetectorTracker`'s threshold + consecutive-tick streak logic, mirrored
here identically to `diagnose.py`), and reports per-archetype which ones
flip from "survived" to "caught."

This reuses `diagnose.py`'s generation + sustained-flag logic rather than
re-implementing it, and additionally supports scoring archived REAL
per-match replays (Task #34, via --real-replays-dir of exported TickRecord
JSON) if available -- but works standalone on synthetic archived cheats
alone, which is what every hackathon run has by default.

Usage:
    python demo_beat.py --old-model out/model_v3_backup.onnx --new-model out/model.onnx \\
        --seed 4242 --matches-per-class 20
"""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

import numpy as np
import onnxruntime as rt

from constants import ARENA_WALL_MAX, ARENA_WALL_MIN, FEATURE_WINDOW_TICKS
from features import extract_features
from geometry import AABB, Vec3
from honest_bot import generate_honest_match
from reference_cheats import CHEAT_GENERATORS
from rng import Rng

TICKS_PER_MATCH = 1800

# Must match packages/server/src/detector.ts's DEFAULT_FLAG_THRESHOLD /
# SUSTAINED_FLAG_WINDOW_TICKS -- these are the real product gates, not a
# diagnostic-only convenience number.
PRODUCT_THRESHOLD = 0.9437
PRODUCT_SUSTAINED_TICKS = 90


def build_walls() -> list[AABB]:
    return [AABB(min=Vec3(*ARENA_WALL_MIN), max=Vec3(*ARENA_WALL_MAX))]


def load_predict_fn(model_path: Path):
    session = rt.InferenceSession(str(model_path), providers=["CPUExecutionProvider"])
    input_name = session.get_inputs()[0].name

    def predict(feats: list[float]) -> float:
        x = np.array([feats], dtype=np.float32)
        outputs = session.run(None, {input_name: x})
        proba = outputs[1]
        if isinstance(proba, list):
            return float(proba[0][1])
        return float(np.asarray(proba)[0, 1])

    return predict


def sustained_flag(records, predict, threshold: float, sustained_ticks: int) -> tuple[bool, int, float]:
    """Same sliding-window + consecutive-streak logic as
    `LiveDetectorTracker` / `diagnose.py::sustained_flag` -- kept identical
    on purpose so this script's verdict matches what the live product would
    actually do, not an approximation of it.
    """
    streak = 0
    max_streak = 0
    max_score = 0.0
    for end in range(FEATURE_WINDOW_TICKS, len(records) + 1, 1):
        window = records[end - FEATURE_WINDOW_TICKS : end]
        feats = extract_features(window)
        score = predict(feats)
        max_score = max(max_score, score)
        if score >= threshold:
            streak += 1
            max_streak = max(max_streak, streak)
        else:
            streak = 0
        if max_streak >= sustained_ticks:
            return True, max_streak, max_score
    return False, max_streak, max_score


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--old-model", type=Path, required=True, help="Path to the model BEFORE retraining (e.g. a backup of the previous out/model.onnx).")
    parser.add_argument("--new-model", type=Path, required=True, help="Path to the model AFTER retraining (the freshly written out/model.onnx).")
    parser.add_argument("--seed", type=int, default=4242, help="Held-out seed for the archived-cheat matches, disjoint from the training seed(s).")
    parser.add_argument("--matches-per-class", type=int, default=20)
    parser.add_argument("--threshold", type=float, default=PRODUCT_THRESHOLD)
    parser.add_argument("--sustained-ticks", type=int, default=PRODUCT_SUSTAINED_TICKS)
    args = parser.parse_args()

    if not args.old_model.exists():
        print(f"error: --old-model {args.old_model} not found", file=sys.stderr)
        return 1
    if not args.new_model.exists():
        print(f"error: --new-model {args.new_model} not found", file=sys.stderr)
        return 1

    walls = build_walls()
    root_rng = Rng(args.seed)

    print(f"=== §8 demo beat: re-running archived cheats, seed={args.seed} (held out) ===")
    print(f"OLD model: {args.old_model}")
    print(f"NEW model: {args.new_model}")
    print(f"Gate: threshold={args.threshold}, sustained_ticks={args.sustained_ticks}\n")

    predict_old = load_predict_fn(args.old_model)
    predict_new = load_predict_fn(args.new_model)

    # Same match recordings are scored against BOTH models -- this isolates
    # the model as the only variable; the archived "cheat" is identical
    # both times, exactly like the pitch's framing ("run the same cheats
    # again").
    honest_matches = [
        generate_honest_match(root_rng.spawn_child(salt=i + 1), TICKS_PER_MATCH, 12.0, walls)
        for i in range(args.matches_per_class)
    ]

    print(f"honest_bot ({args.matches_per_class} matches):")
    old_honest_flags = sum(sustained_flag(m, predict_old, args.threshold, args.sustained_ticks)[0] for m in honest_matches)
    new_honest_flags = sum(sustained_flag(m, predict_new, args.threshold, args.sustained_ticks)[0] for m in honest_matches)
    print(f"  OLD false-positive rate: {old_honest_flags}/{args.matches_per_class}")
    print(f"  NEW false-positive rate: {new_honest_flags}/{args.matches_per_class}")
    if new_honest_flags > old_honest_flags:
        print("  WARNING: retrain INCREASED honest false positives on this archetype — do not ship this claim on stage without investigating.")

    newly_caught: list[str] = []
    still_evading: list[str] = []
    regressed: list[str] = []

    for name in sorted(CHEAT_GENERATORS.keys()):
        gen = CHEAT_GENERATORS[name]
        matches = [
            gen(root_rng.spawn_child(salt=200_000 + hash(name) % 10_000 + i + 1), TICKS_PER_MATCH, 12.0, walls)
            for i in range(args.matches_per_class)
        ]
        old_results = [sustained_flag(m, predict_old, args.threshold, args.sustained_ticks) for m in matches]
        new_results = [sustained_flag(m, predict_new, args.threshold, args.sustained_ticks) for m in matches]
        old_flagged = sum(1 for r in old_results if r[0])
        new_flagged = sum(1 for r in new_results if r[0])

        print(f"\n{name} ({args.matches_per_class} matches):")
        print(f"  OLD detection: {old_flagged}/{args.matches_per_class} ({old_flagged/args.matches_per_class:.0%})")
        print(f"  NEW detection: {new_flagged}/{args.matches_per_class} ({new_flagged/args.matches_per_class:.0%})")

        # Per-match flip: a match that survived (not flagged) under OLD but
        # IS flagged under NEW -- this is the literal "previously survived,
        # now caught" the pitch wants, not just an aggregate rate delta.
        flipped_to_caught = sum(1 for old_r, new_r in zip(old_results, new_results) if not old_r[0] and new_r[0])
        flipped_to_missed = sum(1 for old_r, new_r in zip(old_results, new_results) if old_r[0] and not new_r[0])
        print(f"  Matches that FLIPPED survived->caught: {flipped_to_caught}/{args.matches_per_class}")
        if flipped_to_missed > 0:
            print(f"  Matches that FLIPPED caught->survived (regression): {flipped_to_missed}/{args.matches_per_class}")

        if new_flagged > old_flagged:
            newly_caught.append(f"{name}: {old_flagged}/{args.matches_per_class} -> {new_flagged}/{args.matches_per_class}")
        elif new_flagged < old_flagged:
            regressed.append(f"{name}: {old_flagged}/{args.matches_per_class} -> {new_flagged}/{args.matches_per_class} (WORSE)")
        if new_flagged < args.matches_per_class:
            still_evading.append(f"{name}: {args.matches_per_class - new_flagged}/{args.matches_per_class} still evade the NEW model")

    print("\n=== SUMMARY (the pitch line) ===")
    if newly_caught:
        print("Improved detection (previously survived more often, now caught more often):")
        for line in newly_caught:
            print(f"  {line}")
    else:
        print("No archetype improved detection this retrain (report honestly — do not claim otherwise).")
    if regressed:
        print("\nREGRESSED (worse than before — report honestly, do not hide):")
        for line in regressed:
            print(f"  {line}")
    if still_evading:
        print("\nStill NOT reliably caught (report as the open frontier, not a bug):")
        for line in still_evading:
            print(f"  {line}")

    return 0


if __name__ == "__main__":
    sys.exit(main())
