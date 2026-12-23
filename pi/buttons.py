"""
GPIO button presser for the Predator's front panel.

Replaces the two PCA9685 "button" / "ac" servo arms with electrical presses.
Each channel is a Pi GPIO driving the LED side of a PC817 optocoupler through
330 Ω; the opto's phototransistor sits across the button's PCB pads
(collector → signal pad, emitter → ground), so lighting the LED is
electrically identical to a finger pressing the button. No moving parts, no
end-stop calibration, no servo channel map to get wrong.

Channels (BCM numbering, header pin in brackets):
  lcd   GPIO 24 (18)   Predator LCD wake button    env SITEPULSE_BTN_LCD_PIN
  ac    GPIO 16 (36)   Predator AC output toggle   env SITEPULSE_BTN_AC_PIN

The LCD button is a TOGGLE: pressing it while the panel is lit turns the panel
off (see lcd_state.py for the measurement). So wake_lcd() asks the publisher
what the panel is doing and presses only when it is dark, and the command path
then checks that it lit, retrying if it didn't.

A press is: drive high, hold, drive low. Hold time is clamped to
[0.05, 2.0] s exactly as the servo version was, so config/lcdWake and the
command payloads keep their meaning. Proven on UNIT-001 2026-09-15: a 0.4 s
press takes the panel from dark to awake within 3 s.

Exposed handlers (imported lazily by command_listener.py). Same names and
signatures as the servo version, so nothing upstream had to change:
    handle_lcd_wake(db, unit_id, payload)
    handle_ac_toggle(db, unit_id, payload)
    wake_lcd(db, unit_id, press_duration_s=None)
    press_ac(db, unit_id, press_duration_s=None)

Lifecycle:
    start_buttons(db, unit_id)          — boot: claim pins, park them released
    start_lcd_wake_loop(db, unit_id)    — boot: periodic LCD-wake presser
                                           (opt-in via config/lcdWake.enabled)
    release_all()                       — shutdown: release pins, never exit pressed

Hardware notes:
  - Raw lgpio on gpiochip0 (Pi 5, kernel >= 6.6), same as the I²C sniffer.
    A pin claim failure is a clear error here, not rpi-lgpio's
    read-before-claim quirk.
  - pi/bench_button_sim.py drives the same pins and cannot run while the
    listener holds them ('GPIO busy'). Stop the listener first.
  - The AC button has no read-back: each press flips the outlet and the Pi
    cannot tell which way. The LCD decoder's ac_active has not been seen to
    follow a press on UNIT-001, so the publisher also works the state out
    from the step in output watts around each press (ac_estimator.py) and
    publishes the result as ac_on.
"""

from __future__ import annotations

import os
import threading
import time
from typing import Any, Dict, Optional

from firebase_admin import firestore

import ac_estimator
import burst
import lcd_state


CHIP = 0
PRESS_MIN_S, PRESS_MAX_S = 0.05, 2.0

LCD_WAKE_DEFAULT_PRESS_S = 0.4   # quick tap; what the panel was proven with
AC_TOGGLE_DEFAULT_PRESS_S = 0.5  # a touch longer for the inverter button

CHANNELS: Dict[str, int] = {
    "lcd": int(os.environ.get("SITEPULSE_BTN_LCD_PIN", "24")),
    "ac":  int(os.environ.get("SITEPULSE_BTN_AC_PIN", "16")),
}

# LCD wake verification. After a press the panel lights within ~3 s.
LCD_WAKE_ATTEMPTS = 3
LCD_SETTLE_S      = 1.5   # ignore readings this soon after a press
LCD_READING_WAIT_S = 8.0  # two burst windows plus the settle time
LCD_FRESH_S       = 6.0   # command path: how recent a reading must be. A burst
                          # verdict spans up to ~4 s on UNIT-004 (2026-12-16)

# Periodic LCD-wake loop config. Lives in its own Firestore doc
# (config/lcdWake) so toggling the loop on/off is a one-field write.
LCD_WAKE_DEFAULT_CONFIG: Dict[str, Any] = {
    "enabled": False,
    "intervalSec": 600,          # 10 min — matches the Predator LCD sleep timer
    "pressDurationSec": LCD_WAKE_DEFAULT_PRESS_S,
}


