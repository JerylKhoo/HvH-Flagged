"""Minimal pure-math geometry, ported from `packages/sim/src/{raycast,los}.ts`.

Only what synthetic data generation needs: ray-vs-AABB (slab method) for
wall occlusion, and a Euclidean distance helper. This is intentionally a
small reimplementation (not a binding to the TypeScript sim) — `generate.py`
does not run the real `tick()`, it simulates plausible tick-level behavior
directly in Python. Keeping the wall/LOS math structurally identical to the
TS source means the synthetic "target occluded" signal means the same thing
the server's detector will eventually measure.
"""

from __future__ import annotations

import math
from dataclasses import dataclass


@dataclass(frozen=True)
class Vec3:
    x: float
    y: float
    z: float

    def __sub__(self, other: "Vec3") -> "Vec3":
        return Vec3(self.x - other.x, self.y - other.y, self.z - other.z)

    def __add__(self, other: "Vec3") -> "Vec3":
        return Vec3(self.x + other.x, self.y + other.y, self.z + other.z)

    def scale(self, s: float) -> "Vec3":
        return Vec3(self.x * s, self.y * s, self.z * s)

    def length(self) -> float:
        return math.sqrt(self.x * self.x + self.y * self.y + self.z * self.z)

    def normalized(self) -> "Vec3":
        length = self.length()
        if length < 1e-9:
            return Vec3(0.0, 0.0, 0.0)
        return self.scale(1.0 / length)


@dataclass(frozen=True)
class AABB:
    min: Vec3
    max: Vec3


def distance(a: Vec3, b: Vec3) -> float:
    return (a - b).length()


def ray_vs_aabb_hits(origin: Vec3, direction: Vec3, box: AABB, max_dist: float) -> bool:
    """Slab-method ray-vs-AABB test, true if the ray hits `box` within `max_dist`.

    Mirrors the intersection logic of `raycast.ts`'s ray-vs-AABB primitive.
    `direction` need not be normalized; treated as a ray parameterized by
    t in [0, max_dist] along the RAW direction vector's own scale, matching
    how `los.ts` calls it with a pre-normalized direction and an explicit
    max distance.
    """
    t_min = 0.0
    t_max = max_dist

    for origin_c, dir_c, min_c, max_c in (
        (origin.x, direction.x, box.min.x, box.max.x),
        (origin.y, direction.y, box.min.y, box.max.y),
        (origin.z, direction.z, box.min.z, box.max.z),
    ):
        if abs(dir_c) < 1e-12:
            if origin_c < min_c or origin_c > max_c:
                return False
            continue
        inv_d = 1.0 / dir_c
        t1 = (min_c - origin_c) * inv_d
        t2 = (max_c - origin_c) * inv_d
        if t1 > t2:
            t1, t2 = t2, t1
        t_min = max(t_min, t1)
        t_max = min(t_max, t2)
        if t_min > t_max:
            return False

    return True


def line_of_sight_clear(from_point: Vec3, to_point: Vec3, walls: list[AABB]) -> bool:
    """True LOS check: clear iff no wall AABB occludes the segment.

    Structural mirror of `los.ts`'s `los()` — returns a plain bool here
    since generate.py only needs the clear/occluded distinction, not the
    `hitWall` debug payload the TS version carries for ESP.
    """
    dist = distance(from_point, to_point)
    if dist < 1e-4:
        return True
    direction = (to_point - from_point).normalized()
    for wall in walls:
        if ray_vs_aabb_hits(from_point, direction, wall, dist - 1e-4):
            return False
    return True


def angle_between(a_yaw: float, a_pitch: float, b_yaw: float, b_pitch: float) -> float:
    """Angular distance (radians) between two yaw/pitch look directions.

    Used for angular-velocity / flick-magnitude features. Converts both to
    unit look vectors and takes the angle between them, which is robust to
    yaw wraparound (unlike naive angle subtraction).
    """
    va = yaw_pitch_to_vec(a_yaw, a_pitch)
    vb = yaw_pitch_to_vec(b_yaw, b_pitch)
    dot = va.x * vb.x + va.y * vb.y + va.z * vb.z
    dot = max(-1.0, min(1.0, dot))
    return math.acos(dot)


def yaw_pitch_to_vec(yaw: float, pitch: float) -> Vec3:
    """Convert yaw/pitch (radians) to a unit look direction, FPS convention."""
    cos_pitch = math.cos(pitch)
    return Vec3(
        x=math.sin(yaw) * cos_pitch,
        y=math.sin(pitch),
        z=math.cos(yaw) * cos_pitch,
    )


def look_at_yaw_pitch(eye: Vec3, target: Vec3) -> tuple[float, float]:
    """Yaw/pitch (radians) required to look from `eye` directly at `target`."""
    delta = target - eye
    horizontal = math.sqrt(delta.x * delta.x + delta.z * delta.z)
    yaw = math.atan2(delta.x, delta.z)
    pitch = math.atan2(delta.y, horizontal) if horizontal > 1e-9 else (
        math.pi / 2 if delta.y > 0 else -math.pi / 2
    )
    return yaw, pitch
