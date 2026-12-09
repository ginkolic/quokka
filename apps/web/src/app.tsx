// The shell: the five places (DESIGN 2). Desktop and tablet use an 88px slim rail of icon-and-label
// tiles (BrandMark, Today, Conversation, Tasks, Search; Routines, Settings and ConnectionState at
// its foot). Phone-width web uses a bottom menu orb and bottom navigation sheet matching PhoneNav.
import { groupTasks, taskLine, type Connection } from '@quokka/client-core';
import type { Task } from '@quokka/protocol';
import { t } from '@quokka/strings';
import {
  ArrowsOutSimple,
  ChatCircle,
  GearSix,
  List,
  ListChecks,
  MagnifyingGlass,
  Repeat,
  SunHorizon,
  X,
  type Icon as PhosphorIcon,
} from '@phosphor-icons/react';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { BrandMark } from './components/brand-mark.tsx';
import { CommandPalette } from './components/command-palette.tsx';
import { EmptyState, ConnectionState, LinkButton, NeedsYouCount } from './components/parts.tsx';
import { preloadMarkdown } from './components/rich-text.tsx';
import { StatusMark } from './components/task-parts.tsx';
import { BackLink, useSettle } from './components/ui.tsx';
import { desktopBridge, type DesktopTitleBar } from './lib/desktop.ts';
import { formatPoliteAnnouncement, nextNeedsYouAnnouncement } from './lib/live-announce.ts';
import {
  backLinkTarget,
  navigateTo,
  onLinkClick,
  PATHS,
  PLACE_LABEL_KEYS,
  taskPath,
  useRoute,
  type Place,
  type Route,
} from './lib/router.ts';
import { ShellContext } from './lib/shell-context.ts';
import {
  isRailPlaceActive,
  navBadgeCount,
  RAIL_FOOT_PLACES,
  RAIL_PRIMARY_PLACES,
} from './lib/shell-nav.ts';
import {
  clampTasksSidebarWidth,
  maxTasksSidebarWidth,
  nextTasksSidebarWidthForKey,
  resetTasksSidebarWidth,
  setTasksSidebarWidth,
  TASKS_SIDEBAR_MIN_WIDTH,
  useTasksSidebarWidth,
} from './lib/tasks-sidebar-width.ts';
import { useNeedsYouWithDraft } from './lib/use-needs-you.ts';
import { useNow } from './lib/use-now.ts';
import { ON_DEMAND_SCROLLBAR_CLASS, useOnDemandScrollbar } from './lib/use-on-demand-scrollbar.ts';
import { ChatPage } from './pages/chat.tsx';
import { TodayPage } from './pages/today.tsx';
import { ReportPage } from './pages/report.tsx';
import { RoutinesPage } from './pages/routines.tsx';
import { SettingsPage } from './pages/settings.tsx';
import { TaskPage } from './pages/task.tsx';
import { TasksPage } from './pages/tasks.tsx';

const PLACE_ICONS: Record<Place, PhosphorIcon> = {
  today: SunHorizon,
  chat: ChatCircle,
  tasks: ListChecks,
  routines: Repeat,
  settings: GearSix,
};

const labelOf = (place: Place) => t(PLACE_LABEL_KEYS[place]);

/** A nav tile's accessible name, carrying the Needs you count only on Today (DESIGN 2). */
function navName(place: Place, count: number): string {
  const badge = navBadgeCount(place, count);
  return badge > 0 ? t('nav.todayCount', { count: badge }) : labelOf(place);
}

function RailTile({ place, route, count }: { place: Place; route: Route; count: number }) {
  const Icon = PLACE_ICONS[place];
  const active = isRailPlaceActive(place, route);
  const badge = navBadgeCount(place, count);
  return (
    <a
      href={PATHS[place]}
      onClick={onLinkClick(place)}
      onPointerEnter={place === 'chat' ? preloadMarkdown : undefined}
      onFocus={place === 'chat' ? preloadMarkdown : undefined}
      aria-current={active ? 'page' : undefined}
      aria-label={navName(place, count)}
      title={labelOf(place)}
      className={
        'relative flex h-15 w-18 flex-col items-center justify-center gap-1 rounded-card text-caption font-medium transition-colors ' +
        (active
          ? 'bg-surface-sunken text-text-primary'
          : 'text-text-secondary hover:bg-surface-sunken hover:text-text-primary')
      }
    >
      <Icon aria-hidden size={24} weight={active ? 'duotone' : 'regular'} className="shrink-0" />
      <span>{labelOf(place)}</span>
      {badge > 0 && (
        <span className="absolute top-0.5 right-0.5">
          <NeedsYouCount count={badge} />
        </span>
      )}
    </a>
  );
}

