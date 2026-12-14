// Routines & Report screen for mobile (Today redesign §5.7, PhonePage.dc.html routines & report):
// surface.grouped background, borderless surface.card cards (radius 12), headline-first routine
// list with unread "新一期" badge cleared on open, failed runs with "立即运行", Reminders and
// Paused ("恢复") sections, clean interval formatting ("每 8 小时"), bottom composer, and an
// in-place full-screen PhoneReport view with "就着它聊" report quoting (past runs gated for issue 110).
import {
  canAskAssistant,
  dayAndTime,
  finishedRoutineLabel,
  isFinishedRoutine,
  latestRoutineRunMs,
  resolveLiveReplyPhase,
  routinePreview,
} from '@quokka/client-core';
import type {
  ChatMessage,
  Routine,
  RoutineRun as ProtocolRoutineRun,
  RoutineRunSummary,
} from '@quokka/protocol';
import { t } from '@quokka/strings';
import { Stack, useIsFocused, useRouter } from 'expo-router';
import {
  ArrowUp,
  CaretLeft,
  CaretRight,
  Check,
  Clock,
  Repeat,
  SlidersHorizontal,
  X,
  XCircle,
} from 'phosphor-react-native';
import { useCallback, useEffect, useMemo, useRef, useState, type ComponentRef } from 'react';
import {
  KeyboardAvoidingView,
  Platform,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { ConversationLiveIndicator } from '../../src/components/chat-activity.tsx';
import { Markdown } from '../../src/components/markdown.tsx';
import { markMobileRoutinesSeen } from '../../src/state/since-left-seen.ts';
import {
  Alert,
  bottomBarPadding,
  BottomSheet,
  Button,
  EmptyState,
  FullscreenModal,
  KEYBOARD_DISMISS_MODE,
  LiveElapsed,
  OfflineBanner,
  ScrollToBottomButton,
  SegmentedControl,
  shouldAnimateScroll,
  SkeletonRows,
  StreamingCaret,
  Switch,
  usePrefersReducedMotion,
  useTabScrollToTop,
  WorkingRing,
  type SegmentedOption,
} from '../../src/components/ui.tsx';
import { distanceFromBottom } from '../../src/lib/chat-scroll.ts';
import { useNow, useQuokka } from '../../src/state/quokka.tsx';
import { monoStyle, textStyle, useTheme } from '../../src/theme/index.tsx';

/** Display model for one routine run on mobile (from #110 runs API or lastResult fallback). */
export interface MobileRoutineRun {
  id: string;
  at: string;
  status: 'done' | 'failed' | 'missed';
  result: string;
  label?: string;
  persisted?: boolean;
  unread?: boolean;
}

function toMobileReportRun(
  summary: RoutineRunSummary,
  detail?: ProtocolRoutineRun,
): MobileRoutineRun {
  const result =
    detail?.content?.trim() ||
    (summary.status === 'failed' ? summary.error?.trim() : undefined) ||
    summary.summary;
  return {
    id: summary.id,
    at: summary.finishedAt || summary.startedAt,
    status: summary.status,
    result,
    persisted: true,
    unread: summary.unread,
  };
}

type ApiResult = { ok: true } | { ok: false; status: number; message?: string };

const errorMessage = (res: ApiResult) =>
  res.ok
    ? undefined
    : res.status === 0
      ? t('needsYou.actOffline')
      : (res.message ?? t('routines.failed'));

const pad2 = (n: number) => String(n).padStart(2, '0');

function isSameLocalDay(a: Date, b: Date): boolean {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}

/** Format interval cleanly so multiples of 60m display as "每 8 小时" instead of "每 480 分钟". */
function formatRoutineSchedule(routine: Pick<Routine, 'schedule' | 'when'>): string {
  if (routine.schedule.type === 'every') {
    const { minutes } = routine.schedule;
    if (minutes >= 1440 && minutes % 1440 === 0) {
      return t('routines.p5.everyDays', { days: minutes / 1440 });
    }
    if (minutes >= 60 && minutes % 60 === 0) {
      return t('routines.p5.everyHours', { hours: minutes / 60 });
    }
  }
  return routine.when;
}

function isQuietResult(raw: string | undefined): boolean {
  if (!raw) return false;
  const plain = (routinePreview(raw) ?? raw).trim().replace(/[\u3002.\uff01!]+$/u, '');
  if (!plain) return false;
  return plain === t('routines.p5.quietMatch') || plain === t('routine.brief.quiet');
}

/** Strip trailing Chinese period ("。") on single-line titles/conclusions; keep body paragraphs intact. */
function stripTrailingPeriod(text: string): string {
  return text.trim().replace(/\u3002+$/u, '');
}

function splitResult(raw: string | undefined): { headline: string; detail: string | undefined } {
  if (!raw || !raw.trim()) return { headline: '', detail: undefined };
  const lines = raw.split(/\r?\n/);
  const firstIdx = lines.findIndex((line) => line.trim().length > 0);
  if (firstIdx < 0) return { headline: '', detail: undefined };
  const firstRaw = lines[firstIdx]!.trim();
  const headline = stripTrailingPeriod(routinePreview(firstRaw) ?? firstRaw);
  const rest = lines
    .slice(firstIdx + 1)
    .join('\n')
    .trim();
  return { headline, detail: rest || undefined };
}

function nextSummary(routines: readonly Routine[], now: number): string | undefined {
  let soonest: { routine: Routine; at: number } | undefined;
  for (const routine of routines) {
    if (!routine.enabled || !routine.nextRunAt) continue;
    const at = Date.parse(routine.nextRunAt);
    if (Number.isNaN(at)) continue;
    if (!soonest || at < soonest.at) soonest = { routine, at };
  }
  if (!soonest) return undefined;
  const target = new Date(soonest.at);
  const when = isSameLocalDay(target, new Date(now))
    ? `${pad2(target.getHours())}:${pad2(target.getMinutes())}`
    : dayAndTime(soonest.routine.nextRunAt!, now);
  return t('routines.p5.nextSummary', { when, title: soonest.routine.title });
}

function extractRuns(routine: Routine): MobileRoutineRun[] {
  const daemonRuns = (routine as Routine & { runs?: readonly MobileRoutineRun[] }).runs;
  if (daemonRuns && daemonRuns.length > 0) {
    return [...daemonRuns].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  }
  if (routine.lastRunAt && routine.lastResult?.trim()) {
    return [
      {
        id: routine.lastRunAt,
        at: routine.lastRunAt,
        status: routine.lastStatus ?? 'done',
        result: routine.lastResult,
      },
    ];
  }
  return [];
}

function extractReportMessages(
  messages: readonly ChatMessage[] | undefined,
  routine: Routine,
): ChatMessage[] {
  if (!messages || messages.length === 0) return [];
  const quoteMarker = t('routines.p5.reportQuotePrefixSimple', { title: routine.title }).slice(
    0,
    -1,
  );
  const out: ChatMessage[] = [];
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]!;
    const aboutRoutine =
      msg.role === 'user' &&
      (msg.routineId === routine.id ||
        msg.about?.id === routine.id ||
        (msg.about?.kind === 'message' && msg.about.title.includes(routine.title)) ||
        msg.text.includes(quoteMarker));
    if (!aboutRoutine) continue;
    out.push(msg);
    for (let j = i + 1; j < messages.length; j++) {
      const next = messages[j]!;
      if (next.role === 'user') break;
      if (next.role === 'assistant' && !next.routineId && next.text.trim()) {
        out.push(next);
      }
    }
  }
  return out;
}

