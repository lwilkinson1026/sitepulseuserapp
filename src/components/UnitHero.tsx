// Interactive unit hero for the dashboard.
//
// Shows the enclosure with three live areas, in the spirit of the Tesla and
// Starlink apps:
//   ENGINE   (engine bay)  tap to start (with charge) / stop
//   AC       (outlet end)  tap to press the AC outlet button
//   STARLINK (top window)  status only
//
// Everything here is presentational. The dashboard owns the data and the
// commands; this component only draws the state it is handed.
//
// Hotspots and lines are positioned as fractions of the image so they track
// it at any width. If the image is replaced with a new render, keep the same
// camera or update the anchor points below.
//
// Colour note: the brand rule is "green only as a live dot". The charge line
// and beam here are a deliberate, approved exception for this screen.

import React, { useEffect, useRef, useState } from 'react';
import {
  AccessibilityInfo,
  Animated,
  Easing,
  Image,
  LayoutChangeEvent,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { colors, fonts, hairline, motion, spacing, tracking, typeScale } from '../theme';

export type HeroEngineState = 'off' | 'starting' | 'running' | 'stopping' | 'fault';
export type HeroLinkState = 'online' | 'weak' | 'offline';

type UnitHeroProps = {
  engine: HeroEngineState;
  /** Short fault headline, shown when engine === 'fault'. */
  engineFault?: string | null;
  /** Overrides the pill's status word, e.g. "Starting 2/5". */
  engineLabel?: string;
  /** One-off message about the last command (e.g. a start that failed). */
  notice?: string | null;
  /** null = unknown (display asleep / no telemetry). */
  acOn: boolean | null;
  link: HeroLinkState;
  onEnginePress?: () => void;
  onAcPress?: () => void;
  engineBusy?: boolean;
  acBusy?: boolean;
};

// Source image is 1496 x 1383 (outlet-end three-quarter view).
const IMG_W = 1496;
const IMG_H = 1383;
const unitImage = require('../../assets/unit-hero.webp');

// Anchor points in image pixels.
const P = {
  starlink: { x: 880, y: 450 },
  beamEnd: { x: 1130, y: -330 },
  engine: { x: 190, y: 700 },
  chargeEnd: { x: 790, y: 1110 },
  ac: { x: 1230, y: 1090 },
  acEnd: { x: 1680, y: 1340 },
};

const ENGINE_WORD: Record<HeroEngineState, string> = {
  off: 'Off',
  starting: 'Starting',
  running: 'Running',
  stopping: 'Stopping',
  fault: 'Fault',
};

const LINK_WORD: Record<HeroLinkState, string> = {
  online: 'Online',
  weak: 'Weak',
  offline: 'Offline',
};

function useReducedMotion(): boolean {
  const [reduced, setReduced] = useState(false);
  useEffect(() => {
    let alive = true;
    AccessibilityInfo.isReduceMotionEnabled()
      .then((v) => {
        if (alive) setReduced(v);
      })
      .catch(() => {});
    const sub = AccessibilityInfo.addEventListener('reduceMotionChanged', setReduced);
    return () => {
      alive = false;
      sub.remove();
    };
  }, []);
  return reduced;
}

// A dashed line whose dashes travel from (x1,y1) toward (x2,y2).
function FlowLine({
  x1,
  y1,
  x2,
  y2,
  color,
  animate,
}: {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  color: string;
  animate: boolean;
}) {
  const DASH = 12;
  const GAP = 16;
  const PERIOD = DASH + GAP;
  const THICK = 2;
  const shift = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    if (!animate) {
      shift.setValue(0);
      return;
    }
    const loop = Animated.loop(
      Animated.timing(shift, {
        toValue: 1,
        duration: 900,
        easing: Easing.linear,
        useNativeDriver: true,
      }),
    );
    loop.start();
    return () => loop.stop();
  }, [animate, shift]);

  const dx = x2 - x1;
  const dy = y2 - y1;
  const len = Math.sqrt(dx * dx + dy * dy);
  if (len < 1) return null;
  const angle = `${Math.atan2(dy, dx)}rad`;
  const count = Math.ceil(len / PERIOD) + 2;
  const translateX = shift.interpolate({ inputRange: [0, 1], outputRange: [-PERIOD, 0] });

  return (
    <View
      pointerEvents="none"
      style={{
        position: 'absolute',
        left: (x1 + x2) / 2 - len / 2,
        top: (y1 + y2) / 2 - THICK / 2,
        width: len,
        height: THICK,
        overflow: 'hidden',
        transform: [{ rotate: angle }],
      }}
    >
      <Animated.View style={{ flexDirection: 'row', transform: [{ translateX }] }}>
        {Array.from({ length: count }).map((_, i) => (
          <View
            key={i}
            style={{ width: DASH, height: THICK, marginRight: GAP, backgroundColor: color }}
          />
        ))}
      </Animated.View>
    </View>
  );
}

