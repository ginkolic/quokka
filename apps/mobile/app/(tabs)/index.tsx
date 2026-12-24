// Conversation-first mobile home with 1:1 direct-manipulation Right-Push Left Desk (PRODUCT 6,
// DESIGN 2, 7, 11, Mobile Mode C):
// - Lands directly in Conversation under the centered LivingQuokkaHeader.
// - Swiping right anywhere on Conversation (axis-gated so vertical scrolling never conflicts) or
//   tapping the top Quokka anchor pushes Conversation aside to expose MobileLeftDesk.
// - Deep links (`?page=today`, `?approval=<id>`) route seamlessly to Needs you or Decision.
import { t } from '@quokka/strings';
import * as Haptics from 'expo-haptics';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { ListBullets } from 'phosphor-react-native';
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  BackHandler,
  Keyboard,
  Pressable,
  StyleSheet,
  useWindowDimensions,
  View,
} from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import Animated, {
  interpolate,
  runOnJS,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withSpring,
  withTiming,
} from 'react-native-reanimated';
import { AssistantPane } from '../../src/components/assistant-pane.tsx';
import { LivingQuokkaHeader, MobileLeftDesk } from '../../src/components/thumb-nav.tsx';
import { leftDeskPanOffsets } from '../../src/lib/gestures.ts';
import { parseHomePageParam } from '../../src/lib/mobile-events.ts';
import { useMobileNav } from '../../src/state/mobile-nav.tsx';
import { useTheme } from '../../src/theme/index.tsx';

const DESK_WIDTH_RATIO = 0.84;
const DESK_MAX_WIDTH = 320;

