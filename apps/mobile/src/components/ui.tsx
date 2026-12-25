// Core Quiet Ink mobile components (DESIGN 4, 5, 7, 8, 10, 13): strictly token-driven, >= 44px
// touch targets, hairline borders instead of shadows, shadows only on overlays.
import type { Connection } from '@quokka/client-core';
import type { Task } from '@quokka/protocol';
import { t } from '@quokka/strings';
import * as Haptics from 'expo-haptics';
import { useScrollToTop } from 'expo-router';
import * as WebBrowser from 'expo-web-browser';
import {
  ArrowDown,
  CaretRight,
  CheckCircle,
  StopCircle,
  WifiSlash,
  XCircle,
  type Icon as PhosphorIcon,
} from 'phosphor-react-native';
import {
  Fragment,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentRef,
  type ReactNode,
  type RefObject,
} from 'react';
import {
  AccessibilityInfo,
  Keyboard,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch as RNSwitch,
  Text,
  useWindowDimensions,
  View,
  type StyleProp,
  type TextStyle,
  type ViewStyle,
} from 'react-native';
import { Gesture, GestureDetector, GestureHandlerRootView } from 'react-native-gesture-handler';
import Animated, {
  cancelAnimation,
  Easing,
  runOnJS,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withRepeat,
  withSequence,
  withTiming,
} from 'react-native-reanimated';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import { clampSheetOffset, sheetBackdropOpacity, shouldDismissSheet } from '../lib/gestures.ts';
import { splitTextWithLinks } from '../lib/markdown-ast.ts';
import {
  bottomBarPadding,
  buttonTokens,
  chipTokens,
  createSettleGuard,
  modalAnimationType,
  motionDuration,
  rowLinkTokens,
  segmentedOptionTokens,
  segmentedTrackTokens,
  SETTLE_MS,
  shouldAnimateScroll,
  switchTokens,
  type ButtonVariant,
  type ControlSurface,
  type SegmentedOption,
  type SettleGuard,
  type SettleOptions,
} from '../lib/ui-primitives.ts';

export { bottomBarPadding, modalAnimationType, motionDuration, shouldAnimateScroll };

/**
 * Combines Reanimated's `useReducedMotion()` with React Native's `AccessibilityInfo` so movement
 * animations always downgrade to fades or instant changes when system Reduce Motion is enabled
 * (DESIGN 11, 14; #119).
 */
export function usePrefersReducedMotion(): boolean {
  const reanimatedReduced = useReducedMotion();
  const [a11yReduced, setA11yReduced] = useState(false);

  useEffect(() => {
    let active = true;
    void AccessibilityInfo.isReduceMotionEnabled()
      .then((enabled) => {
        if (active) setA11yReduced(Boolean(enabled));
      })
      .catch(() => {});
    const sub = AccessibilityInfo.addEventListener('reduceMotionChanged', (enabled) => {
      setA11yReduced(Boolean(enabled));
    });
    return () => {
      active = false;
      sub.remove();
    };
  }, []);

  return reanimatedReduced || a11yReduced;
}
import { useShowOfflineBanner } from '../state/quokka.tsx';
import { monoStyle, textStyle, useTheme } from '../theme/index.tsx';
import { BrandMark } from './brand-mark.tsx';

/** Platform-idiomatic keyboard dismiss mode on scrollable feeds and composers (DESIGN 10). */
export const KEYBOARD_DISMISS_MODE = Platform.OS === 'ios' ? 'interactive' : 'on-drag';

/** Re-tapping the active tab scrolls a ScrollView smoothly to top, honoring reduced motion. */
export function useTabScrollToTop(scrollRef: RefObject<ComponentRef<typeof ScrollView> | null>) {
  const reducedMotion = usePrefersReducedMotion();
  const targetRef = useRef({
    scrollToTop: () => {
      scrollRef.current?.scrollTo({ y: 0, animated: shouldAnimateScroll(true, reducedMotion) });
    },
  });
  targetRef.current.scrollToTop = () => {
    scrollRef.current?.scrollTo({ y: 0, animated: shouldAnimateScroll(true, reducedMotion) });
  };
  useScrollToTop(targetRef);
}

function triggerLightHaptic() {
  void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
}

export {
  buttonTokens,
  chipTokens,
  createSettleGuard,
  rowLinkTokens,
  segmentedOptionTokens,
  segmentedTrackTokens,
  SETTLE_MS,
  switchTokens,
  type ButtonVariant,
  type ControlSurface,
  type SegmentedOption,
  type SettleGuard,
  type SettleOptions,
};

/** Quiet Ink looping mark for work in progress on mobile (DESIGN 11). */
export function WorkingRing({
  size = 12,
  borderWidth = 2,
  color,
  slow = false,
  style,
}: {
  size?: number;
  borderWidth?: number;
  color?: string;
  slow?: boolean;
  style?: StyleProp<ViewStyle>;
}) {
  const theme = useTheme();
  const reducedMotion = usePrefersReducedMotion();
  const opacity = useSharedValue(1);

  useEffect(() => {
    if (reducedMotion) {
      cancelAnimation(opacity);
      opacity.value = 1;
      return;
    }
    const half = slow ? 1600 : 1000;
    opacity.value = 1;
    opacity.value = withRepeat(
      withSequence(
        withTiming(0.35, { duration: half, easing: Easing.inOut(Easing.ease) }),
        withTiming(1, { duration: half, easing: Easing.inOut(Easing.ease) }),
      ),
      -1,
      false,
    );
    return () => cancelAnimation(opacity);
  }, [opacity, reducedMotion, slow]);

  const animatedStyle = useAnimatedStyle(() => ({
    opacity: opacity.value,
  }));

  return (
    <Animated.View
      style={[
        {
          width: size,
          height: size,
          borderRadius: theme.radius.full,
          borderWidth,
          borderColor: color ?? theme.color.accent,
        },
        animatedStyle,
        style,
      ]}
    />
  );
}

