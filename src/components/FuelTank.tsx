// See-through fuel tank for the dashboard.
//
// Shows the estimated fuel level as liquid in a translucent tank, modelled on
// the red Sitepulse fuel caddy, and lets the owner set it: drag the level up
// or down on the tank (or use the − / + / Full buttons), then Save.
//
// The unit has no fuel sensor. The level is whatever the owner last set,
// minus burn estimated from engine run time (lib/fuelModel). Saving a level
// writes a `fuel.refuel` event with method 'set', which re-anchors the model
// without feeding burn-rate calibration (nobody measured what was poured).
//
// Drawn with plain Views so it needs no SVG dependency.

import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Animated,
  Easing,
  PanResponder,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useFuelModel } from '../hooks/useFuelModel';
import { updateFuelSettings } from '../firebase/fuel';
import { colors, fonts, hairline, spacing, tracking, typeScale } from '../theme';

const TANK_W = 132;
const TANK_H = 196;
const STEP_GAL = 0.5;
const TANK_SIZES = [5, 15, 30];
// Gasoline, not the theme's warning amber: amber is reserved for "low".
const FUEL = '232, 196, 104';
// The caddy's red, kept faint so status colours still read. Not the theme's
// danger red, and never used to signal a state.
const CADDY = '214, 48, 31';

type FuelTankProps = {
  unitId: string | null;
  disabled?: boolean;
};

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function snap(gal: number, tank: number): number {
  return clamp(Math.round(gal / STEP_GAL) * STEP_GAL, 0, tank);
}

function gal(v: number): string {
  return Number.isInteger(v) ? String(v) : v.toFixed(1);
}

function runway(days: number | null): string | null {
  if (days === null || !isFinite(days)) return null;
  if (days < 1) return `~${Math.max(1, Math.round(days * 24))} hr of fuel`;
  if (days > 60) return '60+ days of fuel';
  return `~${days.toFixed(days < 10 ? 1 : 0)} days of fuel`;
}

// One bubble rising through the fuel while the engine is drawing on it.
function Bubble({ left, delay, travel }: { left: number; delay: number; travel: number }) {
  const t = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    const loop = Animated.loop(
      Animated.sequence([
        Animated.delay(delay),
        Animated.timing(t, {
          toValue: 1,
          duration: 2600,
          easing: Easing.out(Easing.quad),
          useNativeDriver: true,
        }),
      ]),
    );
    loop.start();
    return () => loop.stop();
  }, [t, delay]);
  return (
    <Animated.View
      pointerEvents="none"
      style={[
        styles.bubble,
        {
          left,
          opacity: t.interpolate({ inputRange: [0, 0.15, 0.85, 1], outputRange: [0, 0.7, 0.5, 0] }),
          transform: [{ translateY: t.interpolate({ inputRange: [0, 1], outputRange: [0, -travel] }) }],
        },
      ]}
    />
  );
}

function Btn({
  label,
  onPress,
  primary,
  disabled,
  accessibilityLabel,
}: {
  label: string;
  onPress: () => void;
  primary?: boolean;
  disabled?: boolean;
  accessibilityLabel?: string;
}) {
  return (
    <Pressable
      onPress={disabled ? undefined : onPress}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityState={{ disabled: !!disabled }}
      style={({ pressed }) => [
        styles.btn,
        primary ? styles.btnPrimary : null,
        pressed && !disabled ? styles.btnPressed : null,
        disabled ? styles.btnDisabled : null,
      ]}
    >
      <Text style={[styles.btnText, primary ? styles.btnTextPrimary : null]}>
        {label.toUpperCase()}
      </Text>
    </Pressable>
  );
}

