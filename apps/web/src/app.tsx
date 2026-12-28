// The shell (DESIGN 2): Conversation-first across web and desktop, with zero permanent left
// sidebar rail. At top-center sits the Living Quokka anchor (organic in-place hover Peek & click/
// Cmd+K Full Hub on desktop/tablet; 1:1 right-push Left Desk on phone-width web). Settings sits
// quietly at bottom-left on desktop (Cmd/Ctrl+,) and inside the Left Desk footer on phone, opening
// as a floating overlay over the current screen (bottom-up sheet on phone) with Routines folded in.
// Connection state surfaces only when offline/signed out.
import type { ChatAbout } from '@quokka/protocol';
import { t } from '@quokka/strings';
import { ArrowsOutSimple, X } from '@phosphor-icons/react';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type TouchEvent as ReactTouchEvent,
} from 'react';
import { NeedsYouCount } from './components/parts.tsx';
import {
  BottomLeftSettingsButton,
  PhoneLeftDesk,
  QuokkaTopBar,
  type HubMode,
} from './components/quokka-hub.tsx';
import { SettingsOverlay } from './components/settings-overlay.tsx';
import { offerComposerAbout, setAssistantAbout } from './components/composer.tsx';
import { registerEscapeFallback, useDismissLayer } from './lib/back-stack.ts';
import { desktopBridge } from './lib/desktop.ts';
import { formatPoliteAnnouncement, nextNeedsYouAnnouncement } from './lib/live-announce.ts';
import {
  clampDetailPanelWidth,
  maxDetailPanelWidth,
  nextPanelWidthForKey,
  PANEL_DEFAULT_WIDTH,
  PANEL_MIN_WIDTH,
  readStoredPanelWidth,
  writeStoredPanelWidth,
} from './lib/panel-width.ts';
import {
  preloadAllPages,
  ReportPage,
  ReportPanel,
  RoutinesPage,
  SettingsPage,
  TaskPage,
  TodayPage,
} from './lib/page-loaders.ts';
import {
  backLinkTarget,
  canGoBackInApp,
  currentHistoryState,
  ensureInitialHistoryEntry,
  navigateBack,
  navigateTo,
  openedFrom,
  pathMatchesPlace,
  PATHS,
  PLACE_LABEL_KEYS,
  readScrollPosition,
  replaceTo,
  routineReportPath,
  saveScrollPosition,
  taskPath,
  useRoute,
  withDetailPanel,
  type DetailPanel,
  type Place,
  type Route,
} from './lib/router.ts';
import {
  ShellContext,
  type PanelHeaderState,
  type TopBarOwner,
  type TopBarSlot,
} from './lib/shell-context.ts';
import { isSearchShortcut, isSettingsShortcut } from './lib/shell-nav.ts';
import { DraftStoreContext, useNeedsYouWithDraft } from './lib/use-needs-you.ts';
import { useNow } from './lib/use-now.ts';
import { ChatPage } from './pages/chat.tsx';

const labelOf = (place: Place) => t(PLACE_LABEL_KEYS[place]);

