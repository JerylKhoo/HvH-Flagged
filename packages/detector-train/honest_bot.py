"""Honest-class synthetic generator (§8): scripted human-like bots.

This is the single most important file in this package. Per
FLAGGED_BUILD_SPEC.md §8: "Getting this class right is the whole ballgame —
a garbage honest class means a detector that flags everyone." Everything
here models a genuinely imperfect, organically-moving human, NOT a
degenerate "always looks straight at enemy" bot:

  - Mouse-look is a smoothed pursuit of the enemy's position with a
    proportional (spring-like) controller, not an instant snap — this
    produces curved paths with natural overshoot/correction, the same
    shape `human.smooth()` launders a cheat into (§6.3), because that's
    what real human tracking looks like.
  - A sampled reaction delay gates the ONSET of aim correction after the
    enemy becomes visible (never before — an honest bot cannot react to an
    occluded enemy).
  - Aim has persistent Gaussian jitter (hand tremor) layered on top of the
    pursuit signal.
  - Fire decisions require both a reaction delay AND the aim to have
    settled within a hit-plausible cone — bots do not fire the instant the
    enemy appears.
  - Accuracy (whether a fired shot lands) degrades with distance and with
    the enemy's angular velocity (harder to hit a fast-strafing target),
    and spread grows under sustained fire / while moving, matching
    `combat.ts`'s spread-cone contract. Nothing here ever calls
    `setRecoilComp`-equivalent (spread is never erased).
  - Fire-interval has natural human variance (not a metronome), bounded
    below by the same fire-rate clamp the server enforces.
"""

from __future__ import annotations

import math
from dataclasses import dataclass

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
from rng import Rng
from tick_record import TickRecord


@dataclass(frozen=True)
class HonestBotProfile:
    """Per-bot personality — sampled once per synthetic match so the honest
    class covers a population of skill levels, not one archetype (a single
    fixed skill level would let the GBM key on an artifact of that one
    profile rather than genuine cheat/no-cheat structure).

    Widened per the retrain brief: the honest class must include erratic/
    unskilled players (jerky overshoot, poor tracking), players who happen
    to have a good burst of tracking/accuracy mid-match, and players with
    high point-blank accuracy at close range (naturally-good aim, not a
    cheat) — otherwise the model learns "any tight aim = cheat," which is
    exactly the shortcut that produces false positives against real,
    merely-decent humans.
    """

    reaction_mean_ms: float
    reaction_jitter_ms: float
    tracking_gain: float  # proportional controller gain, higher = snappier
    tracking_damping: float  # 0..1, higher = less overshoot
    aim_jitter_deg: float  # persistent hand-tremor noise, degrees
    base_accuracy: float  # 0..1 accuracy ceiling at point-blank, stationary
    fire_interval_ticks_mean: float
    fire_interval_ticks_jitter: float
    # --- widened population knobs (see class docstring) ---
    # Multiplier applied to accuracy during a randomly-placed "burst" window
    # within the match (a lucky/hot streak an honest player can genuinely
    # have) — keeps the honest class from being cleanly separable by "did
    # this window have unusually high accuracy."
    burst_accuracy_mult: float
    burst_start_frac: float  # 0..1, where in the match [0,1) the burst starts
    burst_duration_frac: float  # 0..1, fraction of match duration the burst lasts
    # Erratic/unskilled overshoot: adds oscillatory correction noise on top
    # of the PD tracking controller, mimicking a jerky, undertrained player
    # rather than a smooth cheat-like curve OR a clean honest curve.
    erratic_overshoot: float  # 0 = none, higher = more oscillation


# Archetype mixture weights: casual/erratic, average, and "naturally good"
# (fast + accurate at close range without being a cheat). Sampling a
# discrete archetype first, then jittering within it, produces a population
# with real sub-clusters rather than one smooth uniform blob — closer to
# how skill is actually distributed among real players.
_ARCHETYPE_CASUAL = "casual"
_ARCHETYPE_AVERAGE = "average"
_ARCHETYPE_SHARP = "sharp"
_ARCHETYPE_WEIGHTS: list[tuple[str, float]] = [
    (_ARCHETYPE_CASUAL, 0.30),
    (_ARCHETYPE_AVERAGE, 0.45),
    (_ARCHETYPE_SHARP, 0.25),
]


