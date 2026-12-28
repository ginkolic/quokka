// Living Quokka top anchor, organic in-place Peek/Full Hub (desktop/tablet), and 1:1 Left Desk
// content (phone-width web) (DESIGN 2, 4, 8, 9, 11, 14).
// - Zero permanent sidebar; connection status appears only when disconnected, reconnecting, or
//   signed out; the single NeedsYouCount badge is passed from app.tsx so only one count badge
//   exists in the entire web app.
import {
  approvalRuntimeLabel,
  dismissItem,
  ended,
  groupTasks,
  hasNewReport,
  isConversationApproval,
  isNoticeItem,
  memoryView,
  routineReports,
  taskLine,
  taskRowTime,
} from '@quokka/client-core';
import type { NeedsYouState, RoutineWithReport } from '@quokka/client-core';
import type { Approval, MemoryNode, NeedsYouItem, Task } from '@quokka/protocol';
import { t } from '@quokka/strings';
import {
  ArrowLeft,
  Brain,
  CaretRight,
  ChatCircle,
  FileText,
  GearSix,
  ListChecks,
  MagnifyingGlass,
  Repeat,
  WarningCircle,
  X,
  XCircle,
} from '@phosphor-icons/react';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import { floorKind } from './approval-card.tsx';
import { BrandMark, QuokkaEatingMark } from './brand-mark.tsx';
import { StatusMark } from './task-parts.tsx';
import { Alert, Button, WorkingRing } from './ui.tsx';
import { useAppearance } from '../lib/appearance.ts';
import { preloadRoute } from '../lib/page-loaders.ts';
import {
  backLinkTarget,
  navigateTo,
  onBackLinkClick,
  onLinkClick,
  openedFrom,
  pathMatchesPlace,
  PATHS,
  PLACE_LABEL_KEYS,
  routineReportPath,
  settingsPath,
  taskPath,
  type PagePlace,
  type Place,
  type Route,
} from '../lib/router.ts';
import {
  buildSearchGroups,
  openSearchItem,
  type SearchGroupKind,
  type SearchItem,
} from '../lib/search.ts';
import { useShell, type TopBarSlot } from '../lib/shell-context.ts';
import { resolveQuokkaAnchorState, shortcutLabel } from '../lib/shell-nav.ts';
import { stripTrailingPeriod } from '../lib/report-helpers.ts';
import { relativeTime } from '../lib/time.ts';

export type HubMode = 'closed' | 'peek' | 'full';

const HOVER_OPEN_MS = 170;
const HOVER_CLOSE_MS = 140;
/** How many more ended tasks each press of 显示更早的 adds. */
const EARLIER_STEP = 10;

const SEARCH_GROUP_ICON: Record<SearchGroupKind, typeof ListChecks> = {
  tasks: ListChecks,
  chat: ChatCircle,
  reports: FileText,
  routines: Repeat,
  memory: Brain,
  settings: GearSix,
};

function useSearchMemories(
  active: boolean,
  connection: NeedsYouState['connection'],
  settings: NeedsYouState['settings'],
): MemoryNode[] {
  const [memories, setMemories] = useState<MemoryNode[]>([]);
  useEffect(() => {
    if (!active || connection !== 'live') return;
    let cancelled = false;
    void memoryView().then((res) => {
      if (!cancelled && res.ok) setMemories(res.value.nodes);
    });
    return () => {
      cancelled = true;
    };
  }, [active, connection, settings]);
  return memories;
}

function anchorAriaLabel(
  state: NeedsYouState,
  anchor: ReturnType<typeof resolveQuokkaAnchorState>,
): string {
  if (anchor.kind === 'offline' || anchor.kind === 'signed-out') {
    return t('shell.hub.ariaOffline');
  }
  if (anchor.kind === 'needs-you') {
    if (anchor.runningCount > 0 || anchor.replying) {
      const summary =
        anchor.workingTitle ??
        (anchor.runningCount > 1
          ? t('shell.hub.workingCount', { count: anchor.runningCount })
          : t('shell.hub.replying'));
      return t('shell.hub.ariaNeedsYouWorking', { summary, count: anchor.needsYouCount });
    }
    return t('shell.hub.ariaNeedsYou', { count: anchor.needsYouCount });
  }
  if (anchor.kind === 'working') {
    const summary =
      anchor.workingTitle ??
      (anchor.runningCount > 1
        ? t('shell.hub.workingCount', { count: anchor.runningCount })
        : t('shell.hub.replying'));
    return t('shell.hub.ariaWorking', { summary });
  }
  if (anchor.kind === 'new-report') return t('shell.hub.ariaNewReport');
  return state.connection === 'live' ? t('shell.hub.aria') : t('shell.hub.ariaOffline');
}

function splitHubData(state: NeedsYouState) {
  const items = state.items ?? [];
  const { active, ended: done } = groupTasks(state.tasks);
  const runningTasks = active.filter((task) => task.status !== 'waiting');
  const waitingTasks = active.filter((task) => task.status === 'waiting');
  const recentEnded = [...done].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return { items, runningTasks, waitingTasks, recentEnded };
}

function itemLabel(item: NeedsYouItem, approvals: Record<string, Approval>): string {
  const approval = item.approvalId ? approvals[item.approvalId] : undefined;
  return approval?.what ?? item.title;
}

function itemSubline(item: NeedsYouItem, approvals: Record<string, Approval>): string {
  const approval = item.approvalId ? approvals[item.approvalId] : undefined;
  if (approval)
    return t('task.p4.approvalMeta', {
      effect: approval.confirmFloor ? floorKind(approval) : approvalRuntimeLabel(approval),
      why: t(approval.reversible ? 'approval.reversible' : 'approval.irreversible'),
    });
  return item.why || '';
}

