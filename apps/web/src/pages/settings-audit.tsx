// Settings → Audit trail (Today redesign §5.8, #109, #117): segmented filter, task-grouped
// entries with collapsed workspace read/write disclosure, undo with unavailable reason, and
// "ask me next time" / revoke actions guarded by useSettle (DESIGN 1.3, 4, 5, 10, 14).
import {
  askNextTimeAuditEntry,
  auditPage,
  fetchTodayAutoAllowedSummary,
  todayAutoAllowedBody,
  formatAuditReasonMeta,
  localDayStartIso,
  revokeAskRule,
  undoAuditEntry,
} from '@quokka/client-core';
import type {
  Approval,
  AuditAskNextTimeResult,
  AuditEntry,
  AuditFilter,
  AuditPage,
  AuditTaskGroup,
  AuditUndoResult,
  EffectKind,
  Settings,
} from '@quokka/protocol';
import { t } from '@quokka/strings';
import {
  ArrowCounterClockwise,
  CaretRight,
  Clock,
  MagnifyingGlass,
  Prohibit,
  X,
  XCircle,
} from '@phosphor-icons/react';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { SkeletonRows } from '../components/parts.tsx';
import {
  Alert,
  Button,
  buttonClass,
  cardClass,
  CollapsibleText,
  SegmentedControl,
  useSettle,
  type SegmentedOption,
  OutsideWorkspaceTag,
} from '../components/ui.tsx';
import {
  navigateTo,
  onLinkClick,
  openedFrom,
  PATHS,
  settingsPath,
  taskPath,
} from '../lib/router.ts';
import { useShell } from '../lib/shell-context.ts';
import { dayAndTime } from '../lib/time.ts';
import { useNow } from '../lib/use-now.ts';

export type ApiResult<T> = { ok: true; value: T } | { ok: false; status: number; message?: string };

const problem = (
  result: { ok: boolean; status?: number; message?: string },
  fallback: string = t('settings.failed'),
) =>
  result.ok
    ? undefined
    : result.status === 0
      ? t('needsYou.actOffline')
      : (result.message ?? fallback);

const CONFIRM_FLOOR_EFFECTS = new Set<EffectKind>([
  'sends-as-user',
  'money',
  'irreversible',
  'public',
]);

/** Confirm-floor actions always ask and never offer "ask me next time" (#117, PRODUCT 5). */
export function isConfirmFloorEffect(effect: EffectKind): boolean {
  return CONFIRM_FLOOR_EFFECTS.has(effect);
}

/** True when the entry can currently offer the "撤回" action button (#109, #117). */
export function shouldShowUndo(entry: AuditEntry): boolean {
  return !entry.undone && entry.canUndo === true;
}

/** Plain-word explanation shown when an auto-allowed step cannot be undone (#109, #117). */
export function undoReasonText(entry: AuditEntry): string | undefined {
  if (entry.undone || entry.canUndo) return undefined;
  return entry.undoUnavailableReason;
}

/** True when the entry can offer "下次先问我" (never shown for confirm-floor or read-only effects). */
export function shouldShowAskNextTime(entry: AuditEntry): boolean {
  return (
    entry.effect !== 'read-only' &&
    !isConfirmFloorEffect(entry.effect) &&
    entry.askRuleId === undefined &&
    entry.canAskNextTime === true
  );
}

/** A step the worker took under its own approval setting: only that setting makes it ask first. */
export function shouldShowWorkerApproval(entry: AuditEntry): boolean {
  return entry.effect !== 'read-only' && entry.reasonCode === 'auto_allowed_worker_autonomous';
}

/** True when an entry already has an active "以后这类会先问你" rule that can be revoked. */
export function shouldShowRevokeAskRule(entry: AuditEntry): boolean {
  return !isConfirmFloorEffect(entry.effect) && entry.askRuleId !== undefined;
}

export interface PartitionedGroupEntries {
  autoNonWorkspace: AuditEntry[];
  workspace: AuditEntry[];
  other: AuditEntry[];
}

/**
 * Partition a task group's entries into rule/model auto-allowed, collapsible workspace I/O, and
 * other. A step that reached outside the workspace is never folded away with workspace I/O (#205).
 */
