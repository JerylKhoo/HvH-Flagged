"""Tuning constants mirrored from `packages/sim/src/state.ts` (`SIM_CONSTANTS`).

Keep these values byte-for-byte in sync with the TypeScript source of truth.
Detector training data must be generated against the SAME physics the live
sim enforces, or the honest class will not resemble what the server actually
produces. If `SIM_CONSTANTS` changes, update this file in the same commit.
"""

import math

TICK_RATE_HZ = 30
TICK_DT_SECONDS = 1.0 / 30.0

MAX_MOVE_SPEED = 6.0

PLAYER_CAPSULE_RADIUS = 0.4
PLAYER_CAPSULE_HEIGHT = 1.8
EYE_HEIGHT = 1.6

PITCH_LIMIT_RAD = (89.0 * math.pi) / 180.0

MAX_HEALTH = 100

RIFLE_FIRE_INTERVAL_TICKS = 6
RIFLE_DAMAGE = 20
RIFLE_RANGE = 100.0

SPREAD_MIN_ANGLE_RAD = (0.2 * math.pi) / 180.0
SPREAD_MAX_ANGLE_RAD = (4.0 * math.pi) / 180.0

# ---------------------------------------------------------------------------
# Detector-train specific tuning (not part of SIM_CONSTANTS — these govern
# synthetic data generation only, and are intentionally named separately so
# they're never confused with sim's own authoritative constants).
# ---------------------------------------------------------------------------

# Sliding feature window width, in ticks, per spec §8 ("windowed per player
# over a sliding tick window"). 150 ticks at 30 Hz = 5 seconds of history.
# Chosen (over a shorter 3s window) because honest engagement cadence is
# sparse (a human doesn't fire every tick) — a shorter window leaves too
# few shots per sample for a stable accuracy estimate, which was measured
# to be the dominant source of false positives during tuning (see README
# "Tuning notes").
FEATURE_WINDOW_TICKS = 150

# Stride between successive window samples when slicing a match recording
# into training rows. Overlap is deliberate (denser training signal).
FEATURE_WINDOW_STRIDE_TICKS = 20

# Arena half-extent (meters) for the synthetic square room used by
# generate.py. Kept here (not hardcoded in generate.py) since both the
# honest-bot and cheat generators need the same arena bounds.
ARENA_HALF_EXTENT = 12.0

# A single interior wall (AABB) used to create genuine occlusion scenarios
# for the "aim-onset while occluded" wallhack feature. min/max as (x, y, z).
ARENA_WALL_MIN = (-1.0, 0.0, -6.0)
ARENA_WALL_MAX = (1.0, 3.0, 6.0)