/** Calm spinning wrapper for explicit refresh/update icons (DESIGN 11). */
export function SpinningIcon({
  spinning,
  children,
  style,
}: {
  spinning: boolean;
  children: ReactNode;
  style?: StyleProp<ViewStyle>;
}) {
  const reducedMotion = usePrefersReducedMotion();
  const rotation = useSharedValue(0);

  useEffect(() => {
    if (!spinning || reducedMotion) {
      cancelAnimation(rotation);
      rotation.value = 0;
      return;
    }
    rotation.value = 0;
    rotation.value = withRepeat(
      withTiming(360, { duration: 1000, easing: Easing.linear }),
      -1,
      false,
    );
    return () => cancelAnimation(rotation);
  }, [reducedMotion, rotation, spinning]);

  const animatedStyle = useAnimatedStyle(() => ({
    transform: [{ rotate: `${rotation.value}deg` }],
  }));

  return <Animated.View style={[animatedStyle, style]}>{children}</Animated.View>;
}

/** Calm pulsing caret shown at the end of live streaming assistant replies (DESIGN 4, 11). */
export function StreamingCaret({ style }: { style?: StyleProp<ViewStyle> }) {
  const theme = useTheme();
  const reducedMotion = usePrefersReducedMotion();
  const opacity = useSharedValue(1);

  useEffect(() => {
    if (reducedMotion) {
      cancelAnimation(opacity);
      opacity.value = 1;
      return;
    }
    opacity.value = 1;
    opacity.value = withRepeat(
      withSequence(
        withTiming(0.25, { duration: 550, easing: Easing.inOut(Easing.ease) }),
        withTiming(1, { duration: 550, easing: Easing.inOut(Easing.ease) }),
      ),
      -1,
      false,
    );
    return () => cancelAnimation(opacity);
  }, [opacity, reducedMotion]);

  const animatedStyle = useAnimatedStyle(() => ({
    opacity: opacity.value,
  }));

  return (
    <Animated.View
      style={[
        {
          width: 2,
          height: 18,
          borderRadius: theme.radius.full,
          backgroundColor: theme.color.accent,
        },
        animatedStyle,
        style,
      ]}
    />
  );
}

/** Live elapsed seconds counter shown once a live step runs past `thresholdSec` (DESIGN 4, 11). */
export function LiveElapsed({
  since,
  thresholdSec = 3,
  prefix = '',
  style,
}: {
  since: string | number | undefined;
  thresholdSec?: number;
  prefix?: string;
  style?: StyleProp<TextStyle>;
}) {
  const theme = useTheme();
  const startMs =
    typeof since === 'number' ? since : typeof since === 'string' ? Date.parse(since) : Number.NaN;
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!Number.isFinite(startMs)) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [startMs]);

  if (!Number.isFinite(startMs)) return null;
  const seconds = Math.max(0, Math.floor((now - startMs) / 1000));
  if (seconds < thresholdSec) return null;
  const formatted =
    seconds < 60
      ? `${seconds}s`
      : `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, '0')}s`;
  return (
    <Text
      style={[
        monoStyle(theme, 'caption'),
        { color: theme.color['text.muted'], fontVariant: ['tabular-nums'] },
        style,
      ]}
    >
      {prefix}
      {formatted}
    </Text>
  );
}

export function Button({
  variant = 'secondary',
  disabled = false,
  loading = false,
  loadingLabel,
  onPress,
  children,
  style,
  accessibilityLabel,
}: {
  variant?: ButtonVariant;
  disabled?: boolean;
  loading?: boolean;
  loadingLabel?: string;
  onPress?: () => void;
  children: ReactNode;
  style?: StyleProp<ViewStyle>;
  accessibilityLabel?: string;
}) {
  const theme = useTheme();
  const spec = buttonTokens(theme, variant);
  const isDisabled = disabled || loading;

  return (
    <Pressable
      accessibilityRole={spec.accessibilityRole}
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ disabled: isDisabled, busy: loading }}
      disabled={isDisabled}
      hitSlop={variant === 'link' ? 8 : undefined}
      onPress={onPress}
      style={({ pressed }) => [
        styles.button,
        {
          minHeight: spec.minHeight,
          paddingHorizontal: spec.paddingHorizontal,
          paddingVertical: spec.paddingVertical,
          borderRadius: spec.borderRadius,
          backgroundColor: spec.backgroundColor,
          borderColor: spec.borderColor,
          borderWidth: spec.borderWidth,
          gap: variant === 'link' ? theme.space['1'] : theme.space['2'],
          opacity: isDisabled ? 0.55 : pressed ? 0.8 : 1,
        },
        style,
      ]}
    >
      {loading ? <WorkingRing size={12} borderWidth={2} color={spec.color} /> : null}
      {loading && loadingLabel !== undefined ? (
        <Text style={[textStyle(theme, 'secondary', 'medium'), { color: spec.color }]}>
          {loadingLabel}
        </Text>
      ) : typeof children === 'string' ? (
        <Text style={[textStyle(theme, 'secondary', 'medium'), { color: spec.color }]}>
          {children}
        </Text>
      ) : (
        children
      )}
    </Pressable>
  );
}

export interface ChipProps {
  children: ReactNode;
  onPress?: () => void;
  disabled?: boolean;
  loading?: boolean;
  loadingLabel?: string;
  /** Surface behind the chip: grouped phone pages use surface.card (default); page/card uses surface.sunken. */
  surface?: ControlSurface;
  style?: StyleProp<ViewStyle>;
  accessibilityLabel?: string;
}

