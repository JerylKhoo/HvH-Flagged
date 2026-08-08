"""Windowed feature extraction (§8) — the exact contract `server/detector.ts`
(Task #8) must reproduce over the live `TickEvent` stream.

`FEATURE_NAMES` is the single source of truth for feature ORDER. Both
training (this file, via `extract_features`) and server-side inference
must produce a vector in exactly this order — an off-by-one here silently
destroys accuracy (per the build spec), so this list is exported into the
model artifact metadata (`train.py`) rather than left implicit.

Every feature is computed over one sliding window of `TickRecord`s
(`constants.FEATURE_WINDOW_TICKS` ticks) for ONE player. This mirrors what
`server/detector.ts` will have available: a rolling buffer of that
player's own `FireEvent`/`HitEvent`s plus per-tick yaw/pitch/position,
built from the authoritative `WorldState`/`TickEvent` stream
(`packages/sim/src/state.ts`).
"""

from __future__ import annotations

import math

from tick_record import TickRecord

FEATURE_NAMES: list[str] = [
    "mean_reaction_latency_ticks",
    "reaction_latency_stddev_ticks",
    "mean_angular_velocity_deg_s",
    "peak_angular_velocity_deg_s",
    "aim_path_curvature",
    "flick_efficiency",
    "accuracy",
    "accuracy_vs_distance_slope",
    "accuracy_under_high_fire_rate",
    "fire_interval_mean_ticks",
    "fire_interval_variance_ticks",
    "shots_fired",
    "aim_onset_while_occluded_rate",
    "mean_aim_speed_while_occluded_deg_s",
    "frac_ticks_moving",
    "fire_while_occluded_rate",
]


def extract_features(window: list[TickRecord]) -> list[float]:
    """Compute the ordered feature vector for one player's tick window.

    `window` must be a contiguous, time-ordered slice of that player's
    `TickRecord`s (see `tick_record.py`). Returns a list positionally
    aligned with `FEATURE_NAMES` — callers must not reorder.
    """
    if len(window) < 2:
        return [0.0] * len(FEATURE_NAMES)

    angular_velocities = _angular_velocities_deg_s(window)
    reaction_latencies = _reaction_latencies_ticks(window)
    curvature = _aim_path_curvature(window)
    flick_efficiency = _flick_efficiency(window)
    accuracy, accuracy_vs_distance_slope, accuracy_high_rate = _accuracy_features(window)
    fire_mean, fire_var, shots_fired = _fire_interval_features(window)
    onset_occluded_rate, mean_speed_occluded = _occlusion_features(window, angular_velocities)
    frac_moving = sum(1 for r in window if r.move_speed > 0.05) / len(window)
    fire_occluded_rate = _fire_while_occluded_rate(window)

    mean_reaction = _mean(reaction_latencies)
    reaction_std = _stddev(reaction_latencies, mean_reaction)

    return [
        mean_reaction,
        reaction_std,
        _mean(angular_velocities),
        max(angular_velocities) if angular_velocities else 0.0,
        curvature,
        flick_efficiency,
        accuracy,
        accuracy_vs_distance_slope,
        accuracy_high_rate,
        fire_mean,
        fire_var,
        float(shots_fired),
        onset_occluded_rate,
        mean_speed_occluded,
        frac_moving,
        fire_occluded_rate,
    ]


# ---------------------------------------------------------------------------
# Individual feature computations
# ---------------------------------------------------------------------------


def _angular_velocities_deg_s(window: list[TickRecord]) -> list[float]:
    """Per-tick angular velocity of the player's OWN look direction,
    degrees/sec. Feeds mean/peak angular-velocity features and the
    curvature/flick-efficiency features below.
    """
    from geometry import angle_between

    velocities: list[float] = []
    for prev, cur in zip(window, window[1:]):
        delta_rad = angle_between(prev.yaw, prev.pitch, cur.yaw, cur.pitch)
        velocities.append(math.degrees(delta_rad) * 30.0)  # ticks are 1/30s
    return velocities


