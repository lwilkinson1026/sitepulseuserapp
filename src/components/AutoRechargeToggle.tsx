// The one engine setting a user needs: should the unit look after its own
// battery, yes or no.
//
// ON  = the Pi's engine supervisor starts the engine when the battery is low
//       and stops it when charged (config/charge.enabled, the same switch the
//       old Schedule tab wrote).
// OFF = the engine only runs when someone starts it.
//
// There are no quiet hours: when this is ON the engine may start at any time.

import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { colors, fonts, hairline, spacing, tracking, typeScale } from '../theme';

type AutoRechargeToggleProps = {
  enabled: boolean;
  onChange: (next: boolean) => void;
  disabled?: boolean;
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
}: AutoRechargeToggleProps) {
  return (
    <View style={styles.wrap}>
      <View style={styles.row}>
        <View style={styles.copy}>
          <Text style={styles.title}>AUTO RECHARGE</Text>
          <Text style={styles.detail}>
            {enabled
              ? 'Engine starts itself whenever the battery is low, day or night, and stops when charged.'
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
});