function BriefTimeEditor({
  routine,
  confirmMode = false,
  onError,
  onDone,
}: {
  routine: Routine;
  confirmMode?: boolean;
  onError: (msg: string | undefined) => void;
  onDone?: () => void;
}) {
  const theme = useTheme();
  const { client } = useQuokka();
  const daily = routine.schedule.type === 'daily' ? routine.schedule : undefined;
  const initialTime = daily?.time ?? '09:00';
  const initialWeekdays = daily?.weekdays ?? true;
  const [time, setTime] = useState(initialTime);
  const [weekdays, setWeekdays] = useState(initialWeekdays);
  const [saving, setSaving] = useState(false);
  const dirty = time !== initialTime || weekdays !== initialWeekdays;
  // Chosen days of the week are set in conversation; changing only the time keeps them.
  const keptDays = daily?.days && !weekdays ? { days: daily.days } : {};

  const submit = async () => {
    if (!client || saving) return;
    setSaving(true);
    const body =
      confirmMode && !dirty
        ? { confirmed: true }
        : {
            schedule: { type: 'daily' as const, time: time.trim(), weekdays, ...keptDays },
            ...(confirmMode ? { confirmed: true } : {}),
          };
    const res = await client.updateRoutine(routine.id, body);
    setSaving(false);
    onError(errorMessage(res));
    if (res.ok) onDone?.();
  };

  return (
    <View style={{ gap: theme.space['3'] }}>
      <View style={[styles.inlineRow, { gap: theme.space['4'] }]}>
        <View style={{ gap: theme.space['1'] }}>
          <Text
            style={[textStyle(theme, 'caption', 'regular'), { color: theme.color['text.muted'] }]}
          >
            {t('routines.time')}
          </Text>
          <TextInput
            value={time}
            onChangeText={setTime}
            editable={!saving}
            maxLength={5}
            keyboardType="numbers-and-punctuation"
            style={[
              monoStyle(theme, 'body'),
              {
                minHeight: theme.size.touch,
                width: 96,
                color: theme.color['text.primary'],
                backgroundColor: theme.color['surface.card'],
                borderColor: theme.color.line,
                borderWidth: StyleSheet.hairlineWidth,
                borderRadius: theme.radius.button,
                paddingHorizontal: theme.space['3'],
              },
            ]}
          />
        </View>
        <View style={[styles.inlineRow, { gap: theme.space['2'], marginTop: theme.space['4'] }]}>
          <Switch
            checked={weekdays}
            onCheckedChange={setWeekdays}
            disabled={saving}
            accessibilityLabel={t('routines.weekdaysOnly')}
          />
          <Text
            style={[
              textStyle(theme, 'secondary', 'regular'),
              { color: theme.color['text.primary'] },
            ]}
          >
            {t('routines.weekdaysOnly')}
          </Text>
        </View>
      </View>
      <View style={[styles.inlineRow, { gap: theme.space['2'] }]}>
        <Button
          variant={confirmMode ? 'primary' : 'secondary'}
          disabled={saving}
          onPress={() => void submit()}
        >
          {confirmMode
            ? dirty
              ? t('routines.saveNewTime')
              : t('routines.keepTime')
            : t('routines.save')}
        </Button>
        {!confirmMode && onDone && (
          <Button variant="ghost" disabled={saving} onPress={onDone}>
            {t('common.cancel')}
          </Button>
        )}
      </View>
    </View>
  );
}

