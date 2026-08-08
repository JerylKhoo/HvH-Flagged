"""Cheat archetype 1/5 (OBVIOUS): raw `act.setViewAngle`, no humanizer.

Snaps view directly onto the enemy's head bone every tick the enemy is
visible, with zero smoothing (`humanizer` argument omitted, per
`ActApi.setViewAngle`). This is the maximally obvious tell: instantaneous
angular velocity, zero aim-path curvature, near-perfect accuracy regardless
of distance/target angular velocity. Also fires as soon as it can hit
(near-zero reaction latency) and never misses on purpose.
"""

from __future__ import annotations

from reference_cheats.base import (
    EYE_HEIGHT,
    RIFLE_FIRE_INTERVAL_TICKS,
    RIFLE_RANGE,
    Rng,
    TickRecord,
    Vec3,
    build_enemy_trajectory,
    line_of_sight_clear,
    look_at_yaw_pitch,
    spread_angle_for,
)


def generate(rng: Rng, num_ticks: int, arena_half_extent: float, walls: list) -> list[TickRecord]:
    enemy_positions = build_enemy_trajectory(rng, num_ticks, arena_half_extent)
    player_pos = Vec3(
        rng.uniform(-arena_half_extent, arena_half_extent),
        0.0,
        rng.uniform(-arena_half_extent, arena_half_extent),
    )

    records: list[TickRecord] = []
    last_fire_tick = -1000
    recent_fire_ticks: list[int] = []

    for t in range(num_ticks):
        enemy_pos = enemy_positions[t]
        eye = Vec3(player_pos.x, EYE_HEIGHT, player_pos.z)
        enemy_eye = Vec3(enemy_pos.x, EYE_HEIGHT, enemy_pos.z)
        visible = line_of_sight_clear(eye, enemy_eye, walls)

        # act.setViewAngle(mem.nearestBone(enemy, 'head')) — raw snap, no
        # humanizer, every tick regardless of visibility (mem reads bypass
        # the view gate, so this cheat "sees" the enemy even when occluded).
        yaw, pitch = look_at_yaw_pitch(eye, enemy_eye)

        move_speed = rng.uniform(0.0, 6.0)
        ticks_since_fire = t - last_fire_tick
        fired = ticks_since_fire >= RIFLE_FIRE_INTERVAL_TICKS

        did_hit = False
        distance_to_enemy = (enemy_eye - eye).length()
        if fired:
            last_fire_tick = t
            recent_fire_ticks.append(t)
            recent_fire_ticks = [ft for ft in recent_fire_ticks if t - ft < 60]
            spread = spread_angle_for(recent_fire_ticks, move_speed, recoil_comp=0.0)
            # Perfect aim means the only miss chance is spread + range.
            did_hit = distance_to_enemy <= RIFLE_RANGE and rng.next_float() > (spread / 0.2)

        records.append(
            TickRecord(
                tick=t,
                yaw=yaw,
                pitch=pitch,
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
