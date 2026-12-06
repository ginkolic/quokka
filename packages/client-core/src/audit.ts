// Shared today auto-allowed audit counting and list derivation for web and mobile (DESIGN 15).
// Keeps both surfaces on one exact definition:
// - User's local calendar day (via `localDayStartIso` + `dayKey`), never UTC or daemon host clock.
// - Full cursor pagination (`before`), never truncated at an arbitrary page cap such as 100.
// - Stable deduplication by audit entry key so overlapping pages or replayed items never double-count.
// - Counts only rule/mode/grant/approval-model auto-allowed write & external actions; read-only
//   inspections (file reads, searches, git status, watchdog notices, etc.) are excluded from the
//   step count and tracked separately as `readOnlyCount`.
import {
  APPROVAL_REASON_CODES,
  type ApprovalMode,
  type ApprovalReasonCode,
  type AuditEntry,
  type AuditPage,
  type TaskProposalOutcome,
} from '@quokka/protocol';
import { t } from '@quokka/strings';
import type { AuditQuery } from './needs-you.ts';
import { dayKey, localDayStartIso } from './time.ts';

const REASON_CODE_SET: ReadonlySet<string> = new Set(APPROVAL_REASON_CODES);
const APPROVAL_MODE_SET: ReadonlySet<string> = new Set<ApprovalMode>(['ask', 'auto', 'full']);
const PROPOSAL_OUTCOME_SET: ReadonlySet<string> = new Set<TaskProposalOutcome>([
  'waiting',
  'auto_started',
  'approved',
  'revised',
  'skipped',
  'expired',
  'void',
]);

const AUTO_ALLOWED_DECIDERS: ReadonlySet<string> = new Set([
  'mode',
  'approval-model',
  'grant',
  'auto',
]);

/** Default page size per `/audit` cursor fetch (matches daemon `AUDIT_MAX = 200`). */
export const AUDIT_SUMMARY_PAGE_SIZE = 200;
/** Hard safety bound on pagination rounds to prevent runaway loops on malformed responses. */
const MAX_PAGINATION_ROUNDS = 200;

export interface TodayAutoAllowedSummary {
  /** Local calendar day key (`YYYY-MM-DD`) these counts belong to. */
  dayKey: string;
  /** Deduplicated count of auto-allowed write & external actions today. */
  count: number;
  /** Deduplicated auto-allowed write & external actions today, newest first. */
  entries: AuditEntry[];
  /** Deduplicated count of auto-allowed read-only inspections excluded from `count`. */
  readOnlyCount: number;
  /** Deduplicated auto-allowed read-only inspections today, newest first. */
  readOnlyEntries: AuditEntry[];
  /**
   * The counted steps that left the workspace or had an outside effect (pushes, comments,
   * network, outside tools), newest first. These are the ones worth checking (#196).
   */
  outsideEntries: AuditEntry[];
  /** The counted steps that changed files inside a workspace, newest first. */
  workspaceEntries: AuditEntry[];
}

export type AuditPageFetcher = (
  query: AuditQuery,
) => Promise<{ ok: true; value: AuditPage } | { ok: false; status: number; message?: string }>;

/** True when an audit entry was automatically allowed by a rule, mode, grant, or approval model. */
export function isAutoAllowedByRule(entry: Pick<AuditEntry, 'decision' | 'decidedBy'>): boolean {
  return entry.decision === 'allowed' && AUTO_ALLOWED_DECIDERS.has(entry.decidedBy);
}

/** True when an audit entry is strictly read-only (no local or external mutation). */
export function isReadOnlyAuditEntry(entry: Pick<AuditEntry, 'effect'>): boolean {
  return entry.effect === 'read-only';
}

/**
 * True when an audit entry left the workspace: any effect other than read-only and local writes,
 * or any step that names a path outside the workspace (#205). Matches the daemon's `outside` filter.
 */
export function isOutsideAuditEntry(
  entry: Pick<AuditEntry, 'effect' | 'outsideWorkspace'>,
): boolean {
  return (
    entry.outsideWorkspace === true ||
    (entry.effect !== 'read-only' && entry.effect !== 'local-write')
  );
}

/** True when an audit entry counts as one auto-allowed write/external step. */
export function isCountedAutoAllowedEntry(
  entry: Pick<AuditEntry, 'decision' | 'decidedBy' | 'effect'>,
): boolean {
  return isAutoAllowedByRule(entry) && !isReadOnlyAuditEntry(entry);
}

