// Living Quokka centered header and 1:1 Right-Push Left Desk for mobile (PRODUCT 6, DESIGN 2,
// 7, 8, 9, 11, 14):
// - Zero bottom `[≡]` orb; zero permanent `已连接` indicator when connected.
// - LivingQuokkaHeader carries the product's ONLY numeric badge (NeedsYouCount, 99+ cap).
// - MobileLeftDesk holds Search, disconnect prompt (only when offline), Needs you, In progress,
//   routine reports, Recent ended, and a single sticky bottom `⚙ 设置` footer.
import {
  groupTasks,
  hasNewReport,
  relativeTime,
  requestChatJump,
  routineReports,
  taskLine,
  type RoutineWithReport,
} from '@quokka/client-core';
import type { Approval, NeedsYouItem, Task } from '@quokka/protocol';
import { t } from '@quokka/strings';
import * as Haptics from 'expo-haptics';
import { useRouter } from 'expo-router';
import {
  CaretRight,
  FileText,
  GearSix,
  MagnifyingGlass,
  WarningCircle,
  X,
  XCircle,
} from 'phosphor-react-native';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import Animated, {
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withSequence,
  withSpring,
  withTiming,
} from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  filterMobileSheetSearch,
  resolveQuokkaHeaderState,
  type MobileSheetSearchResult,
} from '../lib/mobile-events.ts';
import { useNow, useQuokka } from '../state/quokka.tsx';
import { textStyle, useTheme } from '../theme/index.tsx';
import { BrandMark, QuokkaEatingMark } from './brand-mark.tsx';
import { PhoneReportModal, stripTrailingPeriod } from './report-modal.tsx';
import { Button, KEYBOARD_DISMISS_MODE, StatusMark, useSettle, WorkingRing } from './ui.tsx';

function itemTitle(item: NeedsYouItem, approvals: Record<string, Approval>): string {
  const approval = item.approvalId ? approvals[item.approvalId] : undefined;
  return approval?.what ?? item.title;
}

function itemSubline(item: NeedsYouItem, approvals: Record<string, Approval>): string {
  const approval = item.approvalId ? approvals[item.approvalId] : undefined;
  if (approval) return approval.where || approval.why;
  return item.why || '';
}

/**
 * Centered Living Quokka top anchor on the mobile Conversation home screen (DESIGN 2, 9, 11):
 * Idle BrandMark, Working QuokkaEatingMark + live summary, Needs you single amber count badge,
 * or offline/signed-out tap-to-reconnect cue. Never shows "已连接" when healthy.
 */
