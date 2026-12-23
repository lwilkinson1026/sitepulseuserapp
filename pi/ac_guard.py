"""
Low-battery AC cutoff.

Keeps a reserve in the pack by switching the AC outlets off when the battery
falls to `acCutoffSoc` (default 10 %), and back on once it has recovered to
`acRestoreSoc` (default 20 %). The reserve is what keeps the controller and
the link alive and leaves enough to crank the engine, for example after the
unit has sat out of fuel.

Runs from the engine supervisor's loop on every pass, whether or not auto
recharge is enabled.

What it can and cannot know
---------------------------
The only AC control is the Predator's front-panel button, which TOGGLES. The
read-back is the snapshot's `ac_on` (worked out from the output watts, see
ac_estimator.py), falling back to the LCD's `ac_active` flag. So
this module is deliberately conservative:

  * It presses only when the snapshot says AC is ON (to cut) or OFF (to
    restore). It never presses on an unknown state.
  * After a press it waits for the snapshot to show the new state. If AC
    still reads ON *and* the unit is still delivering watts, the press did not
    take and it tries again, up to MAX_PRESSES. In any other unclear case it
    stops, logs `ac.cutoff_unconfirmed`, and backs off, because a blind second
    press would switch the outlets straight back on.
  * It needs a charge reading. With the display dark it wakes it (at most
    every WAKE_EVERY_S) and waits; it never acts on a missing reading.
  * While the unit is on wall power the AC bit means "input", so it does
    nothing.

State lives in `units/{u}/current/acCutoff` ({active, cutAt, socAtCut}) so the
app can explain why AC is off and so a restore survives a listener restart.
If a person switches AC back on while the battery is above the cutoff, the
guard stands down and does not switch it off again until the next crossing.
"""

from __future__ import annotations

import threading
import time
from typing import Any, Dict, Optional

from firebase_admin import firestore

LOW_READINGS_REQUIRED = 2    # consecutive passes at/below the cutoff before acting
MAX_PRESSES = 3
CONFIRM_TIMEOUT_S = 24.0     # how long to wait for the snapshot to show the new state
                             # (the watts need a few seconds to settle, then two readings)
CONFIRM_POLL_S = 2.0
BACKOFF_S = 600.0            # after an unconfirmed press, leave it alone this long
WAKE_EVERY_S = 120.0
MIN_RESTORE_GAP = 5          # restore threshold is at least this far above cutoff


def _ac_on(snap: Dict[str, Any]) -> bool:
    """AC outlet state from a snapshot. Prefers `ac_on`, which the publisher
    works out from the output watts where it can (ac_estimator.py); a snapshot
    from an older publisher, or one where that is unknown, falls back to the
    LCD flag."""
    v = snap.get("ac_on")
    if v is None:
        v = snap.get("ac_active")
    return v is True


