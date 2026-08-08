#!/usr/bin/env python3
"""One-off script (Task #8 / Wave 4b correctness check) — generates
deterministic synthetic `TickRecord` windows exercising every feature path
in `features.py` (reaction latency, curvature, flicks, accuracy vs
distance, fire-interval variance, occlusion onset, movement), runs
`extract_features` on each, and dumps BOTH the raw window (as plain JSON
records) and the resulting feature vector to
`test_fixtures/feature_parity_cases.json`.

`packages/server/test/detector/features.test.ts` loads this fixture,
rebuilds the identical windows in TypeScript, runs `extractFeatures`, and
asserts numerical parity against these Python-computed vectors — the
single most important verification in Task #8's brief. This script is not
part of the training pipeline; it exists solely to produce that fixture.
Re-run it any time `features.py`'s math changes.
"""

from __future__ import annotations

import json
import math
from pathlib import Path

from features import FEATURE_NAMES, extract_features
from tick_record import TickRecord


def make_record(
    tick: int,
    yaw: float,
    pitch: float,
    pos_x: float,
    pos_z: float,
    enemy_yaw: float,
    enemy_pitch: float,
    enemy_pos_x: float,
    enemy_pos_z: float,
    enemy_visible: bool,
    move_speed: float,
    fired: bool,
    did_hit: bool,
    distance_to_enemy: float,
    target_occluded: bool,
) -> TickRecord:
    return TickRecord(
        tick=tick,
        yaw=yaw,
        pitch=pitch,
        pos_x=pos_x,
        pos_z=pos_z,
        enemy_yaw=enemy_yaw,
        enemy_pitch=enemy_pitch,
        enemy_pos_x=enemy_pos_x,
        enemy_pos_z=enemy_pos_z,
        enemy_visible=enemy_visible,
        move_speed=move_speed,
        fired=fired,
        did_hit=did_hit,
        distance_to_enemy=distance_to_enemy,
        target_occluded=target_occluded,
    )


def case_organic_tracking() -> list[TickRecord]:
    """150 ticks: honest-like smooth tracking with jitter, occasional
    fire, enemy visible throughout, moderate movement — exercises
    angular velocity, curvature, accuracy, fire-interval, frac_moving.
    """
    records: list[TickRecord] = []
    enemy_x, enemy_z = 10.0, 0.0
    for i in range(150):
        # Player orbits slowly, aim tracks enemy with sinusoidal jitter (organic).
        pos_x = -5.0 + 0.01 * i
        pos_z = math.sin(i * 0.05) * 2.0
        base_yaw = math.atan2(enemy_x - pos_x, enemy_z - pos_z)
        jitter = math.sin(i * 0.7) * 0.03 + math.cos(i * 1.3) * 0.015
        yaw = base_yaw + jitter
        pitch = 0.02 * math.sin(i * 0.2)
        move_speed = 1.5 + 1.0 * math.sin(i * 0.1)
        fired = i % 12 == 0 and i > 0
        distance = math.hypot(enemy_x - pos_x, enemy_z - pos_z)
        did_hit = fired and (i % 24 == 0)
        records.append(
            make_record(
                tick=i,
                yaw=yaw,
                pitch=pitch,
                pos_x=pos_x,
                pos_z=pos_z,
                enemy_yaw=0.0,
                enemy_pitch=0.0,
                enemy_pos_x=enemy_x,
                enemy_pos_z=enemy_z,
                enemy_visible=True,
                move_speed=move_speed,
                fired=fired,
                did_hit=did_hit,
                distance_to_enemy=distance,
                target_occluded=False,
            )
        )
    return records