export function LivingQuokkaHeader({
  onOpenDesk,
  trailing,
}: {
  onOpenDesk: () => void;
  trailing?: ReactNode;
}) {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const reducedMotion = useReducedMotion();
  const { state, reconnect } = useQuokka();

  const needsYouCount = state.items?.length ?? 0;
  const replying = Boolean(state.assistant?.replying);
  const newReport = hasNewReport(state.routines);
  const anchor = useMemo(
    () =>
      resolveQuokkaHeaderState({
        connection: state.connection,
        needsYouCount,
        tasks: state.tasks,
        replying,
        newReport,
      }),
    [state.connection, needsYouCount, state.tasks, replying, newReport],
  );

  const badgeText = needsYouCount > 99 ? '99+' : String(needsYouCount);
  const prevCountRef = useRef(needsYouCount);
  const badgeScale = useSharedValue(1);

  useEffect(() => {
    if (!reducedMotion && needsYouCount > prevCountRef.current) {
      badgeScale.value = withSequence(
        withTiming(1.14, { duration: Math.round(theme.motion.small * 0.65) }),
        withSpring(1, theme.easing.snappy),
      );
    }
    prevCountRef.current = needsYouCount;
  }, [badgeScale, needsYouCount, reducedMotion, theme.easing.snappy, theme.motion.small]);

  const badgeAnimatedStyle = useAnimatedStyle(() => ({
    transform: [{ scale: badgeScale.value }],
  }));

  const workingSummary =
    anchor.workingTitle ??
    (anchor.runningCount > 1
      ? t('shell.hub.workingCount', { count: anchor.runningCount })
      : t('shell.hub.replying'));
  const needsYouWorking =
    anchor.kind === 'needs-you' && (anchor.runningCount > 0 || anchor.replying);
  const showWorkingVisual = anchor.kind === 'working' || needsYouWorking;

  const accessibilityLabel =
    anchor.kind === 'offline' || anchor.kind === 'signed-out'
      ? t('shell.hub.ariaOffline')
      : anchor.kind === 'needs-you'
        ? needsYouWorking
          ? t('shell.hub.ariaNeedsYouWorking', { summary: workingSummary, count: needsYouCount })
          : t('shell.hub.ariaNeedsYou', { count: needsYouCount })
        : anchor.kind === 'working'
          ? t('shell.hub.ariaWorking', { summary: workingSummary })
          : anchor.kind === 'new-report'
            ? t('shell.hub.ariaNewReport')
            : t('shell.hub.openDesk');

  const handlePress = () => {
    void Haptics.selectionAsync().catch(() => {});
    if (anchor.kind === 'offline') {
      reconnect();
    }
    onOpenDesk();
  };

  return (
    <View
      style={[
        styles.headerWrap,
        {
          paddingTop: insets.top + theme.space['1'],
          paddingBottom: theme.space['1'],
          paddingHorizontal: theme.space['2'],
          backgroundColor: theme.color['surface.page'],
        },
      ]}
    >
      <View style={{ width: theme.size.touch, height: theme.size.touch }} />
      <View style={styles.headerCenter}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={accessibilityLabel}
          onPress={handlePress}
          style={({ pressed }) => [
            styles.anchorPill,
            {
              minHeight: theme.size.touch,
              paddingHorizontal: theme.space['3'],
              borderRadius: theme.radius.full,
              gap: theme.space['2'],
              backgroundColor: pressed ? theme.color['surface.sunken'] : 'transparent',
            },
          ]}
        >
          {showWorkingVisual ? <QuokkaEatingMark size={24} /> : <BrandMark size={22} outlined />}

          {anchor.kind === 'offline' ? (
            <View style={[styles.inlineRow, { gap: theme.space['1'] }]}>
              <WorkingRing size={14} borderWidth={2} color={theme.color['status.needsYou']} />
              <Text
                numberOfLines={1}
                style={[
                  textStyle(theme, 'secondary', 'medium'),
                  { color: theme.color['status.needsYou'] },
                ]}
              >
                {t('connection.reconnecting')}
              </Text>
            </View>
          ) : anchor.kind === 'signed-out' ? (
            <View style={[styles.inlineRow, { gap: theme.space['1'] }]}>
              <View
                style={[
                  styles.statusDot,
                  {
                    borderRadius: theme.radius.full,
                    backgroundColor: theme.color['status.failed'],
                  },
                ]}
              />
              <Text
                numberOfLines={1}
                style={[
                  textStyle(theme, 'secondary', 'medium'),
                  { color: theme.color['status.failed'] },
                ]}
              >
                {t('connection.signedOut')}
              </Text>
            </View>
          ) : showWorkingVisual ? (
            <Text
              numberOfLines={1}
              style={[
                textStyle(theme, 'secondary', 'medium'),
                styles.workingLabel,
                { color: theme.color['text.primary'] },
              ]}
            >
              {workingSummary}
            </Text>
          ) : (
            <Text
              numberOfLines={1}
              style={[
                textStyle(theme, 'secondary', 'medium'),
                { color: theme.color['text.secondary'] },
              ]}
            >
              {t(anchor.kind === 'new-report' ? 'shell.hub.newReport' : 'app.name')}
            </Text>
          )}

          {anchor.kind === 'needs-you' && (
            <Animated.View
              style={[
                styles.orbBadge,
                badgeAnimatedStyle,
                {
                  borderRadius: theme.radius.full,
                  backgroundColor: theme.color['status.needsYou'],
                },
              ]}
            >
              <Text
                numberOfLines={1}
                style={[
                  textStyle(theme, 'caption', 'semibold'),
                  styles.badgeText,
                  { color: theme.color['accent.on'] },
                ]}
              >
                {badgeText}
              </Text>
            </Animated.View>
          )}
        </Pressable>
      </View>
      <View style={[styles.iconBtn, { width: theme.size.touch, height: theme.size.touch }]}>
        {trailing}
      </View>
    </View>
  );
}

