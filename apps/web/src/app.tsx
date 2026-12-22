// The shell (DESIGN 2): Conversation-first across web and desktop, with zero permanent left
// sidebar rail. At top-center sits the Living Quokka anchor (organic in-place hover Peek & click/
// Cmd+K Full Hub on desktop/tablet; 1:1 right-push Left Desk on phone-width web). Settings sits
// quietly at bottom-left on desktop (Cmd/Ctrl+,) and inside the Left Desk footer on phone, with
// Routines folded into Settings -> Routines. Connection state surfaces only when offline/signed out.
import type { ChatAbout } from '@quokka/protocol';
import { t } from '@quokka/strings';
import { ArrowsOutSimple, X } from '@phosphor-icons/react';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type TouchEvent as ReactTouchEvent,
} from 'react';
import { NeedsYouCount } from './components/parts.tsx';
import {
  BottomLeftSettingsButton,
  PhoneLeftDesk,
  QuokkaTopBar,
  type HubMode,
} from './components/quokka-hub.tsx';
import { offerComposerAbout, setAssistantPrefill } from './components/composer.tsx';
import { preloadMarkdown } from './components/rich-text.tsx';
import { desktopBridge } from './lib/desktop.ts';
import { formatPoliteAnnouncement, nextNeedsYouAnnouncement } from './lib/live-announce.ts';
import {
  navigateTo,
  onLinkClick,
  PATHS,
  PLACE_LABEL_KEYS,
  routineReportPath,
  taskPath,
  useRoute,
  type Place,
} from './lib/router.ts';
import { lazyPage } from './lib/lazy-page.tsx';
import {
  ShellContext,
  type PanelHeaderState,
  type TopBarOwner,
  type TopBarSlot,
} from './lib/shell-context.ts';
import { isSearchShortcut, isSettingsShortcut } from './lib/shell-nav.ts';
import { useNeedsYouWithDraft } from './lib/use-needs-you.ts';
import { useNow } from './lib/use-now.ts';
import { ChatPage } from './pages/chat.tsx';
import { ReportPage, ReportPanel } from './pages/report.tsx';
import { TodayPage } from './pages/today.tsx';

// Conversation and Today are the first screens; these load on their own.
const RoutinesPage = lazyPage(() => import('./pages/routines.tsx').then((m) => m.RoutinesPage));
const SettingsPage = lazyPage(() => import('./pages/settings.tsx').then((m) => m.SettingsPage));
const TaskPage = lazyPage(() => import('./pages/task.tsx').then((m) => m.TaskPage));

/** Fetch what the first screen did not need, so opening it later does not wait. */
function preloadPages(): void {
  preloadMarkdown();
  TaskPage.preload();
  SettingsPage.preload();
  RoutinesPage.preload();
}

