// Run: npm --prefix functions test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { cleanEngine, cleanSnapshot, displayLit, motorView } =
  createRequire(import.meta.url)('../lib/unitStatus.js');

const NOW = Date.parse('2026-12-16T02:08:29Z');
const at = (iso) => ({ toMillis: () => Date.parse(iso) });
const DARK = Array(18).fill('00').join(' ');

// UNIT-001 ten seconds before the bot stopped this healthy charge as "stuck".
const snap = {
  battery_soc: 57, charging: false, system_mode: 'discharging', lcd_awake: true,
  raw_frame_hex: DARK.replace(/^((?:00 ){7})00/, '$101'),
  motor_stale: false, motor_rpm: 76994, motor_amps_in: -15.2, motor_volts: 48.9,
  motor_temp_c: -79.1, ac_active: true, output_mode: 'AC', output_watts: 250,
};
const engine = {
  state: 'charging', phase: 'complete', durationSec: 1.1, error: 'Error Code 105',
  startedAt: at('2026-12-16T02:07:22Z'), currentAmpsCommanded: 25, reason: 'disabled',
};

test('the charge the bot killed now reads as working', () => {
  assert.deepEqual(motorView(snap, engine, undefined, NOW), {
    engineRpm: 5500, engineChargingBattery: true, chargeWatts: 743, chargeRampingUp: false,
  });
  assert.deepEqual(Object.keys(cleanEngine(engine)).sort(),
    ['currentAmpsCommanded', 'reason', 'startedAt', 'state']);
  const s = cleanSnapshot(snap);
  assert.equal(s.motor_temp_c, null);
  assert.equal(s.wall_charging, false);
  assert.equal(s.ac_active, true);
  for (const k of ['charging', 'system_mode', 'lcd_awake', 'motor_rpm', 'raw_frame_hex']) assert.ok(!(k in s), k);
});

test('failures keep their details', () => {
  const f = { state: 'failed_error', error: 'x', phase: 'cranking' };
  assert.deepEqual(cleanEngine(f), f);
});

test('ramp-up, idle and missing motor data', () => {
  const zero = { ...snap, motor_amps_in: 0 };
  assert.equal(motorView(zero, engine, 14, NOW).chargeRampingUp, true);
  assert.equal(motorView(zero, engine, 14, NOW + 180_000).chargeRampingUp, false);
  assert.equal(motorView(snap, { state: 'running' }, 14, NOW).engineChargingBattery, false);
  assert.equal(motorView({ ...snap, motor_stale: true }, engine, 14, NOW).engineChargingBattery, null);
  assert.equal(motorView(null, null, 14, NOW).engineRpm, null);
});

test('a dark display is dark even though lcd_awake is true', () => {
  const dark = { ...snap, raw_frame_hex: DARK, battery_soc: null, ac_active: false, output_mode: 'off' };
  assert.equal(displayLit(dark), false);
  const s = cleanSnapshot(dark);
  assert.equal(s.ac_active, null);
  assert.equal(s.output_mode, null);
  assert.equal(s.wall_charging, null);
  assert.equal(displayLit({ ...dark, lcd_lit: true }), true);
  assert.equal(displayLit({ battery_soc: null }), null);
});

test('a real motor temperature survives', () => {
  assert.equal(cleanSnapshot({ ...snap, motor_temp_c: 61.2 }).motor_temp_c, 61.2);
});
