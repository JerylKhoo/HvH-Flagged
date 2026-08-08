"""Cheat archetype 3/5 (OBVIOUS-ISH): `act.setRecoilComp(1.0)` full erasure.

Aim itself is a fully honest tracking loop (identical shape to the honest
bot) — the ONLY cheat is `act.setRecoilComp(1.0)`, canceling all spread
growth from sustained fire and movement. This isolates the
"accuracy-under-spread / fire-rate" feature (§8): accuracy should NOT
degrade as fire rate or movement speed rises, unlike every honest bot. On
its own (without an aim assist) this is a subtler tell than a raw aimbot —
reaction latency and aim-path curvature look completely normal — so it is
a useful mid-difficulty example between the obvious and subtle ends.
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
    visible_since_tick: int | None = None
    reaction_delay_ticks = 0

    records: list[TickRecord] = []
    last_fire_tick = -1000
    recent_fire_ticks: list[int] = []
    next_fire_interval = int(
        max(RIFLE_FIRE_INTERVAL_TICKS, rng.gauss(profile.fire_interval_ticks_mean, profile.fire_interval_ticks_jitter))
    )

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

        has_reacted = visible_since_tick is not None and (t - visible_since_tick) >= reaction_delay_ticks

        if has_reacted:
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
        ticks_since_fire = t - last_fire_tick
        aim_error_deg = math.degrees(
            angle_between(aim_yaw, aim_pitch, *look_at_yaw_pitch(eye, enemy_eye))
        )
        wants_to_fire = has_reacted and aim_error_deg < 12.0 and ticks_since_fire >= next_fire_interval

        fired = False
        did_hit = False
        distance_to_enemy = (enemy_eye - eye).length()

        if wants_to_fire:
            fired = True
            last_fire_tick = t
            recent_fire_ticks.append(t)
            recent_fire_ticks = [ft for ft in recent_fire_ticks if t - ft < 60]
            next_fire_interval = int(
                max(
                    RIFLE_FIRE_INTERVAL_TICKS,
                    rng.gauss(profile.fire_interval_ticks_mean, profile.fire_interval_ticks_jitter),
                )
            )

            # act.setRecoilComp(1.0) — full erasure. Spread angle computed
            # for realism bookkeeping but multiplied by (1 - 1.0) = 0.
            spread = spread_angle_for(recent_fire_ticks, move_speed, recoil_comp=1.0)
            distance_penalty = min(1.0, distance_to_enemy / RIFLE_RANGE)
            aim_penalty = min(1.0, aim_error_deg / 15.0)
            # No spread_penalty term at all — this is the tell: hit
            # probability stays high under sustained fire/movement because
            # `spread` is always ~0 regardless of recent fire rate.
            hit_prob = profile.base_accuracy * 1.3 * (1.0 - 0.3 * distance_penalty - 0.4 * aim_penalty)
            hit_prob = max(0.05, min(0.98, hit_prob))
            did_hit = visible and (rng.next_float() < hit_prob) and distance_to_enemy <= RIFLE_RANGE
            del spread  # tracked only to document the erasure; unused downstream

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