// Slim 88px icon-and-label rail (DESIGN 2, Today redesign §3.2): BrandMark, Today, Chat, Tasks,
// Search; flexible gap; Routines, Settings, and ConnectionState at the foot.
export function Sidebar({
  route,
  count,
  connection,
  runtime,
  titleBar,
  onOpenCommand,
}: {
  route: Route;
  count: number;
  connection: Connection;
  runtime: string | undefined;
  titleBar?: DesktopTitleBar | undefined;
  onOpenCommand: () => void;
}) {
  const drag = titleBar && titleBar !== 'native' ? 'qk-drag' : '';
  const noDrag = titleBar && titleBar !== 'native' ? 'qk-no-drag' : '';

  return (
    <aside
      className={
        'hidden h-full w-22 shrink-0 flex-col items-center gap-2 border-r border-line bg-surface-page px-2 py-4 tablet:flex ' +
        (titleBar === 'mac-inset' ? 'pt-9' : '')
      }
    >
      <a
        href={PATHS.today}
        onClick={onLinkClick('today')}
        aria-label={t('nav.todayHome')}
        title={t('app.name')}
        className={`flex size-14 shrink-0 items-center justify-center rounded-card ${noDrag}`}
      >
        <BrandMark size={40} />
      </a>

      <nav
        aria-label={t('nav.label')}
        className="flex min-h-0 w-full flex-1 flex-col items-center gap-2"
      >
        {RAIL_PRIMARY_PLACES.map((place) => (
          <RailTile key={place} place={place} route={route} count={count} />
        ))}
        <button
          type="button"
          onClick={onOpenCommand}
          aria-label={t('nav.searchShortcut')}
          title={t('nav.searchTitle')}
          className="flex h-15 w-18 flex-col items-center justify-center gap-1 rounded-card text-caption font-medium text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary"
        >
          <MagnifyingGlass aria-hidden size={24} className="shrink-0" />
          <span>{t('nav.search')}</span>
        </button>

        <span aria-hidden className={`w-full flex-1 ${drag}`} />

        {RAIL_FOOT_PLACES.map((place) => (
          <RailTile key={place} place={place} route={route} count={count} />
        ))}

        <div className={noDrag}>
          <ConnectionState connection={connection} runtime={runtime} placement="rail" />
        </div>
      </nav>
    </aside>
  );
}

const SHEET_PLACES: readonly Place[] = ['today', 'chat', 'tasks', 'routines', 'settings'];