# ─── hardware ──────────────────────────────────────────────────────────────

_lgpio: Any = None
_h: Optional[int] = None
_claimed: Dict[str, int] = {}
_lock = threading.Lock()          # serialises presses across threads
_stop = threading.Event()
_last_press: Dict[str, Dict[str, Any]] = {}
_wake_lock = threading.Lock()     # one LCD wake (check, press, verify) at a time


def _ensure_initialized() -> None:
    """Open the chip and claim every channel as an output parked low.
    Lazy so this module imports on a Mac without lgpio."""
    global _lgpio, _h
    if _h is not None:
        return
    import lgpio  # type: ignore[import-not-found]
    _lgpio = lgpio
    h = lgpio.gpiochip_open(CHIP)
    try:
        for name, pin in CHANNELS.items():
            rc = lgpio.gpio_claim_output(h, pin, 0)
            if rc < 0:
                raise RuntimeError(
                    f"buttons: claim GPIO{pin} ({name}) failed rc={rc} — "
                    f"is bench_button_sim.py or another process holding it?"
                )
            _claimed[name] = pin
    except Exception:
        for pin in _claimed.values():
            try:
                lgpio.gpio_free(h, pin)
            except Exception:
                pass
        _claimed.clear()
        lgpio.gpiochip_close(h)
        raise
    _h = h


def _press(name: str, hold_s: float) -> float:
    """Drive one channel high for hold_s, then low. Returns the actual hold.
    The release is in a finally so no exception can leave a button pressed."""
    _ensure_initialized()
    pin = _claimed[name]
    hold_s = max(PRESS_MIN_S, min(PRESS_MAX_S, float(hold_s)))
    with _lock:
        t0 = time.monotonic()
        _lgpio.gpio_write(_h, pin, 1)
        try:
            time.sleep(hold_s)
        finally:
            _lgpio.gpio_write(_h, pin, 0)
        held = time.monotonic() - t0
        _last_press[name] = {
            "holdSec": round(held, 3), "monotonic": t0, "releasedAt": time.time(),
        }
    return held


def _mirror(db: firestore.Client, unit_id: str, name: str, held_s: float) -> None:
    """Record the press in current/buttons for the app / debugging. One write
    per press; a failed write must not fail the press, so it only logs."""
    try:
        db.document(f"units/{unit_id}/current/buttons").set({
            name: {
                "pin": _claimed.get(name, CHANNELS[name]),
                "lastHoldSec": round(held_s, 3),
                "lastPressAt": firestore.SERVER_TIMESTAMP,
            },
            "updatedAt": firestore.SERVER_TIMESTAMP,
        }, merge=True)
    except Exception as e:
        print(f"[buttons] mirror failed: {e}", flush=True)


# ─── lifecycle ─────────────────────────────────────────────────────────────

def start_buttons(db: firestore.Client, unit_id: str) -> None:
    """Claim the pins at boot so a wiring conflict shows up in the log
    immediately rather than on the first press."""
    _ensure_initialized()
    try:
        db.document(f"units/{unit_id}/current/buttons").set({
            "pins": dict(_claimed),
            "updatedAt": firestore.SERVER_TIMESTAMP,
        }, merge=True)
    except Exception as e:
        print(f"[buttons] mirror failed: {e}", flush=True)
    print(
        "[buttons] started; " + ", ".join(f"{n} GPIO{p}" for n, p in _claimed.items()),
        flush=True,
    )


def release_all() -> None:
    """Stop the wake loop, drive every channel low, free the pins."""
    global _h
    _stop.set()
    t = _lcd_wake_thread
    if t is not None and t.is_alive():
        t.join(timeout=1.0)
    if _h is None:
        return
    with _lock:
        for pin in _claimed.values():
            try:
                _lgpio.gpio_write(_h, pin, 0)
                _lgpio.gpio_free(_h, pin)
            except Exception as e:
                print(f"[buttons] release GPIO{pin} failed: {e}", flush=True)
        _claimed.clear()
        try:
            _lgpio.gpiochip_close(_h)
        finally:
            _h = None