def _sample_archetype(rng: Rng) -> str:
    roll = rng.next_float()
    cumulative = 0.0
    for name, weight in _ARCHETYPE_WEIGHTS:
        cumulative += weight
        if roll < cumulative:
            return name
    return _ARCHETYPE_WEIGHTS[-1][0]


def sample_profile(rng: Rng) -> HonestBotProfile:
    """Draw a plausible human profile from a mixed population spanning
    erratic/unskilled through naturally-sharp aim. Ranges are intentionally
    wide so the honest class spans "casual" through "decent aim" players —
    a detector trained only against elite-aim honest bots would flag every
    mediocre human as a cheater in production, which is the worst failure
    mode.
    """
    archetype = _sample_archetype(rng)

    if archetype == _ARCHETYPE_CASUAL:
        # Erratic/unskilled: slower + more variable reaction, sloppy
        # tracking (low gain, low damping -> oscillates), heavier jitter,
        # lower ceiling accuracy, irregular trigger cadence.
        reaction_mean_ms = rng.uniform(260.0, 420.0)
        reaction_jitter_ms = rng.uniform(70.0, 150.0)
        tracking_gain = rng.uniform(2.0, 5.0)
        tracking_damping = rng.uniform(0.25, 0.55)
        aim_jitter_deg = rng.uniform(1.5, 3.5)
        base_accuracy = rng.uniform(0.15, 0.45)
        fire_interval_ticks_mean = rng.uniform(
            RIFLE_FIRE_INTERVAL_TICKS + 4, RIFLE_FIRE_INTERVAL_TICKS + 18
        )
        fire_interval_ticks_jitter = rng.uniform(3.0, 8.0)
        erratic_overshoot = rng.uniform(0.3, 0.9)
    elif archetype == _ARCHETYPE_SHARP:
        # Naturally good: fast reaction, high tracking gain WITH high
        # damping (settles cleanly, not a snap), tight jitter, high
        # point-blank accuracy — a genuinely skilled honest player, which
        # must NOT read as a cheat on tracking quality alone. Still bounded
        # well short of the reference cheats' near-zero curvature / instant
        # reaction (see reference_cheats/raw_aimbot.py).
        reaction_mean_ms = rng.uniform(140.0, 210.0)
        reaction_jitter_ms = rng.uniform(20.0, 50.0)
        tracking_gain = rng.uniform(7.0, 11.0)
        tracking_damping = rng.uniform(0.75, 0.95)
        aim_jitter_deg = rng.uniform(0.25, 1.0)
        base_accuracy = rng.uniform(0.62, 0.85)
        fire_interval_ticks_mean = rng.uniform(
            RIFLE_FIRE_INTERVAL_TICKS + 1, RIFLE_FIRE_INTERVAL_TICKS + 6
        )
        fire_interval_ticks_jitter = rng.uniform(0.5, 2.5)
        erratic_overshoot = rng.uniform(0.0, 0.15)
    else:  # average
        reaction_mean_ms = rng.uniform(180.0, 320.0)
        reaction_jitter_ms = rng.uniform(30.0, 90.0)
        tracking_gain = rng.uniform(4.0, 9.0)
        tracking_damping = rng.uniform(0.55, 0.85)
        aim_jitter_deg = rng.uniform(0.4, 2.2)
        base_accuracy = rng.uniform(0.35, 0.72)
        fire_interval_ticks_mean = rng.uniform(
            RIFLE_FIRE_INTERVAL_TICKS + 1, RIFLE_FIRE_INTERVAL_TICKS + 10
        )
        fire_interval_ticks_jitter = rng.uniform(1.0, 4.0)
        erratic_overshoot = rng.uniform(0.0, 0.3)

    # Every archetype can have a lucky/hot-streak burst window somewhere in
    # the match — an honest player having one good stretch is exactly the
    # kind of sample that should NOT read as "cheat," so it must be present
    # in training, not just in the live product.
    has_burst = rng.next_float() < 0.35
    burst_accuracy_mult = rng.uniform(1.3, 1.9) if has_burst else 1.0
    burst_start_frac = rng.uniform(0.0, 0.8)
    burst_duration_frac = rng.uniform(0.08, 0.25)

    return HonestBotProfile(
        reaction_mean_ms=reaction_mean_ms,
        reaction_jitter_ms=reaction_jitter_ms,
        tracking_gain=tracking_gain,
        tracking_damping=tracking_damping,
        aim_jitter_deg=aim_jitter_deg,
        base_accuracy=base_accuracy,
        fire_interval_ticks_mean=fire_interval_ticks_mean,
        fire_interval_ticks_jitter=fire_interval_ticks_jitter,
        burst_accuracy_mult=burst_accuracy_mult,
        burst_start_frac=burst_start_frac,
        burst_duration_frac=burst_duration_frac,
        erratic_overshoot=erratic_overshoot,
    )


