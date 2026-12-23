"""Tests for starlink.py. Run: python3 pi/test_starlink.py"""
import base64
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import starlink  # noqa: E402

# A real get_status reply from UNIT-004's dish (Starlink Mini), 2026-12-23.
REAL = base64.b64decode(
    "AAAAAkkYLaJ9wwQKpAEKHHV0NDE1ODg0MWYtYzgwMTY0MDItNTllMjY5ZTQSEW1pbmkxX3BhbmRhX3Byb2QxGhQyMDI2LjEyLjAxLm1yOTI1MjUuMiICVVMogJ/+////////AUCZAmC09pbZBnpDMGNmNTA5MDctYWI5Zi00NTU1LTg2NDAtMjllMmVlMmIyOWQ0LnVzZXJfbWluaTFfcGFuZGFfcHJvZDEucmVsZWFzZRIECJ2/EdU+YU/WTuI+GQ12TKM9JWDMikg9/////00XFK05UJo1WAHqPgD9PuFBs0eFP54lyEeNP4mtiEGdP9/9+UGlPyYErUK6PwYIARANKALAP+gHyD8C0D8B2j8KEAEYASABKAEwAeA/Aeg/Afg/AoBAAYhAAZJABwgBFQAAgD+aQCIIAh1ZMSRAJd/9+UEtJgStQjACPVc2jj5FpPaHPE30jn1CokAUCCEQIBghIC0oOzAsOCFAMkgVUDy4QP///////////wGCQR9Sb3V0ZXItMDEwMDAwMDAwMDAwMDAwMDAxNTBFRUJDikEGOgBCAEoAmkEAoEEBqEEBwkEAykEUDaO3zjsVdog6Px2kKC8/JfUu9DzSQS8KH1JvdXRlci0wMTAwMDAwMDAwMDAwMDAwMDE1MEVFQkMSDAgBENCzoeOvl/35GNhBAehBAY1CH4UrP5pCBBIAGgCCfTxIA1gBYKwCaIQHyD4BiH0ByLsBAYj6AQHIuAIBiPcCAci1AwGI9AMByLIEAYjxBAHIrwUBiO4FAcisBgGAAAAAEGdycGMtc3RhdHVzOiAwDQo="
)


class Decode(unittest.TestCase):
    def test_real_reply(self):
        st = starlink.decode_status(REAL)
        self.assertAlmostEqual(st["latency_ms"], 17.08, places=1)
        self.assertEqual(st["drop_rate"], 0.0)            # absent on the wire
        self.assertAlmostEqual(st["down_bps"], 91779.8, delta=1)
        self.assertAlmostEqual(st["up_bps"], 102475.2, delta=1)
        self.assertAlmostEqual(st["time_obstructed"], 0.00033, places=5)
        self.assertAlmostEqual(st["sky_blocked"], 0.0797, places=3)
        self.assertEqual(st["uptime_s"], 286621)
        self.assertEqual(st["alerts"], 0)
        self.assertEqual(st["hardware"], "mini1_panda_prod1")
        self.assertEqual(st["software"], "2026.12.01.mr92525.2")

    def test_garbage_is_none_not_a_crash(self):
        for body in (b"", b"\x00\x00", b"<html>nope</html>", b"\x00\x00\x00\x00\x02\xff\xff",
                     b"\x80\x00\x00\x00\x10grpc-status: 2\r\n", REAL[:200]):
            self.assertIsNone(starlink.decode_status(body))

    def test_out_of_range_value_is_dropped(self):
        st = dict(starlink.decode_status(REAL))
        fields = {starlink.F_LATENCY_MS: [("f", 1e9)]}
        self.assertIsNone(starlink._num(fields, starlink.F_LATENCY_MS, 0, 5000))
        self.assertIsNone(starlink._num({1: [("f", float("nan"))]}, 1, 0, 1))
        self.assertIsNotNone(st["latency_ms"])


class Poller(unittest.TestCase):
    def test_publishes_averages_then_goes_stale(self):
        replies = iter([
            {**starlink.decode_status(REAL), "latency_ms": 20.0, "drop_rate": 0.0},
            {**starlink.decode_status(REAL), "latency_ms": 40.0, "drop_rate": 0.3},
            {**starlink.decode_status(REAL), "latency_ms": 30.0, "drop_rate": 0.0},
        ])
        p = starlink.StarlinkPoller(fetcher=lambda: next(replies))
        for t in (0, 20, 40):
            p.poll_once(now=t)
        s = p.snapshot(now=45)
        self.assertTrue(s["starlink_ok"])
        self.assertEqual(s["starlink_latency_ms"], 30)
        self.assertAlmostEqual(s["starlink_drop_rate"], 0.1, places=3)
        self.assertEqual(s["starlink_down_bps"], 91780)
        s = p.snapshot(now=40 + starlink.STALE_S + 1)
        self.assertFalse(s["starlink_ok"])
        self.assertIsNone(s["starlink_latency_ms"])

    def test_unreachable_dish_never_raises(self):
        def boom():
            raise OSError("no route to host")
        p = starlink.StarlinkPoller(fetcher=boom)
        p.poll_once(now=0)
        p.poll_once(now=20)
        self.assertFalse(p.snapshot(now=21)["starlink_ok"])


if __name__ == "__main__":
    unittest.main()
