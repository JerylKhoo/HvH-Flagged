"""Cheat archetype 5/5 (SUBTLE): throttled triggerbot laundered with
`human.reacted` + `human.missChance`.

Aim is a fully honest tracking loop (no `nudgeAim`/`setViewAngle` at all —
this cheat ONLY touches `act.fire()`). Unlike `wallhack_trigger.py`, the
fire decision is gated behind a `human.reacted`-style sampled delay (so it
isn't instant) and a `human.missChance` throttle (so it isn't perfect), and
it fires slightly early/through partial occlusion far less often — only
when `mem.visible()` is false AND the true aim error is very small, which
is rarer and harder to statistically separate from an honest bot's lucky
early shots. This is the frontier case: closest of the five to indistinguishable
from a good honest player on TRIGGER TIMING alone, with only a faint
aim-onset-through-occlusion signal left as the tell.
"""

from __future__ import annotations

import math

from reference_cheats.base import (
    EYE_HEIGHT,
    RIFLE_RANGE,
    Rng,
    TickRecord,
    Vec3,
    angle_between,
    build_enemy_trajectory,
    line_of_sight_clear,
    look_at_yaw_pitch,
    sample_baseline_profile,
    spread_angle_for,
    wrap_angle,
)

# Fraction of the time the trigger fires even through occlusion, when aim
# happens to be within TRIGGER_AIM_TOLERANCE_DEG of the true enemy point.
# Kept low and rare — this is the "subtle" version of wallhack_trigger.py.
OCCLUDED_TRIGGER_RATE = 0.35
TRIGGER_AIM_TOLERANCE_DEG = 6.0
TRIGGER_REACTION_MEAN_MS = 140.0
TRIGGER_REACTION_JITTER_MS = 35.0
TRIGGER_MISS_CHANCE = 0.08