/** Soft pill button for suggested row actions and first-day examples (DESIGN 10). */
export function Chip({
  children,
  onPress,
  disabled = false,
  loading = false,
  loadingLabel,
  surface = 'grouped',
  style,
  accessibilityLabel,
}: ChipProps) {
  const theme = useTheme();
  const spec = chipTokens(theme, surface);
  const isDisabled = disabled || loading;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ disabled: isDisabled, busy: loading }}
      disabled={isDisabled}
      onPress={onPress}
      style={({ pressed }) => [
        styles.button,
        styles.chip,
        {
          minHeight: spec.minHeight,
          paddingHorizontal: spec.paddingHorizontal,
          paddingVertical: spec.paddingVertical,
          borderRadius: spec.borderRadius,
          backgroundColor: spec.backgroundColor,
          gap: theme.space['2'],
          opacity: isDisabled ? 0.55 : pressed ? 0.8 : 1,
        },
        style,
      ]}
    >
      {loading ? <WorkingRing size={12} borderWidth={2} color={spec.color} /> : null}
      {loading && loadingLabel !== undefined ? (
        <Text
          numberOfLines={1}
          style={[textStyle(theme, 'secondary', 'medium'), styles.shrink, { color: spec.color }]}
        >
          {loadingLabel}
        </Text>
      ) : typeof children === 'string' ? (
        <Text
          numberOfLines={1}
          style={[textStyle(theme, 'secondary', 'medium'), styles.shrink, { color: spec.color }]}
        >
          {children}
        </Text>
      ) : (
        children
      )}
    </Pressable>
  );
}

export interface SwitchProps {
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  /** Accessible name for the switch; pass the row title (DESIGN 10, 14). */
  accessibilityLabel: string;
  disabled?: boolean;
  style?: StyleProp<ViewStyle>;
}

/** Immediate-effect preference switch using React Native Switch styled with Quiet Ink tokens. */
export function Switch({
  checked,
  onCheckedChange,
  accessibilityLabel,
  disabled = false,
  style,
}: SwitchProps) {
  const theme = useTheme();
  const spec = switchTokens(theme);

  return (
    <View style={[styles.switchWrap, { minHeight: spec.minHeight }, style]}>
      <RNSwitch
        value={checked}
        onValueChange={onCheckedChange}
        disabled={disabled}
        trackColor={spec.trackColor}
        thumbColor={checked ? spec.thumbColor.true : spec.thumbColor.false}
        ios_backgroundColor={spec.ios_backgroundColor}
        accessibilityRole="switch"
        accessibilityLabel={accessibilityLabel}
        accessibilityState={{ checked, disabled }}
      />
    </View>
  );
}

export interface SegmentedControlProps<T extends string = string> {
  options: readonly SegmentedOption<T>[];
  value: T;
  onChange: (value: T) => void;
  /** Surface behind the track: grouped (default on phone) uses line; page/card uses surface.sunken. */
  surface?: ControlSurface;
  accessibilityLabel: string;
  disabled?: boolean;
  style?: StyleProp<ViewStyle>;
}

/** Exclusive filter or view selector with radiogroup accessibility semantics (DESIGN 10, 14). */
export function SegmentedControl<T extends string = string>({
  options,
  value,
  onChange,
  surface = 'grouped',
  accessibilityLabel,
  disabled = false,
  style,
}: SegmentedControlProps<T>) {
  const theme = useTheme();
  const track = segmentedTrackTokens(theme, surface);

  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      style={[styles.segmentedScroll, style]}
      contentContainerStyle={styles.segmentedScrollContent}
    >
      <View
        accessibilityRole="radiogroup"
        accessibilityLabel={accessibilityLabel}
        accessibilityState={{ disabled }}
        style={[
          styles.segmentedTrack,
          {
            backgroundColor: track.backgroundColor,
            padding: track.padding,
            gap: track.gap,
            borderRadius: track.borderRadius,
          },
        ]}
      >
        {options.map((option) => {
          const selected = option.value === value;
          const optionDisabled = disabled || Boolean(option.disabled);
          const opt = segmentedOptionTokens(theme, selected);
          return (
            <Pressable
              key={option.value}
              accessibilityRole="radio"
              accessibilityState={{ checked: selected, selected, disabled: optionDisabled }}
              disabled={optionDisabled}
              onPress={() => {
                if (!optionDisabled && !selected) {
                  void Haptics.selectionAsync().catch(() => {});
                  onChange(option.value);
                }
              }}
              style={({ pressed }) => [
                styles.segmentedOption,
                {
                  minHeight: opt.minHeight,
                  paddingHorizontal: opt.paddingHorizontal,
                  borderRadius: opt.borderRadius,
                  backgroundColor: opt.backgroundColor,
                  opacity: optionDisabled ? 0.45 : pressed ? 0.8 : 1,
                },
              ]}
            >
              <Text
                numberOfLines={1}
                style={[textStyle(theme, 'secondary', opt.fontWeight), { color: opt.color }]}
              >
                {option.label}
              </Text>
            </Pressable>
          );
        })}
      </View>
    </ScrollView>
  );
}

export interface RowLinkProps {
  title: ReactNode;
  description?: ReactNode;
  titleNumberOfLines?: number;
  descriptionNumberOfLines?: number;
  leading?: ReactNode;
  /** Trailing chevron by default; pass a string for an accent label, ReactNode, or null to hide. */
  trailing?: ReactNode;
  onPress?: () => void;
  disabled?: boolean;
  accessibilityLabel?: string;
  accessibilityRole?: 'button' | 'link';
  style?: StyleProp<ViewStyle>;
}

/** Full-width tappable row (>= 44px tall) for navigation lists and drill-in entries (DESIGN 7, 10). */
export function RowLink({
  title,
  description,
  titleNumberOfLines = 2,
  descriptionNumberOfLines = 2,
  leading,
  trailing,
  onPress,
  disabled = false,
  accessibilityLabel,
  accessibilityRole = 'button',
  style,
}: RowLinkProps) {
  const theme = useTheme();
  const tokens = rowLinkTokens(theme);

  const trailingNode =
    trailing === undefined ? (
      <CaretRight size={16} color={tokens.chevronColor} />
    ) : typeof trailing === 'string' ? (
      <Text
        numberOfLines={1}
        style={[textStyle(theme, 'secondary', 'medium'), { color: tokens.trailingColor }]}
      >
        {trailing}
      </Text>
    ) : (
      trailing
    );

  return (
    <Pressable
      accessibilityRole={accessibilityRole}
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        styles.rowLink,
        {
          minHeight: tokens.minHeight,
          paddingHorizontal: tokens.paddingHorizontal,
          paddingVertical: tokens.paddingVertical,
          gap: tokens.gap,
          backgroundColor: pressed ? tokens.pressedBackgroundColor : 'transparent',
          opacity: disabled ? 0.45 : 1,
        },
        style,
      ]}
    >
      {leading}
      <View style={styles.flex1}>
        {typeof title === 'string' ? (
          <Text
            numberOfLines={titleNumberOfLines}
            style={[textStyle(theme, 'body', 'semibold'), { color: tokens.titleColor }]}
          >
            {title}
          </Text>
        ) : (
          title
        )}
        {description !== undefined &&
          description !== null &&
          (typeof description === 'string' ? (
            <Text
              numberOfLines={descriptionNumberOfLines}
              style={[textStyle(theme, 'secondary', 'regular'), { color: tokens.descriptionColor }]}
            >
              {description}
            </Text>
          ) : (
            description
          ))}
      </View>
      {trailingNode ? <View style={styles.noShrink}>{trailingNode}</View> : null}
    </Pressable>
  );
}