export default function MobileHomeScreen() {
  const theme = useTheme();
  const router = useRouter();
  const reducedMotion = useReducedMotion();
  const { width: windowWidth } = useWindowDimensions();
  const { setActivePage, deskPanRef } = useMobileNav();
  const params = useLocalSearchParams<{ page?: string; approval?: string }>();

  const deskWidth = Math.min(DESK_MAX_WIDTH, Math.round(windowWidth * DESK_WIDTH_RATIO));
  const [deskOpen, setDeskOpen] = useState(false);
  const [outlineAvailable, setOutlineAvailable] = useState(false);
  const [openOutlineSignal, setOpenOutlineSignal] = useState(0);
  const progress = useSharedValue(0);
  const startProgress = useSharedValue(0);

  useEffect(() => {
    setActivePage('chat');
  }, [setActivePage]);

  // Honor legacy deep links to ?page=today or ?approval=<id>.
  useEffect(() => {
    const approvalId = typeof params.approval === 'string' ? params.approval : undefined;
    if (approvalId) {
      router.push({ pathname: '/decision/[id]', params: { id: approvalId } });
      return;
    }
    if (parseHomePageParam(params.page) === 'today') {
      router.push('/needs-you');
    }
  }, [params.approval, params.page, router]);

  const animateTo = useCallback(
    (open: boolean) => {
      setDeskOpen(open);
      if (open) Keyboard.dismiss();
      const target = open ? 1 : 0;
      if (reducedMotion) {
        progress.value = withTiming(target, { duration: 1 });
      } else {
        progress.value = withSpring(target, theme.easing.standard);
      }
    },
    [progress, reducedMotion, theme.easing.standard],
  );

  const openDesk = useCallback(() => {
    void Haptics.selectionAsync().catch(() => {});
    animateTo(true);
  }, [animateTo]);

  const closeDesk = useCallback(() => {
    animateTo(false);
  }, [animateTo]);

  // Android hardware back closes the open Left Desk instead of exiting the app.
  useEffect(() => {
    if (!deskOpen) return;
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      closeDesk();
      return true;
    });
    return () => sub.remove();
  }, [deskOpen, closeDesk]);

  const pan = useMemo(() => {
    const offsets = leftDeskPanOffsets(deskOpen);
    const syncState = (nextOpen: boolean) => {
      if (nextOpen) {
        Keyboard.dismiss();
        void Haptics.selectionAsync().catch(() => {});
      }
      setDeskOpen(nextOpen);
    };
    return Gesture.Pan()
      .withRef(deskPanRef)
      .activeOffsetX(offsets.activeOffsetX)
      .failOffsetX(offsets.failOffsetX)
      .failOffsetY(offsets.failOffsetY)
      .onBegin(() => {
        startProgress.value = progress.value;
      })
      .onUpdate((ev) => {
        const next = Math.max(0, Math.min(1, startProgress.value + ev.translationX / deskWidth));
        progress.value = next;
      })
      .onEnd((ev) => {
        const current = progress.value;
        const shouldOpen = ev.velocityX > 480 ? true : ev.velocityX < -480 ? false : current > 0.32;
        const target = shouldOpen ? 1 : 0;
        if (reducedMotion) {
          progress.value = withTiming(target, { duration: 1 });
        } else {
          progress.value = withSpring(target, theme.easing.standard);
        }
        runOnJS(syncState)(shouldOpen);
      });
  }, [
    deskOpen,
    deskPanRef,
    deskWidth,
    progress,
    reducedMotion,
    startProgress,
    theme.easing.standard,
  ]);

  const deskStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: interpolate(progress.value, [0, 1], [-24, 0]) }],
    opacity: interpolate(progress.value, [0, 0.25, 1], [0, 1, 1]),
  }));

  const stageStyle = useAnimatedStyle(() => ({
    transform: [
      { translateX: progress.value * deskWidth },
      { scale: interpolate(progress.value, [0, 1], [1, 0.96]) },
    ],
    borderRadius: interpolate(progress.value, [0, 1], [0, theme.radius.sheet]),
  }));

  const scrimStyle = useAnimatedStyle(() => ({
    opacity: progress.value,
  }));

  return (
    <View style={[styles.root, { backgroundColor: theme.color['surface.page'] }]}>
      {/* Left Desk sitting underneath, revealed by right-push gesture or tapping top Quokka */}
      <Animated.View
        pointerEvents={deskOpen ? 'auto' : 'none'}
        style={[
          styles.deskLayer,
          deskStyle,
          {
            width: deskWidth,
            borderRightWidth: StyleSheet.hairlineWidth,
            borderRightColor: theme.color.line,
          },
        ]}
      >
        <MobileLeftDesk open={deskOpen} onClose={closeDesk} />
      </Animated.View>

      {/* Primary Conversation stage pushed right 1:1 */}
      <GestureDetector gesture={pan}>
        <Animated.View
          style={[styles.stage, stageStyle, { backgroundColor: theme.color['surface.page'] }]}
        >
          <LivingQuokkaHeader
            onOpenDesk={openDesk}
            trailing={
              outlineAvailable ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={t('chat.outline.title')}
                  onPress={() => {
                    void Haptics.selectionAsync().catch(() => {});
                    setOpenOutlineSignal((n) => n + 1);
                  }}
                  style={({ pressed }) => [
                    styles.headerIconBtn,
                    {
                      width: theme.size.touch,
                      height: theme.size.touch,
                      borderRadius: theme.radius.full,
                      backgroundColor: pressed ? theme.color['surface.sunken'] : 'transparent',
                    },
                  ]}
                >
                  <ListBullets size={20} color={theme.color['text.secondary']} />
                </Pressable>
              ) : undefined
            }
          />
          <View style={styles.flex1}>
            <AssistantPane
              standalone
              onOutlineAvailableChange={setOutlineAvailable}
              openOutlineSignal={openOutlineSignal}
            />
          </View>

          {deskOpen && (
            <Animated.View
              style={[
                StyleSheet.absoluteFill,
                scrimStyle,
                { backgroundColor: theme.color['overlay.scrim'] },
              ]}
            >
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t('shell.hub.closeDesk')}
                onPress={closeDesk}
                style={styles.flex1}
              />
            </Animated.View>
          )}
        </Animated.View>
      </GestureDetector>
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    overflow: 'hidden',
  },
  flex1: {
    flex: 1,
  },
  deskLayer: {
    position: 'absolute',
    top: 0,
    bottom: 0,
    left: 0,
    zIndex: 1,
  },
  stage: {
    flex: 1,
    zIndex: 2,
    overflow: 'hidden',
  },
  headerIconBtn: {
    alignItems: 'center',
    justifyContent: 'center',
  },
});