function HubOfflineNotice({
  connection,
  currentPlace,
  onNavigate,
}: {
  connection: NeedsYouState['connection'];
  currentPlace: Place;
  onNavigate: () => void;
}) {
  if (connection === 'live' || connection === 'connecting') return null;
  const signedOut = connection === 'signedOut';
  return (
    <div
      role="status"
      className="flex items-start gap-3 rounded-card border border-line bg-surface-sunken px-3.5 py-3"
    >
      {signedOut ? (
        <WarningCircle aria-hidden size={18} className="mt-0.5 shrink-0 text-status-failed" />
      ) : (
        <span className="mt-1 shrink-0">
          <WorkingRing size="xs" tone="needsYou" />
        </span>
      )}
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="text-secondary font-semibold text-text-primary">
          {signedOut ? t('shell.hub.signedOutTitle') : t('shell.hub.offlineTitle')}
        </span>
        {!signedOut && (
          <span className="text-caption text-text-secondary">{t('shell.hub.offlineBody')}</span>
        )}
      </div>
      <Button
        variant="secondary"
        onPointerEnter={() => preloadRoute(settingsPath('devices'))}
        onFocus={() => preloadRoute(settingsPath('devices'))}
        onClick={() => {
          onNavigate();
          navigateTo(
            settingsPath('devices'),
            currentPlace === 'settings' ? openedFrom() : currentPlace,
          );
        }}
        className="min-h-9 shrink-0 px-3"
      >
        {t('shell.hub.openDevices')}
      </Button>
    </div>
  );
}

