"""Offline tests for the low-battery AC cutoff.

Run: python3 pi/test_ac_guard.py
"""
import os
import sys
import types
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

if "firebase_admin" not in sys.modules:
    fa = types.ModuleType("firebase_admin")
    fs = types.ModuleType("firebase_admin.firestore")
    fs.Client = object
    fs.SERVER_TIMESTAMP = "SERVER_TIMESTAMP"
    fa.firestore = fs
    sys.modules["firebase_admin"] = fa
    sys.modules["firebase_admin.firestore"] = fs

import ac_guard  # noqa: E402

SNAP = "units/U/current/snapshot"
STATE = "units/U/current/acCutoff"


class _Snap:
    def __init__(self, data):
        self._d = data
        self.exists = data is not None

    def to_dict(self):
        return dict(self._d) if self._d is not None else None


class _Doc:
    def __init__(self, db, path):
        self.db, self.path = db, path

    def get(self):
        return _Snap(self.db.docs.get(self.path))

    def set(self, payload, merge=False):
        cur = dict(self.db.docs.get(self.path) or {}) if merge else {}
        cur.update(payload)
        self.db.docs[self.path] = cur


class _Col:
    def __init__(self, db):
        self.db = db

    def add(self, data):
        self.db.events.append(data)


class FakeDb:
    def __init__(self, **snap):
        self.docs = {SNAP: dict(snap)}
        self.events = []

    def document(self, path):
        return _Doc(self, path)

    def collection(self, _path):
        return _Col(self)

    def kinds(self):
        return [e["kind"] for e in self.events]


class _Stop:
    """Stands in for the supervisor's stop event: never set, and "waiting"
    just moves the fake clock forward."""
    def __init__(self, clock):
        self.clock = clock

    def wait(self, t):
        self.clock[0] += t
        return False


def _buttons(db, press_effect):
    """Fake `buttons` module. press_effect(db) is what one AC press does."""
    mod = types.ModuleType("buttons")
    mod.presses = 0
    mod.wakes = 0

    def press_ac(_db, _unit, _dur=None):
        mod.presses += 1
        press_effect(db)

    def wake_lcd(_db, _unit, _dur=None):
        mod.wakes += 1

    mod.press_ac, mod.wake_lcd = press_ac, wake_lcd
    return mod


def _toggle(db):
    db.docs[SNAP]["ac_active"] = not db.docs[SNAP].get("ac_active")
    if not db.docs[SNAP]["ac_active"]:
        db.docs[SNAP]["output_watts"] = 0


