// Unit-local time. A unit's day and hour boundaries follow the unit's own
// timezone (UnitDoc.regionTimezone), not the phone's: an owner checking a unit
// two zones away wants "today" and "6 AM" to mean what they mean on site.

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

/** The UTC instant of the most recent midnight in `timeZone`. */
export function startOfDayMs(ms: number, timeZone: string | null | undefined): number {
  const local = ms + tzOffsetMs(ms, timeZone);
  return ms - (local - Math.floor(local / 86_400_000) * 86_400_000);
}