/**
 * Horizontal swipe wrapper for task composers (cycles recent tasks & chat when empty).
 * No longer opens a bottom navigation sheet (replaced by the 1:1 Right-Push Left Desk).
 */
export function PullUpBar({
  children,
  onHorizontalSwipe,
  swipeEnabled = true,
}: {
  children: ReactNode;
  onHorizontalSwipe?: (delta: 1 | -1) => void;
  swipeEnabled?: boolean;
}) {
  const pan = useMemo(() => {
    if (!onHorizontalSwipe) return undefined;
    return Gesture.Pan()
      .enabled(swipeEnabled)
      .runOnJS(true)
      .minDistance(18)
      .onEnd((ev) => {
        const absX = Math.abs(ev.translationX);
        const absY = Math.abs(ev.translationY);
        if (absX > 44 && absX > absY) {
          void Haptics.selectionAsync().catch(() => {});
          onHorizontalSwipe(ev.translationX < 0 ? 1 : -1);
        }
      });
  }, [swipeEnabled, onHorizontalSwipe]);

  if (!pan) return <>{children}</>;
  return <GestureDetector gesture={pan}>{children}</GestureDetector>;
}

function DeskTaskRow({ task, onSelect }: { task: Task; onSelect: () => void }) {
  const theme = useTheme();
  const rawLine = taskLine(task);
  const statusLabel = t(`task.status.${task.status}`);
  const summaryText = rawLine && rawLine.trim() !== statusLabel ? rawLine : statusLabel;

  return (
    <Pressable
      accessibilityRole="button"
      onPress={onSelect}
      style={({ pressed }) => [
        styles.taskRow,
        {
          minHeight: 52,
          paddingHorizontal: theme.space['3'],
          paddingVertical: theme.space['2'],
          borderRadius: theme.radius.row,
          gap: theme.space['3'],
          backgroundColor: pressed ? theme.color['surface.sunken'] : 'transparent',
        },
      ]}
    >
      <View style={styles.taskMarkWrap}>
        <StatusMark status={task.status} />
      </View>
      <View style={styles.flex1}>
        <Text
          numberOfLines={1}
          style={[textStyle(theme, 'secondary', 'medium'), { color: theme.color['text.primary'] }]}
        >
          {task.title}
        </Text>
        <Text
          numberOfLines={1}
          style={[textStyle(theme, 'caption', 'regular'), { color: theme.color['text.secondary'] }]}
        >
          {summaryText}
        </Text>
      </View>
    </Pressable>
  );
}

