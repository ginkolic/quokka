// Routine report page (/routines/:id/runs/:runId) (Today redesign §5.7, Report.dc.html,
// PhonePage.dc.html report): headline first ("先看结论"), full Markdown/table detail below,
// past-run SegmentedControl backed by GET /routines/{id}/runs (#110), marks each opened issue read
// via POST /routines/{id}/runs/{runId}/read, in-page conversation, and sticky "就着它聊" composer.
import {
  canAskAssistant,
  chatAboutRef,
  markRoutineRunRead,
  parseReportRef,
  reportAbout,
  reportRefId,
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
import {
  ArrowUp,
  CaretLeft,
  CaretRight,
  ChatCircle,
  Check,
  FileText,
  X,
  XCircle,
} from '@phosphor-icons/react';
import {
  useCallback,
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
import { useShell, type PanelHeaderState } from '../lib/shell-context.ts';
import {
  backLinkTarget,
  navigateTo,
  onLinkClick,
  openedFrom,
  PATHS,
  replaceTo,
  routeOf,
  routineReportPath,
  type PagePlace,
  type Place,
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
  if (routine.report) return routine.report.unread && routine.report.status === 'done';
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
  runId?: string,
): ChatMessage[] {
  if (!messages || messages.length === 0) return [];
  const prefixToken = routine.title;
  const quoteMarker = t('routines.p5.reportQuotePrefixSimple', { title: prefixToken }).slice(0, -1);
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

/** One report and the runs around it, read from the daemon and marked read once it shows. */
function useReport(
  routineId: string,
  runId: string,
  state: NeedsYouState,
  runsProp: readonly RoutineRun[] | undefined,
) {
  const [fetchedSummaries, setFetchedSummaries] = useState<RoutineRunSummary[] | undefined>();
  const [runDetailsById, setRunDetailsById] = useState<Record<string, ProtocolRoutineRun>>({});
  const markedReadRef = useRef<Set<string>>(new Set());

  const routine = useMemo(
    () => state.routines?.find((r) => r.id === routineId),
    [state.routines, routineId],
  );

  // Load past runs from GET /routines/{id}/runs (#110) unless a test fixture was passed via props.
  useEffect(() => {
    if (runsProp !== undefined || !routine || state.connection === 'signedOut') return;
    let active = true;
    void routineRuns(routine.id, { limit: 5 }).then((res) => {
      if (!active) return;
      setFetchedSummaries(res.ok ? res.value.runs : []);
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
  // An earlier run than the latest few, such as one the conversation refers to, is read by its id.
  const wanted = runId && runId !== 'latest' ? runId : undefined;
  const listed = !wanted || runs.some((run) => run.id === wanted || run.at === wanted);
  const [goneRunId, setGoneRunId] = useState<string | undefined>();
  const finding =
    runsProp === undefined && !listed && goneRunId !== wanted && state.connection !== 'signedOut';
  const activeRun = useMemo(
    () => (finding ? undefined : resolveActiveRun(runs, runId)),
    [finding, runs, runId],
  );
  useEffect(() => {
    if (!finding || !routine || !wanted || !fetchedSummaries) return;
    let active = true;
    void routineRun(routine.id, wanted).then((res) => {
      if (!active) return;
      if (!res.ok) {
        setGoneRunId(wanted);
        return;
      }
      setRunDetailsById((prev) => ({ ...prev, [wanted]: res.value }));
      setFetchedSummaries((prev) => [...(prev ?? []), res.value]);
    });
    return () => {
      active = false;
    };
  }, [finding, routine?.id, wanted, fetchedSummaries]);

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

  const loadingBody = finding || Boolean(activeRun?.persisted && loadingRunId === activeRun.id);
  return { routine, runs, activeRun, loadingBody };
}

/** A report as it reads anywhere: the conclusion first, then the rest (or why there is none). */
function ReportBody({
  routine,
  run,
  loading,
  offline,
  when,
}: {
  routine: Routine;
  run: RoutineRun | undefined;
  loading: boolean;
  offline: boolean;
  /** When it ran, unless the runs beside it already say so. */
  when: string | undefined;
}) {
  const [runningNow, setRunningNow] = useState(false);
  const [runError, setRunError] = useState<string | undefined>();
  const { headline, detail } = splitReportResult(run?.result);
  const failed = run?.status === 'failed';
  const missed = run?.status === 'missed';
  const headlineTooLong = !failed && !missed && headline.length > 100;
  // The reason stands right below in red, so the heading does not repeat it.
  const displayHeadline = failed
    ? t('routines.p5.failedHeadline')
    : headlineTooLong
      ? routine.title
      : headline || routine.title;
  const displayDetail = headlineTooLong ? run?.result : detail;
  const isRoutineRunning = Boolean(routine.running) || runningNow;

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

  return (
    <>
      {/* Report header: routine title + headline (BackLink already links to Routines) */}
      <header className="flex min-w-0 flex-col gap-1 px-1 tablet:px-0">
        <p className="max-w-full text-secondary [overflow-wrap:anywhere] text-text-secondary">
          {when ? `${routine.title} · ${when}` : routine.title}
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
      {!run && !loading ? (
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
                {run.result}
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
      ) : displayDetail || loading ? (
        <section
          aria-label={t('routines.p5.reportDetailTitle')}
          className="flex min-w-0 max-w-full flex-col gap-3 text-body text-text-primary"
        >
          {loading && (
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
    </>
  );
}

export interface ReportPageProps {
  routineId: string;
  runId: string;
  state: NeedsYouState;
  /** Explicit origin override for BackLink (defaults to browser history origin or 'routines'). */
  from?: PagePlace | undefined;
  /** Optional past-runs fixture (ready for daemon issue 110; hidden when <= 1 run). */
  runs?: readonly RoutineRun[] | undefined;
  /** True when hosted inside the Living Quokka shell, which renders the unified 52px top bar. */
  inShell?: boolean | undefined;
}

export function ReportPage({
  routineId,
  runId,
  state,
  from: fromProp,
  runs: runsProp,
  inShell = false,
}: ReportPageProps) {
  const now = useNow(30_000);
  const [browserFrom, setBrowserFrom] = useState<PagePlace | undefined>(() =>
    typeof window !== 'undefined' ? openedFrom() : undefined,
  );
  const [quoting, setQuoting] = useState(true);
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | undefined>();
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
  }, [routineId, runId]);

  const { routine, runs, activeRun, loadingBody } = useReport(routineId, runId, state, runsProp);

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
    () => (routine ? extractReportMessages(state.assistant?.messages, routine, activeRun?.id) : []),
    [state.assistant?.messages, routine, activeRun?.id],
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
  const { scrollRef, setTopBarSlot } = useShell();
  const [scrolledFromTop, setScrolledFromTop] = useState(false);

  useEffect(() => {
    if (!inShell || !scrollRef.current) return;
    const el = scrollRef.current;
    const sync = () => {
      const next = el.scrollTop > 4;
      setScrolledFromTop((prev) => (prev === next ? prev : next));
    };
    sync();
    el.addEventListener('scroll', sync, { passive: true });
    return () => el.removeEventListener('scroll', sync);
  }, [inShell, scrollRef, routineId, runId]);

  const scrollReportToTop = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const reduced =
      typeof window !== 'undefined' &&
      Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
    el.scrollTo({ top: 0, behavior: reduced ? 'auto' : 'smooth' });
  }, [scrollRef]);

  useEffect(() => {
    if (!inShell || !setTopBarSlot) return;
    setTopBarSlot('report', {
      scrolled: scrolledFromTop,
      title:
        scrolledFromTop && routine ? (
          <button
            type="button"
            onClick={scrollReportToTop}
            title={routine.title}
            className="flex min-h-11 min-w-0 cursor-pointer items-center rounded-row px-1 text-left transition-colors hover:bg-surface-sunken"
          >
            <span className="truncate text-secondary font-semibold text-text-primary">
              {routine.title}
            </span>
          </button>
        ) : undefined,
    });
  }, [inShell, setTopBarSlot, scrolledFromTop, routine, scrollReportToTop]);

  useEffect(() => {
    if (!inShell || !setTopBarSlot) return;
    return () => setTopBarSlot('report', undefined);
  }, [inShell, setTopBarSlot]);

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
        {!inShell && (
          <BackLink
            from={effectiveBack ?? 'routines'}
            hasHistory={hasHistory}
            className="[&>span]:hidden tablet:[&>span]:inline"
          />
        )}
        <section className="overflow-hidden rounded-card bg-surface-card tablet:border tablet:border-line">
          <EmptyState icon={FileText} title={t('routines.p5.reportMissing')} />
        </section>
      </div>
    );
  }

  const offline = state.connection !== 'live';
  const showPastRuns = runs.length > 1;
  const activeWhen = activeRun?.at ? dayAndTime(activeRun.at, now) : undefined;
  const canChat = canAskAssistant(state.assistant);
  const quoteLabel = activeWhen
    ? t('routines.p5.reportAbout', { title: routine.title, when: activeWhen })
    : t('routines.p5.reportAboutSimple', { title: routine.title });

  const handleSend = async () => {
    const trimmed = draft.trim();
    if (!trimmed || sending || offline) return;
    if (!canChat) {
      navigateTo(PATHS.chat, 'routines');
      return;
    }
    setSending(true);
    setSendError(undefined);
    const about =
      quoting && activeRun ? reportAbout(routine, activeRun.id, activeRun.at) : undefined;
    const res = await sendMessage(trimmed, about ? { about: chatAboutRef(about) } : undefined);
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

  const canSubmit = draft.trim().length > 0 && !sending && !offline;

  return (
    <div className="-mx-4 -mt-4 -mb-[calc(env(safe-area-inset-bottom)+24px)] flex min-h-0 min-w-0 flex-1 flex-col gap-6 bg-surface-grouped px-4 pt-3 pb-[calc(env(safe-area-inset-bottom)+24px)] tablet:mx-0 tablet:mt-0 tablet:mb-0 tablet:bg-transparent tablet:p-0">
      <div className="flex min-w-0 flex-1 flex-col gap-6">
        {state.connection === 'reconnecting' && <OfflineBanner message={t('needsYou.offline')} />}

        {/* Top controls: standalone BackLink (suppressed inside shell, which owns the 52px top bar) + past-run tabs */}
        {(!inShell || (showPastRuns && activeRun)) && (
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            {!inShell && (
              <BackLink
                from={effectiveBack ?? 'routines'}
                hasHistory={hasHistory}
                className="[&>span]:hidden tablet:[&>span]:inline"
              />
            )}
            <span className="flex-1" />
            {showPastRuns && activeRun && (
              <SegmentedControl
                aria-label={t('routines.p5.pastRuns')}
                options={pastRunOptions}
                value={activeRun.id}
                onChange={(nextRunId) => {
                  replaceTo(routineReportPath(routine.id, nextRunId), effectiveBack ?? 'routines');
                }}
              />
            )}
          </div>
        )}

        <ReportBody
          key={activeRun?.id ?? 'none'}
          routine={routine}
          run={activeRun}
          loading={loadingBody}
          offline={offline}
          when={showPastRuns ? undefined : activeWhen}
        />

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

/**
 * A report beside the page on wide screens (DESIGN 2). It has no composer of its own: 就着它聊 puts
 * the report into the one the conversation already has.
 */
export function ReportPanel({
  routineId,
  runId,
  state,
  from,
  onRunChange,
  onPanelHeaderChange,
}: {
  routineId: string;
  runId: string;
  state: NeedsYouState;
  from: Place;
  onRunChange: (runId: string) => void;
  onPanelHeaderChange?: ((header: PanelHeaderState | undefined) => void) | undefined;
}) {
  const now = useNow(30_000);
  const { askAbout } = useShell();
  const { routine, runs, activeRun, loadingBody } = useReport(routineId, runId, state, undefined);
  const panelScrollRef = useRef<HTMLDivElement>(null);
  const [scrolled, setScrolled] = useState(false);
  const [stuck, setStuck] = useState(false);

  useEffect(() => {
    setScrolled(false);
    setStuck(false);
    panelScrollRef.current?.scrollTo({ top: 0 });
  }, [routineId, runId]);

  const scrollPanelToTop = useCallback(() => {
    const el = panelScrollRef.current;
    if (!el) return;
    const reduced =
      typeof window !== 'undefined' &&
      Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
    el.scrollTo({ top: 0, behavior: reduced ? 'auto' : 'smooth' });
  }, []);

  const routineTitle = routine?.title;
  useEffect(() => {
    if (!onPanelHeaderChange) return;
    if (!routineTitle) {
      onPanelHeaderChange(undefined);
      return;
    }
    const titleNode = stuck ? (
      <button
        type="button"
        onClick={scrollPanelToTop}
        aria-label={t('task.p4.scrollToTop')}
        title={t('task.p4.scrollToTop')}
        className="-ml-2 inline-flex min-h-11 min-w-0 max-w-full cursor-pointer items-center rounded-row px-2 text-left text-secondary font-semibold text-text-primary transition-colors hover:bg-surface-sunken"
      >
        <span className="min-w-0 truncate">{routineTitle}</span>
      </button>
    ) : undefined;
    onPanelHeaderChange({ scrolled, title: titleNode });
  }, [onPanelHeaderChange, routineTitle, scrolled, stuck, scrollPanelToTop]);

  useEffect(() => {
    if (!onPanelHeaderChange) return;
    return () => {
      onPanelHeaderChange(undefined);
    };
  }, [onPanelHeaderChange]);

  if (!routine)
    return state.routines === undefined ? (
      <SkeletonRows count={3} />
    ) : (
      <EmptyState icon={FileText} title={t('routines.p5.reportMissing')} />
    );
  const at = activeRun ? runs.findIndex((run) => run.id === activeRun.id) : -1;
  const step = (by: -1 | 1) => {
    const next = at < 0 ? undefined : runs[at + by];
    return { disabled: !next, onClick: () => next && onRunChange(next.id) };
  };
  const stepClass =
    'flex size-11 items-center justify-center rounded-button text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary disabled:opacity-40 disabled:hover:bg-transparent';
  return (
    <>
      <div
        ref={panelScrollRef}
        onScroll={(event) => {
          const top = event.currentTarget.scrollTop;
          const nextScrolled = top > 4;
          const nextStuck = top > 44;
          setScrolled((prev) => (prev === nextScrolled ? prev : nextScrolled));
          setStuck((prev) => (prev === nextStuck ? prev : nextStuck));
        }}
        className="flex min-h-0 min-w-0 flex-1 flex-col gap-4 overflow-x-hidden overflow-y-auto px-4 py-4"
      >
        {runs.length > 1 && (
          <div
            role="group"
            aria-label={t('routines.p5.pastRuns')}
            className="-mx-2 -my-2 flex items-center justify-between"
          >
            <button
              type="button"
              aria-label={t('routines.p5.olderRun')}
              title={t('routines.p5.olderRun')}
              {...step(-1)}
              className={stepClass}
            >
              <CaretLeft aria-hidden size={20} />
            </button>
            <span className="text-secondary text-text-secondary tabular-nums" aria-live="polite">
              {activeRun ? dayAndTime(activeRun.at, now) : t('routines.loadingRun')}
            </span>
            <button
              type="button"
              aria-label={t('routines.p5.newerRun')}
              title={t('routines.p5.newerRun')}
              {...step(1)}
              className={stepClass}
            >
              <CaretRight aria-hidden size={20} />
            </button>
          </div>
        )}
        <ReportBody
          key={activeRun?.id ?? 'none'}
          routine={routine}
          run={activeRun}
          loading={loadingBody}
          offline={state.connection !== 'live'}
          when={runs.length > 1 || !activeRun ? undefined : dayAndTime(activeRun.at, now)}
        />
      </div>
      {activeRun?.persisted && (
        <div className="shrink-0 border-t border-line px-4 py-3">
          <Button
            variant="secondary"
            onClick={() => askAbout(reportAbout(routine, activeRun.id, activeRun.at), from)}
            className="w-full"
          >
            <ChatCircle aria-hidden size={16} />
            {t('routines.p5.askAbout')}
          </Button>
        </div>
      )}
    </>
  );
}