/** Full-screen PhoneReport view matching PhonePage.dc.html report. */
function PhoneReportModal({
  routine,
  now,
  onClose,
  onOpenSettings,
}: {
  routine: Routine;
  now: number;
  onClose: () => void;
  onOpenSettings: () => void;
}) {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const { client, state } = useQuokka();
  const [fetchedSummaries, setFetchedSummaries] = useState<RoutineRunSummary[] | undefined>();
  const [runDetailsById, setRunDetailsById] = useState<Record<string, ProtocolRoutineRun>>({});
  const markedReadRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    if (!client) return;
    let active = true;
    void client.routineRuns(routine.id, { limit: 5 }).then((res) => {
      if (!active || !res.ok) return;
      setFetchedSummaries(res.value.runs);
    });
    return () => {
      active = false;
    };
  }, [client, routine.id, routine.lastRunId, routine.lastRunAt]);

  const runs = useMemo(() => {
    if (fetchedSummaries && fetchedSummaries.length > 0) {
      return [...fetchedSummaries]
        .map((summary) => toMobileReportRun(summary, runDetailsById[summary.id]))
        .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
    }
    return extractRuns(routine);
  }, [fetchedSummaries, runDetailsById, routine]);

  const [selectedRunId, setSelectedRunId] = useState<string>(() => runs.at(-1)?.id ?? 'latest');
  const [quoting, setQuoting] = useState(true);
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | undefined>();
  const [runningNow, setRunningNow] = useState(false);

  useEffect(() => {
    setSelectedRunId((prev) =>
      runs.some((r) => r.id === prev) ? prev : (runs.at(-1)?.id ?? 'latest'),
    );
  }, [runs]);

  useEffect(() => {
    setQuoting(true);
    setSendError(undefined);
  }, [routine.id, selectedRunId]);

  const activeRun = useMemo(
    () => runs.find((r) => r.id === selectedRunId) ?? runs.at(-1),
    [runs, selectedRunId],
  );

  // Fetch full Markdown content for the selected run via GET /routines/{id}/runs/{runId}.
  useEffect(() => {
    if (!client || !activeRun?.persisted || runDetailsById[activeRun.id]) return;
    let active = true;
    const targetId = activeRun.id;
    void client.routineRun(routine.id, targetId).then((res) => {
      if (!active || !res.ok) return;
      setRunDetailsById((prev) => ({ ...prev, [targetId]: res.value }));
    });
    return () => {
      active = false;
    };
  }, [client, routine.id, activeRun?.id, activeRun?.persisted, runDetailsById]);

  // Mark the opened issue read on the daemon (POST /routines/{id}/runs/{runId}/read).
  useEffect(() => {
    if (!client || !activeRun) return;
    const daemonRunId = activeRun.persisted ? activeRun.id : routine.lastRunId;
    if (!daemonRunId) return;
    const key = `${routine.id}:${daemonRunId}`;
    if (markedReadRef.current.has(key)) return;
    markedReadRef.current.add(key);
    void client.markRoutineRunRead(routine.id, daemonRunId).then((res) => {
      if (!res.ok) {
        markedReadRef.current.delete(key);
        return;
      }
      setRunDetailsById((prev) => ({ ...prev, [daemonRunId]: res.value }));
      setFetchedSummaries((prev) =>
        prev?.map((item) =>
          item.id === daemonRunId
            ? {
                ...item,
                unread: false,
                ...(res.value.readAt !== undefined ? { readAt: res.value.readAt } : {}),
              }
            : item,
        ),
      );
    });
  }, [client, routine.id, routine.lastRunId, activeRun]);
  const showPastRuns = runs.length > 1;
  const pastOptions = useMemo<readonly SegmentedOption<string>[]>(
    () =>
      runs.map((run) => ({
        value: run.id,
        label: run.label ?? dayAndTime(run.at, now),
      })),
    [runs, now],
  );
  const messages = useMemo(
    () => extractReportMessages(state.assistant?.messages, routine),
    [state.assistant?.messages, routine],
  );

  const offline = state.connection !== 'live';
  const canChat = canAskAssistant(state.assistant);
  const activeWhen = activeRun?.at ? dayAndTime(activeRun.at, now) : undefined;
  const { headline, detail } = splitResult(activeRun?.result);
  const longHeadline = headline.length > 100;
  const displayHeadline = longHeadline ? routine.title : headline || routine.title;
  const reportBody = longHeadline ? activeRun?.result?.trim() || detail : detail;
  const failed = activeRun?.status === 'failed';
  const quoteLabel = activeWhen
    ? t('routines.p5.reportAbout', { title: routine.title, when: activeWhen })
    : t('routines.p5.reportAboutSimple', { title: routine.title });

  const canSend = draft.trim().length > 0 && !sending && !offline;

  const handleSend = async () => {
    const trimmed = draft.trim();
    if (!trimmed || !client || sending || offline) return;
    if (!canChat) {
      onClose();
      router.push('/settings/assistant');
      return;
    }
    setSending(true);
    setSendError(undefined);
    const body = quoting
      ? `${
          activeWhen
            ? t('routines.p5.reportQuotePrefix', { title: routine.title, when: activeWhen })
            : t('routines.p5.reportQuotePrefixSimple', { title: routine.title })
        }${trimmed}`
      : trimmed;
    const latestRoutineMsg = state.assistant?.messages
      .slice()
      .reverse()
      .find((m) => m.routineId === routine.id);
    const res = await client.sendMessage(
      body,
      quoting && latestRoutineMsg ? { about: { messageId: latestRoutineMsg.id } } : undefined,
    );
    setSending(false);
    if (!res.ok) {
      setSendError(errorMessage(res));
      return;
    }
    setDraft('');
  };

  const reportReplying = Boolean(state.assistant?.replying && messages.at(-1)?.role === 'user');
  const [reportReplyStartedAt, setReportReplyStartedAt] = useState<number | undefined>(() =>
    reportReplying ? Date.now() : undefined,
  );
  const prevReportReplyingRef = useRef(reportReplying);
  useEffect(() => {
    if (reportReplying && !prevReportReplyingRef.current) {
      setReportReplyStartedAt(Date.now());
    } else if (!reportReplying && prevReportReplyingRef.current) {
      setReportReplyStartedAt(undefined);
    }
    prevReportReplyingRef.current = reportReplying;
  }, [reportReplying]);
  const reportLivePhase = useMemo(
    () => resolveLiveReplyPhase(reportReplying ? (state.assistant?.draftActivity ?? []) : []),
    [reportReplying, state.assistant?.draftActivity],
  );
  const reducedMotion = usePrefersReducedMotion();
  const reportScrollRef = useRef<ComponentRef<typeof ScrollView>>(null);
  const reportMetricsRef = useRef({ y: 0, contentHeight: 0, viewportHeight: 0 });
  const [reportAway, setReportAway] = useState(false);
  const syncReportAway = useCallback(() => {
    const m = reportMetricsRef.current;
    setReportAway(distanceFromBottom(m.contentHeight, m.y, m.viewportHeight) > 80);
  }, []);

  return (
    <FullscreenModal
      visible
      onClose={onClose}
      header={
        <View style={{ backgroundColor: theme.color['surface.grouped'] }}>
          <View
            style={[
              styles.reportHeader,
              {
                paddingHorizontal: theme.space['3'],
                paddingVertical: theme.space['1'],
              },
            ]}
          >
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t('routines.p5.closeReport')}
              onPress={onClose}
              style={[styles.iconButton, { width: theme.size.touch, height: theme.size.touch }]}
            >
              <CaretLeft size={24} color={theme.color['text.primary']} />
            </Pressable>
            <View style={styles.flex1} />
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t('routines.p5.settingsLabel', { title: routine.title })}
              onPress={onOpenSettings}
              style={[styles.iconButton, { width: theme.size.touch, height: theme.size.touch }]}
            >
              <SlidersHorizontal size={20} color={theme.color['text.secondary']} />
            </Pressable>
          </View>
          {showPastRuns && activeRun && (
            <View
              style={{
                paddingHorizontal: theme.space['4'],
                paddingBottom: theme.space['2'],
              }}
            >
              <SegmentedControl
                options={pastOptions}
                value={activeRun.id}
                onChange={setSelectedRunId}
                accessibilityLabel={t('routines.p5.pastRuns')}
              />
            </View>
          )}
        </View>
      }
    >
      <KeyboardAvoidingView
        style={[styles.flex1, { backgroundColor: theme.color['surface.grouped'] }]}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      >
        <ScrollView
          ref={reportScrollRef}
          style={styles.flex1}
          contentContainerStyle={{
            paddingHorizontal: theme.space['4'],
            paddingTop: theme.space['3'],
            paddingBottom: theme.space['6'],
            gap: theme.space['6'],
          }}
          keyboardShouldPersistTaps="handled"
          onLayout={(ev) => {
            reportMetricsRef.current.viewportHeight = ev.nativeEvent.layout.height;
            syncReportAway();
          }}
          onContentSizeChange={(_w, h) => {
            reportMetricsRef.current.contentHeight = h;
            syncReportAway();
          }}
          onScroll={(ev) => {
            const { contentOffset, contentSize, layoutMeasurement } = ev.nativeEvent;
            reportMetricsRef.current = {
              y: contentOffset.y,
              contentHeight: contentSize.height,
              viewportHeight: layoutMeasurement.height,
            };
            syncReportAway();
          }}
          scrollEventThrottle={16}
          keyboardDismissMode={KEYBOARD_DISMISS_MODE}
        >
          <View style={{ paddingHorizontal: theme.space['1'], gap: theme.space['2'] }}>
            <Text
              style={[
                textStyle(theme, 'secondary', 'regular'),
                { color: theme.color['text.secondary'] },
              ]}
            >
              {activeWhen
                ? t('routines.p5.reportBreadcrumbWithWhen', {
                    title: routine.title,
                    when: activeWhen,
                  })
                : t('routines.p5.reportBreadcrumb', { title: routine.title })}
            </Text>
            <Text
              selectable
              style={[
                textStyle(theme, 'display', 'semibold'),
                { color: theme.color['text.primary'] },
              ]}
            >
              {displayHeadline}
            </Text>
          </View>

          {!activeRun ? (
            <Text
              style={[
                textStyle(theme, 'body', 'regular'),
                { color: theme.color['text.secondary'], paddingHorizontal: theme.space['1'] },
              ]}
            >
              {t('routines.p5.reportNoResult')}
            </Text>
          ) : failed ? (
            <View
              style={{
                borderRadius: theme.radius.card,
                backgroundColor: theme.color['surface.card'],
                padding: theme.space['4'],
                gap: theme.space['3'],
              }}
            >
              <View style={[styles.inlineRow, { gap: theme.space['2'] }]}>
                <XCircle size={16} color={theme.color['status.failed']} />
                <Text
                  style={[
                    textStyle(theme, 'body', 'regular'),
                    styles.flex1,
                    { color: theme.color['status.failed'] },
                  ]}
                >
                  {t('routines.p5.failedPrefix', { reason: activeRun.result })}
                </Text>
              </View>
              {!offline && (
                <View style={styles.selfStart}>
                  <Button
                    variant="secondary"
                    loading={runningNow || Boolean(routine.running)}
                    loadingLabel={t('routines.running')}
                    onPress={() => {
                      if (!client) return;
                      setRunningNow(true);
                      void client.runRoutine(routine.id).then((res) => {
                        setRunningNow(false);
                        setSendError(errorMessage(res));
                      });
                    }}
                  >
                    {t('routines.runNow')}
                  </Button>
                </View>
              )}
            </View>
          ) : reportBody ? (
            <View
              style={{
                borderRadius: theme.radius.card,
                backgroundColor: theme.color['surface.card'],
                padding: theme.space['4'],
                minWidth: 0,
                overflow: 'hidden',
              }}
            >
              <Markdown>{reportBody}</Markdown>
            </View>
          ) : null}

          {(messages.length > 0 ||
            (state.assistant?.replying && messages.at(-1)?.role === 'user')) && (
            <View style={{ gap: theme.space['3'] }}>
              {messages.map((msg) => {
                if (msg.role === 'user') {
                  return (
                    <View
                      key={msg.id}
                      style={{
                        alignSelf: 'flex-end',
                        maxWidth: '85%',
                        borderRadius: theme.radius.sheet,
                        backgroundColor: theme.color['accent.soft'],
                        paddingHorizontal: theme.space['4'],
                        paddingVertical: theme.space['3'],
                      }}
                    >
                      <Text
                        selectable
                        style={[
                          textStyle(theme, 'body', 'regular'),
                          { color: theme.color['text.primary'] },
                        ]}
                      >
                        {msg.text}
                      </Text>
                    </View>
                  );
                }
                const updatedRoutine = msg.activity?.some(
                  (a) => a.tool === 'update_routine' && a.status === 'done',
                );
                return (
                  <View
                    key={msg.id}
                    style={{ gap: theme.space['2'], paddingHorizontal: theme.space['1'] }}
                  >
                    <Markdown>{msg.text}</Markdown>
                    {updatedRoutine && (
                      <View style={[styles.inlineRow, { gap: theme.space['2'] }]}>
                        <Check size={16} color={theme.color['status.done']} />
                        <Text
                          style={[
                            textStyle(theme, 'secondary', 'regular'),
                            { color: theme.color['text.secondary'] },
                          ]}
                        >
                          {t('routines.p5.assistantUpdatedRoutine', { title: routine.title })}
                        </Text>
                      </View>
                    )}
                  </View>
                );
              })}
              {reportReplying && (
                <View style={{ gap: theme.space['2'], paddingHorizontal: theme.space['1'] }}>
                  {state.assistant?.draft ? (
                    <View style={{ gap: theme.space['1'] }}>
                      <Markdown streaming>{state.assistant.draft}</Markdown>
                      {!offline &&
                        (reportLivePhase.hasRunningTool ? (
                          <ConversationLiveIndicator
                            phase={reportLivePhase}
                            since={reportReplyStartedAt}
                          />
                        ) : (
                          <StreamingCaret />
                        ))}
                    </View>
                  ) : (
                    !offline && (
                      <ConversationLiveIndicator
                        phase={reportLivePhase}
                        since={reportReplyStartedAt}
                      />
                    )
                  )}
                </View>
              )}
            </View>
          )}
        </ScrollView>

        {/* Bottom report composer */}
        <View
          style={{
            paddingHorizontal: theme.space['4'],
            paddingTop: theme.space['2'],
            paddingBottom: bottomBarPadding(insets.bottom),
            gap: theme.space['2'],
          }}
        >
          <ScrollToBottomButton
            visible={reportAway && (messages.length > 0 || reportReplying)}
            onPress={() =>
              reportScrollRef.current?.scrollToEnd({
                animated: shouldAnimateScroll(true, reducedMotion),
              })
            }
          />
          <Alert message={sendError} />
          <View
            style={{
              borderRadius: theme.radius.card,
              backgroundColor: theme.color['surface.card'],
            }}
          >
            {quoting && (
              <View
                style={[
                  styles.inlineRow,
                  {
                    paddingLeft: theme.space['4'],
                    paddingRight: theme.space['1'],
                    paddingTop: theme.space['1'],
                    gap: theme.space['2'],
                  },
                ]}
              >
                <Text
                  numberOfLines={1}
                  style={[
                    textStyle(theme, 'secondary', 'regular'),
                    styles.flex1,
                    { minWidth: 0, color: theme.color['text.secondary'] },
                  ]}
                >
                  {quoteLabel}
                </Text>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={t('routines.p5.clearAbout')}
                  onPress={() => setQuoting(false)}
                  style={[styles.iconButton, { width: theme.size.touch, height: theme.size.touch }]}
                >
                  <X size={16} color={theme.color['text.muted']} />
                </Pressable>
              </View>
            )}
            <View style={[styles.inlineRow, { padding: theme.space['1'], minHeight: 52 }]}>
              <TextInput
                value={draft}
                onChangeText={setDraft}
                editable={!sending && !offline}
                placeholder={t('routines.p5.chatPlaceholder')}
                placeholderTextColor={theme.color['text.muted']}
                returnKeyType="send"
                onSubmitEditing={() => void handleSend()}
                style={[
                  textStyle(theme, 'body', 'regular'),
                  styles.flex1,
                  {
                    minWidth: 0,
                    minHeight: theme.size.touch,
                    paddingHorizontal: theme.space['4'],
                    color: theme.color['text.primary'],
                  },
                ]}
              />
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t('routines.p5.send')}
                disabled={!canSend}
                onPress={() => void handleSend()}
                style={[
                  styles.iconButton,
                  {
                    width: theme.size.touch,
                    height: theme.size.touch,
                    borderRadius: theme.radius.full,
                    backgroundColor: canSend ? theme.color.accent : theme.color['surface.sunken'],
                  },
                ]}
              >
                {sending ? (
                  <WorkingRing size={14} borderWidth={2} color={theme.color.accent} />
                ) : (
                  <ArrowUp
                    size={20}
                    color={canSend ? theme.color['accent.on'] : theme.color['text.muted']}
                  />
                )}
              </Pressable>
            </View>
          </View>
        </View>
      </KeyboardAvoidingView>
    </FullscreenModal>
  );
}

