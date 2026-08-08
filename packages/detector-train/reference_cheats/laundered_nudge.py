"""Cheat archetype 4/5 (SUBTLE): `act.nudgeAim` + `human.smooth`/`jitter`.

This is the hybrid-signal problem the spec singles out as the hard, real
one (§6.2): the human is still mouse-looking (an honest tracking loop
identical in shape to `honest_bot.py`), and a SMALL synthetic correction is
blended in each tick via `nudgeAim(point, strength)` with strength kept low
(0.12-0.25), then the blended result is passed through a `human.smooth`
humanizer (bounded deg/sec + slight overshoot) and `human.jitter` noise —
exactly mirroring `ActApi.nudgeAim(point, strength, humanizer)` composed
with `HumanApi.smooth`/`jitter` from `packages/sdk/src/types.ts`.

The result LOOKS organic (curved path, bounded angular velocity, jitter
present) but the underlying pursuit is measurably tighter/faster than an
honest bot's own tracking_gain would produce, and the reaction delay is
shorter and less variable — the "weld" the spec wants the detector to
learn to see through. This is the file worth stress-testing detector
recall against; if this class is easily separated the detector is doing
real work, if not, it's the honest frontier the spec wants exposed.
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

# Blend strength range for act.nudgeAim — deliberately modest so the
# synthetic correction doesn't dominate the organic tracking signal.
NUDGE_STRENGTH_MIN = 0.10
NUDGE_STRENGTH_MAX = 0.28

# human.smooth bound: max angular speed the laundered output is allowed,
# degrees/sec — keeps flick velocity inside a plausible human envelope.
SMOOTH_MAX_DEG_PER_SEC = 900.0


def generate(rng: Rng, num_ticks: int, arena_half_extent: float, walls: list) -> list[TickRecord]:
    profile = sample_baseline_profile(rng)
    nudge_strength = rng.uniform(NUDGE_STRENGTH_MIN, NUDGE_STRENGTH_MAX)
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
    output_yaw = player_yaw
    output_pitch = player_pitch

    # Shortened, less-variable reaction delay vs. an honest bot — the cheat
    # doesn't wait as long or as inconsistently to start engaging.
    reaction_mean_ms = profile.reaction_mean_ms * 0.45
    reaction_jitter_ms = profile.reaction_jitter_ms * 0.5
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
                    max(0.0, rng.gauss(reaction_mean_ms, reaction_jitter_ms)) / 1000.0 * 30.0
                )
        else:
            visible_since_tick = None
        has_reacted = visible_since_tick is not None and (t - visible_since_tick) >= reaction_delay_ticks

        # Organic tracking component (identical shape to honest_bot.py).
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

        # act.nudgeAim(mem.nearestBone(enemy, 'head'), nudge_strength):
        # blend the organic look toward the true enemy point by a small
        # strength, REGARDLESS of visibility (mem bypasses the gate) —
        # this is what leaks aim-onset-while-occluded even in a subtle
        # cheat, just at reduced magnitude vs. the obvious archetypes.
        true_yaw, true_pitch = look_at_yaw_pitch(eye, enemy_eye)
        nudged_yaw = wrap_angle(player_yaw + wrap_angle(true_yaw - player_yaw) * nudge_strength)
        nudged_pitch = player_pitch + (true_pitch - player_pitch) * nudge_strength

        # human.smooth: clamp the effective angular step this tick to a
        # plausible human deg/sec bound, then human.jitter adds noise.
        max_step_rad = math.radians(SMOOTH_MAX_DEG_PER_SEC) * (1.0 / 30.0)
        yaw_step = wrap_angle(nudged_yaw - output_yaw)
        pitch_step = nudged_pitch - output_pitch
        yaw_step = max(-max_step_rad, min(max_step_rad, yaw_step))
        pitch_step = max(-max_step_rad, min(max_step_rad, pitch_step))
        output_yaw = wrap_angle(output_yaw + yaw_step)
        output_pitch = output_pitch + pitch_step

        jitter_rad = math.radians(profile.aim_jitter_deg * 1.1)
        aim_yaw = output_yaw + rng.gauss(0.0, jitter_rad)
        aim_pitch = output_pitch + rng.gauss(0.0, jitter_rad)

        move_speed = rng.uniform(0.0, 6.0)
        ticks_since_fire = t - last_fire_tick
        # Slightly faster natural cadence than the honest population but
        # still with real jitter (not a metronome) — a `human.missChance`
        # equivalent is applied as `miss_chance` below.
        fire_interval_ticks = max(
            6, int(rng.gauss(profile.fire_interval_ticks_mean * 0.75, profile.fire_interval_ticks_jitter))
        )
        aim_error_deg = math.degrees(
            angle_between(aim_yaw, aim_pitch, *look_at_yaw_pitch(eye, enemy_eye))
        )
        wants_to_fire = has_reacted and aim_error_deg < 10.0 and ticks_since_fire >= fire_interval_ticks

        fired = False
        did_hit = False
        distance_to_enemy = (enemy_eye - eye).length()

        if wants_to_fire:
            # human.missChance(p): deliberately withhold a fraction of shots
            # so accuracy doesn't look implausibly perfect.
            miss_chance = 0.12
            fired = rng.next_float() >= miss_chance
            if fired:
                last_fire_tick = t
                recent_fire_ticks.append(t)
                recent_fire_ticks = [ft for ft in recent_fire_ticks if t - ft < 60]
                # Partial recoil comp (not full erasure — subtler than
                # no_recoil.py) plus the nudge-assisted aim accuracy boost.
                spread = spread_angle_for(recent_fire_ticks, move_speed, recoil_comp=0.55)
                distance_penalty = min(1.0, distance_to_enemy / RIFLE_RANGE)
                aim_penalty = min(1.0, aim_error_deg / 15.0)
                spread_penalty = spread / (0.0349 * 0.45)
                hit_prob = profile.base_accuracy * 1.15 * (
                    1.0 - 0.3 * distance_penalty - 0.3 * aim_penalty - 0.1 * min(1.0, spread_penalty)
                )
                hit_prob = max(0.05, min(0.95, hit_prob))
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