/** Stable deduplication key for an audit entry across paginated fetches or live replays. */
export function auditEntryStableKey(
  entry: Pick<
    AuditEntry,
    | 'id'
    | 'at'
    | 'taskId'
    | 'actor'
    | 'tool'
    | 'effect'
    | 'what'
    | 'target'
    | 'decision'
    | 'decidedBy'
  >,
): string {
  if (typeof entry.id === 'number' && Number.isInteger(entry.id) && entry.id > 0) {
    return `id:${entry.id}`;
  }
  return [
    entry.at,
    entry.taskId ?? '',
    entry.actor,
    entry.tool ?? '',
    entry.effect,
    entry.what,
    entry.target ?? '',
    entry.decision,
    entry.decidedBy,
  ].join('\0');
}

function compareNewestFirst(a: AuditEntry, b: AuditEntry): number {
  const timeDiff = Date.parse(b.at) - Date.parse(a.at);
  if (Number.isFinite(timeDiff) && timeDiff !== 0) return timeDiff;
  return b.id - a.id;
}

/**
 * Pure summary of today's auto-allowed audit entries on the user's local calendar day.
 * Deduplicates by stable key, excludes user-initiated/denied/expired records and read-only
 * inspections from `count`, and returns both effectful and read-only lists newest first.
 */
export function summarizeTodayAutoAllowed(
  rawEntries: readonly AuditEntry[],
  now = Date.now(),
): TodayAutoAllowedSummary {
  const today = dayKey(new Date(now).toISOString());
  const seen = new Set<string>();
  const entries: AuditEntry[] = [];
  const readOnlyEntries: AuditEntry[] = [];

  for (const entry of rawEntries) {
    const atMs = Date.parse(entry.at);
    if (!Number.isFinite(atMs) || dayKey(entry.at) !== today) continue;
    if (!isAutoAllowedByRule(entry)) continue;
    const key = auditEntryStableKey(entry);
    if (seen.has(key)) continue;
    seen.add(key);
    // A read outside the workspace is worth checking, so it counts like an outside step (#205).
    if (isReadOnlyAuditEntry(entry) && !isOutsideAuditEntry(entry)) {
      readOnlyEntries.push(entry);
    } else {
      entries.push(entry);
    }
  }

  entries.sort(compareNewestFirst);
  readOnlyEntries.sort(compareNewestFirst);

  return {
    dayKey: today,
    count: entries.length,
    entries,
    readOnlyCount: readOnlyEntries.length,
    readOnlyEntries,
    outsideEntries: entries.filter(isOutsideAuditEntry),
    workspaceEntries: entries.filter((entry) => !isOutsideAuditEntry(entry)),
  };
}

/**
 * Fetch and summarize all of today's auto-allowed audit records across cursor pages using the
 * user's local midnight as `since`, avoiding any 100-entry page-size truncation.
 */
export async function fetchTodayAutoAllowedSummary(
  fetchPage: AuditPageFetcher,
  now = Date.now(),
  options: { pageSize?: number; maxPages?: number } = {},
): Promise<
  { ok: true; value: TodayAutoAllowedSummary } | { ok: false; status: number; message?: string }
> {
  const pageSize = Math.max(1, options.pageSize ?? AUDIT_SUMMARY_PAGE_SIZE);
  const maxPages = Math.max(1, options.maxPages ?? MAX_PAGINATION_ROUNDS);
  const since = localDayStartIso(now);
  const collected: AuditEntry[] = [];
  let before: number | undefined;

  for (let page = 0; page < maxPages; page++) {
    const res = await fetchPage({
      filter: 'auto',
      since,
      limit: pageSize,
      ...(before === undefined ? {} : { before }),
    });
    if (!res.ok) {
      if (page === 0) return res;
      break;
    }
    const batch = res.value.entries;
    if (batch.length > 0) collected.push(...batch);
    const next = res.value.nextBefore;
    if (next === undefined || batch.length === 0) break;
    if (before !== undefined && next >= before) break;
    before = next;
  }

  return { ok: true, value: summarizeTodayAutoAllowed(collected, now) };
}

/** Steps a task's rules let through without asking, split by where they landed (#203). */
export interface TaskAutoAllowedCounts {
  /** Write and outside steps (read-only steps are not counted), as on the audit page. */
  count: number;
  /** Of those, the steps that left the workspace or had an outside effect. */
  outside: number;
}

/**
 * Counts one task's auto-allowed steps on the daemon, over the whole record rather than a page,
 * with the same definition as Today and the audit page: read-only steps are not counted.
 */
export async function fetchTaskAutoAllowedCounts(
  fetchPage: AuditPageFetcher,
  taskId: string,
): Promise<
  { ok: true; value: TaskAutoAllowedCounts } | { ok: false; status: number; message?: string }