/** Settings bottom sheet for a single routine (schedule, next run, instruction, pause/run/delete). */
function RoutineSettingsSheet({
  routine,
  now,
  offline,
  onClose,
}: {
  routine: Routine;
  now: number;
  offline: boolean;
  onClose: () => void;
}) {
  const theme = useTheme();
  const { client } = useQuokka();
  const [editingTime, setEditingTime] = useState(false);
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const scheduleLabel = formatRoutineSchedule(routine);
  const instructionText =
    routine.text?.trim() || (routine.kind === 'brief' ? t('routines.p5.briefAutoInstruction') : '');

  const sheetFooter = (
    <View style={{ gap: theme.space['2'] }}>
      {confirmDelete ? (
        <View
          style={{
            gap: theme.space['3'],
            padding: theme.space['3'],
            borderRadius: theme.radius.card,
            backgroundColor: theme.color['surface.sunken'],
          }}
        >
          <Text
            style={[
              textStyle(theme, 'secondary', 'regular'),
              { color: theme.color['text.secondary'] },
            ]}
          >
            {t('routines.deleteConfirmBody')}
          </Text>
          <View style={[styles.inlineRow, { gap: theme.space['2'] }]}>
            <Button
              variant="danger"
              disabled={busy}
              onPress={() => {
                if (!client) return;
                setBusy(true);
                void client.deleteRoutine(routine.id).then((res) => {
                  setBusy(false);
                  if (res.ok) onClose();
                  else setError(errorMessage(res));
                });
              }}
            >
              {t('routines.delete')}
            </Button>
            <Button variant="ghost" disabled={busy} onPress={() => setConfirmDelete(false)}>
              {t('common.cancel')}
            </Button>
          </View>
        </View>
      ) : (
        <View style={[styles.actionRow, { gap: theme.space['2'], paddingTop: theme.space['1'] }]}>
          {!offline && routine.kind !== 'reminder' && (
            <Button
              variant="secondary"
              disabled={busy}
              onPress={() => {
                if (!client) return;
                setBusy(true);
                void client.runRoutine(routine.id).then((res) => {
                  setBusy(false);
                  if (res.ok) onClose();
                  else setError(errorMessage(res));
                });
              }}
            >
              {t('routines.runNow')}
            </Button>
          )}
          {!offline && !isFinishedRoutine(routine, Date.now()) && (
            <Button
              variant="ghost"
              disabled={busy}
              onPress={() => {
                if (!client) return;
                setBusy(true);
                void client.updateRoutine(routine.id, { enabled: !routine.enabled }).then((res) => {
                  setBusy(false);
                  if (res.ok) onClose();
                  else setError(errorMessage(res));
                });
              }}
            >
              {routine.enabled ? t('routines.pause') : t('routines.resume')}
            </Button>
          )}
          <View style={styles.flex1} />
          <Button
            variant="danger"
            disabled={offline || busy}
            onPress={() => setConfirmDelete(true)}
          >
            {t('routines.delete')}
          </Button>
        </View>
      )}
      <Alert message={error} />
    </View>
  );

  return (
    <BottomSheet open onClose={onClose} title={routine.title} footer={sheetFooter}>
      <View style={{ gap: theme.space['3'] }}>
        <View style={{ gap: theme.space['1'] }}>
          <Text
            style={[textStyle(theme, 'caption', 'medium'), { color: theme.color['text.muted'] }]}
          >
            {t('routines.p5.fieldSchedule')}
          </Text>
          <View style={[styles.inlineRow, { gap: theme.space['3'] }]}>
            <Text
              style={[
                textStyle(theme, 'secondary', 'regular'),
                { color: theme.color['text.primary'] },
              ]}
            >
              {scheduleLabel}
            </Text>
            {routine.kind === 'brief' && routine.confirmed && !editingTime && (
              <Button variant="link" onPress={() => setEditingTime(true)}>
                {t('routines.changeTime')}
              </Button>
            )}
          </View>
        </View>

        {routine.kind === 'brief' && editingTime && (
          <BriefTimeEditor
            routine={routine}
            onError={setError}
            onDone={() => setEditingTime(false)}
          />
        )}

        <View style={{ gap: theme.space['1'] }}>
          <Text
            style={[textStyle(theme, 'caption', 'medium'), { color: theme.color['text.muted'] }]}
          >
            {t('routines.p5.fieldNext')}
          </Text>
          <Text
            style={[
              textStyle(theme, 'secondary', 'regular'),
              { color: theme.color['text.primary'] },
            ]}
          >
            {routine.nextRunAt ? dayAndTime(routine.nextRunAt, now) : t('routines.paused')}
          </Text>
        </View>

        {instructionText ? (
          <View style={{ gap: theme.space['1'] }}>
            <Text
              style={[textStyle(theme, 'caption', 'medium'), { color: theme.color['text.muted'] }]}
            >
              {t('routines.p5.fieldInstruction')}
            </Text>
            <Text
              selectable
              style={[
                textStyle(theme, 'secondary', 'regular'),
                { color: theme.color['text.secondary'] },
              ]}
            >
              {instructionText}
            </Text>
          </View>
        ) : null}

        {routine.kind === 'check' && (
          <View
            style={[
              styles.inlineRow,
              {
                justifyContent: 'space-between',
                gap: theme.space['3'],
                borderTopWidth: StyleSheet.hairlineWidth,
                borderTopColor: theme.color.line,
                paddingTop: theme.space['3'],
              },
            ]}
          >
            <View style={[styles.flex1, { gap: theme.space['1'] }]}>
              <Text
                style={[
                  textStyle(theme, 'secondary', 'medium'),
                  { color: theme.color['text.primary'] },
                ]}
              >
                {t('routines.quietWhenOk')}
              </Text>
              <Text
                style={[
                  textStyle(theme, 'caption', 'regular'),
                  { color: theme.color['text.muted'] },
                ]}
              >
                {t('routines.quietWhenOkHint')}
              </Text>
            </View>
            <Switch
              checked={routine.quietWhenOk === true}
              disabled={offline || busy}
              accessibilityLabel={t('routines.quietWhenOk')}
              onCheckedChange={(next) => {
                if (!client) return;
                setBusy(true);
                setError(undefined);
                void client.updateRoutine(routine.id, { quietWhenOk: next }).then((res) => {
                  setBusy(false);
                  if (!res.ok) setError(errorMessage(res));
                });
              }}
            />
          </View>
        )}
      </View>
    </BottomSheet>
  );
}

