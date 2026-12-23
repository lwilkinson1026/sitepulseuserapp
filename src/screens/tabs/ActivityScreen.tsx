import React, { useState } from 'react';
import {
  ActivityIndicator,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import {
  BillingPanel,
  EnginePanel,
  Eyebrow,
  FigCaption,
  FuelPanel,
  Screen,
  SecondaryCTA,
} from '../../components';
import { useAuth } from '../../hooks/AuthContext';
import { useUnitEvents, type EventEntry } from '../../hooks/useUnitEvents';
import type { EventKind } from '../../firebase/types';
import { colors, fonts, hairline, spacing, tracking, typeScale } from '../../theme';
import { useActiveUnit } from '../../hooks/ActiveUnitContext';

// The unit's usage page, top to bottom: billing (rentals only), the engine
// hour meter and run patterns, the fuel dashboard, then the raw
// reverse-chronological event log backed by units/{unitId}/events.
// All times are shown in the unit's timezone, not the phone's.

// Rows of the event log shown before "show all".
const LOG_PREVIEW = 12;

// Display labels for each EventKind. Kept here (rather than in types.ts)
// because mapping is purely a presentation concern.
const KIND_LABEL: Record<EventKind, string> = {
  motion:           'MOTION',
  'soc.critical':   'LOW SOC ALERT',
  'engine.start':   'ENGINE STARTED',
  'engine.stop':    'ENGINE STOPPED',
  'light.toggled':  'LIGHT TOGGLED',
  'sentry.armed':   'SENTRY ARMED',
  'sentry.disarmed':'SENTRY DISARMED',
  'theft.tripped':  'THEFT ALERT',
  'system.online':  'SYSTEM ONLINE',
  'system.offline': 'SYSTEM OFFLINE',
  'fuel.refuel':    'REFUELED',
  'fuel.low':       'LOW FUEL',
  'fuel.empty':     'OUT OF FUEL',
  'bot.command':    'FLEET BOT',
  'schedule.decision': 'SCHEDULE',
  'sentry.scare':   'SENTRY SCARE',
  'battery.low':    'BATTERY LOW',
  'ac.cutoff':      'AC OFF  ·  LOW BATTERY',
  'ac.restored':    'AC BACK ON',
  'ac.cutoff_unconfirmed': 'AC CUTOFF NOT CONFIRMED',
};

// Pull a one-line summary out of the event payload. Different event kinds
// stuff different shapes in here; we surface only the ones we know about
// and gracefully fall through to a generic JSON-ish line for unknown kinds.
function summarize(event: EventEntry): string {
  const p = (event.payload ?? {}) as Record<string, unknown>;
  switch (event.kind) {
    case 'motion':
      return event.clipPath ? 'CLIP RECORDED' : 'NO CLIP';
    case 'soc.critical': {
      const soc = typeof p.soc === 'number' ? `${Math.round(p.soc)}%` : '—';
      return `SOC ${soc}`;
    }
    case 'engine.start':
    case 'engine.stop': {
      const reason = typeof p.reason === 'string' ? p.reason.toUpperCase() : null;
      return reason ?? (event.source === 'app' ? 'MANUAL' : 'AUTO');
    }
    case 'schedule.decision': {
      const desired = p.desired === 'run' ? 'WANTS RUN' : 'WANTS IDLE';
      const reason = typeof p.reason === 'string' ? `  ·  ${p.reason.toUpperCase()}` : '';
      return `${desired}${reason}`;
    }
    case 'sentry.scare':
      return typeof p.phase === 'string' ? p.phase.toUpperCase() : '—';
    case 'bot.command': {
      const tool = typeof p.tool === 'string' ? p.tool.replace(/_/g, ' ').toUpperCase() : 'COMMAND';
      const why = typeof p.reason === 'string' ? `  ·  ${p.reason}` : '';
      return `${tool}${why}`;
    }
    case 'light.toggled': {
      const mode = typeof p.mode === 'string' ? p.mode.toUpperCase() : '—';
      return `MODE ${mode}`;
    }
    case 'sentry.armed':
    case 'sentry.disarmed':
      return event.source === 'app' ? 'BY USER' : 'BY SYSTEM';
    case 'theft.tripped':
      return 'GEOFENCE BREACHED';
    case 'fuel.refuel': {
      const method = p.method === 'add' ? 'ADDED' : 'FILLED';
      const gallons = typeof p.gallons === 'number' ? `${p.gallons} GAL` : null;
      return gallons ? `${method} · ${gallons}` : method;
    }
    case 'fuel.low':
    case 'fuel.empty': {
      const level = typeof p.level === 'number' ? `${p.level.toFixed(1)} GAL` : null;
      return level ?? '—';
    }
    case 'system.online':
    case 'system.offline':
      // Streamer reuses system.online for camera lifecycle — pull action if set.
      return typeof p.action === 'string' ? p.action.toUpperCase() : '—';
    default:
      return '';
  }
}

function formatTs(event: EventEntry, timeZone: string | undefined): string {
  const d = event.at?.toDate ? event.at.toDate() : null;
  if (!d) return '—';
  const format = (tz: string | undefined) => {
    const day = (x: Date) =>
      x.toLocaleDateString('en-US', { timeZone: tz, year: 'numeric', month: 'short', day: 'numeric' });
    if (day(d) === day(new Date())) {
      return d.toLocaleTimeString([], {
        timeZone: tz, hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
      });
    }
    // Yesterday or earlier — keep the calendar day visible.
    return d.toLocaleString([], {
      timeZone: tz, month: 'short', day: 'numeric',
      hour: '2-digit', minute: '2-digit', hour12: false,
    }).toUpperCase();
  };
  try {
    return format(timeZone);
  } catch {
    return format(undefined); // unknown zone id — fall back to the device's
  }
}

export function ActivityScreen() {
  const { unitId, unit } = useActiveUnit();
  const { signOutNow, user } = useAuth();
  const events = useUnitEvents(unitId, { pageSize: 50 });
  const [showAll, setShowAll] = useState(false);
  const timeZone = unit?.regionTimezone || undefined;
  const visible = showAll ? events.events : events.events.slice(0, LOG_PREVIEW);

  return (
    <Screen>
      <ScrollView
        contentContainerStyle={styles.scroll}
        showsVerticalScrollIndicator={false}
      >
        <View style={styles.header}>
          <Eyebrow parts={unitId ? ['05 / Activity', unitId] : ['05 / Activity']} />
        </View>

        <BillingPanel unitId={unitId} />

        <View style={styles.section}>
          <EnginePanel unitId={unitId} timeZone={timeZone} />
        </View>

        <View style={[styles.section, styles.sectionGap]}>
          <FuelPanel unitId={unitId} timeZone={timeZone} />
        </View>

        <View style={styles.listHeader}>
          <Eyebrow parts={['Event log', `Last ${events.events.length}`]} />
        </View>

        <View style={styles.list}>
          {events.loading ? (
            <View style={styles.loading}>
              <ActivityIndicator color={colors.textMuted} />
            </View>
          ) : events.error ? (
            <Text style={styles.empty}>
              COULD NOT LOAD EVENTS{'\n'}{events.error.message.toUpperCase()}
            </Text>
          ) : events.events.length === 0 ? (
            <Text style={styles.empty}>NO EVENTS YET</Text>
          ) : (
            visible.map((evt) => (
              <View key={evt.id} style={styles.row}>
                <Text style={styles.ts}>{formatTs(evt, timeZone)}</Text>
                <View style={styles.entry}>
                  <Text style={styles.kind}>
                    {KIND_LABEL[evt.kind] ?? evt.kind.toUpperCase()}
                  </Text>
                  <Text style={styles.body}>{summarize(evt)}</Text>
                </View>
              </View>
            ))
          )}
        </View>

        {events.events.length > LOG_PREVIEW && (
          <View style={styles.more}>
            <SecondaryCTA
              label={showAll ? 'Show fewer' : `Show all ${events.events.length}`}
              onPress={() => setShowAll((v) => !v)}
            />
          </View>
        )}

        <View style={styles.account}>
          <Text style={styles.accountLabel}>SIGNED IN AS</Text>
          <Text style={styles.accountValue}>{user?.email ?? '—'}</Text>
          <View style={{ marginTop: spacing.md }}>
            <SecondaryCTA label="Sign out" onPress={signOutNow} />
          </View>
        </View>

        <View style={styles.footer}>
          <FigCaption number={5} label="Activity" detail={unitId ?? undefined} />
        </View>
      </ScrollView>
    </Screen>
  );
}

const styles = StyleSheet.create({
  scroll: {
    paddingTop: spacing.md,
    paddingBottom: spacing.xxl,
  },
  header: { paddingTop: spacing.md, paddingBottom: spacing.lg },
  section: {
    paddingBottom: spacing.lg,
    borderBottomWidth: hairline,
    borderBottomColor: colors.borderHairline,
  },
  sectionGap: { paddingTop: spacing.lg },
  more: { paddingTop: spacing.md },
  listHeader: { paddingTop: spacing.lg, paddingBottom: spacing.sm },
  list: {
    borderTopWidth: hairline,
    borderTopColor: colors.borderHairline,
  },
  loading: {
    paddingVertical: spacing.xl,
    alignItems: 'center',
  },
  empty: {
    paddingVertical: spacing.xl,
    color: colors.textMuted,
    fontFamily: fonts.mono,
    fontSize: typeScale.monoSM,
    letterSpacing: tracking.monoCaps,
    textAlign: 'center',
  },
  row: {
    flexDirection: 'row',
    gap: spacing.md,
    paddingVertical: spacing.sm,
    borderBottomWidth: hairline,
    borderBottomColor: colors.borderHairline,
  },
  ts: {
    color: colors.textMuted,
    fontFamily: fonts.mono,
    fontSize: typeScale.monoSM,
    letterSpacing: tracking.monoCaps,
    width: 96,
  },
  entry: { flex: 1 },
  kind: {
    color: colors.textDisplay,
    fontFamily: fonts.mono,
    fontSize: typeScale.monoLG,
    letterSpacing: tracking.monoCaps,
  },
  body: {
    marginTop: 2,
    color: colors.textBody,
    fontFamily: fonts.mono,
    fontSize: typeScale.monoSM,
    letterSpacing: tracking.monoCaps,
  },
  account: {
    marginTop: spacing.xl,
    paddingTop: spacing.lg,
    borderTopWidth: hairline,
    borderTopColor: colors.borderHairline,
  },
  accountLabel: {
    color: colors.textMuted,
    fontFamily: fonts.mono,
    fontSize: typeScale.monoSM,
    letterSpacing: tracking.monoCaps,
  },
  accountValue: {
    marginTop: spacing.xxs,
    color: colors.textDisplay,
    fontFamily: fonts.bodyMedium,
    fontSize: typeScale.bodyLG,
  },
  footer: { paddingVertical: spacing.md },
});