def _aim_path_curvature(window: list[TickRecord]) -> float:
    """Ratio of summed per-tick angular travel to the net angular
    displacement over the window (>= 1.0). A pure snap-to-target has
    curvature near 1 (straight line in angle-space); an organically
    tracked, corrected path has a higher ratio because it wanders before
    settling. Low curvature combined with high peak angular velocity is
    the classic raw-aimbot signature.
    """
    from geometry import angle_between

    total_travel = 0.0
    for prev, cur in zip(window, window[1:]):
        total_travel += angle_between(prev.yaw, prev.pitch, cur.yaw, cur.pitch)

    net_travel = angle_between(window[0].yaw, window[0].pitch, window[-1].yaw, window[-1].pitch)
    if net_travel < 1e-6:
        return 1.0 if total_travel < 1e-6 else float("inf") if math.isinf(total_travel) else min(total_travel / 1e-6, 1000.0)
    return total_travel / net_travel


def _flick_efficiency(window: list[TickRecord]) -> float:
    """Fraction of ticks where instantaneous angular velocity exceeds a
    "flick" threshold (200 deg/s) AND immediately settles within 2 ticks
    to under 20% of peak velocity — i.e. a clean snap-and-stop, which is
    what `act.setViewAngle` with no humanizer produces. Organic tracking
    rarely produces this pattern because acceleration is continuous.
    """
    from geometry import angle_between

    flick_threshold_deg_s = 200.0
    settle_frac = 0.2
    flicks = 0
    candidates = 0

    for i in range(1, len(window) - 2):
        prev, cur = window[i - 1], window[i]
        vel = math.degrees(angle_between(prev.yaw, prev.pitch, cur.yaw, cur.pitch)) * 30.0
        if vel < flick_threshold_deg_s:
            continue
        candidates += 1
        nxt1, nxt2 = window[i + 1], window[i + 2]
        vel_after = math.degrees(angle_between(cur.yaw, cur.pitch, nxt1.yaw, nxt1.pitch)) * 30.0
        vel_after2 = math.degrees(angle_between(nxt1.yaw, nxt1.pitch, nxt2.yaw, nxt2.pitch)) * 30.0
        if vel_after < vel * settle_frac and vel_after2 < vel * settle_frac:
            flicks += 1

    if candidates == 0:
        return 0.0
    return flicks / candidates


def _reaction_latencies_ticks(window: list[TickRecord]) -> list[float]:
    """Ticks between an enemy becoming visible and this player's aim
    settling onto (within 10 deg of) the enemy, per visibility episode in
    the window. Empty list if the enemy was never freshly visible.
    """
    from geometry import angle_between, look_at_yaw_pitch, Vec3
    from constants import EYE_HEIGHT

    latencies: list[float] = []
    became_visible_tick: int | None = None
    onset_recorded = False

    for i, rec in enumerate(window):
        if rec.enemy_visible and became_visible_tick is None:
            became_visible_tick = i
            onset_recorded = False
        elif not rec.enemy_visible:
            became_visible_tick = None
            onset_recorded = False

        if became_visible_tick is not None and not onset_recorded:
            eye = Vec3(rec.pos_x, EYE_HEIGHT, rec.pos_z)
            enemy_eye = Vec3(rec.enemy_pos_x, EYE_HEIGHT, rec.enemy_pos_z)
            target_yaw, target_pitch = look_at_yaw_pitch(eye, enemy_eye)
            err_deg = math.degrees(angle_between(rec.yaw, rec.pitch, target_yaw, target_pitch))
            if err_deg < 10.0:
                latencies.append(float(i - became_visible_tick))
                onset_recorded = True

    return latencies


def _accuracy_features(window: list[TickRecord]) -> tuple[float, float, float]:
    """Returns (overall accuracy, accuracy-vs-distance slope, accuracy
    restricted to ticks with a high recent fire rate). The slope is a
    simple two-bucket comparison (near vs far) rather than a full
    regression — robust with the small shot counts a 3s window yields, and
    honest bots should show a clearly NEGATIVE slope (worse far away)
    while `setRecoilComp`/aim-assisted cheats flatten it.
    """
    shots = [r for r in window if r.fired]
    if not shots:
        return 0.0, 0.0, 0.0

    hits = sum(1 for r in shots if r.did_hit)
    accuracy = hits / len(shots)

    near = [r for r in shots if r.distance_to_enemy <= 15.0]
    far = [r for r in shots if r.distance_to_enemy > 15.0]
    near_acc = (sum(1 for r in near if r.did_hit) / len(near)) if near else accuracy
    far_acc = (sum(1 for r in far if r.did_hit) / len(far)) if far else accuracy
    slope = far_acc - near_acc  # honest: negative (worse far); erased: ~0

    fire_ticks = [r.tick for r in shots]
    high_rate_shots = []
    for r in shots:
        recent = [ft for ft in fire_ticks if 0 <= r.tick - ft < 60]
        if len(recent) >= 4:
            high_rate_shots.append(r)
    high_rate_acc = (
        (sum(1 for r in high_rate_shots if r.did_hit) / len(high_rate_shots))
        if high_rate_shots
        else accuracy
    )

    return accuracy, slope, high_rate_acc