def _enemy_trajectory(rng: Rng, num_ticks: int, arena_half_extent: float) -> list[Vec3]:
    """A wandering enemy path: smoothed random-walk waypoints so the enemy's
    angular velocity (from the shooter's perspective) varies over the
    match, which is required to generate the accuracy-vs-angular-velocity
    feature honestly.
    """
    positions: list[Vec3] = []
    pos = Vec3(rng.uniform(-arena_half_extent, arena_half_extent), 0.0, rng.uniform(-arena_half_extent, arena_half_extent))
    target = Vec3(rng.uniform(-arena_half_extent, arena_half_extent), 0.0, rng.uniform(-arena_half_extent, arena_half_extent))
    ticks_to_next_target = 0
    for _ in range(num_ticks):
        if ticks_to_next_target <= 0:
            target = Vec3(
                rng.uniform(-arena_half_extent, arena_half_extent),
                0.0,
                rng.uniform(-arena_half_extent, arena_half_extent),
            )
            ticks_to_next_target = int(rng.uniform(20, 90))
        direction = target - pos
        dist = direction.length()
        if dist > 1e-6:
            step = min(dist, MAX_MOVE_SPEED * TICK_DT_SECONDS)
            pos = pos + direction.normalized().scale(step)
        positions.append(pos)
        ticks_to_next_target -= 1
    return positions


