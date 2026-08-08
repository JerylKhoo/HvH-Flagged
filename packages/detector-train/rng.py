"""Seeded PRNG, ported from `packages/sim/src/rng.ts` (mulberry32).

Not required to be bit-identical to the TS generator (Python floats/ints
work differently at the bit level and nothing here cross-validates against
TS output), but reproduces the SAME algorithm shape and determinism
guarantee: a `Rng` constructed from a given seed always produces the same
sequence. This is what "seeded/reproducible generation" means for this
package (see FLAGGED_BUILD_SPEC.md hard rules) — same seed in generate.py's
CLI ⇒ same dataset, every run.

Never use Python's global `random` module state implicitly; every
generator function in this package takes an explicit `Rng` instance.
"""

from __future__ import annotations

MASK_32 = 0xFFFFFFFF


class Rng:
    """Mutable mulberry32 generator. Deliberately stateful (unlike the pure
    TS `RngState` + `nextFloat` pair) since Python call sites here thread a
    single generator through long procedural generation loops; wrapping
    every draw in a new immutable state would add noise without benefit in
    this offline data-generation context (no replay-determinism-via-network
    concern here, unlike the live sim).
    """

    def __init__(self, seed: int) -> None:
        self._state = seed & MASK_32

    def next_float(self) -> float:
        """Next float in [0, 1)."""
        self._state = (self._state + 0x6D2B79F5) & MASK_32
        t = self._state
        t = _mul32(t ^ (t >> 15), t | 1)
        t = (t + _mul32(t ^ (t >> 7), t | 61)) & MASK_32
        return ((t ^ (t >> 14)) & MASK_32) / 4294967296.0

    def uniform(self, low: float, high: float) -> float:
        return low + self.next_float() * (high - low)

    def gauss(self, mean: float, stddev: float) -> float:
        """Box-Muller normal draw using two `next_float()` calls."""
        import math

        u1 = max(self.next_float(), 1e-12)
        u2 = self.next_float()
        z = math.sqrt(-2.0 * math.log(u1)) * math.cos(2.0 * math.pi * u2)
        return mean + z * stddev

    def choice(self, options: list) -> object:
        idx = int(self.next_float() * len(options))
        idx = min(idx, len(options) - 1)
        return options[idx]

    def spawn_child(self, salt: int) -> "Rng":
        """Deterministically derive an independent child RNG from this one.

        Used so each simulated match/player gets its own decorrelated
        stream without consuming the parent's sequence non-deterministically
        (order-of-calls independent — salted by an explicit integer the
        caller controls, e.g. a match index).
        """
        mixed = (self._state ^ (salt * 0x9E3779B1)) & MASK_32
        return Rng(mixed)


def _mul32(a: int, b: int) -> int:
    return (a * b) & MASK_32
