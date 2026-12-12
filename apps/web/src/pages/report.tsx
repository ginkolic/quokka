// Routine report page (/routines/:id/runs/:runId) (Today redesign §5.7, Report.dc.html,
// PhonePage.dc.html report): headline first ("先看结论"), full Markdown/table detail below,
// past-run SegmentedControl backed by GET /routines/{id}/runs (#110), marks each opened issue read
// via POST /routines/{id}/runs/{runId}/read, in-page conversation, and sticky "就着它聊" composer.
import {
  canAskAssistant,
  markRoutineRunRead,
  resolveLiveReplyPhase,
  routinePreview,
  routineRun,
  routineRuns,
  runRoutine,
  sendMessage,
  type NeedsYouState,
} from '@quokka/client-core';
import type {
  ChatMessage,
  Routine,
  RoutineRun as ProtocolRoutineRun,
  RoutineRunSummary,
} from '@quokka/protocol';
import { t } from '@quokka/strings';
import { ArrowUp, Check, FileText, X, XCircle } from '@phosphor-icons/react';
import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type FormEvent,
  type KeyboardEvent,
} from 'react';
import { ConversationLiveIndicator } from '../components/chat-activity.tsx';
import { EmptyState, SignedOut, SkeletonRows } from '../components/parts.tsx';
import { RichText } from '../components/rich-text.tsx';
import {
  Alert,
  BackLink,
  Button,
  cardClass,
  CollapsibleText,
  LiveElapsed,
  OfflineBanner,
  ScrollToBottomButton,
  SegmentedControl,
  StreamingCaret,
  useScrollAway,
  WorkingRing,
  type SegmentedOption,
} from '../components/ui.tsx';
import { useShell } from '../lib/shell-context.ts';
import {
  backLinkTarget,
  navigateTo,
  onLinkClick,
  openedFrom,
  PATHS,
  routeOf,
  routineReportPath,
  type PagePlace,
} from '../lib/router.ts';
import { dayAndTime } from '../lib/time.ts';
import { useNow } from '../lib/use-now.ts';

/** Display model for one routine run on the report page (from #110 runs API or lastResult fallback). */
export interface RoutineRun {
  id: string;
  at: string;
  status: 'done' | 'failed' | 'missed';
  result: string;
  /** Optional short tab label override (otherwise derived from `at`). */
  label?: string;
  /** True when backed by a recorded daemon run id from GET /routines/{id}/runs (#110). */
  persisted?: boolean;
  unread?: boolean;
}

