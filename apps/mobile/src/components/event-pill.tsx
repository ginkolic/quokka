// Transient top overlay pill for background approvals and completed/failed tasks (PRODUCT 6,
// DESIGN 2, 8, 11): enters with a critically damped spring, tracks upward drag 1:1 to dismiss,
// and honors reduced motion.
import type { Approval } from '@quokka/protocol';
import { t } from '@quokka/strings';
import * as Haptics from 'expo-haptics';
import { usePathname, useRouter } from 'expo-router';
import { CheckCircle, XCircle } from 'phosphor-react-native';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import Animated, {
  Easing,
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  withTiming,
} from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  detectMobileEvent,
  type ActiveScreen,
  type MobileEventAlert,
} from '../lib/mobile-events.ts';
import { mobileDecisionRoute } from '../lib/notifications.ts';
import { useMobileNav } from '../state/mobile-nav.tsx';
import { useQuokka } from '../state/quokka.tsx';
import { textStyle, useTheme } from '../theme/index.tsx';
import { usePrefersReducedMotion, useSettle } from './ui.tsx';

function waitingOnly(approvals: Record<string, Approval>): Record<string, Approval> {
  const result: Record<string, Approval> = {};
  for (const [id, approval] of Object.entries(approvals)) {
    if (approval.state === 'waiting') result[id] = approval;
  }
  return result;
}

const APPROVAL_MS = 6000;
const TASK_MS = 4500;
const OFF_SCREEN_Y = -80;

