"""Shared scaffolding for reference cheat generators (§8 positive class).

Every cheat here runs against the SAME wandering-enemy trajectory generator
the honest bot uses (`honest_bot._enemy_trajectory`), and starts from an
honest-bot profile as its baseline mouse-look — because per the spec's
hybrid-signal insight (§6.2), a real cheat is "organic look + a synthetic
correction welded on," not a pure robot. Each cheat function takes that
honest baseline and applies exactly the SDK primitives (`act.setViewAngle`,
`act.nudgeAim`, `act.setRecoilComp`, `act.fire`, and `human.*` launderers)
it claims to demonstrate, mirroring `packages/sdk/src/types.ts`.
"""

from __future__ import annotations

import math
from dataclasses import replace

from constants import (
    EYE_HEIGHT,
    MAX_MOVE_SPEED,
    RIFLE_FIRE_INTERVAL_TICKS,
    RIFLE_RANGE,
    SPREAD_MAX_ANGLE_RAD,
    SPREAD_MIN_ANGLE_RAD,
    TICK_DT_SECONDS,
)
from geometry import AABB, Vec3, angle_between, line_of_sight_clear, look_at_yaw_pitch
from honest_bot import HonestBotProfile, _enemy_trajectory, sample_profile
from rng import Rng
from tick_record import TickRecord


def sample_baseline_profile(rng: Rng) -> HonestBotProfile:
    """A cheat still needs an underlying human mouse-look baseline to weld
    onto (the hybrid-signal problem, §6.2) — reuse the honest profile
    sampler so that baseline is drawn from the same organic distribution.
    """
    return sample_profile(rng)


def wrap_angle(angle: float) -> float:
    while angle > math.pi:
        angle -= 2 * math.pi
    while angle <= -math.pi:
        angle += 2 * math.pi
    return angle


def build_enemy_trajectory(rng: Rng, num_ticks: int, arena_half_extent: float) -> list[Vec3]:
    return _enemy_trajectory(rng, num_ticks, arena_half_extent)


def spread_angle_for(recent_fire_ticks: list[int], move_speed: float, recoil_comp: float) -> float:
    """Mirrors `combat.ts`'s spread contract, with `setRecoilComp` erasure
    applied via `recoil_comp` in [0, 1] (0 = honest spread growth, 1 = fully
    canceled — the exact `act.setRecoilComp(amount)` semantic).
    """
    fire_rate_factor = min(1.0, len(recent_fire_ticks) / 5.0)
    move_factor = min(1.0, move_speed / MAX_MOVE_SPEED)
    raw = SPREAD_MIN_ANGLE_RAD + (SPREAD_MAX_ANGLE_RAD - SPREAD_MIN_ANGLE_RAD) * max(
        fire_rate_factor, move_factor
    )
    return raw * (1.0 - recoil_comp)


__all__ = [
    "AABB",
    "EYE_HEIGHT",
    "HonestBotProfile",
    "MAX_MOVE_SPEED",
    "RIFLE_FIRE_INTERVAL_TICKS",
    "RIFLE_RANGE",
    "Rng",
    "TICK_DT_SECONDS",
    "TickRecord",
    "Vec3",
    "angle_between",
    "build_enemy_trajectory",
    "line_of_sight_clear",
    "look_at_yaw_pitch",
    "replace",
    "sample_baseline_profile",
    "spread_angle_for",
    "wrap_angle",
]
