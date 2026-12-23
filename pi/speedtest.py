"""On-demand internet speed test, run from the Pi through the Starlink link.

Started by the `starlink.speedtest` command (the Starlink pill in the app).
The dish's own status only reports the traffic flowing right now, so the only
way to see what the link can carry is to push data through it. That costs
data on a metered plan, so a test runs only when a person asks for one, and
it is capped by both time and bytes.

How it measures
---------------
Several HTTPS streams at once (one stream understates a fast link) against
Cloudflare's public speed-test endpoints. Each direction runs for a fixed
time; the first second is warm-up and is not counted, so slow-start does not
drag the figure down. Result = bytes moved after warm-up / time after warm-up.

What it measures is the path from the Pi, so the Pi's own Ethernet or Wi-Fi
hop to the Starlink router is part of the number.

Standard library only. Result goes to units/{u}/current/speedtest.

    python3 speedtest.py        one test printed to the terminal, no Firestore
"""

from __future__ import annotations

import http.client
import os
import ssl
import threading
import time
from typing import Any, Dict, Optional
from urllib.parse import urlsplit

DOWN_URL = os.environ.get(
    "SITEPULSE_SPEEDTEST_DOWN_URL", "https://speed.cloudflare.com/__down?bytes=25000000"
)
UP_URL = os.environ.get("SITEPULSE_SPEEDTEST_UP_URL", "https://speed.cloudflare.com/__up")

STREAMS = 4
WARMUP_S = 1.0
DOWN_S = 5.0                 # including warm-up
UP_S = 4.0                   # including warm-up
DOWN_CAP_BYTES = 150_000_000 # stop early past this, whatever the clock says
UP_CAP_BYTES = 40_000_000
UP_BODY_BYTES = 8_000_000    # per upload request
CHUNK = 64 * 1024
CONNECT_TIMEOUT_S = 6.0
MIN_GAP_S = 60.0             # between tests, so a double tap is one test
USER_AGENT = "sitepulse-speedtest/1.0"

_run_lock = threading.Lock()
_last_finished = float("-inf")


class _Meter:
    """Byte counter shared by the streams of one direction."""

    def __init__(self, duration_s: float, cap_bytes: int) -> None:
        self.start = time.monotonic()
        self.deadline = self.start + duration_s
        self.cap = cap_bytes
        self.total = 0
        self.counted = 0          # bytes after warm-up
        self.errors: list[str] = []
        self._lock = threading.Lock()

    def add(self, n: int) -> None:
        now = time.monotonic()
        with self._lock:
            self.total += n
            if now - self.start >= WARMUP_S:
                self.counted += n

    def done(self) -> bool:
        return time.monotonic() >= self.deadline or self.total >= self.cap

    def mbps(self) -> Optional[float]:
        window = min(time.monotonic(), self.deadline) - self.start - WARMUP_S
        if window <= 0.2 or self.counted <= 0:
            return None
        return round(self.counted * 8 / window / 1e6, 1)


def _connect(url: str) -> tuple[http.client.HTTPConnection, str]:
    u = urlsplit(url)
    path = u.path + (f"?{u.query}" if u.query else "")
    if u.scheme == "https":
        conn: http.client.HTTPConnection = http.client.HTTPSConnection(
            u.netloc, timeout=CONNECT_TIMEOUT_S, context=ssl.create_default_context()
        )
    else:
        conn = http.client.HTTPConnection(u.netloc, timeout=CONNECT_TIMEOUT_S)
    return conn, path


def _down_stream(meter: _Meter) -> None:
    while not meter.done():
        conn = None
        try:
            conn, path = _connect(DOWN_URL)
            conn.request("GET", path, headers={"User-Agent": USER_AGENT})
            resp = conn.getresponse()
            if resp.status != 200:
                meter.errors.append(f"download HTTP {resp.status}")
                return
            while not meter.done():
                chunk = resp.read(CHUNK)
                if not chunk:
                    break
                meter.add(len(chunk))
        except Exception as e:
            meter.errors.append(f"download {e!r}")
            return
        finally:
            if conn is not None:
                conn.close()