// Soft breathing glow centred on a point.
function Glow({
  x,
  y,
  radius,
  color,
  animate,
}: {
  x: number;
  y: number;
  radius: number;
  color: string;
  animate: boolean;
}) {
  const opacity = useRef(new Animated.Value(1)).current;
  useEffect(() => {
    if (!animate) {
      opacity.setValue(1);
      return;
    }
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(opacity, {
          toValue: 0.35,
          duration: motion.livePulse / 2,
          easing: Easing.inOut(Easing.ease),
          useNativeDriver: true,
        }),
        Animated.timing(opacity, {
          toValue: 1,
          duration: motion.livePulse / 2,
          easing: Easing.inOut(Easing.ease),
          useNativeDriver: true,
        }),
      ]),
    );
    loop.start();
    return () => loop.stop();
  }, [animate, opacity]);

  const core = Math.max(4, radius * 0.25);
  return (
    <Animated.View
      pointerEvents="none"
      style={{
        position: 'absolute',
        left: x - core,
        top: y - core,
        width: core * 2,
        height: core * 2,
        borderRadius: core,
        backgroundColor: color,
        opacity: Animated.multiply(opacity, 0.22),
        boxShadow: `0 0 ${radius}px ${radius * 0.6}px ${color}`,
      }}
    />
  );
}

function Pill({
  label,
  value,
  dot,
  onPress,
  disabled,
  style,
  accessibilityLabel,
}: {
  label: string;
  value: string;
  dot: string;
  onPress?: () => void;
  disabled?: boolean;
  style: object;
  accessibilityLabel: string;
}) {
  const body = (
    <>
      <View style={[styles.pillDot, { backgroundColor: dot }]} />
      <Text style={styles.pillText} numberOfLines={1}>
        {`${label}  ·  ${value}`.toUpperCase()}
      </Text>
    </>
  );
  if (!onPress) {
    return (
      <View style={[styles.pill, style]} accessibilityLabel={accessibilityLabel}>
        {body}
      </View>
    );
  }
  return (
    <Pressable
      onPress={disabled ? undefined : onPress}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ disabled: !!disabled }}
      style={({ pressed }) => [
        styles.pill,
        style,
        pressed && !disabled ? styles.pillPressed : null,
        disabled ? styles.pillDisabled : null,
      ]}
    >
      {body}
    </Pressable>
  );
}

