// Pure report helpers and per-device read state, split out of pages/report.tsx so ReportPage
// stays code-split into its own lazy chunk without ineffective-dynamic-import warnings.
import {
  parseReportRef,
  reportRefId,
  routinePreview,
  splitReportResult,
  stripTrailingPeriod,
} from '@quokka/client-core';
import type {
  ChatMessage,
  Routine,
  RoutineRun as ProtocolRoutineRun,
  RoutineRunSummary,
} from '@quokka/protocol';
import { t } from '@quokka/strings';
import { useSyncExternalStore } from 'react';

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

export { splitReportResult, stripTrailingPeriod };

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
