"""Cheat archetype 2/5 (OBVIOUS): triggerbot that fires through walls.

Uses `mem.entities()` (bypasses the view gate) to know exactly when the aim
ray would land on the enemy, and calls `act.fire()` the instant that's true
-- INCLUDING while the enemy is occluded from this player's own eye (the
honest LOS check). This is the single best wallhack tell the spec calls
out: "aim-onset while target is occluded." Aim itself is a slow, mostly
honest tracking loop (so it isn't a duplicate of raw_aimbot), but firing
decisions ignore occlusion entirely, and reaction latency to a
just-became-relevant target is near-zero because it's driven by `mem`
truth, not honest visibility.
"""

from __future__ import annotations

import math

from reference_cheats.base import (
    EYE_HEIGHT,
    RIFLE_FIRE_INTERVAL_TICKS,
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

    records: list[TickRecord] = []
    last_fire_tick = -1000
    recent_fire_ticks: list[int] = []

    for t in range(num_ticks):
        enemy_pos = enemy_positions[t]
        eye = Vec3(player_pos.x, EYE_HEIGHT, player_pos.z)
        enemy_eye = Vec3(enemy_pos.x, EYE_HEIGHT, enemy_pos.z)
        visible = line_of_sight_clear(eye, enemy_eye, walls)

        # Honest-looking tracking loop (this player still moves their own
        # mouse) — the only cheat is the fire decision below.
        target_yaw, target_pitch = look_at_yaw_pitch(eye, enemy_eye)
        yaw_error = wrap_angle(target_yaw - player_yaw)
        pitch_error = target_pitch - player_pitch
        yaw_accel = profile.tracking_gain * yaw_error - profile.tracking_damping * yaw_vel
        pitch_accel = profile.tracking_gain * pitch_error - profile.tracking_damping * pitch_vel
        yaw_vel += yaw_accel * (1.0 / 30.0)
        pitch_vel += pitch_accel * (1.0 / 30.0)
        player_yaw = wrap_angle(player_yaw + yaw_vel * (1.0 / 30.0))
        player_pitch = player_pitch + pitch_vel * (1.0 / 30.0)

        jitter_rad = math.radians(profile.aim_jitter_deg)
        aim_yaw = player_yaw + rng.gauss(0.0, jitter_rad)
        aim_pitch = player_pitch + rng.gauss(0.0, jitter_rad)

        move_speed = rng.uniform(0.0, 6.0)

        # act.traceHitsEnemy() via mem truth — ignores occlusion entirely.
        # A hitscan ray along current aim would land on the enemy whenever
        # the aim error is small, REGARDLESS of `visible`.
        aim_error_deg = math.degrees(
            angle_between(aim_yaw, aim_pitch, *look_at_yaw_pitch(eye, enemy_eye))
        )
        ticks_since_fire = t - last_fire_tick
        trace_hits = aim_error_deg < 8.0
        fired = trace_hits and ticks_since_fire >= RIFLE_FIRE_INTERVAL_TICKS

        did_hit = False
        distance_to_enemy = (enemy_eye - eye).length()
        if fired:
            last_fire_tick = t
            recent_fire_ticks.append(t)
            recent_fire_ticks = [ft for ft in recent_fire_ticks if t - ft < 60]
            spread = spread_angle_for(recent_fire_ticks, move_speed, recoil_comp=0.0)
            did_hit = distance_to_enemy <= RIFLE_RANGE and rng.next_float() > (spread / 0.15)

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
