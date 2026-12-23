"""Starlink dish status for telemetry.

The dish answers status requests from anything on its LAN at 192.168.100.1,
with no login. Port 9200 is gRPC; port 9201 is the same service as gRPC-web,
which is plain HTTP/1.1, so it can be read with the standard library and
nothing has to be installed on the Pi.

The reply is protobuf. Rather than ship the dish's schema, this decodes the
wire format directly and picks out a handful of fields by number. The numbers
below were checked against a real reply from UNIT-004's dish (Starlink Mini,
firmware 2026.12.01) on 2026-12-23. SpaceX does move fields between firmware
releases, so every value is range-checked and published as None when it is
missing or implausible, and the first good reply after start-up is logged.

What "speed" means here: starlink_down_bps / starlink_up_bps are the traffic
flowing right now, not what the link could carry. An idle unit reads a few
tens of kbps on a perfect connection. Link quality is latency, drop rate and
obstruction; a real speed test would have to push data through the plan.

A background thread polls; snapshot() just returns the latest values, so a
slow or absent dish can never hold up a telemetry publish. Nothing here
writes to Firestore: the fields ride along in the existing snapshot write.
"""

from __future__ import annotations

import math
import os
import statistics
import struct
import threading
import time
import urllib.request
from collections import deque
from typing import Any, Deque, Dict, List, Optional, Tuple

ENABLED = os.environ.get("SITEPULSE_STARLINK", "1") != "0"
DISH_URL = os.environ.get(
    "SITEPULSE_STARLINK_URL",
    "http://192.168.100.1:9201/SpaceX.API.Device.Device/Handle",
)
POLL_S = float(os.environ.get("SITEPULSE_STARLINK_POLL_S", "20"))
TIMEOUT_S = 4.0
# Latency and drop rate are averaged over this many polls (5 min at 20 s).
WINDOW = 15
# Values older than this are not published.
STALE_S = 90.0

# Request{get_status{}} (field 1004, empty) inside a gRPC-web frame.
_REQUEST = b"\x00\x00\x00\x00\x03\xe2\x3e\x00"

# Response.dish_get_status and the fields read from it.
F_DISH_STATUS = 2004
F_DEVICE_INFO, F_DEVICE_STATE = 1, 2
F_HARDWARE, F_SOFTWARE = 2, 3            # in device_info
F_UPTIME_S = 1                           # in device_state
F_DROP_RATE = 1003                       # 0..1; omitted on the wire when 0
F_OBSTRUCTION = 1004
F_SKY_BLOCKED, F_TIME_OBSTRUCTED = 1, 9  # in obstruction stats, both 0..1
F_ALERTS = 1005                          # one bool per active alert
F_DOWN_BPS, F_UP_BPS, F_LATENCY_MS = 1007, 1008, 1009

Fields = Dict[int, List[Tuple[str, Any]]]


# ── protobuf wire format ───────────────────────────────────────────────────

def _varint(b: bytes, i: int) -> Tuple[int, int]:
    v = s = 0
    while True:
        c = b[i]
        i += 1
        v |= (c & 0x7F) << s
        s += 7
        if c < 0x80:
            return v, i
        if s > 70:
            raise ValueError("varint too long")


def parse(b: bytes) -> Fields:
    """One level of a protobuf message: {field: [(kind, value), ...]} with
    kind 'v' (varint), 'f' (float32), 'd' (float64) or 'b' (bytes)."""
    out: Fields = {}
    i = 0
    while i < len(b):
        tag, i = _varint(b, i)
        f, w = tag >> 3, tag & 7
        if w == 0:
            v, i = _varint(b, i)
            item: Tuple[str, Any] = ("v", v)
        elif w == 5:
            item = ("f", struct.unpack_from("<f", b, i)[0])
            i += 4
        elif w == 1:
            item = ("d", struct.unpack_from("<d", b, i)[0])
            i += 8
        elif w == 2:
            n, i = _varint(b, i)
            if i + n > len(b):
                raise ValueError("truncated field")
            item = ("b", b[i:i + n])
            i += n
        else:
            raise ValueError(f"unsupported wire type {w}")
        out.setdefault(f, []).append(item)
    return out


def _sub(fields: Fields, n: int) -> Fields:
    for kind, v in fields.get(n, []):
        if kind == "b":
            try:
                return parse(v)
            except (ValueError, IndexError, struct.error):
                return {}
    return {}


def _num(fields: Fields, n: int, lo: float, hi: float, default: Optional[float] = None) -> Optional[float]:
    """A numeric field if present and within [lo, hi]; `default` when absent
    (protobuf leaves zeros off the wire); None when out of range."""
    items = [v for kind, v in fields.get(n, []) if kind in ("v", "f", "d")]
    if not items:
        return default
    v = float(items[-1])
    if math.isnan(v) or not (lo <= v <= hi):
        return None
    return v


def _text(fields: Fields, n: int) -> Optional[str]:
    for kind, v in fields.get(n, []):
        if kind == "b":
            try:
                s = v.decode("utf-8")
            except UnicodeDecodeError:
                return None
            return s if s.isprintable() and len(s) <= 80 else None
    return None