/** The latest report of one routine, however often it ran. */
function DeskReportRow({
  routine,
  now,
  onSelect,
}: {
  routine: RoutineWithReport;
  now: number;
  onSelect: () => void;
}) {
  const theme = useTheme();
  const { report } = routine;
  const failed = report.status === 'failed';
  return (
    <Pressable
      accessibilityRole="button"
      onPress={onSelect}
      style={({ pressed }) => [
        styles.taskRow,
        {
          minHeight: 52,
          paddingHorizontal: theme.space['3'],
          paddingVertical: theme.space['2'],
          borderRadius: theme.radius.row,
          gap: theme.space['3'],
          backgroundColor: pressed ? theme.color['surface.sunken'] : 'transparent',
        },
      ]}
    >
      <View style={styles.taskMarkWrap}>
        {failed ? (
          <XCircle size={16} color={theme.color['status.failed']} />
        ) : (
          <FileText size={16} color={theme.color['text.muted']} />
        )}
      </View>
      <View style={styles.flex1}>
        <Text
          numberOfLines={1}
          style={[
            textStyle(theme, 'secondary', report.unread ? 'semibold' : 'medium'),
            { color: theme.color['text.primary'] },
          ]}
        >
          {routine.title}
        </Text>
        <Text
          numberOfLines={1}
          style={[
            textStyle(theme, 'caption', 'regular'),
            { color: failed ? theme.color['status.failed'] : theme.color['text.secondary'] },
          ]}
        >
          {stripTrailingPeriod(report.summary)}
        </Text>
      </View>
      <Text style={[textStyle(theme, 'caption', 'regular'), { color: theme.color['text.muted'] }]}>
        {report.unread && (
          <Text
            style={[textStyle(theme, 'caption', 'medium'), { color: theme.color['text.primary'] }]}
          >
            {t('routines.p5.newIssue')} ·{' '}
          </Text>
        )}
        {relativeTime(report.at, now)}
      </Text>
    </Pressable>
  );
}

/** Ended tasks shown at first, and how many more each press of 显示更早的 adds. */
const ENDED_FIRST = 4;
const ENDED_STEP = 10;

/**
 * Full-height Left Desk revealed by 1:1 right-push swipe or tapping top Quokka (Mobile Mode C):
 * Search + Offline notice (only when disconnected) + Needs you + In progress + routine reports +
 * Recent ended,
 * anchored at bottom thumb zone by a single `⚙ 设置` row.
 */
