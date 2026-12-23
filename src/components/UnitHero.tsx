// Interactive unit hero for the dashboard.
//
// Shows the enclosure with three live areas, in the spirit of the Tesla and
// Starlink apps:
//   ENGINE   (engine bay)  tap to start (with charge) / stop; a ring around
//                          the bay spins amber while starting and spins and
//                          ripples green while charging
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
// Colour note: the brand rule is "green only as a live dot". The rings and
// the link beam here are a deliberate, approved exception for this screen.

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
  /** Short extra for the Starlink pill, e.g. "17 ms". */
  linkDetail?: string | null;
  /** Tap on the Starlink pill (runs a speed test). */
  onLinkPress?: () => void;
  linkBusy?: boolean;
  onEnginePress?: () => void;
  onAcPress?: () => void;
  engineBusy?: boolean;
  acBusy?: boolean;
};

// Source image is 976 x 923: the ray-traced Fusion render, outlet-end
// three-quarter view (SitePulse-Renders/app-ui/sitepulse_outlet_end_v2.png,
// cropped to the unit).
const IMG_W = 976;
const IMG_H = 923;
const unitImage = require('../../assets/unit-hero.webp');

// Anchor points in image pixels.
const P = {
  starlink: { x: 560, y: 300 },
  beamEnd: { x: 760, y: -300 },
  engine: { x: 110, y: 465 },
  ac: { x: 800, y: 720 },
};

// Widest the picture is drawn. Without a cap it fills a desktop browser
// window and the unit is taller than the screen.
const MAX_WIDTH = 560;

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

// Circular status indicator drawn around a point on the unit.
//   spin    a bright arc circling a faint ring (engine starting / charging)
//   ripple  rings that expand outward and fade (power flowing)
// Both can run together: a charging engine spins and ripples.
function StatusRing({
  x,
  y,
  size,
  color,
  spin,
  ripple,
  spinMs = 1400,
  animate,
}: {
  x: number;
  y: number;
  size: number;
  color: string;
  spin?: boolean;
  ripple?: boolean;
  spinMs?: number;
  animate: boolean;
}) {
  const turn = useRef(new Animated.Value(0)).current;
  const wave = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    if (!animate || !spin) {
      turn.setValue(0);
      return;
    }
    const loop = Animated.loop(
      Animated.timing(turn, {
        toValue: 1,
        duration: spinMs,
        easing: Easing.linear,
        useNativeDriver: true,
      }),
    );
    loop.start();
    return () => loop.stop();
  }, [animate, spin, spinMs, turn]);

  useEffect(() => {
    if (!animate || !ripple) {
      wave.setValue(0);
      return;
    }
    const loop = Animated.loop(
      Animated.timing(wave, {
        toValue: 1,
        duration: 2200,
        easing: Easing.out(Easing.quad),
        useNativeDriver: true,
      }),
    );
    loop.start();
    return () => loop.stop();
  }, [animate, ripple, wave]);

  const circle = {
    position: 'absolute' as const,
    left: x - size / 2,
    top: y - size / 2,
    width: size,
    height: size,
    borderRadius: size / 2,
  };
  const rotate = turn.interpolate({ inputRange: [0, 1], outputRange: ['0deg', '360deg'] });
  // Two ripples, half a cycle apart, so one is always visible.
  const ripples = [0, 0.5].map((offset) => {
    const t = Animated.modulo(Animated.add(wave, offset), 1);
    return {
      scale: t.interpolate({ inputRange: [0, 1], outputRange: [0.55, 1.7] }),
      opacity: t.interpolate({ inputRange: [0, 0.15, 1], outputRange: [0, 0.6, 0] }),
    };
  });

  return (
    <View pointerEvents="none" style={StyleSheet.absoluteFill}>
      {ripple && animate
        ? ripples.map((r, i) => (
            <Animated.View
              key={i}
              style={[
                circle,
                {
                  borderWidth: 1.5,
                  borderColor: color,
                  opacity: r.opacity,
                  transform: [{ scale: r.scale }],
                },
              ]}
            />
          ))
        : null}
      <View style={[circle, { borderWidth: 1, borderColor: color, opacity: 0.3 }]} />
      {spin ? (
        <Animated.View
          style={[
            circle,
            {
              borderWidth: 2.5,
              borderColor: 'transparent',
              borderTopColor: color,
              borderRightColor: color,
              transform: [{ rotate }],
              boxShadow: `0 0 14px 0 ${color}55`,
            },
          ]}
        />
      ) : null}
      <View
        style={{
          position: 'absolute',
          left: x - 3,
          top: y - 3,
          width: 6,
          height: 6,
          borderRadius: 3,
          backgroundColor: color,
          boxShadow: `0 0 10px 2px ${color}`,
        }}
      />
    </View>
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
  linkDetail,
  onLinkPress,
  linkBusy,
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
  const ac = pt(P.ac);
  const ringSize = Math.max(56, imgW * 0.2);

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
              <StatusRing
                x={eng.x}
                y={eng.y}
                size={ringSize}
                color={colors.live}
                spin
                ripple
                animate={animate}
              />
            ) : null}
            {engine === 'starting' || engine === 'stopping' ? (
              <StatusRing
                x={eng.x}
                y={eng.y}
                size={ringSize}
                color={colors.warning}
                spin
                spinMs={900}
                animate={animate}
              />
            ) : null}
            {engine === 'fault' ? (
              <StatusRing x={eng.x} y={eng.y} size={ringSize} color={colors.danger} animate={animate} />
            ) : null}

            {acOn === true ? (
              <StatusRing
                x={ac.x}
                y={ac.y}
                size={ringSize * 0.7}
                color={colors.live}
                ripple
                animate={animate}
              />
            ) : null}

            <Pill
              label="Starlink"
              value={linkDetail ? `${LINK_WORD[link]}  ·  ${linkDetail}` : LINK_WORD[link]}
              dot={linkColor}
              onPress={onLinkPress}
              disabled={linkBusy}
              accessibilityLabel={
                onLinkPress
                  ? `Starlink ${LINK_WORD[link]}. Tap to run a speed test.`
                  : `Starlink ${LINK_WORD[link]}`
              }
              // Anchored by its right edge: with latency or a speed result
              // in it the pill is wide, and on a phone a left anchor pushed
              // it off the side of the screen.
              style={{ right: Math.max(0, width - starlink.x - 190), top: starlink.y - 22 }}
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
              style={{ left: 0, top: eng.y + ringSize / 2 + 10 }}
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
    width: '100%',
    maxWidth: MAX_WIDTH,
    alignSelf: 'center',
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