/** What the wide-screen detail panel shows; one thing at a time. */
type DetailPanel =
  { kind: 'task'; taskId: string } | { kind: 'report'; routineId: string; runId: string };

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
  const [panel, setPanel] = useState<DetailPanel | undefined>();
  const panelTaskId = panel?.kind === 'task' ? panel.taskId : undefined;
  const panelReportKey = panel?.kind === 'report' ? `${panel.routineId}:${panel.runId}` : undefined;
  const [panelFocusToken, setPanelFocusToken] = useState(0);
  const [chatTopBar, setChatTopBar] = useState<TopBarSlot | undefined>();
  const [taskTopBar, setTaskTopBar] = useState<TopBarSlot | undefined>();
  const [pageScrolled, setPageScrolled] = useState(false);
  const [panelHeader, setPanelHeader] = useState<PanelHeaderState | undefined>();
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
  const [wideDetail, setWideDetail] = useState(() =>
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
      setWideDetail(wideMq.matches);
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

  // Close overlays on route transitions, and the right panel when its content gets its own page.
  useEffect(() => {
    setHubMode('closed');
    setPhoneDeskOpen(false);
    if (route.taskId || route.runId) setPanel(undefined);
  }, [route.taskId, route.runId, place]);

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
        if (panel) {
          event.preventDefault();
          setPanel(undefined);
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
  }, [hubMode, phoneDeskOpen, panel, place, isPhone]);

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

  // Warm the Markdown chunk and the other pages during idle time so opening them doesn't stall.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    if ('requestIdleCallback' in window) {
      const id = window.requestIdleCallback(preloadPages, { timeout: 2500 });
      return () => window.cancelIdleCallback(id);
    }
    const timer = setTimeout(preloadPages, 1500);
    return () => clearTimeout(timer);
  }, []);

  // Switching Settings sections lands cleanly at the top of the new section.
  useEffect(() => {
    if (place === 'settings') scrollRef.current?.scrollTo({ top: 0 });
  }, [place, route.settingsSection]);

  useEffect(() => {
    setPageScrolled(false);
  }, [place, route.settingsSection, route.routineId, route.runId]);

  useEffect(() => {
    setPanelHeader(undefined);
  }, [panel?.kind, panelTaskId, panelReportKey]);

  const setTopBarSlot = useCallback((owner: TopBarOwner, slot: TopBarSlot | undefined) => {
    if (owner === 'chat') setChatTopBar(slot);
    else setTaskTopBar(slot);
  }, []);

  const openTaskPanel = useCallback(
    (taskId: string, from?: Place, options?: { focusComposer?: boolean }) => {
      if (typeof window !== 'undefined' && window.matchMedia(WIDE_DETAIL_QUERY).matches) {
        if (from === 'today' || from === 'chat' || from === 'routines' || from === 'settings') {
          setPanel({ kind: 'task', taskId });
          if (options?.focusComposer) setPanelFocusToken((n) => n + 1);
          return;
        }
      }
      navigateTo(taskPath(taskId), from);
    },
    [],
  );

  const closeTaskPanel = useCallback(() => setPanel(undefined), []);

  const openReport = useCallback((routineId: string, runId: string, from?: Place) => {
    if (
      window.matchMedia(WIDE_DETAIL_QUERY).matches &&
      (from === 'today' || from === 'chat' || from === 'settings')
    ) {
      setPanel({ kind: 'report', routineId, runId });
      return;
    }
    navigateTo(routineReportPath(routineId, runId), from);
  }, []);

  const askAbout = useCallback((about: ChatAbout, from?: Place) => {
    // Already in Conversation: what is being written there stays, the reference joins it.
    if (offerComposerAbout(about)) return;
    setAssistantPrefill('', about);
    navigateTo(PATHS.chat, from);
  }, []);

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
  const showPanel = Boolean(panel && !route.taskId && !route.runId && wideDetail);

  const shellValue = useMemo(
    () => ({
      scrollRef,
      taskDraftStore,
      panelTaskId,
      taskPanelOpen: showPanel,
      panelFocusToken,
      openTaskPanel,
      closeTaskPanel,
      openReport,
      askAbout,
      setTopBarSlot,
    }),
    [
      taskDraftStore,
      panelTaskId,
      showPanel,
      panelFocusToken,
      openTaskPanel,
      closeTaskPanel,
      openReport,
      askAbout,
      setTopBarSlot,
    ],
  );

  const activeTopBar: TopBarSlot | undefined =
    place === 'chat'
      ? chatTopBar
      : route.taskId
        ? taskTopBar
        : pageScrolled
          ? { scrolled: true }
          : undefined;
  const activeTaskId = route.taskId ?? (showPanel ? panelTaskId : undefined);

  const panelPath =
    panel?.kind === 'report'
      ? routineReportPath(panel.routineId, panel.runId)
      : taskPath(panelTaskId ?? '');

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
              activeTaskId={activeTaskId}
              topBar={activeTopBar}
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
                (route.taskId ? (
                  <TaskPage id={route.taskId} state={needsYou} wide={wideDetail} inShell />
                ) : (
                  <div
                    ref={scrollRef}
                    onScroll={(event) => {
                      const next = event.currentTarget.scrollTop > 4;
                      setPageScrolled((prev) => (prev === next ? prev : next));
                    }}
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

          {showPanel && panel && (
            <aside
              aria-label={t(panel.kind === 'task' ? 'detail.panelLabel' : 'detail.reportLabel')}
              className="hidden h-full w-105 shrink-0 flex-col overflow-hidden border-l border-line bg-surface-page transition-[width,opacity] duration-200 motion-reduce:transition-none min-[1280px]:flex"
            >
              <div
                className={
                  'z-10 flex h-13 shrink-0 items-center justify-between gap-2 border-b bg-surface-page pr-2 pl-4 transition-colors ' +
                  (panelHeader?.scrolled ? 'border-line ' : 'border-transparent ') +
                  (titleBar && titleBar !== 'native' ? 'qk-drag ' : '') +
                  (isWinOverlay ? 'pr-40' : '')
                }
              >
                <div className="qk-no-drag flex min-w-0 flex-1 items-center">
                  {panelHeader?.title && (
                    <div className="qk-enter flex min-w-0 flex-1 items-center">
                      {panelHeader.title}
                    </div>
                  )}
                </div>
                <div className="flex shrink-0 items-center gap-0.5">
                  <a
                    href={panelPath}
                    onClick={onLinkClick(panelPath, place)}
                    aria-label={t('detail.openFull')}
                    title={t('detail.openFull')}
                    className="qk-no-drag flex size-11 items-center justify-center rounded-button text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary"
                  >
                    <ArrowsOutSimple aria-hidden size={18} />
                  </a>
                  <button
                    type="button"
                    onClick={closeTaskPanel}
                    aria-label={t('detail.close')}
                    title={t('detail.close')}
                    className="qk-no-drag flex size-11 items-center justify-center rounded-button text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary"
                  >
                    <X aria-hidden size={18} />
                  </button>
                </div>
              </div>
              <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
                {panel.kind === 'task' ? (
                  <TaskPage
                    id={panel.taskId}
                    state={needsYou}
                    embedded
                    onPanelHeaderChange={setPanelHeader}
                  />
                ) : (
                  <ReportPanel
                    routineId={panel.routineId}
                    runId={panel.runId}
                    state={needsYou}
                    from={place}
                    onRunChange={(runId) => setPanel({ ...panel, runId })}
                    onPanelHeaderChange={setPanelHeader}
                  />
                )}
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
