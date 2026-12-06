// Two-page horizontal swipe home shell (PRODUCT 6, DESIGN 2, 7, 11, 14):
// Today (left, default) | Tasks (right), sharing the "今天 任务" header and the single-row bottom
// bar ([≡] NavOrb + slim composer that sends to the standalone Conversation screen).
// Uses a strictly axis-gated Reanimated + Gesture Handler pan instead of a horizontal ScrollView
// so vertical thumb scrolling, diagonal flicks, and nested horizontal scrolling never accidentally
// flip between Today and Tasks.
import { t } from '@quokka/strings';
import * as Haptics from 'expo-haptics';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { ArrowUp, ImageSquare } from 'phosphor-react-native';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Keyboard,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  useWindowDimensions,
  View,
} from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import Animated, {
  cancelAnimation,
  Easing,
  runOnJS,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withTiming,
} from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { isMobileDecisionSettling } from '../../src/components/approval-card.tsx';
import {
  ComposerAttachmentFeedback,
  ComposerAttachmentModals,
  ComposerAttachmentStrip,
  useMobileImageDraft,
} from '../../src/components/composer-attachments.tsx';
import { TasksPane } from '../../src/components/tasks-pane.tsx';
import { NavOrb, PullUpBar } from '../../src/components/thumb-nav.tsx';
import { TodayPane } from '../../src/components/today-pane.tsx';
import {
  bottomBarPadding,
  KeyboardContainer,
  useKeyboardVisible,
  WorkingRing,
  useSettle,
} from '../../src/components/ui.tsx';
import {
  clampPagerOffset,
  PAGER_ACTIVATE_X,
  PAGER_FAIL_OPPOSITE_X,
  PAGER_FAIL_Y,
  resolvePagerTargetIndex,
} from '../../src/lib/gestures.ts';
import {
  indexToPage,
  pageToIndex,
  parseHomePageParam,
  type HomePage,
} from '../../src/lib/mobile-events.ts';
import { useMobileNav } from '../../src/state/mobile-nav.tsx';
import { useQuokka } from '../../src/state/quokka.tsx';
import { textStyle, useTheme } from '../../src/theme/index.tsx';