> {
  const res = await fetchPage({ filter: 'auto', taskId, limit: 1 });
  if (!res.ok) return res;
  const effects = res.value.effects;
  if (!effects) {
    // An older daemon without per-effect counts: count what this page shows rather than guess.
    const counted = res.value.entries.filter(isCountedAutoAllowedEntry);
    return {
      ok: true,
      value: { count: counted.length, outside: counted.filter(isOutsideAuditEntry).length },
    };
  }
  return {
    ok: true,
    value: { count: effects.workspace + effects.outside, outside: effects.outside },
  };
}

/** The task page's line about steps let through without asking, built from the records (#203). */
export function taskAutoAllowedText(counts: TaskAutoAllowedCounts): string {
  return counts.outside > 0
    ? t('task.p4.auditAllowedSummaryOutside', { count: counts.count, outside: counts.outside })
    : t('task.p4.auditAllowedSummary', { count: counts.count });
}

/** The audit page's line under today's count, built from the records (#203). */
export function todayAutoAllowedBody(
  summary: Pick<TodayAutoAllowedSummary, 'outsideEntries'>,
): string {
  const outside = summary.outsideEntries.length;
  return outside > 0
    ? t('settings.audit.todayBodyOutside', { outside })
    : t('settings.audit.todayBodyWorkspace');
}

type SnakeToCamel<S extends string> = S extends `${infer Head}_${infer Tail}`
  ? `${Head}${Capitalize<SnakeToCamel<Tail>>}`
  : S;

function snakeToCamel<S extends string>(value: S): SnakeToCamel<S> {
  return value.replace(/_([a-z])/g, (_, ch: string) => ch.toUpperCase()) as SnakeToCamel<S>;
}

/** True when `code` is a known machine-readable approval reason code (#183). */
export function isApprovalReasonCode(code: unknown): code is ApprovalReasonCode {
  return typeof code === 'string' && REASON_CODE_SET.has(code);
}

/** Localized short + detailed explanation for a known `ApprovalReasonCode`, or undefined. */
export function approvalReasonText(
  code: ApprovalReasonCode | string | undefined,
): { short: string; detail: string } | undefined {
  if (!isApprovalReasonCode(code)) return undefined;
  const slug = snakeToCamel(code);
  return {
    short: t(`approval.reason.${slug}.short`),
    detail: t(`approval.reason.${slug}.detail`),
  };
}

/** Localized label for an approval mode (`ask` / `auto` / `full`), or undefined. */
export function approvalModeText(mode: ApprovalMode | string | undefined): string | undefined {
  if (typeof mode !== 'string' || !APPROVAL_MODE_SET.has(mode)) return undefined;
  return t(`approval.mode.${mode as ApprovalMode}`);
}

/** Localized label for a task proposal lifecycle outcome, or undefined. */
export function proposalOutcomeText(
  outcome: TaskProposalOutcome | string | undefined,
): string | undefined {
  if (typeof outcome !== 'string' || !PROPOSAL_OUTCOME_SET.has(outcome)) return undefined;
  const slug = snakeToCamel(outcome as TaskProposalOutcome);
  return t(`settings.audit.outcome.${slug}`);
}

/** Concise localized approval-reason metadata line for an audit row, or undefined for legacy rows. */
export function formatAuditReasonMeta(
  entry: Pick<AuditEntry, 'reasonCode' | 'approvalMode' | 'proposalOutcome' | 'decision'>,
): string | undefined {
  const reason = approvalReasonText(entry.reasonCode)?.short;
  const mode = approvalModeText(entry.approvalMode);
  const outcome =
    entry.decision === 'proposed' && entry.proposalOutcome
      ? proposalOutcomeText(entry.proposalOutcome)
      : undefined;
  const head =
    mode && reason
      ? t('settings.audit.reasonMeta', { mode, reason })
      : (reason ?? (mode ? t('settings.audit.modeTag', { mode }) : undefined));
  if (!head) return outcome;
  return outcome ? `${head} · ${outcome}` : head;
}

/**
 * Pick the most informative task-startup proposal/approval audit entry for a task detail page.
 * Prefers the settled `allowed`/`approved` record for `assistant.start_task` over the initial
 * `proposed` record, and returns undefined for legacy tasks without recorded startup reasons.
 */
export function findTaskStartupAudit(entries: readonly AuditEntry[]): AuditEntry | undefined {
  const candidates = entries.filter(
    (entry) =>
      (entry.tool === 'assistant.start_task' || entry.tool === 'assistant.start_readonly_task') &&
      (isApprovalReasonCode(entry.reasonCode) || entry.proposalOutcome !== undefined),
  );
  if (candidates.length === 0) return undefined;
  const settled = candidates.find(
    (entry) =>
      entry.tool === 'assistant.start_task' &&
      (entry.decision === 'approved' || entry.decision === 'allowed'),
  );
  if (settled) return settled;
  const proposed = candidates.find((entry) => entry.tool === 'assistant.start_task');
  return proposed ?? candidates[0];
}
