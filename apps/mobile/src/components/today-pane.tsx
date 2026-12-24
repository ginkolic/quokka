// Today pane inside the 2-page mobile swipe shell (Today | Tasks, PRODUCT 6, DESIGN 2;
// Today redesign §5.2: Phone, PhoneMany, PhoneQuiet, PhoneFirstDay, PhoneDark).
// - surface.grouped background with borderless surface.card cards (radius 12) and 16px margins.
// - First item that needs you is a short hero card whose ONLY action is "查看并决定", opening the
//   dedicated Decision screen (/decision/[id]). NEVER approve directly from the Today card.
// - Below: In progress tasks and Since you left (or Today's results in Quiet state).
//   First-day state offers example chips that fill the composer without auto-sending.
import {
  BRIEF_CONFIRM_ID,
  SINCE_LEFT_LIMIT,
  buildTaskCardSummary,
  compactStepTitle,
  concisePreview,
  dayKey,
  effectiveSinceLeftCutoff,
  groupTasks,
  isAfterSinceLeftCutoff,
  isRoutineAlreadyRead,
  isWatchingTask,
  needsGithubHint,
  routinePreview,
  selectPhoneNeedsPreview,
  taskLine,
  type SinceLeftSeenState,
  approvalRuntimeLabel,
  approvalSourceLabel,
} from '@quokka/client-core';
import type { Approval, NeedsYouItem, Routine } from '@quokka/protocol';
import { t } from '@quokka/strings';
import * as Haptics from 'expo-haptics';
import { useIsFocused, useRouter } from 'expo-router';
import { ArrowSquareOut, CaretRight, Clock, LockSimple, XCircle } from 'phosphor-react-native';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AppState,
  Linking,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useNow, useQuokka, useSettledCards } from '../state/quokka.tsx';
import {
  getMobileSinceLeftSeen,
  loadMobileSinceLeftSeen,
  markMobileChatSeen,
  markMobileRoutinesSeen,
  markMobileTodaySeen,
} from '../state/since-left-seen.ts';
import { textStyle, useTheme } from '../theme/index.tsx';
import { approvalAgeLabel, floorKind, SettledCard } from './approval-card.tsx';
import { BrandMark } from './brand-mark.tsx';
import { NeedsYouRow } from './needs-you-row.tsx';
import {
  Button,
  Chip,
  KEYBOARD_DISMISS_MODE,
  LiveElapsed,
  OfflineBanner,
  SkeletonRows,
  useSettle,
  WorkingRing,
  type SettleGuard,
} from './ui.tsx';

function partitionItems(
  items: readonly NeedsYouItem[],
  approvals: Record<string, Approval>,
): { waitingApprovals: Approval[]; eventItems: NeedsYouItem[] } {
  const waitingApprovals: Approval[] = [];
  const eventItems: NeedsYouItem[] = [];
  for (const item of items) {
    const approval = item.approvalId ? approvals[item.approvalId] : undefined;
    if (approval) waitingApprovals.push(approval);
    else eventItems.push(item);
  }
  return { waitingApprovals, eventItems };
}