/** A reminder only has to be seen: it opens like the others, and is put away right here. */
function HubNoticeRow({
  item,
  title,
  sub,
  offline,
  onOpen,
}: {
  item: NeedsYouItem;
  title: string;
  sub: string | undefined;
  offline: boolean;
  onOpen: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const acknowledge = () => {
    setBusy(true);
    setError(undefined);
    void dismissItem(item.id).then((result) => {
      // On success the row leaves through the event stream.
      if (result.ok) return;
      setBusy(false);
      setError(
        result.status === 0
          ? t('needsYou.actOffline')
          : (result.message ?? t('needsYou.itemFailed')),
      );
    });
  };
  return (
    <li className="flex flex-col gap-1">
      <div className="flex min-h-11 items-center gap-2 rounded-row pr-2 transition-colors hover:bg-surface-sunken">
        <button
          type="button"
          onClick={onOpen}
          className="flex min-h-11 min-w-0 flex-1 cursor-pointer items-center gap-3 rounded-row py-2 pl-3 text-left"
        >
          <span aria-hidden className="size-2 shrink-0 rounded-full bg-status-needs-you" />
          <span className="flex min-w-0 flex-1 flex-col">
            <span className="truncate text-secondary font-semibold text-text-primary">{title}</span>
            {sub && <span className="truncate text-caption text-text-secondary">{sub}</span>}
          </span>
        </button>
        <Button
          variant="ghost"
          loading={busy}
          loadingLabel={t('common.processing')}
          disabled={offline}
          onClick={acknowledge}
          className="shrink-0 px-3"
        >
          {t('needsYou.acknowledge')}
        </Button>
      </div>
      <Alert message={error} />
    </li>
  );
}

/** The latest report of one routine, however often it ran: opening it reads the rest in place. */
function HubReportRow({
  routine,
  now,
  onOpen,
}: {
  routine: RoutineWithReport;
  now: number;
  onOpen: () => void;
}) {
  const { report } = routine;
  const failed = report.status === 'failed';
  return (
    <li>
      <button
        type="button"
        onPointerEnter={() => preloadRoute(routineReportPath(routine.id, report.runId))}
        onFocus={() => preloadRoute(routineReportPath(routine.id, report.runId))}
        onClick={onOpen}
        className="flex min-h-11 w-full cursor-pointer items-center gap-3 rounded-row px-3 py-2 text-left transition-colors hover:bg-surface-sunken"
      >
        <span className="flex size-4 shrink-0 items-center justify-center">
          {failed ? (
            <XCircle aria-hidden size={16} className="text-status-failed" />
          ) : (
            <FileText aria-hidden size={16} className="text-text-muted" />
          )}
        </span>
        <span className="flex min-w-0 flex-1 flex-col">
          <span
            className={
              'truncate text-secondary text-text-primary ' +
              (report.unread ? 'font-semibold' : 'font-medium')
            }
          >
            {routine.title}
          </span>
          <span
            className={
              'truncate text-caption ' + (failed ? 'text-status-failed' : 'text-text-secondary')
            }
          >
            {stripTrailingPeriod(report.summary)}
          </span>
        </span>
        <span className="shrink-0 text-caption text-text-muted tabular-nums">
          {report.unread && (
            <span className="font-medium text-text-primary">{t('routines.p5.newIssue')} · </span>
          )}
          {relativeTime(report.at, now)}
        </span>
      </button>
    </li>
  );
}

function HubOverviewBody({
  state,
  now,
  compact,
  currentPlace,
  onClose,
}: {
  state: NeedsYouState;
  now: number;
  compact: boolean;
  currentPlace: Place;
  onClose: () => void;
}) {
  const { openTaskPanel, openReport } = useShell();
  const { items, runningTasks, waitingTasks, recentEnded } = useMemo(
    () => splitHubData(state),
    [state],
  );
  const reports = useMemo(() => routineReports(state.routines), [state.routines]);

  const maxNeedsYou = compact ? 2 : 4;
  const [earlier, setEarlier] = useState(0);
  const maxEnded = compact ? 2 : 4 + earlier;

  // Approvals, questions, reviews and CI failures keep their own row; the other GitHub
  // notifications share one, so they never push those out of the hub.
  const grouped = items.filter(
    (item) =>
      item.source === 'github' && !item.approvalId && !item.taskId && item.action !== 'fix-ci',
  );
  const groupGithub = !compact && grouped.length > 2;
  const single = groupGithub ? items.filter((item) => !grouped.includes(item)) : items;
  const shownNeeds = single.slice(0, maxNeedsYou);
  // Waiting tasks whose Needs you card sits below the top preview slice stay reachable in Active
  // instead of vanishing from the hub (DESIGN 2).
  const shownNeedsTaskIds = new Set<string>();
  for (const item of shownNeeds) {
    if (item.taskId && item.taskId !== 'assistant') shownNeedsTaskIds.add(item.taskId);
    const approval = item.approvalId ? state.approvals[item.approvalId] : undefined;
    if (approval?.taskId && approval.taskId !== 'assistant') {
      shownNeedsTaskIds.add(approval.taskId);
    }
  }
  const activeHubTasks = [
    ...runningTasks,
    ...waitingTasks.filter((task) => !shownNeedsTaskIds.has(task.id)),
  ];
  // The full hub lists every active task: there is no separate task list to fall back on.
  const shownRunning = compact ? activeHubTasks.slice(0, 2) : activeHubTasks;
  // Every unread report has its row; read ones only fill up to the usual four.
  const unreadReports = reports.filter((r) => r.report.unread).length;
  const shownReports = reports.slice(
    0,
    compact ? Math.min(2, unreadReports) : Math.max(4, unreadReports),
  );
  const shownEnded =
    compact && (shownNeeds.length > 0 || shownRunning.length > 0 || shownReports.length > 0)
      ? []
      : recentEnded.slice(0, maxEnded);

  const hasEventSourceItems = items.some((item) => !item.approvalId && !item.taskId);
  const showAllNeedsLink = !compact && (items.length > maxNeedsYou || hasEventSourceItems);

  const openNeedsItem = (item: NeedsYouItem) => {
    onClose();
    const approval = item.approvalId ? state.approvals[item.approvalId] : undefined;
    if (approval) {
      if (isConversationApproval(approval)) {
        navigateTo(PATHS.chat, currentPlace);
        return;
      }
      if (approval.taskId && approval.taskId !== 'assistant') {
        openTaskPanel(approval.taskId, currentPlace);
        return;
      }
      navigateTo(`${PATHS.today}?approval=${encodeURIComponent(approval.id)}`, currentPlace);
      return;
    }
    if (item.taskId && item.taskId !== 'assistant') {
      openTaskPanel(item.taskId, currentPlace);
      return;
    }
    navigateTo(PATHS.today, currentPlace);
  };

  const openTask = (task: Task) => {
    onClose();
    openTaskPanel(task.id, currentPlace);
  };

  return (
    <div className="flex flex-col gap-3">
      <HubOfflineNotice
        connection={state.connection}
        currentPlace={currentPlace}
        onNavigate={onClose}
      />

      {items.length > 0 && (
        <section aria-label={t('shell.hub.needsYou')} className="flex flex-col gap-1">
          <div className="flex items-center justify-between gap-2 px-1">
            <span className="text-secondary font-semibold text-text-secondary">
              {t('shell.hub.needsYou')}
            </span>
            {showAllNeedsLink && (
              <a
                href={PATHS.today}
                onClick={(event) => {
                  onClose();
                  onLinkClick('today', currentPlace)(event);
                }}
                className="-my-2 inline-flex min-h-11 items-center gap-0.5 text-secondary font-medium text-text-secondary transition-colors hover:text-text-primary"
              >
                <span>{t('shell.hub.allNeedsYou')}</span>
                <CaretRight aria-hidden size={12} />
              </a>
            )}
          </div>
          <ul className="flex flex-col divide-y divide-line">
            {shownNeeds.map((item) => {
              const title = itemLabel(item, state.approvals);
              const sub = itemSubline(item, state.approvals);
              if (isNoticeItem(item)) {
                return (
                  <HubNoticeRow
                    key={item.id}
                    item={item}
                    title={title}
                    sub={sub}
                    offline={state.connection !== 'live'}
                    onOpen={() => openNeedsItem(item)}
                  />
                );
              }
              return (
                <li key={item.id}>
                  <button
                    type="button"
                    onClick={() => openNeedsItem(item)}
                    className="flex min-h-11 w-full cursor-pointer items-center gap-3 rounded-row px-3 py-2 text-left transition-colors hover:bg-surface-sunken"
                  >
                    <span
                      aria-hidden
                      className="size-2 shrink-0 rounded-full bg-status-needs-you"
                    />
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className="truncate text-secondary font-semibold text-text-primary">
                        {title}
                      </span>
                      {sub && (
                        <span className="truncate text-caption text-text-secondary">{sub}</span>
                      )}
                    </span>
                    <span className="shrink-0 text-caption text-text-muted tabular-nums">
                      {relativeTime(item.createdAt, now)}
                    </span>
                  </button>
                </li>
              );
            })}
            {groupGithub && (
              <li>
                <a
                  href={PATHS.today}
                  onClick={(event) => {
                    onClose();
                    onLinkClick('today', currentPlace)(event);
                  }}
                  className="flex min-h-11 w-full items-center gap-3 rounded-row px-3 py-2 transition-colors hover:bg-surface-sunken"
                >
                  <span aria-hidden className="size-2 shrink-0 rounded-full bg-status-needs-you" />
                  <span className="min-w-0 flex-1 truncate text-secondary font-semibold text-text-primary">
                    {t('shell.hub.moreGithub', { count: grouped.length })}
                  </span>
                  <CaretRight aria-hidden size={14} className="shrink-0 text-text-muted" />
                </a>
              </li>
            )}
          </ul>
        </section>
      )}

      {shownRunning.length > 0 && (
        <section aria-label={t('shell.hub.inProgress')} className="flex flex-col gap-1">
          <div className="flex items-center justify-between gap-2 px-1">
            <span className="text-secondary font-semibold text-text-secondary">
              {t('shell.hub.inProgress')}
            </span>
          </div>
          <ul className="flex flex-col divide-y divide-line">
            {shownRunning.map((task) => {
              const step = taskLine(task) || t(`task.status.${task.status}`);
              const when = taskRowTime(task, now).short;
              return (
                <li key={task.id}>
                  <button
                    type="button"
                    onPointerEnter={() => preloadRoute(taskPath(task.id))}
                    onFocus={() => preloadRoute(taskPath(task.id))}
                    onClick={() => openTask(task)}
                    className="flex min-h-11 w-full cursor-pointer items-center gap-3 rounded-row px-3 py-2 text-left transition-colors hover:bg-surface-sunken"
                  >
                    <span className="flex size-4 shrink-0 items-center justify-center">
                      <StatusMark status={task.status} />
                    </span>
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className="truncate text-secondary font-medium text-text-primary">
                        {task.title}
                      </span>
                      <span className="truncate text-caption text-text-secondary">{step}</span>
                    </span>
                    <span className="shrink-0 text-caption text-text-muted tabular-nums">
                      {when}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        </section>
      )}

      {shownReports.length > 0 && (
        <section aria-label={t('nav.routines')} className="flex flex-col gap-1">
          <div className="flex items-center justify-between gap-2 px-1">
            <span className="text-secondary font-semibold text-text-secondary">
              {t('nav.routines')}
            </span>
            {!compact && (
              <a
                href={PATHS.routines}
                onPointerEnter={() => preloadRoute(PATHS.routines)}
                onFocus={() => preloadRoute(PATHS.routines)}
                onClick={(event) => {
                  onClose();
                  onLinkClick('routines', currentPlace)(event);
                }}
                className="-my-2 inline-flex min-h-11 items-center gap-0.5 text-secondary font-medium text-text-secondary transition-colors hover:text-text-primary"
              >
                <span>{t('shell.hub.allRoutines')}</span>
                <CaretRight aria-hidden size={12} />
              </a>
            )}
          </div>
          <ul className="flex flex-col divide-y divide-line">
            {shownReports.map((routine) => (
              <HubReportRow
                key={routine.id}
                routine={routine}
                now={now}
                onOpen={() => {
                  onClose();
                  openReport(routine.id, routine.report.runId, currentPlace);
                }}
              />
            ))}
          </ul>
        </section>
      )}

      {(!compact ||
        shownEnded.length > 0 ||
        (shownNeeds.length === 0 && shownRunning.length === 0 && shownReports.length === 0)) && (
        <section aria-label={t('shell.hub.recentEnded')} className="flex flex-col gap-1">
          <div className="flex items-center justify-between gap-2 px-1">
            <span className="text-secondary font-semibold text-text-secondary">
              {t('shell.hub.recentEnded')}
            </span>
          </div>
          {shownEnded.length === 0 ? (
            <p className="px-3 py-2 text-secondary text-text-muted">{t('shell.hub.emptyTasks')}</p>
          ) : (
            <ul className="flex flex-col divide-y divide-line">
              {shownEnded.map((task) => {
                const line = taskLine(task) || t(`task.status.${task.status}`);
                const when = relativeTime(task.updatedAt, now);
                return (
                  <li key={task.id}>
                    <button
                      type="button"
                      onClick={() => openTask(task)}
                      className="flex min-h-11 w-full cursor-pointer items-center gap-3 rounded-row px-3 py-2 text-left transition-colors hover:bg-surface-sunken"
                    >
                      <span className="flex size-4 shrink-0 items-center justify-center">
                        <StatusMark status={task.status} />
                      </span>
                      <span className="flex min-w-0 flex-1 flex-col">
                        <span className="truncate text-secondary font-medium text-text-primary">
                          {task.title}
                        </span>
                        <span className="truncate text-caption text-text-secondary">{line}</span>
                      </span>
                      <span className="shrink-0 text-caption text-text-muted tabular-nums">
                        {when}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
          {!compact && recentEnded.length > maxEnded && (
            <button
              type="button"
              onClick={() => setEarlier((count) => count + EARLIER_STEP)}
              className="min-h-11 w-full cursor-pointer rounded-row px-3 text-left text-secondary font-medium text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary"
            >
              {t('shell.hub.showEarlier')}
            </button>
          )}
        </section>
      )}
    </div>
  );
}

function HubSearchResults({
  groups,
  flatItems,
  activeIndex,
  loading,
  onHoverIndex,
  onSelect,
}: {
  groups: ReturnType<typeof buildSearchGroups>;
  flatItems: SearchItem[];
  activeIndex: number;
  loading: boolean;
  onHoverIndex: (idx: number) => void;
  onSelect: (item: SearchItem) => void;
}) {
  if (loading && flatItems.length === 0) {
    return <p className="px-3 py-4 text-secondary text-text-muted">{t('needsYou.loading')}</p>;
  }
  if (flatItems.length === 0) {
    return <p className="px-3 py-4 text-secondary text-text-secondary">{t('command.empty')}</p>;
  }

  let runningIndex = 0;
  return (
    <div role="listbox" aria-label={t('command.open')} className="flex flex-col gap-3">
      {groups.map((group) => {
        const Icon = SEARCH_GROUP_ICON[group.kind];
        return (
          <div key={group.kind} className="flex flex-col gap-0.5">
            <div className="px-2 py-0.5 text-caption font-medium text-text-muted">
              {group.label}
            </div>
            {group.items.map((item) => {
              const idx = runningIndex++;
              const selected = idx === activeIndex;
              return (
                <button
                  key={item.id}
                  id={`qk-hub-opt-${idx}`}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  onMouseEnter={() => onHoverIndex(idx)}
                  onClick={() => onSelect(item)}
                  className={
                    'flex min-h-11 w-full cursor-pointer items-center gap-3 rounded-row px-3 py-2 text-left transition-colors ' +
                    (selected ? 'bg-surface-sunken text-text-primary' : 'hover:bg-surface-sunken')
                  }
                >
                  <Icon aria-hidden size={18} className="shrink-0 text-text-muted" />
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="truncate text-secondary font-medium text-text-primary">
                      {item.title}
                    </span>
                    {item.detail && (
                      <span className="truncate text-caption text-text-secondary">
                        {item.detail}
                      </span>
                    )}
                  </span>
                  {item.when && (
                    <span className="shrink-0 text-caption text-text-muted tabular-nums">
                      {item.when}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        );
      })}
    </div>
  );
}

/**
 * Centered Living Quokka top bar (desktop, tablet, and phone-width web):
 * - Calm `BrandMark` at rest, `QuokkaEatingMark` + live summary when working, single amber
 *   `NeedsYouCount` badge when items wait, and quiet disconnect cue ONLY when offline/signed out.
 * - Desktop/tablet: hover ~170ms peeks in place; click or `Cmd/Ctrl+K` unfolds full pure hub
 *   (Search + Needs you + In progress + routine reports + Recent ended, never Settings).
 * - Phone-width web: tap opens the 1:1 Right-Push Left Desk.
 */
export function QuokkaTopBar({
  route,
  state,
  now,
  titleBar,
  reserveWindowControls,
  activeTaskId,
  topBar,
  hubMode,
  onHubModeChange,
  onOpenPhoneDesk,
  needsYouBadge,
}: {
  route: Route;
  state: NeedsYouState;
  now: number;
  titleBar?: 'mac-inset' | 'win-overlay' | 'native' | undefined;
  reserveWindowControls?: boolean;
  /** Task currently open on screen (full page or side panel), omitted from center anchor copy. */
  activeTaskId?: string | undefined;
  /** Page-contributed scroll hairline, inline scrolled title, and right-slot control. */
  topBar?: TopBarSlot | undefined;
  hubMode: HubMode;
  onHubModeChange: (mode: HubMode) => void;
  onOpenPhoneDesk: () => void;
  /** The single NeedsYouCount rendered in app.tsx (DESIGN 2: one count only). */
  needsYouBadge: ReactNode;
}) {
  const { openTaskPanel, openReport } = useShell();
  const { readingWidth } = useAppearance();
  const wideReading = readingWidth === 'wide';
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const anchorBtnRef = useRef<HTMLButtonElement>(null);
  const hubResultsRef = useRef<HTMLDivElement>(null);
  const openTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const needsYouCount = state.items?.length ?? 0;
  const replying = Boolean(state.assistant?.replying);
  const newReport = hasNewReport(state.routines);
  const anchor = useMemo(
    () =>
      resolveQuokkaAnchorState({
        connection: state.connection,
        needsYouCount,
        tasks: state.tasks,
        replying,
        newReport,
        excludeTaskId: activeTaskId,
      }),
    [state.connection, needsYouCount, state.tasks, replying, newReport, activeTaskId],
  );

  const clearTimers = useCallback(() => {
    if (openTimerRef.current) clearTimeout(openTimerRef.current);
    if (closeTimerRef.current) clearTimeout(closeTimerRef.current);
    openTimerRef.current = undefined;
    closeTimerRef.current = undefined;
  }, []);

  useEffect(() => clearTimers, [clearTimers]);

  useEffect(() => {
    if (hubMode === 'full') {
      setQuery('');
      setActiveIndex(0);
      requestAnimationFrame(() => inputRef.current?.focus());
    }
  }, [hubMode]);

  const closeHub = useCallback(() => {
    clearTimers();
    onHubModeChange('closed');
  }, [clearTimers, onHubModeChange]);

  const searchMemories = useSearchMemories(hubMode === 'full', state.connection, state.settings);

  const groups = useMemo(
    () =>
      query.trim().length > 0
        ? buildSearchGroups({
            tasks: state.tasks,
            routines: state.routines ?? [],
            messages: state.assistant?.messages ?? [],
            memories: searchMemories,
            query,
            now,
          })
        : [],
    [state.tasks, state.routines, state.assistant?.messages, searchMemories, query, now],
  );
  const flatItems = useMemo(() => groups.flatMap((g) => g.items), [groups]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  const selectSearchItem = useCallback(
    (item: SearchItem) => {
      closeHub();
      if (item.kind === 'tasks') {
        const taskId = item.id.startsWith('task:') ? item.id.slice(5) : undefined;
        if (taskId) {
          openTaskPanel(taskId, route.place);
          return;
        }
      }
      if (item.report) {
        openReport(item.report.routineId, item.report.runId, route.place);
        return;
      }
      openSearchItem(item, route.place);
    },
    [closeHub, openTaskPanel, openReport, route.place],
  );

  const handleInputKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      if (query) {
        setQuery('');
        return;
      }
      closeHub();
      anchorBtnRef.current?.focus();
      return;
    }
    if (query.trim().length === 0) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        const container = hubResultsRef.current;
        const targets = container
          ? Array.from(container.querySelectorAll<HTMLElement>('button:not([disabled]), a[href]'))
          : [];
        if (targets.length > 0) {
          event.preventDefault();
          const target = event.key === 'ArrowDown' ? targets[0] : targets[targets.length - 1];
          target?.focus();
        }
      }
      return;
    }
    if (flatItems.length === 0) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setActiveIndex((prev) => (prev + 1) % flatItems.length);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setActiveIndex((prev) => (prev - 1 + flatItems.length) % flatItems.length);
    } else if (event.key === 'Enter') {
      const picked = flatItems[activeIndex];
      if (picked) {
        event.preventDefault();
        selectSearchItem(picked);
      }
    }
  };

  const handleHubResultsKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (query.trim().length > 0) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      closeHub();
      anchorBtnRef.current?.focus();
      return;
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    const container = hubResultsRef.current;
    if (!container) return;
    const targets = Array.from(
      container.querySelectorAll<HTMLElement>('button:not([disabled]), a[href]'),
    );
    if (targets.length === 0) return;
    const activeEl = document.activeElement as HTMLElement | null;
    const currentIdx = activeEl ? targets.indexOf(activeEl) : -1;
    if (currentIdx === -1) return;
    event.preventDefault();
    if (event.key === 'ArrowDown') {
      targets[(currentIdx + 1) % targets.length]?.focus();
    } else if (currentIdx === 0) {
      inputRef.current?.focus();
    } else {
      targets[currentIdx - 1]?.focus();
    }
  };

  const handlePointerEnter = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.pointerType === 'touch') return;
    if (closeTimerRef.current) {
      clearTimeout(closeTimerRef.current);
      closeTimerRef.current = undefined;
    }
    if (hubMode === 'closed') {
      openTimerRef.current = setTimeout(() => {
        onHubModeChange('peek');
      }, HOVER_OPEN_MS);
    }
  };

  const handlePointerLeave = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.pointerType === 'touch') return;
    if (openTimerRef.current) {
      clearTimeout(openTimerRef.current);
      openTimerRef.current = undefined;
    }
    if (hubMode === 'peek') {
      closeTimerRef.current = setTimeout(() => {
        onHubModeChange('closed');
      }, HOVER_CLOSE_MS);
    }
  };

  const handleAnchorClick = (event: ReactMouseEvent<HTMLButtonElement>) => {
    clearTimers();
    if (typeof window !== 'undefined' && window.matchMedia('(max-width: 639px)').matches) {
      onOpenPhoneDesk();
      return;
    }
    if (event.detail === 0 && hubMode === 'full') {
      onHubModeChange('closed');
      return;
    }
    onHubModeChange(hubMode === 'full' ? 'closed' : 'full');
  };

  const isSecondary = route.place !== 'chat';
  const explicitBack = backLinkTarget(route);
  const backPlace: PagePlace = explicitBack ?? 'chat';
  const backLabel = t(PLACE_LABEL_KEYS[backPlace]);
  // On a phone, settings is a list with pages under it, so a page goes back to the list.
  const settingsSubpage =
    route.place === 'settings' &&
    backPlace !== 'today' &&
    typeof window !== 'undefined' &&
    window.location.pathname.replace(/\/+$/, '') !== PATHS.settings;
  const backTextLinkClass =
    '-ml-1 min-h-11 items-center gap-1 rounded-row px-2 text-secondary font-medium text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary';
  const backIconLinkClass =
    '-ml-2 size-11 shrink-0 items-center justify-center rounded-row text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary';
  const isMacInset = titleBar === 'mac-inset';
  const frameless = Boolean(titleBar && titleBar !== 'native');
  const hasInlineTitle = Boolean(topBar?.title);
  const needsYouWorking =
    anchor.kind === 'needs-you' && (anchor.runningCount > 0 || anchor.replying);
  const showWorkingVisual = anchor.kind === 'working' || needsYouWorking;
  const showRimActivity =
    anchor.kind === 'working' ||
    (anchor.kind !== 'offline' && anchor.kind !== 'signed-out' && Boolean(anchor.anyWorking));
  const workingSummary =
    anchor.workingTitle ??
    (anchor.runningCount > 1
      ? t('shell.hub.workingCount', { count: anchor.runningCount })
      : t('shell.hub.replying'));

  const anchorContent = (
    <>
      {showWorkingVisual ? <QuokkaEatingMark size={24} /> : <BrandMark size={22} outlined />}
      {anchor.kind === 'offline' ? (
        <span className="flex min-w-0 items-center gap-1.5 text-secondary font-medium text-status-needs-you">
          <WorkingRing size="xs" tone="needsYou" />
          <span className="truncate">{t('connection.reconnecting')}</span>
        </span>
      ) : anchor.kind === 'signed-out' ? (
        <span className="flex min-w-0 items-center gap-1.5 text-secondary font-medium text-status-failed">
          <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-status-failed" />
          <span className="truncate">{t('connection.signedOut')}</span>
        </span>
      ) : showWorkingVisual ? (
        <span
          className={
            'truncate text-secondary font-medium text-text-primary ' +
            (needsYouWorking ? 'max-w-40 tablet:max-w-60' : 'max-w-52 tablet:max-w-72')
          }
        >
          {workingSummary}
        </span>
      ) : anchor.kind === 'new-report' ? (
        <span className="text-secondary font-medium text-text-secondary">
          {t('shell.hub.newReport')}
        </span>
      ) : !hasInlineTitle ? (
        <span className="text-secondary font-medium text-text-secondary">{t('app.name')}</span>
      ) : null}
      {anchor.kind === 'needs-you' && needsYouBadge}
    </>
  );

  return (
    <>
      {hubMode === 'full' && (
        <div
          aria-hidden
          onClick={closeHub}
          className="fixed inset-0 z-30 hidden bg-overlay-scrim tablet:block"
        />
      )}

      <header
        className={
          'relative z-40 flex h-13 shrink-0 items-center border-b bg-surface-page px-3 transition-colors tablet:px-5 ' +
          (topBar?.scrolled ? 'border-line ' : 'border-transparent ') +
          (frameless ? 'qk-drag ' : '') +
          (isMacInset ? 'tablet:pl-20 ' : '') +
          (reserveWindowControls ? 'tablet:pr-36 ' : '')
        }
      >
        {/* Quiet 2px top-rim activity thread while Quokka or tasks are working (DESIGN 11). */}
        {showRimActivity && (
          <div
            aria-hidden
            className="pointer-events-none absolute inset-x-0 top-0 h-0.5 overflow-hidden bg-surface-sunken"
          >
            <span className="qk-indeterminate-bar block h-full w-1/3 rounded-full bg-accent motion-reduce:w-full motion-reduce:animate-none" />
          </div>
        )}

        {/* Soft fade curtain beneath the scrolled top bar so scrolled lines dissolve instead of hard-slicing. */}
        {topBar?.scrolled && (
          <div
            aria-hidden
            className="pointer-events-none absolute inset-x-0 top-full h-4 bg-surface-page"
            style={{
              maskImage: 'linear-gradient(to bottom, currentColor, transparent)',
              WebkitMaskImage: 'linear-gradient(to bottom, currentColor, transparent)',
            }}
          />
        )}

        {/* The bar sits above the page's scrim so the hub can hang from it, so it dims itself. */}
        {hubMode === 'full' && (
          <div
            aria-hidden
            onClick={closeHub}
            className="qk-no-drag absolute inset-0 z-10 hidden bg-overlay-scrim tablet:block"
          />
        )}

        {/* Left slot: pure back arrow + optional inline scrolled title on secondary screens;
            phone settings subpages keep the Settings back label; tablet-only Settings icon on Chat. */}
        <div className="qk-no-drag flex min-w-0 flex-1 items-center justify-start gap-1 pr-2">
          {isSecondary ? (
            <>
              {settingsSubpage && (
                <a
                  href={PATHS.settings}
                  onClick={onBackLinkClick(PATHS.settings, {
                    matchPrevPath: (prev) => prev.replace(/\/+$/, '') === PATHS.settings,
                  })}
                  aria-label={t('nav.backTo', { place: t('nav.settings') })}
                  className={`${backTextLinkClass} inline-flex tablet:hidden`}
                >
                  <ArrowLeft aria-hidden size={18} className="shrink-0" />
                  <span className="truncate">{t('nav.settings')}</span>
                </a>
              )}
              <a
                href={PATHS[backPlace]}
                onClick={onBackLinkClick(backPlace, {
                  matchPrevPath: (prev) => pathMatchesPlace(prev, backPlace),
                })}
                aria-label={t('nav.backTo', { place: backLabel })}
                title={t('nav.backTo', { place: backLabel })}
                className={
                  backIconLinkClass +
                  (settingsSubpage ? ' hidden tablet:inline-flex' : ' inline-flex')
                }
              >
                <ArrowLeft aria-hidden size={18} className="shrink-0" />
              </a>
              {topBar?.title && (
                <div className="qk-enter flex min-w-0 flex-1 items-center">{topBar.title}</div>
              )}
            </>
          ) : (
            <a
              href={PATHS.settings}
              onPointerEnter={() => preloadRoute(PATHS.settings)}
              onFocus={() => preloadRoute(PATHS.settings)}
              onClick={onLinkClick('settings', 'chat')}
              aria-label={t('nav.settings')}
              title={t('nav.settingsTitle', { keys: shortcutLabel(',') })}
              className={
                'hidden size-11 items-center justify-center rounded-row text-text-muted transition-colors hover:bg-surface-sunken hover:text-text-primary tablet:flex ' +
                (wideReading ? 'min-[1160px]:hidden' : 'desktop:hidden')
              }
            >
              <GearSix aria-hidden size={20} />
            </a>
          )}
        </div>

        {/* Center slot: Living Quokka Anchor + Organic In-Place Peek / Full Hub (PC Mode B). */}
        <div
          className="qk-no-drag relative z-20 flex shrink-0 items-center justify-center"
          onPointerEnter={handlePointerEnter}
          onPointerLeave={handlePointerLeave}
        >
          <button
            ref={anchorBtnRef}
            type="button"
            data-quokka-anchor=""
            onClick={handleAnchorClick}
            aria-expanded={hubMode !== 'closed'}
            aria-label={anchorAriaLabel(state, anchor)}
            title={t('shell.hub.hoverHint')}
            className={
              'inline-flex min-h-11 max-w-[calc(100vw-96px)] cursor-pointer items-center gap-2 rounded-full py-1.5 transition-colors hover:bg-surface-sunken ' +
              (hasInlineTitle && anchor.kind === 'idle' ? 'px-2 ' : 'px-3 ') +
              (hubMode !== 'closed' ? 'bg-surface-sunken' : 'bg-transparent')
            }
          >
            {anchorContent}
          </button>

          {/* Desktop/Tablet Organic In-Place Popover (Peek on hover, Full pure hub on click/Cmd+K). */}
          {hubMode !== 'closed' && (
            <div
              role={hubMode === 'full' ? 'dialog' : 'region'}
              aria-label={t('shell.hub.aria')}
              data-quokka-hub={hubMode}
              className={
                'qk-hub-panel absolute top-full left-1/2 z-50 mt-1.5 hidden -translate-x-1/2 flex-col overflow-hidden rounded-sheet border border-line bg-surface-card text-text-primary shadow-overlay tablet:flex ' +
                (hubMode === 'full'
                  ? 'w-[min(calc(100vw-32px),520px)]'
                  : 'w-[min(calc(100vw-32px),390px)]')
              }
            >
              {hubMode === 'full' && (
                <div className="flex items-center gap-2 border-b border-line py-1.5 pr-1.5 pl-4">
                  <MagnifyingGlass aria-hidden size={18} className="shrink-0 text-text-muted" />
                  <input
                    ref={inputRef}
                    type="text"
                    inputMode="search"
                    role="combobox"
                    aria-expanded={flatItems.length > 0}
                    aria-controls="qk-hub-results"
                    aria-activedescendant={
                      flatItems[activeIndex] ? `qk-hub-opt-${activeIndex}` : undefined
                    }
                    aria-label={t('shell.hub.searchPlaceholder')}
                    placeholder={t('shell.hub.searchPlaceholder')}
                    value={query}
                    onChange={(event) => setQuery(event.target.value)}
                    onKeyDown={handleInputKeyDown}
                    className="min-h-11 min-w-0 flex-1 bg-transparent text-body text-text-primary placeholder:text-text-muted focus:outline-none"
                  />
                  <button
                    type="button"
                    onClick={() => {
                      if (query) {
                        setQuery('');
                        inputRef.current?.focus();
                        return;
                      }
                      closeHub();
                      anchorBtnRef.current?.focus();
                    }}
                    aria-label={query ? t('a11y.clearSearch') : t('command.closeSearch')}
                    title={query ? t('a11y.clearSearch') : t('command.closeSearch')}
                    className="flex size-11 shrink-0 cursor-pointer items-center justify-center rounded-row text-text-muted transition-colors hover:bg-surface-sunken hover:text-text-primary"
                  >
                    <X aria-hidden size={16} />
                  </button>
                </div>
              )}

              <div
                ref={hubResultsRef}
                id="qk-hub-results"
                onKeyDown={handleHubResultsKeyDown}
                className="max-h-[min(64dvh,480px)] overflow-y-auto overscroll-contain p-3 [&_a:focus-visible]:bg-surface-sunken [&_button:focus-visible]:bg-surface-sunken"
              >
                {hubMode === 'full' && query.trim().length > 0 ? (
                  <HubSearchResults
                    groups={groups}
                    flatItems={flatItems}
                    activeIndex={activeIndex}
                    loading={state.items === undefined}
                    onHoverIndex={setActiveIndex}
                    onSelect={selectSearchItem}
                  />
                ) : (
                  <HubOverviewBody
                    state={state}
                    now={now}
                    compact={hubMode === 'peek'}
                    currentPlace={route.place}
                    onClose={closeHub}
                  />
                )}
              </div>
            </div>
          )}
        </div>

        {/* Right slot: stays balanced with left slot so Quokka remains visually centered. */}
        <div className="qk-no-drag flex min-w-0 flex-1 items-center justify-end gap-1 pl-2">
          {topBar?.right}
        </div>
      </header>
    </>
  );
}

/**
 * Quiet bottom-left Settings entry for Desktop (>=1024px) (DESIGN 2):
 * sits borderless in the left paper margin, fades gently while typing in Conversation, and opens
 * `/settings` (also bound to Cmd/Ctrl+,).
 */
export function BottomLeftSettingsButton({
  visible,
  dimmed,
  from,
}: {
  visible: boolean;
  dimmed: boolean;
  from: Place;
}) {
  const { readingWidth } = useAppearance();
  const wideReading = readingWidth === 'wide';
  if (!visible) return null;
  return (
    <a
      href={PATHS.settings}
      onPointerEnter={() => preloadRoute(PATHS.settings)}
      onFocus={() => preloadRoute(PATHS.settings)}
      onClick={onLinkClick('settings', from)}
      aria-label={t('nav.settingsShortcut', { keys: shortcutLabel(',') })}
      title={t('nav.settingsTitle', { keys: shortcutLabel(',') })}
      data-bottom-left-settings=""
      className={
        'fixed bottom-5 left-5 z-20 hidden size-11 items-center justify-center rounded-row text-text-muted transition-[opacity,color,background-color] hover:bg-surface-sunken hover:text-text-primary hover:opacity-100 focus-visible:opacity-100 motion-reduce:transition-none ' +
        (wideReading ? 'min-[1160px]:flex ' : 'desktop:flex ') +
        (dimmed ? 'opacity-30' : 'opacity-80')
      }
    >
      <GearSix aria-hidden size={20} />
    </a>
  );
}

/**
 * Phone-width (<640px) Left Desk panel revealed by 1:1 right-push swipe or tapping top Quokka
 * (Mobile Mode C): Search + Offline notice (when disconnected) + Needs you + In progress + routine
 * reports + Recent ended, anchored at bottom thumb zone by a single `⚙ 设置` row.
 */
export function PhoneLeftDesk({
  open,
  state,
  now,
  currentPlace,
  onClose,
}: {
  open: boolean;
  state: NeedsYouState;
  now: number;
  currentPlace: Place;
  onClose: () => void;
}) {
  const { openTaskPanel, openReport } = useShell();
  const [query, setQuery] = useState('');
  const searchRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) setQuery('');
  }, [open]);

  const searchMemories = useSearchMemories(open, state.connection, state.settings);

  const groups = useMemo(
    () =>
      query.trim().length > 0
        ? buildSearchGroups({
            tasks: state.tasks,
            routines: state.routines ?? [],
            messages: state.assistant?.messages ?? [],
            memories: searchMemories,
            query,
            now,
          })
        : [],
    [state.tasks, state.routines, state.assistant?.messages, searchMemories, query, now],
  );
  const flatItems = useMemo(() => groups.flatMap((g) => g.items), [groups]);

  const selectSearchItem = (item: SearchItem) => {
    onClose();
    if (item.kind === 'tasks') {
      const taskId = item.id.startsWith('task:') ? item.id.slice(5) : undefined;
      if (taskId) {
        openTaskPanel(taskId, currentPlace);
        return;
      }
    }
    if (item.report) {
      openReport(item.report.routineId, item.report.runId, currentPlace);
      return;
    }
    openSearchItem(item, currentPlace);
  };

  return (
    <aside
      aria-label={t('shell.hub.deskAria')}
      aria-hidden={!open || undefined}
      inert={!open || undefined}
      className="flex h-full w-full flex-col bg-surface-page text-text-primary"
    >
      <div className="flex shrink-0 items-center justify-between gap-2 px-4 pt-3 pb-2">
        <div className="flex items-center gap-2">
          <BrandMark size={22} outlined />
          <span className="text-heading font-semibold text-text-primary">{t('app.name')}</span>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label={t('shell.hub.closeDesk')}
          title={t('shell.hub.closeDesk')}
          className="flex size-11 items-center justify-center rounded-row text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary"
        >
          <X aria-hidden size={20} />
        </button>
      </div>

      <div className="shrink-0 px-4 pb-3">
        <div className="flex min-h-11 items-center gap-2 rounded-full bg-surface-sunken pr-1 pl-3.5 focus-within:outline-2 focus-within:-outline-offset-2 focus-within:outline-accent">
          <MagnifyingGlass aria-hidden size={18} className="shrink-0 text-text-muted" />
          <input
            ref={searchRef}
            type="text"
            inputMode="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={t('shell.hub.searchPlaceholder')}
            aria-label={t('shell.hub.searchPlaceholder')}
            className="min-h-11 min-w-0 flex-1 bg-transparent text-secondary text-text-primary placeholder:text-text-muted focus:outline-none"
          />
          {query && (
            <button
              type="button"
              onClick={() => {
                setQuery('');
                searchRef.current?.focus();
              }}
              aria-label={t('a11y.clearSearch')}
              title={t('a11y.clearSearch')}
              className="flex size-11 shrink-0 items-center justify-center rounded-full text-text-muted"
            >
              <X aria-hidden size={16} />
            </button>
          )}
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 pb-4">
        {query.trim().length > 0 ? (
          <HubSearchResults
            groups={groups}
            flatItems={flatItems}
            activeIndex={-1}
            loading={state.items === undefined}
            onHoverIndex={() => {}}
            onSelect={selectSearchItem}
          />
        ) : (
          <HubOverviewBody
            state={state}
            now={now}
            compact={false}
            currentPlace={currentPlace}
            onClose={onClose}
          />
        )}
      </div>

      {/* Bottom sticky thumb-zone footer: ONLY ONE quiet Settings row (no Routines, no Connected). */}
      <div className="shrink-0 border-t border-line px-3 pt-2 pb-[calc(env(safe-area-inset-bottom)+10px)]">
        <a
          href={PATHS.settings}
          onPointerEnter={() => preloadRoute(PATHS.settings)}
          onFocus={() => preloadRoute(PATHS.settings)}
          onClick={(event) => {
            onClose();
            const origin =
              currentPlace === 'routines' || currentPlace === 'settings' ? 'chat' : currentPlace;
            onLinkClick('settings', origin)(event);
          }}
          className="flex min-h-12 items-center gap-3 rounded-row px-3 text-body font-medium text-text-primary transition-colors hover:bg-surface-sunken"
        >
          <GearSix aria-hidden size={20} className="shrink-0 text-text-secondary" />
          <span className="flex-1">{t('nav.settings')}</span>
          <CaretRight aria-hidden size={16} className="shrink-0 text-text-muted" />
        </a>
      </div>
    </aside>
  );
}

/** Whether a task list has any active (non-ended) work. */
export function hasActiveWork(tasks: readonly Task[], replying: boolean): boolean {
  return replying || tasks.some((task) => !ended(task));
}
