#!/usr/bin/env python3
"""Generate synthetic training data (§8): honest bots + reference cheats.

Usage:
    python generate.py --seed 42 --matches-per-class 120 --out data/dataset.csv

Same `--seed` ALWAYS produces the same dataset (hard rule: seeded,
reproducible generation) — this script never touches Python's global
`random` module; every draw flows through an explicit `rng.Rng` instance
seeded from the CLI argument.

Output is a CSV: one row per sliding-window sample, columns
`FEATURE_NAMES` (see `features.py`) plus `label` (1 = cheat, 0 = honest)
and `source` (which generator produced the underlying match, for
per-archetype metrics in `train.py`).
"""

from __future__ import annotations

import argparse
import csv
import sys
from pathlib import Path

from constants import (
    ARENA_HALF_EXTENT,
    ARENA_WALL_MAX,
    ARENA_WALL_MIN,
    FEATURE_WINDOW_STRIDE_TICKS,
    FEATURE_WINDOW_TICKS,
)
from features import FEATURE_NAMES, extract_features
from geometry import AABB, Vec3
from honest_bot import generate_honest_match
from reference_cheats import CHEAT_GENERATORS
from rng import Rng
from tick_record import TickRecord

# Ticks per synthetic match. 1800 ticks @ 30 Hz = 60 simulated seconds —
# long enough to produce several visibility episodes and dozens of shots
# per match, short enough that generation stays fast.
TICKS_PER_MATCH = 1800


def build_arena_walls() -> list[AABB]:
    """One interior wall splitting the arena, so occlusion actually
    happens sometimes (a wall-less arena would make the "aim-onset while
    occluded" feature vacuously zero for every class).
    """
    return [
        AABB(
            min=Vec3(*ARENA_WALL_MIN),
            max=Vec3(*ARENA_WALL_MAX),
        )
    ]


def windows_from_match(records: list[TickRecord]) -> list[list[TickRecord]]:
    """Slice one match's tick stream into overlapping fixed-width windows."""
    windows = []
    i = 0
    while i + FEATURE_WINDOW_TICKS <= len(records):
        windows.append(records[i : i + FEATURE_WINDOW_TICKS])
        i += FEATURE_WINDOW_STRIDE_TICKS
    return windows


def generate_dataset(seed: int, matches_per_class: int) -> list[dict]:
    """Returns a list of row dicts: FEATURE_NAMES + label + source."""
    walls = build_arena_walls()
    rows: list[dict] = []

    root_rng = Rng(seed)

    # Honest class: `matches_per_class` independent honest-bot matches.
    for match_idx in range(matches_per_class):
        match_rng = root_rng.spawn_child(salt=match_idx + 1)
        records = generate_honest_match(match_rng, TICKS_PER_MATCH, ARENA_HALF_EXTENT, walls)
        for window in windows_from_match(records):
            feature_vector = extract_features(window)
            row = dict(zip(FEATURE_NAMES, feature_vector))
            row["label"] = 0
            row["source"] = "honest_bot"
            rows.append(row)

    # Cheat class: spread `matches_per_class` matches evenly across every
    # registered archetype so no single cheat dominates the positive class.
    cheat_names = sorted(CHEAT_GENERATORS.keys())
    for match_idx in range(matches_per_class):
        cheat_name = cheat_names[match_idx % len(cheat_names)]
        generator = CHEAT_GENERATORS[cheat_name]
        # Salt offset so cheat matches draw from a disjoint RNG stream vs
        # the honest matches above (same root seed, no accidental reuse).
        match_rng = root_rng.spawn_child(salt=100_000 + match_idx + 1)
        records = generator(match_rng, TICKS_PER_MATCH, ARENA_HALF_EXTENT, walls)
        for window in windows_from_match(records):
            feature_vector = extract_features(window)
            row = dict(zip(FEATURE_NAMES, feature_vector))
            row["label"] = 1
            row["source"] = cheat_name
            rows.append(row)

    return rows


def write_csv(rows: list[dict], out_path: Path) -> None:
    out_path.parent.mkdir(parents=True, exist_ok=True)
    fieldnames = [*FEATURE_NAMES, "label", "source"]
    with out_path.open("w", newline="") as f:
        writer = csv.DictWriter(f, fieldnames=fieldnames)
        writer.writeheader()
        for row in rows:
            writer.writerow(row)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--seed", type=int, default=42, help="RNG seed (determinism contract).")
    parser.add_argument(
        "--matches-per-class",
        type=int,
        default=120,
        help="Number of synthetic matches to generate for EACH of honest/cheat classes.",
    )
    parser.add_argument(
        "--out",
        type=Path,
        default=Path(__file__).parent / "data" / "dataset.csv",
        help="Output CSV path (default: data/dataset.csv, gitignored).",
    )
    args = parser.parse_args()

    if args.matches_per_class < 1:
        print("error: --matches-per-class must be >= 1", file=sys.stderr)
        return 1

    print(f"Generating dataset: seed={args.seed} matches_per_class={args.matches_per_class}")
    rows = generate_dataset(args.seed, args.matches_per_class)

    n_honest = sum(1 for r in rows if r["label"] == 0)
    n_cheat = sum(1 for r in rows if r["label"] == 1)
    print(f"Total window samples: {len(rows)} (honest={n_honest}, cheat={n_cheat})")

    source_counts: dict[str, int] = {}
    for r in rows:
        source_counts[r["source"]] = source_counts.get(r["source"], 0) + 1
    print("Samples by source:")
    for source, count in sorted(source_counts.items()):
        print(f"  {source}: {count}")

    write_csv(rows, args.out)
    print(f"Wrote {args.out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
