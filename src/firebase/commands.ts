// Typed command issuers.
//
// Screens issue intents by calling these helpers — never by writing to
// `units/{unitId}/commands` directly. This keeps payload shapes consistent
// with the Pi-side dispatcher and makes every call site grep-able.
//
// Each helper returns the new command's doc id so callers can subscribe
// to its status if they want optimistic-update + rollback semantics later.

import {
  addDoc,
  collection,
  doc,
  onSnapshot,
  serverTimestamp,
} from 'firebase/firestore';
import { getFirebase } from './config';
import type {
  CommandDoc,
  CommandKind,
  ChargeConfig,
  LightConfig,
  RelaysConfig,
  SentryConfig,
} from './types';

async function issueCommand(
  unitId: string,
  issuedBy: string,
  kind: CommandKind,
  payload: Record<string, unknown>,
): Promise<string> {
  const { db } = getFirebase();
  // issuedAt is a server-timestamp sentinel on write, materializes to a
  // Timestamp on the Pi side — keep the write shape loose so TS doesn't
  // try to reconcile FieldValue with the strict CommandDoc.issuedAt type.
  const ref = await addDoc(collection(db, 'units', unitId, 'commands'), {
    kind,
    issuedBy,
    issuedAt: serverTimestamp(),
    payload,
    status: 'pending',
  });
  return ref.id;
}

// ── light & relays (phase B) ────────────────────────────────────────────
export function setLight(unitId: string, uid: string, mode: 'off' | 'on' | 'auto') {
  return issueCommand(unitId, uid, 'light.set', { mode });
}

export function setRelay(
  unitId: string,
  uid: string,
  channel: 1 | 2 | 3,
  mode: 'off' | 'on' | 'auto',
) {
  return issueCommand(unitId, uid, 'relay.set', { channel, mode });
}

export function updateLightConfig(unitId: string, uid: string, patch: Partial<LightConfig>) {
  return issueCommand(unitId, uid, 'light.set', { configPatch: patch });
}

export function updateRelaysConfig(unitId: string, uid: string, config: RelaysConfig) {
  return issueCommand(unitId, uid, 'relay.set', { configReplace: config });
}

// ── engine recharge schedule (phase C) ──────────────────────────────────
export function overrideEngine(
  unitId: string,
  uid: string,
  action: 'run_now' | 'stop' | 'allow_quiet_once',
) {
  return issueCommand(unitId, uid, 'engine.override', { action });
}

export function updateChargeConfig(unitId: string, uid: string, patch: Partial<ChargeConfig>) {
  return issueCommand(unitId, uid, 'charge.update', { configPatch: patch });
}

// ── sentry + camera (phase D) ───────────────────────────────────────────
export function armSentry(unitId: string, uid: string) {
  return issueCommand(unitId, uid, 'sentry.arm', {});
}

export function disarmSentry(unitId: string, uid: string) {
  return issueCommand(unitId, uid, 'sentry.disarm', {});
}

export function updateSentryConfig(unitId: string, uid: string, patch: Partial<SentryConfig>) {
  return issueCommand(unitId, uid, 'sentry.update', { configPatch: patch });
}

export function startCameraStream(unitId: string, uid: string) {
  return issueCommand(unitId, uid, 'camera.startStream', {});
}

export function stopCameraStream(unitId: string, uid: string) {
  return issueCommand(unitId, uid, 'camera.stopStream', {});
}

// ── LCD wake button (phase E.2) ─────────────────────────────────────────
// Triggers a single press-and-release of the Predator's LCD wake button
// via a GPIO-driven optocoupler across the button's pads (pi/buttons.py).
// `pressDurationSec` overrides the default
// (config/lcdWake.pressDurationSec) for this one press only — leave it
// undefined to use the configured default.
export function wakeLcd(unitId: string, uid: string, pressDurationSec?: number) {
  const payload: Record<string, unknown> = {};
  if (pressDurationSec !== undefined) payload.pressDurationSec = pressDurationSec;
  return issueCommand(unitId, uid, 'lcd.wake', payload);
}

// ── AC outlet toggle (phase E.3) ────────────────────────────────────────
// Triggers a single press-and-release of the Predator's AC power button
// via a GPIO-driven optocoupler (pi/buttons.py). Each press *flips* the AC outlet state
// (on→off or off→on); the Pi has no way to know which direction it went.
// Callers should be ready for either outcome.
export function toggleAc(unitId: string, uid: string, pressDurationSec?: number) {
  const payload: Record<string, unknown> = {};
  if (pressDurationSec !== undefined) payload.pressDurationSec = pressDurationSec;
  return issueCommand(unitId, uid, 'ac.toggle', payload);
}

// ── cooling fan speed ───────────────────────────────────────────────────
// The 4-wire PWM fan's speed (pi/fan.py). 'auto' follows engine state using
// config/fan.speeds; 'manual' pins it to speedPct (0-100). This never
// switches the fan's power — the fan relay still owns that.
export function setFan(unitId: string, uid: string, mode: 'auto' | 'manual', speedPct?: number) {
  const payload: Record<string, unknown> = { mode };
  if (mode === 'manual' && speedPct !== undefined) payload.speedPct = speedPct;
  return issueCommand(unitId, uid, 'fan.set', payload);
}