function PhoneThumbNav({
  route,
  count,
  tasks,
  connection,
  runtime,
  onOpenSearch,
}: {
  route: Route;
  count: number;
  tasks: Task[];
  connection: Connection;
  runtime: string | undefined;
  onOpenSearch: () => void;
}) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const settle = useSettle();
  const { active, ended: done } = groupTasks(tasks);
  const recent = [
    ...active,
    ...[...done].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
  ].slice(0, 2);
  const label = count > 0 ? t('mobile.nav.openMenuNeedsYou', { count }) : t('mobile.nav.openMenu');

  const openMenu = () => {
    settle.moved();
    setOpen(true);
  };

  const closeMenu = useCallback(() => {
    settle.moved();
    setOpen(false);
    triggerRef.current?.focus();
  }, [settle]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        closeMenu();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, closeMenu]);

  const hideOnSettingsDetail =
    route.place === 'settings' &&
    typeof window !== 'undefined' &&
    window.location.pathname !== PATHS.settings &&
    window.location.pathname !== `${PATHS.settings}/`;

  if (hideOnSettingsDetail) return null;

  return (
    <>
      <div className="pointer-events-none fixed left-3 bottom-[calc(env(safe-area-inset-bottom)+14px)] z-30 tablet:hidden">
        <button
          ref={triggerRef}
          type="button"
          onClick={settle.guard(openMenu)}
          aria-label={label}
          title={label}
          aria-expanded={open}
          className="pointer-events-auto relative flex size-11 items-center justify-center rounded-full border border-line bg-surface-card text-text-primary transition-colors hover:bg-surface-sunken"
        >
          <List aria-hidden size={24} />
          {count > 0 && (
            <span className="absolute -top-1 -right-1">
              <NeedsYouCount count={count} />
            </span>
          )}
        </button>
      </div>

      {open && (
        <div
          className="fixed inset-0 z-40 flex flex-col justify-end tablet:hidden"
          role="dialog"
          aria-modal="true"
          aria-label={t('nav.label')}
        >
          <button
            type="button"
            aria-label={t('mobile.nav.closeNav')}
            onClick={settle.guard(closeMenu)}
            className="absolute inset-0 bg-overlay-scrim"
          />
          <nav
            aria-label={t('nav.label')}
            className="relative z-10 flex max-h-[85dvh] flex-col gap-4 overflow-y-auto rounded-t-sheet bg-surface-card px-4 pt-3 pb-[calc(env(safe-area-inset-bottom)+24px)] shadow-overlay"
          >
            <span aria-hidden className="mx-auto h-1 w-9 rounded-full bg-line" />

            <button
              type="button"
              onClick={settle.guard(() => {
                closeMenu();
                onOpenSearch();
              })}
              className="flex min-h-12 items-center gap-3 rounded-full bg-surface-sunken px-5 text-left text-body text-text-muted transition-colors hover:text-text-primary"
            >
              <MagnifyingGlass aria-hidden size={20} className="shrink-0 text-text-muted" />
              <span className="truncate">{t('command.placeholder')}</span>
            </button>

            <section className="flex flex-col px-1">
              <h2 className="py-1 text-secondary font-medium text-text-secondary">
                {t('mobile.nav.recentTasks')}
              </h2>
              {recent.length === 0 ? (
                <p className="py-2 text-secondary text-text-muted">
                  {t('mobile.nav.noRecentTasks')}
                </p>
              ) : (
                <ul className="flex flex-col">
                  {recent.map((task) => {
                    const selected = route.taskId === task.id;
                    const rawLine = taskLine(task);
                    const statusLabel = t(`task.status.${task.status}`);
                    const summary =
                      rawLine && rawLine.trim() !== statusLabel ? rawLine : statusLabel;
                    return (
                      <li key={task.id}>
                        <a
                          href={taskPath(task.id)}
                          onClick={(event) => {
                            if (settle.settling()) {
                              event.preventDefault();
                              return;
                            }
                            closeMenu();
                            onLinkClick(taskPath(task.id), route.place)(event);
                          }}
                          aria-current={selected ? 'page' : undefined}
                          className="flex min-h-15 items-center gap-4 rounded-card px-1 py-2 transition-colors hover:bg-surface-sunken aria-[current=page]:bg-surface-sunken"
                        >
                          <span className="flex w-5 shrink-0 items-center justify-center">
                            <StatusMark status={task.status} />
                          </span>
                          <span className="flex min-w-0 flex-1 flex-col">
                            <span className="truncate font-semibold text-text-primary">
                              {task.title}
                            </span>
                            <span
                              className={
                                'truncate text-secondary ' +
                                (task.status === 'waiting'
                                  ? 'text-status-needs-you'
                                  : 'text-text-secondary')
                              }
                            >
                              {summary}
                            </span>
                          </span>
                        </a>
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>

            <div className="grid grid-cols-5 gap-1">
              {SHEET_PLACES.map((place) => {
                const Icon = PLACE_ICONS[place];
                const active = isRailPlaceActive(place, route);
                const badge = navBadgeCount(place, count);
                return (
                  <a
                    key={place}
                    href={PATHS[place]}
                    onClick={(event) => {
                      if (settle.settling()) {
                        event.preventDefault();
                        return;
                      }
                      closeMenu();
                      onLinkClick(place)(event);
                    }}
                    aria-current={active ? 'page' : undefined}
                    aria-label={navName(place, count)}
                    className={
                      'relative flex min-h-20 flex-col items-center justify-center gap-1 rounded-card text-secondary transition-colors ' +
                      (active
                        ? 'bg-surface-sunken font-semibold text-text-primary'
                        : 'font-medium text-text-secondary hover:bg-surface-sunken hover:text-text-primary')
                    }
                  >
                    <Icon aria-hidden size={24} weight={active ? 'duotone' : 'regular'} />
                    <span>{labelOf(place)}</span>
                    {badge > 0 && (
                      <span className="absolute top-1.5 right-2">
                        <NeedsYouCount count={badge} />
                      </span>
                    )}
                  </a>
                );
              })}
            </div>

            <div className="flex justify-center">
              <ConnectionState connection={connection} runtime={runtime} />
            </div>
          </nav>
        </div>
      )}
    </>
  );
}

/** Top-level places that render their own in-page title instead of a shell header title. */
export const IN_PAGE_TITLE_PLACES: ReadonlySet<Place> = new Set<Place>([
  'today',
  'tasks',
  'routines',
  'settings',
]);

export function Header({
  route,
  titleBar,
  reserveWindowControls,
  taskPanelOpen = false,
}: {
  route: Route;
  titleBar?: DesktopTitleBar | undefined;
  reserveWindowControls?: boolean | undefined;
  taskPanelOpen?: boolean | undefined;
}) {
  const { place, taskId, from } = route;
  const backTo = backLinkTarget(route);
  const frameless = Boolean(titleBar && titleBar !== 'native');
  const drag = frameless ? 'qk-drag' : '';
  const noDrag = frameless ? 'qk-no-drag' : '';

  // Today shows the shell header when a back link or task panel is open; tasks, routines, and
  // settings carry their own in-page title and back link. Chat keeps the shell header.
  const inPageTitle =
    IN_PAGE_TITLE_PLACES.has(place) && (place !== 'today' || (!backTo && !taskId));
  if (inPageTitle) {
    if (!frameless) return null;
    // Preserve frameless desktop drag strip and OS window-control safe areas without a duplicate title.
    return (
      <div
        aria-hidden
        className={
          `z-20 h-14 shrink-0 bg-surface-page ${drag} ` +
          (reserveWindowControls ? 'pr-36 ' : '') +
          (titleBar === 'mac-inset' ? 'pl-20 tablet:pl-0' : '')
        }
      />
    );
  }

  // Below desktop (<1024px) Chat renders its own compact outline header bar. In the browser we
  // hide the shell header completely there; in frameless desktop windows we keep the h-14 drag
  // strip and OS window-control safe areas while hiding the duplicate title and bottom border.
  // Keep Chat's container width aligned with the conversation + outline grid even when BackLink
  // is present (e.g. navigated from Today) so `< 今天` aligns with the reading column's left edge.
  const chatWidthAligned = place === 'chat' && !taskId;
  const chatCollapsible = chatWidthAligned && !backTo;
  const hideBelowDesktop = chatCollapsible && !frameless;
  const hideTitleBelowDesktop = chatCollapsible && frameless;
  return (
    <header
      className={
        `z-20 shrink-0 bg-surface-page ${drag} ` +
        (hideTitleBelowDesktop
          ? 'border-b-0 desktop:border-b border-line '
          : 'border-b border-line ') +
        (hideBelowDesktop ? 'hidden desktop:block ' : '') +
        (titleBar === 'mac-inset' ? 'pl-20 tablet:pl-0' : '')
      }
    >
      <div className="qk-gutter-match">
        <div
          className={
            (chatWidthAligned
              ? 'mx-auto flex min-h-14 w-full max-w-[calc(var(--qk-reading-width)+48px)] items-center justify-between gap-4 px-4 tablet:px-6' +
                (taskPanelOpen
                  ? ''
                  : reserveWindowControls
                    ? ' desktop:max-w-[calc(var(--qk-reading-width)+160px)] desktop:pl-20'
                    : ' desktop:max-w-[calc(var(--qk-reading-width)+160px)] desktop:px-20')
              : `mx-auto flex min-h-14 w-full max-w-(--qk-reading-width) items-center justify-between gap-4 px-4 tablet:px-8 ${widthOf(place, taskId)}`) +
            (reserveWindowControls ? ' pr-36' : '')
          }
        >
          <span
            className={
              `shrink-0 ${noDrag}` + (hideTitleBelowDesktop ? ' hidden desktop:inline-flex' : '')
            }
          >
            {backTo ? (
              <BackLink from={backTo} hasHistory={Boolean(from)} />
            ) : (
              <h1 className="text-title font-semibold whitespace-nowrap">{labelOf(place)}</h1>
            )}
          </span>
        </div>
      </div>
    </header>
  );
}

// Settings is wider on desktop to hold its section list beside a reading-width column (DESIGN 7).
const widthOf = (place: Place, taskId: string | undefined) =>
  place === 'settings' && !taskId ? 'desktop:max-w-228' : '';

const WIDE_DETAIL_QUERY = '(min-width: 1280px)';

export function TasksWorkbenchSplit({
  state,
  splitTaskId,
  onSelectTask,
}: {
  state: ReturnType<typeof useNeedsYouWithDraft>['state'];
  splitTaskId: string | undefined;
  onSelectTask: (task: Task) => void;
}) {
  const savedWidth = useTasksSidebarWidth();
  const workbenchRef = useRef<HTMLDivElement>(null);
  const bindSidebarScrollbar = useOnDemandScrollbar<HTMLElement>();
  const [containerWidth, setContainerWidth] = useState<number | undefined>();
  const [dragging, setDragging] = useState(false);
  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startWidth: number;
    lastWidth: number;
    moved: boolean;
  } | null>(null);

  useEffect(() => {
    const el = workbenchRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const update = () => {
      const next = el.getBoundingClientRect().width;
      if (next > 0) setContainerWidth(next);
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!dragging || typeof document === 'undefined') return;
    const root = document.documentElement;
    const prevCursor = root.style.cursor;
    const prevSelect = root.style.userSelect;
    root.style.cursor = 'col-resize';
    root.style.userSelect = 'none';
    return () => {
      root.style.cursor = prevCursor;
      root.style.userSelect = prevSelect;
    };
  }, [dragging]);

  const effectiveWidth = clampTasksSidebarWidth(savedWidth, containerWidth);
  const maxWidth = maxTasksSidebarWidth(containerWidth);

  const handleResizeStart = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Synthetic or unsupported pointer capture in tests.
    }
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startWidth: effectiveWidth,
      lastWidth: effectiveWidth,
      moved: false,
    };
    setDragging(true);
  };

  const handleResizeMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const active = dragRef.current;
    if (!active || active.pointerId !== event.pointerId) return;
    const next = clampTasksSidebarWidth(
      active.startWidth + (event.clientX - active.startX),
      containerWidth,
    );
    if (next !== active.lastWidth) active.moved = true;
    active.lastWidth = next;
    setTasksSidebarWidth(next, false);
  };

  const handleResizeEnd = (event: ReactPointerEvent<HTMLDivElement>) => {
    const active = dragRef.current;
    if (!active || active.pointerId !== event.pointerId) return;
    dragRef.current = null;
    setDragging(false);
    if (active.moved) setTasksSidebarWidth(active.lastWidth, true);
  };

  const handleResizeCancel = (event: ReactPointerEvent<HTMLDivElement>) => {
    const active = dragRef.current;
    if (!active || active.pointerId !== event.pointerId) return;
    dragRef.current = null;
    setDragging(false);
    setTasksSidebarWidth(active.startWidth, false);
  };

  const handleResizeKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const next = nextTasksSidebarWidthForKey({
      key: event.key,
      shiftKey: event.shiftKey,
      currentWidth: effectiveWidth,
      containerWidth,
    });
    if (next === undefined) return;
    event.preventDefault();
    setTasksSidebarWidth(next, true);
  };

  return (
    <div ref={workbenchRef} className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
      <aside
        ref={bindSidebarScrollbar}
        aria-label={t('tasks.list')}
        style={{ width: `${effectiveWidth}px` }}
        className={`${ON_DEMAND_SCROLLBAR_CLASS} flex h-full shrink-0 flex-col overflow-x-hidden overflow-y-auto overscroll-contain bg-surface-page py-4 pr-2 pl-3`}
      >
        <TasksPage state={state} split selectedTaskId={splitTaskId} onSelectTask={onSelectTask} />
      </aside>
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label={t('tasks.sidebarResize')}
        aria-valuenow={effectiveWidth}
        aria-valuemin={TASKS_SIDEBAR_MIN_WIDTH}
        aria-valuemax={maxWidth}
        tabIndex={0}
        title={t('tasks.sidebarResizeHint')}
        onPointerDown={handleResizeStart}
        onPointerMove={handleResizeMove}
        onPointerUp={handleResizeEnd}
        onPointerCancel={handleResizeCancel}
        onLostPointerCapture={handleResizeEnd}
        onDoubleClick={() => resetTasksSidebarWidth()}
        onKeyDown={handleResizeKeyDown}
        className="group relative z-10 -mr-2 flex w-2 shrink-0 cursor-col-resize touch-none select-none focus-visible:outline-none"
      >
        <span aria-hidden className="h-full w-px bg-line" />
        <span
          aria-hidden
          className={
            'pointer-events-none absolute inset-y-0 left-0 w-0.5 transition-opacity ' +
            (dragging
              ? 'bg-accent opacity-100'
              : 'bg-text-muted opacity-0 group-hover:opacity-60 group-focus-visible:bg-accent group-focus-visible:opacity-100')
          }
        />
      </div>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        {splitTaskId ? (
          <TaskPage id={splitTaskId} state={state} inSplit />
        ) : (
          <div className="flex min-h-0 flex-1 items-center justify-center p-8">
            <EmptyState icon={ListChecks} title={t('tasks.splitEmptyTitle')}>
              <p className="max-w-90 text-secondary text-text-secondary">
                {t('tasks.splitEmptyBody')}
              </p>
              <LinkButton href={PATHS.chat} onClick={onLinkClick('chat', 'tasks')} primary>
                {t('tasks.emptyAction')}
              </LinkButton>
            </EmptyState>
          </div>
        )}
      </div>
    </div>
  );
}

