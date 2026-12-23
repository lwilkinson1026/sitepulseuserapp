"""Tests for speedtest.py against a local HTTP server. Run: python3 pi/test_speedtest.py"""
import os
import sys
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import speedtest  # noqa: E402

RATE = {"status": 200}


class H(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *a):
        pass

    def do_GET(self):
        self.send_response(RATE["status"])
        n = 3_000_000
        self.send_header("Content-Length", str(n if RATE["status"] == 200 else 0))
        self.end_headers()
        if RATE["status"] != 200:
            return
        try:
            for _ in range(n // 50_000):
                self.wfile.write(bytes(50_000))
                time.sleep(0.01)          # ~5 MB/s per stream
        except OSError:
            pass

    def do_POST(self):
        left = int(self.headers["Content-Length"])
        try:
            while left > 0:
                got = self.rfile.read(min(65536, left))
                if not got:
                    return
                left -= len(got)
                time.sleep(0.005)
        except OSError:
            return
        self.send_response(200)
        self.send_header("Content-Length", "0")
        self.end_headers()


class Tests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.srv = ThreadingHTTPServer(("127.0.0.1", 0), H)
        threading.Thread(target=cls.srv.serve_forever, daemon=True).start()
        base = f"http://127.0.0.1:{cls.srv.server_address[1]}"
        speedtest.DOWN_URL, speedtest.UP_URL = base + "/down?bytes=1", base + "/up"
        speedtest.DOWN_S, speedtest.UP_S, speedtest.WARMUP_S = 1.6, 1.4, 0.4
        speedtest.UP_BODY_BYTES = 400_000

    @classmethod
    def tearDownClass(cls):
        cls.srv.shutdown()

    def setUp(self):
        RATE["status"] = 200
        speedtest._last_finished = float("-inf")

    def test_measures_both_directions_and_stops_on_time(self):
        t0 = time.monotonic()
        r = speedtest.run_test()
        self.assertLess(time.monotonic() - t0, 6)
        # 4 streams at ~5 MB/s each is ~160 Mbps; allow wide slack for a busy box.
        self.assertGreater(r["downMbps"], 20)
        self.assertLess(r["downMbps"], 400)
        self.assertGreater(r["upMbps"], 1)
        self.assertGreater(r["bytesDown"], 0)
        self.assertGreater(r["bytesUp"], 0)

    def test_byte_cap_stops_early(self):
        old = speedtest.DOWN_CAP_BYTES
        speedtest.DOWN_CAP_BYTES = 500_000
        try:
            m = speedtest._measure(speedtest._down_stream, 5.0, speedtest.DOWN_CAP_BYTES)
        finally:
            speedtest.DOWN_CAP_BYTES = old
        self.assertLess(m.total, 1_500_000)
        self.assertLess(time.monotonic() - m.start, 3)

    def test_server_refusal_is_reported(self):
        RATE["status"] = 403
        m = speedtest._measure(speedtest._down_stream, 1.0, 10**9)
        self.assertIsNone(m.mbps())
        self.assertIn("download HTTP 403", m.errors)

    def test_handler_publishes_states_and_rate_limits(self):
        writes = []

        class Ref:
            def set(self, d, merge=False):
                writes.append(d["state"])

        class Db:
            def document(self, path):
                assert path == "units/U1/current/speedtest"
                return Ref()

        import types
        fa = types.ModuleType("firebase_admin")
        fa.firestore = types.SimpleNamespace(SERVER_TIMESTAMP="ts")
        sys.modules.setdefault("firebase_admin", fa)
        speedtest.handle_speedtest(Db(), "U1", {})
        self.assertEqual(writes, ["running", "done"])
        with self.assertRaises(RuntimeError):
            speedtest.handle_speedtest(Db(), "U1", {})   # too soon
        self.assertEqual(writes, ["running", "done"])


if __name__ == "__main__":
    unittest.main()
