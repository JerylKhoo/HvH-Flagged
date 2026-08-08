"""Build the sequence training set: [N, T, F] windows + labels.

Deliberately reuses `honest_bot.generate_honest_match` and the
`CHEAT_GENERATORS` registry unchanged. The behaviour models are not the
thing being replaced here — only the REPRESENTATION is (ordered per-tick
sequences instead of 16 pooled summary statistics). Reusing the generators
means a head-to-head against the GBM compares architectures, not datasets.

Output is a compressed .npz:
    sequences  float32 [N, T, F]
    labels     int64   [N]
    sources    <U32    [N]   -- archetype name, for per-source metrics
    match_ids  int64   [N]   -- which match each window came from

`match_ids` exists because of a subtle leak: `windows_from_match` slices
with a stride shorter than the window (20 vs 150), so consecutive windows
OVERLAP by 87%. Splitting rows at random would put near-duplicate windows
in both train and test and report a fantasy accuracy. `train_lstm.py`
splits on match_id so no match contributes to two splits.
"""

from __future__ import annotations

import argparse
from pathlib import Path

import numpy as np

from constants import ARENA_HALF_EXTENT
from generate import TICKS_PER_MATCH, build_arena_walls, windows_from_match
from honest_bot import generate_honest_match
from reference_cheats import CHEAT_GENERATORS
from rng import Rng
from sequence_features import (
    SEQUENCE_FEATURE_COUNT,
    SEQUENCE_FEATURE_NAMES,
    extract_sequence,
)


def build_sequence_dataset(
    seed: int, matches_per_class: int
) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    """Returns (sequences, labels, sources, match_ids).

    Salting mirrors `generate.py` exactly (honest matches from
    `salt=idx+1`, cheat matches from `salt=100_000+idx+1`) so a given seed
    produces the same underlying behaviour as the summary-stat dataset.
    """
    walls = build_arena_walls()
    root_rng = Rng(seed)

    sequences: list[list[list[float]]] = []
    labels: list[int] = []
    sources: list[str] = []
    match_ids: list[int] = []

    next_match_id = 0

    for match_idx in range(matches_per_class):
        match_rng = root_rng.spawn_child(salt=match_idx + 1)
        records = generate_honest_match(
            match_rng, TICKS_PER_MATCH, ARENA_HALF_EXTENT, walls
        )
        for window in windows_from_match(records):
            sequences.append(extract_sequence(window))
            labels.append(0)
            sources.append("honest_bot")
            match_ids.append(next_match_id)
        next_match_id += 1

    cheat_names = sorted(CHEAT_GENERATORS.keys())
    for match_idx in range(matches_per_class):
        cheat_name = cheat_names[match_idx % len(cheat_names)]
        generator = CHEAT_GENERATORS[cheat_name]
        match_rng = root_rng.spawn_child(salt=100_000 + match_idx + 1)
        records = generator(match_rng, TICKS_PER_MATCH, ARENA_HALF_EXTENT, walls)
        for window in windows_from_match(records):
            sequences.append(extract_sequence(window))
            labels.append(1)
            sources.append(cheat_name)
            match_ids.append(next_match_id)
        next_match_id += 1

    array = np.asarray(sequences, dtype=np.float32)
    if array.ndim != 3 or array.shape[2] != SEQUENCE_FEATURE_COUNT:
        raise ValueError(
            f"expected [N, T, {SEQUENCE_FEATURE_COUNT}] sequences, got {array.shape}"
        )
    if not np.isfinite(array).all():
        # A NaN here would train silently and poison inference downstream —
        # exactly the failure mode that made an honest player read as 1.00.
        raise ValueError("non-finite value in generated sequences")

    return (
        array,
        np.asarray(labels, dtype=np.int64),
        np.asarray(sources, dtype="<U32"),
        np.asarray(match_ids, dtype=np.int64),
    )


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--seed", type=int, default=42, help="RNG seed (determinism contract).")
    parser.add_argument(
        "--matches-per-class",
        type=int,
        default=150,
        help="Matches generated per class (honest, cheat).",
    )
    parser.add_argument(
        "--out",
        type=Path,
        default=Path("data/sequences.npz"),
        help="Destination .npz path.",
    )
    args = parser.parse_args()

    sequences, labels, sources, match_ids = build_sequence_dataset(
        args.seed, args.matches_per_class
    )

    args.out.parent.mkdir(parents=True, exist_ok=True)
    np.savez_compressed(
        args.out,
        sequences=sequences,
        labels=labels,
        sources=sources,
        match_ids=match_ids,
        feature_names=np.asarray(SEQUENCE_FEATURE_NAMES, dtype="<U40"),
    )

    honest = int((labels == 0).sum())
    cheat = int((labels == 1).sum())
    print(f"wrote {args.out}")
    print(f"  shape     : {sequences.shape}  (windows, ticks, features)")
    print(f"  honest    : {honest}")
    print(f"  cheat     : {cheat}")
    print(f"  matches   : {int(match_ids.max()) + 1}")
    for name in sorted(set(sources.tolist())):
        print(f"    {name:<20} {int((sources == name).sum())}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