export function App() {
  const route = useRoute();
  const place = route.place;
  const { state: needsYou, draftStore, taskDraftStore } = useNeedsYouWithDraft();
  const now = useNow(30_000);
  const count = needsYou.items?.length ?? 0;
  const scrollRef = useRef<HTMLDivElement>(null);
  const [commandOpen, setCommandOpen] = useState(false);
  const [panelTaskId, setPanelTaskId] = useState<string | undefined>();
  const [panelFocusToken, setPanelFocusToken] = useState(0);
  const [chatMounted, setChatMounted] = useState(() => place === 'chat');
  const [shellNeedsYouAnnouncement, setShellNeedsYouAnnouncement] = useState('');
  const shellKnownIdsRef = useRef<ReadonlySet<string> | undefined>(undefined);
  const shellAnnounceSeqRef = useRef(0);
  const [wideSplit, setWideSplit] = useState(() =>
    typeof window !== 'undefined' ? window.matchMedia(WIDE_DETAIL_QUERY).matches : false,
  );

  // Announce newly arrived Needs-you items politely when away from Today (Today announces its own).
  useEffect(() => {
    const { nextIds, addedCount } = nextNeedsYouAnnouncement(
      shellKnownIdsRef.current,
      needsYou.items,
    );
    shellKnownIdsRef.current = nextIds;
    if (addedCount > 0 && place !== 'today') {
      shellAnnounceSeqRef.current += 1;
      setShellNeedsYouAnnouncement(
        formatPoliteAnnouncement(
          t('needsYou.added', { count: addedCount }),
          shellAnnounceSeqRef.current,
        ),
      );
    }
  }, [needsYou.items, place]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const mq = window.matchMedia(WIDE_DETAIL_QUERY);
    const update = () => setWideSplit(mq.matches);
    mq.addEventListener('change', update);
    return () => mq.removeEventListener('change', update);
  }, []);

  useEffect(() => {
    document.title = `${labelOf(place)} · ${t('app.name')}`;
  }, [place]);

  // Listen for main-process navigation requests (notifications, tray menu, quokka:// deep links).
  useEffect(() => {
    const bridge = desktopBridge();
    if (!bridge) return;
    return bridge.onNavigate((path) => navigateTo(path));
  }, []);

  // Close the right detail panel when navigating directly to a full task page or into Tasks.
  useEffect(() => {
    if (route.taskId || place === 'tasks') setPanelTaskId(undefined);
  }, [route.taskId, place]);

  // Keep Conversation mounted after its first visit so switching back to Chat is instant,
  // while dropping it if the user signs out while on another place.
  useEffect(() => {
    if (place === 'chat' && needsYou.connection !== 'signedOut') {
      setChatMounted(true);
    } else if (needsYou.connection === 'signedOut' && place !== 'chat') {
      setChatMounted(false);
    }
  }, [place, needsYou.connection]);

  // Warm the Markdown/Streamdown chunk during idle time so the first switch to Chat doesn't stall.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    if ('requestIdleCallback' in window) {
      const id = window.requestIdleCallback(() => preloadMarkdown(), { timeout: 2500 });
      return () => window.cancelIdleCallback(id);
    }
    const timer = setTimeout(preloadMarkdown, 1500);
    return () => clearTimeout(timer);
  }, []);

  // Switching Settings sections lands cleanly at the top of the new section.
  useEffect(() => {
    if (place === 'settings') scrollRef.current?.scrollTo({ top: 0 });
  }, [place, route.settingsSection]);

  const openTaskPanel = useCallback(
    (taskId: string, from?: Place, options?: { focusComposer?: boolean }) => {
      if (typeof window !== 'undefined' && window.matchMedia(WIDE_DETAIL_QUERY).matches) {
        if (from === 'today' || from === 'chat' || from === 'routines' || from === 'settings') {
          setPanelTaskId(taskId);
          if (options?.focusComposer) setPanelFocusToken((n) => n + 1);
          return;
        }
      }
      navigateTo(taskPath(taskId), from);
    },
    [],
  );

  const closeTaskPanel = useCallback(() => setPanelTaskId(undefined), []);

  const titleBar = desktopBridge()?.titleBar;
  const isWinOverlay = titleBar === 'win-overlay';
  const showPanel = Boolean(panelTaskId && !route.taskId && wideSplit);

  const shellValue = useMemo(
    () => ({
      scrollRef,
      taskDraftStore,
      panelTaskId,
      taskPanelOpen: showPanel,
      panelFocusToken,
      openTaskPanel,
      closeTaskPanel,
    }),
    [taskDraftStore, panelTaskId, showPanel, panelFocusToken, openTaskPanel, closeTaskPanel],
  );

  const defaultSplitTaskId = useMemo(() => {
    const grouped = groupTasks(needsYou.tasks);
    return grouped.active[0]?.id ?? grouped.ended[0]?.id;
  }, [needsYou.tasks]);
  const splitTaskId = route.taskId ?? defaultSplitTaskId;
  const showTasksWorkbench = place === 'tasks' && wideSplit;

  return (
    <ShellContext.Provider value={shellValue}>
      <p className="sr-only" role="status" aria-live="polite" aria-atomic="true">
        {shellNeedsYouAnnouncement}
      </p>
      <div className="relative flex h-dvh flex-col overflow-hidden bg-surface-page text-text-primary tablet:flex-row">
        <Sidebar
          route={route}
          count={count}
          connection={needsYou.connection}
          runtime={needsYou.assistant?.runtime}
          titleBar={titleBar}
          onOpenCommand={() => setCommandOpen(true)}
        />
        <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          <Header
            route={route}
            titleBar={titleBar}
            reserveWindowControls={isWinOverlay && !showPanel}
            taskPanelOpen={showPanel}
          />
          <div className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
            {chatMounted && (
              <div
                aria-hidden={place !== 'chat' || undefined}
                inert={place !== 'chat' || undefined}
                className={
                  place === 'chat'
                    ? 'flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden'
                    : 'qk-keep-alive-hidden min-h-0 min-w-0 flex-col overflow-hidden'
                }
              >
                <ChatPage state={needsYou} draftStore={draftStore} active={place === 'chat'} />
              </div>
            )}
            {place !== 'chat' &&
              (showTasksWorkbench ? (
                <TasksWorkbenchSplit
                  state={needsYou}
                  splitTaskId={splitTaskId}
                  onSelectTask={(task) => navigateTo(taskPath(task.id))}
                />
              ) : route.taskId ? (
                <TaskPage id={route.taskId} state={needsYou} />
              ) : (
                <div
                  ref={scrollRef}
                  className={
                    'qk-gutter relative flex min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden overflow-y-auto ' +
                    (place === 'today' ? 'bg-surface-grouped tablet:bg-surface-page' : '')
                  }
                >
                  <main
                    className={`mx-auto flex min-w-0 w-full max-w-(--qk-reading-width) flex-1 flex-col gap-4 px-4 pt-4 pb-[calc(env(safe-area-inset-bottom)+72px)] tablet:px-8 tablet:pt-6 tablet:pb-8 ${widthOf(place, route.taskId)}`}
                  >
                    {place === 'today' ? (
                      <TodayPage state={needsYou} />
                    ) : place === 'tasks' ? (
                      <TasksPage state={needsYou} />
                    ) : route.routineId && route.runId ? (
                      <ReportPage
                        routineId={route.routineId}
                        runId={route.runId}
                        state={needsYou}
                      />
                    ) : place === 'routines' ? (
                      <RoutinesPage state={needsYou} />
                    ) : (
                      <SettingsPage
                        state={needsYou}
                        section={route.settingsSection ?? 'assistant'}
                      />
                    )}
                  </main>
                </div>
              ))}
          </div>
        </div>
        {showPanel && panelTaskId && (
          <aside
            aria-label={t('detail.panelLabel')}
            className="hidden h-full w-105 shrink-0 flex-col overflow-hidden border-l border-line bg-surface-page transition-[width,opacity] duration-200 motion-reduce:transition-none min-[1280px]:flex"
          >
            <div
              className={
                'z-10 flex min-h-14 shrink-0 items-center justify-between gap-2 border-b border-line bg-surface-page px-4 ' +
                (titleBar && titleBar !== 'native' ? 'qk-drag ' : '') +
                (isWinOverlay ? 'pr-40' : '')
              }
            >
              <span className="min-w-0 truncate text-secondary font-semibold text-text-primary">
                {needsYou.tasks.find((tk) => tk.id === panelTaskId)?.title ?? t('nav.tasks')}
              </span>
              <div className="flex shrink-0 items-center gap-1">
                <a
                  href={taskPath(panelTaskId)}
                  onClick={onLinkClick(taskPath(panelTaskId), place)}
                  aria-label={t('detail.openFull')}
                  title={t('detail.openFull')}
                  className="qk-no-drag flex size-11 items-center justify-center rounded-button text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary"
                >
                  <ArrowsOutSimple aria-hidden size={20} />
                </a>
                <button
                  type="button"
                  onClick={closeTaskPanel}
                  aria-label={t('detail.close')}
                  title={t('detail.close')}
                  className="qk-no-drag flex size-11 items-center justify-center rounded-button text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary"
                >
                  <X aria-hidden size={20} />
                </button>
              </div>
            </div>
            <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
              <TaskPage id={panelTaskId} state={needsYou} embedded />
            </div>
          </aside>
        )}
        <PhoneThumbNav
          route={route}
          count={count}
          tasks={needsYou.tasks}
          connection={needsYou.connection}
          runtime={needsYou.assistant?.runtime}
          onOpenSearch={() => setCommandOpen(true)}
        />
      </div>
      <CommandPalette
        open={commandOpen}
        onOpenChange={setCommandOpen}
        tasks={needsYou.tasks}
        routines={needsYou.routines ?? []}
        messages={needsYou.assistant?.messages ?? []}
        now={now}
        currentPlace={place}
        loading={needsYou.items === undefined}
      />
    </ShellContext.Provider>
  );
}