/** Pointer-settle guard: ignores taps for 500ms after `settle.moved()` is called. */
export function useSettle(options?: SettleOptions): SettleGuard {
  const windowMs = options?.windowMs;
  const now = options?.now;
  const guardRef = useRef<SettleGuard | null>(null);
  const optsRef = useRef({ windowMs, now });
  if (
    guardRef.current === null ||
    optsRef.current.windowMs !== windowMs ||
    optsRef.current.now !== now
  ) {
    optsRef.current = { windowMs, now };
    guardRef.current = createSettleGuard({
      ...(windowMs === undefined ? {} : { windowMs }),
      ...(now === undefined ? {} : { now }),
    });
  }
  return guardRef.current;
}

export function Card({
  children,
  accentBorder = false,
  style,
}: {
  children: ReactNode;
  accentBorder?: boolean;
  style?: StyleProp<ViewStyle>;
}) {
  const theme = useTheme();
  return (
    <View
      style={[
        {
          backgroundColor: theme.color['surface.card'],
          borderColor: accentBorder ? theme.color['status.needsYou'] : theme.color.line,
          borderWidth: accentBorder ? 1 : StyleSheet.hairlineWidth,
          borderRadius: theme.radius.card,
        },
        style,
      ]}
    >
      {children}
    </View>
  );
}

export interface CollapsibleTextProps {
  text: string;
  maxChars?: number;
  maxLines?: number;
  style?: StyleProp<TextStyle>;
  selectable?: boolean;
  /** Render safe HTTP(S) URLs as tappable accent links inside plain-text bubbles. */
  linkify?: boolean;
  showMoreLabel?: string;
  showLessLabel?: string;
  toggleStyle?: StyleProp<ViewStyle>;
  toggleColor?: string;
}

/**
 * Quiet text disclosure for long non-confirm-floor prose (DESIGN 7, 10, 13): clamps past a line
 * or character threshold and reveals the full text on tap with a >= 44pt touch target.
 */
export function CollapsibleText({
  text,
  maxChars = 220,
  maxLines = 4,
  style,
  selectable = false,
  linkify = false,
  showMoreLabel,
  showLessLabel,
  toggleStyle,
  toggleColor,
}: CollapsibleTextProps) {
  const theme = useTheme();
  const [expanded, setExpanded] = useState(false);
  const shouldCollapse = text.length > maxChars || text.split('\n').length > maxLines;
  const linkSegments = useMemo(
    () => (linkify ? splitTextWithLinks(text) : undefined),
    [linkify, text],
  );

  return (
    <View>
      <Text
        numberOfLines={shouldCollapse && !expanded ? maxLines : undefined}
        selectable={selectable}
        style={style}
      >
        {linkSegments
          ? linkSegments.map((seg, idx) =>
              seg.kind === 'link' ? (
                <Text
                  key={idx}
                  accessibilityRole="link"
                  onPress={() => void WebBrowser.openBrowserAsync(seg.href)}
                  style={{ color: theme.color.accent, textDecorationLine: 'underline' }}
                >
                  {seg.text}
                </Text>
              ) : (
                <Text key={idx}>{seg.text}</Text>
              ),
            )
          : text}
      </Text>
      {shouldCollapse ? (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded }}
          onPress={() => setExpanded((prev) => !prev)}
          style={({ pressed }) => [
            styles.collapsibleToggle,
            { minHeight: theme.size.touch, opacity: pressed ? 0.7 : 1 },
            toggleStyle,
          ]}
        >
          <Text
            style={[
              textStyle(theme, 'caption', 'medium'),
              { color: toggleColor ?? theme.color['text.secondary'] },
            ]}
          >
            {expanded
              ? (showLessLabel ?? t('common.showLess'))
              : (showMoreLabel ?? t('common.showMore'))}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}

export function Alert({ message }: { message: string | undefined }) {
  const theme = useTheme();
  const [expanded, setExpanded] = useState(false);
  if (!message) return null;
  const collapsible = message.length > 200 || message.split('\n').length > 4;
  const content = (
    <View style={[styles.alertRow, { gap: theme.space['2'] }]} accessibilityRole="alert">
      <XCircle size={16} color={theme.color['status.failed']} style={styles.alertIcon} />
      <View style={styles.flex1}>
        <Text
          numberOfLines={collapsible && !expanded ? 4 : undefined}
          style={[
            textStyle(theme, 'secondary', 'regular'),
            { color: theme.color['status.failed'] },
          ]}
        >
          {message}
        </Text>
        {collapsible ? (
          <Text
            style={[
              textStyle(theme, 'caption', 'medium'),
              { color: theme.color['text.secondary'], marginTop: theme.space['1'] },
            ]}
          >
            {expanded ? t('common.showLess') : t('common.showMore')}
          </Text>
        ) : null}
      </View>
    </View>
  );
  if (!collapsible) return content;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ expanded }}
      onPress={() => setExpanded((prev) => !prev)}
      style={({ pressed }) => ({
        minHeight: theme.size.touch,
        justifyContent: 'center',
        opacity: pressed ? 0.8 : 1,
      })}
    >
      {content}
    </Pressable>
  );
}

