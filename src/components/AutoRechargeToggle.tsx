// The one engine setting a user needs: should the unit look after its own
// battery, yes or no.
//
// ON  = the Pi's engine supervisor starts the engine when the battery is low
//       and stops it when charged (config/charge.enabled, the same switch the
//       old Schedule tab wrote).
// OFF = the engine only runs when someone starts it.
//
// Quiet hours are a leftover from the Schedule tab that the supervisor still
// honours. They are surfaced here, with a way to remove them, so "ON" never
// silently means "on, except overnight".

import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { colors, fonts, hairline, spacing, tracking, typeScale } from '../theme';

type AutoRechargeToggleProps = {
  enabled: boolean;
  onChange: (next: boolean) => void;
  disabled?: boolean;
  /** Set when quiet hours are configured, e.g. { start: '21:00', end: '07:00' }. */
  quietHours?: { start: string; end: string } | null;
  onClearQuietHours?: () => void;
};

function Segment({
  label,
  active,
  onPress,
  disabled,
}: {
  label: string;
  active: boolean;
  onPress: () => void;
  disabled?: boolean;
}) {
  return (
    <Pressable
      onPress={disabled || active ? undefined : onPress}
      accessibilityRole="radio"
      accessibilityState={{ checked: active, disabled: !!disabled }}
      accessibilityLabel={`Auto recharge ${label}`}
      style={[styles.segment, active ? styles.segmentActive : null]}
    >
      <Text style={[styles.segmentLabel, active ? styles.segmentLabelActive : null]}>
        {label}
      </Text>
    </Pressable>
  );
}

export function AutoRechargeToggle({
  enabled,
  onChange,
  disabled,
  quietHours,
  onClearQuietHours,
}: AutoRechargeToggleProps) {
  return (
    <View style={styles.wrap}>
      <View style={styles.row}>
        <View style={styles.copy}>
          <Text style={styles.title}>AUTO RECHARGE</Text>
          <Text style={styles.detail}>
            {enabled
              ? 'Engine starts itself when the battery is low and stops when charged.'
              : 'Engine only runs when you start it.'}
          </Text>
        </View>
        <View
          style={[styles.control, disabled ? styles.controlDisabled : null]}
          accessibilityRole="radiogroup"
        >
          <Segment label="ON" active={enabled} onPress={() => onChange(true)} disabled={disabled} />
          <Segment label="OFF" active={!enabled} onPress={() => onChange(false)} disabled={disabled} />
        </View>
      </View>

      {enabled && quietHours ? (
        <View style={styles.quiet}>
          <Text style={styles.quietText}>
            {`QUIET HOURS ${quietHours.start} TO ${quietHours.end}  ·  NO AUTO START`}
          </Text>
          {onClearQuietHours ? (
            <Pressable
              onPress={onClearQuietHours}
              accessibilityRole="button"
              accessibilityLabel="Remove quiet hours"
              style={styles.quietAction}
            >
              <Text style={styles.quietActionLabel}>REMOVE</Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: {
    borderWidth: hairline,
    borderColor: colors.borderHairline,
    backgroundColor: colors.surface,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    padding: spacing.sm,
  },
  copy: {
    flex: 1,
    gap: spacing.xxs,
  },
  title: {
    color: colors.textDisplay,
    fontFamily: fonts.monoMedium,
    fontSize: typeScale.monoLG,
    letterSpacing: tracking.monoCaps,
  },
  detail: {
    color: colors.textBody,
    fontFamily: fonts.bodyRegular,
    fontSize: typeScale.bodySM,
    lineHeight: 18,
  },
  control: {
    flexDirection: 'row',
    borderWidth: hairline,
    borderColor: colors.borderStrong,
  },
  controlDisabled: {
    opacity: 0.5,
  },
  segment: {
    minWidth: 56,
    minHeight: 44,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: spacing.sm,
  },
  segmentActive: {
    backgroundColor: colors.ctaFill,
  },
  segmentLabel: {
    color: colors.textBody,
    fontFamily: fonts.monoMedium,
    fontSize: typeScale.monoLG,
    letterSpacing: tracking.buttonCaps,
  },
  segmentLabelActive: {
    color: colors.ctaText,
  },
  quiet: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
    borderTopWidth: hairline,
    borderTopColor: colors.borderHairline,
    paddingLeft: spacing.sm,
  },
  quietText: {
    flexShrink: 1,
    color: colors.warning,
    fontFamily: fonts.mono,
    fontSize: typeScale.monoSM,
    letterSpacing: tracking.monoCaps,
    paddingVertical: spacing.sm,
  },
  quietAction: {
    minHeight: 44,
    justifyContent: 'center',
    paddingHorizontal: spacing.sm,
    borderLeftWidth: hairline,
    borderLeftColor: colors.borderHairline,
  },
  quietActionLabel: {
    color: colors.textDisplay,
    fontFamily: fonts.monoMedium,
    fontSize: typeScale.monoSM,
    letterSpacing: tracking.buttonCaps,
  },
});