export function TodayPane({
  isActive = true,
  onFillComposer,
  settle: externalSettle,
}: {
  /** True when Today is the active page in the 2-page Today|Tasks swipe shell. */
  isActive?: boolean;
  /** Fills the bottom composer without auto-sending (FirstDay example chips, DESIGN 13). */
  onFillComposer?: (text: string) => void;
  settle?: SettleGuard | undefined;
}) {
  const theme = useTheme();
  const router = useRouter();
  const isFocused = useIsFocused();
  const now = useNow(30_000);
  const internalSettle = useSettle();
  const settle = externalSettle ?? internalSettle;
  const { client, state, reconnect } = useQuokka();

  const settled = useSettledCards(state, () => true);
  const { items, connection } = state;
  const offline = connection === 'reconnecting';
  const noModel = state.assistant !== undefined && state.assistant.runtime === undefined;
  const today = dayKey(new Date(now).toISOString());
  const [rerunning, setRerunning] = useState<Record<string, boolean>>({});
  const [appActive, setAppActive] = useState(() => AppState.currentState === 'active');
  const [seenState, setSeenState] = useState<SinceLeftSeenState>(() => getMobileSinceLeftSeen());
  const hasLoadedTodayRef = useRef(items !== undefined);
  if (items !== undefined) hasLoadedTodayRef.current = true;
  const latestSinceLeftAtRef = useRef<number | undefined>(undefined);
  const wasVisibleRef = useRef(false);

  useEffect(() => {
    let active = true;
    void loadMobileSinceLeftSeen().then((loaded) => {
      if (active) setSeenState(loaded);
    });
    const sub = AppState.addEventListener('change', (next) => {
      setAppActive(next === 'active');
    });
    return () => {
      active = false;
      sub.remove();
    };
  }, []);

  const todayVisible = isActive && isFocused && appActive;

  useEffect(() => {
    if (todayVisible) {
      if (!wasVisibleRef.current) setSeenState(getMobileSinceLeftSeen());
      wasVisibleRef.current = true;
      return;
    }
    if (wasVisibleRef.current && hasLoadedTodayRef.current) {
      markMobileTodaySeen(latestSinceLeftAtRef.current);
    }
    wasVisibleRef.current = false;
  }, [todayVisible]);

  useEffect(() => {
    return () => {
      if (wasVisibleRef.current && hasLoadedTodayRef.current) {
        markMobileTodaySeen(latestSinceLeftAtRef.current);
      }
    };
  }, []);

  const { waitingApprovals, eventItems } = useMemo(
    () => partitionItems(items ?? [], state.approvals),
    [items, state.approvals],
  );

  const { active: activeTasks } = useMemo(() => groupTasks(state.tasks), [state.tasks]);
  const runningTasks = useMemo(
    () => activeTasks.filter((task) => task.status === 'running' || task.status === 'queued'),
    [activeTasks],
  );
  const watchingTasks = useMemo(
    () => state.tasks.filter((task) => isWatchingTask(task)),
    [state.tasks],
  );

  const userMessages = useMemo(
    () =>
      (state.assistant?.messages ?? []).filter(
        (m) => !m.routineId && (m.role === 'user' || m.role === 'assistant'),
      ),
    [state.assistant?.messages],
  );
  const hasRoutineRuns = (state.routines ?? []).some((r) => Boolean(r.lastRunAt));
  const isFirstDay =
    items !== undefined &&
    items.length === 0 &&
    state.tasks.length === 0 &&
    userMessages.length === 0 &&
    !hasRoutineRuns;
  const isQuiet = items !== undefined && items.length === 0 && !isFirstDay;

  const sinceLeftEntries = useMemo(() => {
    const routineCutoff = effectiveSinceLeftCutoff('routine', seenState);
    const chatCutoff = effectiveSinceLeftCutoff('chat', seenState);
    const out: (
      | {
          id: string;
          kind: 'routine-failed' | 'routine-done';
          at: string;
          routine: Routine;
          source: string;
          headline: string;
          detail?: string;
        }
      | {
          id: string;
          kind: 'chat';
          at: string;
          source: string;
          headline: string;
          detail?: string;
        }
    )[] = [];

    for (const routine of state.routines ?? []) {
      if (!routine.lastRunAt || dayKey(routine.lastRunAt) !== today) continue;
      if (!isAfterSinceLeftCutoff(routine.lastRunAt, routineCutoff)) continue;
      if (isRoutineAlreadyRead(routine)) continue;
      const summary = routinePreview(routine.lastResult);
      if (routine.lastStatus === 'failed') {
        const preview = concisePreview(routine.lastResult);
        out.push({
          id: `routine:${routine.id}`,
          kind: 'routine-failed',
          at: routine.lastRunAt,
          routine,
          source: routine.title,
          headline: t('today.routineFailed', {
            reason: preview?.headline ?? summary ?? t('routines.failed'),
          }),
        });
      } else if (routine.lastStatus === 'done' && summary && summary.length > 8) {
        const preview = concisePreview(routine.lastResult);
        out.push({
          id: `routine:${routine.id}`,
          kind: 'routine-done',
          at: routine.lastRunAt,
          routine,
          source: routine.title,
          headline: preview?.headline ?? summary,
          ...(preview?.detail ? { detail: preview.detail } : {}),
        });
      }
    }

    const messages = state.assistant?.messages ?? [];
    for (let i = messages.length - 1; i >= 0; i--) {
      const reply = messages[i]!;
      if (reply.role !== 'assistant' || reply.routineId || !reply.text.trim()) continue;
      if (dayKey(reply.at) !== today) break;
      if (!isAfterSinceLeftCutoff(reply.at, chatCutoff)) break;
      let question: string | undefined;
      for (let j = i - 1; j >= 0; j--) {
        const prev = messages[j]!;
        if (prev.role === 'user' && !prev.routineId && prev.text.trim()) {
          question = routinePreview(prev.text);
          break;
        }
      }
      const preview = concisePreview(reply.text);
      if (preview) {
        const topic = question
          ? question.length > 16
            ? `${question.slice(0, 16)}…`
            : question
          : t('nav.chat');
        out.push({
          id: `chat:${reply.id}`,
          kind: 'chat',
          at: reply.at,
          source: t('today.chatAnsweredLabel', { topic }),
          headline: preview.headline,
          ...(preview.detail ? { detail: preview.detail } : {}),
        });
      }
      break;
    }

    out.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
    return out.slice(0, SINCE_LEFT_LIMIT);
  }, [seenState, state.assistant?.messages, state.routines, today]);

  latestSinceLeftAtRef.current = sinceLeftEntries.reduce<number | undefined>((max, entry) => {
    const ms = Date.parse(entry.at);
    if (!Number.isFinite(ms)) return max;
    return max === undefined || ms > max ? ms : max;
  }, undefined);

  const todayResultEntries = useMemo(() => {
    const out: {
      id: string;
      at: string;
      source: string;
      conclusion?: string;
      metaItems: string[];
      prUrl?: string;
      prLabel?: string;
      taskId?: string;
    }[] = [];

    for (const routine of state.routines ?? []) {
      if (!routine.lastRunAt || routine.lastStatus !== 'done') continue;
      if (dayKey(routine.lastRunAt) !== today) continue;
      const summary = routinePreview(routine.lastResult);
      if (!summary || summary.length <= 8) continue;
      const preview = concisePreview(routine.lastResult);
      const conclusion = preview?.headline ?? summary;
      out.push({
        id: `res-routine:${routine.id}`,
        at: routine.lastRunAt,
        source: routine.title,
        ...(conclusion ? { conclusion } : {}),
        metaItems: [t('task.status.done')],
      });
    }

    for (const task of state.tasks) {
      if (task.status !== 'done' || isWatchingTask(task) || dayKey(task.updatedAt) !== today)
        continue;
      const card = buildTaskCardSummary(task);
      const metaItems: string[] = [card.statusLabel];
      if (card.outputText) metaItems.push(card.outputText);
      else if (card.branch && !card.prUrl) {
        metaItems.push(t('task.result.branch', { branch: card.branch }));
      }
      if (card.durationText) metaItems.push(card.durationText);
      out.push({
        id: `res-task:${task.id}`,
        at: task.updatedAt,
        source: task.title,
        ...(card.conclusion ? { conclusion: card.conclusion } : {}),
        metaItems,
        ...(card.prUrl ? { prUrl: card.prUrl, prLabel: card.prLabel } : {}),
        taskId: task.id,
      });
    }

    return out.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  }, [state.routines, state.tasks, today]);
  const [showAllResults, setShowAllResults] = useState(false);

  const openDecision = (approvalId: string) => {
    void Haptics.selectionAsync().catch(() => {});
    router.push({ pathname: '/decision/[id]', params: { id: approvalId } });
  };

  const handleRerun = (routine: Routine) => {
    if (!client || offline) return;
    setRerunning((prev) => ({ ...prev, [routine.id]: true }));
    void client.runRoutine(routine.id).then((res) => {
      if (!res.ok) setRerunning((prev) => ({ ...prev, [routine.id]: false }));
    });
  };

  const brief = state.routines?.find((r) => r.kind === 'brief');
  const unconfirmedBrief = brief && !brief.confirmed ? brief : undefined;
  const briefTime = brief?.schedule.type === 'daily' ? brief.schedule.time : undefined;
  const availableWorkers = (state.settings?.workers.runtimes ?? [])
    .filter((w) => !w.unavailable)
    .map((w) => w.name);
  const workersLabel = availableWorkers.length > 0 ? availableWorkers.join(' / ') : undefined;
  const count = items?.length ?? 0;
  const { heroApproval, secondaryApprovals, previewEvents, showViewAll } = selectPhoneNeedsPreview(
    waitingApprovals,
    eventItems,
  );
  const secondApproval = secondaryApprovals[0];
  const hasSecondaryCard = Boolean(secondApproval) || previewEvents.length > 0 || showViewAll;

  return (
    <View style={[styles.flex1, { backgroundColor: theme.color['surface.grouped'] }]}>
      <ScrollView
        style={styles.flex1}
        nestedScrollEnabled
        keyboardDismissMode={KEYBOARD_DISMISS_MODE}
        contentContainerStyle={{
          paddingHorizontal: theme.space['4'],
          paddingTop: theme.space['3'],
          paddingBottom: theme.space['6'],
          gap: theme.space['6'] + theme.space['1'],
          flexGrow: 1,
        }}
        refreshControl={
          <RefreshControl
            refreshing={connection === 'connecting' && items !== undefined}
            onRefresh={reconnect}
            tintColor={theme.color.accent}
          />
        }
      >
        {offline && <OfflineBanner message={t('needsYou.offline')} />}

        {items === undefined ? (
          <SkeletonRows />
        ) : isFirstDay ? (
          /* ==================== PHONE FIRST DAY (PhoneFirstDay.jpg) ==================== */
          <>
            <View
              style={{
                padding: theme.space['4'] + theme.space['1'],
                borderRadius: theme.radius.card,
                backgroundColor: theme.color['surface.card'],
                gap: theme.space['1'],
              }}
            >
              <Text
                style={[
                  textStyle(theme, 'title', 'semibold'),
                  { color: theme.color['text.primary'] },
                ]}
              >
                {t('today.firstDayTitle')}
              </Text>
              <Text
                style={[
                  textStyle(theme, 'body', 'regular'),
                  { color: theme.color['text.secondary'] },
                ]}
              >
                {briefTime
                  ? t('today.firstDayPhoneSubtitle', { time: briefTime })
                  : t('today.firstDayPhoneSubtitleNoBrief')}
              </Text>
            </View>

            {noModel && (
              <Pressable
                accessibilityRole="link"
                onPress={() =>
                  router.push({ pathname: '/settings/assistant', params: { from: 'today' } })
                }
                style={[
                  styles.inlineRow,
                  {
                    minHeight: 48,
                    paddingHorizontal: theme.space['4'] + theme.space['1'],
                    paddingVertical: theme.space['3'],
                    borderRadius: theme.radius.card,
                    backgroundColor: theme.color['surface.card'],
                    gap: theme.space['2'],
                  },
                ]}
              >
                <Text
                  numberOfLines={1}
                  style={[
                    textStyle(theme, 'secondary', 'regular'),
                    styles.flex1,
                    { color: theme.color['text.secondary'] },
                  ]}
                >
                  {t('today.noModelCompact')}
                </Text>
                <CaretRight size={16} color={theme.color['text.muted']} />
              </Pressable>
            )}

            <View style={{ gap: theme.space['3'] }}>
              <Text
                accessibilityRole="header"
                style={[
                  textStyle(theme, 'heading', 'semibold'),
                  { paddingHorizontal: theme.space['1'], color: theme.color['text.primary'] },
                ]}
              >
                {t('today.firstDayTryHeading')}
              </Text>
              <View style={[styles.wrapRow, { gap: theme.space['2'] }]}>
                {[
                  t('today.firstDayExample1'),
                  t('today.firstDayExample2'),
                  t('today.firstDayExample3'),
                ].map((example) => (
                  <Chip
                    key={example}
                    surface="grouped"
                    disabled={offline || noModel}
                    onPress={() => onFillComposer?.(example)}
                  >
                    {example}
                  </Chip>
                ))}
              </View>
            </View>

            <View style={{ gap: theme.space['3'] }}>
              <Text
                accessibilityRole="header"
                style={[
                  textStyle(theme, 'heading', 'semibold'),
                  { paddingHorizontal: theme.space['1'], color: theme.color['text.primary'] },
                ]}
              >
                {t('today.firstDayHowHeading')}
              </Text>
              <View
                style={{
                  borderRadius: theme.radius.card,
                  backgroundColor: theme.color['surface.card'],
                  overflow: 'hidden',
                }}
              >
                {[
                  {
                    title: t('today.firstDayHowChatTitle'),
                    body: t('today.firstDayHowChatBody'),
                  },
                  {
                    title: t('today.firstDayHowTasksTitle'),
                    body: workersLabel
                      ? t('today.firstDayHowTasksBodyWorkers', { workers: workersLabel })
                      : t('today.firstDayHowTasksBody'),
                  },
                  {
                    title: t('today.firstDayHowRoutinesTitle'),
                    body: t('today.firstDayHowRoutinesBody'),
                  },
                ].map((part, idx) => (
                  <View
                    key={part.title}
                    style={{
                      paddingHorizontal: theme.space['4'] + theme.space['1'],
                      paddingVertical: theme.space['3'],
                      borderTopWidth: idx > 0 ? StyleSheet.hairlineWidth : 0,
                      borderTopColor: theme.color.line,
                      gap: theme.space['1'],
                    }}
                  >
                    <Text
                      style={[
                        textStyle(theme, 'body', 'semibold'),
                        { color: theme.color['text.primary'] },
                      ]}
                    >
                      {part.title}
                    </Text>
                    <Text
                      style={[
                        textStyle(theme, 'secondary', 'regular'),
                        { color: theme.color['text.secondary'] },
                      ]}
                    >
                      {part.body}
                    </Text>
                  </View>
                ))}
              </View>
              <View
                style={[
                  styles.inlineRow,
                  { paddingHorizontal: theme.space['1'], gap: theme.space['2'] },
                ]}
              >
                <LockSimple size={16} color={theme.color['text.secondary']} />
                <Text
                  style={[
                    textStyle(theme, 'secondary', 'regular'),
                    styles.flex1,
                    { color: theme.color['text.secondary'] },
                  ]}
                >
                  {t('today.firstDaySafetyNote')}
                </Text>
              </View>
            </View>

            {needsGithubHint(state) && (
              <View style={{ gap: theme.space['3'] }}>
                <Text
                  accessibilityRole="header"
                  style={[
                    textStyle(theme, 'heading', 'semibold'),
                    { paddingHorizontal: theme.space['1'], color: theme.color['text.primary'] },
                  ]}
                >
                  {t('today.firstDayMoreHeading')}
                </Text>
                <Pressable
                  accessibilityRole="button"
                  onPress={() => router.push('/settings/plugins')}
                  style={[
                    styles.inlineRow,
                    {
                      minHeight: 72,
                      paddingHorizontal: theme.space['4'] + theme.space['1'],
                      paddingVertical: theme.space['3'],
                      borderRadius: theme.radius.card,
                      backgroundColor: theme.color['surface.card'],
                      gap: theme.space['3'],
                    },
                  ]}
                >
                  <View style={styles.flex1}>
                    <Text
                      style={[
                        textStyle(theme, 'body', 'semibold'),
                        { color: theme.color['text.primary'] },
                      ]}
                    >
                      {t('today.firstDayGithubTitle')}
                    </Text>
                    <Text
                      style={[
                        textStyle(theme, 'secondary', 'regular'),
                        { color: theme.color['text.secondary'] },
                      ]}
                    >
                      {t('today.firstDayGithubPhoneBody')}
                    </Text>
                  </View>
                  <Text
                    style={[textStyle(theme, 'secondary', 'medium'), { color: theme.color.accent }]}
                  >
                    {t('today.firstDayGithubOpen')}
                  </Text>
                </Pressable>
              </View>
            )}
          </>
        ) : (
          /* ==================== PHONE ACTIVE / MANY / QUIET ==================== */
          <>
            {isQuiet ? (
              <View
                style={{
                  borderRadius: theme.radius.card,
                  backgroundColor: theme.color['surface.card'],
                  alignItems: 'center',
                  overflow: 'hidden',
                }}
              >
                <View
                  style={{
                    paddingTop: theme.space['8'],
                    paddingHorizontal: theme.space['6'],
                    paddingBottom: theme.space['4'],
                    alignItems: 'center',
                    gap: theme.space['1'],
                  }}
                >
                  <Text
                    accessibilityRole="header"
                    style={[
                      textStyle(theme, 'display', 'semibold'),
                      styles.centerText,
                      { color: theme.color['text.primary'] },
                    ]}
                  >
                    {t('today.quietTitle')}
                  </Text>
                  <Text
                    style={[
                      textStyle(theme, 'body', 'regular'),
                      styles.centerText,
                      { color: theme.color['text.secondary'] },
                    ]}
                  >
                    {runningTasks.length > 0
                      ? t('today.quietPhoneRunning', { count: runningTasks.length })
                      : t('today.quietPhoneIdle')}
                  </Text>
                </View>
                <View style={{ paddingBottom: theme.space['4'] }}>
                  <BrandMark size={128} />
                </View>
              </View>
            ) : (
              <View style={{ gap: theme.space['3'] }}>
                <Text
                  accessibilityRole="header"
                  style={[
                    textStyle(theme, 'heading', 'semibold'),
                    { paddingHorizontal: theme.space['1'], color: theme.color['text.primary'] },
                  ]}
                >
                  {t('today.headline', { count })}
                </Text>

                {settled.map((approval) => (
                  <SettledCard key={approval.id} approval={approval} />
                ))}

                {/* Short hero card: ONLY action opens Decision screen (/decision/[id], §5.2). */}
                {heroApproval &&
                  (() => {
                    const heroTask =
                      heroApproval.taskId === 'assistant'
                        ? undefined
                        : state.tasks.find((tk) => tk.id === heroApproval.taskId);
                    const runtimeLabel = approvalRuntimeLabel(heroApproval);
                    const age = approvalAgeLabel(heroApproval.createdAt, now);
                    const summary = heroTask?.summary ? taskLine(heroTask) : undefined;
                    return (
                      <View
                        style={{
                          padding: theme.space['4'] + theme.space['1'],
                          borderRadius: theme.radius.card,
                          backgroundColor: theme.color['status.needsYou.soft'],
                          gap: theme.space['4'],
                        }}
                      >
                        <View style={[styles.inlineRow, { gap: theme.space['2'] }]}>
                          <View
                            style={{
                              width: 8,
                              height: 8,
                              borderRadius: theme.radius.full,
                              backgroundColor: theme.color['status.needsYou'],
                            }}
                          />
                          <Text
                            numberOfLines={1}
                            style={[
                              textStyle(theme, 'secondary', 'medium'),
                              styles.flex1,
                              { color: theme.color['status.needsYou'] },
                            ]}
                          >
                            {heroTask?.title ??
                              (heroApproval.confirmFloor
                                ? t('approval.floorMark', { kind: floorKind(heroApproval) })
                                : approvalSourceLabel(heroApproval))}
                          </Text>
                          {age !== '' && (
                            <Text
                              style={[
                                textStyle(theme, 'secondary', 'regular'),
                                { color: theme.color['text.secondary'] },
                              ]}
                            >
                              {age}
                            </Text>
                          )}
                        </View>

                        <View style={{ gap: theme.space['2'] }}>
                          <Text
                            numberOfLines={2}
                            style={[
                              textStyle(theme, 'title', 'semibold'),
                              { color: theme.color['text.primary'] },
                            ]}
                          >
                            {heroApproval.what}
                          </Text>
                          <Text
                            numberOfLines={3}
                            style={[
                              textStyle(theme, 'body', 'regular'),
                              { color: theme.color['text.secondary'] },
                            ]}
                          >
                            {summary
                              ? t('today.workerSays', { runtime: runtimeLabel, summary })
                              : `${heroApproval.where} · ${heroApproval.why}`}
                          </Text>
                        </View>

                        <Pressable
                          accessibilityRole="button"
                          onPress={settle.guard(() => openDecision(heroApproval.id), {
                            moves: true,
                          })}
                          style={({ pressed }) => [
                            styles.heroBtn,
                            {
                              minHeight: 52,
                              borderRadius: theme.radius.full,
                              backgroundColor: theme.color.accent,
                              opacity: pressed ? 0.85 : 1,
                            },
                          ]}
                        >
                          <Text
                            style={[
                              textStyle(theme, 'heading', 'semibold'),
                              { color: theme.color['accent.on'] },
                            ]}
                          >
                            {t('today.viewAndDecide')}
                          </Text>
                        </Pressable>
                      </View>
                    );
                  })()}

                {hasSecondaryCard && (
                  <View
                    style={{
                      borderRadius: theme.radius.card,
                      backgroundColor: theme.color['surface.card'],
                      overflow: 'hidden',
                    }}
                  >
                    {secondApproval && (
                      <Pressable
                        accessibilityRole="button"
                        onPress={settle.guard(() => openDecision(secondApproval.id), {
                          moves: true,
                        })}
                        style={[
                          styles.inlineRow,
                          {
                            minHeight: 72,
                            paddingVertical: theme.space['3'],
                            paddingLeft: theme.space['4'] + theme.space['1'],
                            paddingRight: theme.space['4'],
                            gap: theme.space['3'],
                          },
                        ]}
                      >
                        <View style={styles.flex1}>
                          <Text
                            numberOfLines={1}
                            style={[
                              textStyle(theme, 'body', 'semibold'),
                              { color: theme.color['text.primary'] },
                            ]}
                          >
                            {secondApproval.what}
                          </Text>
                          <Text
                            style={[
                              textStyle(theme, 'secondary', 'regular'),
                              {
                                color: secondApproval.reversible
                                  ? theme.color['text.secondary']
                                  : theme.color['status.needsYou'],
                              },
                            ]}
                          >
                            {secondApproval.confirmFloor
                              ? `${floorKind(secondApproval)} · ${t('approval.irreversible')}`
                              : `${approvalRuntimeLabel(secondApproval)} · ${
                                  secondApproval.reversible
                                    ? t('approval.reversible')
                                    : t('approval.irreversible')
                                }`}
                          </Text>
                        </View>
                        <CaretRight size={16} color={theme.color['text.muted']} />
                      </Pressable>
                    )}

                    {previewEvents.map((item, idx) => (
                      <NeedsYouRow
                        key={item.id}
                        item={item}
                        now={now}
                        divider={Boolean(secondApproval) || idx > 0}
                        offline={offline}
                        swipeable={false}
                        settle={settle}
                        task={
                          item.taskId ? state.tasks.find((tk) => tk.id === item.taskId) : undefined
                        }
                        brief={item.id === BRIEF_CONFIRM_ID ? unconfirmedBrief : undefined}
                        canAsk={!noModel && state.assistant?.runtime !== undefined}
                      />
                    ))}

                    {showViewAll && (
                      <Pressable
                        accessibilityRole="link"
                        onPress={settle.guard(() => router.push('/needs-you'), { moves: true })}
                        style={{
                          minHeight: 52,
                          paddingHorizontal: theme.space['4'] + theme.space['1'],
                          justifyContent: 'center',
                          borderTopWidth:
                            secondApproval || previewEvents.length > 0
                              ? StyleSheet.hairlineWidth
                              : 0,
                          borderTopColor: theme.color.line,
                        }}
                      >
                        <Text
                          style={[
                            textStyle(theme, 'body', 'medium'),
                            { color: theme.color.accent },
                          ]}
                        >
                          {t('today.viewAllCount', { count })}
                        </Text>
                      </Pressable>
                    )}
                  </View>
                )}
              </View>
            )}

            {/* Compact no-model link sits below Needs you so urgent cards stay first on phones. */}
            {noModel && (
              <Pressable
                accessibilityRole="link"
                onPress={() =>
                  router.push({ pathname: '/settings/assistant', params: { from: 'today' } })
                }
                style={[
                  styles.inlineRow,
                  {
                    minHeight: 48,
                    paddingHorizontal: theme.space['4'] + theme.space['1'],
                    paddingVertical: theme.space['3'],
                    borderRadius: theme.radius.card,
                    backgroundColor: theme.color['surface.card'],
                    gap: theme.space['2'],
                  },
                ]}
              >
                <Text
                  numberOfLines={1}
                  style={[
                    textStyle(theme, 'secondary', 'regular'),
                    styles.flex1,
                    { color: theme.color['text.secondary'] },
                  ]}
                >
                  {t('today.noModelCompact')}
                </Text>
                <CaretRight size={16} color={theme.color['text.muted']} />
              </Pressable>
            )}

            {/* In progress section */}
            {runningTasks.length > 0 && (
              <View style={{ gap: theme.space['3'] }}>
                <Text
                  accessibilityRole="header"
                  style={[
                    textStyle(theme, 'heading', 'semibold'),
                    { paddingHorizontal: theme.space['1'], color: theme.color['text.primary'] },
                  ]}
                >
                  {t('today.inProgress')}
                </Text>
                <View
                  style={{
                    borderRadius: theme.radius.card,
                    backgroundColor: theme.color['surface.card'],
                    overflow: 'hidden',
                  }}
                >
                  {runningTasks.map((task, idx) => (
                    <Pressable
                      key={task.id}
                      accessibilityRole="button"
                      onPress={() =>
                        router.push({
                          pathname: '/tasks/[id]',
                          params: { id: task.id, from: 'today' },
                        })
                      }
                      style={[
                        styles.inlineRow,
                        {
                          minHeight: 72,
                          paddingHorizontal: theme.space['4'] + theme.space['1'],
                          paddingVertical: theme.space['3'],
                          gap: theme.space['4'],
                          borderTopWidth: idx > 0 ? StyleSheet.hairlineWidth : 0,
                          borderTopColor: theme.color.line,
                        },
                      ]}
                    >
                      {task.status === 'queued' ? (
                        <WorkingRing
                          size={20}
                          borderWidth={2}
                          color={theme.color['text.muted']}
                          slow
                        />
                      ) : (
                        <WorkingRing size={20} borderWidth={3} color={theme.color.accent} />
                      )}
                      <View style={styles.flex1}>
                        <Text
                          numberOfLines={1}
                          style={[
                            textStyle(theme, 'body', 'semibold'),
                            { color: theme.color['text.primary'] },
                          ]}
                        >
                          {task.title}
                        </Text>
                        <Text
                          numberOfLines={1}
                          style={[
                            textStyle(theme, 'secondary', 'regular'),
                            { color: theme.color['text.secondary'] },
                          ]}
                        >
                          {task.currentStep
                            ? compactStepTitle(task.currentStep)
                            : t(`task.status.${task.status}`)}
                        </Text>
                      </View>
                    </Pressable>
                  ))}
                </View>
              </View>
            )}

            {/* Quiet external watch section (out of Needs you) */}
            {watchingTasks.length > 0 && (
              <View style={{ gap: theme.space['3'] }}>
                <Text
                  accessibilityRole="header"
                  style={[
                    textStyle(theme, 'heading', 'semibold'),
                    { paddingHorizontal: theme.space['1'], color: theme.color['text.primary'] },
                  ]}
                >
                  {t('today.watchingSectionTitle')}
                </Text>
                <View
                  style={{
                    borderRadius: theme.radius.card,
                    backgroundColor: theme.color['surface.card'],
                    overflow: 'hidden',
                  }}
                >
                  {watchingTasks.map((task, idx) => {
                    const watch = task.closure?.watch;
                    return (
                      <Pressable
                        key={task.id}
                        accessibilityRole="button"
                        onPress={() =>
                          router.push({
                            pathname: '/tasks/[id]',
                            params: { id: task.id, from: 'today' },
                          })
                        }
                        style={[
                          styles.inlineRow,
                          {
                            minHeight: 72,
                            paddingHorizontal: theme.space['4'] + theme.space['1'],
                            paddingVertical: theme.space['3'],
                            gap: theme.space['3'],
                            borderTopWidth: idx > 0 ? StyleSheet.hairlineWidth : 0,
                            borderTopColor: theme.color.line,
                          },
                        ]}
                      >
                        <Clock size={18} color={theme.color.accent} />
                        <View style={styles.flex1}>
                          <Text
                            numberOfLines={1}
                            style={[
                              textStyle(theme, 'body', 'semibold'),
                              { color: theme.color['text.primary'] },
                            ]}
                          >
                            {task.title}
                          </Text>
                          <Text
                            numberOfLines={2}
                            style={[
                              textStyle(theme, 'secondary', 'regular'),
                              { color: theme.color['text.secondary'] },
                            ]}
                          >
                            {[watch?.summary || task.closure?.headline, watch?.detail]
                              .filter(Boolean)
                              .join(' · ')}
                          </Text>
                        </View>
                        <CaretRight size={16} color={theme.color['text.muted']} />
                      </Pressable>
                    );
                  })}
                </View>
              </View>
            )}

            {/* Since you left / Today's results */}
            {(isQuiet ? todayResultEntries.length > 0 : sinceLeftEntries.length > 0) && (
              <View style={{ gap: theme.space['3'] }}>
                <Text
                  accessibilityRole="header"
                  style={[
                    textStyle(theme, 'heading', 'semibold'),
                    { paddingHorizontal: theme.space['1'], color: theme.color['text.primary'] },
                  ]}
                >
                  {isQuiet ? t('today.todayResults') : t('today.sinceLeft')}
                </Text>
                <View
                  style={{
                    borderRadius: theme.radius.card,
                    backgroundColor: theme.color['surface.card'],
                    overflow: 'hidden',
                  }}
                >
                  {!isQuiet &&
                    sinceLeftEntries.map((entry, idx) =>
                      entry.kind === 'routine-failed' ? (
                        <View
                          key={entry.id}
                          style={[
                            styles.inlineRow,
                            {
                              paddingVertical: theme.space['3'],
                              paddingLeft: theme.space['4'] + theme.space['1'],
                              paddingRight: theme.space['2'],
                              gap: theme.space['2'],
                              borderTopWidth: idx > 0 ? StyleSheet.hairlineWidth : 0,
                              borderTopColor: theme.color.line,
                            },
                          ]}
                        >
                          <View style={styles.flex1}>
                            <Text
                              numberOfLines={1}
                              style={[
                                textStyle(theme, 'secondary', 'regular'),
                                { color: theme.color['text.secondary'] },
                              ]}
                            >
                              {entry.source}
                            </Text>
                            {entry.routine.running || rerunning[entry.routine.id] ? (
                              <View style={[styles.inlineRow, { gap: theme.space['2'] }]}>
                                <WorkingRing
                                  size={10}
                                  borderWidth={1.5}
                                  color={theme.color.accent}
                                />
                                <Text
                                  style={[
                                    textStyle(theme, 'body', 'regular'),
                                    { color: theme.color.accent },
                                  ]}
                                >
                                  {t('routines.running')}
                                </Text>
                                <LiveElapsed since={entry.routine.runningSince} prefix="· " />
                              </View>
                            ) : (
                              <View style={[styles.inlineRow, { gap: theme.space['1'] }]}>
                                <XCircle size={16} color={theme.color['status.failed']} />
                                <Text
                                  numberOfLines={2}
                                  style={[
                                    textStyle(theme, 'body', 'regular'),
                                    styles.flex1,
                                    { color: theme.color['status.failed'] },
                                  ]}
                                >
                                  {entry.headline}
                                </Text>
                              </View>
                            )}
                          </View>
                          {!entry.routine.running && !rerunning[entry.routine.id] && !offline && (
                            <Button variant="secondary" onPress={() => handleRerun(entry.routine)}>
                              {t('routines.runNow')}
                            </Button>
                          )}
                        </View>
                      ) : (
                        <Pressable
                          key={entry.id}
                          accessibilityRole="button"
                          onPress={() => {
                            const atMs = Date.parse(entry.at);
                            if (entry.kind === 'chat') {
                              markMobileChatSeen(atMs);
                              router.navigate('/');
                            } else {
                              markMobileRoutinesSeen(atMs);
                              router.push('/routines');
                            }
                          }}
                          style={{
                            paddingHorizontal: theme.space['4'] + theme.space['1'],
                            paddingVertical: theme.space['4'],
                            gap: theme.space['1'],
                            borderTopWidth: idx > 0 ? StyleSheet.hairlineWidth : 0,
                            borderTopColor: theme.color.line,
                          }}
                        >
                          <Text
                            numberOfLines={1}
                            style={[
                              textStyle(theme, 'secondary', 'regular'),
                              { color: theme.color['text.secondary'] },
                            ]}
                          >
                            {entry.source}
                          </Text>
                          <Text
                            numberOfLines={entry.detail ? 1 : 2}
                            style={[
                              textStyle(theme, 'body', 'semibold'),
                              { color: theme.color['text.primary'] },
                            ]}
                          >
                            {entry.headline}
                          </Text>
                          {entry.detail && (
                            <Text
                              numberOfLines={1}
                              style={[
                                textStyle(theme, 'secondary', 'regular'),
                                { color: theme.color['text.secondary'] },
                              ]}
                            >
                              {entry.detail}
                            </Text>
                          )}
                        </Pressable>
                      ),
                    )}

                  {isQuiet &&
                    (showAllResults
                      ? todayResultEntries
                      : todayResultEntries.slice(0, SINCE_LEFT_LIMIT)
                    ).map((entry, idx) => {
                      const metaLine = entry.metaItems.join(' · ');
                      return (
                        <View
                          key={entry.id}
                          style={{
                            borderTopWidth: idx > 0 ? StyleSheet.hairlineWidth : 0,
                            borderTopColor: theme.color.line,
                          }}
                        >
                          <Pressable
                            accessibilityRole="button"
                            onPress={() =>
                              entry.taskId
                                ? router.push({
                                    pathname: '/tasks/[id]',
                                    params: { id: entry.taskId, from: 'today' },
                                  })
                                : router.push('/routines')
                            }
                            style={{
                              paddingHorizontal: theme.space['4'] + theme.space['1'],
                              paddingTop: theme.space['4'],
                              paddingBottom: entry.prUrl ? theme.space['2'] : theme.space['4'],
                              gap: theme.space['1'],
                            }}
                          >
                            <Text
                              numberOfLines={1}
                              style={[
                                entry.conclusion
                                  ? textStyle(theme, 'secondary', 'regular')
                                  : textStyle(theme, 'body', 'semibold'),
                                {
                                  color: entry.conclusion
                                    ? theme.color['text.secondary']
                                    : theme.color['text.primary'],
                                },
                              ]}
                            >
                              {entry.source}
                            </Text>
                            {entry.conclusion && (
                              <Text
                                numberOfLines={2}
                                style={[
                                  textStyle(theme, 'body', 'semibold'),
                                  { color: theme.color['text.primary'] },
                                ]}
                              >
                                {entry.conclusion}
                              </Text>
                            )}
                            {!entry.prUrl && Boolean(metaLine) && (
                              <Text
                                numberOfLines={1}
                                style={[
                                  textStyle(theme, 'caption', 'regular'),
                                  { color: theme.color['text.secondary'] },
                                ]}
                              >
                                {metaLine}
                              </Text>
                            )}
                          </Pressable>
                          {entry.prUrl && (
                            <View
                              style={[
                                styles.wrapRow,
                                {
                                  alignItems: 'center',
                                  paddingHorizontal: theme.space['4'] + theme.space['1'],
                                  paddingBottom: theme.space['4'],
                                  gap: theme.space['2'],
                                },
                              ]}
                            >
                              {Boolean(metaLine) && (
                                <Text
                                  style={[
                                    textStyle(theme, 'caption', 'regular'),
                                    { color: theme.color['text.secondary'] },
                                  ]}
                                >
                                  {metaLine}
                                </Text>
                              )}
                              <Pressable
                                accessibilityRole="link"
                                onPress={() => void Linking.openURL(entry.prUrl!).catch(() => {})}
                                style={[styles.inlineRow, { gap: theme.space['1'] }]}
                              >
                                <Text
                                  style={[
                                    textStyle(theme, 'caption', 'medium'),
                                    { color: theme.color.accent },
                                  ]}
                                >
                                  {entry.prLabel ?? t('task.result.prCreated')}
                                </Text>
                                <ArrowSquareOut size={14} color={theme.color.accent} />
                              </Pressable>
                            </View>
                          )}
                        </View>
                      );
                    })}
                </View>
                {isQuiet && !showAllResults && todayResultEntries.length > SINCE_LEFT_LIMIT && (
                  <Button variant="ghost" onPress={() => setShowAllResults(true)}>
                    {t('today.moreItems', { count: todayResultEntries.length - SINCE_LEFT_LIMIT })}
                  </Button>
                )}
              </View>
            )}
          </>
        )}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  flex1: {
    flex: 1,
  },
  centerText: {
    textAlign: 'center',
  },
  inlineRow: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  wrapRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
  },
  heroBtn: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 16,
  },
});