export function OfflineBanner({
  message,
  style,
}: {
  message: string;
  style?: StyleProp<ViewStyle>;
}) {
  const theme = useTheme();
  const visible = useShowOfflineBanner();
  if (!visible) return null;
  return (
    <View
      style={[
        styles.row,
        {
          gap: theme.space['2'],
          backgroundColor: theme.color['status.needsYou.soft'],
          borderRadius: theme.radius.row,
          paddingHorizontal: theme.space['3'],
          paddingVertical: theme.space['2'],
        },
        style,
      ]}
    >
      <WifiSlash size={16} color={theme.color['status.needsYou']} />
      <Text
        style={[
          textStyle(theme, 'secondary', 'regular'),
          styles.flex1,
          { color: theme.color['text.primary'] },
        ]}
      >
        {message}
      </Text>
      <WorkingRing size={10} borderWidth={1.5} color={theme.color['status.needsYou']} />
    </View>
  );
}

export function EmptyState({
  icon: Icon,
  title,
  children,
}: {
  icon: PhosphorIcon;
  title: string;
  children?: ReactNode;
}) {
  const theme = useTheme();
  return (
    <View
      style={[
        styles.empty,
        {
          paddingHorizontal: theme.space['6'],
          paddingVertical: theme.space['12'],
          gap: theme.space['3'],
        },
      ]}
    >
      <Icon size={24} color={theme.color['text.muted']} />
      <Text
        style={[
          textStyle(theme, 'heading', 'semibold'),
          styles.centerText,
          { color: theme.color['text.primary'] },
        ]}
      >
        {title}
      </Text>
      {children}
    </View>
  );
}

/** The first thing a new person sees: the brand mark, one line and one way to start. */
export function Welcome({ title, children }: { title: string; children: ReactNode }) {
  const theme = useTheme();
  return (
    <View
      style={[
        styles.welcome,
        {
          paddingHorizontal: theme.space['6'],
          paddingBottom: theme.space['12'],
          gap: theme.space['4'],
        },
      ]}
    >
      <BrandMark size={48} outlined />
      <Text
        accessibilityRole="header"
        style={[
          textStyle(theme, 'display', 'semibold'),
          styles.centerText,
          { color: theme.color['text.primary'] },
        ]}
      >
        {title}
      </Text>
      {children}
    </View>
  );
}

export function SkeletonRows({ count = 3 }: { count?: number }) {
  const theme = useTheme();
  const reducedMotion = usePrefersReducedMotion();
  const opacity = useSharedValue(1);

  useEffect(() => {
    if (reducedMotion) {
      cancelAnimation(opacity);
      opacity.value = 1;
      return;
    }
    opacity.value = 1;
    opacity.value = withRepeat(
      withSequence(
        withTiming(0.55, { duration: 900, easing: Easing.inOut(Easing.ease) }),
        withTiming(1, { duration: 900, easing: Easing.inOut(Easing.ease) }),
      ),
      -1,
      false,
    );
    return () => cancelAnimation(opacity);
  }, [opacity, reducedMotion]);

  const breathStyle = useAnimatedStyle(() => ({
    opacity: opacity.value,
  }));

  return (
    <Card>
      <Animated.View
        accessible
        accessibilityLabel={t('common.loading')}
        accessibilityState={{ busy: true }}
        style={breathStyle}
      >
        {Array.from({ length: count }, (_, i) => (
          <View
            key={i}
            style={[
              styles.skeletonRow,
              {
                padding: theme.space['4'],
                gap: theme.space['3'],
                borderTopWidth: i > 0 ? StyleSheet.hairlineWidth : 0,
                borderTopColor: theme.color.line,
              },
            ]}
          >
            <View
              style={{
                width: 8,
                height: 8,
                marginTop: 6,
                borderRadius: theme.radius.full,
                backgroundColor: theme.color['surface.sunken'],
              }}
            />
            <View style={[styles.flex1, { gap: theme.space['2'] }]}>
              <View
                style={{
                  height: 16,
                  width: '66%',
                  borderRadius: theme.radius.mark,
                  backgroundColor: theme.color['surface.sunken'],
                }}
              />
              <View
                style={{
                  height: 12,
                  width: '48%',
                  borderRadius: theme.radius.mark,
                  backgroundColor: theme.color['surface.sunken'],
                }}
              />
            </View>
          </View>
        ))}
      </Animated.View>
    </Card>
  );
}

export function StatusMark({ status }: { status: Task['status'] }) {
  const theme = useTheme();
  switch (status) {
    case 'running':
      return <WorkingRing size={12} borderWidth={2} color={theme.color.accent} />;
    case 'waiting':
      return (
        <View
          style={{
            width: 12,
            height: 12,
            borderRadius: theme.radius.full,
            backgroundColor: theme.color['status.needsYou'],
          }}
        />
      );
    case 'done':
      return <CheckCircle size={16} color={theme.color['status.done']} />;
    case 'failed':
      return <XCircle size={16} color={theme.color['status.failed']} />;
    case 'stopped':
      return <StopCircle size={16} color={theme.color['text.muted']} />;
    default:
      return <WorkingRing size={12} borderWidth={1.5} color={theme.color['text.muted']} slow />;
  }
}

