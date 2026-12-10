// Engine usage panel for the Activity tab.
//
// The hour meter an owner expects from a generator, plus the patterns behind
// it: lifetime engine hours, hours per day, the time of day it tends to run,
// and the last few runs. All the math lives in lib/engineActivity (fed by
// useEngineActivity); this file is presentation only.
//
// Times are shown in the unit's timezone — see lib/engineActivity.

import React, { useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';
import { Eyebrow } from './Eyebrow';
import { LiveDot } from './LiveDot';
import { useEngineActivity } from '../hooks/useEngineActivity';
import { useUnitDoc } from '../hooks/useUnitDoc';
import type { EngineRun } from '../lib/engineActivity';
import { tzOffsetMs } from '../lib/unitTime';
import type { EngineState, EngineStatsDoc } from '../firebase/types';
import { colors, fonts, hairline, spacing, tracking, typeScale } from '../theme';

interface EnginePanelProps {
  unitId: string | null;
  /** IANA zone of the unit (UnitDoc.regionTimezone). Falls back to the device's. */
  timeZone: string | null | undefined;
}

const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
const WEEKDAYS = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];
const RANGES = [7, 14, 30] as const;
type Range = (typeof RANGES)[number];

const DAY_CHART_HEIGHT = 112;
const HOUR_CHART_HEIGHT = 64;

// ── Formatting ──────────────────────────────────────────────────────────────

// Hour-meter style: always one decimal, thousands separated.
function fmtHours(h: number): string {
  const fixed = (Math.round(h * 10) / 10).toFixed(1);
  const [int, dec] = fixed.split('.');
  return `${int.replace(/\B(?=(\d{3})+(?!\d))/g, ',')}.${dec}`;
}

function fmtDuration(ms: number): string {
  const totalMin = Math.max(0, Math.round(ms / 60_000));
  if (totalMin < 1) return '<1M';
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  if (h === 0) return `${m}M`;
  return m === 0 ? `${h}H` : `${h}H ${m}M`;
}

function fmtAgo(ms: number): string {
  const min = Math.round(ms / 60_000);
  if (min < 1) return 'JUST NOW';
  if (min < 60) return `${min}M AGO`;
  const h = Math.round(min / 60);
  if (h < 48) return `${h}H AGO`;
  return `${Math.round(h / 24)}D AGO`;
}

// `localMs` is a unit-local instant (see engineActivity), so UTC getters read
// the unit's wall clock.
function fmtDay(localMs: number, withWeekday = true): string {
  const d = new Date(localMs);
  const date = `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}`;
  return withWeekday ? `${WEEKDAYS[d.getUTCDay()]} ${date}` : date;
}