def case_raw_aimbot_snap() -> list[TickRecord]:
    """150 ticks: mostly still aim, then instantaneous snap-to-target
    exactly on visibility + immediate settle — exercises reaction latency
    (near-zero), flick_efficiency, curvature near 1, high peak angular
    velocity.
    """
    records: list[TickRecord] = []
    enemy_x, enemy_z = 8.0, 3.0
    pos_x, pos_z = -8.0, 0.0
    target_yaw = math.atan2(enemy_x - pos_x, enemy_z - pos_z)
    for i in range(150):
        visible = i >= 60  # enemy appears at tick 60
        if not visible:
            yaw = 0.0
            pitch = 0.0
        elif i == 60:
            # Instant snap the very tick it becomes visible.
            yaw = target_yaw
            pitch = 0.05
        else:
            yaw = target_yaw
            pitch = 0.05
        fired = visible and i == 61
        did_hit = fired
        distance = math.hypot(enemy_x - pos_x, enemy_z - pos_z)
        records.append(
            make_record(
                tick=i,
                yaw=yaw,
                pitch=pitch,
                pos_x=pos_x,
                pos_z=pos_z,
                enemy_yaw=0.0,
                enemy_pitch=0.0,
                enemy_pos_x=enemy_x,
                enemy_pos_z=enemy_z,
                enemy_visible=visible,
                move_speed=0.0,
                fired=fired,
                did_hit=did_hit,
                distance_to_enemy=distance,
                target_occluded=False,
            )
        )
    return records


def case_wallhack_occluded_tracking() -> list[TickRecord]:
    """150 ticks: enemy occluded (not visible) for the whole window, but
    the player's aim steadily converges on the enemy's TRUE position
    anyway — the wallhack tell (aim_onset_while_occluded_rate should be
    high and mean_aim_speed_while_occluded_deg_s > 0).
    """
    records: list[TickRecord] = []
    enemy_x, enemy_z = -3.0, 12.0
    pos_x, pos_z = 0.0, 0.0
    true_yaw = math.atan2(enemy_x - pos_x, enemy_z - pos_z)
    current_yaw = 0.0
    for i in range(150):
        # Aim creeps toward the true (hidden) enemy yaw by a fixed step each
        # tick, large enough to clear features.py's 0.5-degree
        # moved-toward-truth threshold on almost every tick (this is
        # intentionally an obvious wallhack-tell fixture, not a subtle one).
        delta = true_yaw - current_yaw
        current_yaw += 0.15 * delta if abs(delta) > 1e-4 else 0.0
        records.append(
            make_record(
                tick=i,
                yaw=current_yaw,
                pitch=0.0,
                pos_x=pos_x,
                pos_z=pos_z,
                enemy_yaw=0.0,
                enemy_pitch=0.0,
                enemy_pos_x=enemy_x,
                enemy_pos_z=enemy_z,
                enemy_visible=False,
                move_speed=0.5,
                fired=False,
                did_hit=False,
                distance_to_enemy=math.hypot(enemy_x - pos_x, enemy_z - pos_z),
                target_occluded=True,
            )
        )
    return records


def case_reaction_latency_episodes() -> list[TickRecord]:
    """150 ticks: three separate visibility episodes (enemy appears,
    disappears, reappears), with the player's aim settling onto the enemy
    a DIFFERENT number of ticks after each onset — exercises nonzero
    mean_reaction_latency_ticks AND nonzero reaction_latency_stddev_ticks
    (both features.py's `_reaction_latencies_ticks` list has >=2 entries).
    """
    records: list[TickRecord] = []
    enemy_x, enemy_z = 6.0, 6.0
    pos_x, pos_z = 0.0, 0.0
    target_yaw = math.atan2(enemy_x - pos_x, enemy_z - pos_z)
    # Visibility episodes: [start, end) tick ranges.
    episodes = [(10, 40), (60, 90), (110, 140)]
    # Reaction delay (ticks after onset) the aim takes to settle within 10deg, per episode.
    delays = [3, 8, 15]

    def visible_at(t: int) -> bool:
        return any(start <= t < end for start, end in episodes)

    def episode_onset(t: int) -> int | None:
        for start, end in episodes:
            if start <= t < end:
                return start
        return None

    for i in range(150):
        vis = visible_at(i)
        if vis:
            onset = episode_onset(i)
            ep_index = [e[0] for e in episodes].index(onset) if onset is not None else 0
            delay = delays[ep_index]
            if i - onset >= delay:
                yaw = target_yaw
            else:
                yaw = 0.0
        else:
            yaw = 0.0
        records.append(
            make_record(
                tick=i,
                yaw=yaw,
                pitch=0.0,
                pos_x=pos_x,
                pos_z=pos_z,
                enemy_yaw=0.0,
                enemy_pitch=0.0,
                enemy_pos_x=enemy_x,
                enemy_pos_z=enemy_z,
                enemy_visible=vis,
                move_speed=0.0,
                fired=False,
                did_hit=False,
                distance_to_enemy=math.hypot(enemy_x - pos_x, enemy_z - pos_z),
                target_occluded=False,
            )
        )
    return records


