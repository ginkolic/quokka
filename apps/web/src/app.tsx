// The shell (DESIGN 2): Conversation-first across web and desktop, with zero permanent left
// sidebar rail. At top-center sits the Living Quokka anchor (organic in-place hover Peek & click/
// Cmd+K Full Hub on desktop/tablet; 1:1 right-push Left Desk on phone-width web). Settings sits
// quietly at bottom-left on desktop (Cmd/Ctrl+,) and inside the Left Desk footer on phone, with
// Routines folded into Settings -> Routines. Connection state surfaces only when offline/signed out.
import { groupTasks } from '@quokka/client-core';
import type { Task } from '@quokka/protocol';
import { t } from '@quokka/strings';
import { ArrowsOutSimple, ListChecks, X } from '@phosphor-icons/react';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type TouchEvent as ReactTouchEvent,
} from 'react';
import { EmptyState, LinkButton, NeedsYouCount } from './components/parts.tsx';
import {
  BottomLeftSettingsButton,
  PhoneLeftDesk,
  QuokkaTopBar,
  type HubMode,
} from './components/quokka-hub.tsx';
import { preloadMarkdown } from './components/rich-text.tsx';
import { desktopBridge } from './lib/desktop.ts';
import { formatPoliteAnnouncement, nextNeedsYouAnnouncement } from './lib/live-announce.ts';
import {
  navigateTo,
  onLinkClick,
  PATHS,
  PLACE_LABEL_KEYS,
  taskPath,
  useRoute,
  type Place,
} from './lib/router.ts';
import { ShellContext } from './lib/shell-context.ts';
import { isSearchShortcut, isSettingsShortcut } from './lib/shell-nav.ts';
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
import { ReportPage } from './pages/report.tsx';
import { RoutinesPage } from './pages/routines.tsx';
import { SettingsPage } from './pages/settings.tsx';
import { TaskPage } from './pages/task.tsx';
import { TasksPage } from './pages/tasks.tsx';
import { TodayPage } from './pages/today.tsx';

const labelOf = (place: Place) => t(PLACE_LABEL_KEYS[place]);

// Settings is wider on desktop to hold its section list beside a reading-width column (DESIGN 7).
const widthOf = (place: Place, taskId: string | undefined) =>
  place === 'settings' && !taskId ? 'desktop:max-w-228' : '';

const WIDE_DETAIL_QUERY = '(min-width: 1280px)';
const PHONE_QUERY = '(max-width: 639px)';
const DESK_WIDTH_RATIO = 0.84;
const DESK_MAX_WIDTH = 320;

function computeDeskWidth(): number {
  if (typeof window === 'undefined') return 300;
  return Math.min(DESK_MAX_WIDTH, Math.round(window.innerWidth * DESK_WIDTH_RATIO));
}

function isEditableOrOverlayTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable) {
    return true;
  }
  return Boolean(target.closest('[role="dialog"], [role="menu"], [role="listbox"], [data-popup]'));
}

function hasHorizontalScrollAncestor(
  target: EventTarget | null,
  stopAt: HTMLElement | null,
): boolean {
  let node = target instanceof HTMLElement ? target : null;
  while (node && node !== stopAt) {
    if (node.scrollWidth > node.clientWidth + 4) {
      const style = window.getComputedStyle(node);
      if (style.overflowX === 'auto' || style.overflowX === 'scroll') return true;
    }
    node = node.parentElement;
  }
  return false;
}