export default function HomePagerScreen() {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const { width: windowWidth } = useWindowDimensions();
  const keyboardVisible = useKeyboardVisible();
  const reducedMotion = useReducedMotion();
  const { client, state, setAssistantPrefill } = useQuokka();
  const params = useLocalSearchParams<{ page?: string; approval?: string }>();
  const { activePage, setActivePage, pageRequest, requestHomePage } = useMobileNav();

  const [measuredWidth, setMeasuredWidth] = useState(0);
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | undefined>();
  const sendingRef = useRef(false);
  const settle = useSettle();
  const offline = state.connection === 'reconnecting';
  const visionBlocked = state.assistant?.vision === false;
  const imageDraft = useMobileImageDraft({
    client,
    offline,
    disabled: sending || visionBlocked,
  });
  const pageWidth = measuredWidth > 0 ? measuredWidth : windowWidth;
  const initializedRef = useRef(false);
  const currentPageRef = useRef<HomePage>(activePage);
  currentPageRef.current = activePage;

  const rawPage = Array.isArray(params.page) ? params.page[0] : params.page;
  const paramPage = parseHomePageParam(params.page);
  const paramApproval = typeof params.approval === 'string' ? params.approval : undefined;

  const initialIndex = pageToIndex(paramPage ?? activePage);
  const pageWidthSV = useSharedValue(pageWidth);
  const pageIndexSV = useSharedValue(initialIndex);
  const translateX = useSharedValue(-initialIndex * pageWidth);
  const dragOriginX = useSharedValue(0);
  const isDragging = useSharedValue(false);

  const animateToPage = useCallback(
    (page: HomePage, animated: boolean) => {
      const idx = pageToIndex(page);
      pageIndexSV.value = idx;
      if (pageWidth <= 0) return;
      const targetX = -idx * pageWidth;
      if (!animated || reducedMotion) {
        cancelAnimation(translateX);
        translateX.value = targetX;
        return;
      }
      translateX.value = withTiming(targetX, {
        duration: theme.motion.panel,
        easing: Easing.out(Easing.cubic),
      });
    },
    [pageIndexSV, pageWidth, reducedMotion, theme.motion.panel, translateX],
  );

  // Sync deep-link query params (?page=tasks, ?page=today, ?approval=<id>, legacy routes).
  useEffect(() => {
    if (paramApproval) {
      router.push({ pathname: '/decision/[id]', params: { id: paramApproval } });
      return;
    }
    if (rawPage === 'needs-you') {
      router.replace('/needs-you');
      return;
    }
    if (rawPage === 'assistant' || rawPage === 'chat') {
      router.push('/chat');
      return;
    }
    if (!paramPage) return;
    requestHomePage(paramPage);
  }, [rawPage, paramPage, paramApproval, requestHomePage, router]);

  // Snap initially (and on orientation width changes) without visible jump animation.
  useEffect(() => {
    pageWidthSV.value = pageWidth;
    if (pageWidth <= 0) return;
    const target = initializedRef.current
      ? currentPageRef.current
      : (paramPage ?? currentPageRef.current);
    animateToPage(target, false);
    initializedRef.current = true;
  }, [animateToPage, pageWidth, pageWidthSV, paramPage]);

  // Respond to programmatic page requests (from header tap, QuickSwitchSheet, TasksPane, etc.).
  const lastSeqRef = useRef(0);
  useEffect(() => {
    if (!pageRequest || pageRequest.seq === lastSeqRef.current) return;
    lastSeqRef.current = pageRequest.seq;
    animateToPage(pageRequest.page, initializedRef.current);
  }, [pageRequest, animateToPage]);

  const commitPage = useCallback(
    (nextIndex: number) => {
      const next = indexToPage(nextIndex);
      if (next !== currentPageRef.current) {
        void Haptics.selectionAsync().catch(() => {});
        setActivePage(next);
      }
    },
    [setActivePage],
  );

  const pagerPan = useMemo(() => {
    const onToday = activePage === 'today';
    return Gesture.Pan()
      .enabled(!keyboardVisible && pageWidth > 0)
      .maxPointers(1)
      .activeOffsetX(onToday ? -PAGER_ACTIVATE_X : PAGER_ACTIVATE_X)
      .failOffsetX(onToday ? PAGER_FAIL_OPPOSITE_X : -PAGER_FAIL_OPPOSITE_X)
      .failOffsetY([-PAGER_FAIL_Y, PAGER_FAIL_Y])
      .onStart((ev) => {
        cancelAnimation(translateX);
        isDragging.value = true;
        dragOriginX.value = ev.translationX;
      })
      .onUpdate((ev) => {
        const width = pageWidthSV.value;
        if (width <= 0) return;
        const base = -pageIndexSV.value * width;
        const delta = ev.translationX - dragOriginX.value;
        translateX.value = clampPagerOffset(base + delta, width);
      })
      .onEnd((ev, success) => {
        isDragging.value = false;
        const width = pageWidthSV.value;
        if (width <= 0) return;
        const currentIdx = pageIndexSV.value;
        const nextIdx = success
          ? resolvePagerTargetIndex(currentIdx, ev.translationX, ev.velocityX, width)
          : currentIdx;
        pageIndexSV.value = nextIdx;
        const targetX = -nextIdx * width;
        if (reducedMotion) {
          translateX.value = targetX;
        } else {
          translateX.value = withTiming(targetX, {
            duration: theme.motion.panel,
            easing: Easing.out(Easing.cubic),
          });
        }
        if (nextIdx !== currentIdx) {
          runOnJS(commitPage)(nextIdx);
        }
      })
      .onFinalize(() => {
        if (!isDragging.value) return;
        isDragging.value = false;
        const width = pageWidthSV.value;
        if (width <= 0) return;
        const targetX = -pageIndexSV.value * width;
        if (reducedMotion) {
          translateX.value = targetX;
        } else {
          translateX.value = withTiming(targetX, {
            duration: theme.motion.panel,
            easing: Easing.out(Easing.cubic),
          });
        }
      });
  }, [
    activePage,
    commitPage,
    dragOriginX,
    isDragging,
    keyboardVisible,
    pageIndexSV,
    pageWidth,
    pageWidthSV,
    reducedMotion,
    theme.motion.panel,
    translateX,
  ]);

  const trackAnimatedStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: translateX.value }],
  }));

  const selectHeaderPage = (page: HomePage) => {
    if (page === activePage) return;
    void Haptics.selectionAsync().catch(() => {});
    requestHomePage(page);
  };

  const trimmed = draft.trim();
  const hasContent = trimmed.length > 0 || imageDraft.images.length > 0;
  const canSendNow =
    hasContent && state.connection === 'live' && Boolean(client && state.assistant?.runtime);
  const sendDisabled = !hasContent || sending || imageDraft.uploading;
  const composerFeedback = sendError ?? imageDraft.error;

  const handleSend = async () => {
    if (sendingRef.current || settle.settling() || isMobileDecisionSettling()) return;
    if (!hasContent) return;
    if (offline) {
      setSendError(
        imageDraft.images.length > 0
          ? t('mobile.image.offlineDraftKept')
          : t('today.composerOffline'),
      );
      return;
    }

    if (!canSendNow || !client) {
      const handoffImages = imageDraft.images;
      setDraft('');
      imageDraft.clearImages();
      setSendError(undefined);
      Keyboard.dismiss();
      setAssistantPrefill(trimmed, undefined, handoffImages);
      router.push('/chat');
      return;
    }

    sendingRef.current = true;
    setSending(true);
    setSendError(undefined);
    try {
      const uploaded = await imageDraft.prepareAndUploadAll();
      if (!uploaded.ok) return;

      const res = await client.sendMessage(trimmed, {
        ...(uploaded.attachmentIds.length > 0 ? { attachmentIds: uploaded.attachmentIds } : {}),
      });
      if (!res.ok) {
        if (res.status === 409) {
          setDraft('');
          imageDraft.clearImages();
          Keyboard.dismiss();
          setAssistantPrefill(trimmed, undefined, uploaded.items);
          router.push('/chat');
          return;
        }
        setSendError(
          res.status === 0 ? t('assistant.sendFailed') : (res.message ?? t('assistant.sendFailed')),
        );
        return;
      }
      setDraft('');
      imageDraft.clearImages();
      Keyboard.dismiss();
      router.push('/chat');
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  };

  return (
    <KeyboardContainer style={{ backgroundColor: theme.color['surface.grouped'] }}>
      <View
        style={[
          styles.header,
          {
            paddingTop: Math.max(insets.top, theme.space['2']) + theme.space['2'],
            paddingLeft: theme.space['4'] + theme.space['1'],
            paddingRight: theme.space['4'],
            paddingBottom: theme.space['1'],
            gap: theme.space['4'],
            backgroundColor: theme.color['surface.grouped'],
          },
        ]}
      >
        <Pressable
          accessibilityRole="tab"
          accessibilityState={{ selected: activePage === 'today' }}
          onPress={() => selectHeaderPage('today')}
          style={[styles.headerTab, { minHeight: theme.size.touch }]}
        >
          <Text
            style={[
              textStyle(theme, 'display', 'semibold'),
              {
                color:
                  activePage === 'today' ? theme.color['text.primary'] : theme.color['text.muted'],
              },
            ]}
          >
            {t('nav.today')}
          </Text>
        </Pressable>
        <Pressable
          accessibilityRole="tab"
          accessibilityState={{ selected: activePage === 'tasks' }}
          onPress={() => selectHeaderPage('tasks')}
          style={[styles.headerTab, { minHeight: theme.size.touch }]}
        >
          <Text
            style={[
              textStyle(theme, 'display', 'semibold'),
              {
                color:
                  activePage === 'tasks' ? theme.color['text.primary'] : theme.color['text.muted'],
              },
            ]}
          >
            {t('nav.tasks')}
          </Text>
        </Pressable>
      </View>

      <View
        style={[styles.flex1, styles.clip]}
        onLayout={(ev) => {
          const next = Math.round(ev.nativeEvent.layout.width);
          if (next > 0 && Math.abs(next - measuredWidth) > 1) setMeasuredWidth(next);
        }}
      >
        <GestureDetector gesture={pagerPan}>
          <Animated.View style={[styles.track, { width: pageWidth * 2 }, trackAnimatedStyle]}>
            <View
              style={[styles.page, { width: pageWidth }]}
              accessibilityElementsHidden={activePage !== 'today'}
              importantForAccessibility={activePage === 'today' ? 'auto' : 'no-hide-descendants'}
            >
              <TodayPane
                isActive={activePage === 'today'}
                onFillComposer={setDraft}
                settle={settle}
              />
            </View>
            <View
              style={[styles.page, { width: pageWidth }]}
              accessibilityElementsHidden={activePage !== 'tasks'}
              importantForAccessibility={activePage === 'tasks' ? 'auto' : 'no-hide-descendants'}
            >
              <TasksPane embedded />
            </View>
          </Animated.View>
        </GestureDetector>
      </View>

      <PullUpBar swipeEnabled={!keyboardVisible && imageDraft.images.length === 0}>
        <View
          style={{
            paddingHorizontal: theme.space['4'],
            paddingTop: theme.space['2'],
            paddingBottom: keyboardVisible ? theme.space['2'] : bottomBarPadding(insets.bottom),
            gap: theme.space['2'],
            backgroundColor: theme.color['surface.grouped'],
          }}
        >
          <ComposerAttachmentFeedback
            error={composerFeedback}
            permissionDenied={imageDraft.permissionDenied}
            hasFailedImages={imageDraft.hasFailedImages}
            disabled={sending || imageDraft.uploading}
            onOpenSettings={imageDraft.openSystemSettings}
            onRetryAll={() => void imageDraft.prepareAndUploadAll()}
          />
          <View style={[styles.bottomRow, { gap: theme.space['2'] }]}>
            <NavOrb />
            <View
              style={[
                styles.composerBox,
                {
                  minHeight: theme.size.touch + theme.space['2'],
                  padding: theme.space['1'],
                  borderRadius:
                    imageDraft.images.length > 0 ? theme.radius.sheet : theme.radius.full,
                  backgroundColor: theme.color['surface.card'],
                  gap: theme.space['1'],
                },
              ]}
            >
              <ComposerAttachmentStrip
                images={imageDraft.images}
                disabled={sending || imageDraft.uploading}
                onPreview={imageDraft.setPreviewSrc}
                onRemove={imageDraft.removeImage}
                onRetry={(key) => void imageDraft.retryImage(key)}
              />
              <View style={styles.composerRow}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={
                    visionBlocked ? t('assistant.visionHint') : t('assistant.addImage')
                  }
                  disabled={!imageDraft.canAddMore}
                  onPress={imageDraft.openPicker}
                  style={({ pressed }) => [
                    styles.sendBtn,
                    {
                      width: theme.size.touch,
                      height: theme.size.touch,
                      borderRadius: theme.radius.full,
                      opacity: !imageDraft.canAddMore ? 0.4 : pressed ? 0.75 : 1,
                    },
                  ]}
                >
                  <ImageSquare size={20} color={theme.color['text.secondary']} />
                </Pressable>
                <TextInput
                  value={draft}
                  onChangeText={(next) => {
                    setDraft(next);
                    if (sendError) setSendError(undefined);
                  }}
                  editable={!sending}
                  placeholder={
                    offline ? t('today.composerOffline') : t('today.composerPlaceholder')
                  }
                  placeholderTextColor={theme.color['text.muted']}
                  accessibilityLabel={t('assistant.placeholder')}
                  returnKeyType="send"
                  onSubmitEditing={() => void handleSend()}
                  style={[
                    textStyle(theme, 'body', 'regular'),
                    styles.flex1,
                    {
                      minHeight: theme.size.touch,
                      paddingHorizontal: theme.space['2'],
                      color: theme.color['text.primary'],
                    },
                  ]}
                />
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={
                    sending || imageDraft.uploading
                      ? t('mobile.image.sending')
                      : t('assistant.send')
                  }
                  disabled={sendDisabled}
                  onPress={() => void handleSend()}
                  style={({ pressed }) => [
                    styles.sendBtn,
                    {
                      width: theme.size.touch,
                      height: theme.size.touch,
                      borderRadius: theme.radius.full,
                      backgroundColor: sendDisabled
                        ? theme.color['surface.sunken']
                        : theme.color.accent,
                      opacity: pressed ? 0.85 : 1,
                    },
                  ]}
                >
                  {sending || imageDraft.uploading ? (
                    <WorkingRing size={14} borderWidth={2} color={theme.color.accent} />
                  ) : (
                    <ArrowUp
                      size={20}
                      color={sendDisabled ? theme.color['text.muted'] : theme.color['accent.on']}
                    />
                  )}
                </Pressable>
              </View>
            </View>
          </View>
        </View>
      </PullUpBar>

      <ComposerAttachmentModals
        pickerOpen={imageDraft.pickerOpen}
        onClosePicker={() => imageDraft.setPickerOpen(false)}
        onPickLibrary={() => void imageDraft.pickFromLibrary()}
        onTakePhoto={() => void imageDraft.takePhoto()}
        previewSrc={imageDraft.previewSrc}
        onClosePreview={() => imageDraft.setPreviewSrc(undefined)}
      />
    </KeyboardContainer>
  );
}

const styles = StyleSheet.create({
  flex1: {
    flex: 1,
  },
  clip: {
    overflow: 'hidden',
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  headerTab: {
    justifyContent: 'center',
  },
  track: {
    flexDirection: 'row',
    height: '100%',
  },
  page: {
    height: '100%',
  },
  bottomRow: {
    flexDirection: 'row',
    alignItems: 'flex-end',
  },
  composerBox: {
    flex: 1,
  },
  composerRow: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  sendBtn: {
    alignItems: 'center',
    justifyContent: 'center',
  },
});