export function partitionGroupEntries(entries: readonly AuditEntry[]): PartitionedGroupEntries {
  const autoNonWorkspace: AuditEntry[] = [];
  const workspace: AuditEntry[] = [];
  const other: AuditEntry[] = [];
  for (const entry of entries) {
    const autoAllowed = entry.decision === 'allowed' && entry.decidedBy !== 'user';
    if (autoAllowed && entry.allowReason === 'workspace' && !entry.outsideWorkspace) {
      workspace.push(entry);
    } else if (autoAllowed && entry.allowReason !== 'workspace') {
      autoNonWorkspace.push(entry);
    } else {
      other.push(entry);
    }
  }
  return { autoNonWorkspace, workspace, other };
}

export function formatActorLabel(actor: string): string {
  if (actor === 'assistant') return t('settings.audit.actorAssistant');
  if (actor === 'user') return t('settings.audit.actorUser');
  if (actor === 'routine') return t('settings.audit.actorRoutine');
  if (actor === 'watchdog') return t('settings.audit.actorWatchdog');
  if (actor.startsWith('worker:')) return actor.slice('worker:'.length);
  if (actor.startsWith('tool:')) {
    const name = actor.slice('tool:'.length);
    if (name === 'git') return t('settings.audit.actorGit');
    if (name === 'github') return t('settings.audit.actorGithub');
    if (name === 'feishu') return t('settings.audit.actorFeishu');
    if (name === 'memory') return t('settings.audit.actorMemory');
    if (name === 'routines') return t('settings.audit.actorRoutines');
    if (name === 'settings') return t('settings.audit.actorSettings');
    return name;
  }
  return actor;
}

export interface GroupedAuditQuery {
  before?: number;
  limit?: number;
  filter?: AuditFilter;
  q?: string;
  range?: 'all' | 'today';
}

export function buildAuditQueryParams(query: GroupedAuditQuery): string {
  const params = new URLSearchParams();
  params.set('groupBy', 'task');
  if (query.before !== undefined) params.set('before', String(query.before));
  if (query.limit !== undefined) params.set('limit', String(query.limit));
  if (query.filter && query.filter !== 'all') params.set('filter', query.filter);
  if (query.q?.trim()) params.set('q', query.q.trim());
  if (query.range === 'today') params.set('range', 'today');
  return params.toString();
}

export function fetchGroupedAudit(query: GroupedAuditQuery): Promise<ApiResult<AuditPage>> {
  const { range, ...rest } = query;
  return auditPage({
    ...rest,
    ...(range === 'today' ? { since: localDayStartIso() } : {}),
    groupBy: 'task',
  });
}

export function postAuditUndo(id: number): Promise<ApiResult<AuditUndoResult>> {
  return undoAuditEntry(id);
}

export function postAuditAskNextTime(id: number): Promise<ApiResult<AuditAskNextTimeResult>> {
  return askNextTimeAuditEntry(id);
}

export function deleteAskRule(id: number): Promise<ApiResult<Settings>> {
  return revokeAskRule(id);
}

type DecisionKey =
  | 'settings.audit.byUser'
  | 'settings.audit.byGrant'
  | 'settings.audit.byMode'
  | 'settings.audit.byModel'
  | 'settings.audit.byRequest'
  | 'settings.audit.approved'
  | 'settings.audit.denied'
  | 'settings.audit.blocked'
  | 'settings.audit.proposed'
  | 'settings.audit.revised';

const DECISION: Record<string, DecisionKey> = {
  'allowed:user': 'settings.audit.byUser',
  'allowed:grant': 'settings.audit.byGrant',
  'allowed:mode': 'settings.audit.byMode',
  'allowed:approval-model': 'settings.audit.byModel',
  'allowed:request': 'settings.audit.byRequest',
  'approved:user': 'settings.audit.approved',
  'denied:user': 'settings.audit.denied',
  'denied:rule': 'settings.audit.blocked',
  'proposed:gate': 'settings.audit.proposed',
  'revised:user': 'settings.audit.revised',
};

function decisionLabel(entry: AuditEntry): string {
  if (entry.decision === 'expired') return t('settings.audit.expired');
  if (entry.decision === 'proposed') return t('settings.audit.proposed');
  if (entry.decision === 'revised') return t('settings.audit.revised');
  const key = DECISION[`${entry.decision}:${entry.decidedBy}`];
  return key
    ? t(key)
    : t(entry.decision === 'denied' ? 'settings.audit.denied' : 'settings.audit.byMode');
}

