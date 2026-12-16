"""Cross-process "is the Predator panel lit right now" signal.

The LCD wake button is a TOGGLE: pressed while the panel is lit, it turns the
panel off. Measured on UNIT-004 2026-12-16 over 50 minutes: 75 of 92 presses
on a lit panel turned it dark, and 74 of 94 on a dark one lit it. So whoever presses
(buttons.py, in the listener) has to know what the panel is doing, and only
the publisher can see it.

Same shape and reasoning as burst.py, in the other direction: a small local
file, because Firestore writes are the scarce resource, and wall-clock stamps,
because two processes don't share a monotonic epoch. A stamp in the future
(clock step) or too old reads as "unknown", never as a state.
"""

from __future__ import annotations

import os
import time
from typing import Optional, Sequence, Tuple

import burst

LCD_STATE_FILE = os.path.expanduser(
    os.environ.get("SITEPULSE_LCD_STATE_FILE")
    or os.path.join(os.path.dirname(burst.BURST_FILE), ".lcd_state")
)

# Past this the publisher isn't reporting at all (stopped, or too old to know
# about this file). Baseline sampling refreshes it every 15 s.
MAX_AGE_S = 60.0

# The tap has bit errors, and a false "dark" costs a press that turns a lit
# panel off. A 2-of-3 vote still did that once in UNIT-004's first 7 minutes,
# so a verdict needs 4 of the newest 5 frames to agree. Burst windows only
# yield 5-6 frames, so don't raise this without checking that.
VOTE_FRAMES = 5
VOTE_AGREE = 4

_last_written: Optional[Tuple[float, bool]] = None
_write_failed = False


def panel_lit(frames: Sequence[Sequence[int]]) -> bool:
    """Majority of `frames` with reg 0x07 bit 0 (segments driven)."""
    return sum(f[0x07] & 0x01 for f in frames) * 2 > len(frames)


def verdict(frames: Sequence[Sequence[int]]) -> Optional[bool]:
    """Lit / dark by the newest VOTE_FRAMES, or None when there are too few or
    they disagree (noise, or the panel is changing). Good enough to press on."""
    recent = frames[-VOTE_FRAMES:]
    lit = sum(f[0x07] & 0x01 for f in recent)
    if lit >= VOTE_AGREE:
        return True
    if len(recent) - lit >= VOTE_AGREE and len(recent) == VOTE_FRAMES:
        return False
    return None


def write(lit: bool, min_interval_s: float = 0.0) -> None:
    """Record the panel state. Skipped when unchanged and written less than
    `min_interval_s` ago. Never raises: telemetry must not depend on it."""
    global _last_written, _write_failed
    now = time.time()
    if _last_written is not None:
        at, was = _last_written
        if was == lit and 0 <= now - at < min_interval_s:
            return
    tmp = f"{LCD_STATE_FILE}.tmp"
    try:
        os.makedirs(os.path.dirname(LCD_STATE_FILE) or ".", exist_ok=True)
        with open(tmp, "w") as fh:
            fh.write(f"{now:.3f} {int(lit)}\n")
        os.replace(tmp, LCD_STATE_FILE)
        _last_written = (now, lit)
        _write_failed = False
    except OSError as e:
        if not _write_failed:
            print(f"[lcd_state] could not write ({e})", flush=True)
        _write_failed = True


def read() -> Optional[Tuple[float, bool]]:
    """(wall-clock stamp, lit), or None when there is no usable reading."""
    try:
        with open(LCD_STATE_FILE) as fh:
            stamp, lit = fh.read().split()[:2]
            at, value = float(stamp), lit == "1"
    except (OSError, ValueError):
        return None
    age = time.time() - at
    if age < -0.01 or age > MAX_AGE_S:  # tolerance for the rounded stamp
        return None
    return at, value