export function TasksWorkbenchSplit({
  state,
  splitTaskId,
  onSelectTask,
}: {
  state: ReturnType<typeof useNeedsYouWithDraft>['state'];
  splitTaskId: string | undefined;
  onSelectTask: (task: Task) => void;
}) {
  const workbenchRef = useRef<HTMLDivElement>(null);
  const storedWidth = useTasksSidebarWidth();
  const [containerWidth, setContainerWidth] = useState<number | undefined>();
  const [dragging, setDragging] = useState(false);
  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startWidth: number;
    lastWidth: number;
    moved: boolean;
  } | null>(null);
  const bindSidebarScrollbar = useOnDemandScrollbar<HTMLElement>();

  useEffect(() => {
    const el = workbenchRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const sync = () => setContainerWidth(el.clientWidth);
    sync();
    const observer = new ResizeObserver(sync);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const maxWidth = maxTasksSidebarWidth(containerWidth);
  const effectiveWidth = clampTasksSidebarWidth(storedWidth, containerWidth);

  const handleResizeStart = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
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
  const stageRef = useRef<HTMLDivElement>(null);
  const [hubMode, setHubMode] = useState<HubMode>('closed');
  const [phoneDeskOpen, setPhoneDeskOpen] = useState(false);
  const [deskWidth, setDeskWidth] = useState<number>(computeDeskWidth);
  const [dragOffset, setDragOffset] = useState<number | null>(null);
  const [composerFocused, setComposerFocused] = useState(false);
  const [panelTaskId, setPanelTaskId] = useState<string | undefined>();
  const [panelFocusToken, setPanelFocusToken] = useState(0);
  const [chatMounted, setChatMounted] = useState(() => place === 'chat');
  const [shellNeedsYouAnnouncement, setShellNeedsYouAnnouncement] = useState('');
  const shellKnownIdsRef = useRef<ReadonlySet<string> | undefined>(undefined);
  const shellAnnounceSeqRef = useRef(0);
  const swipeRef = useRef<{
    startX: number;
    startY: number;
    startTime: number;
    startOffset: number;
    locked: 'none' | 'horizontal' | 'vertical';
  } | null>(null);
  const [wideSplit, setWideSplit] = useState(() =>
    typeof window !== 'undefined' ? window.matchMedia(WIDE_DETAIL_QUERY).matches : false,
  );
  const [isPhone, setIsPhone] = useState(() =>
    typeof window !== 'undefined' ? window.matchMedia(PHONE_QUERY).matches : false,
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
    const wideMq = window.matchMedia(WIDE_DETAIL_QUERY);
    const phoneMq = window.matchMedia(PHONE_QUERY);
    const update = () => {
      setWideSplit(wideMq.matches);
      setIsPhone(phoneMq.matches);
      setDeskWidth(computeDeskWidth());
      if (!phoneMq.matches) setPhoneDeskOpen(false);
    };
    wideMq.addEventListener('change', update);
    phoneMq.addEventListener('change', update);
    window.addEventListener('resize', update);
    return () => {
      wideMq.removeEventListener('change', update);
      phoneMq.removeEventListener('change', update);
      window.removeEventListener('resize', update);
    };
  }, []);

  useEffect(() => {
    document.title = `${labelOf(place)} · ${t('app.name')}`;
  }, [place]);

  // Listen for main-process navigation requests (notifications, tray menu, quokka:// deep links).
  useEffect(() => {
    const bridge = desktopBridge();
    if (!bridge) return;
    return bridge.onNavigate((path) => {
      setHubMode('closed');
      setPhoneDeskOpen(false);
      navigateTo(path);
    });
  }, []);

  // Close overlays and right task panel on route transitions.
  useEffect(() => {
    setHubMode('closed');
    setPhoneDeskOpen(false);
    if (route.taskId || place === 'tasks') setPanelTaskId(undefined);
  }, [route.taskId, place]);

  // Global keyboard shortcuts: Cmd/Ctrl+K (Quokka hub), Cmd/Ctrl+, (Settings), Escape (back/close).
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (isSearchShortcut(event)) {
        event.preventDefault();
        if (isPhone) {
          setPhoneDeskOpen((prev) => !prev);
        } else {
          setHubMode((prev) => (prev === 'full' ? 'closed' : 'full'));
        }
        return;
      }
      if (isSettingsShortcut(event)) {
        event.preventDefault();
        setHubMode('closed');
        setPhoneDeskOpen(false);
        navigateTo(PATHS.settings, place);
        return;
      }
      if (event.key === 'Escape') {
        if (hubMode !== 'closed') {
          event.preventDefault();
          setHubMode('closed');
          return;
        }
        if (phoneDeskOpen) {
          event.preventDefault();
          setPhoneDeskOpen(false);
          return;
        }
        if (panelTaskId) {
          event.preventDefault();
          setPanelTaskId(undefined);
          return;
        }
        if (place !== 'chat' && !isEditableOrOverlayTarget(event.target)) {
          event.preventDefault();
          navigateTo(PATHS.chat);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [hubMode, phoneDeskOpen, panelTaskId, place, isPhone]);

  // Gently fade bottom-left Settings icon while typing in Conversation composer.
  useEffect(() => {
    const syncFocus = () => {
      const active = document.activeElement;
      setComposerFocused(active instanceof HTMLElement && active.tagName === 'TEXTAREA');
    };
    document.addEventListener('focusin', syncFocus);
    document.addEventListener('focusout', syncFocus);
    return () => {
      document.removeEventListener('focusin', syncFocus);
      document.removeEventListener('focusout', syncFocus);
    };
  }, []);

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

  // Phone-width 1:1 right-push touch gesture on Conversation (Mobile Mode C).
  const handleTouchStart = (event: ReactTouchEvent<HTMLDivElement>) => {
    if (!isPhone || place !== 'chat' || event.touches.length !== 1) return;
    if (!phoneDeskOpen && hasHorizontalScrollAncestor(event.target, stageRef.current)) return;
    const touch = event.touches[0]!;
    swipeRef.current = {
      startX: touch.clientX,
      startY: touch.clientY,
      startTime: Date.now(),
      startOffset: phoneDeskOpen ? deskWidth : 0,
      locked: 'none',
    };
  };

  const handleTouchMove = (event: ReactTouchEvent<HTMLDivElement>) => {
    const swipe = swipeRef.current;
    if (!swipe || event.touches.length !== 1) return;
    const touch = event.touches[0]!;
    const dx = touch.clientX - swipe.startX;
    const dy = touch.clientY - swipe.startY;
    if (swipe.locked === 'none') {
      if (Math.abs(dy) > 10 && Math.abs(dy) > Math.abs(dx)) {
        swipe.locked = 'vertical';
        return;
      }
      if (Math.abs(dx) > 12 && Math.abs(dx) > Math.abs(dy) * 1.35) {
        // Only start dragging right when closed, or left when open.
        if (!phoneDeskOpen && dx <= 0) {
          swipe.locked = 'vertical';
          return;
        }
        if (phoneDeskOpen && dx >= 0) {
          swipe.locked = 'vertical';
          return;
        }
        swipe.locked = 'horizontal';
      } else {
        return;
      }
    }
    if (swipe.locked !== 'horizontal') return;
    const next = Math.max(0, Math.min(deskWidth, swipe.startOffset + dx));
    setDragOffset(next);
  };

  const handleTouchEnd = () => {
    const swipe = swipeRef.current;
    swipeRef.current = null;
    if (!swipe || swipe.locked !== 'horizontal' || dragOffset === null) {
      setDragOffset(null);
      return;
    }
    const elapsed = Math.max(1, Date.now() - swipe.startTime);
    const velocity = (dragOffset - swipe.startOffset) / elapsed;
    const shouldOpen =
      velocity > 0.35 ? true : velocity < -0.35 ? false : dragOffset > deskWidth * 0.32;
    setPhoneDeskOpen(shouldOpen);
    setDragOffset(null);
  };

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

  const currentDeskOffset = isPhone
    ? dragOffset !== null
      ? dragOffset
      : phoneDeskOpen
        ? deskWidth
        : 0
    : 0;
  const deskVisible = isPhone && (phoneDeskOpen || dragOffset !== null);

  return (
    <ShellContext.Provider value={shellValue}>
      <p className="sr-only" role="status" aria-live="polite" aria-atomic="true">
        {shellNeedsYouAnnouncement}
      </p>

      <div className="relative flex h-dvh overflow-hidden bg-surface-page text-text-primary">
        {/* Phone-width (<640px) Left Desk resting beneath the right-pushed stage (Mobile Mode C). */}
        {deskVisible && (
          <div
            style={{ width: `${deskWidth}px` }}
            className="fixed inset-y-0 left-0 z-10 flex flex-col border-r border-line bg-surface-page tablet:hidden"
          >
            <PhoneLeftDesk
              open={phoneDeskOpen || dragOffset !== null}
              state={needsYou}
              now={now}
              currentPlace={place}
              onClose={() => setPhoneDeskOpen(false)}
            />
          </div>
        )}

        {/* Primary viewport stage (shifts right 1:1 on phone when Left Desk is dragged/opened). */}
        <div
          ref={stageRef}
          onTouchStart={handleTouchStart}
          onTouchMove={handleTouchMove}
          onTouchEnd={handleTouchEnd}
          onTouchCancel={handleTouchEnd}
          style={
            isPhone && currentDeskOffset > 0
              ? { transform: `translate3d(${currentDeskOffset}px, 0, 0)` }
              : undefined
          }
          className={
            'relative z-20 flex min-h-0 min-w-0 flex-1 overflow-hidden bg-surface-page ' +
            (dragOffset === null
              ? 'transition-transform duration-200 motion-reduce:transition-none'
              : '')
          }
        >
          {/* Click-outside scrim over the right-pushed Conversation when Phone Left Desk is open. */}
          {isPhone && phoneDeskOpen && dragOffset === null && (
            <button
              type="button"
              aria-label={t('shell.hub.closeDesk')}
              onClick={() => setPhoneDeskOpen(false)}
              className="absolute inset-0 z-50 cursor-pointer bg-overlay-scrim tablet:hidden"
            />
          )}

          <div
            aria-hidden={(isPhone && phoneDeskOpen) || undefined}
            inert={(isPhone && phoneDeskOpen) || undefined}
            className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
          >
            <QuokkaTopBar
              route={route}
              state={needsYou}
              now={now}
              titleBar={titleBar}
              reserveWindowControls={isWinOverlay && !showPanel}
              hubMode={hubMode}
              onHubModeChange={setHubMode}
              onOpenPhoneDesk={() => setPhoneDeskOpen(true)}
              needsYouBadge={<NeedsYouCount count={count} />}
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
                      className={`mx-auto flex min-w-0 w-full max-w-(--qk-reading-width) flex-1 flex-col gap-4 px-4 pt-4 pb-[calc(env(safe-area-inset-bottom)+24px)] tablet:px-8 tablet:pt-6 tablet:pb-8 ${widthOf(place, route.taskId)}`}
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
                  'z-10 flex min-h-13 shrink-0 items-center justify-between gap-2 border-b border-line bg-surface-page px-4 ' +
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
        </div>

        {/* Desktop (>=1024px) single quiet bottom-left Settings entry (DESIGN 2). */}
        <BottomLeftSettingsButton
          visible={place === 'chat' || place === 'today'}
          dimmed={composerFocused}
          from={place}
        />
      </div>
    </ShellContext.Provider>
  );
}
