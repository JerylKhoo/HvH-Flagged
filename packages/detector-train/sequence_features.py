"""Per-tick feature vectors — the input representation for the sequence model.

`features.py` collapses a 150-tick window into 16 summary statistics. That
throws away temporal ORDER, which is exactly where an aimbot lives: a snap
onto target, a settle, then a shot is a *shape over time*. A mean and a
standard deviation cannot represent a shape; two windows with identical
summary stats can have completely different aim trajectories.

This module keeps the sequence. Each tick becomes a small feature vector,
and the model consumes the ordered stream (see `train_lstm.py`).

Design rules, learned the hard way on the summary-stat model:

  - EVERY value is a *relative* or *rate* quantity. No absolute world
    positions, no absolute yaw. A model given `pos_x` learns the arena's
    geography and stops transferring the moment the map changes; a model
    given `yaw` learns which compass directions are common on this map.
    Only deltas, angles-to-target, and flags survive.

  - Angles are wrapped to (-pi, pi] before use. A yaw crossing the +/-pi
    seam produces a delta of ~6.28 rad, which reads as a superhuman flick
    and manufactures false positives on honest players who happen to spin
    past north.

  - `enemy_visible` / `target_occluded` are carried per tick. This is the
    signal the summary model concentrated into `fire_while_occluded_rate`
    (52% of its importance) — but as a sequence the model can learn the far
    richer "fired 3 ticks BEFORE the enemy became visible", which is
    prefiring and is not expressible as a rate at all.
"""

from __future__ import annotations

import math

from constants import MAX_MOVE_SPEED, RIFLE_RANGE, TICK_DT_SECONDS
from tick_record import TickRecord

# Lookback for the fire-rate and hit-rate channels: 30 ticks = 1 second at
# 30 Hz, long enough to span several shots at typical cadence without
# smearing across separate engagements.
RECOIL_LOOKBACK_TICKS = 30

# Order is the contract: `train_lstm.py` writes it into model metadata and
# `packages/server/src/detector/` must build its tensor in this exact order.
SEQUENCE_FEATURE_NAMES: list[str] = [
    "d_yaw_rad",              # this tick's yaw change (wrapped)
    "d_pitch_rad",            # this tick's pitch change
    "angular_speed_deg_s",    # magnitude of the combined angular change
    "yaw_error_to_enemy",     # signed aim error toward the enemy, wrapped
    "pitch_error_to_enemy",   # signed vertical aim error
    "abs_aim_error",          # unsigned total aim error (how "on target")
    "d_abs_aim_error",        # closing speed onto the target (negative = converging)
    "enemy_visible",          # 1.0 when the player has true LOS
    "target_occluded",        # 1.0 when the enemy is behind geometry
    "fired",                  # 1.0 on ticks that emitted an accepted shot
    "did_hit",                # 1.0 when that shot connected
    "norm_distance",          # enemy distance / RIFLE_RANGE
    "norm_move_speed",        # move speed / MAX_MOVE_SPEED
    "recent_fire_rate",       # shots in the last RECOIL_LOOKBACK_TICKS, normalized
    "recent_hit_rate",        # fraction of those recent shots that connected
]

SEQUENCE_FEATURE_COUNT = len(SEQUENCE_FEATURE_NAMES)


def wrap_angle(angle: float) -> float:
    """Wrap to (-pi, pi].

    Without this a yaw crossing the seam yields a ~2*pi delta, which the
    model reads as an impossibly fast flick. That is a false-positive
    generator aimed squarely at honest players.
    """
    wrapped = math.fmod(angle + math.pi, 2.0 * math.pi)
    if wrapped <= 0.0:
        wrapped += 2.0 * math.pi
    return wrapped - math.pi


def _aim_errors(record: TickRecord) -> tuple[float, float]:
    """Signed (yaw, pitch) error from where the player looks to the enemy.

    Mirrors the geometry `features.py` uses, but per tick rather than
    aggregated, so the sequence retains the approach trajectory.
    """
    dx = record.enemy_pos_x - record.pos_x
    dz = record.enemy_pos_z - record.pos_z
    horizontal = math.hypot(dx, dz)

    desired_yaw = math.atan2(dx, dz)
    yaw_error = wrap_angle(desired_yaw - record.yaw)

    # Enemies are represented at eye height in the synthetic generators, so
    # the vertical component is ~0 at equal elevation; keeping the term
    # means real replays (which do vary in height) map onto the same layout.
    desired_pitch = math.atan2(0.0, horizontal) if horizontal > 1e-6 else 0.0
    pitch_error = wrap_angle(desired_pitch - record.pitch)

    return yaw_error, pitch_error