class AcCutoffGuard:
    def __init__(self, db: firestore.Client, unit_id: str) -> None:
        self.db = db
        self.unit_id = unit_id
        self._low_readings = 0
        self._active: Optional[bool] = None       # None = not loaded yet
        self._backoff_until = 0.0
        self._last_wake_at = float("-inf")

    # ── public ────────────────────────────────────────────────────────────

    def check(self, cfg: Dict[str, Any], stop_event: Optional[threading.Event] = None) -> None:
        if not bool(cfg.get("acCutoffEnabled", True)):
            return
        cutoff = int(cfg.get("acCutoffSoc", 10))
        restore = max(cutoff + MIN_RESTORE_GAP, int(cfg.get("acRestoreSoc", 20)))

        snap = self._read_snapshot()
        soc = snap.get("battery_soc")
        if not isinstance(soc, (int, float)) or not (0 <= soc <= 100):
            self._low_readings = 0
            self._wake_display()
            return
        if snap.get("charging") is True:
            # On wall power the LCD's AC bit means input, not output.
            self._low_readings = 0
            return

        ac_on = _ac_on(snap)
        self._low_readings = self._low_readings + 1 if soc <= cutoff else 0
        now = time.monotonic()

        if soc <= cutoff and ac_on:
            if self._low_readings >= LOW_READINGS_REQUIRED and now >= self._backoff_until:
                self._cut(int(soc), cutoff, restore, stop_event)
            return

        if not self._is_active():
            return

        if ac_on:
            # Above the cutoff with AC on while we thought we had cut it:
            # a person switched it back on. Their call; stand down.
            self._set_active(False)
            self._event("ac.restored", {"soc": int(soc), "by": "manual"})
            return

        if soc >= restore and now >= self._backoff_until:
            self._restore(int(soc), stop_event)

    # ── actions ───────────────────────────────────────────────────────────

    def _cut(self, soc: int, cutoff: int, restore: int, stop_event) -> None:
        from buttons import press_ac  # lazy: Pi-only GPIO deps

        for press in range(1, MAX_PRESSES + 1):
            press_ac(self.db, self.unit_id)
            after = self._wait_for_ac(False, stop_event)
            if after is None:
                return  # shutting down
            if not _ac_on(after):
                self._set_active(True, soc)
                self._event("ac.cutoff", {
                    "soc": soc, "cutoffSoc": cutoff, "restoreSoc": restore, "presses": press,
                })
                print(f"[ac-guard] AC off at {soc}% (cutoff {cutoff}%)", flush=True)
                return
            watts = after.get("output_watts")
            still_delivering = isinstance(watts, (int, float)) and watts > 0
            if not still_delivering:
                break  # reads ON but nothing is flowing: state is unclear, stop
        self._backoff_until = time.monotonic() + BACKOFF_S
        self._event("ac.cutoff_unconfirmed", {"soc": soc, "cutoffSoc": cutoff})
        print(f"[ac-guard] could not confirm AC off at {soc}%; backing off", flush=True)

    def _restore(self, soc: int, stop_event) -> None:
        from buttons import press_ac

        press_ac(self.db, self.unit_id)
        after = self._wait_for_ac(True, stop_event)
        if after is None:
            return
        if _ac_on(after):
            self._set_active(False)
            self._event("ac.restored", {"soc": soc, "by": "auto"})
            print(f"[ac-guard] AC back on at {soc}%", flush=True)
            return
        # One press, not confirmed. Do not press again: that could turn off
        # outlets that did come on. Try again after the back-off.
        self._backoff_until = time.monotonic() + BACKOFF_S
        print(f"[ac-guard] could not confirm AC on at {soc}%; backing off", flush=True)

    # ── helpers ───────────────────────────────────────────────────────────

    def _wait_for_ac(self, want_on: bool, stop_event) -> Optional[Dict[str, Any]]:
        """Poll the snapshot until ac_active matches `want_on` or the timeout
        passes. Returns the last snapshot, or None if asked to stop."""
        deadline = time.monotonic() + CONFIRM_TIMEOUT_S
        snap: Dict[str, Any] = {}
        while True:
            if stop_event is not None:
                if stop_event.wait(CONFIRM_POLL_S):
                    return None
            else:
                time.sleep(CONFIRM_POLL_S)
            snap = self._read_snapshot()
            if _ac_on(snap) == want_on:
                return snap
            if time.monotonic() >= deadline:
                return snap

    def _wake_display(self) -> None:
        now = time.monotonic()
        if now - self._last_wake_at < WAKE_EVERY_S:
            return
        self._last_wake_at = now
        try:
            from buttons import wake_lcd
            wake_lcd(self.db, self.unit_id)
        except Exception as e:
            print(f"[ac-guard] display wake failed (best effort): {e!r}", flush=True)

    def _read_snapshot(self) -> Dict[str, Any]:
        try:
            snap = self.db.document(f"units/{self.unit_id}/current/snapshot").get()
            if snap.exists:
                return snap.to_dict() or {}
        except Exception as e:
            print(f"[ac-guard] snapshot read failed: {e!r}", flush=True)
        return {}

    def _is_active(self) -> bool:
        if self._active is None:
            try:
                doc = self.db.document(f"units/{self.unit_id}/current/acCutoff").get()
                self._active = bool(doc.exists and (doc.to_dict() or {}).get("active"))
            except Exception:
                return False  # unknown; ask again next pass
        return bool(self._active)

    def _set_active(self, active: bool, soc: Optional[int] = None) -> None:
        self._active = active
        payload: Dict[str, Any] = {"active": active, "updatedAt": firestore.SERVER_TIMESTAMP}
        if active:
            payload["cutAt"] = firestore.SERVER_TIMESTAMP
            payload["socAtCut"] = soc
        try:
            self.db.document(f"units/{self.unit_id}/current/acCutoff").set(payload, merge=True)
        except Exception as e:
            print(f"[ac-guard] state write failed: {e!r}", flush=True)

    def _event(self, kind: str, payload: Dict[str, Any]) -> None:
        # App / Cloud Function schema, so it shows in Activity and can push.
        try:
            self.db.collection(f"units/{self.unit_id}/events").add({
                "kind": kind,
                "at": firestore.SERVER_TIMESTAMP,
                "source": "pi",
                "payload": payload,
            })
        except Exception as e:
            print(f"[ac-guard] event write failed for {kind}: {e!r}", flush=True)
