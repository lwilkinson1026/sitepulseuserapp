// Turns the raw telemetry docs into what the fleet bots are shown.
//
// The raw fields invite wrong conclusions. On 2026-12-15 an AI operator kept
// stopping healthy charges on UNIT-001 because it read electrical RPM (77,000)
// and an unwired probe (-80 °C) as corruption, `charging: false` (which means
// the WALL charger) as "not charging", and phase/durationSec/error left over
// from an earlier action as "stuck". So name things for what they are, and
// leave out what isn't a reading.
//
// Pure functions: no Firestore, no clock except the `now` passed in.

type Doc = Record<string, unknown>;

// Motor-generator default; config/engine.start.motorPolePairs overrides.
const DEFAULT_POLE_PAIRS = 14;
// A motor probe that isn't wired reads far outside this range.
const MOTOR_TEMP_MIN_C = -40;
const MOTOR_TEMP_MAX_C = 250;
// Battery-side current (negative = into the pack) that counts as charging.
const CHARGING_AMPS = -1;
// Charge current ramps up from zero over about a minute.
const RAMP_UP_SEC = 90;

// Belong to one engine action; units on older Pi code leave them behind.
const ACTION_FIELDS = [
  'phase', 'durationSec', 'sequenceTotalSec', 'peakCurrentAmps', 'lastMotorAmps',
  'catchSignal', 'confirmedRpm', 'peakRpm', 'rpmConfirmMin', 'confirmSec',
  'peakVoltage', 'finalVoltage', 'minVoltage', 'lowForSec', 'finalRpm',
  'fetTempC', 'motorTempC',
];

const num = (v: unknown): number | null =>
  typeof v === 'number' && Number.isFinite(v) ? v : null;

const millis = (v: unknown): number | null =>
  v && typeof (v as { toMillis?: unknown }).toMillis === 'function'
    ? (v as { toMillis: () => number }).toMillis()
    : null;

/**
 * Whether the inverter display is showing anything; null when unknown.
 * `lcd_awake` is no use: it means frames are arriving, and a dark panel can
 * keep sending blank ones. Pis without `lcd_lit` may publish the raw frame,
 * where byte 7 bit 0 says so.
 */
export function displayLit(s: Doc | null): boolean | null {
  if (!s) return null;
  if (typeof s.lcd_lit === 'boolean') return s.lcd_lit;
  if (typeof s.raw_frame_hex === 'string') {
    const reg7 = parseInt(s.raw_frame_hex.split(' ')[7] ?? '', 16);
    if (!Number.isNaN(reg7)) return (reg7 & 1) === 1;
  }
  return num(s.battery_soc) !== null ? true : null;
}

/** current/engine without the fields an earlier action left behind. */
export function cleanEngine(e: Doc | null): Doc | null {
  if (!e) return null;
  const out = { ...e };
  const state = String(e.state ?? '');
  if (state.startsWith('failed')) return out;
  delete out.error;
  // While starting, `phase` is the live step; everything else is history.
  for (const k of ACTION_FIELDS) {
    if (k === 'phase' && ['starting', 'stopping'].includes(state)) continue;
    delete out[k];
  }
  return out;
}

export type MotorView = {
  engineRpm: number | null;
  /** Engine is putting current into the battery right now. null = no motor data. */
  engineChargingBattery: boolean | null;
  chargeWatts: number | null;
  chargeRampingUp: boolean;
};

export function motorView(s: Doc | null, e: Doc | null, polePairs: unknown, now: number): MotorView {
  const live = s !== null && s.motor_stale === false;
  const pairs = num(polePairs);
  const erpm = live ? num(s.motor_rpm) : null;
  const ampsIn = live ? num(s.motor_amps_in) : null;
  const volts = live ? num(s.motor_volts) : null;
  const charging = ampsIn === null ? null : e?.state === 'charging' && ampsIn <= CHARGING_AMPS;
  const started = millis(e?.startedAt);
  return {
    engineRpm: erpm === null ? null : Math.round(Math.abs(erpm) / (pairs && pairs > 0 ? pairs : DEFAULT_POLE_PAIRS)),
    engineChargingBattery: charging,
    chargeWatts: charging && ampsIn !== null && volts !== null ? Math.round(-ampsIn * volts) : null,
    chargeRampingUp: e?.state === 'charging' && charging === false &&
      started !== null && now - started < RAMP_UP_SEC * 1000,
  };
}

/** The snapshot with misleading fields renamed, nulled or dropped. */
export function cleanSnapshot(s: Doc | null): Doc | null {
  if (!s) return null;
  const {
    raw_frame_hex: _raw, lcd_awake: _awake, lcd_lit: _lit, system_mode: _mode,
    charging, motor_rpm, motor_temp_c, ...rest
  } = s;
  const lit = displayLit(s);
  const temp = num(motor_temp_c);
  const tempOk = temp !== null && temp > MOTOR_TEMP_MIN_C && temp < MOTOR_TEMP_MAX_C;
  const out: Doc = {
    ...rest,
    display_lit: lit,
    // Read off the panel, so a dark one says nothing about it.
    wall_charging: lit ? charging ?? null : null,
    motor_electrical_rpm: motor_rpm ?? null,
    motor_temp_c: tempOk ? temp : null,
  };
  if (temp !== null && !tempOk) out.motor_temp_note = 'No usable motor temperature sensor on this unit; not a fault.';
  if (!lit) {
    for (const k of ['ac_active', 'dc_active', 'output_mode', 'output_watts', 'ac_watts']) out[k] = null;
  }
  return out;
}