def case_sparse_short_window() -> list[TickRecord]:
    """Only 5 ticks — exercises the near-empty-window boundary behavior
    (still >= 2, so NOT the all-zero guard, but stresses stddev/variance
    with very few samples).
    """
    records: list[TickRecord] = []
    for i in range(5):
        records.append(
            make_record(
                tick=i,
                yaw=0.1 * i,
                pitch=0.0,
                pos_x=0.0,
                pos_z=0.0,
                enemy_yaw=0.0,
                enemy_pitch=0.0,
                enemy_pos_x=5.0,
                enemy_pos_z=5.0,
                enemy_visible=i % 2 == 0,
                move_speed=0.0,
                fired=i == 2,
                did_hit=i == 2,
                distance_to_enemy=7.07,
                target_occluded=i % 2 != 0,
            )
        )
    return records


def case_empty_window() -> list[TickRecord]:
    """0 and 1-tick windows both hit the `len(window) < 2` all-zero guard."""
    return [
        make_record(
            tick=0,
            yaw=0.0,
            pitch=0.0,
            pos_x=0.0,
            pos_z=0.0,
            enemy_yaw=0.0,
            enemy_pitch=0.0,
            enemy_pos_x=0.0,
            enemy_pos_z=0.0,
            enemy_visible=False,
            move_speed=0.0,
            fired=False,
            did_hit=False,
            distance_to_enemy=0.0,
            target_occluded=False,
        )
    ]


def record_to_dict(r: TickRecord) -> dict:
    return {
        "tick": r.tick,
        "yaw": r.yaw,
        "pitch": r.pitch,
        "posX": r.pos_x,
        "posZ": r.pos_z,
        "enemyYaw": r.enemy_yaw,
        "enemyPitch": r.enemy_pitch,
        "enemyPosX": r.enemy_pos_x,
        "enemyPosZ": r.enemy_pos_z,
        "enemyVisible": r.enemy_visible,
        "moveSpeed": r.move_speed,
        "fired": r.fired,
        "didHit": r.did_hit,
        "distanceToEnemy": r.distance_to_enemy,
        "targetOccluded": r.target_occluded,
    }


def main() -> None:
    cases = {
        "organic_tracking": case_organic_tracking(),
        "raw_aimbot_snap": case_raw_aimbot_snap(),
        "wallhack_occluded_tracking": case_wallhack_occluded_tracking(),
        "reaction_latency_episodes": case_reaction_latency_episodes(),
        "sparse_short_window": case_sparse_short_window(),
        "empty_window": case_empty_window(),
    }

    out = {"feature_names": FEATURE_NAMES, "cases": {}}
    for name, window in cases.items():
        vector = extract_features(window)
        out["cases"][name] = {
            "window": [record_to_dict(r) for r in window],
            "features": vector,
        }

    out_dir = Path(__file__).parent / "test_fixtures"
    out_dir.mkdir(exist_ok=True)
    out_path = out_dir / "feature_parity_cases.json"
    with out_path.open("w") as f:
        json.dump(out, f, indent=2)
    print(f"Wrote {out_path}")
    for name, case in out["cases"].items():
        print(f"  {name}: {len(case['window'])} ticks -> {[round(v, 6) for v in case['features']]}")


if __name__ == "__main__":
    main()