class AcGuard(unittest.TestCase):
    def setUp(self):
        self.clock = [1000.0]
        p = mock.patch.object(ac_guard.time, "monotonic", lambda: self.clock[0])
        p.start()
        self.addCleanup(p.stop)

    def _check(self, db, guard, btn, times=1, cfg=None):
        with mock.patch.dict(sys.modules, {"buttons": btn}):
            for _ in range(times):
                guard.check(cfg or {}, _Stop(self.clock))
                self.clock[0] += 15

    def test_cuts_at_ten_percent_after_two_readings(self):
        db = FakeDb(battery_soc=10, ac_active=True, output_watts=80)
        btn = _buttons(db, _toggle)
        g = ac_guard.AcCutoffGuard(db, "U")
        self._check(db, g, btn)
        self.assertEqual(btn.presses, 0)          # one reading is not enough
        self._check(db, g, btn)
        self.assertEqual(btn.presses, 1)
        self.assertFalse(db.docs[SNAP]["ac_active"])
        self.assertTrue(db.docs[STATE]["active"])
        self.assertEqual(db.kinds(), ["ac.cutoff"])

    def test_no_action_above_cutoff(self):
        db = FakeDb(battery_soc=11, ac_active=True, output_watts=80)
        btn = _buttons(db, _toggle)
        self._check(db, ac_guard.AcCutoffGuard(db, "U"), btn, times=5)
        self.assertEqual(btn.presses, 0)

    def test_never_presses_when_ac_already_off(self):
        db = FakeDb(battery_soc=5, ac_active=False)
        btn = _buttons(db, _toggle)
        self._check(db, ac_guard.AcCutoffGuard(db, "U"), btn, times=5)
        self.assertEqual(btn.presses, 0)

    def test_no_reading_wakes_display_and_waits(self):
        db = FakeDb(battery_soc=None, ac_active=True)
        btn = _buttons(db, _toggle)
        self._check(db, ac_guard.AcCutoffGuard(db, "U"), btn, times=3)
        self.assertEqual(btn.presses, 0)
        self.assertEqual(btn.wakes, 1)            # throttled

    def test_on_wall_power_does_nothing(self):
        db = FakeDb(battery_soc=5, ac_active=True, charging=True)
        btn = _buttons(db, _toggle)
        self._check(db, ac_guard.AcCutoffGuard(db, "U"), btn, times=5)
        self.assertEqual(btn.presses, 0)

    def test_restores_at_twenty_percent(self):
        db = FakeDb(battery_soc=10, ac_active=True, output_watts=80)
        btn = _buttons(db, _toggle)
        g = ac_guard.AcCutoffGuard(db, "U")
        self._check(db, g, btn, times=2)
        db.docs[SNAP]["battery_soc"] = 19
        self._check(db, g, btn, times=2)
        self.assertEqual(btn.presses, 1)          # not yet
        db.docs[SNAP]["battery_soc"] = 20
        self._check(db, g, btn)
        self.assertEqual(btn.presses, 2)
        self.assertTrue(db.docs[SNAP]["ac_active"])
        self.assertFalse(db.docs[STATE]["active"])
        self.assertEqual(db.kinds(), ["ac.cutoff", "ac.restored"])

    def test_does_not_switch_on_outlets_it_did_not_switch_off(self):
        db = FakeDb(battery_soc=60, ac_active=False)
        btn = _buttons(db, _toggle)
        self._check(db, ac_guard.AcCutoffGuard(db, "U"), btn, times=3)
        self.assertEqual(btn.presses, 0)

    def test_restore_survives_a_restart(self):
        db = FakeDb(battery_soc=25, ac_active=False)
        db.docs[STATE] = {"active": True}
        btn = _buttons(db, _toggle)
        self._check(db, ac_guard.AcCutoffGuard(db, "U"), btn)   # fresh instance
        self.assertEqual(btn.presses, 1)
        self.assertTrue(db.docs[SNAP]["ac_active"])

    def test_manual_switch_on_above_cutoff_stands_down(self):
        db = FakeDb(battery_soc=15, ac_active=True, output_watts=50)
        db.docs[STATE] = {"active": True}
        btn = _buttons(db, _toggle)
        self._check(db, ac_guard.AcCutoffGuard(db, "U"), btn, times=2)
        self.assertEqual(btn.presses, 0)
        self.assertFalse(db.docs[STATE]["active"])

    def test_manual_switch_on_below_cutoff_is_cut_again(self):
        db = FakeDb(battery_soc=8, ac_active=True, output_watts=50)
        db.docs[STATE] = {"active": True}
        btn = _buttons(db, _toggle)
        self._check(db, ac_guard.AcCutoffGuard(db, "U"), btn, times=2)
        self.assertEqual(btn.presses, 1)
        self.assertFalse(db.docs[SNAP]["ac_active"])

    def test_press_that_does_not_take_is_retried_while_watts_flow(self):
        db = FakeDb(battery_soc=9, ac_active=True, output_watts=80)
        n = [0]

        def third_time_lucky(d):
            n[0] += 1
            if n[0] == 3:
                _toggle(d)

        btn = _buttons(db, third_time_lucky)
        self._check(db, ac_guard.AcCutoffGuard(db, "U"), btn, times=2)
        self.assertEqual(btn.presses, 3)
        self.assertEqual(db.kinds(), ["ac.cutoff"])

    def test_unclear_state_stops_after_one_press_and_backs_off(self):
        # Reads ON but no watts flowing: a second press could switch AC on.
        db = FakeDb(battery_soc=9, ac_active=True, output_watts=0)
        btn = _buttons(db, lambda d: None)
        g = ac_guard.AcCutoffGuard(db, "U")
        self._check(db, g, btn, times=4)
        self.assertEqual(btn.presses, 1)
        self.assertEqual(db.kinds(), ["ac.cutoff_unconfirmed"])
        self.assertNotIn(STATE, db.docs)
        self.clock[0] += ac_guard.BACKOFF_S
        self._check(db, g, btn)
        self.assertEqual(btn.presses, 2)          # tries again after the back-off

    def test_can_be_disabled(self):
        db = FakeDb(battery_soc=5, ac_active=True, output_watts=80)
        btn = _buttons(db, _toggle)
        self._check(db, ac_guard.AcCutoffGuard(db, "U"), btn, times=3,
                    cfg={"acCutoffEnabled": False})
        self.assertEqual(btn.presses, 0)


if __name__ == "__main__":
    unittest.main()