export function ConnectionState({
  connection,
  onReconnect,
}: {
  connection: Connection;
  onReconnect?: () => void;
}) {
  const theme = useTheme();
  const live = connection === 'live';
  const reconnecting = connection === 'reconnecting';
  const signedOut = connection === 'signedOut';
  const canReconnect =
    onReconnect !== undefined && (connection === 'reconnecting' || connection === 'connecting');
  // The phone is always a paired device, so while connected the state alone says it all.
  const label = live ? t('connection.connected') : t(`connection.${connection}`);
  const textColor = signedOut
    ? theme.color['status.failed']
    : reconnecting
      ? theme.color['status.needsYou']
      : canReconnect
        ? theme.color.accent
        : theme.color['text.muted'];
  const mark = live ? (
    <View
      style={{
        width: 8,
        height: 8,
        borderRadius: theme.radius.full,
        backgroundColor: theme.color['status.done'],
      }}
    />
  ) : signedOut ? (
    <View
      style={{
        width: 8,
        height: 8,
        borderRadius: theme.radius.full,
        backgroundColor: theme.color['status.failed'],
      }}
    />
  ) : reconnecting ? (
    <WorkingRing size={8} borderWidth={1.5} color={theme.color['status.needsYou']} />
  ) : (
    <WorkingRing
      size={8}
      borderWidth={1.5}
      color={canReconnect ? theme.color.accent : theme.color['text.muted']}
    />
  );
  const content = (
    <>
      {mark}
      <Text
        style={[
          textStyle(theme, 'caption', canReconnect ? 'medium' : 'regular'),
          { color: textColor },
        ]}
      >
        {label}
      </Text>
    </>
  );

  if (!canReconnect) {
    return <View style={[styles.row, { gap: theme.space['2'] }]}>{content}</View>;
  }

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={t('connection.tapToReconnect')}
      onPress={() => {
        void Haptics.selectionAsync().catch(() => {});
        onReconnect();
      }}
      style={({ pressed }) => [
        styles.row,
        {
          minHeight: theme.size.touch,
          paddingHorizontal: theme.space['2'],
          marginRight: -theme.space['2'],
          borderRadius: theme.radius.row,
          gap: theme.space['2'],
          backgroundColor: pressed ? theme.color['surface.sunken'] : 'transparent',
        },
      ]}
    >
      {content}
    </Pressable>
  );
}

export function MetaLine({
  items,
  style,
}: {
  /** Strings, or text elements such as the lineup of a task with several agents. */
  items: ReactNode[];
  style?: StyleProp<TextStyle>;
}) {
  const theme = useTheme();
  const shown = items.filter(Boolean);
  if (shown.length === 0) return null;
  return (
    <Text
      style={[textStyle(theme, 'caption', 'regular'), { color: theme.color['text.muted'] }, style]}
    >
      {shown.map((item, idx) => (
        <Fragment key={idx}>
          {idx > 0 && ' · '}
          {item}
        </Fragment>
      ))}
    </Text>
  );
}

/**
 * Tracks whether a soft keyboard with non-zero height is currently visible, using the same
 * platform events as KeyboardAvoidingView so bottom safe-area padding can yield cleanly while
 * the keyboard is open without double-padding above it (DESIGN 7, 10).
 */
export function useKeyboardVisible(): boolean {
  const [visible, setVisible] = useState(() => Keyboard.isVisible());

  useEffect(() => {
    const showEvent = Platform.OS === 'ios' ? 'keyboardWillShow' : 'keyboardDidShow';
    const hideEvent = Platform.OS === 'ios' ? 'keyboardWillHide' : 'keyboardDidHide';
    const onShow = Keyboard.addListener(showEvent, (event) => {
      if ((event.endCoordinates?.height ?? 1) > 0) setVisible(true);
    });
    const onHide = Keyboard.addListener(hideEvent, () => {
      setVisible(false);
    });
    return () => {
      onShow.remove();
      onHide.remove();
    };
  }, []);

  return visible;
}

/**
 * Cross-platform keyboard-avoiding container (DESIGN 10): measures its own window Y offset so
 * padding works accurately on both iOS and Android (including Android 15+ edge-to-edge where
 * adjustResize no longer shrinks the root window, while avoiding double padding on older Android
 * where adjustResize already shrinks the frame).
 */
export function KeyboardContainer({
  children,
  style,
}: {
  children: ReactNode;
  style?: StyleProp<ViewStyle>;
}) {
  const containerRef = useRef<ComponentRef<typeof View>>(null);
  const [verticalOffset, setVerticalOffset] = useState(0);

  const measureOffset = useCallback(() => {
    containerRef.current?.measureInWindow((_x, y) => {
      if (Number.isFinite(y) && y >= 0) {
        setVerticalOffset((prev) => (Math.abs(prev - y) > 1 ? y : prev));
      }
    });
  }, []);

  useEffect(() => {
    const showEvent = Platform.OS === 'ios' ? 'keyboardWillShow' : 'keyboardDidShow';
    const sub = Keyboard.addListener(showEvent, measureOffset);
    return () => sub.remove();
  }, [measureOffset]);

  return (
    <View ref={containerRef} style={[styles.flex1, style]} onLayout={measureOffset}>
      <KeyboardAvoidingView
        style={styles.flex1}
        behavior="padding"
        keyboardVerticalOffset={verticalOffset}
      >
        {children}
      </KeyboardAvoidingView>
    </View>
  );
}

/** Native bottom sheet for phone disclosures and menus with swipe-down-to-dismiss (DESIGN 2, 3, 8, 11). */
export function BottomSheet(props: {
  open: boolean;
  onClose: () => void;
  title?: string;
  scrollable?: boolean;
  footer?: ReactNode;
  children: ReactNode;
}) {
  if (!props.open) return null;
  return <BottomSheetModal {...props} />;
}