export function FuelTank({ unitId, disabled }: FuelTankProps) {
  const { model, settings, setLevel, loading } = useFuelModel(unitId);
  const tank = settings.tankGallons > 0 ? settings.tankGallons : 30;
  const level = model.level;

  // `draft` is a level the user has dragged or stepped to but not yet saved.
  const [draft, setDraft] = useState<number | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sizing, setSizing] = useState(false);

  // A different unit, or a different tank size, invalidates an unsaved draft.
  useEffect(() => {
    setDraft(null);
    setError(null);
    setSizing(false);
  }, [unitId, tank]);

  const shown = draft ?? level ?? 0;
  const pct = clamp(shown / tank, 0, 1);

  // The liquid eases to its new height; while dragging it tracks the finger.
  const fill = useRef(new Animated.Value(pct)).current;
  const dragging = useRef(false);
  useEffect(() => {
    if (dragging.current) {
      fill.setValue(pct);
      return;
    }
    const a = Animated.timing(fill, {
      toValue: pct,
      duration: 450,
      easing: Easing.out(Easing.cubic),
      useNativeDriver: false,
    });
    a.start();
    return () => a.stop();
  }, [pct, fill]);

  const tankRef = useRef(tank);
  tankRef.current = tank;
  const canEdit = !disabled && !!unitId && !saving;
  const canEditRef = useRef(canEdit);
  canEditRef.current = canEdit;

  const pan = useMemo(() => {
    const fromY = (y: number) => snap((1 - clamp(y / TANK_H, 0, 1)) * tankRef.current, tankRef.current);
    return PanResponder.create({
      onStartShouldSetPanResponder: () => canEditRef.current,
      onMoveShouldSetPanResponder: () => canEditRef.current,
      onPanResponderTerminationRequest: () => false,
      onPanResponderGrant: (e) => {
        dragging.current = true;
        setError(null);
        setDraft(fromY(e.nativeEvent.locationY));
      },
      onPanResponderMove: (e) => setDraft(fromY(e.nativeEvent.locationY)),
      onPanResponderRelease: () => { dragging.current = false; },
      onPanResponderTerminate: () => { dragging.current = false; },
    });
  }, []);

  const step = (delta: number) => {
    setError(null);
    setDraft(snap((draft ?? level ?? 0) + delta, tank));
  };

  const save = async () => {
    if (draft === null || !canEdit) return;
    setSaving(true);
    setError(null);
    try {
      await setLevel(draft);
      setDraft(null);
    } catch (e) {
      console.warn('[fuel-tank] save failed', e);
      setError('Could not save  ·  check your connection');
    } finally {
      setSaving(false);
    }
  };

  const pickSize = async (size: number) => {
    setSizing(false);
    if (!unitId || size === tank) return;
    try {
      await updateFuelSettings(unitId, { tankGallons: size });
    } catch (e) {
      console.warn('[fuel-tank] tank size save failed', e);
      setError('Could not save the tank size');
    }
  };

  const editing = draft !== null;
  const unknown = level === null && !editing;
  const low = !editing && (model.alert === 'low' || model.alert === 'empty');
  const stale = !editing && model.alert === 'stale';
  const liquid = low ? '245, 158, 11' : FUEL;
  const outline = !editing && model.alert === 'empty' ? colors.danger : `rgba(${CADDY}, 0.6)`;

  const status = editing
    ? 'Not saved yet'
    : unknown
      ? 'Drag the level to what is in the tank'
      : stale
        ? 'Level unknown  ·  set what is in the tank'
        : model.alert === 'empty'
          ? 'Estimated empty'
          : runway(model.runwayDays) ?? (model.engineRunning ? 'Engine running' : 'Estimated from engine run time');

  const ticks = [0.25, 0.5, 0.75];

  return (
    <View style={styles.wrap}>
      <View style={styles.header}>
        <Text style={styles.eyebrow}>FUEL</Text>
        <Pressable
          onPress={disabled ? undefined : () => setSizing((s) => !s)}
          accessibilityRole="button"
          accessibilityLabel={`Tank size ${gal(tank)} gallons. Tap to change.`}
          hitSlop={8}
        >
          <Text style={styles.eyebrowLink}>{`${gal(tank)} GAL TANK  ·  CHANGE`}</Text>
        </Pressable>
      </View>

      {sizing ? (
        <View style={styles.sizeRow}>
          {TANK_SIZES.map((s) => (
            <Btn key={s} label={`${s} gal`} primary={s === tank} onPress={() => pickSize(s)} />
          ))}
        </View>
      ) : null}

      <View style={styles.row}>
        {/* The tank: filler cap on top, translucent body, liquid inside. */}
        <View style={styles.tankCol}>
          {/* Carry handle, filler cap and pump, as on the caddy. */}
          <View style={styles.hardware} pointerEvents="none">
            <View style={styles.handle} />
            <View style={styles.cap} />
            <View style={styles.pump}>
              <View style={styles.pumpHead} />
            </View>
          </View>
          <View
            style={[styles.tank, { borderColor: outline }]}
            accessibilityRole="adjustable"
            accessibilityLabel={
              unknown ? 'Fuel level not set' : `Fuel ${gal(shown)} of ${gal(tank)} gallons`
            }
            {...pan.panHandlers}
          >
            {/* Painted band on the tank wall; the fuel shows in front of it. */}
            <View pointerEvents="none" style={styles.stripe}>
              <Text style={styles.stripeText}>SITEPULSE</Text>
            </View>

            <Animated.View
              pointerEvents="none"
              style={[
                styles.liquid,
                {
                  backgroundColor: `rgba(${liquid}, 0.34)`,
                  height: fill.interpolate({ inputRange: [0, 1], outputRange: [0, TANK_H - 2] }),
                },
              ]}
            >
              {/* Surface line, and a deeper band low in the tank for depth. */}
              <View style={[styles.surface, { backgroundColor: `rgba(${liquid}, 0.95)` }]} />
              <View style={[styles.meniscus, { backgroundColor: `rgba(${liquid}, 0.22)` }]} />
              {[0.75, 0.5, 0.25].map((h) => (
                <View
                  key={h}
                  style={[styles.depth, { height: `${h * 100}%`, backgroundColor: `rgba(${liquid}, 0.07)` }]}
                />
              ))}
              {model.engineRunning && !editing && pct > 0.12 ? (
                <>
                  <Bubble left={TANK_W * 0.28} delay={0} travel={TANK_H * pct * 0.8} />
                  <Bubble left={TANK_W * 0.55} delay={900} travel={TANK_H * pct * 0.65} />
                  <Bubble left={TANK_W * 0.72} delay={1700} travel={TANK_H * pct * 0.75} />
                </>
              ) : null}
            </Animated.View>

            {ticks.map((t) => (
              <View key={t} pointerEvents="none" style={[styles.tick, { bottom: (TANK_H - 2) * t }]}>
                <View style={styles.tickMark} />
                <Text style={styles.tickText}>{gal(Math.round(tank * t * 10) / 10)}</Text>
              </View>
            ))}

            {/* Light catching the glass. */}
            <View pointerEvents="none" style={styles.sheen} />
            <View pointerEvents="none" style={styles.sheenThin} />
          </View>
        </View>

        <View style={styles.side}>
          <View style={styles.readRow}>
            <Text style={[styles.big, unknown ? styles.bigMuted : null]}>
              {unknown ? '—' : gal(Math.round(shown * 10) / 10)}
            </Text>
            <Text style={styles.unit}>GAL</Text>
          </View>
          <Text style={styles.sub}>
            {unknown ? `of ${gal(tank)} gal` : `${Math.round(pct * 100)}% of ${gal(tank)} gal`}
          </Text>
          <Text style={[styles.status, low || stale ? styles.statusWarn : null]}>{status}</Text>

          <View style={styles.btnRow}>
            <Btn label="−" accessibilityLabel="One gallon less" onPress={() => step(-1)} disabled={!canEdit} />
            <Btn label="+" accessibilityLabel="One gallon more" onPress={() => step(1)} disabled={!canEdit} />
            <Btn label="Full" onPress={() => { setError(null); setDraft(tank); }} disabled={!canEdit} />
          </View>

          {editing ? (
            <View style={styles.btnRow}>
              <Btn label={saving ? 'Saving…' : `Save ${gal(draft as number)} gal`} primary onPress={save} disabled={!canEdit} />
              <Btn label="Cancel" onPress={() => { setDraft(null); setError(null); }} disabled={saving} />
            </View>
          ) : null}

          {error ? <Text style={styles.error}>{error}</Text> : null}
          {!editing && !error && !loading && !unknown ? (
            <Text style={styles.hint}>Drag the level on the tank to correct it</Text>
          ) : null}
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
    padding: spacing.sm,
    gap: spacing.sm,
  },
  header: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  eyebrow: {
    color: colors.textMuted,
    fontFamily: fonts.monoMedium,
    fontSize: typeScale.monoSM,
    letterSpacing: tracking.monoCaps,
  },
  eyebrowLink: {
    color: colors.textBody,
    fontFamily: fonts.monoMedium,
    fontSize: typeScale.monoSM,
    letterSpacing: tracking.monoCaps,
  },
  sizeRow: {
    flexDirection: 'row',
    gap: spacing.xs,
  },
  row: {
    flexDirection: 'row',
    gap: spacing.md,
    alignItems: 'flex-end',
  },
  tankCol: {
    alignItems: 'flex-start',
  },
  hardware: {
    width: TANK_W,
    height: 26,
    flexDirection: 'row',
    alignItems: 'flex-end',
  },
  handle: {
    width: 46,
    height: 18,
    marginLeft: 6,
    borderWidth: 2,
    borderBottomWidth: 0,
    borderColor: `rgba(${CADDY}, 0.6)`,
  },
  cap: {
    width: 20,
    height: 8,
    marginLeft: 12,
    borderWidth: hairline,
    borderBottomWidth: 0,
    borderColor: colors.borderStrong,
    backgroundColor: 'rgba(255,255,255,0.08)',
  },
  pump: {
    width: 5,
    height: 26,
    marginLeft: 24,
    backgroundColor: 'rgba(255,255,255,0.14)',
  },
  pumpHead: {
    position: 'absolute',
    top: 0,
    left: -6,
    width: 17,
    height: 9,
    borderWidth: hairline,
    borderColor: colors.borderStrong,
    backgroundColor: 'rgba(255,255,255,0.08)',
  },
  stripe: {
    position: 'absolute',
    left: 0,
    right: 0,
    top: '33%',
    height: 18,
    backgroundColor: 'rgba(0,0,0,0.5)',
    justifyContent: 'center',
    paddingLeft: 8,
  },
  stripeText: {
    color: 'rgba(255,255,255,0.7)',
    fontFamily: fonts.display,
    fontSize: 10,
    letterSpacing: 1.4,
  },
  meniscus: {
    position: 'absolute',
    top: 2,
    left: 0,
    right: 0,
    height: 5,
  },
  tank: {
    width: TANK_W,
    height: TANK_H,
    borderWidth: hairline,
    backgroundColor: `rgba(${CADDY}, 0.11)`,
    overflow: 'hidden',
    justifyContent: 'flex-end',
    // Web: keep a vertical drag on the tank from scrolling the page.
    ...({ touchAction: 'none', cursor: 'ns-resize', userSelect: 'none' } as object),
  },
  liquid: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    overflow: 'hidden',
  },
  surface: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    height: 2,
  },
  depth: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
  },
  bubble: {
    position: 'absolute',
    bottom: 4,
    width: 5,
    height: 5,
    borderRadius: 3,
    borderWidth: hairline,
    borderColor: 'rgba(255,255,255,0.55)',
  },
  tick: {
    position: 'absolute',
    right: 0,
    flexDirection: 'row-reverse',
    alignItems: 'center',
    gap: 4,
    height: 12,
    marginBottom: -6,
  },
  tickMark: {
    width: 10,
    height: hairline,
    backgroundColor: 'rgba(255,255,255,0.4)',
  },
  tickText: {
    color: 'rgba(255,255,255,0.55)',
    fontFamily: fonts.mono,
    fontSize: 9,
  },
  sheen: {
    position: 'absolute',
    top: 0,
    bottom: 0,
    left: 10,
    width: 14,
    backgroundColor: 'rgba(255,255,255,0.05)',
  },
  sheenThin: {
    position: 'absolute',
    top: 0,
    bottom: 0,
    left: 30,
    width: 3,
    backgroundColor: 'rgba(255,255,255,0.07)',
  },
  side: {
    flex: 1,
    gap: spacing.xs,
    minHeight: TANK_H,
    justifyContent: 'flex-end',
  },
  readRow: {
    flexDirection: 'row',
    alignItems: 'baseline',
    gap: spacing.xs,
  },
  big: {
    color: colors.textDisplay,
    fontFamily: fonts.display,
    fontSize: typeScale.displayLG,
    letterSpacing: tracking.displayTight,
    lineHeight: typeScale.displayLG + 2,
    fontVariant: ['tabular-nums'],
  },
  bigMuted: {
    color: colors.textMuted,
  },
  unit: {
    color: colors.textBody,
    fontFamily: fonts.monoMedium,
    fontSize: typeScale.monoLG,
    letterSpacing: tracking.monoCaps,
  },
  sub: {
    color: colors.textBody,
    fontFamily: fonts.mono,
    fontSize: typeScale.monoLG,
    letterSpacing: tracking.monoCaps,
    textTransform: 'uppercase',
  },
  status: {
    color: colors.textBody,
    fontFamily: fonts.bodyRegular,
    fontSize: typeScale.bodySM,
    lineHeight: 18,
  },
  statusWarn: {
    color: colors.warning,
  },
  hint: {
    color: colors.textMuted,
    fontFamily: fonts.bodyRegular,
    fontSize: typeScale.bodySM,
  },
  error: {
    color: colors.danger,
    fontFamily: fonts.bodyRegular,
    fontSize: typeScale.bodySM,
  },
  btnRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.xs,
  },
  btn: {
    minHeight: 44,
    minWidth: 44,
    paddingHorizontal: spacing.sm,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: hairline,
    borderColor: colors.borderStrong,
  },
  btnPrimary: {
    backgroundColor: colors.ctaFill,
    borderColor: colors.ctaFill,
  },
  btnPressed: {
    opacity: 0.7,
  },
  btnDisabled: {
    opacity: 0.4,
  },
  btnText: {
    color: colors.textDisplay,
    fontFamily: fonts.monoMedium,
    fontSize: typeScale.monoLG,
    letterSpacing: tracking.buttonCaps,
  },
  btnTextPrimary: {
    color: colors.ctaText,
  },
});