/** Merge two pages of task groups while preserving newest-first group and entry order. */
export function mergeAuditGroups(
  existing: readonly AuditTaskGroup[],
  incoming: readonly AuditTaskGroup[],
): AuditTaskGroup[] {
  const result: AuditTaskGroup[] = existing.map((group) => ({
    ...group,
    entries: [...group.entries],
  }));
  const byKey = new Map(result.map((group) => [group.key, group]));
  for (const group of incoming) {
    const target = byKey.get(group.key);
    if (!target) {
      const clone: AuditTaskGroup = { ...group, entries: [...group.entries] };
      byKey.set(clone.key, clone);
      result.push(clone);
    } else {
      const seen = new Set(target.entries.map((entry) => entry.id));
      for (const entry of group.entries) {
        if (!seen.has(entry.id)) {
          target.entries.push(entry);
          seen.add(entry.id);
        }
      }
    }
  }
  return result;
}

/** Update a single audit entry across all groups after undo or ask-next-time mutation. */
export function replaceEntryInGroups(
  groups: readonly AuditTaskGroup[],
  updated: AuditEntry,
): AuditTaskGroup[] {
  return groups.map((group) => ({
    ...group,
    entries: group.entries.map((entry) => (entry.id === updated.id ? updated : entry)),
  }));
}

/** Clear askRuleId on entries referencing a revoked ask rule. */
export function clearAskRuleInGroups(
  groups: readonly AuditTaskGroup[],
  ruleId: number,
): AuditTaskGroup[] {
  return groups.map((group) => ({
    ...group,
    entries: group.entries.map((entry) => {
      if (entry.askRuleId !== ruleId) return entry;
      const { askRuleId: _, ...rest } = entry;
      const autoAllowed = entry.decision === 'allowed' && entry.decidedBy !== 'user';
      return { ...rest, canAskNextTime: autoAllowed && entry.effect !== 'read-only' };
    }),
  }));
}

