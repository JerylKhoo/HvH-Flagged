"""Registry of reference cheat generators — the positive class (§8).

Five archetypes spanning obvious -> subtle, each composed from real
`mem`/`act`/`human` SDK primitives (`packages/sdk/src/types.ts`):

  1. raw_aimbot        - act.setViewAngle, no humanizer            (OBVIOUS)
  2. wallhack_trigger   - act.fire() gated on mem truth, ignores LOS (OBVIOUS)
  3. no_recoil          - act.setRecoilComp(1.0), honest aim otherwise (MID)
  4. laundered_nudge    - act.nudgeAim + human.smooth/jitter        (SUBTLE)
  5. throttled_trigger  - act.fire() + human.reacted/missChance     (SUBTLE)

`generate.py` iterates this registry so adding a sixth archetype is a
one-file, one-line change (append the module here).
"""

from __future__ import annotations

from reference_cheats import (
    laundered_nudge,
    no_recoil,
    raw_aimbot,
    throttled_trigger,
    wallhack_trigger,
)

CHEAT_GENERATORS = {
    "raw_aimbot": raw_aimbot.generate,
    "wallhack_trigger": wallhack_trigger.generate,
    "no_recoil": no_recoil.generate,
    "laundered_nudge": laundered_nudge.generate,
    "throttled_trigger": throttled_trigger.generate,
}
