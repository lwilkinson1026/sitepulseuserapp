// Fuel tank for the dashboard.
//
// Shows the estimated fuel level in a ray-traced render of the red Sitepulse
// fuel caddy, drawn with a see-through shell so the fuel inside is visible,
// and lets the owner set it: drag up or down on the tank (or use the − / + /
// Full buttons), then Save.
//
// The picture is 31 renders of the same Fusion model from the same camera,
// one per thirtieth of the tank (assets/fuel-caddy/caddy_00..30.webp). The
// level shown is the nearest one. They are all mounted at once and switched
// by opacity so dragging never waits on an image load.
//
// The unit has no fuel sensor. The level is whatever the owner last set,
// minus burn estimated from engine run time (lib/fuelModel). Saving a level
// writes a `fuel.refuel` event with method 'set', which re-anchors the model
// without feeding burn-rate calibration (nobody measured what was poured).

import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Image,
  PanResponder,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useFuelModel } from '../hooks/useFuelModel';
import { updateFuelSettings } from '../firebase/fuel';
import { DEFAULT_PRICE_PER_GALLON } from '../lib/fuelCost';
import { colors, fonts, hairline, spacing, tracking, typeScale } from '../theme';

const FRAMES = [
  require('../../assets/fuel-caddy/caddy_00.webp'),
  require('../../assets/fuel-caddy/caddy_01.webp'),
  require('../../assets/fuel-caddy/caddy_02.webp'),
  require('../../assets/fuel-caddy/caddy_03.webp'),
  require('../../assets/fuel-caddy/caddy_04.webp'),
  require('../../assets/fuel-caddy/caddy_05.webp'),
  require('../../assets/fuel-caddy/caddy_06.webp'),
  require('../../assets/fuel-caddy/caddy_07.webp'),
  require('../../assets/fuel-caddy/caddy_08.webp'),
  require('../../assets/fuel-caddy/caddy_09.webp'),
  require('../../assets/fuel-caddy/caddy_10.webp'),
  require('../../assets/fuel-caddy/caddy_11.webp'),
  require('../../assets/fuel-caddy/caddy_12.webp'),
  require('../../assets/fuel-caddy/caddy_13.webp'),
  require('../../assets/fuel-caddy/caddy_14.webp'),
  require('../../assets/fuel-caddy/caddy_15.webp'),
  require('../../assets/fuel-caddy/caddy_16.webp'),
  require('../../assets/fuel-caddy/caddy_17.webp'),
  require('../../assets/fuel-caddy/caddy_18.webp'),
  require('../../assets/fuel-caddy/caddy_19.webp'),
  require('../../assets/fuel-caddy/caddy_20.webp'),
  require('../../assets/fuel-caddy/caddy_21.webp'),
  require('../../assets/fuel-caddy/caddy_22.webp'),
  require('../../assets/fuel-caddy/caddy_23.webp'),
  require('../../assets/fuel-caddy/caddy_24.webp'),
  require('../../assets/fuel-caddy/caddy_25.webp'),
  require('../../assets/fuel-caddy/caddy_26.webp'),
  require('../../assets/fuel-caddy/caddy_27.webp'),
  require('../../assets/fuel-caddy/caddy_28.webp'),
  require('../../assets/fuel-caddy/caddy_29.webp'),
  require('../../assets/fuel-caddy/caddy_30.webp'),
];
const STEPS = FRAMES.length - 1;

// Geometry of the renders, measured from them (rows of the fuel surface in frames 1 to 10):
// picture size, and where the inside of the tank sits in it as fractions of
// the picture height, so a touch maps to a level.
const IMG_W = 445;
const IMG_H = 760;
const TANK_TOP = 0.324;
const TANK_BOTTOM = 0.829;

const PIC_W = 168;
const PIC_H = Math.round((PIC_W * IMG_H) / IMG_W);
const STEP_GAL = 0.5;
const TANK_SIZES = [5, 15, 30];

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