def tick_features(
    record: TickRecord,
    previous: TickRecord | None,
    recent_shot_count: int = 0,
    recent_hit_count: int = 0,
) -> list[float]:
    """One tick -> one fixed-width feature vector.

    `previous` is None only for the first tick of a window, where all
    difference terms are defined as zero (no motion can be inferred from a
    single sample). `recent_shot_count` / `recent_hit_count` cover the
    preceding `RECOIL_LOOKBACK_TICKS` and are supplied by `extract_sequence`,
    which holds the history a single tick does not.
    """
    if previous is None:
        d_yaw = 0.0
        d_pitch = 0.0
    else:
        d_yaw = wrap_angle(record.yaw - previous.yaw)
        d_pitch = wrap_angle(record.pitch - previous.pitch)

    angular_speed_deg_s = math.degrees(math.hypot(d_yaw, d_pitch)) / TICK_DT_SECONDS

    yaw_error, pitch_error = _aim_errors(record)
    abs_aim_error = math.hypot(yaw_error, pitch_error)

    if previous is None:
        d_abs_aim_error = 0.0
    else:
        prev_yaw_error, prev_pitch_error = _aim_errors(previous)
        d_abs_aim_error = abs_aim_error - math.hypot(prev_yaw_error, prev_pitch_error)

    # Distance is only meaningful as a fraction of weapon range; dividing
    # keeps every channel in a comparable numeric band so the LSTM does not
    # need to learn per-channel scaling before it can learn behaviour.
    norm_distance = min(record.distance_to_enemy / RIFLE_RANGE, 1.0)
    norm_move_speed = min(record.move_speed / MAX_MOVE_SPEED, 1.0)

    # --- sustained-accuracy channels ---------------------------------------
    # A no-recoil cheat changes neither aim nor fire timing — only whether
    # shots LAND (measured: 0.53 hit rate vs 0.30 honest). The raw `did_hit`
    # flag already carries that, but it is 1 on ~3% of ticks and 0 elsewhere,
    # so a rate over recent history is a far easier form for the model to use
    # than a sparse impulse.
    #
    # An earlier attempt encoded the sim's expected SPREAD instead, on the
    # theory that no-recoil players keep hitting when spread should be wide.
    # Measured on real generator output, that separated nothing (0.5498 vs
    # 0.5457): both classes fire too slowly for spread to ever spike, so the
    # channel was constant across classes. Dropped rather than shipped as
    # dead weight.
    recent_fire_rate = min(1.0, recent_shot_count / 5.0)
    recent_hit_rate = recent_hit_count / recent_shot_count if recent_shot_count > 0 else 0.0

    return [
        d_yaw,
        d_pitch,
        angular_speed_deg_s,
        yaw_error,
        pitch_error,
        abs_aim_error,
        d_abs_aim_error,
        1.0 if record.enemy_visible else 0.0,
        1.0 if record.target_occluded else 0.0,
        1.0 if record.fired else 0.0,
        1.0 if record.did_hit else 0.0,
        norm_distance,
        norm_move_speed,
        recent_fire_rate,
        recent_hit_rate,
    ]


def extract_sequence(window: list[TickRecord]) -> list[list[float]]:
    """A window of ticks -> [num_ticks, SEQUENCE_FEATURE_COUNT].

    Shape is preserved exactly: no pooling, no aggregation. That is the
    entire point of this module versus `features.py`.
    """
    sequence: list[list[float]] = []
    previous: TickRecord | None = None
    # Tick indices of accepted shots, trimmed to the lookback window. Held
    # here rather than in `tick_features` because the spread the sim applies
    # depends on recent fire history, which a single tick does not carry.
    # (tick_index, did_hit) for accepted shots, trimmed to the lookback.
    recent_shots: list[tuple[int, bool]] = []

    for index, record in enumerate(window):
        recent_shots = [
            shot for shot in recent_shots if index - shot[0] <= RECOIL_LOOKBACK_TICKS
        ]
        # Counted BEFORE appending this tick's shot, so the rates describe
        # the history leading UP TO this tick rather than including it.
        sequence.append(
            tick_features(
                record,
                previous,
                len(recent_shots),
                sum(1 for shot in recent_shots if shot[1]),
            )
        )
        if record.fired:
            recent_shots.append((index, record.did_hit))
        previous = record

    return sequence