export function UnitHero({
  engine,
  engineFault,
  engineLabel,
  notice,
  acOn,
  link,
  onEnginePress,
  onAcPress,
  engineBusy,
  acBusy,
}: UnitHeroProps) {
  const [width, setWidth] = useState(0);
  const reduced = useReducedMotion();
  const animate = !reduced;

  const onLayout = (e: LayoutChangeEvent) => setWidth(e.nativeEvent.layout.width);

  // Image sits inset so the lines and pills have room around it.
  const INSET = 24;
  const TOP = 56;
  const imgW = Math.max(0, width - INSET * 2);
  const k = imgW / IMG_W;
  const imgH = IMG_H * k;
  const pt = (p: { x: number; y: number }) => ({ x: INSET + p.x * k, y: TOP + p.y * k });

  const starlink = pt(P.starlink);
  const beamEnd = pt(P.beamEnd);
  const eng = pt(P.engine);
  const chargeEnd = pt(P.chargeEnd);
  const ac = pt(P.ac);
  const acEnd = pt(P.acEnd);

  const linkColor =
    link === 'online' ? colors.live : link === 'weak' ? colors.warning : colors.danger;
  const engineColor =
    engine === 'fault'
      ? colors.danger
      : engine === 'running'
        ? colors.live
        : engine === 'starting' || engine === 'stopping'
          ? colors.warning
          : colors.textMuted;
  const acColor = acOn === true ? colors.live : colors.textMuted;
  const acWord = acOn === null ? 'Unknown' : acOn ? 'On' : 'Off';

  return (
    <View style={styles.wrap}>
      <View style={{ height: TOP + imgH + 44 }} onLayout={onLayout}>
        {width > 0 ? (
          <>
            <Image
              source={unitImage}
              accessibilityLabel="Sitepulse unit"
              resizeMode="contain"
              style={{ position: 'absolute', left: INSET, top: TOP, width: imgW, height: imgH }}
            />

            {link !== 'offline' ? (
              <>
                <Glow x={starlink.x} y={starlink.y} radius={46} color={linkColor} animate={animate} />
                <FlowLine
                  x1={starlink.x}
                  y1={starlink.y}
                  x2={beamEnd.x}
                  y2={beamEnd.y}
                  color={linkColor}
                  animate={animate}
                />
              </>
            ) : null}

            {engine === 'running' ? (
              <>
                <Glow x={eng.x} y={eng.y} radius={40} color={colors.live} animate={animate} />
                <FlowLine
                  x1={eng.x}
                  y1={eng.y}
                  x2={chargeEnd.x}
                  y2={chargeEnd.y}
                  color={colors.live}
                  animate={animate}
                />
              </>
            ) : null}
            {engine === 'fault' ? (
              <Glow x={eng.x} y={eng.y} radius={40} color={colors.danger} animate={animate} />
            ) : null}

            {acOn === true ? (
              <>
                <Glow x={ac.x} y={ac.y} radius={30} color={colors.live} animate={animate} />
                <FlowLine
                  x1={ac.x}
                  y1={ac.y}
                  x2={acEnd.x}
                  y2={acEnd.y}
                  color={colors.live}
                  animate={animate}
                />
              </>
            ) : null}

            <Pill
              label="Starlink"
              value={LINK_WORD[link]}
              dot={linkColor}
              accessibilityLabel={`Starlink ${LINK_WORD[link]}`}
              style={{ left: Math.max(0, starlink.x - 70), top: starlink.y - 40 }}
            />
            <Pill
              label="Engine"
              value={engineLabel ?? ENGINE_WORD[engine]}
              dot={engineColor}
              onPress={onEnginePress}
              disabled={engineBusy}
              accessibilityLabel={
                onEnginePress
                  ? `Engine ${ENGINE_WORD[engine]}. Tap to ${
                      engine === 'running' || engine === 'starting' ? 'stop' : 'start'
                    }.`
                  : `Engine ${ENGINE_WORD[engine]}`
              }
              style={{ left: 0, top: eng.y + 44 }}
            />
            <Pill
              label="AC"
              value={acWord}
              dot={acColor}
              onPress={onAcPress}
              disabled={acBusy}
              accessibilityLabel={`AC outlets ${acWord}. Tap to switch.`}
              style={{ right: 0, top: TOP + imgH }}
            />
          </>
        ) : null}
      </View>

      {notice ? (
        <View style={[styles.fault, { borderColor: colors.warning }]}>
          <View style={[styles.pillDot, { backgroundColor: colors.warning }]} />
          <Text style={[styles.faultText, { color: colors.warning }]}>{notice.toUpperCase()}</Text>
        </View>
      ) : null}
      {engine === 'fault' && engineFault ? (
        <View style={styles.fault}>
          <View style={[styles.pillDot, { backgroundColor: colors.danger }]} />
          <Text style={styles.faultText}>{engineFault.toUpperCase()}</Text>
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: {
    gap: spacing.xs,
    overflow: 'hidden',
  },
  pill: {
    position: 'absolute',
    minHeight: 44,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    paddingHorizontal: spacing.sm,
    borderWidth: hairline,
    borderColor: colors.borderStrong,
    backgroundColor: 'rgba(0,0,0,0.85)',
  },
  pillPressed: {
    borderColor: colors.textDisplay,
  },
  pillDisabled: {
    opacity: 0.5,
  },
  pillDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  pillText: {
    color: colors.textDisplay,
    fontFamily: fonts.mono,
    fontSize: typeScale.monoLG,
    letterSpacing: tracking.monoCaps,
  },
  fault: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    borderWidth: hairline,
    borderColor: colors.danger,
    paddingVertical: spacing.sm,
    paddingHorizontal: spacing.sm,
  },
  faultText: {
    flexShrink: 1,
    color: colors.danger,
    fontFamily: fonts.mono,
    fontSize: typeScale.monoLG,
    letterSpacing: tracking.monoCaps,
  },
});
