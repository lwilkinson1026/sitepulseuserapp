"""Offline tests for the engine.run command (start + charge as one step).

Run: python3 pi/test_engine_run.py
No CAN bus, relays or Firestore needed: Firestore is a dict-backed fake and
the engine handlers are stubbed.
"""
import os
import sys
import types
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

# firebase_admin is not installed off the Pi; the supervisor only needs the
# names to exist at import time.
if "firebase_admin" not in sys.modules:
    fa = types.ModuleType("firebase_admin")
    fs = types.ModuleType("firebase_admin.firestore")
    fs.Client = object
    fs.SERVER_TIMESTAMP = "SERVER_TIMESTAMP"
    fa.firestore = fs
    sys.modules["firebase_admin"] = fa
    sys.modules["firebase_admin.firestore"] = fs

import engine_supervisor as sup_mod  # noqa: E402


class _Snap:
    def __init__(self, data):
        self._data = data
        self.exists = data is not None

    def to_dict(self):
        return dict(self._data) if self._data is not None else None


class _DocRef:
    def __init__(self, db, path):
        self._db, self._path = db, path

    def get(self):
        return _Snap(self._db.docs.get(self._path))


class _Col:
    def __init__(self, db, path):
        self._db, self._path = db, path

    def add(self, data):
        self._db.events.append(data)


class FakeDb:
    def __init__(self, engine_state=None, soc=50):
        self.docs = {
            "units/U/current/engine": {"state": engine_state} if engine_state else None,
            "units/U/current/snapshot": {"battery_soc": soc} if soc is not None else {},
        }
        self.events = []

    def document(self, path):
        return _DocRef(self, path)

    def collection(self, path):
        return _Col(self, path)

    def set_state(self, state):
        self.docs["units/U/current/engine"] = {"state": state}

    def event_types(self):
        return [e["type"] for e in self.events]


def _fake_engine(db, start_results, charge_raises=None):
    """Stub `engine` module. Each start call publishes the next state from
    start_results; charge publishes 'charging'."""
    calls = {"start": 0, "charge": 0}
    mod = types.ModuleType("engine")

    def handle_engine_start(_db, _unit, _payload):
        state = start_results[min(calls["start"], len(start_results) - 1)]
        calls["start"] += 1
        db.set_state(state)

    def handle_engine_charge(_db, _unit, _payload):
        calls["charge"] += 1
        if charge_raises:
            raise charge_raises
        db.set_state("charging")

    def _publish_state(_db, _unit, state, extra=None, new_action=False):
        calls.setdefault("published", []).append((state, dict(extra or {})))
        db.set_state(state)

    mod._publish_state = _publish_state
    mod.handle_engine_start = handle_engine_start
    mod.handle_engine_charge = handle_engine_charge
    return mod, calls