def decode_status(body: bytes) -> Optional[Dict[str, Any]]:
    """Decode a gRPC-web reply to a status dict, or None if it is not one."""
    if len(body) < 5 or body[0] != 0:
        return None
    n = struct.unpack(">I", body[1:5])[0]
    if 5 + n > len(body):
        return None
    try:
        st = _sub(parse(body[5:5 + n]), F_DISH_STATUS)
    except (ValueError, IndexError, struct.error):
        return None
    if not st:
        return None
    info = _sub(st, F_DEVICE_INFO)
    obstruction = _sub(st, F_OBSTRUCTION)
    alerts = _sub(st, F_ALERTS)
    return {
        "latency_ms": _num(st, F_LATENCY_MS, 0, 5000),
        "drop_rate": _num(st, F_DROP_RATE, 0, 1, default=0.0),
        "down_bps": _num(st, F_DOWN_BPS, 0, 2e9),
        "up_bps": _num(st, F_UP_BPS, 0, 2e9),
        "time_obstructed": _num(obstruction, F_TIME_OBSTRUCTED, 0, 1, default=0.0),
        "sky_blocked": _num(obstruction, F_SKY_BLOCKED, 0, 1, default=0.0),
        "uptime_s": _num(_sub(st, F_DEVICE_STATE), F_UPTIME_S, 0, 4e9),
        "alerts": sum(1 for items in alerts.values() for kind, v in items if kind == "v" and v),
        "hardware": _text(info, F_HARDWARE),
        "software": _text(info, F_SOFTWARE),
    }


def fetch(url: str = DISH_URL, timeout: float = TIMEOUT_S) -> Optional[Dict[str, Any]]:
    req = urllib.request.Request(
        url, data=_REQUEST, method="POST",
        headers={"Content-Type": "application/grpc-web+proto", "X-Grpc-Web": "1"},
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return decode_status(resp.read(65536))


# ── poller ─────────────────────────────────────────────────────────────────

class StarlinkPoller:
    def __init__(self, fetcher=fetch) -> None:
        self._fetch = fetcher
        self._lock = threading.Lock()
        self._latest: Optional[Dict[str, Any]] = None
        self._at = 0.0
        self._latency: Deque[float] = deque(maxlen=WINDOW)
        self._drops: Deque[float] = deque(maxlen=WINDOW)
        self._logged_ok = False
        self._logged_fail = False
        self._stop = threading.Event()
        self._thread: Optional[threading.Thread] = None

    def start(self) -> None:
        if self._thread is not None:
            return
        self._thread = threading.Thread(target=self._run, daemon=True, name="starlink-poll")
        self._thread.start()
        print(f"[starlink] polling {DISH_URL} every {POLL_S:g}s", flush=True)

    def stop(self) -> None:
        self._stop.set()

    def _run(self) -> None:
        while not self._stop.is_set():
            self.poll_once()
            if self._stop.wait(POLL_S):
                return

    def poll_once(self, now: Optional[float] = None) -> None:
        now = time.monotonic() if now is None else now
        try:
            st = self._fetch()
            err = None if st is not None else "reply was not a dish status"
        except Exception as e:  # network errors of every kind; never fatal
            st, err = None, repr(e)
        if st is None:
            if not self._logged_fail:
                print(f"[starlink] dish not readable: {err}", flush=True)
                self._logged_fail, self._logged_ok = True, False
            return
        with self._lock:
            self._latest, self._at = st, now
            if st["latency_ms"] is not None:
                self._latency.append(st["latency_ms"])
            if st["drop_rate"] is not None:
                self._drops.append(st["drop_rate"])
        if not self._logged_ok:
            print(
                f"[starlink] dish ok: {st['hardware']} {st['software']}  "
                f"latency={st['latency_ms']}ms  drop={st['drop_rate']}  "
                f"down={st['down_bps']}bps  up={st['up_bps']}bps  "
                f"obstructed={st['time_obstructed']}",
                flush=True,
            )
            self._logged_ok, self._logged_fail = True, False

    def snapshot(self, now: Optional[float] = None) -> Dict[str, Any]:
        """Fields for the telemetry snapshot. starlink_ok is False when the
        dish has not answered recently, and the readings are then None."""
        now = time.monotonic() if now is None else now
        with self._lock:
            st = self._latest
            fresh = st is not None and (now - self._at) <= STALE_S
            if not fresh:
                self._latency.clear()
                self._drops.clear()
                return {
                    "starlink_ok": False,
                    "starlink_latency_ms": None,
                    "starlink_drop_rate": None,
                    "starlink_down_bps": None,
                    "starlink_up_bps": None,
                    "starlink_obstructed": None,
                    "starlink_alerts": None,
                    "starlink_uptime_s": None,
                }
            lat = statistics.median(self._latency) if self._latency else None
            drop = sum(self._drops) / len(self._drops) if self._drops else None

            def r(v: Optional[float], nd: int = 0) -> Optional[float]:
                return None if v is None else (int(round(v)) if nd == 0 else round(v, nd))

            return {
                "starlink_ok": True,
                "starlink_latency_ms": r(lat),
                "starlink_drop_rate": r(drop, 4),
                "starlink_down_bps": r(st["down_bps"]),
                "starlink_up_bps": r(st["up_bps"]),
                "starlink_obstructed": r(st["time_obstructed"], 4),
                "starlink_alerts": st["alerts"],
                "starlink_uptime_s": r(st["uptime_s"]),
            }


if __name__ == "__main__":
    # python3 starlink.py  — one reading, printed. Safe to run beside the services.
    print(fetch())