/** Convert a #110 protocol `RoutineRunSummary` (and optional full `RoutineRun`) into a report run. */
export function toReportRun(summary: RoutineRunSummary, detail?: ProtocolRoutineRun): RoutineRun {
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

const READ_STORAGE_KEY = 'quokka.routine-read.v1';

type ReadMap = Readonly<Record<string, string>>;

let readMapState: ReadMap = loadReadMap();
const readListeners = new Set<() => void>();

function loadReadMap(): ReadMap {
  if (typeof window === 'undefined') return {};
  try {
    const raw = window.localStorage.getItem(READ_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'string' && v) out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

function saveReadMap(next: ReadMap): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(READ_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Non-fatal in private mode or full storage.
  }
}

function notifyReadListeners(): void {
  for (const listener of readListeners) listener();
}

const subscribeReadMap = (listener: () => void) => {
  readListeners.add(listener);
  return () => {
    readListeners.delete(listener);
  };
};

/** Mark a routine's issue (by its run timestamp) as read on this device. */
export function markRoutineRead(routineId: string, runAt: string): void {
  if (!routineId || !runAt) return;
  if (readMapState[routineId] === runAt) return;
  readMapState = { ...readMapState, [routineId]: runAt };
  saveReadMap(readMapState);
  notifyReadListeners();
}

/** Read current per-device read map (for tests and non-React callers). */
export function getRoutineReadMap(): ReadMap {
  return readMapState;
}

/** Reset per-device read state (used by unit tests). */
export function resetRoutineReadState(): void {
  readMapState = {};
  saveReadMap(readMapState);
  notifyReadListeners();
}

/** Subscribe to per-device routine read state (SSR-safe with getServerSnapshot). */
export function useRoutineReadMap(): ReadMap {
  return useSyncExternalStore(
    subscribeReadMap,
    () => readMapState,
    () => readMapState,
  );
}

/** Format a routine's schedule cleanly, turning clean hour/day multiples like 480m into "每 8 小时". */
export function formatRoutineSchedule(routine: Pick<Routine, 'schedule' | 'when'>): string {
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

/** Whether a routine result is a quiet "no change" outcome rather than a highlight report. */
export function isQuietRoutineResult(raw: string | undefined): boolean {
  if (!raw) return false;
  const plain = (routinePreview(raw) ?? raw).trim().replace(/[\u3002.\uff01!]+$/u, '');
  if (!plain) return false;
  return plain === t('routines.p5.quietMatch') || plain === t('routine.brief.quiet');
}

/** Whether a routine has an unread new issue ("新一期"). */
export function isRoutineUnread(routine: Routine, readMap: ReadMap): boolean {
  if (!routine.enabled || routine.kind === 'reminder') return false;
  if (routine.hasUnreadRun === false) return false;
  if (routine.lastStatus !== 'done' || !routine.lastRunAt || !routine.lastResult?.trim()) {
    return false;
  }
  if (isQuietRoutineResult(routine.lastResult)) return false;
  return readMap[routine.id] !== routine.lastRunAt;
}

/** Strip trailing Chinese period ("。") on single-line titles/conclusions; keep body paragraphs intact. */
export function stripTrailingPeriod(text: string): string {
  return text.trim().replace(/\u3002+$/u, '');
}

const MARKDOWN_TABLE_LINE = /^\|/;
const MARKDOWN_RULE_LINE = /^(?:[-*_]\s*){3,}$/;

/**
 * Extract a clean single-line preview from a report's detail Markdown for list rows,
 * skipping table lines/rules and stripping any trailing Chinese period ("。").
 */
export function reportDetailPreview(detail: string | undefined): string | undefined {
  if (!detail) return undefined;
  for (const rawLine of detail.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (MARKDOWN_TABLE_LINE.test(trimmed) || MARKDOWN_RULE_LINE.test(trimmed)) continue;
    // A section heading means the body has no summary paragraph; show no preview line.
    if (trimmed.startsWith('#')) return undefined;
    const cleaned = routinePreview(trimmed);
    if (cleaned) return stripTrailingPeriod(cleaned);
  }
  return undefined;
}

/**
 * Split a routine result into a headline ("先看结论") and optional detail body ("再看细节").
 * Multi-line Markdown keeps the first non-empty line as headline (without trailing "。")
 * and everything after as untouched detail paragraphs/tables.
 */
export function splitReportResult(raw: string | undefined): {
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

/** Extract ordered runs (oldest -> newest) for a routine; falls back to single `lastResult` before issue 110. */
export function extractRoutineRuns(
  routine: Routine,
  providedRuns?: readonly RoutineRun[],
): RoutineRun[] {
  const daemonRuns = (routine as Routine & { runs?: readonly RoutineRun[] }).runs;
  const source =
    providedRuns && providedRuns.length > 0
      ? providedRuns
      : daemonRuns && daemonRuns.length > 0
        ? daemonRuns
        : undefined;
  if (source) {
    return [...source]
      .filter((r) => Boolean(r && typeof r.id === 'string' && typeof r.at === 'string'))
      .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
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

/** Resolve which run in `runs` corresponds to the URL `runId` (defaults to latest run). */
export function resolveActiveRun(
  runs: readonly RoutineRun[],
  runId: string,
): RoutineRun | undefined {
  if (runs.length === 0) return undefined;
  if (!runId || runId === 'latest') return runs.at(-1);
  return runs.find((run) => run.id === runId || run.at === runId) ?? runs.at(-1);
}

/** Extract conversation messages tied to this routine report so "就这一期的对话" renders inline. */
export function extractReportMessages(
  messages: readonly ChatMessage[] | undefined,
  routine: Routine,
): ChatMessage[] {
  if (!messages || messages.length === 0) return [];
  const prefixToken = routine.title;
  const quoteMarker = t('routines.p5.reportQuotePrefixSimple', { title: prefixToken }).slice(0, -1);
  const out: ChatMessage[] = [];
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]!;
    const aboutRoutine =
      msg.role === 'user' &&
      (msg.routineId === routine.id ||
        msg.about?.id === routine.id ||
        (msg.about?.kind === 'message' && msg.about.title.includes(prefixToken)) ||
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

export interface ReportPageProps {
  routineId: string;
  runId: string;
  state: NeedsYouState;
  /** Explicit origin override for BackLink (defaults to browser history origin or 'routines'). */
  from?: PagePlace | undefined;
  /** Optional past-runs fixture (ready for daemon issue 110; hidden when <= 1 run). */
  runs?: readonly RoutineRun[] | undefined;
}

export function ReportPage({
  routineId,
  runId,
  state,
  from: fromProp,
  runs: runsProp,
}: ReportPageProps) {
  const now = useNow(30_000);
  const [browserFrom, setBrowserFrom] = useState<PagePlace | undefined>(() =>
    typeof window !== 'undefined' ? openedFrom() : undefined,
  );
  const [quoting, setQuoting] = useState(true);
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | undefined>();
  const [runningNow, setRunningNow] = useState(false);
  const [runError, setRunError] = useState<string | undefined>();
  const [fetchedSummaries, setFetchedSummaries] = useState<RoutineRunSummary[] | undefined>();
  const [runDetailsById, setRunDetailsById] = useState<Record<string, ProtocolRoutineRun>>({});
  const markedReadRef = useRef<Set<string>>(new Set());
  const composerId = useId();

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const sync = () => setBrowserFrom(openedFrom());
    sync();
    window.addEventListener('popstate', sync);
    return () => window.removeEventListener('popstate', sync);
  }, [routineId, runId]);

  useEffect(() => {
    setQuoting(true);
    setSendError(undefined);
    setRunError(undefined);
  }, [routineId, runId]);

  const routine = useMemo(
    () => state.routines?.find((r) => r.id === routineId),
    [state.routines, routineId],
  );

  // Load past runs from GET /routines/{id}/runs (#110) unless a test fixture was passed via props.
  useEffect(() => {
    if (runsProp !== undefined || !routine || state.connection === 'signedOut') return;
    let active = true;
    void routineRuns(routine.id, { limit: 5 }).then((res) => {
      if (!active || !res.ok) return;
      setFetchedSummaries(res.value.runs);
    });
    return () => {
      active = false;
    };
  }, [runsProp, routine?.id, routine?.lastRunId, routine?.lastRunAt, state.connection]);

  const loadedRuns = useMemo<RoutineRun[] | undefined>(() => {
    if (runsProp !== undefined) return undefined;
    if (!fetchedSummaries || fetchedSummaries.length === 0) return undefined;
    return fetchedSummaries.map((summary) => toReportRun(summary, runDetailsById[summary.id]));
  }, [runsProp, fetchedSummaries, runDetailsById]);

  const runs = useMemo(
    () => (routine ? extractRoutineRuns(routine, runsProp ?? loadedRuns) : []),
    [routine, runsProp, loadedRuns],
  );
  const activeRun = useMemo(() => resolveActiveRun(runs, runId), [runs, runId]);

  // Fetch full Markdown content for the active recorded run via GET /routines/{id}/runs/{runId}.
  const [loadingRunId, setLoadingRunId] = useState<string | undefined>();
  useEffect(() => {
    if (
      runsProp !== undefined ||
      !routine ||
      !activeRun?.persisted ||
      runDetailsById[activeRun.id] ||
      state.connection === 'signedOut'
    ) {
      setLoadingRunId(undefined);
      return;
    }
    let active = true;
    const targetId = activeRun.id;
    setLoadingRunId(targetId);
    void routineRun(routine.id, targetId).then((res) => {
      if (!active) return;
      setLoadingRunId((cur) => (cur === targetId ? undefined : cur));
      if (!res.ok) return;
      setRunDetailsById((prev) => ({ ...prev, [targetId]: res.value }));
    });
    return () => {
      active = false;
    };
  }, [
    runsProp,
    routine?.id,
    activeRun?.id,
    activeRun?.persisted,
    runDetailsById,
    state.connection,
  ]);

  // Mark the opened issue read locally and on the daemon (POST /routines/{id}/runs/{runId}/read).
  useEffect(() => {
    if (!routine || !activeRun) return;
    if (activeRun.at) markRoutineRead(routine.id, activeRun.at);
    if (runsProp !== undefined || state.connection === 'signedOut') return;
    const daemonRunId = activeRun.persisted ? activeRun.id : routine.lastRunId;
    if (!daemonRunId) return;
    const key = `${routine.id}:${daemonRunId}`;
    if (markedReadRef.current.has(key)) return;
    markedReadRef.current.add(key);
    void markRoutineRunRead(routine.id, daemonRunId).then((res) => {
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
  }, [routine, activeRun, runsProp, state.connection]);

  const pastRunOptions = useMemo<readonly SegmentedOption<string>[]>(
    () =>
      runs.map((run) => {
        const d = new Date(run.at);
        const pad = (n: number) => String(n).padStart(2, '0');
        const consistentDate = Number.isNaN(d.getTime())
          ? dayAndTime(run.at, now)
          : `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
        return {
          value: run.id,
          label: run.label ?? consistentDate,
        };
      }),
    [runs, now],
  );

  const reportMessages = useMemo(
    () => (routine ? extractReportMessages(state.assistant?.messages, routine) : []),
    [state.assistant?.messages, routine],
  );

  const route = routeOf(routineReportPath(routineId, runId), fromProp ?? browserFrom);
  const effectiveBack = fromProp ?? backLinkTarget(route);
  const hasHistory = Boolean(fromProp ?? route.from);

  // Every hook runs before the early returns below, so each render calls the same hooks.
  const reportReplying = Boolean(
    state.assistant?.replying &&
    reportMessages.length > 0 &&
    reportMessages.at(-1)?.role === 'user',
  );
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
  const livePhase = useMemo(
    () => resolveLiveReplyPhase(reportReplying ? (state.assistant?.draftActivity ?? []) : []),
    [reportReplying, state.assistant?.draftActivity],
  );
  const liveDraft = reportReplying ? (state.assistant?.draft ?? '') : '';
  const { scrollRef } = useShell();
  const { away: scrollAway, scrollToBottom } = useScrollAway(scrollRef, {
    enabled: reportMessages.length > 0 || reportReplying,
    resetKey: `${routineId}:${runId ?? ''}`,
    contentKey: `${reportMessages.length}:${liveDraft.length}`,
  });

  if (state.connection === 'signedOut') return <SignedOut />;

  if (state.routines === undefined) {
    return (
      <div aria-busy className={`${cardClass} overflow-hidden`}>
        <SkeletonRows count={3} />
      </div>
    );
  }

  if (!routine) {
    return (
      <div className="-mx-4 -mt-4 -mb-[calc(env(safe-area-inset-bottom)+24px)] flex min-h-0 min-w-0 flex-1 flex-col gap-4 bg-surface-grouped px-4 pt-3 pb-[calc(env(safe-area-inset-bottom)+24px)] tablet:mx-0 tablet:mt-0 tablet:mb-0 tablet:bg-transparent tablet:p-0">
        <BackLink
          from={effectiveBack ?? 'routines'}
          hasHistory={hasHistory}
          className="[&>span]:hidden tablet:[&>span]:inline"
        />
        <section className="overflow-hidden rounded-card bg-surface-card tablet:border tablet:border-line">
          <EmptyState icon={FileText} title={t('routines.p5.reportMissing')} />
        </section>
      </div>
    );
  }

  const offline = state.connection !== 'live';
  const showPastRuns = runs.length > 1;
  const activeWhen = activeRun?.at ? dayAndTime(activeRun.at, now) : undefined;
  const { headline, detail } = splitReportResult(activeRun?.result);
  const failed = activeRun?.status === 'failed';
  const missed = activeRun?.status === 'missed';
  const headlineTooLong = !failed && !missed && headline.length > 100;
  const displayHeadline = headlineTooLong ? routine.title : headline || routine.title;
  const displayDetail = headlineTooLong ? activeRun?.result : detail;
  const canChat = canAskAssistant(state.assistant);
  const quoteLabel = activeWhen
    ? t('routines.p5.reportAbout', { title: routine.title, when: activeWhen })
    : t('routines.p5.reportAboutSimple', { title: routine.title });

  const latestRoutineMsg = state.assistant?.messages
    .slice()
    .reverse()
    .find((m) => m.routineId === routine.id);

  const handleSend = async () => {
    const trimmed = draft.trim();
    if (!trimmed || sending || offline) return;
    if (!canChat) {
      navigateTo(PATHS.chat, 'routines');
      return;
    }
    setSending(true);
    setSendError(undefined);
    const bodyText = quoting
      ? `${
          activeWhen
            ? t('routines.p5.reportQuotePrefix', { title: routine.title, when: activeWhen })
            : t('routines.p5.reportQuotePrefixSimple', { title: routine.title })
        }${trimmed}`
      : trimmed;
    const options =
      quoting && latestRoutineMsg ? { about: { messageId: latestRoutineMsg.id } } : undefined;
    const res = await sendMessage(bodyText, options);
    setSending(false);
    if (!res.ok) {
      setSendError(
        res.status === 0 ? t('needsYou.actOffline') : (res.message ?? t('routines.failed')),
      );
      return;
    }
    setDraft('');
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void handleSend();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      void handleSend();
    }
  };

  const handleRunNow = () => {
    setRunningNow(true);
    setRunError(undefined);
    void runRoutine(routine.id).then((res) => {
      setRunningNow(false);
      if (!res.ok) {
        setRunError(
          res.status === 0 ? t('needsYou.actOffline') : (res.message ?? t('routines.failed')),
        );
      }
    });
  };

  const canSubmit = draft.trim().length > 0 && !sending && !offline;
  const isRoutineRunning = Boolean(routine.running) || runningNow;
  const loadingBody = Boolean(activeRun?.persisted && loadingRunId === activeRun.id);

  return (
    <div className="-mx-4 -mt-4 -mb-[calc(env(safe-area-inset-bottom)+24px)] flex min-h-0 min-w-0 flex-1 flex-col gap-6 bg-surface-grouped px-4 pt-3 pb-[calc(env(safe-area-inset-bottom)+24px)] tablet:mx-0 tablet:mt-0 tablet:mb-0 tablet:bg-transparent tablet:p-0">
      <div className="flex min-w-0 flex-1 flex-col gap-6">
        {state.connection === 'reconnecting' && <OfflineBanner message={t('needsYou.offline')} />}

        {/* Top bar: origin BackLink on left, past-runs SegmentedControl on right (hidden until issue 110 has >1 runs) */}
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <BackLink
            from={effectiveBack ?? 'routines'}
            hasHistory={hasHistory}
            className="[&>span]:hidden tablet:[&>span]:inline"
          />
          <span className="flex-1" />
          {showPastRuns && activeRun && (
            <SegmentedControl
              aria-label={t('routines.p5.pastRuns')}
              options={pastRunOptions}
              value={activeRun.id}
              onChange={(nextRunId) => {
                navigateTo(routineReportPath(routine.id, nextRunId), effectiveBack ?? 'routines');
              }}
            />
          )}
        </div>

        {/* Report header: routine title + headline (BackLink already links to Routines) */}
        <header className="flex min-w-0 flex-col gap-1 px-1 tablet:px-0">
          <p className="max-w-full text-secondary [overflow-wrap:anywhere] text-text-secondary">
            {activeWhen && !showPastRuns ? `${routine.title} · ${activeWhen}` : routine.title}
          </p>
          <h1 className="max-w-full text-display font-semibold [overflow-wrap:anywhere] text-text-primary">
            {displayHeadline}
          </h1>
          {routine.running && (
            <p
              role="status"
              className="mt-1 inline-flex items-center gap-2 text-secondary text-accent"
            >
              <WorkingRing size="sm" tone="accent" />
              <span>{t('routines.running')}</span>
              <LiveElapsed since={routine.runningSince} prefix="· " />
            </p>
          )}
        </header>

        {/* Report body */}
        {!activeRun ? (
          <p className="px-1 text-body text-text-secondary tablet:px-0">
            {t('routines.p5.reportNoResult')}
          </p>
        ) : failed ? (
          <section
            aria-label={t('routines.p5.reportDetailTitle')}
            className="flex min-w-0 flex-col gap-4 rounded-card bg-surface-card p-4 tablet:rounded-none tablet:bg-transparent tablet:p-0"
          >
            <div className="flex flex-wrap items-start gap-3">
              <span className="inline-flex min-w-0 flex-1 items-start gap-2 text-body text-status-failed">
                <XCircle aria-hidden size={16} className="mt-1 shrink-0" />
                <span className="max-h-60 min-w-0 flex-1 overflow-y-auto whitespace-pre-wrap [overflow-wrap:anywhere]">
                  {t('routines.p5.failedPrefix', { reason: activeRun.result })}
                </span>
              </span>
              {!offline && (
                <Button
                  variant="secondary"
                  loading={isRoutineRunning}
                  loadingLabel={t('routines.running')}
                  onClick={handleRunNow}
                  className="rounded-full tablet:rounded-button"
                >
                  {t('routines.runNow')}
                </Button>
              )}
            </div>
            <Alert message={runError} />
          </section>
        ) : missed ? (
          <section
            aria-label={t('routines.p5.reportDetailTitle')}
            className="flex min-w-0 flex-col gap-4 rounded-card bg-surface-card p-4 tablet:rounded-none tablet:bg-transparent tablet:p-0"
          >
            <div className="flex flex-wrap items-center gap-3">
              <p className="min-w-0 flex-1 text-body text-text-secondary">
                {t('routines.p5.missedExplain')}
              </p>
              {!offline && (
                <Button
                  variant="secondary"
                  loading={isRoutineRunning}
                  loadingLabel={t('routines.running')}
                  onClick={handleRunNow}
                  className="rounded-full tablet:rounded-button"
                >
                  {t('routines.runNow')}
                </Button>
              )}
            </div>
            <Alert message={runError} />
          </section>
        ) : displayDetail || loadingBody ? (
          <section
            aria-label={t('routines.p5.reportDetailTitle')}
            className="flex min-w-0 max-w-full flex-col gap-3 text-body text-text-primary"
          >
            {loadingBody && (
              <p
                role="status"
                className="inline-flex items-center gap-2 text-secondary text-text-muted"
              >
                <WorkingRing size="xs" tone="accent" />
                {t('routines.loadingRun')}
              </p>
            )}
            {displayDetail && <RichText>{displayDetail}</RichText>}
          </section>
        ) : null}

        {/* In-page conversation about this issue */}
        {(reportMessages.length > 0 || reportReplying) && (
          <section
            aria-label={t('routines.p5.reportConversation')}
            className="flex min-w-0 max-w-full flex-col gap-4 border-t border-line pt-6"
          >
            {reportMessages.map((msg) => {
              if (msg.role === 'user') {
                return (
                  <div
                    key={msg.id}
                    className="min-w-0 max-w-[85%] self-end rounded-sheet bg-accent-soft px-4 py-2 text-body text-text-primary"
                  >
                    <CollapsibleText
                      text={msg.text}
                      maxChars={500}
                      maxLines={10}
                      clampClass="line-clamp-10"
                      textClassName="text-body whitespace-pre-wrap text-text-primary"
                      buttonClassName="-ml-3 -mb-1 px-3"
                    />
                  </div>
                );
              }
              const updatedRoutine = msg.activity?.some(
                (a) => a.tool === 'update_routine' && a.status === 'done',
              );
              return (
                <div key={msg.id} className="flex min-w-0 flex-col gap-2">
                  <div className="min-w-0 max-w-full text-body text-text-primary">
                    <RichText>{msg.text}</RichText>
                  </div>
                  {updatedRoutine && (
                    <span className="inline-flex items-center gap-2 text-secondary text-text-secondary">
                      <Check aria-hidden size={16} className="shrink-0 text-status-done" />
                      {t('routines.p5.assistantUpdatedRoutine', { title: routine.title })}
                    </span>
                  )}
                </div>
              );
            })}
            {reportReplying && (
              <div className="flex min-w-0 flex-col gap-3">
                {liveDraft ? (
                  <>
                    <div aria-hidden className="flex min-w-0 flex-col gap-2">
                      <RichText streaming>{liveDraft}</RichText>
                      {!offline && !livePhase.hasRunningTool && <StreamingCaret />}
                    </div>
                    {!offline && livePhase.hasRunningTool && (
                      <ConversationLiveIndicator phase={livePhase} since={reportReplyStartedAt} />
                    )}
                  </>
                ) : (
                  !offline && (
                    <ConversationLiveIndicator phase={livePhase} since={reportReplyStartedAt} />
                  )
                )}
              </div>
            )}
          </section>
        )}
      </div>

      {/* Sticky bottom composer quoting this report */}
      <div className="sticky bottom-0 z-10 mt-auto -mx-4 -mb-[calc(env(safe-area-inset-bottom)+24px)] min-w-0 bg-surface-grouped px-4 pt-2 pb-[calc(env(safe-area-inset-bottom)+14px)] tablet:-mx-8 tablet:-mb-8 tablet:bg-surface-page tablet:px-8 tablet:pb-6">
        <div className="relative">
          <ScrollToBottomButton visible={scrollAway} onClick={scrollToBottom} />
          <form
            onSubmit={handleSubmit}
            className="flex min-w-0 flex-col rounded-card bg-surface-card p-1 focus-within:outline-2 focus-within:-outline-offset-2 focus-within:outline-accent tablet:rounded-sheet tablet:border tablet:border-line tablet:p-2"
          >
            {quoting && (
              <div className="flex min-w-0 items-center gap-2 pl-4 text-secondary text-text-secondary tablet:pl-3 tablet:text-caption">
                <span className="min-w-0 flex-1 truncate">{quoteLabel}</span>
                <button
                  type="button"
                  aria-label={t('routines.p5.clearAbout')}
                  title={t('routines.p5.clearAbout')}
                  onClick={() => setQuoting(false)}
                  className="flex size-11 shrink-0 items-center justify-center rounded-button text-text-muted transition-colors hover:bg-surface-sunken hover:text-text-primary"
                >
                  <X aria-hidden size={16} />
                </button>
              </div>
            )}
            <div className="flex min-w-0 items-center gap-2">
              <label htmlFor={composerId} className="sr-only">
                {t('routines.p5.chatPlaceholder')}
              </label>
              <input
                id={composerId}
                type="text"
                value={draft}
                disabled={sending || offline}
                onChange={(event) => setDraft(event.target.value)}
                onKeyDown={handleKeyDown}
                placeholder={t('routines.p5.chatPlaceholder')}
                className="min-h-11 min-w-0 flex-1 border-0 bg-transparent px-4 text-body text-text-primary placeholder:text-text-muted focus:outline-none disabled:opacity-50 tablet:px-3"
              />
              <button
                type="submit"
                disabled={!canSubmit}
                aria-busy={sending || undefined}
                aria-label={sending ? t('assistant.sending') : t('routines.p5.send')}
                title={sending ? t('assistant.sending') : t('routines.p5.send')}
                className={
                  'flex size-11 shrink-0 items-center justify-center rounded-full transition-colors ' +
                  (canSubmit
                    ? 'bg-accent text-accent-on hover:bg-accent-hover'
                    : 'bg-surface-sunken text-text-muted')
                }
              >
                {sending ? (
                  <WorkingRing size="sm" tone="accent" />
                ) : (
                  <ArrowUp aria-hidden size={20} />
                )}
              </button>
            </div>
          </form>
        </div>
        <Alert message={sendError} />
      </div>
    </div>
  );
}
