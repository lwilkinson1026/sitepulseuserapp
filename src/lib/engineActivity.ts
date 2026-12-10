// Engine-hours ("tach time") model.
//
// Turns the same engine.start / engine.stop edge events the fuel model uses
// into what an owner wants to know about the generator: lifetime run hours,
// how much it ran each day, what time of day it runs, and how long a typical
// run lasts.
//
// Why events and not the controller's tachometer: the snapshot's
// `motor_tachometer` counts motor revolutions since the controller last
// powered up. It resets on every power cycle and measures revolutions, not
// time, so it can't serve as an hour meter without something persisting it.
// The edge events are already stored forever, so lifetime hours are the sum
// of their paired sessions.
//
// Two kinds of noise are handled here, on top of the scheduler-stub filtering
// that pairEngineSessions already does:
//   • False catches — a cold engine fires, bogs about a minute later and is
//     re-cranked. That writes stop/start edges seconds apart. Sessions closer
//     together than MERGE_GAP_MS are one run with several cranks.
//   • False starts — a run that never got past MIN_RUN_MS in total. Its
//     seconds still count toward engine hours, but it isn't a "run" for the
//     run count or the average run length.
//
// All day / hour bucketing is done in the UNIT's timezone, not the phone's:
// an owner checking a unit two timezones away wants "it runs at 6 AM" to mean
// 6 AM on site.
//
// Pure and deterministic — no React, no Firestore.

import {
  pairEngineSessions,
  type EngineSession,
  type RawFuelEvent,
} from './fuelModel';

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const MERGE_GAP_MS = 5 * 60_000;     // re-crank within this ⇒ same run
const MIN_RUN_MS = 2 * 60_000;       // shorter than this in total ⇒ false start
export const ACTIVITY_DAYS = 30;     // per-day history kept for the chart
const RECENT_RUNS = 6;

export interface EngineRun {
  startMs: number;
  endMs: number;
  runMs: number;            // engine-on time (excludes the gaps between cranks)
  cranks: number;           // sessions merged into this run; >1 ⇒ it was re-cranked
  endState: string | null;  // engine state at the final stop; null if unknown
  open: boolean;            // still running
}

export interface DayBucket {
  /** Local calendar day in the unit's timezone, 'YYYY-MM-DD'. */
  key: string;
  /** A UTC instant whose UTC calendar fields equal the unit-local date. */
  localMs: number;
  hours: number;
  runs: number;             // runs that started on this day
}

export interface EngineActivity {
  hasData: boolean;
  // Lifetime
  totalHours: number;
  totalRuns: number;
  falseStarts: number;
  trackedSinceMs: number | null;      // first engine edge on record
  longestRunMs: number | null;
  // Now
  running: boolean;
  currentRunMs: number | null;
  lastRun: EngineRun | null;          // most recent completed run
  // Windows
  hoursToday: number;
  hours7d: number;
  hours30d: number;
  dutyPct7d: number | null;           // share of the last 7 days the engine ran
  runsPerDay7d: number | null;
  avgRunMs: number | null;            // over the last 30 days, else lifetime
  // Charts
  days: DayBucket[];                  // oldest → newest, last entry is today
  hourOfDay: number[];                // 24 entries: avg minutes run in that hour per day
  hourWindowDays: number;             // days the hourOfDay average covers
  peakHour: number | null;
  // List
  recentRuns: EngineRun[];            // newest first, includes a running one
}

// ── Timezone helpers ────────────────────────────────────────────────────────
// "Local ms" = a UTC instant shifted by the zone's offset, so plain UTC
// arithmetic (floor to day, getUTCHours…) yields unit-local calendar values.

const formatterCache = new Map<string, Intl.DateTimeFormat | null>();

function formatterFor(timeZone: string): Intl.DateTimeFormat | null {
  if (formatterCache.has(timeZone)) return formatterCache.get(timeZone) ?? null;
  let f: Intl.DateTimeFormat | null = null;
  try {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    });
  } catch {
    f = null; // unknown zone id, or a runtime without Intl timezone data
  }
  formatterCache.set(timeZone, f);
  return f;
}