function BottomSheetModal({
  open,
  onClose,
  title,
  scrollable = true,
  footer,
  children,
}: {
  open: boolean;
  onClose: () => void;
  title?: string;
  scrollable?: boolean;
  footer?: ReactNode;
  children: ReactNode;
}) {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const { height: windowHeight } = useWindowDimensions();
  const maxSheetHeight = Math.round(windowHeight * 0.85);
  const reducedMotion = usePrefersReducedMotion();
  const translateY = useSharedValue(0);
  const sheetOpacity = useSharedValue(1);
  const backdropProgress = useSharedValue(1);
  const sheetHeight = useSharedValue(320);

  useEffect(() => {
    if (!open) return;
    if (reducedMotion) {
      // Replace slide-up movement with a calm opacity fade (DESIGN 11, #119).
      translateY.value = 0;
      sheetOpacity.value = 0;
      backdropProgress.value = 0;
      sheetOpacity.value = withTiming(1, { duration: theme.motion.small });
      backdropProgress.value = withTiming(1, { duration: theme.motion.small });
      return;
    }
    sheetOpacity.value = 1;
    translateY.value = 180;
    backdropProgress.value = 0;
    translateY.value = withTiming(0, {
      duration: theme.motion.panel,
      easing: Easing.out(Easing.cubic),
    });
    backdropProgress.value = withTiming(1, { duration: theme.motion.panel });
  }, [
    open,
    reducedMotion,
    sheetOpacity,
    theme.motion.panel,
    theme.motion.small,
    translateY,
    backdropProgress,
  ]);

  const pan = useMemo(
    () =>
      Gesture.Pan()
        .activeOffsetY(6)
        .onUpdate((event) => {
          translateY.value = clampSheetOffset(event.translationY);
        })
        .onEnd((event) => {
          if (shouldDismissSheet(event.translationY, event.velocityY, sheetHeight.value)) {
            runOnJS(triggerLightHaptic)();
            if (reducedMotion) {
              runOnJS(onClose)();
            } else {
              translateY.value = withTiming(
                Math.max(sheetHeight.value, 320),
                { duration: theme.motion.small, easing: Easing.in(Easing.cubic) },
                (finished) => {
                  if (finished) runOnJS(onClose)();
                },
              );
            }
          } else {
            translateY.value = withTiming(0, {
              duration: reducedMotion ? 0 : theme.motion.small,
              easing: Easing.out(Easing.cubic),
            });
          }
        }),
    [onClose, reducedMotion, sheetHeight, theme.motion.small, translateY],
  );

  const sheetAnimatedStyle = useAnimatedStyle(() => ({
    opacity: sheetOpacity.value,
    transform: [{ translateY: translateY.value }],
  }));

  const backdropAnimatedStyle = useAnimatedStyle(() => ({
    opacity: sheetBackdropOpacity(
      Math.max(0, translateY.value),
      backdropProgress.value,
      Math.max(220, sheetHeight.value),
    ),
  }));

  return (
    <Modal visible={open} transparent animationType="none" onRequestClose={onClose}>
      <GestureHandlerRootView style={styles.sheetRoot}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t('mobile.common.close')}
          onPress={onClose}
          style={styles.backdropPress}
        >
          <Animated.View
            style={[
              styles.backdropFill,
              { backgroundColor: theme.color['overlay.scrim'] },
              backdropAnimatedStyle,
            ]}
          />
        </Pressable>
        <KeyboardAvoidingView
          behavior={Platform.OS === 'ios' ? 'padding' : undefined}
          pointerEvents="box-none"
          style={styles.sheetAvoiding}
        >
          <GestureDetector gesture={pan}>
            <Animated.View
              onLayout={(event) => {
                const nextHeight = event.nativeEvent.layout.height;
                if (nextHeight > 0) sheetHeight.value = nextHeight;
              }}
              style={[
                theme.overlayShadow,
                sheetAnimatedStyle,
                {
                  maxHeight: maxSheetHeight,
                  backgroundColor: theme.color['surface.card'],
                  borderTopLeftRadius: theme.radius.sheet,
                  borderTopRightRadius: theme.radius.sheet,
                  borderTopWidth: StyleSheet.hairlineWidth,
                  borderTopColor: theme.color.line,
                  paddingTop: theme.space['3'],
                  paddingHorizontal: theme.space['4'],
                  paddingBottom: bottomBarPadding(insets.bottom),
                  gap: theme.space['2'],
                },
              ]}
            >
              <View
                style={[
                  styles.handle,
                  { backgroundColor: theme.color.line, borderRadius: theme.radius.full },
                ]}
              />
              {title && (
                <Text
                  numberOfLines={2}
                  style={[
                    textStyle(theme, 'secondary', 'medium'),
                    { color: theme.color['text.muted'], paddingBottom: theme.space['1'] },
                  ]}
                >
                  {title}
                </Text>
              )}
              {scrollable ? (
                <ScrollView
                  nestedScrollEnabled
                  keyboardShouldPersistTaps="handled"
                  showsVerticalScrollIndicator={false}
                  style={styles.sheetScroll}
                  contentContainerStyle={{ gap: theme.space['2'] }}
                >
                  {children}
                </ScrollView>
              ) : (
                children
              )}
              {footer ? <View style={{ paddingTop: theme.space['2'] }}>{footer}</View> : null}
            </Animated.View>
          </GestureDetector>
        </KeyboardAvoidingView>
      </GestureHandlerRootView>
    </Modal>
  );
}

/**
 * Full-screen review modal (diff, workspace files) with native swipe-down dismiss on iOS
 * (`pageSheet`) and header drag-down dismiss on Android without interfering with inner scrolls.
 */
export function FullscreenModal({
  visible,
  onClose,
  header,
  backgroundColor,
  showHandle = true,
  children,
}: {
  visible: boolean;
  onClose: () => void;
  header: ReactNode;
  backgroundColor?: string;
  showHandle?: boolean;
  children: ReactNode;
}) {
  const theme = useTheme();
  const surfaceBg = backgroundColor ?? theme.color['surface.page'];
  const reducedMotion = usePrefersReducedMotion();
  const translateY = useSharedValue(0);

  useEffect(() => {
    if (visible) translateY.value = 0;
  }, [visible, translateY]);

  const headerPan = useMemo(
    () =>
      Gesture.Pan()
        .activeOffsetY(8)
        .onUpdate((event) => {
          translateY.value = Math.max(0, event.translationY);
        })
        .onEnd((event) => {
          if (shouldDismissSheet(event.translationY, event.velocityY, 420)) {
            runOnJS(triggerLightHaptic)();
            if (reducedMotion) {
              runOnJS(onClose)();
            } else {
              translateY.value = withTiming(
                600,
                { duration: theme.motion.panel, easing: Easing.in(Easing.cubic) },
                (finished) => {
                  if (finished) runOnJS(onClose)();
                },
              );
            }
          } else {
            translateY.value = withTiming(0, {
              duration: reducedMotion ? 0 : theme.motion.small,
              easing: Easing.out(Easing.cubic),
            });
          }
        }),
    [onClose, reducedMotion, theme.motion.panel, theme.motion.small, translateY],
  );

  const animatedStyle = useAnimatedStyle(() => ({
    transform: [{ translateY: translateY.value }],
  }));

  if (Platform.OS === 'ios') {
    return (
      <Modal
        visible={visible}
        animationType={modalAnimationType(reducedMotion)}
        presentationStyle="pageSheet"
        onRequestClose={onClose}
      >
        <SafeAreaView style={[styles.flex1, { backgroundColor: surfaceBg }]}>
          {header}
          {children}
        </SafeAreaView>
      </Modal>
    );
  }

  return (
    <Modal
      visible={visible}
      transparent
      animationType={modalAnimationType(reducedMotion)}
      onRequestClose={onClose}
    >
      <GestureHandlerRootView style={styles.flex1}>
        <Animated.View style={[styles.flex1, animatedStyle, { backgroundColor: surfaceBg }]}>
          <SafeAreaView style={styles.flex1}>
            <GestureDetector gesture={headerPan}>
              <View>
                {showHandle && (
                  <View
                    style={[
                      styles.modalHandle,
                      { backgroundColor: theme.color.line, borderRadius: theme.radius.full },
                    ]}
                  />
                )}
                {header}
              </View>
            </GestureDetector>
            {children}
          </SafeAreaView>
        </Animated.View>
      </GestureHandlerRootView>
    </Modal>
  );
}