export function EventPillHost() {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const pathname = usePathname();
  const reducedMotion = usePrefersReducedMotion();
  const { state } = useQuokka();
  const { activePage, activeTaskId } = useMobileNav();

  const screen: ActiveScreen =
    pathname === '/needs-you'
      ? 'needs-you'
      : pathname === '/chat' || pathname === '/assistant'
        ? 'chat'
        : pathname === '/' || pathname === ''
          ? activePage
          : 'other';

  const settle = useSettle();
  const [alert, setAlert] = useState<MobileEventAlert | undefined>();
  const translateY = useSharedValue(OFF_SCREEN_Y);
  const opacity = useSharedValue(0);
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const hydratedRef = useRef(false);
  const prevApprovalsRef = useRef(waitingOnly(state.approvals));
  const prevTasksRef = useRef(state.tasks);

  const clearAlert = useCallback(() => {
    setAlert(undefined);
  }, []);

  const dismiss = useCallback(() => {
    clearTimeout(timerRef.current);
    const timingOpts = { duration: theme.motion.small, easing: Easing.out(Easing.cubic) };
    if (reducedMotion) {
      // Fade out in place without sliding off screen (DESIGN 11, #119).
      translateY.value = 0;
    } else {
      translateY.value = withTiming(OFF_SCREEN_Y, timingOpts);
    }
    opacity.value = withTiming(0, timingOpts, (finished) => {
      if (finished) runOnJS(clearAlert)();
    });
  }, [clearAlert, opacity, reducedMotion, theme.motion.small, translateY]);

  const show = useCallback(
    (next: MobileEventAlert) => {
      clearTimeout(timerRef.current);
      setAlert(next);
      void Haptics.notificationAsync(
        next.kind === 'task-failed'
          ? Haptics.NotificationFeedbackType.Warning
          : Haptics.NotificationFeedbackType.Success,
      ).catch(() => {});
      if (reducedMotion) {
        // Fade in without vertical slide-in (DESIGN 11, #119).
        translateY.value = 0;
        opacity.value = 0;
        opacity.value = withTiming(1, { duration: theme.motion.small });
      } else {
        translateY.value = OFF_SCREEN_Y;
        opacity.value = 0;
        translateY.value = withSpring(0, theme.easing.standard);
        opacity.value = withTiming(1, {
          duration: theme.motion.small,
          easing: Easing.out(Easing.cubic),
        });
      }
      timerRef.current = setTimeout(dismiss, next.kind === 'needs-you' ? APPROVAL_MS : TASK_MS);
    },
    [dismiss, opacity, reducedMotion, theme.easing.standard, theme.motion.small, translateY],
  );

  useEffect(() => {
    const waitingApprovals = waitingOnly(state.approvals);
    // Wait until initial sync finishes so hydrating historical tasks/approvals never fires pills.
    if (state.items === undefined) {
      hydratedRef.current = false;
      prevApprovalsRef.current = waitingApprovals;
      prevTasksRef.current = state.tasks;
      return;
    }
    if (!hydratedRef.current) {
      hydratedRef.current = true;
      prevApprovalsRef.current = waitingApprovals;
      prevTasksRef.current = state.tasks;
      return;
    }

    const next = detectMobileEvent(
      prevApprovalsRef.current,
      waitingApprovals,
      prevTasksRef.current,
      state.tasks,
      { screen, ...(activeTaskId ? { activeTaskId } : {}) },
    );
    prevApprovalsRef.current = waitingApprovals;
    prevTasksRef.current = state.tasks;
    if (next) show(next);
  }, [state.items, state.approvals, state.tasks, screen, activeTaskId, show]);

  useEffect(() => () => clearTimeout(timerRef.current), []);

  const swipeUp = useMemo(() => {
    const springCfg = theme.easing.standard;
    const smallMs = reducedMotion ? 0 : theme.motion.small;
    return Gesture.Pan()
      .minDistance(8)
      .onUpdate((ev) => {
        if (ev.translationY < 0) {
          translateY.value = ev.translationY;
          opacity.value = Math.max(0.25, 1 + ev.translationY / 80);
        } else {
          translateY.value = ev.translationY * 0.25;
          opacity.value = 1;
        }
      })
      .onEnd((ev) => {
        if (ev.translationY < -24 || ev.velocityY < -300) {
          runOnJS(dismiss)();
        } else {
          translateY.value = reducedMotion ? 0 : withSpring(0, springCfg);
          opacity.value = withTiming(1, { duration: smallMs });
        }
      });
  }, [dismiss, opacity, reducedMotion, theme.easing.standard, theme.motion.small, translateY]);

  const animatedStyle = useAnimatedStyle(() => ({
    transform: [{ translateY: translateY.value }],
    opacity: opacity.value,
  }));

  if (!alert) return null;

  const isNeeds = alert.kind === 'needs-you';
  const label = isNeeds
    ? t('mobile.event.needsYou', { what: alert.title })
    : alert.kind === 'task-done'
      ? t('mobile.event.taskDone', { title: alert.title })
      : t('mobile.event.taskFailed', { title: alert.title });
  const cta = isNeeds ? t('mobile.event.handle') : t('mobile.event.view');

  const onTap = settle.guard(() => {
    const target = alert;
    settle.moved();
    dismiss();
    if (target.kind === 'needs-you') {
      router.push(mobileDecisionRoute(target.targetId));
    } else if (target.targetId) {
      const from =
        pathname === '/needs-you'
          ? 'needs-you'
          : pathname === '/chat' || pathname === '/assistant'
            ? 'chat'
            : activePage;
      router.push({ pathname: '/tasks/[id]', params: { id: target.targetId, from } });
    }
  });

  return (
    <View
      pointerEvents="box-none"
      accessibilityLiveRegion="polite"
      style={[
        styles.host,
        {
          top: Math.max(insets.top, theme.space['2']) + theme.space['2'],
          paddingHorizontal: theme.space['3'],
        },
      ]}
    >
      <GestureDetector gesture={swipeUp}>
        <Animated.View style={[animatedStyle, styles.pillWrap]}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`${label} ${cta}`}
            onPress={onTap}
            style={[
              styles.pill,
              theme.overlayShadow,
              {
                minHeight: theme.size.touch,
                paddingHorizontal: theme.space['4'],
                gap: theme.space['2'],
                borderRadius: theme.radius.full,
                backgroundColor: theme.color['surface.card'],
                borderColor: isNeeds ? theme.color['status.needsYou'] : theme.color.line,
                borderWidth: isNeeds ? 1 : StyleSheet.hairlineWidth,
              },
            ]}
          >
            {isNeeds ? (
              <View
                style={[
                  styles.needsDot,
                  {
                    borderRadius: theme.radius.full,
                    backgroundColor: theme.color['status.needsYou'],
                  },
                ]}
              />
            ) : alert.kind === 'task-done' ? (
              <CheckCircle size={16} color={theme.color['status.done']} />
            ) : (
              <XCircle size={16} color={theme.color['status.failed']} />
            )}
            <Text
              numberOfLines={1}
              style={[
                textStyle(theme, 'secondary', 'medium'),
                styles.label,
                { color: theme.color['text.primary'] },
              ]}
            >
              {label}
            </Text>
            <Text
              style={[
                textStyle(theme, 'caption', 'semibold'),
                { color: isNeeds ? theme.color['status.needsYou'] : theme.color.accent },
              ]}
            >
              {cta}
            </Text>
          </Pressable>
        </Animated.View>
      </GestureDetector>
    </View>
  );
}

const styles = StyleSheet.create({
  host: {
    position: 'absolute',
    left: 0,
    right: 0,
    zIndex: 50,
    alignItems: 'center',
  },
  pillWrap: {
    maxWidth: '100%',
  },
  pill: {
    flexDirection: 'row',
    alignItems: 'center',
    maxWidth: '100%',
  },
  needsDot: {
    width: 8,
    height: 8,
  },
  label: {
    flexShrink: 1,
  },
});