/** Offset (ms) to add to a UTC instant to get wall-clock time in `timeZone`. */
export function tzOffsetMs(ms: number, timeZone: string | null | undefined): number {
  const f = timeZone ? formatterFor(timeZone) : null;
  if (!f) return -new Date(ms).getTimezoneOffset() * 60_000; // device zone
  const parts: Record<string, number> = {};
  for (const p of f.formatToParts(new Date(ms))) {
    if (p.type !== 'literal') parts[p.type] = Number(p.value);
  }
  const asUtc = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour % 24,
    parts.minute,
    parts.second,
  );
  return asUtc - Math.floor(ms / 1000) * 1000;
}

function dayKey(localMs: number): string {
  return new Date(localMs).toISOString().slice(0, 10);
}

// ── Model ───────────────────────────────────────────────────────────────────

function mergeIntoRuns(sessions: EngineSession[]): EngineRun[] {
  const runs: EngineRun[] = [];
  for (const s of sessions) {
    const prev = runs[runs.length - 1];
    if (prev && !prev.open && s.startMs - prev.endMs <= MERGE_GAP_MS) {
      prev.endMs = s.endMs;
      prev.runMs += s.endMs - s.startMs;
      prev.cranks += 1;
      prev.endState = s.endState ?? null;
      prev.open = !!s.open;
    } else {
      runs.push({
        startMs: s.startMs,
        endMs: s.endMs,
        runMs: s.endMs - s.startMs,
        cranks: 1,
        endState: s.endState ?? null,
        open: !!s.open,
      });
    }
  }
  return runs;
}

function overlapMs(sessions: EngineSession[], aMs: number, bMs: number): number {
  if (bMs <= aMs) return 0;
  let ms = 0;
  for (const s of sessions) {
    const lo = Math.max(s.startMs, aMs);
    const hi = Math.min(s.endMs, bMs);
    if (hi > lo) ms += hi - lo;
  }
  return ms;
}