def generate(rng: Rng, num_ticks: int, arena_half_extent: float, walls: list) -> list[TickRecord]:
    profile = sample_baseline_profile(rng)
    enemy_positions = build_enemy_trajectory(rng, num_ticks, arena_half_extent)
    player_pos = Vec3(
        rng.uniform(-arena_half_extent, arena_half_extent),
        0.0,
        rng.uniform(-arena_half_extent, arena_half_extent),
    )
    player_yaw = rng.uniform(-math.pi, math.pi)
    player_pitch = 0.0
    yaw_vel = 0.0
    pitch_vel = 0.0
    visible_since_tick: int | None = None
    reaction_delay_ticks = 0

    records: list[TickRecord] = []
    last_fire_tick = -1000
    recent_fire_ticks: list[int] = []

    for t in range(num_ticks):
        enemy_pos = enemy_positions[t]
        eye = Vec3(player_pos.x, EYE_HEIGHT, player_pos.z)
        enemy_eye = Vec3(enemy_pos.x, EYE_HEIGHT, enemy_pos.z)
        visible = line_of_sight_clear(eye, enemy_eye, walls)

        if visible:
            if visible_since_tick is None:
                visible_since_tick = t
                reaction_delay_ticks = int(
                    max(0.0, rng.gauss(profile.reaction_mean_ms, profile.reaction_jitter_ms)) / 1000.0 * 30.0
                )
        else:
            visible_since_tick = None
        has_reacted_honestly = (
            visible_since_tick is not None and (t - visible_since_tick) >= reaction_delay_ticks
        )

        # Fully honest tracking loop.
        if has_reacted_honestly:
            target_yaw, target_pitch = look_at_yaw_pitch(eye, enemy_eye)
            yaw_error = wrap_angle(target_yaw - player_yaw)
            pitch_error = target_pitch - player_pitch
            yaw_accel = profile.tracking_gain * yaw_error - profile.tracking_damping * yaw_vel
            pitch_accel = profile.tracking_gain * pitch_error - profile.tracking_damping * pitch_vel
            yaw_vel += yaw_accel * (1.0 / 30.0)
            pitch_vel += pitch_accel * (1.0 / 30.0)
            player_yaw = wrap_angle(player_yaw + yaw_vel * (1.0 / 30.0))
            player_pitch = player_pitch + pitch_vel * (1.0 / 30.0)
        else:
            yaw_vel *= 0.9
            pitch_vel *= 0.9
            player_yaw = wrap_angle(player_yaw + yaw_vel * (1.0 / 30.0))
            player_pitch = player_pitch + pitch_vel * (1.0 / 30.0)

        jitter_rad = math.radians(profile.aim_jitter_deg)
        aim_yaw = player_yaw + rng.gauss(0.0, jitter_rad)
        aim_pitch = player_pitch + rng.gauss(0.0, jitter_rad)

        move_speed = rng.uniform(0.0, 6.0)
        aim_error_deg = math.degrees(
            angle_between(aim_yaw, aim_pitch, *look_at_yaw_pitch(eye, enemy_eye))
        )

        # human.reacted(state, TRIGGER_REACTION_MEAN_MS, ...) — the TRIGGER
        # has its own (shorter, tighter) reaction gate independent of the
        # honest aim-tracking reaction above. This is the cheat: trigger
        # timing decoupled from — and faster/tighter than — honest visual
        # reaction, and occasionally armed even while `visible` is False.
        if visible:
            trigger_visible_since = visible_since_tick
        else:
            trigger_visible_since = None
        trigger_reacted = (
            trigger_visible_since is not None
            and (t - trigger_visible_since)
            >= int(max(0.0, rng.gauss(TRIGGER_REACTION_MEAN_MS, TRIGGER_REACTION_JITTER_MS)) / 1000.0 * 30.0)
        )
        occluded_trigger_arm = (not visible) and aim_error_deg < TRIGGER_AIM_TOLERANCE_DEG and (
            rng.next_float() < OCCLUDED_TRIGGER_RATE
        )

        ticks_since_fire = t - last_fire_tick
        fire_interval_ticks = max(
            6, int(rng.gauss(profile.fire_interval_ticks_mean * 0.85, profile.fire_interval_ticks_jitter))
        )
        trigger_armed = (
            (trigger_reacted and aim_error_deg < TRIGGER_AIM_TOLERANCE_DEG) or occluded_trigger_arm
        )
        wants_to_fire = trigger_armed and ticks_since_fire >= fire_interval_ticks

        fired = False
        did_hit = False
        distance_to_enemy = (enemy_eye - eye).length()

        if wants_to_fire and rng.next_float() >= TRIGGER_MISS_CHANCE:
            fired = True
            last_fire_tick = t
            recent_fire_ticks.append(t)
            recent_fire_ticks = [ft for ft in recent_fire_ticks if t - ft < 60]
            spread = spread_angle_for(recent_fire_ticks, move_speed, recoil_comp=0.2)
            distance_penalty = min(1.0, distance_to_enemy / RIFLE_RANGE)
            aim_penalty = min(1.0, aim_error_deg / 15.0)
            spread_penalty = spread / 0.0698
            hit_prob = profile.base_accuracy * 1.05 * (
                1.0 - 0.35 * distance_penalty - 0.4 * aim_penalty - 0.15 * min(1.0, spread_penalty)
            )
            hit_prob = max(0.05, min(0.9, hit_prob))
            did_hit = visible and (rng.next_float() < hit_prob) and distance_to_enemy <= RIFLE_RANGE

        records.append(
            TickRecord(
                tick=t,
                yaw=aim_yaw,
                pitch=aim_pitch,
                pos_x=player_pos.x,
                pos_z=player_pos.z,
                enemy_yaw=0.0,
                enemy_pitch=0.0,
                enemy_pos_x=enemy_pos.x,
                enemy_pos_z=enemy_pos.z,
                enemy_visible=visible,
                move_speed=move_speed,
                fired=fired,
                did_hit=did_hit,
                distance_to_enemy=distance_to_enemy,
                target_occluded=not visible,
            )
        )

    return records
