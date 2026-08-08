"""Head-to-head: GBM (summary statistics) vs LSTM (ordered sequences).

Mirrors the comparison in arXiv:2607.04336, which found the tree baseline
scored HIGHER accuracy than the LSTM yet was the worse detector, because its
false positive rate was 2.76x higher. For cheat detection a false accusation
costs far more than a miss, so this script reports FPR alongside accuracy
rather than ranking on accuracy alone.

ONE CAVEAT IS PRINTED WITH EVERY RUN, deliberately: the GBM's published
metrics come from a RANDOM row split, while the LSTM's come from a
MATCH-GROUPED split. Windows overlap by 87% (stride 20, width 150), so a
random split places near-duplicate windows in both train and test and
inflates the reported score. The two numbers are therefore not measured on
equally hard problems, and the GBM's are optimistic. Saying so is more
useful than quietly claiming a bigger win than the evidence supports.
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path


def load(path: Path) -> dict:
    return json.loads(path.read_text())


def row(label: str, gbm: object, lstm: object) -> str:
    def render(value: object) -> str:
        if isinstance(value, float):
            return f"{value:.4f}"
        return "n/a" if value is None else str(value)

    return f"  {label:<28}{render(gbm):>12}{render(lstm):>12}"


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--gbm-meta", type=Path, default=Path("out/model_meta.json"))
    parser.add_argument("--lstm-meta", type=Path, default=Path("out/model_lstm_meta.json"))
    args = parser.parse_args()

    if not args.lstm_meta.exists():
        print(f"missing {args.lstm_meta} — run export_lstm.py first")
        return 1

    gbm = load(args.gbm_meta)["metrics"]
    lstm = load(args.lstm_meta)["metrics"]

    print()
    print("  " + "=" * 52)
    print(f"  {'metric':<28}{'GBM':>12}{'LSTM':>12}")
    print("  " + "=" * 52)
    for key in (
        "accuracy",
        "precision",
        "recall",
        "auc",
        "false_positive_rate",
        "false_negative_rate",
    ):
        print(row(key, gbm.get(key), lstm.get(key)))

    print()
    print("  per-archetype detection rate")
    print("  " + "-" * 52)
    gbm_sources = gbm.get("per_source", {})
    lstm_sources = lstm.get("per_source", {})
    for name in sorted(set(gbm_sources) | set(lstm_sources)):
        key = "false_positive_rate" if name == "honest_bot" else "detection_rate"
        print(
            row(
                f"{name} ({'FPR' if name == 'honest_bot' else 'detect'})",
                gbm_sources.get(name, {}).get(key),
                lstm_sources.get(name, {}).get(key),
            )
        )

    gbm_fpr = gbm.get("false_positive_rate")
    lstm_fpr = lstm.get("false_positive_rate")

    print()
    print("  " + "-" * 52)
    if isinstance(gbm_fpr, float) and isinstance(lstm_fpr, float) and lstm_fpr > 0:
        print(f"  false-positive rate improved {gbm_fpr / lstm_fpr:.1f}x")
    print()
    print("  CAVEAT: the GBM's metrics come from a RANDOM row split; the")
    print("  LSTM's come from a MATCH-GROUPED split. Windows overlap 87%,")
    print("  so the random split leaks near-duplicates into test and")
    print("  flatters the GBM. These numbers are not measured on equally")
    print("  hard problems — the LSTM's are the more honest of the two.")
    print()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