export function MobileLeftDesk({ open, onClose }: { open: boolean; onClose: () => void }) {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const settle = useSettle();
  const { state, reconnect } = useQuokka();
  const [query, setQuery] = useState('');
  const [endedShown, setEndedShown] = useState(ENDED_FIRST);
  const prevOpenRef = useRef(open);
  const now = useNow(30_000);
  const [reading, setReading] = useState<{ routineId: string; runId?: string } | undefined>();
  const readingRoutine = state.routines?.find((r) => r.id === reading?.routineId);

  useEffect(() => {
    if (prevOpenRef.current !== open) {
      settle.moved();
      prevOpenRef.current = open;
      if (!open) {
        setQuery('');
        setEndedShown(ENDED_FIRST);
      }
    }
  }, [open, settle]);

  const items = state.items ?? [];
  const { active, ended: done } = useMemo(() => groupTasks(state.tasks), [state.tasks]);
  // Every running task plus any waiting task pushed below the top-4 Needs you preview stays
  // reachable: there is no separate task list to fall back on.
  const runningTasks = useMemo(() => {
    const shownNeedsTaskIds = new Set<string>();
    for (const item of items.slice(0, 4)) {
      if (item.taskId && item.taskId !== 'assistant') shownNeedsTaskIds.add(item.taskId);
      const approval = item.approvalId ? state.approvals[item.approvalId] : undefined;
      if (approval?.taskId && approval.taskId !== 'assistant') {
        shownNeedsTaskIds.add(approval.taskId);
      }
    }
    return active.filter((task) => task.status !== 'waiting' || !shownNeedsTaskIds.has(task.id));
  }, [active, items, state.approvals]);
  const recentEnded = useMemo(
    () => [...done].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
    [done],
  );

  // Every unread report has its row; read ones only fill up to the usual four.
  const reports = useMemo(() => {
    const all = routineReports(state.routines);
    return all.slice(0, Math.max(4, all.filter((r) => r.report.unread).length));
  }, [state.routines]);

  const searchResults = useMemo(
    () =>
      query.trim().length > 0
        ? filterMobileSheetSearch({
            tasks: state.tasks,
            routines: state.routines ?? [],
            messages: state.assistant?.messages ?? [],
            query,
            limit: 8,
          })
        : [],
    [state.tasks, state.routines, state.assistant?.messages, query],
  );

  const pushAndClose = (action: () => void) => {
    void Haptics.selectionAsync().catch(() => {});
    onClose();
    requestAnimationFrame(action);
  };

  const openNeedsItem = (item: NeedsYouItem) => {
    pushAndClose(() => {
      const approval = item.approvalId ? state.approvals[item.approvalId] : undefined;
      if (approval) {
        router.push({ pathname: '/decision/[id]', params: { id: approval.id } });
        return;
      }
      if (item.taskId) {
        router.push({ pathname: '/tasks/[id]', params: { id: item.taskId, from: 'chat' } });
        return;
      }
      router.push('/needs-you');
    });
  };

  const openTask = (taskId: string) => {
    pushAndClose(() => {
      router.push({ pathname: '/tasks/[id]', params: { id: taskId, from: 'chat' } });
    });
  };

  const openSearchResult = (item: MobileSheetSearchResult) => {
    if (item.kind === 'task' && item.targetId) {
      openTask(item.targetId);
    } else if (item.kind === 'chat') {
      void Haptics.selectionAsync().catch(() => {});
      onClose();
      if (item.targetId) requestChatJump(Number(item.targetId));
    } else if (item.kind === 'report' && item.targetId) {
      setReading({ routineId: item.targetId });
    } else if (item.kind === 'settings') {
      const target = item.targetId?.startsWith('/settings') ? item.targetId : '/settings';
      pushAndClose(() => router.push(target as '/settings'));
    } else {
      pushAndClose(() => router.push('/routines'));
    }
  };

  const isOffline = state.connection === 'reconnecting' || state.connection === 'signedOut';
  const hasEventItems = items.some((item) => !item.approvalId && !item.taskId);

  return (
    <View
      style={[
        styles.flex1,
        {
          backgroundColor: theme.color['surface.page'],
          paddingTop: insets.top + theme.space['2'],
        },
      ]}
    >
      {/* Top brand row */}
      <View
        style={[
          styles.deskHeader,
          { paddingHorizontal: theme.space['4'], paddingBottom: theme.space['2'] },
        ]}
      >
        <View style={[styles.inlineRow, { gap: theme.space['2'] }]}>
          <BrandMark size={22} outlined />
          <Text
            style={[
              textStyle(theme, 'heading', 'semibold'),
              { color: theme.color['text.primary'] },
            ]}
          >
            {t('app.name')}
          </Text>
        </View>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t('shell.hub.closeDesk')}
          onPress={onClose}
          style={[styles.iconBtn, { width: theme.size.touch, height: theme.size.touch }]}
        >
          <X size={20} color={theme.color['text.secondary']} />
        </Pressable>
      </View>

      {/* Search field */}
      <View style={{ paddingHorizontal: theme.space['4'], paddingBottom: theme.space['3'] }}>
        <View
          style={[
            styles.searchField,
            {
              minHeight: theme.size.touch,
              paddingHorizontal: theme.space['3'],
              borderRadius: theme.radius.full,
              backgroundColor: theme.color['surface.sunken'],
              gap: theme.space['2'],
            },
          ]}
        >
          <MagnifyingGlass size={18} color={theme.color['text.muted']} />
          <TextInput
            value={query}
            onChangeText={setQuery}
            placeholder={t('shell.hub.searchPlaceholder')}
            placeholderTextColor={theme.color['text.muted']}
            accessibilityLabel={t('shell.hub.searchPlaceholder')}
            returnKeyType="search"
            style={[
              textStyle(theme, 'secondary', 'regular'),
              styles.flex1,
              { minHeight: theme.size.touch, color: theme.color['text.primary'] },
            ]}
          />
          {query.length > 0 && (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t('common.cancel')}
              onPress={() => setQuery('')}
              style={[styles.iconBtn, { width: 32, height: 32 }]}
            >
              <X size={14} color={theme.color['text.muted']} />
            </Pressable>
          )}
        </View>
      </View>

      {/* Scrollable body */}
      <ScrollView
        style={styles.flex1}
        keyboardDismissMode={KEYBOARD_DISMISS_MODE}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{
          paddingHorizontal: theme.space['3'],
          paddingBottom: theme.space['4'],
          gap: theme.space['4'],
        }}
      >
        {isOffline && (
          <View
            style={[
              styles.offlineBox,
              {
                borderRadius: theme.radius.card,
                backgroundColor: theme.color['surface.sunken'],
                padding: theme.space['3'],
                gap: theme.space['2'],
              },
            ]}
          >
            <View style={[styles.inlineRow, { gap: theme.space['2'] }]}>
              {state.connection === 'signedOut' ? (
                <WarningCircle size={18} color={theme.color['status.failed']} />
              ) : (
                <WorkingRing size={14} borderWidth={2} color={theme.color['status.needsYou']} />
              )}
              <Text
                style={[
                  textStyle(theme, 'secondary', 'semibold'),
                  styles.flex1,
                  { color: theme.color['text.primary'] },
                ]}
              >
                {state.connection === 'signedOut'
                  ? t('shell.hub.signedOutTitle')
                  : t('shell.hub.offlineTitle')}
              </Text>
            </View>
            {state.connection === 'reconnecting' && (
              <Button variant="secondary" onPress={reconnect}>
                {t('chat.offline.reconnect')}
              </Button>
            )}
          </View>
        )}

        {query.trim().length > 0 ? (
          <View style={{ gap: theme.space['1'] }}>
            {searchResults.length === 0 ? (
              <Text
                style={[
                  textStyle(theme, 'secondary', 'regular'),
                  { color: theme.color['text.secondary'], paddingHorizontal: theme.space['2'] },
                ]}
              >
                {t('command.empty')}
              </Text>
            ) : (
              searchResults.map((item) => (
                <Pressable
                  key={item.id}
                  accessibilityRole="button"
                  onPress={settle.guard(() => openSearchResult(item))}
                  style={({ pressed }) => [
                    {
                      minHeight: 52,
                      paddingHorizontal: theme.space['3'],
                      paddingVertical: theme.space['2'],
                      borderRadius: theme.radius.row,
                      justifyContent: 'center',
                      backgroundColor: pressed ? theme.color['surface.sunken'] : 'transparent',
                    },
                  ]}
                >
                  <Text
                    numberOfLines={1}
                    style={[
                      textStyle(theme, 'secondary', 'semibold'),
                      { color: theme.color['text.primary'] },
                    ]}
                  >
                    {item.title}
                  </Text>
                  {item.detail.length > 0 && (
                    <Text
                      numberOfLines={1}
                      style={[
                        textStyle(theme, 'caption', 'regular'),
                        { color: theme.color['text.secondary'] },
                      ]}
                    >
                      {item.detail}
                    </Text>
                  )}
                </Pressable>
              ))
            )}
          </View>
        ) : (
          <>
            {items.length > 0 && (
              <View style={{ gap: theme.space['1'] }}>
                <View style={[styles.sectionHead, { paddingHorizontal: theme.space['2'] }]}>
                  <Text
                    style={[
                      textStyle(theme, 'caption', 'medium'),
                      { color: theme.color['text.muted'] },
                    ]}
                  >
                    {t('shell.hub.needsYou')}
                  </Text>
                  {(items.length > 4 || hasEventItems) && (
                    <Pressable
                      accessibilityRole="button"
                      onPress={settle.guard(() => pushAndClose(() => router.push('/needs-you')))}
                      style={[styles.inlineRow, { gap: 2, minHeight: 32 }]}
                    >
                      <Text
                        style={[
                          textStyle(theme, 'caption', 'medium'),
                          { color: theme.color['text.secondary'] },
                        ]}
                      >
                        {t('shell.hub.allNeedsYou')}
                      </Text>
                      <CaretRight size={12} color={theme.color['text.secondary']} />
                    </Pressable>
                  )}
                </View>
                {items.slice(0, 4).map((item) => {
                  const title = itemTitle(item, state.approvals);
                  const sub = itemSubline(item, state.approvals);
                  return (
                    <Pressable
                      key={item.id}
                      accessibilityRole="button"
                      onPress={settle.guard(() => openNeedsItem(item))}
                      style={({ pressed }) => [
                        styles.taskRow,
                        {
                          minHeight: 52,
                          paddingHorizontal: theme.space['3'],
                          paddingVertical: theme.space['2'],
                          borderRadius: theme.radius.row,
                          gap: theme.space['3'],
                          backgroundColor: pressed
                            ? theme.color['surface.sunken']
                            : theme.color['status.needsYou.soft'],
                        },
                      ]}
                    >
                      <View
                        style={[
                          styles.statusDot,
                          {
                            borderRadius: theme.radius.full,
                            backgroundColor: theme.color['status.needsYou'],
                          },
                        ]}
                      />
                      <View style={styles.flex1}>
                        <Text
                          numberOfLines={1}
                          style={[
                            textStyle(theme, 'secondary', 'semibold'),
                            { color: theme.color['text.primary'] },
                          ]}
                        >
                          {title}
                        </Text>
                        {sub.length > 0 && (
                          <Text
                            numberOfLines={1}
                            style={[
                              textStyle(theme, 'caption', 'regular'),
                              { color: theme.color['text.secondary'] },
                            ]}
                          >
                            {sub}
                          </Text>
                        )}
                      </View>
                      <CaretRight size={14} color={theme.color['status.needsYou']} />
                    </Pressable>
                  );
                })}
              </View>
            )}

            {runningTasks.length > 0 && (
              <View style={{ gap: theme.space['1'] }}>
                <View style={[styles.sectionHead, { paddingHorizontal: theme.space['2'] }]}>
                  <Text
                    style={[
                      textStyle(theme, 'caption', 'medium'),
                      { color: theme.color['text.muted'] },
                    ]}
                  >
                    {t('shell.hub.inProgress')}
                  </Text>
                </View>
                {runningTasks.map((task) => (
                  <DeskTaskRow
                    key={task.id}
                    task={task}
                    onSelect={settle.guard(() => openTask(task.id))}
                  />
                ))}
              </View>
            )}

            {reports.length > 0 && (
              <View style={{ gap: theme.space['1'] }}>
                <View style={[styles.sectionHead, { paddingHorizontal: theme.space['2'] }]}>
                  <Text
                    style={[
                      textStyle(theme, 'caption', 'medium'),
                      { color: theme.color['text.muted'] },
                    ]}
                  >
                    {t('nav.routines')}
                  </Text>
                  <Pressable
                    accessibilityRole="button"
                    onPress={settle.guard(() => pushAndClose(() => router.push('/routines')))}
                    style={[styles.inlineRow, { gap: 2, minHeight: 32 }]}
                  >
                    <Text
                      style={[
                        textStyle(theme, 'caption', 'medium'),
                        { color: theme.color['text.secondary'] },
                      ]}
                    >
                      {t('shell.hub.allRoutines')}
                    </Text>
                    <CaretRight size={12} color={theme.color['text.secondary']} />
                  </Pressable>
                </View>
                {reports.map((routine) => (
                  <DeskReportRow
                    key={routine.id}
                    routine={routine}
                    now={now}
                    onSelect={settle.guard(() =>
                      setReading({ routineId: routine.id, runId: routine.report.runId }),
                    )}
                  />
                ))}
              </View>
            )}

            <View style={{ gap: theme.space['1'] }}>
              <View style={[styles.sectionHead, { paddingHorizontal: theme.space['2'] }]}>
                <Text
                  style={[
                    textStyle(theme, 'caption', 'medium'),
                    { color: theme.color['text.muted'] },
                  ]}
                >
                  {t('shell.hub.recentEnded')}
                </Text>
              </View>
              {recentEnded.length === 0 ? (
                <Text
                  style={[
                    textStyle(theme, 'secondary', 'regular'),
                    {
                      color: theme.color['text.muted'],
                      paddingHorizontal: theme.space['3'],
                      paddingVertical: theme.space['2'],
                    },
                  ]}
                >
                  {t(
                    state.items === undefined ? 'chat.offline.nothingYet' : 'shell.hub.emptyTasks',
                  )}
                </Text>
              ) : (
                recentEnded
                  .slice(0, endedShown)
                  .map((task) => (
                    <DeskTaskRow
                      key={task.id}
                      task={task}
                      onSelect={settle.guard(() => openTask(task.id))}
                    />
                  ))
              )}
              {recentEnded.length > endedShown && (
                <Pressable
                  accessibilityRole="button"
                  onPress={() => setEndedShown((count) => count + ENDED_STEP)}
                  style={{
                    minHeight: theme.size.touch,
                    justifyContent: 'center',
                    paddingHorizontal: theme.space['3'],
                  }}
                >
                  <Text
                    style={[
                      textStyle(theme, 'secondary', 'medium'),
                      { color: theme.color['text.secondary'] },
                    ]}
                  >
                    {t('shell.hub.showEarlier')}
                  </Text>
                </Pressable>
              )}
            </View>
          </>
        )}
      </ScrollView>

      {/* Bottom sticky thumb-zone footer: ONLY ONE quiet Settings row (no Routines, no Connected). */}
      <View
        style={{
          borderTopWidth: StyleSheet.hairlineWidth,
          borderTopColor: theme.color.line,
          paddingHorizontal: theme.space['3'],
          paddingTop: theme.space['2'],
          paddingBottom: Math.max(insets.bottom, theme.space['3']),
        }}
      >
        <Pressable
          accessibilityRole="button"
          onPress={settle.guard(() => pushAndClose(() => router.push('/settings')))}
          style={({ pressed }) => [
            styles.taskRow,
            {
              minHeight: 48,
              paddingHorizontal: theme.space['3'],
              borderRadius: theme.radius.row,
              gap: theme.space['3'],
              backgroundColor: pressed ? theme.color['surface.sunken'] : 'transparent',
            },
          ]}
        >
          <GearSix size={20} color={theme.color['text.secondary']} />
          <Text
            style={[
              textStyle(theme, 'body', 'medium'),
              styles.flex1,
              { color: theme.color['text.primary'] },
            ]}
          >
            {t('nav.settings')}
          </Text>
          <CaretRight size={16} color={theme.color['text.muted']} />
        </Pressable>
      </View>

      {reading && readingRoutine && (
        <PhoneReportModal
          key={`${reading.routineId}:${reading.runId ?? ''}`}
          routine={readingRoutine}
          {...(reading.runId ? { runId: reading.runId } : {})}
          now={now}
          onClose={() => setReading(undefined)}
          onNavigateAway={onClose}
        />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  flex1: {
    flex: 1,
  },
  headerWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  headerCenter: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  anchorPill: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    maxWidth: '100%',
  },
  inlineRow: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  workingLabel: {
    maxWidth: 200,
  },
  statusDot: {
    width: 8,
    height: 8,
  },
  orbBadge: {
    minWidth: 20,
    height: 20,
    paddingHorizontal: 5,
    alignItems: 'center',
    justifyContent: 'center',
  },
  badgeText: {
    fontVariant: ['tabular-nums'],
  },
  deskHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  iconBtn: {
    alignItems: 'center',
    justifyContent: 'center',
  },
  searchField: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  offlineBox: {
    width: '100%',
  },
  sectionHead: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  taskRow: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  taskMarkWrap: {
    width: 20,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
