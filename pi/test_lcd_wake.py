"""Offline tests for LCD wake and for stale fields in current/engine.

Run: python3 pi/test_lcd_wake.py
The button is simulated as the toggle it really is; no GPIO or Firestore.
"""
import os
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import buttons  # noqa: E402
import engine  # noqa: E402
import lcd_state  # noqa: E402


class Panel:
    """Simulated clock, toggle button and publisher."""

    def __init__(self, lit, dead_presses=0, reporting=True):
        self.now = 1_000_000.0
        self.lit, self.dead, self.reporting = lit, dead_presses, reporting
        self.presses = 0
        self.report()

    def report(self):
        if self.reporting:
            lcd_state.write(self.lit)

    def sleep(self, s):
        self.now += s
        self.report()

    def press(self, name, hold):
        self.presses += 1
        self.now += hold
        if self.dead:
            self.dead -= 1
        else:
            self.lit = not self.lit
        buttons._last_press[name] = {"releasedAt": self.now}
        return hold


class LcdWake(unittest.TestCase):
    def setUp(self):
        d = tempfile.TemporaryDirectory()
        self.addCleanup(d.cleanup)
        for p in (
            mock.patch.object(lcd_state, "LCD_STATE_FILE", os.path.join(d.name, "s")),
            mock.patch.object(lcd_state, "_last_written", None),
            mock.patch.object(buttons, "_mirror", lambda *a: None),
            mock.patch.object(buttons.burst, "request", lambda *a: None),
            mock.patch.dict(buttons._last_press, {}, clear=True),
        ):
            p.start()
            self.addCleanup(p.stop)

    def panel(self, **kw):
        clock = mock.Mock()
        for mod in (buttons, lcd_state):
            p = mock.patch.object(mod, "time", clock)
            p.start()
            self.addCleanup(p.stop)
        clock.time = clock.monotonic = lambda: panel.now if panel else 1_000_000.0
        panel = None
        panel = Panel(**kw)
        clock.sleep = panel.sleep
        p = mock.patch.object(buttons, "_press", panel.press)
        p.start()
        self.addCleanup(p.stop)
        return panel

    def test_dark_panel_lights_on_first_press(self):
        p = self.panel(lit=False)
        self.assertEqual(buttons.wake_lcd_verified(None, "U", 0.4), "lit")
        self.assertEqual((p.presses, p.lit), (1, True))

    def test_lit_panel_is_left_alone(self):
        p = self.panel(lit=True)
        self.assertEqual(buttons.wake_lcd_verified(None, "U", 0.4), "already_lit")
        self.assertEqual(buttons.wake_lcd(None, "U", 0.4), "already_lit")
        self.assertEqual((p.presses, p.lit), (0, True))

    def test_retries_a_press_that_did_not_register(self):
        p = self.panel(lit=False, dead_presses=2)
        self.assertEqual(buttons.wake_lcd_verified(None, "U", 0.4), "lit")
        self.assertEqual((p.presses, p.lit), (3, True))

    def test_gives_up_loudly(self):
        p = self.panel(lit=False, dead_presses=99)
        with self.assertRaisesRegex(RuntimeError, "still dark after 3"):
            buttons.wake_lcd_verified(None, "U", 0.4)
        self.assertEqual(p.presses, 3)
        self.assertFalse(buttons._wake_lock.locked())

    def test_publisher_not_reporting_presses_once(self):
        p = self.panel(lit=False, reporting=False)
        self.assertEqual(buttons.wake_lcd_verified(None, "U", 0.4), "unverified")
        self.assertEqual(p.presses, 1)
        self.assertEqual(buttons.wake_lcd(None, "U", 0.4), "pressed")

    def test_background_wake_waits_for_a_reading_after_its_press(self):
        p = self.panel(lit=False)
        self.assertEqual(buttons.wake_lcd(None, "U", 0.4), "pressed")
        self.assertEqual(buttons.wake_lcd(None, "U", 0.4), "skipped")
        p.sleep(2)
        self.assertEqual(buttons.wake_lcd(None, "U", 0.4), "already_lit")
        self.assertEqual(p.presses, 1)

    def test_old_or_future_readings_are_unknown(self):
        p = self.panel(lit=True)
        p.reporting = False
        p.now += lcd_state.MAX_AGE_S + 1
        self.assertIsNone(lcd_state.read())
        p.now = 1_000_000.0 - 5
        self.assertIsNone(lcd_state.read())

    def vote(self, bits, t0=100.0, step=0.15):
        v, out = lcd_state.Voter(), None
        for i, bit in enumerate(bits):
            out = v.add(bit, t0 + i * step)
        return out

    def test_noisy_samples_do_not_decide(self):
        self.assertEqual(self.vote([1, 0, 1, 1, 1]), (100.0, True))
        self.assertEqual(self.vote([0, 0, 1, 0, 0]), (100.0, False))
        # Two bad samples among good ones must not read dark.
        self.assertIsNone(self.vote([1, 1, 1, 0, 0]))
        self.assertIsNone(self.vote([0, 0, 0, 0]))  # too few

    def test_verdict_is_stamped_with_its_oldest_sample(self):
        v = lcd_state.Voter()
        for i in range(5):
            v.add(0, 100.0 + i * 0.15)
        # After a closed sampling window, old samples no longer vote.
        for i in range(4):
            self.assertIsNone(v.add(1, 112.0 + i * 0.15))
        self.assertEqual(v.add(1, 112.6), (112.0, True))

    def test_press_waits_for_readings_captured_after_the_last_one(self):
        """UNIT-004 2026-12-16: supervisor pressed, then a command 2 s later
        acted on readings from before that press and pressed again."""
        p = self.panel(lit=False)
        self.assertEqual(buttons.wake_lcd(None, "U", 0.4), "pressed")
        p.reporting = False                       # publisher is behind:
        lcd_state.write(False, at=p.now - 0.5)    # still describing the past
        calls = []

        def sleep(s):
            p.now += s
            calls.append(s)
            if len(calls) == 15:
                p.reporting = True
                p.report()
        buttons.time.sleep = sleep
        self.assertEqual(buttons.wake_lcd_verified(None, "U", 0.4), "already_lit")
        self.assertEqual((p.presses, p.lit), (1, True))


class EngineStateFields(unittest.TestCase):
    """Replays publishes against a dict that merges the way Firestore does."""

    def setUp(self):
        self.doc = {"reason": "disabled"}
        db = mock.MagicMock()

        def set_(payload, merge=False):
            for k, v in payload.items():
                if v is engine.firestore.DELETE_FIELD:
                    self.doc.pop(k, None)
                else:
                    self.doc[k] = v
        db.document.return_value.set.side_effect = set_
        self.db = db
        p = mock.patch.object(engine, "_emit_engine_edge_event", lambda *a: None)
        p.start()
        self.addCleanup(p.stop)

    def pub(self, *a, **kw):
        engine._publish_state(self.db, "U", *a, **kw)

    def test_charge_does_not_inherit_the_start(self):
        self.pub("failed_error", {"error": "Error Code 105", "phase": "cranking"})
        self.assertEqual(self.doc["error"], "Error Code 105")
        self.pub("starting", {"phase": "spark_on"}, new_action=True)
        self.assertNotIn("error", self.doc)
        self.pub("running", {"phase": "complete", "durationSec": 0.678})
        self.pub("charging", {"phase": "charging"}, new_action=True)
        self.assertEqual(self.doc["phase"], "charging")
        self.assertNotIn("durationSec", self.doc)
        self.assertEqual(self.doc["reason"], "disabled")  # scheduler's key


if __name__ == "__main__":
    unittest.main()
