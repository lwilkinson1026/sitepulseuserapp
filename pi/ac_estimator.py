"""
AC outlet state from the output wattage.

Why this exists
---------------
The AC button is a toggle with no read-back, and the LCD's AC flag is not
trustworthy on every unit (on UNIT-001 it has not been seen to follow a
press). What the panel does report reliably is one output wattage figure, AC
and DC combined. On the V1 units the only DC load the Predator meters is the
Pi on the 12 V outlet (Starlink is fed from the 48 V bus bar and never shows
up here), so the DC share is small and steady, and anything above it is the
AC side: the inverter's own draw plus whatever is plugged in.

Two kinds of evidence, strongest first:

  1. The step at a button press. buttons.press_ac() stamps a small local file.
     The watts just before and just after are compared: a rise means the press
     switched AC on, a fall means off. The lower of the two levels is the DC
     baseline, and that is the only way a baseline is ever learned, so nothing
     is inferred from watts until one press has shown a visible step.
  2. Between presses, a reading that stays clearly above the baseline means
     on (this also catches someone pressing the button at the unit), and one
     that stays at the baseline means off.

When the watts cannot say (no baseline yet), the LCD flag is passed through
exactly as before. When there is no reading at all (panel dark, or on wall
power where the watts legend is unlit) the last watts-based answer is held:
nothing but a button press changes the outlet, and a press lights the panel.

Known blind spot: AC on with nothing plugged in reads as off if the panel's
figure does not include the inverter's idle draw. Every press logs its before
and after watts so that can be read off the publisher log.

Pure logic plus two tiny local files (same reasoning as burst.py: Firestore
writes are the scarce resource). No Firestore access here.
"""

from __future__ import annotations

import json
import os
import statistics
import time
from collections import deque
from typing import Any, Deque, Dict, Optional, Tuple

import burst

_STATE_DIR = os.path.dirname(burst.BURST_FILE)
PRESS_FILE = os.path.expanduser(
    os.environ.get("SITEPULSE_AC_PRESS_FILE") or os.path.join(_STATE_DIR, ".ac_press")
)
STATE_FILE = os.path.expanduser(
    os.environ.get("SITEPULSE_AC_STATE_FILE") or os.path.join(_STATE_DIR, ".ac_state")
)

ENABLED = os.environ.get("SITEPULSE_AC_FROM_WATTS", "1") != "0"

# A press step smaller than this is not evidence of anything.
STEP_MIN_W = float(os.environ.get("SITEPULSE_AC_STEP_MIN_W", "3"))
# Readings this soon after a press are the inverter still settling.
SETTLE_S = 4.0
# How far back a reading may be and still count as "just before the press".
BEFORE_WINDOW_S = 45.0
# Readings needed after the press, and how long to wait for them.
AFTER_READINGS = 2
AFTER_TIMEOUT_S = 60.0
# A press older than this when first seen is history (publisher restart).
PRESS_MAX_AGE_S = 120.0

# Between presses: "on" needs the watts this far above the baseline, "off"
# needs them back within half of it. The gap between the two holds the state.
MARGIN_MIN_W = float(os.environ.get("SITEPULSE_AC_MARGIN_MIN_W", "4"))
MARGIN_FRACTION = 0.3
CONSECUTIVE = 3
# How fast the baseline follows the DC load while AC is judged off.
BASELINE_ALPHA = 0.05


def note_press(at: Optional[float] = None) -> None:
    """Record that the AC button was pressed (wall clock). Never raises."""
    tmp = f"{PRESS_FILE}.tmp"
    try:
        os.makedirs(os.path.dirname(PRESS_FILE) or ".", exist_ok=True)
        with open(tmp, "w") as fh:
            fh.write(f"{(time.time() if at is None else at):.3f}\n")
        os.replace(tmp, PRESS_FILE)
    except OSError as e:
        print(f"[ac-est] could not record press ({e})", flush=True)


def read_press() -> Optional[float]:
    try:
        with open(PRESS_FILE) as fh:
            return float(fh.read().split()[0])
    except (OSError, ValueError, IndexError):
        return None