def _up_stream(meter: _Meter) -> None:
    block = bytes(CHUNK)
    while not meter.done():
        conn = None
        try:
            conn, path = _connect(UP_URL)
            conn.putrequest("POST", path)
            conn.putheader("User-Agent", USER_AGENT)
            conn.putheader("Content-Type", "application/octet-stream")
            conn.putheader("Content-Length", str(UP_BODY_BYTES))
            conn.endheaders()
            sent = 0
            while sent < UP_BODY_BYTES and not meter.done():
                n = min(CHUNK, UP_BODY_BYTES - sent)
                conn.send(block[:n])
                sent += n
                meter.add(n)
            if sent >= UP_BODY_BYTES:
                resp = conn.getresponse()
                resp.read()
                if resp.status >= 400:
                    meter.errors.append(f"upload HTTP {resp.status}")
                    return
        except Exception as e:
            meter.errors.append(f"upload {e!r}")
            return
        finally:
            if conn is not None:
                conn.close()   # mid-body at the deadline: just hang up


def _measure(target, duration_s: float, cap_bytes: int) -> _Meter:
    meter = _Meter(duration_s, cap_bytes)
    threads = [threading.Thread(target=target, args=(meter,), daemon=True) for _ in range(STREAMS)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(timeout=duration_s + CONNECT_TIMEOUT_S + 2)
    return meter


def run_test() -> Dict[str, Any]:
    """One download + upload test. Raises RuntimeError if neither direction
    produced a figure."""
    down = _measure(_down_stream, DOWN_S, DOWN_CAP_BYTES)
    up = _measure(_up_stream, UP_S, UP_CAP_BYTES)
    result = {
        "downMbps": down.mbps(),
        "upMbps": up.mbps(),
        "bytesDown": down.total,
        "bytesUp": up.total,
    }
    if result["downMbps"] is None and result["upMbps"] is None:
        why = (down.errors + up.errors)[:1]
        raise RuntimeError("speed test got no data" + (f": {why[0]}" if why else ""))
    notes = sorted(set(down.errors + up.errors))
    if notes:
        result["notes"] = notes[:3]
    return result


def handle_speedtest(db: Any, unit_id: str, payload: Dict[str, Any]) -> None:
    """Command handler. Publishes running -> done/failed to current/speedtest;
    raising makes the listener ack the command as failed."""
    from firebase_admin import firestore  # lazy: keeps `python3 speedtest.py` dependency-free

    global _last_finished
    if not _run_lock.acquire(blocking=False):
        raise RuntimeError("a speed test is already running")
    ref = db.document(f"units/{unit_id}/current/speedtest")
    try:
        wait = MIN_GAP_S - (time.monotonic() - _last_finished)
        if wait > 0:
            raise RuntimeError(f"speed test ran moments ago; try again in {int(wait) + 1}s")
        ref.set({"state": "running", "startedAt": firestore.SERVER_TIMESTAMP})
        try:
            result = run_test()
        except Exception as e:
            ref.set({"state": "failed", "error": str(e)[:200],
                     "finishedAt": firestore.SERVER_TIMESTAMP}, merge=True)
            raise
        finally:
            _last_finished = time.monotonic()
        ref.set({"state": "done", **result, "finishedAt": firestore.SERVER_TIMESTAMP}, merge=True)
        print(
            f"[speedtest] down={result['downMbps']} Mbps  up={result['upMbps']} Mbps  "
            f"used={(result['bytesDown'] + result['bytesUp']) / 1e6:.0f} MB",
            flush=True,
        )
    finally:
        _run_lock.release()


if __name__ == "__main__":
    t0 = time.monotonic()
    print(run_test(), f"({time.monotonic() - t0:.1f}s)")