function AuditStepRow({
  entry,
  now,
  divider,
  compact = false,
  onEntryUpdated,
  onAskRuleRevoked,
}: {
  entry: AuditEntry;
  now: number;
  divider: boolean;
  compact?: boolean;
  onEntryUpdated: (entry: AuditEntry) => void;
  onAskRuleRevoked: (ruleId: number) => void;
}) {
  const settle = useSettle();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();

  const actor = formatActorLabel(entry.actor);
  const showUndo = shouldShowUndo(entry);
  const undoReason = entry.effect === 'read-only' ? undefined : undoReasonText(entry);
  const displayTarget =
    entry.tool === 'web.search' && entry.target === 'auto'
      ? t('plugin.web.providerAuto')
      : entry.target;
  const showAskNext = shouldShowAskNextTime(entry);
  const showRevokeRule = shouldShowRevokeAskRule(entry);
  const failed = entry.outcome === 'failed';
  const showDecision =
    entry.decision === 'denied' ||
    entry.decision === 'expired' ||
    entry.decision === 'approved' ||
    entry.decision === 'proposed' ||
    entry.decision === 'revised';
  const decision = decisionLabel(entry);
  const reasonMeta = formatAuditReasonMeta(entry);

  const handleUndo = settle.guard(
    () => {
      if (busy) return;
      setBusy(true);
      setError(undefined);
      void postAuditUndo(entry.id).then((res) => {
        setBusy(false);
        if (res.ok) onEntryUpdated(res.value.entry);
        else setError(problem(res));
      });
    },
    { moves: true },
  );

  const handleAskNextTime = settle.guard(
    () => {
      if (busy) return;
      setBusy(true);
      setError(undefined);
      void postAuditAskNextTime(entry.id).then((res) => {
        setBusy(false);
        if (res.ok) onEntryUpdated(res.value.entry);
        else setError(problem(res));
      });
    },
    { moves: true },
  );

  const handleRevokeRule = settle.guard(
    () => {
      if (busy || entry.askRuleId === undefined) return;
      const ruleId = entry.askRuleId;
      setBusy(true);
      setError(undefined);
      void deleteAskRule(ruleId).then((res) => {
        setBusy(false);
        if (res.ok) onAskRuleRevoked(ruleId);
        else setError(problem(res));
      });
    },
    { moves: true },
  );

  return (
    <div
      className={
        'flex flex-col gap-1 ' +
        (compact ? 'min-h-12 py-2 ' : 'py-3 ') +
        (divider ? 'border-t border-line' : '')
      }
    >
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <time
          dateTime={entry.at}
          className="min-w-11 shrink-0 text-secondary text-text-muted tabular-nums"
        >
          {dayAndTime(entry.at, now)}
        </time>
        <div
          className={
            'flex min-w-0 flex-1 basis-48 flex-col gap-1 ' +
            (entry.undone ? 'text-text-muted' : 'text-text-primary')
          }
        >
          <span className="break-words [overflow-wrap:anywhere]">
            <span className="text-text-secondary">{actor}</span> {entry.what}
          </span>
          {entry.outsideWorkspace && (
            <span className="flex">
              <OutsideWorkspaceTag />
            </span>
          )}
          {!compact && displayTarget && (
            <span className="text-secondary [overflow-wrap:anywhere] text-text-secondary">
              {displayTarget}
            </span>
          )}
          {showDecision && (
            <span
              className={
                'inline-flex items-center gap-1 text-secondary ' +
                (entry.decision === 'denied' || entry.decision === 'expired'
                  ? 'text-status-needs-you'
                  : 'text-text-secondary')
              }
            >
              {entry.decision === 'denied' && <Prohibit aria-hidden size={16} />}
              {entry.decision === 'expired' && <Clock aria-hidden size={16} />}
              <span>{decision}</span>
            </span>
          )}
          {!compact && reasonMeta && (
            <span className="text-caption [overflow-wrap:anywhere] text-text-muted">
              {reasonMeta}
            </span>
          )}
          {failed && (
            <div className="flex min-w-0 items-start gap-1 text-secondary text-status-failed">
              <XCircle aria-hidden size={16} className="mt-1 shrink-0" />
              <CollapsibleText
                text={
                  entry.detail
                    ? t('settings.audit.failedDetail', { detail: entry.detail })
                    : t('settings.audit.failed')
                }
                maxChars={180}
                maxLines={3}
                clampClass="line-clamp-3"
                className="flex min-w-0 flex-1 flex-col items-start gap-1"
                textClassName="flex-1 text-secondary text-status-failed"
              />
            </div>
          )}
          {showRevokeRule && (
            <span role="status" className="text-secondary text-accent">
              {t('audit.action.willAskNextTime')}
            </span>
          )}
          {undoReason && entry.decision === 'allowed' && entry.decidedBy !== 'user' && (
            <span className="text-caption break-words text-text-muted">{undoReason}</span>
          )}
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-1">
          {entry.undone && (
            <span role="status" className="px-2 text-secondary text-text-secondary">
              {t('audit.action.undone')}
            </span>
          )}
          {showUndo && (
            <Button
              variant="ghost"
              loading={busy}
              loadingLabel={t('common.processing')}
              aria-label={t('settings.audit.undoLabel', { what: entry.what })}
              onClick={handleUndo}
              className="px-3"
            >
              <ArrowCounterClockwise aria-hidden size={16} className="shrink-0" />
              <span>{t('audit.action.undo')}</span>
            </Button>
          )}
          {showAskNext && (
            <Button
              variant="ghost"
              loading={busy}
              loadingLabel={t('common.processing')}
              aria-label={t('settings.audit.askNextTimeLabel', { what: entry.what })}
              onClick={handleAskNextTime}
              className="px-3"
            >
              {t('audit.action.askNextTime')}
            </Button>
          )}
          {shouldShowWorkerApproval(entry) && (
            <a
              href={settingsPath('workers')}
              onClick={onLinkClick(settingsPath('workers'), openedFrom())}
              aria-label={t('audit.action.changeWorkerApprovalLabel', { runtime: actor })}
              className={buttonClass('ghost', 'px-3')}
            >
              {t('audit.action.changeWorkerApproval')}
            </a>
          )}
          {showRevokeRule && (
            <Button
              variant="ghost"
              loading={busy}
              loadingLabel={t('common.revoking')}
              aria-label={t('settings.askRules.revokeLabel', { what: entry.what })}
              onClick={handleRevokeRule}
              className="px-3"
            >
              {t('audit.action.revokeRule')}
            </Button>
          )}
        </div>
      </div>
      <Alert message={error} />
    </div>
  );
}