function isSettingsPath(path: string): boolean {
  const pathname = path.split(/[?#]/, 1)[0] ?? '/';
  const clean = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;
  return clean === '/settings' || clean.startsWith('/settings/') || clean === '/routines';
}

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
  const settingsOpen = place === 'settings';
  const lastBackgroundRef = useRef<{ route: Route; url: string } | null>(null);
  if (!settingsOpen) {
    const url =
      typeof window !== 'undefined'
        ? window.location.pathname + window.location.search + window.location.hash
        : PATHS.chat;
    lastBackgroundRef.current = { route, url };
  }
  const displayRoute: Route = settingsOpen
    ? (lastBackgroundRef.current?.route ?? { place: 'chat' })
    : route;
  const displayPlace = displayRoute.place;
  const {
    state: needsYou,
    draftStore,
    taskDraftStore,
    reconcile,
    loadOlderMessages,
  } = useNeedsYouWithDraft();
  const now = useNow(30_000);
  const count = needsYou.items?.length ?? 0;
  const scrollRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const [hubMode, setHubMode] = useState<HubMode>('closed');
  const [phoneDeskOpen, setPhoneDeskOpen] = useState(false);
  const [deskWidth, setDeskWidth] = useState<number>(computeDeskWidth);
  const [dragOffset, setDragOffset] = useState<number | null>(null);
  const [viewportWidth, setViewportWidth] = useState<number>(() =>
    typeof window !== 'undefined' ? window.innerWidth : 1440,
  );
  const [panelWidth, setPanelWidth] = useState<number>(() =>
    readStoredPanelWidth(typeof window !== 'undefined' ? window.innerWidth : 1440),
  );
  const [resizingPanel, setResizingPanel] = useState(false);
  const panelResizeRef = useRef<{ startX: number; startWidth: number } | null>(null);
  const [composerFocused, setComposerFocused] = useState(false);
  const panel: DetailPanel | undefined =
    displayRoute.taskId || displayRoute.runId ? undefined : displayRoute.panel;
  const panelTaskId = panel?.kind === 'task' ? panel.taskId : undefined;
  const panelReportKey = panel?.kind === 'report' ? `${panel.routineId}:${panel.runId}` : undefined;
  const [panelFocusToken, setPanelFocusToken] = useState(0);
  const [chatTopBar, setChatTopBar] = useState<TopBarSlot | undefined>();
  const [taskTopBar, setTaskTopBar] = useState<TopBarSlot | undefined>();
  const [reportTopBar, setReportTopBar] = useState<TopBarSlot | undefined>();
  const [pageScrolled, setPageScrolled] = useState(false);
  const [panelHeader, setPanelHeader] = useState<PanelHeaderState | undefined>();
  const [chatMounted, setChatMounted] = useState(() => displayPlace === 'chat');
  const [shellNeedsYouAnnouncement, setShellNeedsYouAnnouncement] = useState('');
  const shellKnownIdsRef = useRef<ReadonlySet<string> | undefined>(undefined);
  const shellAnnounceSeqRef = useRef(0);
  const activeEntryIdRef = useRef<number | undefined>(displayRoute.entryId);
  activeEntryIdRef.current = displayRoute.entryId;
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
  const prevWideDetailRef = useRef(wideDetail);
  const [isPhone, setIsPhone] = useState(() =>
    typeof window !== 'undefined' ? window.matchMedia(PHONE_QUERY).matches : false,
  );

  // Stamp the initial history entry once so in-app Back and scroll restoration know the session root.
  useEffect(() => {
    const entryId = ensureInitialHistoryEntry();
    if (activeEntryIdRef.current === undefined) activeEntryIdRef.current = entryId;
  }, []);

  // Announce newly arrived Needs-you items politely when away from Today (Today announces its own).
  useEffect(() => {
    const { nextIds, addedCount } = nextNeedsYouAnnouncement(
      shellKnownIdsRef.current,
      needsYou.items,
    );
    shellKnownIdsRef.current = nextIds;
    if (addedCount > 0 && displayPlace !== 'today') {
      shellAnnounceSeqRef.current += 1;
      setShellNeedsYouAnnouncement(
        formatPoliteAnnouncement(
          t('needsYou.added', { count: addedCount }),
          shellAnnounceSeqRef.current,
        ),
      );
    }
  }, [needsYou.items, displayPlace]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const wideMq = window.matchMedia(WIDE_DETAIL_QUERY);
    const phoneMq = window.matchMedia(PHONE_QUERY);
    const update = () => {
      setWideDetail(wideMq.matches);
      setIsPhone(phoneMq.matches);
      setViewportWidth(window.innerWidth);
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

  // Close overlays on route transitions.
  useEffect(() => {
    setHubMode('closed');
    setPhoneDeskOpen(false);
  }, [route.taskId, route.runId, place]);

  // Handle `?panel=...` when the viewport is narrower than the wide side-panel threshold:
  // - Cold load on a narrow screen promotes the shared panel link to its full page.
  // - Shrinking an already-wide window strips `?panel=...` so a hidden panel never ghosts back.
  useEffect(() => {
    const wasWide = prevWideDetailRef.current;
    prevWideDetailRef.current = wideDetail;
    if (settingsOpen || wideDetail || !panel || typeof window === 'undefined') return;
    if (wasWide) {
      const currentUrl = window.location.pathname + window.location.search + window.location.hash;
      replaceTo(withDetailPanel(currentUrl, undefined));
      return;
    }
    const promotedPath =
      panel.kind === 'report'
        ? routineReportPath(panel.routineId, panel.runId)
        : taskPath(panel.taskId);
    replaceTo(promotedPath, place);
  }, [settingsOpen, wideDetail, panel, place]);

  const closeSettings = useCallback(() => {
    const state = currentHistoryState();
    if (canGoBackInApp() && state.prevPath !== undefined && !isSettingsPath(state.prevPath)) {
      window.history.back();
      return;
    }
    const bgUrl = lastBackgroundRef.current?.url;
    if (bgUrl && !isSettingsPath(bgUrl)) {
      navigateTo(bgUrl);
      return;
    }
    const backTarget = backLinkTarget(route);
    const fallback =
      backTarget && backTarget !== 'settings' && backTarget !== 'routines'
        ? PATHS[backTarget]
        : PATHS.chat;
    navigateTo(fallback);
  }, [route]);

  // Global keyboard shortcuts: Cmd/Ctrl+K (Quokka hub), Cmd/Ctrl+, (Settings overlay toggle).
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (isSearchShortcut(event)) {
        if (settingsOpen) return;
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
        if (settingsOpen) {
          closeSettings();
        } else {
          navigateTo(PATHS.settings, displayPlace);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [settingsOpen, displayPlace, isPhone, closeSettings]);

  // Escape fallback when no overlay/dialog layer is active: go back through real history.
  useEffect(() => {
    return registerEscapeFallback((event) => {
      if (!settingsOpen && displayPlace !== 'chat' && !isEditableOrOverlayTarget(event.target)) {
        event.preventDefault();
        const target = backLinkTarget(displayRoute) ?? 'chat';
        navigateBack(target, { matchPrevPath: (prev) => pathMatchesPlace(prev, target) });
      }
    });
  }, [settingsOpen, displayPlace, displayRoute]);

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
    if (displayPlace === 'chat' && needsYou.connection !== 'signedOut') {
      setChatMounted(true);
    } else if (needsYou.connection === 'signedOut' && displayPlace !== 'chat') {
      setChatMounted(false);
    }
  }, [displayPlace, needsYou.connection]);

  // Warm the Markdown chunk and the other pages during idle time so opening them doesn't stall.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    if ('requestIdleCallback' in window) {
      const id = window.requestIdleCallback(preloadAllPages, { timeout: 2500 });
      return () => window.cancelIdleCallback(id);
    }
    const timer = setTimeout(preloadAllPages, 1500);
    return () => clearTimeout(timer);
  }, []);

  // Restore saved scroll position when returning through history, and land cleanly at top on fresh visits.
  useLayoutEffect(() => {
    if (displayPlace === 'chat' || displayRoute.taskId) {
      setPageScrolled(false);
      return;
    }
    const el = scrollRef.current;
    const saved = readScrollPosition(displayRoute.entryId);
    const targetTop = saved ?? 0;
    if (el) el.scrollTop = targetTop;
    setPageScrolled(targetTop > 4);
  }, [
    displayPlace,
    displayRoute.routineId,
    displayRoute.runId,
    displayRoute.entryId,
    displayRoute.taskId,
  ]);

  useEffect(() => {
    setPanelHeader(undefined);
  }, [panel?.kind, panelTaskId, panelReportKey]);

  const setTopBarSlot = useCallback((owner: TopBarOwner, slot: TopBarSlot | undefined) => {
    if (owner === 'chat') setChatTopBar(slot);
    else if (owner === 'report') setReportTopBar(slot);
    else setTaskTopBar(slot);
  }, []);

  const openTaskPanel = useCallback(
    (taskId: string, from?: Place, options?: { focusComposer?: boolean }) => {
      if (
        typeof window !== 'undefined' &&
        window.matchMedia(WIDE_DETAIL_QUERY).matches &&
        (from === 'today' || from === 'chat') &&
        !isSettingsPath(window.location.pathname)
      ) {
        const currentUrl = window.location.pathname + window.location.search + window.location.hash;
        navigateTo(withDetailPanel(currentUrl, { kind: 'task', taskId }), openedFrom());
        if (options?.focusComposer) setPanelFocusToken((n) => n + 1);
        return;
      }
      navigateTo(taskPath(taskId), from);
    },
    [],
  );

  const closeTaskPanel = useCallback(() => {
    if (typeof window === 'undefined' || !panel) return;
    const currentUrl = window.location.pathname + window.location.search + window.location.hash;
    const withoutPanel = withDetailPanel(currentUrl, undefined);
    if (canGoBackInApp() && currentHistoryState().prevPath === withoutPanel) {
      window.history.back();
      return;
    }
    replaceTo(withoutPanel);
  }, [panel]);

  const openReport = useCallback((routineId: string, runId: string, from?: Place) => {
    if (
      typeof window !== 'undefined' &&
      window.matchMedia(WIDE_DETAIL_QUERY).matches &&
      (from === 'today' || from === 'chat') &&
      !isSettingsPath(window.location.pathname)
    ) {
      const currentUrl = window.location.pathname + window.location.search + window.location.hash;
      navigateTo(withDetailPanel(currentUrl, { kind: 'report', routineId, runId }), openedFrom());
      return;
    }
    navigateTo(routineReportPath(routineId, runId), from);
  }, []);

  const askAbout = useCallback(
    (about: ChatAbout, from?: Place) => {
      // Already in Conversation: what is being written there stays, the reference joins it.
      const accepted = offerComposerAbout(about);
      if (accepted && !settingsOpen) return;
      // Queue the reference without clearing any unsent draft waiting in Conversation.
      if (!accepted) setAssistantAbout(about);
      navigateTo(PATHS.chat, from);
    },
    [settingsOpen],
  );

  // Phone-width 1:1 right-push touch gesture on Conversation (Mobile Mode C).
  const handleTouchStart = (event: ReactTouchEvent<HTMLDivElement>) => {
    if (!isPhone || settingsOpen || displayPlace !== 'chat' || event.touches.length !== 1) return;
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
  const showPanel = Boolean(panel && !displayRoute.taskId && !displayRoute.runId && wideDetail);

  // Register overlays in the global LIFO dismiss stack (topmost wins on Escape; phone Left Desk
  // syncs a sentinel history entry so OS swipe-back closes the drawer instead of leaving the page).
  useDismissLayer(showPanel && !settingsOpen, closeTaskPanel);
  useDismissLayer(
    phoneDeskOpen && !settingsOpen,
    useCallback(() => setPhoneDeskOpen(false), []),
    { historyKey: isPhone ? 'phone-desk' : undefined },
  );
  useDismissLayer(
    hubMode !== 'closed' && !settingsOpen,
    useCallback(() => setHubMode('closed'), []),
  );

  const effectivePanelWidth = clampDetailPanelWidth(panelWidth, viewportWidth);
  const maxPanelWidth = maxDetailPanelWidth(viewportWidth);

  const commitPanelWidth = useCallback(
    (next: number) => {
      const clamped = clampDetailPanelWidth(next, viewportWidth);
      setPanelWidth(clamped);
      writeStoredPanelWidth(clamped);
    },
    [viewportWidth],
  );

  const handlePanelResizePointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return;
      event.preventDefault();
      event.currentTarget.setPointerCapture(event.pointerId);
      panelResizeRef.current = { startX: event.clientX, startWidth: effectivePanelWidth };
      setResizingPanel(true);
    },
    [effectivePanelWidth],
  );

  const handlePanelResizePointerMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const active = panelResizeRef.current;
      if (!active) return;
      const delta = active.startX - event.clientX;
      setPanelWidth(clampDetailPanelWidth(active.startWidth + delta, viewportWidth));
    },
    [viewportWidth],
  );

  const handlePanelResizePointerEnd = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const active = panelResizeRef.current;
      if (!active) return;
      panelResizeRef.current = null;
      setResizingPanel(false);
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
      const delta = active.startX - event.clientX;
      commitPanelWidth(active.startWidth + delta);
    },
    [commitPanelWidth],
  );

  const handlePanelResizeKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      const next = nextPanelWidthForKey(
        event.key,
        event.shiftKey,
        effectivePanelWidth,
        viewportWidth,
      );
      if (next === undefined) return;
      event.preventDefault();
      commitPanelWidth(next);
    },
    [commitPanelWidth, effectivePanelWidth, viewportWidth],
  );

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
      reconcile,
      loadOlderMessages,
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
      reconcile,
      loadOlderMessages,
    ],
  );

  const activeTopBar: TopBarSlot | undefined =
    displayPlace === 'chat'
      ? chatTopBar
      : displayRoute.taskId
        ? taskTopBar
        : displayRoute.routineId && displayRoute.runId
          ? (reportTopBar ?? (pageScrolled ? { scrolled: true } : undefined))
          : pageScrolled
            ? { scrolled: true }
            : undefined;
  const activeTaskId = displayRoute.taskId ?? (showPanel ? panelTaskId : undefined);

  const panelPath =
    panel?.kind === 'report'
      ? routineReportPath(panel.routineId, panel.runId)
      : taskPath(panelTaskId ?? '');

  const expandPanelToFullPage = useCallback(
    (event: React.MouseEvent<HTMLAnchorElement>) => {
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
        return;
      event.preventDefault();
      const currentUrl = window.location.pathname + window.location.search + window.location.hash;
      const withoutPanel = withDetailPanel(currentUrl, undefined);
      // When the side panel was pushed over the current page, replace it with the full page so
      // pressing Back from the full page returns directly to the underlying page without re-opening the panel.
      if (canGoBackInApp() && currentHistoryState().prevPath === withoutPanel) {
        replaceTo(panelPath, displayPlace);
        return;
      }
      navigateTo(panelPath, displayPlace);
    },
    [panelPath, displayPlace],
  );

  const currentDeskOffset = isPhone
    ? dragOffset !== null
      ? dragOffset
      : phoneDeskOpen
        ? deskWidth
        : 0
    : 0;
  const deskVisible = isPhone && (phoneDeskOpen || dragOffset !== null);

  return (
    <DraftStoreContext.Provider value={draftStore}>
      <ShellContext.Provider value={shellValue}>
        <p className="sr-only" role="status" aria-live="polite" aria-atomic="true">
          {shellNeedsYouAnnouncement}
        </p>

        <div className="relative flex h-dvh overflow-hidden bg-surface-page text-text-primary">
          {/* Phone-width (<640px) Left Desk resting beneath the right-pushed stage (Mobile Mode C). */}
          {deskVisible && (
            <div
              aria-hidden={settingsOpen || undefined}
              inert={settingsOpen || undefined}
              style={{ width: `${deskWidth}px` }}
              className="fixed inset-y-0 left-0 z-10 flex flex-col border-r border-line bg-surface-page tablet:hidden"
            >
              <PhoneLeftDesk
                open={phoneDeskOpen || dragOffset !== null}
                state={needsYou}
                now={now}
                currentPlace={displayPlace}
                onClose={() => setPhoneDeskOpen(false)}
              />
            </div>
          )}

          {/* Primary viewport stage (shifts right 1:1 on phone when Left Desk is dragged/opened). */}
          <div
            ref={stageRef}
            aria-hidden={settingsOpen || undefined}
            inert={settingsOpen || undefined}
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
                route={displayRoute}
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
                    aria-hidden={displayPlace !== 'chat' || undefined}
                    inert={displayPlace !== 'chat' || undefined}
                    className={
                      displayPlace === 'chat'
                        ? 'flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden'
                        : 'qk-keep-alive-hidden min-h-0 min-w-0 flex-col overflow-hidden'
                    }
                  >
                    <ChatPage
                      state={needsYou}
                      draftStore={draftStore}
                      active={displayPlace === 'chat'}
                    />
                  </div>
                )}
                {displayPlace !== 'chat' &&
                  (displayRoute.taskId ? (
                    <TaskPage id={displayRoute.taskId} state={needsYou} wide={wideDetail} inShell />
                  ) : (
                    <div
                      ref={scrollRef}
                      onScroll={(event) => {
                        const top = event.currentTarget.scrollTop;
                        saveScrollPosition(activeEntryIdRef.current, top);
                        const next = top > 4;
                        setPageScrolled((prev) => (prev === next ? prev : next));
                      }}
                      className={
                        'qk-gutter relative flex min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden overflow-y-auto ' +
                        (displayPlace === 'today'
                          ? 'bg-surface-grouped tablet:bg-surface-page'
                          : '')
                      }
                    >
                      <main className="mx-auto flex min-w-0 w-full max-w-(--qk-reading-width) flex-1 flex-col gap-4 px-4 pt-4 pb-[calc(env(safe-area-inset-bottom)+24px)] tablet:px-8 tablet:pt-6 tablet:pb-8">
                        {displayPlace === 'today' ? (
                          <TodayPage state={needsYou} />
                        ) : displayRoute.routineId && displayRoute.runId ? (
                          <ReportPage
                            routineId={displayRoute.routineId}
                            runId={displayRoute.runId}
                            state={needsYou}
                            inShell
                          />
                        ) : (
                          <RoutinesPage state={needsYou} />
                        )}
                      </main>
                    </div>
                  ))}
              </div>
            </div>

            {showPanel && panel && (
              <aside
                aria-label={t(panel.kind === 'task' ? 'detail.panelLabel' : 'detail.reportLabel')}
                style={{ width: `${effectivePanelWidth}px` }}
                className={
                  'relative hidden h-full shrink-0 flex-col overflow-hidden border-l border-line bg-surface-page min-[1280px]:flex ' +
                  (resizingPanel
                    ? 'select-none'
                    : 'transition-[width,opacity] duration-200 motion-reduce:transition-none')
                }
              >
                <div
                  role="separator"
                  aria-orientation="vertical"
                  aria-label={t('detail.resizePanel')}
                  aria-valuenow={effectivePanelWidth}
                  aria-valuemin={PANEL_MIN_WIDTH}
                  aria-valuemax={maxPanelWidth}
                  tabIndex={0}
                  title={t('detail.resizePanel')}
                  onPointerDown={handlePanelResizePointerDown}
                  onPointerMove={handlePanelResizePointerMove}
                  onPointerUp={handlePanelResizePointerEnd}
                  onPointerCancel={handlePanelResizePointerEnd}
                  onDoubleClick={() => commitPanelWidth(PANEL_DEFAULT_WIDTH)}
                  onKeyDown={handlePanelResizeKeyDown}
                  className="qk-no-drag group absolute inset-y-0 -left-1 z-30 w-2 cursor-col-resize touch-pan-y focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent"
                >
                  <span
                    aria-hidden
                    className={
                      'pointer-events-none absolute inset-y-0 left-1 w-0.5 transition-colors ' +
                      (resizingPanel
                        ? 'bg-accent'
                        : 'bg-transparent group-hover:bg-accent/50 group-focus-visible:bg-accent')
                    }
                  />
                </div>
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
                      onClick={expandPanelToFullPage}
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
                      from={displayPlace}
                      onRunChange={(runId) => {
                        const currentUrl =
                          window.location.pathname + window.location.search + window.location.hash;
                        replaceTo(
                          withDetailPanel(currentUrl, {
                            kind: 'report',
                            routineId: panel.routineId,
                            runId,
                          }),
                        );
                      }}
                      onPanelHeaderChange={setPanelHeader}
                    />
                  )}
                </div>
              </aside>
            )}
          </div>

          {/* Desktop (>=1024px) single quiet bottom-left Settings entry (DESIGN 2). */}
          <div aria-hidden={settingsOpen || undefined} inert={settingsOpen || undefined}>
            <BottomLeftSettingsButton
              visible={displayPlace === 'chat' || displayPlace === 'today'}
              dimmed={composerFocused}
              from={displayPlace}
            />
          </div>

          {/* Floating Claude-style Settings overlay (centered modal on desktop/tablet, bottom-up sheet on phone). */}
          <SettingsOverlay open={settingsOpen} titleBar={titleBar} onClose={closeSettings}>
            <SettingsPage
              state={needsYou}
              section={route.settingsSection ?? 'assistant'}
              onClose={closeSettings}
            />
          </SettingsOverlay>
        </div>
      </ShellContext.Provider>
    </DraftStoreContext.Provider>
  );
}