class AcEstimator:
    def __init__(self, state_file: Optional[str] = STATE_FILE) -> None:
        self._state_file = state_file
        self._readings: Deque[Tuple[float, float]] = deque(maxlen=64)
        self.baseline: Optional[float] = None
        self.on: Optional[bool] = None          # watts-based verdict; None = no opinion
        self._streak_on = 0
        self._streak_off = 0
        self._handled_press: Optional[float] = None
        self._pending: Optional[Dict[str, Any]] = None
        self._load()

    # ── public ────────────────────────────────────────────────────────────

    def observe(
        self,
        watts: Optional[float],
        lcd_flag: Optional[bool],
        now: Optional[float] = None,
        press_at: Optional[float] = None,
    ) -> Dict[str, Any]:
        """Feed one published reading. Returns the fields to merge into the
        snapshot: ac_on, ac_on_source, ac_watts, ac_baseline_watts.

        `watts` is None when the panel is dark or on wall power; `lcd_flag` is
        the LCD's own AC flag, or None when the panel is dark.
        """
        now = time.time() if now is None else now
        valid = isinstance(watts, (int, float)) and watts >= 0
        if valid:
            self._readings.append((now, float(watts)))

        self._track_press(press_at, now)
        in_press = self._pending is not None
        if valid and not in_press:
            self._steady(float(watts))

        if self.on is not None:
            source = "watts" if valid else "held"
            ac_on: Optional[bool] = self.on
        else:
            source = "lcd"
            ac_on = lcd_flag

        ac_watts: Optional[int] = None
        if valid and self.baseline is not None:
            ac_watts = max(0, int(round(float(watts) - self.baseline))) if ac_on else 0

        return {
            "ac_on": ac_on,
            "ac_on_source": source if ac_on is not None else "none",
            "ac_watts": ac_watts,
            "ac_baseline_watts": None if self.baseline is None else round(self.baseline, 1),
        }

    # ── press step ────────────────────────────────────────────────────────

    def _track_press(self, press_at: Optional[float], now: float) -> None:
        if press_at is not None and press_at != self._handled_press:
            self._handled_press = press_at
            age = now - press_at
            if 0 <= age <= PRESS_MAX_AGE_S:
                before = [
                    w for t, w in self._readings
                    if press_at - BEFORE_WINDOW_S <= t <= press_at - 0.5
                ]
                self._pending = {
                    "at": press_at,
                    "before": statistics.median(before[-3:]) if before else None,
                }
                self._streak_on = self._streak_off = 0

        p = self._pending
        if p is None:
            return
        after = [w for t, w in self._readings if t >= p["at"] + SETTLE_S]
        timed_out = now - p["at"] > AFTER_TIMEOUT_S
        if len(after) < AFTER_READINGS and not timed_out:
            return
        self._pending = None
        before = p["before"]
        if before is None or not after:
            print(
                "[ac-est] press: no watts reading "
                f"{'before' if before is None else 'after'} it, nothing learned",
                flush=True,
            )
            return
        after_w = statistics.median(after[:3])
        step = after_w - before
        if abs(step) < STEP_MIN_W:
            print(
                f"[ac-est] press: {before:.0f} W -> {after_w:.0f} W, no visible step "
                f"(under {STEP_MIN_W:g} W); state not changed by it",
                flush=True,
            )
            return
        self.on = step > 0
        low = min(before, after_w)
        self.baseline = low if self.baseline is None else 0.5 * self.baseline + 0.5 * low
        print(
            f"[ac-est] press: {before:.0f} W -> {after_w:.0f} W ({step:+.0f}) "
            f"=> AC {'ON' if self.on else 'OFF'}; DC baseline {self.baseline:.1f} W",
            flush=True,
        )
        self._save()

    # ── between presses ───────────────────────────────────────────────────

    def _steady(self, watts: float) -> None:
        if self.baseline is None:
            return
        margin = max(MARGIN_MIN_W, MARGIN_FRACTION * self.baseline)
        if watts >= self.baseline + margin:
            self._streak_on += 1
            self._streak_off = 0
        elif watts <= self.baseline + margin / 2:
            self._streak_off += 1
            self._streak_on = 0
            # At the baseline: let it follow slow drift in the DC load. A
            # reading well under it means it was learned too high.
            if watts < self.baseline - margin:
                self.baseline = watts
            else:
                self.baseline += BASELINE_ALPHA * (watts - self.baseline)
        else:
            self._streak_on = self._streak_off = 0
            return

        verdict: Optional[bool] = None
        if self._streak_on >= CONSECUTIVE:
            verdict = True
        elif self._streak_off >= CONSECUTIVE:
            verdict = False
        if verdict is not None and verdict != self.on:
            self.on = verdict
            print(
                f"[ac-est] {watts:.0f} W against a {self.baseline:.1f} W baseline "
                f"=> AC {'ON' if verdict else 'OFF'}",
                flush=True,
            )
            self._save()

    # ── persistence (a publisher restart must not forget the baseline) ────

    def _load(self) -> None:
        if not self._state_file:
            return
        try:
            with open(self._state_file) as fh:
                d = json.load(fh)
            b = d.get("baseline")
            if isinstance(b, (int, float)) and 0 <= b < 5000:
                self.baseline = float(b)
                if isinstance(d.get("on"), bool):
                    self.on = d["on"]
        except (OSError, ValueError, AttributeError):
            pass

    def _save(self) -> None:
        if not self._state_file:
            return
        tmp = f"{self._state_file}.tmp"
        try:
            os.makedirs(os.path.dirname(self._state_file) or ".", exist_ok=True)
            with open(tmp, "w") as fh:
                json.dump({"baseline": self.baseline, "on": self.on, "at": time.time()}, fh)
            os.replace(tmp, self._state_file)
        except OSError as e:
            print(f"[ac-est] could not save state ({e})", flush=True)