function AuditGroupCard({
  group,
  waitingApprovals,
  onEntryUpdated,
  onAskRuleRevoked,
}: {
  group: AuditTaskGroup;
  waitingApprovals: readonly Approval[];
  onEntryUpdated: (entry: AuditEntry) => void;
  onAskRuleRevoked: (ruleId: number) => void;
}) {
  const { openTaskPanel } = useShell();
  const now = useNow(60_000);
  const [wsOpen, setWsOpen] = useState(false);
  const headingId = useId();
  const { autoNonWorkspace, workspace, other } = useMemo(
    () => partitionGroupEntries(group.entries),
    [group.entries],
  );
  const hasModelAuto = autoNonWorkspace.every((entry) => entry.allowReason === 'approval-model');
  const actorLabel = group.actor ? formatActorLabel(group.actor) : undefined;
  const countLabel = actorLabel
    ? t('settings.audit.groupActorSteps', { actor: actorLabel, count: group.entries.length })
    : t('settings.audit.groupSteps', { count: group.entries.length });

  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-3">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 px-1">
        <h3
          id={headingId}
          className="min-w-0 flex-1 text-body font-semibold [overflow-wrap:anywhere] text-text-primary"
        >
          {group.taskId ? (
            <a
              href={taskPath(group.taskId)}
              onClick={(event) => {
                if (
                  event.button !== 0 ||
                  event.metaKey ||
                  event.ctrlKey ||
                  event.shiftKey ||
                  event.altKey
                )
                  return;
                event.preventDefault();
                openTaskPanel(group.taskId!, 'settings');
              }}
              className="inline-flex min-h-11 max-w-full items-center [overflow-wrap:anywhere] hover:underline"
            >
              {group.title}
            </a>
          ) : (
            group.title
          )}
        </h3>
        <span className="shrink-0 text-secondary text-text-secondary">{countLabel}</span>
      </div>

      <div className={`${cardClass} flex flex-col overflow-hidden px-4 pt-1 pb-2 tablet:px-6`}>
        {autoNonWorkspace.length > 0 && (
          <div className="flex flex-col">
            <span className="pt-2 text-caption font-medium text-text-muted">
              {t(hasModelAuto ? 'settings.audit.autoSubgroup' : 'settings.audit.ruleSubgroup', {
                count: autoNonWorkspace.length,
              })}
            </span>
            {autoNonWorkspace.map((entry, idx) => (
              <AuditStepRow
                key={entry.id}
                entry={entry}
                now={now}
                divider={idx > 0}
                onEntryUpdated={onEntryUpdated}
                onAskRuleRevoked={onAskRuleRevoked}
              />
            ))}
          </div>
        )}

        {workspace.length > 0 && (
          <div
            className={
              'flex flex-col ' + (autoNonWorkspace.length > 0 ? 'mt-1 border-t border-line' : '')
            }
          >
            <button
              type="button"
              aria-expanded={wsOpen}
              onClick={() => setWsOpen((open) => !open)}
              className="flex min-h-12 w-full cursor-pointer items-center gap-2 py-2 text-left text-secondary text-text-secondary transition-colors hover:text-text-primary"
            >
              <span className="flex-1">
                {t('settings.audit.workspaceGroup', { count: workspace.length })}
              </span>
              <CaretRight
                aria-hidden
                size={16}
                className={
                  'shrink-0 transition-transform motion-reduce:transition-none ' +
                  (wsOpen ? 'rotate-90' : '')
                }
              />
            </button>
            {wsOpen && (
              <div className="flex flex-col">
                {workspace.map((entry, idx) => (
                  <AuditStepRow
                    key={entry.id}
                    entry={entry}
                    now={now}
                    divider={idx > 0}
                    compact
                    onEntryUpdated={onEntryUpdated}
                    onAskRuleRevoked={onAskRuleRevoked}
                  />
                ))}
              </div>
            )}
          </div>
        )}

        {other.length > 0 && (
          <div
            className={
              'flex flex-col ' +
              (autoNonWorkspace.length > 0 || workspace.length > 0
                ? 'mt-1 border-t border-line'
                : '')
            }
          >
            {other.map((entry, idx) => (
              <AuditStepRow
                key={entry.id}
                entry={entry}
                now={now}
                divider={idx > 0}
                onEntryUpdated={onEntryUpdated}
                onAskRuleRevoked={onAskRuleRevoked}
              />
            ))}
          </div>
        )}

        {waitingApprovals.map((approval) => {
          const approvalHref = `${PATHS.today}?approval=${encodeURIComponent(approval.id)}`;
          return (
            <a
              key={approval.id}
              href={group.taskId ? taskPath(group.taskId) : approvalHref}
              onClick={(event) => {
                if (
                  event.button !== 0 ||
                  event.metaKey ||
                  event.ctrlKey ||
                  event.shiftKey ||
                  event.altKey
                )
                  return;
                event.preventDefault();
                if (group.taskId) openTaskPanel(group.taskId, 'settings');
                else navigateTo(approvalHref, 'settings');
              }}
              className="mt-1 flex min-h-14 items-center gap-3 border-t border-line py-2 text-text-primary transition-colors hover:opacity-80"
            >
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="font-medium [overflow-wrap:anywhere]">
                  {t('settings.audit.askedPrefix', { what: approval.what })}
                </span>
                <span className="text-secondary [overflow-wrap:anywhere] text-status-needs-you">
                  {approval.why
                    ? `${approval.why} · ${t('settings.audit.waitingDecision')}`
                    : t('settings.audit.waitingDecision')}
                </span>
              </span>
              <span className="shrink-0 text-secondary font-medium text-accent">
                {t('settings.audit.viewAndDecide')}
              </span>
            </a>
          );
        })}
      </div>
    </section>
  );
}