class EngineRun(unittest.TestCase):
    def _run(self, db, engine_mod, sup=None):
        sup = sup or sup_mod.EngineSupervisor(db, "U")
        with mock.patch.dict(sys.modules, {"engine": engine_mod}):
            sup.run_now()
        return sup

    def test_idle_starts_then_charges(self):
        db = FakeDb("idle")
        eng, calls = _fake_engine(db, ["running"])
        self._run(db, eng)
        self.assertEqual((calls["start"], calls["charge"]), (1, 1))
        self.assertEqual(db.docs["units/U/current/engine"]["state"], "charging")
        self.assertIn("engine.auto_charge", db.event_types())

    def test_runs_without_a_charge_reading(self):
        db = FakeDb("idle", soc=None)
        eng, calls = _fake_engine(db, ["running"])
        self._run(db, eng)
        self.assertEqual((calls["start"], calls["charge"]), (1, 1))
        self.assertIn("unknown", db.events[0]["message"])

    def test_cold_start_recranks(self):
        db = FakeDb("idle")
        eng, calls = _fake_engine(db, ["failed_no_catch", "running"])
        sup = sup_mod.EngineSupervisor(db, "U")
        sup._stop_event.wait = lambda _t: False  # skip the real delay
        self._run(db, eng, sup)
        self.assertEqual((calls["start"], calls["charge"]), (2, 1))
        # The gap between cranks reads as a start in progress, not a failure.
        self.assertEqual(
            calls["published"],
            [("starting", {"phase": "crank_retry_wait", "crankAttempt": 2, "crankAttempts": 5})],
        )

    def test_winter_start_catches_on_fifth_crank(self):
        db = FakeDb("idle")
        eng, calls = _fake_engine(db, ["failed_no_catch"] * 4 + ["running"])
        sup = sup_mod.EngineSupervisor(db, "U")
        gaps = []
        sup._stop_event.wait = lambda t: gaps.append(t) or False
        self._run(db, eng, sup)
        self.assertEqual((calls["start"], calls["charge"]), (5, 1))
        self.assertEqual(gaps, [5.0, 5.0, 5.0, 5.0])
        self.assertNotIn("engine.auto_start_no_catch", db.event_types())

    def test_old_stored_retry_keys_are_ignored(self):
        db = FakeDb("idle")
        db.docs["units/U/config/engine"] = {
            "supervisor": {"crankRetryMax": 2, "crankRetryDelaySec": 10},
        }
        eng, calls = _fake_engine(db, ["failed_no_catch"] * 4 + ["running"])
        sup = sup_mod.EngineSupervisor(db, "U")
        gaps = []
        sup._stop_event.wait = lambda t: gaps.append(t) or False
        self._run(db, eng, sup)
        self.assertEqual(calls["start"], 5)
        self.assertEqual(gaps, [5.0] * 4)

    def test_never_catches_raises(self):
        db = FakeDb("idle")
        eng, calls = _fake_engine(db, ["failed_no_catch"])
        sup = sup_mod.EngineSupervisor(db, "U")
        sup._stop_event.wait = lambda _t: False
        with self.assertRaises(RuntimeError):
            self._run(db, eng, sup)
        self.assertEqual(calls["start"], 5)  # crankAttempts
        self.assertEqual(calls["charge"], 0)
        # Only the final miss is left showing as a failure.
        self.assertEqual(db.docs["units/U/current/engine"]["state"], "failed_no_catch")
        self.assertEqual(db.event_types().count("engine.auto_start_no_catch"), 1)

    def test_stop_during_retry_delay_cancels_recrank(self):
        db = FakeDb("idle")
        eng, calls = _fake_engine(db, ["failed_no_catch", "running"])
        sup = sup_mod.EngineSupervisor(db, "U")

        def wait_then_someone_stops(_t):
            db.set_state("idle")  # what engine.stop publishes
            return False

        sup._stop_event.wait = wait_then_someone_stops
        with self.assertRaises(RuntimeError):
            self._run(db, eng, sup)
        self.assertEqual((calls["start"], calls["charge"]), (1, 0))
        self.assertIn("engine.auto_start_retry_cancelled", db.event_types())

    def test_already_running_just_charges(self):
        db = FakeDb("running")
        eng, calls = _fake_engine(db, ["running"])
        self._run(db, eng)
        self.assertEqual(calls, {"start": 0, "charge": 1})

    def test_already_charging_is_a_noop(self):
        db = FakeDb("charging")
        eng, calls = _fake_engine(db, ["running"])
        self._run(db, eng)
        self.assertEqual(calls, {"start": 0, "charge": 0})

    def test_busy_states_refuse(self):
        for state in ("starting", "cranking", "stopping"):
            db = FakeDb(state)
            eng, calls = _fake_engine(db, ["running"])
            with self.assertRaises(RuntimeError):
                self._run(db, eng)
            self.assertEqual(calls, {"start": 0, "charge": 0})

    def test_second_run_while_first_in_progress_refuses(self):
        db = FakeDb("idle")
        eng, _ = _fake_engine(db, ["running"])
        sup = sup_mod.EngineSupervisor(db, "U")
        sup._run_lock.acquire()
        try:
            with self.assertRaises(RuntimeError):
                self._run(db, eng, sup)
        finally:
            sup._run_lock.release()

    def test_handler_uses_live_supervisor(self):
        db = FakeDb("idle")
        eng, calls = _fake_engine(db, ["running"])
        live = sup_mod.EngineSupervisor(db, "U")
        with mock.patch.object(sup_mod, "_supervisor", live), \
             mock.patch.dict(sys.modules, {"engine": eng}):
            sup_mod.handle_engine_run(db, "U", {})
        self.assertEqual((calls["start"], calls["charge"]), (1, 1))
        self.assertIsNotNone(live._auto_start_at)


class _Telemetry:
    """Drives one supervisor tick with a chosen state and charge level."""

    @staticmethod
    def tick(soc, hour_irrelevant=True):
        db = FakeDb("idle", soc=soc)
        # Stored config from an older unit: quiet hours covering the whole day.
        db.docs["units/U/config/charge"] = {
            "enabled": True,
            "quietHours": {"start": "00:00", "end": "23:59"},
            "allowQuietOverride": False,
        }
        db.docs["units/U/config/engine"] = {"supervisor": {"respectQuietHours": True}}
        eng, calls = _fake_engine(db, ["running"])
        sup = sup_mod.EngineSupervisor(db, "U")
        sup._pre_wake_lcd = lambda: None
        with mock.patch.dict(sys.modules, {"engine": eng}):
            sup._tick(sup._load_supervisor_config())
        return calls


class NoQuietHours(unittest.TestCase):
    def test_low_battery_starts_despite_stored_quiet_hours(self):
        calls = _Telemetry.tick(soc=20)
        self.assertEqual((calls["start"], calls["charge"]), (1, 1))

    def test_healthy_battery_does_not_start(self):
        calls = _Telemetry.tick(soc=70)
        self.assertEqual((calls["start"], calls["charge"]), (0, 0))


if __name__ == "__main__":
    unittest.main()
