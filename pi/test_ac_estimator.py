"""Tests for ac_estimator. Run: python3 pi/test_ac_estimator.py"""
import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
_tmp = tempfile.mkdtemp()
os.environ["SITEPULSE_BURST_FILE"] = os.path.join(_tmp, ".wake_burst")

import ac_estimator  # noqa: E402
from ac_estimator import AcEstimator  # noqa: E402


def feed(est, t, seq, lcd=False, press_at=None, step=3.0):
    out = None
    for w in seq:
        out = est.observe(w, lcd, now=t, press_at=press_at)
        t += step
    return out, t


class Tests(unittest.TestCase):
    def new(self):
        return AcEstimator(state_file=None)

    def test_no_baseline_passes_lcd_flag_through(self):
        est = self.new()
        out, _ = feed(est, 1000, [6, 6, 60, 60, 60], lcd=False)
        self.assertEqual((out["ac_on"], out["ac_on_source"]), (False, "lcd"))
        out, _ = feed(est, 2000, [6], lcd=True)
        self.assertEqual((out["ac_on"], out["ac_on_source"]), (True, "lcd"))
        self.assertIsNone(out["ac_watts"])

    def test_dark_panel_with_no_knowledge_is_unknown(self):
        out = self.new().observe(None, None, now=1000)
        self.assertEqual((out["ac_on"], out["ac_on_source"]), (None, "none"))

    def test_press_step_up_means_on_and_learns_baseline(self):
        est = self.new()
        _, t = feed(est, 1000, [6, 7, 6], lcd=False)
        press = t - 1
        out, t = feed(est, t, [15, 24, 25, 24], lcd=False, press_at=press)
        self.assertEqual((out["ac_on"], out["ac_on_source"]), (True, "watts"))
        self.assertAlmostEqual(est.baseline, 6, delta=1)
        self.assertEqual(out["ac_watts"], 18)

    def test_press_step_down_means_off_even_if_lcd_says_on(self):
        est = self.new()
        _, t = feed(est, 1000, [40, 41, 40], lcd=True)
        press = t - 1
        out, _ = feed(est, t, [20, 7, 6, 6], lcd=True, press_at=press)
        self.assertEqual((out["ac_on"], out["ac_on_source"]), (False, "watts"))
        self.assertEqual(out["ac_watts"], 0)

    def test_press_without_visible_step_changes_nothing(self):
        est = self.new()
        _, t = feed(est, 1000, [6, 6, 6], lcd=False)
        out, _ = feed(est, t, [6, 7, 6, 6], lcd=False, press_at=t - 1)
        self.assertEqual(out["ac_on_source"], "lcd")
        self.assertIsNone(est.baseline)

    def test_press_with_dark_panel_before_learns_nothing(self):
        est = self.new()
        out, _ = feed(est, 1000, [30, 30, 30], lcd=True, press_at=999)
        self.assertEqual(out["ac_on_source"], "lcd")

    def test_old_press_seen_after_restart_is_ignored(self):
        est = self.new()
        out, _ = feed(est, 5000, [6, 6, 30, 30, 30], lcd=False, press_at=1000)
        self.assertIsNone(est.baseline)
        self.assertEqual(out["ac_on_source"], "lcd")

    def _learned_off(self):
        est = self.new()
        _, t = feed(est, 1000, [30, 30, 30])
        press = t - 1
        _, t = feed(est, t, [6, 6, 6, 6], press_at=press)
        self.assertIs(est.on, False)
        return est, t, press

    def test_manual_switch_on_is_caught_by_the_level(self):
        est, t, press = self._learned_off()
        out, t = feed(est, t, [14, 15], press_at=press)
        self.assertFalse(out["ac_on"])          # not yet: needs 3 in a row
        out, t = feed(est, t, [15], press_at=press)
        self.assertTrue(out["ac_on"])
        out, t = feed(est, t, [6, 6, 6], press_at=press)
        self.assertFalse(out["ac_on"])

    def test_small_wobble_does_not_flip(self):
        est, t, press = self._learned_off()
        out, _ = feed(est, t, [8, 7, 9, 6, 8, 9, 7], press_at=press)
        self.assertFalse(out["ac_on"])

    def test_held_while_dark(self):
        est = self.new()
        _, t = feed(est, 1000, [6, 6, 6])
        press = t - 1
        _, t = feed(est, t, [30, 30, 30], press_at=press)
        out = est.observe(None, None, now=t + 900, press_at=press)
        self.assertEqual((out["ac_on"], out["ac_on_source"]), (True, "held"))
        self.assertIsNone(out["ac_watts"])

    def test_baseline_drops_if_learned_too_high(self):
        est, t, press = self._learned_off()
        est.baseline = 40.0
        feed(est, t, [6, 6, 6], press_at=press)
        self.assertLess(est.baseline, 10)

    def test_state_survives_restart(self):
        path = os.path.join(_tmp, "state.json")
        est = AcEstimator(state_file=path)
        _, t = feed(est, 1000, [6, 6, 6])
        feed(est, t, [30, 30, 30], press_at=t - 1)
        again = AcEstimator(state_file=path)
        self.assertIs(again.on, True)
        self.assertAlmostEqual(again.baseline, 6, delta=1)

    def test_press_file_round_trip(self):
        self.assertIsNone(ac_estimator.read_press())
        ac_estimator.note_press(1234.5)
        self.assertEqual(ac_estimator.read_press(), 1234.5)


if __name__ == "__main__":
    unittest.main()