# ─── LCD wake ──────────────────────────────────────────────────────────────

def _load_lcd_wake_config(db: firestore.Client, unit_id: str) -> Dict[str, Any]:
    """Read config/lcdWake, falling back to defaults if missing/unreadable."""
    base = dict(LCD_WAKE_DEFAULT_CONFIG)
    try:
        snap = db.document(f"units/{unit_id}/config/lcdWake").get()
        if snap.exists:
            base.update(snap.to_dict() or {})
    except Exception as e:
        print(f"[buttons] lcdWake config read failed: {e}", flush=True)
    return base


def _settled_reading(max_age_s: float = lcd_state.MAX_AGE_S) -> Optional[bool]:
    """Panel lit / dark, or None when the latest reading is too old or was
    taken before the last press (either button lights the panel) settled."""
    reading = lcd_state.read()
    if reading is None:
        return None
    at, lit = reading
    if time.time() - at > max_age_s:
        return None
    released = max((p["releasedAt"] for p in _last_press.values()), default=0.0)
    return lit if at >= released + LCD_SETTLE_S else None


def _wait_for_panel(want_lit: bool) -> Optional[bool]:
    """Poll up to LCD_READING_WAIT_S. With want_lit, hold out for a lit reading
    and otherwise return the last one seen; without it, take the first."""
    deadline = time.monotonic() + LCD_READING_WAIT_S
    last: Optional[bool] = None
    while True:
        now_lit = _settled_reading(LCD_FRESH_S)
        if now_lit is not None:
            last = now_lit
            if now_lit or not want_lit:
                return now_lit
        if time.monotonic() >= deadline:
            return last
        time.sleep(0.2)


def _press_lcd(db: firestore.Client, unit_id: str, press_duration_s: Optional[float]) -> None:
    if press_duration_s is None:
        press_duration_s = float(
            _load_lcd_wake_config(db, unit_id).get("pressDurationSec", LCD_WAKE_DEFAULT_PRESS_S)
        )
    held = _press("lcd", press_duration_s)
    _mirror(db, unit_id, "lcd", held)


def wake_lcd(
    db: firestore.Client,
    unit_id: str,
    press_duration_s: Optional[float] = None,
) -> str:
    """Light the panel if it is dark: one press, unverified.

    For the unattended callers (periodic loop, engine supervisor), which come
    round again anyway. `press_duration_s` is clamped to [0.05, 2.0]; None
    falls back to config/lcdWake.pressDurationSec.

    No burst here, and it must stay that way: a burst on every periodic wake
    would blow the Firestore free-tier write budget.

    Returns "already_lit", "pressed", or "skipped" (another wake is running, or
    nothing has been seen of the panel since the last press).
    """
    if not _wake_lock.acquire(blocking=False):
        return "skipped"
    try:
        lit = _settled_reading()
        if lit:
            return "already_lit"
        # A reading that merely predates the last press means "wait for the
        # next one". No reading at all means the publisher doesn't report the
        # panel, so press blind as we always did.
        if lit is None and lcd_state.read() is not None:
            return "skipped"
        _press_lcd(db, unit_id, press_duration_s)
        return "pressed"
    finally:
        _wake_lock.release()