export function computeEngineActivity(
  rawEvents: RawFuelEvent[],
  nowMs: number,
  timeZone: string | null | undefined,
): EngineActivity {
  const { sessions, engineRunning } = pairEngineSessions(rawEvents, nowMs);
  const allRuns = mergeIntoRuns(sessions);
  const runs = allRuns.filter((r) => r.open || r.runMs >= MIN_RUN_MS);
  const falseStarts = allRuns.length - runs.length;

  const totalMs = sessions.reduce((sum, s) => sum + (s.endMs - s.startMs), 0);
  const trackedSinceMs = sessions.length ? sessions[0].startMs : null;

  // ── Day buckets (unit-local calendar days) ────────────────────────────────
  const nowLocal = nowMs + tzOffsetMs(nowMs, timeZone);
  const todayLocalStart = Math.floor(nowLocal / DAY_MS) * DAY_MS;
  const firstDayLocal = todayLocalStart - (ACTIVITY_DAYS - 1) * DAY_MS;
  const days: DayBucket[] = [];
  for (let i = 0; i < ACTIVITY_DAYS; i++) {
    const localMs = firstDayLocal + i * DAY_MS;
    days.push({ key: dayKey(localMs), localMs, hours: 0, runs: 0 });
  }
  const hourMs = new Array<number>(24).fill(0);

  // Walk each session hour by hour in local time. The offset is sampled once
  // at the session start, so a run that spans a DST change lands up to an
  // hour off for that one night — not worth a per-hour Intl call.
  for (const s of sessions) {
    const startLocal = s.startMs + tzOffsetMs(s.startMs, timeZone);
    const endLocal = startLocal + (s.endMs - s.startMs);
    if (endLocal <= firstDayLocal) continue;
    let t = Math.max(startLocal, firstDayLocal);
    while (t < endLocal) {
      const nextHour = (Math.floor(t / HOUR_MS) + 1) * HOUR_MS;
      const sliceEnd = Math.min(nextHour, endLocal);
      const dayIdx = Math.floor((t - firstDayLocal) / DAY_MS);
      if (dayIdx >= 0 && dayIdx < ACTIVITY_DAYS) {
        days[dayIdx].hours += (sliceEnd - t) / HOUR_MS;
        hourMs[new Date(t).getUTCHours()] += sliceEnd - t;
      }
      t = sliceEnd;
    }
  }
  for (const r of runs) {
    const startLocal = r.startMs + tzOffsetMs(r.startMs, timeZone);
    const dayIdx = Math.floor((startLocal - firstDayLocal) / DAY_MS);
    if (dayIdx >= 0 && dayIdx < ACTIVITY_DAYS) days[dayIdx].runs += 1;
  }

  // Average over the days we actually have history for, so a unit that came
  // online last week isn't diluted across 30 mostly-empty days.
  const trackedLocal =
    trackedSinceMs === null ? null : trackedSinceMs + tzOffsetMs(trackedSinceMs, timeZone);
  const hourWindowDays =
    trackedLocal === null
      ? ACTIVITY_DAYS
      : Math.max(
          1,
          Math.min(
            ACTIVITY_DAYS,
            Math.floor((todayLocalStart - Math.floor(trackedLocal / DAY_MS) * DAY_MS) / DAY_MS) + 1,
          ),
        );
  const hourOfDay = hourMs.map((ms) => ms / 60_000 / hourWindowDays);
  let peakHour: number | null = null;
  for (let h = 0; h < 24; h++) {
    if (hourOfDay[h] > 0 && (peakHour === null || hourOfDay[h] > hourOfDay[peakHour])) {
      peakHour = h;
    }
  }

  // ── Rolling windows ───────────────────────────────────────────────────────
  const todayStartMs = nowMs - (nowLocal - todayLocalStart);
  const hoursToday = overlapMs(sessions, todayStartMs, nowMs) / HOUR_MS;
  const ms7d = overlapMs(sessions, nowMs - 7 * DAY_MS, nowMs);
  const hours30d = overlapMs(sessions, nowMs - 30 * DAY_MS, nowMs) / HOUR_MS;

  // Rate metrics need a denominator that doesn't predate the first record.
  let dutyPct7d: number | null = null;
  let runsPerDay7d: number | null = null;
  if (trackedSinceMs !== null) {
    const windowMs = Math.min(7 * DAY_MS, nowMs - trackedSinceMs);
    if (windowMs >= HOUR_MS) {
      dutyPct7d = Math.min(100, (ms7d / windowMs) * 100);
      const runs7d = runs.filter((r) => r.startMs >= nowMs - 7 * DAY_MS).length;
      runsPerDay7d = runs7d / Math.max(1, windowMs / DAY_MS);
    }
  }

  const completed = runs.filter((r) => !r.open);
  const recentCompleted = completed.filter((r) => r.startMs >= nowMs - 30 * DAY_MS);
  const avgPool = recentCompleted.length ? recentCompleted : completed;
  const avgRunMs = avgPool.length
    ? avgPool.reduce((sum, r) => sum + r.runMs, 0) / avgPool.length
    : null;
  const longestRunMs = runs.length ? Math.max(...runs.map((r) => r.runMs)) : null;

  const last = runs.length ? runs[runs.length - 1] : null;
  const running = engineRunning && !!last?.open;

  return {
    hasData: sessions.length > 0,
    totalHours: totalMs / HOUR_MS,
    totalRuns: runs.length,
    falseStarts,
    trackedSinceMs,
    longestRunMs,
    running,
    currentRunMs: running && last ? last.runMs : null,
    lastRun: completed.length ? completed[completed.length - 1] : null,
    hoursToday,
    hours7d: ms7d / HOUR_MS,
    hours30d,
    dutyPct7d,
    runsPerDay7d,
    avgRunMs,
    days,
    hourOfDay,
    hourWindowDays,
    peakHour,
    recentRuns: runs.slice(-RECENT_RUNS).reverse(),
  };
}