export function SheetItem({
  icon: Icon,
  label,
  description,
  emphasis = false,
  destructive = false,
  disabled = false,
  onPress,
}: {
  icon?: PhosphorIcon;
  label: string;
  description?: string;
  emphasis?: boolean;
  destructive?: boolean;
  disabled?: boolean;
  onPress: () => void;
}) {
  const theme = useTheme();
  const color = destructive ? theme.color['status.failed'] : theme.color['text.primary'];
  const iconColor = destructive
    ? color
    : emphasis
      ? theme.color['text.primary']
      : theme.color['text.secondary'];
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        styles.sheetItem,
        {
          minHeight: description ? 56 : 48,
          paddingHorizontal: theme.space['2'],
          paddingVertical: theme.space['2'],
          borderRadius: theme.radius.row,
          gap: theme.space['3'],
          backgroundColor: pressed ? theme.color['surface.sunken'] : 'transparent',
          opacity: disabled ? 0.45 : 1,
        },
      ]}
    >
      {Icon && <Icon size={20} color={iconColor} />}
      <View style={styles.flex1}>
        <Text style={[textStyle(theme, 'body', emphasis ? 'semibold' : 'medium'), { color }]}>
          {label}
        </Text>
        {description ? (
          <Text
            style={[textStyle(theme, 'caption', 'regular'), { color: theme.color['text.muted'] }]}
          >
            {description}
          </Text>
        ) : null}
      </View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  welcome: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  button: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
  },
  chip: {
    maxWidth: '100%',
  },
  shrink: {
    flexShrink: 1,
  },
  noShrink: {
    flexShrink: 0,
  },
  switchWrap: {
    justifyContent: 'center',
  },
  segmentedScroll: {
    flexGrow: 0,
    maxWidth: '100%',
    alignSelf: 'flex-start',
  },
  segmentedScrollContent: {
    flexGrow: 1,
  },
  segmentedTrack: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  segmentedOption: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
  },
  rowLink: {
    width: '100%',
    flexDirection: 'row',
    alignItems: 'center',
  },
  collapsibleToggle: {
    alignSelf: 'flex-start',
    justifyContent: 'center',
  },
  alertRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
  },
  alertIcon: {
    marginTop: 2,
    flexShrink: 0,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  flex1: {
    flex: 1,
    minWidth: 0,
  },
  empty: {
    alignItems: 'center',
    justifyContent: 'center',
  },
  centerText: {
    textAlign: 'center',
  },
  skeletonRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
  },
  sheetRoot: {
    flex: 1,
    justifyContent: 'flex-end',
  },
  sheetAvoiding: {
    flex: 1,
    justifyContent: 'flex-end',
  },
  sheetScroll: {
    flexShrink: 1,
  },
  backdropPress: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
  },
  backdropFill: {
    flex: 1,
  },
  handle: {
    alignSelf: 'center',
    width: 36,
    height: 4,
    marginBottom: 4,
  },
  modalHandle: {
    alignSelf: 'center',
    width: 36,
    height: 4,
    marginTop: 8,
  },
  sheetItem: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  scrollToBottomAnchor: {
    position: 'absolute',
    left: 0,
    right: 0,
    alignItems: 'center',
    zIndex: 20,
  },
  scrollToBottomBtn: {
    alignItems: 'center',
    justifyContent: 'center',
  },
});

/**
 * Floating "scroll to bottom" circular button centered above a composer (DESIGN 8, 9, 10).
 * Render as a sibling of the ScrollView inside its `flex: 1` wrapper so it anchors cleanly at
 * `bottom: offset` above the composer dock without relying on percentage `bottom: '100%'` over
 * an auto-height sibling container in Yoga.
 */
export function ScrollToBottomButton({
  visible,
  onPress,
  offset,
}: {
  visible: boolean;
  onPress: () => void;
  offset?: number;
}) {
  const theme = useTheme();
  if (!visible) return null;
  const gap = offset ?? theme.space['3'];
  return (
    <View pointerEvents="box-none" style={[styles.scrollToBottomAnchor, { bottom: gap }]}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t('chat.scroll.toBottom')}
        onPress={onPress}
        style={({ pressed }) => [
          theme.overlayShadow,
          styles.scrollToBottomBtn,
          {
            width: theme.size.touch,
            height: theme.size.touch,
            borderRadius: theme.radius.full,
            borderWidth: StyleSheet.hairlineWidth,
            borderColor: theme.color.line,
            backgroundColor: pressed ? theme.color['surface.sunken'] : theme.color['surface.card'],
          },
        ]}
      >
        <ArrowDown size={20} color={theme.color['text.primary']} />
      </Pressable>
    </View>
  );
}