def wake_lcd_verified(
    db: firestore.Client,
    unit_id: str,
    press_duration_s: Optional[float] = None,
) -> str:
    """Light the panel and confirm it, for a caller who is waiting on it.

    Returns "already_lit", "lit", or "unverified" (pressed, but the publisher
    isn't reporting the panel). Raises RuntimeError if the panel is still dark
    after LCD_WAKE_ATTEMPTS presses, so the command is acked as failed.
    """
    with _wake_lock:
        # Signalled first so the publisher's readings are brisk throughout.
        burst.request(f"lcd.wake {unit_id}")
        if _wait_for_panel(want_lit=False):
            print("[buttons] lcd.wake: already lit, not pressing", flush=True)
            return "already_lit"
        for attempt in range(1, LCD_WAKE_ATTEMPTS + 1):
            _press_lcd(db, unit_id, press_duration_s)
            lit = _wait_for_panel(want_lit=True)
            if lit:
                print(f"[buttons] lcd.wake: lit on press {attempt}", flush=True)
                return "lit"
            if lit is None:
                # Can't see the panel: another press could turn it back off.
                print("[buttons] lcd.wake: pressed, no panel reading to verify", flush=True)
                return "unverified"
            print(f"[buttons] lcd.wake: still dark after press {attempt}", flush=True)
    raise RuntimeError(
        f"lcd.wake: panel still dark after {LCD_WAKE_ATTEMPTS} presses"
    )


def handle_lcd_wake(db: firestore.Client, unit_id: str, payload: Dict[str, Any]) -> None:
    """payload = {} or {pressDurationSec: 0.4}. Command path only: a person
    tapped Wake LCD and is watching for the readout."""
    dur = payload.get("pressDurationSec")
    wake_lcd_verified(db, unit_id, float(dur) if dur is not None else None)


_lcd_wake_thread: Optional[threading.Thread] = None


def _lcd_wake_loop(db: firestore.Client, unit_id: str) -> None:
    """Periodically light the panel if it is dark. Re-reads config every pass so
    toggling `enabled` or `intervalSec` takes effect within ~10 s."""
    last_wake = 0.0
    while not _stop.is_set():
        cfg = _load_lcd_wake_config(db, unit_id)
        enabled = bool(cfg.get("enabled", False))
        interval = max(60, int(cfg.get("intervalSec", 600)))
        if not enabled:
            if _stop.wait(10):
                return
            continue
        now = time.monotonic()
        if now - last_wake >= interval:
            try:
                wake_lcd(db, unit_id, float(cfg.get("pressDurationSec", LCD_WAKE_DEFAULT_PRESS_S)))
                last_wake = time.monotonic()
            except Exception as e:
                print(f"[buttons] lcd_wake_loop error: {e}", flush=True)
                if _stop.wait(30):
                    return
                continue
        remaining = max(1.0, interval - (time.monotonic() - last_wake))
        if _stop.wait(min(10.0, remaining)):
            return


def start_lcd_wake_loop(db: firestore.Client, unit_id: str) -> None:
    """Spawn the LCD-wake loop (idempotent). Dormant until
    config/lcdWake.enabled is true."""
    global _lcd_wake_thread
    if _lcd_wake_thread is not None and _lcd_wake_thread.is_alive():
        return
    _stop.clear()
    _lcd_wake_thread = threading.Thread(
        target=_lcd_wake_loop, args=(db, unit_id), daemon=True, name="lcd-wake-loop",
    )
    _lcd_wake_thread.start()
    print("[buttons] lcd-wake loop started (config/lcdWake.enabled gates presses)", flush=True)


# ─── AC toggle ─────────────────────────────────────────────────────────────

def press_ac(
    db: firestore.Client,
    unit_id: str,
    press_duration_s: Optional[float] = None,
) -> None:
    """Press and release the AC toggle button once. Each call flips the
    outlet state; there is no read-back. None uses AC_TOGGLE_DEFAULT_PRESS_S."""
    if press_duration_s is None:
        press_duration_s = AC_TOGGLE_DEFAULT_PRESS_S
    # Publish briskly around the press so the publisher catches the step in
    # output watts, which is how the outlet state is confirmed (see
    # ac_estimator.py). AC presses are rare, unlike the periodic LCD wake.
    burst.request(f"ac.press {unit_id}")
    held = _press("ac", press_duration_s)
    ac_estimator.note_press(_last_press["ac"]["releasedAt"])
    _mirror(db, unit_id, "ac", held)


def handle_ac_toggle(db: firestore.Client, unit_id: str, payload: Dict[str, Any]) -> None:
    """payload = {} or {pressDurationSec: 0.5}"""
    dur = payload.get("pressDurationSec")
    press_ac(db, unit_id, float(dur) if dur is not None else None)