// When the tank is expected to run dry, from this unit's own recent usage:
// its average engine hours per day (trailing 30 days) at its burn rate.
function emptyEstimate(
  projectedEmptyMs: number | null,
  runwayDays: number | null,
  dailyRuntimeHours: number,
): { when: string; basis: string } | null {
  if (projectedEmptyMs === null || runwayDays === null || !isFinite(runwayDays)) return null;
  const basis =
    dailyRuntimeHours >= 0.05
      ? `At this unit's usage  ·  engine ~${dailyRuntimeHours.toFixed(dailyRuntimeHours < 10 ? 1 : 0)} hr a day`
      : '';
  if (runwayDays > 120) return { when: 'Empty in 4+ months', basis };
  const d = new Date(projectedEmptyMs);
  if (runwayDays < 1) {
    const hrs = Math.max(1, Math.round(runwayDays * 24));
    const at = d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
    return { when: `Empty in ~${hrs} hr  ·  around ${at}`, basis };
  }
  const days = Math.round(runwayDays);
  const on = d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
  return { when: `Empty in ~${days} ${days === 1 ? 'day' : 'days'}  ·  around ${on}`, basis };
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
  const priceSet = typeof settings.pricePerGallon === 'number';
  const price = priceSet ? (settings.pricePerGallon as number) : DEFAULT_PRICE_PER_GALLON;
  const [priceDraft, setPriceDraft] = useState('');

  // A different unit, or a different tank size, invalidates an unsaved draft.
  useEffect(() => {
    setDraft(null);
    setError(null);
    setSizing(false);
  }, [unitId, tank]);

  const shown = draft ?? level ?? 0;
  const pct = clamp(shown / tank, 0, 1);

  const frame = clamp(Math.round(pct * STEPS), 0, STEPS);

  const tankRef = useRef(tank);
  tankRef.current = tank;
  const canEdit = !disabled && !!unitId && !saving;
  const canEditRef = useRef(canEdit);
  canEditRef.current = canEdit;

  const pan = useMemo(() => {
    const fromY = (y: number) => {
      const f = (TANK_BOTTOM - y / PIC_H) / (TANK_BOTTOM - TANK_TOP);
      return snap(clamp(f, 0, 1) * tankRef.current, tankRef.current);
    };
    return PanResponder.create({
      onStartShouldSetPanResponder: () => canEditRef.current,
      onMoveShouldSetPanResponder: () => canEditRef.current,
      onPanResponderTerminationRequest: () => false,
      onPanResponderGrant: (e) => {
        setError(null);
        setDraft(fromY(e.nativeEvent.locationY));
      },
      onPanResponderMove: (e) => setDraft(fromY(e.nativeEvent.locationY)),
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

  const savePrice = async () => {
    const v = Number(priceDraft.replace(/[^0-9.]/g, ''));
    if (!unitId || !isFinite(v) || v <= 0 || v > 50) {
      setError('Enter a price per gallon, for example 3.89');
      return;
    }
    setError(null);
    try {
      await updateFuelSettings(unitId, { pricePerGallon: Math.round(v * 100) / 100 });
      setPriceDraft('');
      setSizing(false);
    } catch (e) {
      console.warn('[fuel-tank] price save failed', e);
      setError('Could not save the fuel price');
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
  const estimate = emptyEstimate(model.projectedEmptyMs, model.runwayDays, model.dailyRuntimeHours);
  const basis = !editing && !unknown && !stale && model.alert !== 'empty' ? estimate?.basis : '';

  const status = editing
    ? 'Not saved yet'
    : unknown
      ? 'Drag the level to what is in the tank'
      : stale
        ? 'Level unknown  ·  set what is in the tank'
        : model.alert === 'empty'
          ? 'Estimated empty'
          : estimate?.when ?? 'No recent engine use  ·  no empty date yet';

  return (
    <View style={styles.wrap}>
      <View style={styles.header}>
        <Text style={styles.eyebrow}>FUEL</Text>
        <Pressable
          onPress={disabled ? undefined : () => setSizing((s) => !s)}
          accessibilityRole="button"
          accessibilityLabel={`Tank size ${gal(tank)} gallons, fuel price ${price.toFixed(2)} dollars a gallon. Tap to change.`}
          hitSlop={8}
        >
          <Text style={styles.eyebrowLink}>{`${gal(tank)} GAL TANK  ·  $${price.toFixed(2)}/GAL  ·  CHANGE`}</Text>
        </Pressable>
      </View>

      {sizing ? (
        <>
          <View style={styles.sizeRow}>
            {TANK_SIZES.map((s) => (
              <Btn key={s} label={`${s} gal`} primary={s === tank} onPress={() => pickSize(s)} />
            ))}
          </View>
          <View style={styles.sizeRow}>
            <TextInput
              value={priceDraft}
              onChangeText={setPriceDraft}
              placeholder={`Fuel price, $ per gallon (now ${price.toFixed(2)}${priceSet ? '' : ', assumed'})`}
              placeholderTextColor={colors.textMuted}
              keyboardType="decimal-pad"
              inputMode="decimal"
              accessibilityLabel="Fuel price in dollars per gallon"
              style={styles.priceInput}
              onSubmitEditing={savePrice}
            />
            <Btn label="Save price" onPress={savePrice} disabled={!priceDraft.trim()} />
          </View>
        </>
      ) : null}

      <View style={styles.row}>
        <View
          style={styles.pic}
          accessibilityRole="adjustable"
          accessibilityLabel={
            unknown ? 'Fuel level not set' : `Fuel ${gal(shown)} of ${gal(tank)} gallons`
          }
          {...pan.panHandlers}
        >
          {FRAMES.map((src, i) => (
            <Image
              key={i}
              source={src}
              resizeMode="contain"
              style={[styles.frame, { opacity: i === frame ? 1 : 0 }]}
            />
          ))}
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
          {basis ? <Text style={styles.hint}>{basis}</Text> : null}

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
  priceInput: {
    flex: 1,
    minHeight: 44,
    paddingHorizontal: spacing.sm,
    borderWidth: hairline,
    borderColor: colors.borderStrong,
    color: colors.textDisplay,
    fontFamily: fonts.mono,
    fontSize: typeScale.bodySM,
  },
  row: {
    flexDirection: 'row',
    gap: spacing.md,
    alignItems: 'flex-end',
  },
  pic: {
    width: PIC_W,
    height: PIC_H,
    // Web: keep a vertical drag on the tank from scrolling the page.
    ...({ touchAction: 'none', cursor: 'ns-resize', userSelect: 'none' } as object),
  },
  frame: {
    position: 'absolute',
    left: 0,
    top: 0,
    width: PIC_W,
    height: PIC_H,
    // The picture itself must not swallow the drag.
    ...({ pointerEvents: 'none' } as object),
  },
  side: {
    flex: 1,
    gap: spacing.xs,
    minHeight: PIC_H,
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
