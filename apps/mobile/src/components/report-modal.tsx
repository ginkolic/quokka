// A routine report on the phone (PRODUCT 3.3, DESIGN 2): the conclusion first, past runs to switch
// between, and a composer whose message is about the report.
import {
  canAskAssistant,
  chatAboutRef,
  dayAndTime,
  parseReportRef,
  reportAbout,
  reportRefId,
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
import { useRouter } from 'expo-router';
import { ArrowUp, CaretLeft, Check, SlidersHorizontal, X, XCircle } from 'phosphor-react-native';
import { useCallback, useEffect, useMemo, useRef, useState, type ComponentRef } from 'react';
import {
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { distanceFromBottom } from '../lib/chat-scroll.ts';
import { useQuokka } from '../state/quokka.tsx';
import { textStyle, useTheme } from '../theme/index.tsx';
import { ConversationLiveIndicator } from './chat-activity.tsx';
import { Markdown } from './markdown.tsx';
import {
  Alert,
  bottomBarPadding,
  Button,
  FullscreenModal,
  KEYBOARD_DISMISS_MODE,
  ScrollToBottomButton,
  SegmentedControl,
  shouldAnimateScroll,
  SkeletonRows,
  StreamingCaret,
  usePrefersReducedMotion,
  WorkingRing,
  type SegmentedOption,
} from './ui.tsx';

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

export const errorMessage = (res: ApiResult) =>
  res.ok
    ? undefined
    : res.status === 0
      ? t('needsYou.actOffline')
      : (res.message ?? t('routines.failed'));

/** Strip trailing Chinese period ("。") on single-line titles/conclusions; keep body paragraphs intact. */
export function stripTrailingPeriod(text: string): string {
  return text.trim().replace(/\u3002+$/u, '');
}

export function splitResult(raw: string | undefined): {
  headline: string;
  detail: string | undefined;
} {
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
  runId?: string,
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
      ((msg.about?.kind === 'report' &&
        (runId
          ? msg.about.id === reportRefId(routine.id, runId)
          : parseReportRef(msg.about.id).routineId === routine.id)) ||
        msg.routineId === routine.id ||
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

/**
 * A routine report full screen, opened from the left desk, the routine list or a message about it.
 * What is written here is about the report and shows in the conversation only once sent.
 */
export function PhoneReportModal({
  routine,
  runId,
  now,
  onClose,
  onOpenSettings,
  onNavigateAway,
}: {
  routine: Routine;
  /** The run to show; the newest one without it. */
  runId?: string;
  now: number;
  onClose: () => void;
  onOpenSettings?: () => void;
  onNavigateAway?: () => void;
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
      if (!active) return;
      const runs = res.ok ? res.value.runs : [];
      if (!runId || runs.some((run) => run.id === runId)) {
        setFetchedSummaries(runs);
        return;
      }
      // An earlier run than the latest few, such as one a message refers to.
      void client.routineRun(routine.id, runId).then((found) => {
        if (!active) return;
        if (found.ok) setRunDetailsById((prev) => ({ ...prev, [runId]: found.value }));
        setFetchedSummaries(found.ok ? [...runs, found.value] : runs);
      });
    });
    return () => {
      active = false;
    };
  }, [client, routine.id, routine.lastRunId, routine.lastRunAt, runId]);

  const runs = useMemo(() => {
    if (fetchedSummaries && fetchedSummaries.length > 0) {
      return [...fetchedSummaries]
        .map((summary) => toMobileReportRun(summary, runDetailsById[summary.id]))
        .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
    }
    // Asked for one run, showing another until it arrives would mislead.
    return runId && fetchedSummaries === undefined ? [] : extractRuns(routine);
  }, [fetchedSummaries, runDetailsById, routine, runId]);

  const [selectedRunId, setSelectedRunId] = useState<string>(
    () => runId ?? runs.at(-1)?.id ?? 'latest',
  );
  const [quoting, setQuoting] = useState(true);
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | undefined>();
  const [runningNow, setRunningNow] = useState(false);

  useEffect(() => {
    if (runs.length === 0) return;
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
    () => extractReportMessages(state.assistant?.messages, routine, activeRun?.id),
    [state.assistant?.messages, routine, activeRun?.id],
  );

  const offline = state.connection !== 'live';
  const canChat = canAskAssistant(state.assistant);
  const activeWhen = activeRun?.at ? dayAndTime(activeRun.at, now) : undefined;
  const { headline, detail } = splitResult(activeRun?.result);
  const longHeadline = headline.length > 100;
  const reportBody = longHeadline ? activeRun?.result?.trim() || detail : detail;
  const failed = activeRun?.status === 'failed';
  // The reason stands right below in red, so the heading does not repeat it.
  const displayHeadline = failed
    ? t('routines.p5.failedHeadline')
    : longHeadline
      ? routine.title
      : headline || routine.title;
  const quoteLabel = activeWhen
    ? t('routines.p5.reportAbout', { title: routine.title, when: activeWhen })
    : t('routines.p5.reportAboutSimple', { title: routine.title });

  const canSend = draft.trim().length > 0 && !sending && !offline;

  const handleSend = async () => {
    const trimmed = draft.trim();
    if (!trimmed || !client || sending || offline) return;
    if (!canChat) {
      onClose();
      onNavigateAway?.();
      router.push({ pathname: '/settings/assistant', params: { from: 'routines' } });
      return;
    }
    setSending(true);
    setSendError(undefined);
    const about =
      quoting && activeRun?.persisted
        ? reportAbout(routine, activeRun.id, activeRun.at)
        : undefined;
    const res = await client.sendMessage(
      trimmed,
      about ? { about: chatAboutRef(about) } : undefined,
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
            {onOpenSettings && (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t('routines.p5.settingsLabel', { title: routine.title })}
                onPress={onOpenSettings}
                style={[styles.iconButton, { width: theme.size.touch, height: theme.size.touch }]}
              >
                <SlidersHorizontal size={20} color={theme.color['text.secondary']} />
              </Pressable>
            )}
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
        <View style={styles.flex1}>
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

            {!activeRun && fetchedSummaries === undefined ? (
              <SkeletonRows count={3} />
            ) : !activeRun ? (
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
                    {activeRun.result}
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

          <ScrollToBottomButton
            visible={reportAway && (messages.length > 0 || reportReplying)}
            onPress={() =>
              reportScrollRef.current?.scrollToEnd({
                animated: shouldAnimateScroll(true, reducedMotion),
              })
            }
          />
        </View>

        {/* Bottom report composer */}
        <View
          style={{
            paddingHorizontal: theme.space['4'],
            paddingTop: theme.space['2'],
            paddingBottom: bottomBarPadding(insets.bottom),
            gap: theme.space['2'],
          }}
        >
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

const styles = StyleSheet.create({
  flex1: {
    flex: 1,
  },
  selfStart: {
    alignSelf: 'flex-start',
  },
  inlineRow: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  reportHeader: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  iconButton: {
    alignItems: 'center',
    justifyContent: 'center',
  },
});