export default function RoutinesScreen() {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const isFocused = useIsFocused();
  const now = useNow(30_000);
  const { client, state, reconnect } = useQuokka();
  const { routines, connection } = state;
  const latestRunMs = useMemo(() => latestRoutineRunMs(routines), [routines]);

  useEffect(() => {
    if (!isFocused || routines === undefined) return;
    markMobileRoutinesSeen(latestRunMs);
  }, [isFocused, latestRunMs, routines]);
  const offline = connection !== 'live';
  const notSet = state.assistant !== undefined && state.assistant.runtime === undefined;
  const canChat = canAskAssistant(state.assistant);

  const [readMap, setReadMap] = useState<Record<string, string>>({});
  const [reportRoutine, setReportRoutine] = useState<Routine | null>(null);
  const [settingsRoutine, setSettingsRoutine] = useState<Routine | null>(null);
  const [runningId, setRunningId] = useState<string | null>(null);
  const [resumingId, setResumingId] = useState<string | null>(null);
  const [error, setError] = useState<string | undefined>();
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);

  const scrollRef = useRef<ComponentRef<typeof ScrollView>>(null);
  useTabScrollToTop(scrollRef);

  const activeReports = useMemo(() => {
    const items = (routines ?? []).filter(
      (r) => r.enabled && r.kind !== 'reminder' && !isFinishedRoutine(r, now),
    );
    const rank = (r: Routine): number => {
      const unread =
        r.hasUnreadRun !== false &&
        r.lastStatus === 'done' &&
        Boolean(r.lastRunAt) &&
        Boolean(r.lastResult?.trim()) &&
        !isQuietResult(r.lastResult) &&
        readMap[r.id] !== r.lastRunAt;
      if (unread) return 0;
      if (r.lastStatus === 'failed' || r.lastStatus === 'missed') return 1;
      if (r.lastStatus === 'done' && r.lastResult?.trim() && isQuietResult(r.lastResult)) return 2;
      if (r.lastStatus === 'done' && r.lastResult?.trim()) return 3;
      return 4;
    };
    return [...items].sort((a, b) => {
      const d = rank(a) - rank(b);
      if (d !== 0) return d;
      return (b.lastRunAt ?? b.createdAt).localeCompare(a.lastRunAt ?? a.createdAt);
    });
  }, [routines, readMap, now]);

  const reminders = useMemo(
    () =>
      (routines ?? []).filter(
        (r) => r.enabled && r.kind === 'reminder' && !isFinishedRoutine(r, now),
      ),
    [routines, now],
  );
  const finished = useMemo(
    () => (routines ?? []).filter((r) => isFinishedRoutine(r, now)),
    [routines, now],
  );
  const paused = useMemo(
    () => (routines ?? []).filter((r) => !r.enabled && !isFinishedRoutine(r, now)),
    [routines, now],
  );
  const subtitle = useMemo(
    () => (routines ? nextSummary(routines, now) : undefined),
    [routines, now],
  );

  const openReport = (routine: Routine) => {
    if (routine.lastRunAt) {
      setReadMap((prev) => ({ ...prev, [routine.id]: routine.lastRunAt! }));
    }
    setReportRoutine(routine);
  };

  const handleRunNow = (routine: Routine) => {
    if (!client || offline || runningId) return;
    setRunningId(routine.id);
    setError(undefined);
    void client.runRoutine(routine.id).then((res) => {
      setRunningId(null);
      setError(errorMessage(res));
    });
  };

  const handleResume = (routine: Routine) => {
    if (!client || offline || resumingId) return;
    setResumingId(routine.id);
    setError(undefined);
    void client.updateRoutine(routine.id, { enabled: true }).then((res) => {
      setResumingId(null);
      setError(errorMessage(res));
    });
  };

  const canSendComposer = draft.trim().length > 0 && !sending && !offline;

  const handleSendComposer = async () => {
    const trimmed = draft.trim();
    if (!trimmed || !client || sending || offline) return;
    if (!canChat) {
      router.push('/settings/assistant');
      return;
    }
    setSending(true);
    setError(undefined);
    const res = await client.sendMessage(trimmed);
    setSending(false);
    if (!res.ok) {
      setError(errorMessage(res));
      return;
    }
    setDraft('');
    router.push('/assistant');
  };

  return (
    <KeyboardAvoidingView
      style={[styles.flex1, { backgroundColor: theme.color['surface.grouped'] }]}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
    >
      <Stack.Screen
        options={{
          headerShown: true,
          title: '',
          headerStyle: { backgroundColor: theme.color['surface.grouped'] },
          headerShadowVisible: false,
          headerLeft: () => (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t('nav.backTo', { place: t('nav.today') })}
              onPress={() => {
                if (router.canGoBack()) router.back();
                else router.replace('/');
              }}
              style={[styles.iconButton, { width: theme.size.touch, height: theme.size.touch }]}
            >
              <CaretLeft size={24} color={theme.color['text.primary']} />
            </Pressable>
          ),
        }}
      />
      <ScrollView
        ref={scrollRef}
        style={styles.flex1}
        contentContainerStyle={{
          paddingHorizontal: theme.space['4'],
          paddingTop: theme.space['3'],
          paddingBottom: theme.space['6'],
          gap: theme.space['6'],
        }}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode={KEYBOARD_DISMISS_MODE}
        refreshControl={
          <RefreshControl
            refreshing={connection === 'connecting' && routines !== undefined}
            onRefresh={reconnect}
            tintColor={theme.color.accent}
          />
        }
      >
        {connection === 'reconnecting' && (
          <OfflineBanner
            message={t(routines === undefined ? 'needsYou.readOffline' : 'needsYou.offline')}
          />
        )}

        <View style={{ paddingHorizontal: theme.space['1'], gap: theme.space['2'] }}>
          <Text
            style={[
              textStyle(theme, 'display', 'semibold'),
              { color: theme.color['text.primary'] },
            ]}
          >
            {t('nav.routines')}
          </Text>
          {subtitle ? (
            <Text
              numberOfLines={1}
              style={[
                textStyle(theme, 'body', 'regular'),
                { color: theme.color['text.secondary'] },
              ]}
            >
              {subtitle}
            </Text>
          ) : null}
        </View>

        <Alert message={error} />

        {routines === undefined ? (
          <View
            style={{
              borderRadius: theme.radius.card,
              backgroundColor: theme.color['surface.card'],
              overflow: 'hidden',
            }}
          >
            <SkeletonRows />
          </View>
        ) : routines.length === 0 ? (
          <View
            style={{
              borderRadius: theme.radius.card,
              backgroundColor: theme.color['surface.card'],
              overflow: 'hidden',
            }}
          >
            <EmptyState icon={Repeat} title={t('routines.emptyTitle')}>
              <Text
                style={[
                  textStyle(theme, 'secondary', 'regular'),
                  styles.centerText,
                  { color: theme.color['text.secondary'] },
                ]}
              >
                {t(notSet ? 'routines.emptyNotSet' : 'routines.emptyBody')}
              </Text>
              {notSet && (
                <View style={styles.selfStart}>
                  <Button variant="secondary" onPress={() => router.push('/settings/assistant')}>
                    {t('assistant.openSettings')}
                  </Button>
                </View>
              )}
            </EmptyState>
          </View>
        ) : (
          <>
            {activeReports.length > 0 && (
              <View
                style={{
                  borderRadius: theme.radius.card,
                  backgroundColor: theme.color['surface.card'],
                  overflow: 'hidden',
                }}
              >
                {activeReports.map((routine, idx) => {
                  const failed = routine.lastStatus === 'failed';
                  const missed = routine.lastStatus === 'missed';
                  const when = routine.lastRunAt
                    ? dayAndTime(routine.lastRunAt, now)
                    : formatRoutineSchedule(routine);
                  const { headline, detail } = splitResult(routine.lastResult);
                  const hasDetail = Boolean(detail);
                  const quiet = !failed && !missed && isQuietResult(routine.lastResult);
                  const unread =
                    routine.hasUnreadRun !== false &&
                    routine.lastStatus === 'done' &&
                    Boolean(routine.lastRunAt) &&
                    Boolean(routine.lastResult?.trim()) &&
                    !quiet &&
                    readMap[routine.id] !== routine.lastRunAt;
                  const canOpen = Boolean(
                    routine.lastRunAt && routine.lastResult?.trim() && !failed && !missed,
                  );

                  return (
                    <View
                      key={routine.id}
                      style={{
                        borderTopWidth: idx > 0 ? StyleSheet.hairlineWidth : 0,
                        borderTopColor: theme.color.line,
                      }}
                    >
                      <View
                        style={[
                          styles.routineRow,
                          {
                            paddingVertical: theme.space['3'],
                            paddingLeft: theme.space['4'] + theme.space['1'],
                            paddingRight: theme.space['3'],
                            gap: theme.space['2'],
                          },
                        ]}
                      >
                        <Pressable
                          accessibilityRole="button"
                          onPress={() => {
                            if (canOpen) openReport(routine);
                            else setSettingsRoutine(routine);
                          }}
                          onLongPress={() => setSettingsRoutine(routine)}
                          style={[styles.flex1, { gap: theme.space['1'] }]}
                        >
                          <Text
                            numberOfLines={1}
                            style={[
                              textStyle(theme, 'secondary', 'regular'),
                              { color: theme.color['text.secondary'] },
                            ]}
                          >
                            {t('routines.p5.phoneMeta', { title: routine.title, when })}
                          </Text>
                          {failed ? (
                            <View style={[styles.inlineRow, { gap: theme.space['2'] }]}>
                              <XCircle size={16} color={theme.color['status.failed']} />
                              <Text
                                numberOfLines={2}
                                style={[
                                  textStyle(theme, 'body', 'regular'),
                                  styles.flex1,
                                  { color: theme.color['status.failed'] },
                                ]}
                              >
                                {t('routines.p5.failedPrefix', {
                                  reason: headline || t('routine.check.failed'),
                                })}
                              </Text>
                            </View>
                          ) : missed ? (
                            <View style={[styles.inlineRow, { gap: theme.space['2'] }]}>
                              <Clock size={16} color={theme.color['text.muted']} />
                              <Text
                                numberOfLines={2}
                                style={[
                                  textStyle(theme, 'body', 'regular'),
                                  styles.flex1,
                                  { color: theme.color['text.secondary'] },
                                ]}
                              >
                                {t('routines.p5.missedPrefix', {
                                  reason: headline || t('routines.p5.missedFallback'),
                                })}
                              </Text>
                            </View>
                          ) : (
                            <Text
                              numberOfLines={2}
                              style={[
                                textStyle(
                                  theme,
                                  'body',
                                  unread || hasDetail ? 'semibold' : 'regular',
                                ),
                                {
                                  color: headline
                                    ? theme.color['text.primary']
                                    : theme.color['text.muted'],
                                },
                              ]}
                            >
                              {headline || t('routines.p5.noRunsYet')}
                            </Text>
                          )}
                          {unread && (
                            <Text
                              style={[
                                textStyle(theme, 'secondary', 'medium'),
                                { color: theme.color.accent },
                              ]}
                            >
                              {t('routines.p5.newIssue')}
                            </Text>
                          )}
                          {routine.running && (
                            <View style={[styles.inlineRow, { gap: theme.space['2'] }]}>
                              <WorkingRing size={10} borderWidth={1.5} color={theme.color.accent} />
                              <Text
                                style={[
                                  textStyle(theme, 'caption', 'regular'),
                                  { color: theme.color.accent },
                                ]}
                              >
                                {t('routines.running')}
                              </Text>
                              <LiveElapsed since={routine.runningSince} prefix="· " />
                            </View>
                          )}
                        </Pressable>

                        {failed || missed ? (
                          !offline ? (
                            <Button
                              variant="secondary"
                              loading={runningId === routine.id || Boolean(routine.running)}
                              loadingLabel={t('routines.running')}
                              onPress={() => handleRunNow(routine)}
                            >
                              {t('routines.runNow')}
                            </Button>
                          ) : null
                        ) : hasDetail ? (
                          <CaretRight size={16} color={theme.color['text.muted']} />
                        ) : null}
                      </View>

                      {routine.kind === 'brief' && !routine.confirmed && (
                        <View
                          style={{
                            marginHorizontal: theme.space['4'],
                            marginBottom: theme.space['3'],
                            padding: theme.space['3'],
                            borderRadius: theme.radius.card,
                            backgroundColor: theme.color['status.needsYou.soft'],
                            gap: theme.space['3'],
                          }}
                        >
                          <Text
                            style={[
                              textStyle(theme, 'secondary', 'medium'),
                              { color: theme.color['text.primary'] },
                            ]}
                          >
                            {t('routines.confirmTitle')}
                          </Text>
                          <BriefTimeEditor routine={routine} confirmMode onError={setError} />
                        </View>
                      )}
                    </View>
                  );
                })}
              </View>
            )}

            {reminders.length > 0 && (
              <View style={{ gap: theme.space['3'] }}>
                <Text
                  style={[
                    textStyle(theme, 'heading', 'semibold'),
                    { color: theme.color['text.primary'], paddingHorizontal: theme.space['1'] },
                  ]}
                >
                  {t('routines.p5.sectionReminders')}
                </Text>
                <View
                  style={{
                    borderRadius: theme.radius.card,
                    backgroundColor: theme.color['surface.card'],
                    overflow: 'hidden',
                  }}
                >
                  {reminders.map((routine, idx) => (
                    <Pressable
                      key={routine.id}
                      accessibilityRole="button"
                      onPress={() => setSettingsRoutine(routine)}
                      style={[
                        styles.compactRow,
                        {
                          paddingVertical: theme.space['3'],
                          paddingHorizontal: theme.space['4'] + theme.space['1'],
                          gap: theme.space['3'],
                          borderTopWidth: idx > 0 ? StyleSheet.hairlineWidth : 0,
                          borderTopColor: theme.color.line,
                        },
                      ]}
                    >
                      <Text
                        numberOfLines={1}
                        style={[
                          textStyle(theme, 'body', 'regular'),
                          styles.flex1,
                          { color: theme.color['text.primary'] },
                        ]}
                      >
                        {routine.title}
                      </Text>
                      <Text
                        style={[
                          textStyle(theme, 'secondary', 'regular'),
                          { color: theme.color['text.secondary'], flexShrink: 0 },
                        ]}
                      >
                        {routine.nextRunAt
                          ? dayAndTime(routine.nextRunAt, now)
                          : formatRoutineSchedule(routine)}
                      </Text>
                    </Pressable>
                  ))}
                </View>
              </View>
            )}

            {paused.length > 0 && (
              <View style={{ gap: theme.space['3'] }}>
                <Text
                  style={[
                    textStyle(theme, 'heading', 'semibold'),
                    { color: theme.color['text.primary'], paddingHorizontal: theme.space['1'] },
                  ]}
                >
                  {t('routines.p5.sectionPaused')}
                </Text>
                <View
                  style={{
                    borderRadius: theme.radius.card,
                    backgroundColor: theme.color['surface.card'],
                    overflow: 'hidden',
                  }}
                >
                  {paused.map((routine, idx) => (
                    <View
                      key={routine.id}
                      style={[
                        styles.compactRow,
                        {
                          paddingVertical: theme.space['2'],
                          paddingLeft: theme.space['4'] + theme.space['1'],
                          paddingRight: theme.space['3'],
                          gap: theme.space['3'],
                          borderTopWidth: idx > 0 ? StyleSheet.hairlineWidth : 0,
                          borderTopColor: theme.color.line,
                        },
                      ]}
                    >
                      <Text
                        numberOfLines={1}
                        style={[
                          textStyle(theme, 'body', 'regular'),
                          styles.flex1,
                          { color: theme.color['text.secondary'] },
                        ]}
                      >
                        {routine.title}
                      </Text>
                      {!offline && (
                        <Button
                          variant="secondary"
                          loading={resumingId === routine.id}
                          loadingLabel={t('common.processing')}
                          onPress={() => handleResume(routine)}
                        >
                          {t('routines.resume')}
                        </Button>
                      )}
                    </View>
                  ))}
                </View>
              </View>
            )}

            {/* One-offs whose time has passed: over, not paused. The row opens its details, with delete. */}
            {finished.length > 0 && (
              <View style={{ gap: theme.space['3'] }}>
                <Text
                  style={[
                    textStyle(theme, 'heading', 'semibold'),
                    { color: theme.color['text.primary'], paddingHorizontal: theme.space['1'] },
                  ]}
                >
                  {t('routines.finished.section')}
                </Text>
                <View
                  style={{
                    borderRadius: theme.radius.card,
                    backgroundColor: theme.color['surface.card'],
                    overflow: 'hidden',
                  }}
                >
                  {finished.map((routine, idx) => (
                    <Pressable
                      key={routine.id}
                      accessibilityRole="button"
                      onPress={() => setSettingsRoutine(routine)}
                      style={[
                        styles.compactRow,
                        {
                          paddingVertical: theme.space['3'],
                          paddingHorizontal: theme.space['4'] + theme.space['1'],
                          gap: theme.space['3'],
                          borderTopWidth: idx > 0 ? StyleSheet.hairlineWidth : 0,
                          borderTopColor: theme.color.line,
                        },
                      ]}
                    >
                      <Text
                        numberOfLines={1}
                        style={[
                          textStyle(theme, 'body', 'regular'),
                          styles.flex1,
                          { color: theme.color['text.secondary'] },
                        ]}
                      >
                        {routine.title}
                      </Text>
                      <Text
                        style={[
                          textStyle(theme, 'secondary', 'regular'),
                          { color: theme.color['text.muted'], flexShrink: 0 },
                        ]}
                      >
                        {finishedRoutineLabel(routine)}
                      </Text>
                    </Pressable>
                  ))}
                </View>
              </View>
            )}
          </>
        )}
      </ScrollView>

      {/* Bottom routines composer */}
      <View
        style={{
          paddingHorizontal: theme.space['4'],
          paddingTop: theme.space['2'],
          paddingBottom: bottomBarPadding(insets.bottom),
        }}
      >
        <View
          style={[
            styles.inlineRow,
            {
              minHeight: 52,
              padding: theme.space['1'],
              borderRadius: theme.radius.card,
              backgroundColor: theme.color['surface.card'],
            },
          ]}
        >
          <TextInput
            value={draft}
            onChangeText={setDraft}
            editable={!sending && !offline}
            placeholder={t('routines.p5.composerPlaceholder')}
            placeholderTextColor={theme.color['text.muted']}
            returnKeyType="send"
            onSubmitEditing={() => void handleSendComposer()}
            style={[
              textStyle(theme, 'body', 'regular'),
              styles.flex1,
              {
                minHeight: theme.size.touch,
                paddingHorizontal: theme.space['4'],
                color: theme.color['text.primary'],
              },
            ]}
          />
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t('routines.p5.composerSend')}
            disabled={!canSendComposer}
            onPress={() => void handleSendComposer()}
            style={[
              styles.iconButton,
              {
                width: theme.size.touch,
                height: theme.size.touch,
                borderRadius: theme.radius.full,
                backgroundColor: canSendComposer
                  ? theme.color.accent
                  : theme.color['surface.sunken'],
              },
            ]}
          >
            {sending ? (
              <WorkingRing size={14} borderWidth={2} color={theme.color.accent} />
            ) : (
              <ArrowUp
                size={20}
                color={canSendComposer ? theme.color['accent.on'] : theme.color['text.muted']}
              />
            )}
          </Pressable>
        </View>
      </View>

      {reportRoutine && (
        <PhoneReportModal
          routine={routines?.find((r) => r.id === reportRoutine.id) ?? reportRoutine}
          now={now}
          onClose={() => setReportRoutine(null)}
          onOpenSettings={() => {
            const target = routines?.find((r) => r.id === reportRoutine.id) ?? reportRoutine;
            setReportRoutine(null);
            setSettingsRoutine(target);
          }}
        />
      )}

      {settingsRoutine && (
        <RoutineSettingsSheet
          routine={routines?.find((r) => r.id === settingsRoutine.id) ?? settingsRoutine}
          now={now}
          offline={offline}
          onClose={() => setSettingsRoutine(null)}
        />
      )}
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  flex1: {
    flex: 1,
  },
  selfStart: {
    alignSelf: 'flex-start',
  },
  centerText: {
    textAlign: 'center',
  },
  inlineRow: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  reportHeader: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  routineRow: {
    minHeight: 72,
    flexDirection: 'row',
    alignItems: 'center',
  },
  compactRow: {
    minHeight: 60,
    flexDirection: 'row',
    alignItems: 'center',
  },
  actionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
  },
  iconButton: {
    alignItems: 'center',
    justifyContent: 'center',
  },
});