export function AuditTrail({
  settings,
  approvals,
  initialRange = 'all',
  initialFilter = 'all',
}: {
  settings: Settings | undefined;
  approvals: Record<string, Approval>;
  initialRange?: 'all' | 'today';
  initialFilter?: AuditFilter;
}) {
  const [filter, setFilter] = useState<AuditFilter>(initialFilter);
  const [range, setRange] = useState<'all' | 'today'>(initialRange);
  const [query, setQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [groups, setGroups] = useState<AuditTaskGroup[] | undefined>();
  const [todayAutoCount, setTodayAutoCount] = useState<number | undefined>();
  const [todayBody, setTodayBody] = useState<string | undefined>();
  const [nextBefore, setNextBefore] = useState<number | undefined>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const requestRef = useRef(0);
  const criteriaRef = useRef('');

  useEffect(() => {
    setRange(initialRange);
  }, [initialRange]);

  useEffect(() => {
    const trimmed = query.trim();
    if (trimmed === '') {
      setDebouncedQuery('');
      return;
    }
    const timer = window.setTimeout(() => setDebouncedQuery(trimmed), 200);
    return () => window.clearTimeout(timer);
  }, [query]);

  // Keep today's auto-allowed count in sync using the same client-core definition as Today.
  useEffect(() => {
    let active = true;
    void fetchTodayAutoAllowedSummary((q) => auditPage(q)).then((res) => {
      if (!active || !res.ok) return;
      setTodayAutoCount(res.value.count);
      setTodayBody(todayAutoAllowedBody(res.value));
    });
    return () => {
      active = false;
    };
  }, [settings]);

  const load = useCallback(
    (
      criteria: { filter: AuditFilter; q: string; range: 'all' | 'today' },
      before: number | undefined,
      replace: boolean,
    ) => {
      const seq = ++requestRef.current;
      setLoading(true);
      void fetchGroupedAudit({
        ...(before === undefined ? {} : { before }),
        filter: criteria.filter,
        ...(criteria.q ? { q: criteria.q } : {}),
        range: criteria.range,
      }).then((res) => {
        if (seq !== requestRef.current) return;
        setLoading(false);
        setError(problem(res, t('settings.loadFailed')));
        if (!res.ok) return;
        const incoming = res.value.groups ?? [];
        if (before !== undefined) {
          setGroups((prev) => mergeAuditGroups(prev ?? [], incoming));
          setNextBefore(res.value.nextBefore);
        } else if (replace) {
          setGroups(incoming);
          setNextBefore(res.value.nextBefore);
        } else {
          setGroups(incoming);
          setNextBefore((current) => (current === undefined ? res.value.nextBefore : current));
        }
      });
    },
    [],
  );

  useEffect(() => {
    const key = `${filter}\0${debouncedQuery}\0${range}`;
    const changed = criteriaRef.current !== key;
    criteriaRef.current = key;
    if (changed) {
      setGroups(undefined);
      setNextBefore(undefined);
    }
    load({ filter, q: debouncedQuery, range }, undefined, changed);
  }, [filter, debouncedQuery, range, settings, load]);

  const filterOptions = useMemo<readonly SegmentedOption<AuditFilter>[]>(
    () => [
      { value: 'all', label: t('settings.audit.filterAll') },
      { value: 'auto', label: t('settings.audit.filterAuto') },
      { value: 'outside', label: t('settings.audit.filterOutside') },
      { value: 'attention', label: t('settings.audit.filterAttention') },
    ],
    [],
  );

  const waitingByTask = useMemo(() => {
    const map = new Map<string, Approval[]>();
    for (const approval of Object.values(approvals)) {
      if (approval.state !== 'waiting' || !approval.taskId) continue;
      const list = map.get(approval.taskId) ?? [];
      list.push(approval);
      map.set(approval.taskId, list);
    }
    return map;
  }, [approvals]);

  const handleEntryUpdated = useCallback((updated: AuditEntry) => {
    setGroups((prev) => (prev ? replaceEntryInGroups(prev, updated) : prev));
  }, []);

  const handleAskRuleRevoked = useCallback((ruleId: number) => {
    setGroups((prev) => (prev ? clearAskRuleInGroups(prev, ruleId) : prev));
  }, []);

  const filtered = filter !== 'all' || debouncedQuery !== '';
  const showTodaySummary =
    filter !== 'attention' &&
    debouncedQuery === '' &&
    ((todayAutoCount ?? 0) > 0 || range === 'today');
  const segmentedValue: AuditFilter =
    filter === 'failed' || filter === 'denied' ? 'attention' : filter;

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <SegmentedControl
          aria-label={t('settings.audit.filterGroupLabel')}
          options={filterOptions}
          value={segmentedValue}
          onChange={setFilter}
        />
        <div className="flex min-h-11 min-w-44 flex-1 items-center gap-2 rounded-button border border-line bg-surface-card px-3 transition-colors focus-within:outline-2 focus-within:-outline-offset-2 focus-within:outline-accent tablet:max-w-64">
          <MagnifyingGlass aria-hidden size={16} className="shrink-0 text-text-muted" />
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={t('settings.audit.searchPlaceholder')}
            aria-label={t('settings.audit.searchPlaceholder')}
            className="min-h-11 min-w-0 flex-1 bg-transparent text-secondary text-text-primary placeholder:text-text-muted focus:outline-none"
          />
          {query && (
            <button
              type="button"
              onClick={() => setQuery('')}
              aria-label={t('a11y.clearSearch')}
              title={t('a11y.clearSearch')}
              className="-mr-2 flex size-11 items-center justify-center rounded-row text-text-muted transition-colors hover:bg-surface-sunken hover:text-text-primary"
            >
              <X aria-hidden size={16} />
            </button>
          )}
        </div>
      </div>

      {showTodaySummary && (
        <div className="flex flex-col gap-1 pt-2">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <span className="text-heading font-semibold text-text-primary">
              {t('settings.audit.todayHeading', { count: todayAutoCount ?? 0 })}
            </span>
            {range === 'today' && (
              <Button variant="ghost" onClick={() => setRange('all')} className="px-2">
                {t('settings.audit.viewAllRange')}
              </Button>
            )}
          </div>
          {todayBody && <span className="text-secondary text-text-secondary">{todayBody}</span>}
        </div>
      )}

      {groups === undefined ? (
        error && !loading ? null : (
          <div aria-busy className={`${cardClass} overflow-hidden`}>
            <SkeletonRows />
          </div>
        )
      ) : groups.length === 0 ? (
        <p className="text-secondary text-text-secondary">
          {filtered ? t('settings.audit.filterEmpty') : t('settings.audit.empty')}
        </p>
      ) : (
        <div className="flex flex-col gap-6">
          {groups.map((group) => (
            <AuditGroupCard
              key={group.key}
              group={group}
              waitingApprovals={
                filter === 'all' && group.taskId ? (waitingByTask.get(group.taskId) ?? []) : []
              }
              onEntryUpdated={handleEntryUpdated}
              onAskRuleRevoked={handleAskRuleRevoked}
            />
          ))}
        </div>
      )}

      {nextBefore !== undefined && (
        <Button
          variant="secondary"
          loading={loading}
          loadingLabel={t('settings.audit.loadingMore')}
          onClick={() => load({ filter, q: debouncedQuery, range }, nextBefore, false)}
          className="self-start"
        >
          {t('settings.audit.more')}
        </Button>
      )}

      <a
        href={settingsPath('approvals')}
        onClick={onLinkClick(settingsPath('approvals'))}
        className={buttonClass('link', 'min-h-11 self-start')}
      >
        <span>{t('settings.audit.changeApprovalMode')}</span>
        <CaretRight aria-hidden size={16} className="shrink-0" />
      </a>

      <Alert message={error} />
    </div>
  );
}