function fmtClock(localMs: number): string {
  const d = new Date(localMs);
  return `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
}

function fmtHourOfDay(h: number): string {
  const hr = ((h % 24) + 24) % 24;
  const twelve = hr % 12 === 0 ? 12 : hr % 12;
  return `${twelve} ${hr < 12 ? 'AM' : 'PM'}`;
}

function tzLabel(timeZone: string | null | undefined, nowMs: number): string | null {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: timeZone ?? undefined,
      timeZoneName: 'short',
    }).formatToParts(new Date(nowMs));
    return parts.find((p) => p.type === 'timeZoneName')?.value ?? null;
  } catch {
    return null;
  }
}

// Round a chart maximum up to a value that reads cleanly on the axis.
function niceMax(v: number, steps: number[]): number {
  for (const s of steps) if (v <= s) return s;
  return steps[steps.length - 1];
}

// How a run ended, from the state on its closing stop edge. A normal stop
// reads 'stopping' (or 'idle'), which needs no comment. `failed_timeout` is
// the charge loop reaching its configured time limit — routine, not a fault.
const END_LABEL: Record<string, string> = {
  failed_timeout: 'TIME LIMIT',
  failed_engine_bogged: 'BOGGED',
  failed_low_voltage: 'LOW VOLTAGE',
  failed_overtemp: 'OVERTEMP',
  failed_no_load: 'NO LOAD',
};

function runOutcome(run: EngineRun): { text: string; fault: boolean } {
  if (run.open) return { text: 'RUNNING', fault: false };
  const failed = !!run.endState && run.endState.startsWith('failed_');
  const fault = failed && run.endState !== 'failed_timeout';
  const parts: string[] = [];
  if (failed) {
    parts.push(
      END_LABEL[run.endState!] ??
        run.endState!.replace('failed_', '').replace(/_/g, ' ').toUpperCase(),
    );
  }
  if (run.cranks > 1) parts.push(`${run.cranks} CRANKS`);
  return { text: parts.join('  ·  '), fault };
}

// ── Panel ───────────────────────────────────────────────────────────────────

export function EnginePanel({ unitId, timeZone }: EnginePanelProps) {
  const { loading, activity: a, truncated, error } = useEngineActivity(unitId, timeZone);
  const engineDoc = useUnitDoc<EngineState>(unitId, 'current', 'engine');
  // Server-kept hour meter (functions/src/engineStats.ts). Absent until that
  // function has seen the unit's engine change state once; until then the
  // hero falls back to the total derived from the event log.
  const statsDoc = useUnitDoc<EngineStatsDoc>(unitId, 'current', 'engineStats');
  const [range, setRange] = useState<Range>(14);
  // Selection is stored by day key / hour so it survives range changes and
  // the 30 s recompute. Null means "the default" (today / the peak hour).
  const [dayKey, setDayKey] = useState<string | null>(null);
  const [hour, setHour] = useState<number | null>(null);

  const nowMs = Date.now();
  const toLocal = (ms: number) => ms + tzOffsetMs(ms, timeZone);
  const zone = tzLabel(timeZone, nowMs);

  if (loading) {
    return (
      <View style={styles.container}>
        <Eyebrow parts={['Engine']} />
        <View style={styles.loading}>
          <ActivityIndicator color={colors.textMuted} />
          <Text style={styles.caption}>READING ENGINE HISTORY</Text>
        </View>
      </View>
    );
  }

  // ── Status line ───────────────────────────────────────────────────────────
  // current/engine is the live truth (it also knows about faults); the event
  // model fills in durations.
  const liveState = engineDoc.data?.state;
  const faulted = !!liveState && liveState.startsWith('failed_');
  const isRunning =
    liveState === 'running' || liveState === 'charging' || (!liveState && a.running);
  const isStarting = liveState === 'starting' || liveState === 'cranking';
  let status: string;
  if (isRunning) {
    const mode = liveState === 'charging' ? 'CHARGING' : 'RUNNING';
    status = a.currentRunMs !== null ? `${mode}  ·  ${fmtDuration(a.currentRunMs)}` : mode;
  } else if (isStarting) {
    status = 'STARTING';
  } else if (faulted) {
    status = `FAULT  ·  ${liveState!.replace('failed_', '').replace(/_/g, ' ').toUpperCase()}`;
  } else if (a.lastRun) {
    status = `IDLE  ·  LAST RAN ${fmtAgo(nowMs - a.lastRun.endMs)} FOR ${fmtDuration(a.lastRun.runMs)}`;
  } else {
    status = 'IDLE';
  }

  // ── Hour meter ────────────────────────────────────────────────────────────
  const stats = statsDoc.data;
  const metered = !!stats && typeof stats.totalRunSec === 'number';
  const meterHours = metered
    ? (stats!.totalRunSec +
        (stats!.runStartedAt
          ? Math.max(0, (nowMs - stats!.runStartedAt.toMillis()) / 1000)
          : 0)) /
      3600
    : a.totalHours;
  const estimated = metered ? (stats!.estimatedSessions ?? 0) : a.estimatedSessions;

  // ── Hero sub-line ─────────────────────────────────────────────────────────
  const heroSub = !a.hasData && !(metered && meterHours > 0)
    ? 'NO ENGINE RUNS RECORDED YET'
    : [
        a.trackedSinceMs !== null
          ? `SINCE ${fmtDay(toLocal(a.trackedSinceMs), false)} ${new Date(toLocal(a.trackedSinceMs)).getUTCFullYear()}`
          : null,
        `${a.totalRuns} ${a.totalRuns === 1 ? 'RUN' : 'RUNS'}`,
      ]
        .filter(Boolean)
        .join('  ·  ');

  // ── Per-day chart ─────────────────────────────────────────────────────────
  const days = a.days.slice(-range);
  const today = days[days.length - 1];
  const selectedDay = days.find((d) => d.key === dayKey) ?? today;
  const dayMax = niceMax(Math.max(...days.map((d) => d.hours)), [1, 2, 4, 6, 8, 12, 16, 24]);
  const rangeHours = days.reduce((sum, d) => sum + d.hours, 0);
  const activeDays = days.filter((d) => d.hours > 0).length;
  // Label every bar at 7 days; thin the labels out as bars get narrower.
  const labelEvery = range === 7 ? 1 : range === 14 ? 2 : 7;

  // ── Time-of-day chart ─────────────────────────────────────────────────────
  const hourMax = niceMax(Math.max(...a.hourOfDay), [5, 10, 15, 30, 45, 60]);
  const selectedHour = hour ?? a.peakHour;

  return (
    <View style={styles.container}>
      <Eyebrow parts={zone ? ['Engine', `Times in ${zone}`] : ['Engine']} />

      {/* Hour-meter hero */}
      <View style={styles.hero}>
        <Text style={styles.heroEyebrow}>ENGINE HOURS</Text>
        <View style={styles.heroRow}>
          <Text style={styles.heroNumeric} numberOfLines={1} adjustsFontSizeToFit>
            {fmtHours(meterHours)}
            {!metered && truncated ? '+' : ''}
          </Text>
          <Text style={styles.heroUnit}>HRS</Text>
        </View>
        <Text style={styles.heroSub}>{heroSub}</Text>
        {estimated > 0 && (
          <Text style={styles.heroSub}>
            INCLUDES {estimated} {estimated === 1 ? 'RUN' : 'RUNS'} OF ESTIMATED LENGTH
          </Text>
        )}
      </View>

      <View style={styles.statusRow}>
        {isRunning ? (
          <LiveDot />
        ) : (
          <View
            style={[
              styles.statusDot,
              { backgroundColor: faulted ? colors.danger : colors.textMuted },
            ]}
          />
        )}
        <Text
          style={[styles.statusText, faulted ? { color: colors.danger } : null]}
          numberOfLines={1}
        >
          {status}
        </Text>
      </View>

      {error && (
        <Text style={styles.errorLine}>
          ENGINE HISTORY INCOMPLETE · {error.message.toUpperCase()}
        </Text>
      )}

      {!a.hasData && (
        <Text style={styles.emptyNote}>
          DAILY HISTORY AND RUN PATTERNS APPEAR HERE{'\n'}AFTER THE FIRST ENGINE START
        </Text>
      )}

      {a.hasData && (
        <>
          {/* Supporting stats */}
          <View style={styles.statGrid}>
            <View style={styles.statRow}>
              <Stat value={fmtHours(a.hoursToday)} caption="HRS TODAY" />
              <Stat value={fmtHours(a.hours7d)} caption="HRS · 7 DAYS" />
              <Stat value={fmtHours(a.hours30d)} caption="HRS · 30 DAYS" />
            </View>
            <View style={[styles.statRow, styles.statRowDivider]}>
              <Stat value={a.avgRunMs === null ? '—' : fmtDuration(a.avgRunMs)} caption="AVG RUN" />
              <Stat
                value={a.runsPerDay7d === null ? '—' : a.runsPerDay7d.toFixed(1)}
                caption="RUNS / DAY"
              />
              <Stat
                value={a.dutyPct7d === null ? '—' : `${Math.round(a.dutyPct7d)}%`}
                caption="RUN TIME · 7D"
              />
            </View>
          </View>

          {/* Hours per day */}
          <View style={styles.chartBlock}>
            <View style={styles.chartHeader}>
              <Text style={styles.caption}>RUN HOURS PER DAY</Text>
              <View style={styles.rangeRow}>
                {RANGES.map((r) => (
                  <Pressable
                    key={r}
                    onPress={() => setRange(r)}
                    hitSlop={6}
                    accessibilityRole="button"
                    accessibilityLabel={`Show last ${r} days`}
                    accessibilityState={{ selected: r === range }}
                    style={[styles.rangeChip, r === range ? styles.rangeChipActive : null]}
                  >
                    <Text style={[styles.rangeLabel, r === range ? styles.rangeLabelActive : null]}>
                      {r}D
                    </Text>
                  </Pressable>
                ))}
              </View>
            </View>

            <View style={styles.readout}>
              <Text style={styles.readoutValue}>
                {fmtHours(selectedDay.hours)}
                <Text style={styles.readoutUnit}> H</Text>
              </Text>
              <Text style={styles.readoutCaption}>
                {selectedDay.key === today.key ? 'TODAY' : fmtDay(selectedDay.localMs)}
                {'  ·  '}
                {selectedDay.runs} {selectedDay.runs === 1 ? 'RUN' : 'RUNS'}
              </Text>
            </View>

            <View style={styles.plot}>
              <View style={styles.plotArea}>
                <View style={[styles.gridLine, { top: 0 }]} />
                <View style={[styles.gridLine, { top: DAY_CHART_HEIGHT / 2 }]} />
                <View style={[styles.barRow, { height: DAY_CHART_HEIGHT }]}>
                  {days.map((d) => {
                    const selected = d.key === selectedDay.key;
                    return (
                      <Pressable
                        key={d.key}
                        onPress={() => setDayKey(d.key)}
                        accessibilityRole="button"
                        accessibilityLabel={`${fmtDay(d.localMs)}, ${fmtHours(d.hours)} hours, ${d.runs} runs`}
                        style={styles.barSlot}
                      >
                        <View
                          style={[
                            styles.bar,
                            range === 30 ? styles.barNarrow : null,
                            {
                              // Zero days keep a 1 px stub so the axis reads as
                              // "no run" rather than "no data".
                              height: d.hours > 0
                                ? Math.max(3, (d.hours / dayMax) * DAY_CHART_HEIGHT)
                                : 1,
                              backgroundColor: selected ? colors.textDisplay : colors.textMuted,
                            },
                          ]}
                        />
                      </Pressable>
                    );
                  })}
                </View>
              </View>
              <View style={[styles.axisY, { height: DAY_CHART_HEIGHT }]}>
                <Text style={styles.axisText}>{dayMax}H</Text>
                <Text style={styles.axisText}>{dayMax / 2}H</Text>
                <Text style={styles.axisText}>0</Text>
              </View>
            </View>
            {/* Labels are positioned by bar centre, not laid out in the bar slots:
                at 30 days a slot is narrower than its own date label. */}
            <View style={styles.axisX}>
              <View style={styles.axisXTrack}>
                {days.map((d, i) => {
                  if ((days.length - 1 - i) % labelEvery !== 0) return null;
                  const dt = new Date(d.localMs);
                  return (
                    <Text
                      key={d.key}
                      style={[
                        styles.axisTextX,
                        styles.axisDayLabel,
                        { left: `${((i + 0.5) / days.length) * 100}%` },
                      ]}
                    >
                      {range === 7
                        ? WEEKDAYS[dt.getUTCDay()]
                        : range === 30
                          ? fmtDay(d.localMs, false)
                          : String(dt.getUTCDate())}
                    </Text>
                  );
                })}
              </View>
              <View style={styles.axisYSpacer} />
            </View>
            <Text style={styles.footnote}>
              {fmtHours(rangeHours)} H OVER {range} DAYS  ·  RAN ON {activeDays} OF {range}
            </Text>
          </View>

          {/* Time of day */}
          <View style={styles.chartBlock}>
            <View style={styles.chartHeader}>
              <Text style={styles.caption}>WHEN IT RUNS</Text>
              <Text style={styles.caption}>
                AVG · LAST {a.hourWindowDays} {a.hourWindowDays === 1 ? 'DAY' : 'DAYS'}
              </Text>
            </View>

            <View style={styles.readout}>
              {selectedHour === null ? (
                <Text style={styles.readoutCaption}>NO RUNS IN THIS PERIOD</Text>
              ) : (
                <>
                  <Text style={styles.readoutValue}>
                    {Math.round(a.hourOfDay[selectedHour])}
                    <Text style={styles.readoutUnit}> MIN</Text>
                  </Text>
                  <Text style={styles.readoutCaption}>
                    {fmtHourOfDay(selectedHour)} – {fmtHourOfDay(selectedHour + 1)}
                    {hour === null ? '  ·  BUSIEST HOUR' : '  ·  PER DAY'}
                  </Text>
                </>
              )}
            </View>

            <View style={styles.plot}>
              <View style={styles.plotArea}>
                <View style={[styles.gridLine, { top: 0 }]} />
                <View style={[styles.barRow, { height: HOUR_CHART_HEIGHT }]}>
                  {a.hourOfDay.map((min, h) => (
                    <Pressable
                      key={h}
                      onPress={() => setHour(h)}
                      accessibilityRole="button"
                      accessibilityLabel={`${fmtHourOfDay(h)}, ${Math.round(min)} minutes per day on average`}
                      style={styles.barSlot}
                    >
                      <View
                        style={[
                          styles.bar,
                          styles.barNarrow,
                          {
                            height: min > 0 ? Math.max(3, (min / hourMax) * HOUR_CHART_HEIGHT) : 1,
                            backgroundColor:
                              h === selectedHour ? colors.textDisplay : colors.textMuted,
                          },
                        ]}
                      />
                    </Pressable>
                  ))}
                </View>
              </View>
              <View style={[styles.axisY, { height: HOUR_CHART_HEIGHT }]}>
                <Text style={styles.axisText}>{hourMax}M</Text>
                <Text style={styles.axisText}>0</Text>
              </View>
            </View>
            <View style={styles.axisX}>
              {['12 AM', '6 AM', '12 PM', '6 PM'].map((label) => (
                <Text key={label} style={[styles.axisTextX, styles.axisQuarter]}>
                  {label}
                </Text>
              ))}
              <View style={styles.axisYSpacer} />
            </View>
          </View>

        </>
      )}

      {/* Recent runs */}
      {a.recentRuns.length > 0 && (
        <View style={styles.runs}>
          <View style={styles.chartHeader}>
            <Text style={styles.caption}>RECENT RUNS</Text>
            {a.longestRunMs !== null && (
              <Text style={styles.caption}>LONGEST {fmtDuration(a.longestRunMs)}</Text>
            )}
          </View>
          {a.recentRuns.map((run) => {
            const outcome = runOutcome(run);
            const local = toLocal(run.startMs);
            return (
              <View key={run.startMs} style={styles.runRow}>
                <Text style={styles.runTs}>
                  {fmtDay(local, false)} {fmtClock(local)}
                </Text>
                <Text style={styles.runDuration}>{fmtDuration(run.runMs)}</Text>
                <Text
                  style={[styles.runNote, outcome.fault ? { color: colors.warning } : null]}
                  numberOfLines={1}
                >
                  {outcome.text}
                </Text>
              </View>
            );
          })}
        </View>
      )}
    </View>
  );
}

function Stat({ value, caption }: { value: string; caption: string }) {
  return (
    <View style={styles.statCell}>
      <Text style={styles.statValue} numberOfLines={1} adjustsFontSizeToFit>
        {value}
      </Text>
      <Text style={styles.caption}>{caption}</Text>
    </View>
  );
}

const AXIS_Y_WIDTH = 30;

const styles = StyleSheet.create({
  container: {
    gap: spacing.lg,
    paddingBottom: spacing.lg,
  },
  loading: {
    paddingVertical: spacing.xl,
    alignItems: 'center',
    gap: spacing.sm,
  },
  caption: {
    color: colors.textMuted,
    fontFamily: fonts.mono,
    fontSize: typeScale.monoSM,
    letterSpacing: tracking.monoCaps,
  },
  hero: {
    alignItems: 'center',
    gap: spacing.xxs,
  },
  heroEyebrow: {
    color: colors.textMuted,
    fontFamily: fonts.mono,
    fontSize: typeScale.monoSM,
    letterSpacing: tracking.monoCaps,
  },
  heroRow: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    justifyContent: 'center',
    gap: spacing.xs,
    alignSelf: 'stretch',
  },
  heroNumeric: {
    flexShrink: 1,
    color: colors.textDisplay,
    fontFamily: fonts.display,
    fontSize: 88,
    lineHeight: 92,
    letterSpacing: -3,
    fontVariant: ['tabular-nums'],
  },
  heroUnit: {
    color: colors.textMuted,
    fontFamily: fonts.display,
    fontSize: typeScale.titleMD,
    marginBottom: spacing.md,
  },
  heroSub: {
    color: colors.textMuted,
    fontFamily: fonts.mono,
    fontSize: typeScale.monoSM,
    letterSpacing: tracking.monoCaps,
  },
  statusRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.xs,
    borderWidth: hairline,
    borderColor: colors.borderHairline,
    paddingVertical: spacing.sm,
    paddingHorizontal: spacing.sm,
  },
  statusDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  statusText: {
    flexShrink: 1,
    color: colors.textBody,
    fontFamily: fonts.mono,
    fontSize: typeScale.monoLG,
    letterSpacing: tracking.monoCaps,
  },
  errorLine: {
    color: colors.danger,
    fontFamily: fonts.mono,
    fontSize: typeScale.monoSM,
    letterSpacing: tracking.monoCaps,
  },
  emptyNote: {
    color: colors.textMuted,
    fontFamily: fonts.mono,
    fontSize: typeScale.monoSM,
    letterSpacing: tracking.monoCaps,
    lineHeight: 16,
    textAlign: 'center',
  },
  statGrid: {
    borderTopWidth: hairline,
    borderTopColor: colors.borderHairline,
  },
  statRow: {
    flexDirection: 'row',
    gap: spacing.sm,
    paddingVertical: spacing.md,
  },
  statRowDivider: {
    borderTopWidth: hairline,
    borderTopColor: colors.borderHairline,
    borderBottomWidth: hairline,
    borderBottomColor: colors.borderHairline,
  },
  statCell: {
    flex: 1,
    gap: spacing.xxs,
  },
  statValue: {
    color: colors.textDisplay,
    fontFamily: fonts.display,
    fontSize: typeScale.titleMD,
    letterSpacing: tracking.displayNormal,
    fontVariant: ['tabular-nums'],
  },
  chartBlock: {
    gap: spacing.sm,
  },
  chartHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  rangeRow: {
    flexDirection: 'row',
    gap: spacing.xxs,
  },
  rangeChip: {
    borderWidth: hairline,
    borderColor: colors.borderStrong,
    paddingVertical: spacing.xxs,
    paddingHorizontal: spacing.xs,
  },
  rangeChipActive: {
    borderColor: colors.textDisplay,
  },
  rangeLabel: {
    color: colors.textMuted,
    fontFamily: fonts.mono,
    fontSize: typeScale.monoSM,
    letterSpacing: tracking.monoCaps,
  },
  rangeLabelActive: {
    color: colors.textDisplay,
  },
  readout: {
    flexDirection: 'row',
    alignItems: 'baseline',
    gap: spacing.sm,
    minHeight: 30,
  },
  readoutValue: {
    color: colors.textDisplay,
    fontFamily: fonts.display,
    fontSize: typeScale.titleLG,
    letterSpacing: tracking.displayNormal,
    fontVariant: ['tabular-nums'],
  },
  readoutUnit: {
    color: colors.textMuted,
    fontSize: typeScale.bodySM,
    letterSpacing: 0,
  },
  readoutCaption: {
    color: colors.textBody,
    fontFamily: fonts.mono,
    fontSize: typeScale.monoLG,
    letterSpacing: tracking.monoCaps,
  },
  plot: {
    flexDirection: 'row',
  },
  plotArea: {
    flex: 1,
    borderBottomWidth: hairline,
    borderBottomColor: colors.borderStrong,
  },
  gridLine: {
    position: 'absolute',
    left: 0,
    right: 0,
    height: hairline,
    backgroundColor: colors.borderHairline,
  },
  barRow: {
    flexDirection: 'row',
    alignItems: 'flex-end',
  },
  barSlot: {
    flex: 1,
    height: '100%',
    alignItems: 'center',
    justifyContent: 'flex-end',
  },
  bar: {
    width: '64%',
  },
  barNarrow: {
    width: '56%',
  },
  axisY: {
    width: AXIS_Y_WIDTH,
    justifyContent: 'space-between',
    alignItems: 'flex-end',
    // Centre the top/bottom labels on their gridlines.
    marginVertical: -6,
  },
  axisYSpacer: {
    width: AXIS_Y_WIDTH,
  },
  axisText: {
    color: colors.textMuted,
    fontFamily: fonts.mono,
    fontSize: 9,
    lineHeight: 12,
  },
  axisX: {
    flexDirection: 'row',
    height: 14,
  },
  axisTextX: {
    color: colors.textMuted,
    fontFamily: fonts.mono,
    fontSize: 9,
    lineHeight: 12,
  },
  axisXTrack: {
    flex: 1,
  },
  axisDayLabel: {
    position: 'absolute',
    top: 0,
    width: 56,
    marginLeft: -28,
    textAlign: 'center',
  },
  axisQuarter: {
    flex: 1,
  },
  footnote: {
    color: colors.textMuted,
    fontFamily: fonts.mono,
    fontSize: typeScale.monoSM,
    letterSpacing: tracking.monoCaps,
  },
  runs: {
    gap: spacing.xs,
  },
  runRow: {
    flexDirection: 'row',
    alignItems: 'baseline',
    gap: spacing.md,
    paddingVertical: spacing.sm,
    borderTopWidth: hairline,
    borderTopColor: colors.borderHairline,
  },
  runTs: {
    width: 104,
    color: colors.textMuted,
    fontFamily: fonts.mono,
    fontSize: typeScale.monoSM,
    letterSpacing: tracking.monoCaps,
  },
  runDuration: {
    width: 64,
    color: colors.textDisplay,
    fontFamily: fonts.mono,
    fontSize: typeScale.monoLG,
    letterSpacing: tracking.monoCaps,
  },
  runNote: {
    flex: 1,
    textAlign: 'right',
    color: colors.textBody,
    fontFamily: fonts.mono,
    fontSize: typeScale.monoSM,
    letterSpacing: tracking.monoCaps,
  },
});