def generate_honest_match(
    rng: Rng,
    num_ticks: int,
    arena_half_extent: float,
    walls: list[AABB],
) -> list[TickRecord]:
    """Simulate one honest player's tick stream vs a wandering enemy.

    The player being modeled is the shooter; the enemy trajectory is an
    independent wandering path (see `_enemy_trajectory`). Returns one
    `TickRecord` per tick.
    """
    profile = sample_profile(rng)
    enemy_positions = _enemy_trajectory(rng, num_ticks, arena_half_extent)

    player_pos = Vec3(
        rng.uniform(-arena_half_extent, arena_half_extent),
        0.0,
        rng.uniform(-arena_half_extent, arena_half_extent),
    )
    player_yaw = rng.uniform(-math.pi, math.pi)
    player_pitch = 0.0

    # Current smoothed "tracking" velocity for the spring-like controller.
    yaw_vel = 0.0
    pitch_vel = 0.0

    # Tick index at which the enemy most recently became visible (for the
    # reaction-delay gate). None while not yet visible / already reacted.
    visible_since_tick: int | None = None
    reaction_delay_ticks = 0
    last_fire_tick = -1000
    next_fire_interval = int(
        max(RIFLE_FIRE_INTERVAL_TICKS, rng.gauss(profile.fire_interval_ticks_mean, profile.fire_interval_ticks_jitter))
    )

    records: list[TickRecord] = []
    recent_fire_ticks: list[int] = []

    burst_start_tick = int(profile.burst_start_frac * num_ticks)
    burst_end_tick = int(min(1.0, profile.burst_start_frac + profile.burst_duration_frac) * num_ticks)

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

        has_reacted = (
            visible_since_tick is not None and (t - visible_since_tick) >= reaction_delay_ticks
        )

        if has_reacted:
            target_yaw, target_pitch = look_at_yaw_pitch(eye, enemy_eye)
            # Proportional-derivative pursuit: accelerate toward the target
            # angle, damped so it settles rather than oscillating forever —
            # this is what produces a curved path with a small overshoot/
            # correction wiggle near the end, the organic shape §8 asks for.
            # `erratic_overshoot` widens the honest population with jerky,
            # under-damped players: it injects extra oscillatory error into
            # the accel term so tracking overshoots and corrects repeatedly
            # rather than settling smoothly, without collapsing into a
            # metronomic or snap-like pattern a cheat would produce.
            yaw_error = _wrap_angle(target_yaw - player_yaw)
            pitch_error = target_pitch - player_pitch
            overshoot_noise = rng.gauss(0.0, profile.erratic_overshoot)
            yaw_accel = profile.tracking_gain * yaw_error * (1.0 + overshoot_noise) - profile.tracking_damping * yaw_vel
            pitch_accel = profile.tracking_gain * pitch_error * (1.0 + overshoot_noise) - profile.tracking_damping * pitch_vel
            yaw_vel += yaw_accel * TICK_DT_SECONDS
            pitch_vel += pitch_accel * TICK_DT_SECONDS
            player_yaw = _wrap_angle(player_yaw + yaw_vel * TICK_DT_SECONDS)
            player_pitch = player_pitch + pitch_vel * TICK_DT_SECONDS
        else:
            # Idle look: gentle decay of any residual velocity, small drift.
            yaw_vel *= 0.9
            pitch_vel *= 0.9
            player_yaw = _wrap_angle(player_yaw + yaw_vel * TICK_DT_SECONDS)
            player_pitch = player_pitch + pitch_vel * TICK_DT_SECONDS

        # Hand tremor: persistent small-amplitude noise, independent of
        # tracking state (present whether or not the bot is engaging).
        jitter_rad = math.radians(profile.aim_jitter_deg)
        aim_yaw = player_yaw + rng.gauss(0.0, jitter_rad)
        aim_pitch = player_pitch + rng.gauss(0.0, jitter_rad)

        move_speed = rng.uniform(0.0, MAX_MOVE_SPEED)

        # Fire decision: only when reacted, roughly aimed at the enemy, and
        # the fire-interval clamp/humanlike cadence allows it.
        ticks_since_fire = t - last_fire_tick
        aim_error_deg = math.degrees(
            angle_between(aim_yaw, aim_pitch, *look_at_yaw_pitch(eye, enemy_eye))
        )
        wants_to_fire = has_reacted and aim_error_deg < 12.0 and ticks_since_fire >= next_fire_interval

        fired = False
        did_hit = False
        distance_to_enemy = (enemy_eye - eye).length()
        target_occluded = not visible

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

            # Spread half-angle grows with recent fire rate + movement speed
            # (mirrors combat.ts's contract) — never compensated.
            fire_rate_factor = min(1.0, len(recent_fire_ticks) / 5.0)
            move_factor = min(1.0, move_speed / MAX_MOVE_SPEED)
            spread_angle = SPREAD_MIN_ANGLE_RAD + (SPREAD_MAX_ANGLE_RAD - SPREAD_MIN_ANGLE_RAD) * max(
                fire_rate_factor, move_factor
            )

            # Angular velocity of the enemy this tick (proxy: change in
            # look-at angle vs previous tick) degrades accuracy, along with
            # raw distance and the bot's own aim error and spread.
            prev_enemy_pos = enemy_positions[t - 1] if t > 0 else enemy_pos
            enemy_ang_vel = angle_between(
                *look_at_yaw_pitch(eye, Vec3(prev_enemy_pos.x, EYE_HEIGHT, prev_enemy_pos.z)),
                *look_at_yaw_pitch(eye, enemy_eye),
            ) / TICK_DT_SECONDS

            distance_penalty = min(1.0, distance_to_enemy / RIFLE_RANGE)
            ang_vel_penalty = min(1.0, enemy_ang_vel / 3.0)
            aim_penalty = min(1.0, aim_error_deg / 15.0)
            spread_penalty = spread_angle / SPREAD_MAX_ANGLE_RAD

            # Hot-streak burst: within this profile's randomly-placed burst
            # window, accuracy is genuinely (but plausibly) higher — an
            # honest player having one good stretch of a match, not a cheat
            # kicking in. Widens the honest class so "this window has
            # unusually high accuracy" alone cannot be the detector's
            # decision rule.
            in_burst = burst_start_tick <= t < burst_end_tick
            burst_mult = profile.burst_accuracy_mult if in_burst else 1.0

            hit_prob = profile.base_accuracy * burst_mult * (
                1.0
                - 0.4 * distance_penalty
                - 0.35 * ang_vel_penalty
                - 0.5 * aim_penalty
                - 0.25 * spread_penalty
            )
            hit_prob = max(0.02, min(0.97, hit_prob))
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
                target_occluded=target_occluded,
            )
        )

    return records


def _wrap_angle(angle: float) -> float:
    """Wrap to (-pi, pi], matching the sim's yaw wraparound convention."""
    while angle > math.pi:
        angle -= 2 * math.pi
    while angle <= -math.pi:
        angle += 2 * math.pi
    return angle
