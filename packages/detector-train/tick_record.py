"""The per-tick record shape shared by every generator (honest + cheat).

This is the synthetic analogue of `@flagged/sim`'s `PlayerState` +
`TickEvent` stream (see `packages/sim/src/state.ts`), reduced to exactly the
fields `features.py` needs to compute windowed detector features. Keeping it
as one small dataclass (rather than ad-hoc dicts) means every generator
produces a structurally identical stream regardless of which behavior model
wrote it.
"""

from __future__ import annotations

from dataclasses import dataclass


@dataclass(frozen=True)
class TickRecord:
    """One tick of one player's state + this-tick events, ground truth.

    Fields map onto sim concepts:
      - yaw/pitch: this player's look direction this tick (post any cheat
        modification) — the "input stream" the detector ultimately sees.
      - enemy_yaw/enemy_pitch/enemy_pos_*: enemy state, for computing
        "aim-onset while occluded" and lead/target features.
      - enemy_visible: true LOS to the enemy this tick (ground truth, mirrors
        `los()` — NOT gated by whether this player's own honest view would
        show it, matching `HitEvent.targetOccluded`'s semantics of being
        computed against full authoritative state).
      - fired: whether a `FireEvent` was emitted this tick (post fire-rate
        clamp — i.e. this is "an accepted shot", matching sim semantics).
      - did_hit / distance_to_enemy: only meaningful when fired=True.
    """

    tick: int
    yaw: float
    pitch: float
    pos_x: float
    pos_z: float
    enemy_yaw: float
    enemy_pitch: float
    enemy_pos_x: float
    enemy_pos_z: float
    enemy_visible: bool
    move_speed: float
    fired: bool
    did_hit: bool
    distance_to_enemy: float
    target_occluded: bool