def _fire_interval_features(window: list[TickRecord]) -> tuple[float, float, int]:
    """Mean and variance of ticks between consecutive shots, plus raw shot
    count. A metronomic cheat has near-zero variance; humans do not.
    """
    fire_ticks = [r.tick for r in window if r.fired]
    if len(fire_ticks) < 2:
        return 0.0, 0.0, len(fire_ticks)

    intervals = [b - a for a, b in zip(fire_ticks, fire_ticks[1:])]
    mean_interval = _mean(intervals)
    variance = _mean([(x - mean_interval) ** 2 for x in intervals])
    return mean_interval, variance, len(fire_ticks)


def _occlusion_features(
    window: list[TickRecord], angular_velocities: list[float]
) -> tuple[float, float]:
    """The best wallhack tell (§8): rate at which the player's aim moves
    TOWARD the enemy's true position while the enemy is occluded from
    them, and the mean angular speed of that occluded-aim-onset movement.
    An honest player's aim while occluded should be roughly uncorrelated
    with the enemy's true (unknown-to-them) position.
    """
    from geometry import angle_between, look_at_yaw_pitch, Vec3
    from constants import EYE_HEIGHT

    occluded_onset_ticks = 0
    occluded_ticks = 0
    occluded_speeds: list[float] = []

    for i in range(1, len(window)):
        rec = window[i]
        if rec.enemy_visible:
            continue
        occluded_ticks += 1
        prev = window[i - 1]
        eye = Vec3(rec.pos_x, EYE_HEIGHT, rec.pos_z)
        enemy_eye = Vec3(rec.enemy_pos_x, EYE_HEIGHT, rec.enemy_pos_z)
        true_yaw, true_pitch = look_at_yaw_pitch(eye, enemy_eye)

        err_before = angle_between(prev.yaw, prev.pitch, true_yaw, true_pitch)
        err_after = angle_between(rec.yaw, rec.pitch, true_yaw, true_pitch)
        moved_toward_truth = err_after < err_before - math.radians(0.5)

        if moved_toward_truth:
            occluded_onset_ticks += 1
            occluded_speeds.append(angular_velocities[i - 1] if i - 1 < len(angular_velocities) else 0.0)

    onset_rate = (occluded_onset_ticks / occluded_ticks) if occluded_ticks else 0.0
    mean_speed = _mean(occluded_speeds) if occluded_speeds else 0.0
    return onset_rate, mean_speed


def _fire_while_occluded_rate(window: list[TickRecord]) -> float:
    """Fraction of this window's SHOTS (not ticks) fired while the enemy was
    occluded from this player's own honest line of sight. An honest player
    is structurally incapable of this — you cannot pull the trigger on a
    target you cannot see, by definition of the view gate (§5's
    `viewFor`/`los()` contract this mirrors via `TickRecord.target_occluded`
    /`targetOccluded`, sourced from the SAME authoritative LOS check the
    honest client's view gate uses, never from client-reported state). A
    triggerbot driven by `mem` truth (bypassing the gate) can and does fire
    through walls; this is the direct server-observable trace of that
    bypass on the FIRE decision specifically, distinct from feature 12
    (`aim_onset_while_occluded_rate`), which only tracks aim MOVEMENT while
    occluded and is comparatively weak against cheats that only touch
    `act.fire()` (e.g. `throttled_trigger`) without ever moving aim toward
    the occluded truth. Returns 0.0 if the window has no shots (rather than
    NaN) — "no shots" carries no evidence either way.
    """
    shots = [r for r in window if r.fired]
    if not shots:
        return 0.0
    occluded_shots = sum(1 for r in shots if r.target_occluded)
    return occluded_shots / len(shots)


def _mean(values: list[float]) -> float:
    return sum(values) / len(values) if values else 0.0


def _stddev(values: list[float], mean: float) -> float:
    if len(values) < 2:
        return 0.0
    variance = sum((v - mean) ** 2 for v in values) / len(values)
    return math.sqrt(variance)
