// Fullscreen attachment image preview with pinch-to-zoom, double-tap zoom, zoomed panning,
// and drag-down-to-dismiss (DESIGN 8, 10, 11, 14). Always retains the explicit close button.
import { t } from '@quokka/strings';
import * as Haptics from 'expo-haptics';
import { X } from 'phosphor-react-native';
import { useEffect, useMemo, useState } from 'react';
import { Image, Modal, Pressable, StyleSheet, Text, View } from 'react-native';
import { Gesture, GestureDetector, GestureHandlerRootView } from 'react-native-gesture-handler';
import Animated, {
  Easing,
  runOnJS,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withTiming,
} from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  clampZoomScale,
  clampZoomTranslation,
  shouldDismissImagePreview,
} from '../lib/gestures.ts';
import type { MobileImageSource } from '../lib/images.ts';
import { textStyle, useTheme } from '../theme/index.tsx';
import { WorkingRing } from './ui.tsx';

const MIN_SCALE = 1;
const MAX_SCALE = 4;
const DOUBLE_TAP_SCALE = 2.5;

function triggerLightHaptic() {
  void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
}

export function ImagePreviewModal({
  source,
  onClose,
}: {
  source: MobileImageSource | undefined;
  onClose: () => void;
}) {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const reducedMotion = useReducedMotion();

  const scale = useSharedValue(1);
  const savedScale = useSharedValue(1);
  const translateX = useSharedValue(0);
  const translateY = useSharedValue(0);
  const savedTranslateX = useSharedValue(0);
  const savedTranslateY = useSharedValue(0);
  const dismissY = useSharedValue(0);
  const viewportWidth = useSharedValue(0);
  const viewportHeight = useSharedValue(0);

  useEffect(() => {
    if (!source) return;
    scale.value = 1;
    savedScale.value = 1;
    translateX.value = 0;
    translateY.value = 0;
    savedTranslateX.value = 0;
    savedTranslateY.value = 0;
    dismissY.value = 0;
  }, [
    source,
    scale,
    savedScale,
    translateX,
    translateY,
    savedTranslateX,
    savedTranslateY,
    dismissY,
  ]);

  const gesture = useMemo(() => {
    const timingOpts = {
      duration: reducedMotion ? 0 : theme.motion.panel,
      easing: Easing.out(Easing.cubic),
    };
    const snapOpts = {
      duration: reducedMotion ? 0 : theme.motion.small,
      easing: Easing.out(Easing.cubic),
    };

    const doubleTap = Gesture.Tap()
      .numberOfTaps(2)
      .maxDistance(18)
      .onEnd((event, success) => {
        if (!success) return;
        runOnJS(triggerLightHaptic)();
        if (scale.value > 1.05) {
          scale.value = withTiming(1, timingOpts);
          savedScale.value = 1;
          translateX.value = withTiming(0, timingOpts);
          translateY.value = withTiming(0, timingOpts);
          savedTranslateX.value = 0;
          savedTranslateY.value = 0;
        } else {
          const targetScale = DOUBLE_TAP_SCALE;
          const centerX = viewportWidth.value / 2;
          const centerY = viewportHeight.value / 2;
          const nextX = clampZoomTranslation(
            (centerX - event.x) * (targetScale - 1),
            targetScale,
            viewportWidth.value,
          );
          const nextY = clampZoomTranslation(
            (centerY - event.y) * (targetScale - 1),
            targetScale,
            viewportHeight.value,
          );
          scale.value = withTiming(targetScale, timingOpts);
          savedScale.value = targetScale;
          translateX.value = withTiming(nextX, timingOpts);
          translateY.value = withTiming(nextY, timingOpts);
          savedTranslateX.value = nextX;
          savedTranslateY.value = nextY;
        }
      });

    const pinch = Gesture.Pinch()
      .onBegin(() => {
        savedScale.value = scale.value;
      })
      .onUpdate((event) => {
        const raw = savedScale.value * event.scale;
        scale.value = clampZoomScale(raw, 0.75, MAX_SCALE + 0.5);
      })
      .onEnd(() => {
        const clamped = clampZoomScale(scale.value, MIN_SCALE, MAX_SCALE);
        scale.value = withTiming(clamped, snapOpts);
        savedScale.value = clamped;
        const clampedX = clampZoomTranslation(translateX.value, clamped, viewportWidth.value);
        const clampedY = clampZoomTranslation(translateY.value, clamped, viewportHeight.value);
        translateX.value = withTiming(clampedX, snapOpts);
        translateY.value = withTiming(clampedY, snapOpts);
        savedTranslateX.value = clampedX;
        savedTranslateY.value = clampedY;
      });

    const pan = Gesture.Pan()
      .maxPointers(1)
      .minDistance(8)
      .onBegin(() => {
        savedTranslateX.value = translateX.value;
        savedTranslateY.value = translateY.value;
      })
      .onUpdate((event) => {
        if (scale.value > 1.01) {
          translateX.value = clampZoomTranslation(
            savedTranslateX.value + event.translationX,
            scale.value,
            viewportWidth.value,
          );
          translateY.value = clampZoomTranslation(
            savedTranslateY.value + event.translationY,
            scale.value,
            viewportHeight.value,
          );
        } else {
          dismissY.value = Math.max(0, event.translationY);
        }
      })
      .onEnd((event) => {
        if (scale.value > 1.01) {
          savedTranslateX.value = translateX.value;
          savedTranslateY.value = translateY.value;
          return;
        }
        if (shouldDismissImagePreview(event.translationY, event.velocityY)) {
          runOnJS(triggerLightHaptic)();
          if (reducedMotion) {
            runOnJS(onClose)();
          } else {
            dismissY.value = withTiming(
              Math.max(viewportHeight.value, 420),
              { duration: theme.motion.small, easing: Easing.in(Easing.cubic) },
              (finished) => {
                if (finished) runOnJS(onClose)();
              },
            );
          }
        } else {
          dismissY.value = withTiming(0, snapOpts);
        }
      });

    return Gesture.Simultaneous(doubleTap, pinch, pan);
  }, [
    dismissY,
    onClose,
    reducedMotion,
    savedScale,
    savedTranslateX,
    savedTranslateY,
    scale,
    theme.motion.panel,
    theme.motion.small,
    translateX,
    translateY,
    viewportHeight,
    viewportWidth,
  ]);

  const backdropStyle = useAnimatedStyle(() => {
    const progress = Math.min(1, Math.max(0, dismissY.value) / 280);
    return {
      opacity: Math.max(0.15, 1 - progress * 0.85),
    };
  });

  const headerStyle = useAnimatedStyle(() => {
    const progress = Math.min(1, Math.max(0, dismissY.value) / 140);
    return {
      opacity: Math.max(0, 1 - progress),
    };
  });

  const imageStyle = useAnimatedStyle(() => {
    const progress = Math.min(1, Math.max(0, dismissY.value) / 360);
    const dismissScale = 1 - progress * 0.14;
    return {
      transform: [
        { translateX: translateX.value },
        { translateY: translateY.value + dismissY.value },
        { scale: scale.value * dismissScale },
      ],
    };
  });

  const [imageLoading, setImageLoading] = useState(false);

  useEffect(() => {
    setImageLoading(Boolean(source));
  }, [source]);

  return (
    <Modal visible={source !== undefined} transparent animationType="fade" onRequestClose={onClose}>
      <GestureHandlerRootView style={styles.root}>
        <Animated.View
          pointerEvents="none"
          style={[styles.backdrop, { backgroundColor: theme.color['surface.page'] }, backdropStyle]}
        />
        <View
          style={[
            styles.content,
            {
              paddingTop: Math.max(insets.top, theme.space['4']),
              paddingBottom: Math.max(insets.bottom, theme.space['4']),
              paddingHorizontal: theme.space['4'],
            },
          ]}
        >
          <Animated.View style={[styles.header, { gap: theme.space['2'] }, headerStyle]}>
            <Text
              style={[
                textStyle(theme, 'secondary', 'medium'),
                { color: theme.color['text.secondary'] },
              ]}
            >
              {t('assistant.imagePreview')}
            </Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t('assistant.imageClose')}
              onPress={onClose}
              style={[styles.closeBtn, { width: theme.size.touch, height: theme.size.touch }]}
            >
              <X size={20} color={theme.color['text.primary']} />
            </Pressable>
          </Animated.View>
          <View
            style={styles.viewport}
            onLayout={(event) => {
              viewportWidth.value = event.nativeEvent.layout.width;
              viewportHeight.value = event.nativeEvent.layout.height;
            }}
          >
            {source && (
              <GestureDetector gesture={gesture}>
                <Animated.View style={[styles.imageWrap, imageStyle]}>
                  <Image
                    source={source}
                    accessibilityLabel={t('assistant.imageAlt')}
                    style={styles.previewImage}
                    resizeMode="contain"
                    onLoadStart={() => setImageLoading(true)}
                    onLoadEnd={() => setImageLoading(false)}
                    onError={() => setImageLoading(false)}
                  />
                  {imageLoading && (
                    <View
                      pointerEvents="none"
                      style={[
                        StyleSheet.absoluteFill,
                        { alignItems: 'center', justifyContent: 'center' },
                      ]}
                    >
                      <WorkingRing size={24} borderWidth={2} color={theme.color.accent} />
                    </View>
                  )}
                </Animated.View>
              </GestureDetector>
            )}
          </View>
        </View>
      </GestureHandlerRootView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  backdrop: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
  },
  content: {
    flex: 1,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    zIndex: 1,
  },
  closeBtn: {
    alignItems: 'center',
    justifyContent: 'center',
  },
  viewport: {
    flex: 1,
    overflow: 'hidden',
  },
  imageWrap: {
    flex: 1,
    width: '100%',
  },
  previewImage: {
    flex: 1,
    width: '100%',
  },
});