// ── engine starter cranking (phase G.2) ─────────────────────────────────
// Single crank attempt via the VESC motor controller. Pi-side `engine.py`
// runs a safety loop that refreshes SET_CURRENT at 10 Hz, watches motor
// current for the engine-catch signal, and aborts on catch OR timeout.
// `currentAmps` and `maxDurationSec` override the config-level defaults
// for this one attempt; both are clamped to hard safety ceilings on the Pi.
export function crankEngine(
  unitId: string,
  uid: string,
  override?: { currentAmps?: number; maxDurationSec?: number },
) {
  const payload: Record<string, unknown> = {};
  if (override?.currentAmps !== undefined) payload.currentAmpsOverride = override.currentAmps;
  if (override?.maxDurationSec !== undefined) payload.maxDurationSecOverride = override.maxDurationSec;
  return issueCommand(unitId, uid, 'engine.crank', payload);
}

// ── engine full-start choreography (phase G.3) ──────────────────────────
// Runs the full sequence: set choke → spark relay on → crank → on-catch
// stabilize + open choke. On failure (timeout / no load), the choke is
// returned to idle and the spark relay is turned back off automatically.
// This is the user-facing "Start Engine" action; engine.crank stays
// available as a low-level primitive for bench testing.
export function startEngine(
  unitId: string,
  uid: string,
  override?: {
    chokePreset?: 'start_cold' | 'start_warm' | string;
    currentAmps?: number;
    maxDurationSec?: number;
  },
) {
  const payload: Record<string, unknown> = {};
  if (override?.chokePreset !== undefined) payload.chokePreset = override.chokePreset;
  if (override?.currentAmps !== undefined) payload.currentAmpsOverride = override.currentAmps;
  if (override?.maxDurationSec !== undefined) payload.maxDurationSecOverride = override.maxDurationSec;
  return issueCommand(unitId, uid, 'engine.start', payload);
}

// ── regen charging (phase G.4) ──────────────────────────────────────────
// Spawn the background charge loop. Pi-side `engine.py` runs an async
// SET_CURRENT(-N) loop with voltage / RPM / temperature safety checks.
// Returns once the loop is spawned (the actual charging runs for minutes
// to hours). Use stopEngine() to interrupt.
export function chargeEngine(
  unitId: string,
  uid: string,
  override?: { currentAmps?: number; voltageStop?: number; maxDurationSec?: number },
) {
  const payload: Record<string, unknown> = {};
  if (override?.currentAmps !== undefined) payload.currentAmpsOverride = override.currentAmps;
  if (override?.voltageStop !== undefined) payload.voltageStopOverride = override.voltageStop;
  if (override?.maxDurationSec !== undefined) payload.maxDurationSecOverride = override.maxDurationSec;
  return issueCommand(unitId, uid, 'engine.charge', payload);
}

// Live-tune the active charge loop. Only valid while engine state is
// 'charging' — the Pi rejects this if no charge thread is running. The
// VESC-side slew limiter (10 A/s) handles rate-limiting at the hardware
// level, so callers can write freely; each new value supersedes the
// previous target.
export function tuneCharge(unitId: string, uid: string, currentAmps: number) {
  return issueCommand(unitId, uid, 'engine.charge.tune', { currentAmps });
}

// Start the engine and begin charging, as one Pi-side step. This is the
// user-facing "start engine" action: the Pi runs the same start cycle the
// supervisor uses (crank retries, chained charge), so nothing depends on the
// app staying open between the start and the charge.
export function runEngine(unitId: string, uid: string) {
  return issueCommand(unitId, uid, 'engine.run', {});
}

// Graceful shutdown: aborts any active charge loop, opens the spark relay,
// waits for RPM to fall under idle threshold.
export function stopEngine(unitId: string, uid: string) {
  return issueCommand(unitId, uid, 'engine.stop', {});
}

// Watch one command until the Pi acks it (or `timeoutMs` passes) and report
// the outcome once. Returns an unsubscribe for early teardown. `error` is the
// Pi's own message when it acked the command as failed; 'timeout' means no
// ack arrived, which usually means the unit is offline.
// ── Starlink speed test ─────────────────────────────────────────────────
// The Pi pushes data through the link for about ten seconds and writes the
// result to current/speedtest. Uses plan data (typically 50-150 MB).
export function runSpeedTest(unitId: string, uid: string) {
  return issueCommand(unitId, uid, 'starlink.speedtest', {});
}

export function watchCommand(
  unitId: string,
  commandId: string,
  onResult: (result: { ok: boolean; error?: string }) => void,
  timeoutMs = 120_000,
): () => void {
  const { db } = getFirebase();
  let done = false;
  const finish = (result: { ok: boolean; error?: string }) => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    unsub();
    onResult(result);
  };
  const timer = setTimeout(() => finish({ ok: false, error: 'timeout' }), timeoutMs);
  const unsub = onSnapshot(
    doc(db, 'units', unitId, 'commands', commandId),
    (snap) => {
      const data = snap.data() as CommandDoc | undefined;
      if (!data) return;
      if (data.status === 'ack') finish({ ok: true });
      else if (data.status === 'failed') finish({ ok: false, error: data.error ?? 'failed' });
    },
    (err) => finish({ ok: false, error: err.message }),
  );
  return () => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    unsub();
  };
}
