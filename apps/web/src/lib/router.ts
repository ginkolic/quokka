// The app's places as URL paths, with the browser's history (DESIGN 2): Conversation is the
// default home (`/` and `/chat`); Tasks, Needs you (`/today`), and Settings (which houses Routines
// at `/settings/routines`) open on demand with quiet return links.
import { useEffect, useMemo, useSyncExternalStore } from 'react';

/** `tasks` covers only a task's own page (`/tasks/:id`): there is no task list to go to. */
export type Place = 'today' | 'chat' | 'tasks' | 'routines' | 'settings';
/** Places with a page of their own, which Back links and navigation can lead to. */
export type PagePlace = Exclude<Place, 'tasks'>;

export type SettingsSection =
  | 'assistant'
  | 'workers'
  | 'projects'
  | 'approvals'
  | 'routines'
  | 'plugins'
  | 'skills'
  | 'memory'
  | 'general'
  | 'devices'
  | 'records';

export type LegacySettingsSection = 'appearance' | 'cleanup' | 'desktop' | 'audit' | 'usage';
export type SettingsRecordsTab = 'audit' | 'usage';

export type SettingsGroupId = 'core' | 'extensions' | 'system';

export interface SettingsGroup {
  id: SettingsGroupId;
  labelKey: 'settings.group.core' | 'settings.group.extensions' | 'settings.group.system';
  sections: readonly SettingsSection[];
}

export const SETTINGS_GROUPS: readonly SettingsGroup[] = [
  {
    id: 'core',
    labelKey: 'settings.group.core',
    sections: ['assistant', 'workers', 'projects', 'approvals'],
  },
  {
    id: 'extensions',
    labelKey: 'settings.group.extensions',
    sections: ['routines', 'plugins', 'skills', 'memory'],
  },
  {
    id: 'system',
    labelKey: 'settings.group.system',
    sections: ['general', 'devices', 'records'],
  },
];

export const SETTINGS_SECTIONS: readonly SettingsSection[] = SETTINGS_GROUPS.flatMap(
  (group) => group.sections,
);

/** Map canonical or legacy section slugs to their active SettingsSection (and Records tab). */
export function normalizeSettingsSection(
  raw: string,
): { section: SettingsSection; recordsTab?: SettingsRecordsTab } | undefined {
  if (SETTINGS_SECTIONS.includes(raw as SettingsSection)) {
    return { section: raw as SettingsSection };
  }
  switch (raw) {
    case 'appearance':
    case 'cleanup':
    case 'desktop':
      return { section: 'general' };
    case 'audit':
      return { section: 'records', recordsTab: 'audit' };
    case 'usage':
      return { section: 'records', recordsTab: 'usage' };
    default:
      return undefined;
  }
}

export const PATHS: Record<PagePlace, string> = {
  today: '/today',
  chat: '/chat',
  routines: '/settings/routines',
  settings: '/settings',
};

export const PLACE_LABEL_KEYS = {
  today: 'nav.today',
  chat: 'nav.chat',
  tasks: 'nav.tasks',
  routines: 'nav.routines',
  settings: 'nav.settings',
} as const satisfies Record<Place, string>;

export interface Route {
  place: Place;
  /** On a task's own page. */
  taskId?: string;
  /** On a routine report page (/routines/:id/runs/:runId). */
  routineId?: string;
  runId?: string;
  /** Active section under Settings (defaults to `assistant`). */
  settingsSection?: SettingsSection;
  /** Place this page was opened from, so Back returns there (DESIGN 2). */
  from?: PagePlace;
  /** Current URL query string (including leading `?`), reactive to query changes. */
  search?: string;
  /** Current URL hash (including leading `#`), reactive to hash changes. */
  hash?: string;
  /** Wide-screen detail panel encoded in `?panel=...`, when present. */
  panel?: DetailPanel;
  /** Session-scoped history entry id for scroll restoration. */
  entryId?: number;
}

/** What the wide-screen detail panel shows; one thing at a time (DESIGN 2). */
export type DetailPanel =
  { kind: 'task'; taskId: string } | { kind: 'report'; routineId: string; runId: string };

/** Metadata stored in `window.history.state` for in-app Back navigation and scroll restoration. */
export interface RouterHistoryState {
  from?: PagePlace;
  entryId?: number;
  depth?: number;
  prevPath?: string;
  overlay?: string;
}

export const taskPath = (id: string) => `/tasks/${encodeURIComponent(id)}`;
export const routineReportPath = (id: string, runId = 'latest') =>
  `/routines/${encodeURIComponent(id)}/runs/${encodeURIComponent(runId)}`;
export const settingsPath = (section: SettingsSection | LegacySettingsSection) => {
  if (section === 'audit') return '/settings/records';
  if (section === 'usage') return '/settings/records?tab=usage';
  if (section === 'appearance' || section === 'cleanup' || section === 'desktop') {
    return '/settings/general';
  }
  return `/settings/${section}`;
};

/**
 * Normalize current or legacy place names stored in history state or links. A task's own page is
 * not a place to go back to by name, so `tasks` yields nothing and Back falls to Conversation.
 */
export function normalizePlace(value: unknown): PagePlace | undefined {
  switch (value) {
    case 'today':
    case 'needs-you':
      return 'today';
    case 'chat':
    case 'assistant':
      return 'chat';
    case 'routines':
    case 'settings':
      return value;
    default:
      return undefined;
  }
}

/** Legacy URL redirects (DESIGN 2): `/assistant` and `/tasks` -> `/chat`, `/needs-you` -> `/today`, `/routines` -> `/settings/routines`. */
export function redirectOf(pathname: string, search = '', hash = ''): string | undefined {
  const clean = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;
  if (clean === '/assistant' || clean === '/tasks') return `/chat${search}${hash}`;
  if (clean === '/needs-you') return `/today${search}${hash}`;
  if (clean === '/routines') return `/settings/routines${search}${hash}`;
  return undefined;
}

/** Rewrite legacy paths to their canonical routes while preserving query and hash. */
export function canonicalizePath(path: string): string {
  const match = path.match(/^([^?#]*)(\?[^#]*)?(#.*)?$/);
  if (!match) return path;
  const [, pathname = '', search = '', hash = ''] = match;
  return redirectOf(pathname, search, hash) ?? path;
}

/** The route for a path. Conversation is the default home (DESIGN 2). */
export function routeOf(pathname: string, from?: PagePlace): Route {
  const origin = from ? { from } : {};
  const task = pathname.match(/^\/tasks\/([^/]+)\/?$/);
  if (task) {
    try {
      return { place: 'tasks', taskId: decodeURIComponent(task[1]!), ...origin };
    } catch {
      return { place: 'chat', ...origin };
    }
  }
  const report = pathname.match(/^\/routines\/([^/]+)\/runs\/([^/]+)\/?$/);
  if (report) {
    try {
      return {
        place: 'routines',
        routineId: decodeURIComponent(report[1]!),
        runId: decodeURIComponent(report[2]!),
        ...origin,
      };
    } catch {
      return { place: 'routines', ...origin };
    }
  }
  if (pathname === '/settings' || pathname.startsWith('/settings/')) {
    const raw = pathname.slice('/settings'.length).replace(/^\/+|\/+$/g, '');
    const normalized = normalizeSettingsSection(raw);
    const section: SettingsSection = normalized ? normalized.section : 'assistant';
    return { place: 'settings', settingsSection: section, ...origin };
  }
  const clean = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;
  if (clean === '/today' || clean === '/needs-you') {
    return { place: 'today', ...origin };
  }
  if (clean === '/' || clean === '/chat' || clean === '/assistant') {
    return { place: 'chat', ...origin };
  }
  if (clean === '/routines') {
    return { place: 'settings', settingsSection: 'routines', ...origin };
  }
  return { place: 'chat', ...origin };
}

export const placeOf = (pathname: string): Place => routeOf(pathname).place;

/** The rail always highlights the place the page belongs to, never where it came from (DESIGN 2). */
export const railPlaceOf = (route: Route): Place => route.place;

/** Back link target: shown when opened from another place, or on direct task links; hidden from sidebar. */
export function backLinkTarget(route: Route): PagePlace | undefined {
  if (route.from) return route.from;
  if (route.taskId) return 'chat';
  if (route.routineId) return 'routines';
  return undefined;
}

/** Replace legacy URLs in place via history.replaceState without leaving a history entry. */
export function applyLegacyRedirect(
  win: Pick<Window, 'location' | 'history' | 'dispatchEvent'> = window,
): boolean {
  const target = redirectOf(win.location.pathname, win.location.search, win.location.hash);
  if (!target) return false;
  win.history.replaceState(win.history.state, '', target);
  const ev =
    typeof PopStateEvent !== 'undefined' ? new PopStateEvent('popstate') : new Event('popstate');
  win.dispatchEvent(ev);
  return true;
}

/** Encode a wide-screen detail panel descriptor into a compact URL query value. */
export function serializeDetailPanel(panel: DetailPanel): string {
  if (panel.kind === 'task') {
    return `task:${encodeURIComponent(panel.taskId)}`;
  }
  return `report:${encodeURIComponent(panel.routineId)}:${encodeURIComponent(panel.runId)}`;
}

/** Decode `?panel=...` from a URL search string into a DetailPanel, or undefined if absent/invalid. */
export function parseDetailPanel(search: string): DetailPanel | undefined {
  if (!search) return undefined;
  const raw = new URLSearchParams(search).get('panel');
  if (!raw) return undefined;
  const parts = raw.split(':');
  try {
    if (parts[0] === 'task' && parts.length === 2 && parts[1]) {
      const taskId = decodeURIComponent(parts[1]);
      return taskId ? { kind: 'task', taskId } : undefined;
    }
    if (parts[0] === 'report' && parts.length === 3 && parts[1] && parts[2]) {
      const routineId = decodeURIComponent(parts[1]);
      const runId = decodeURIComponent(parts[2]);
      return routineId && runId ? { kind: 'report', routineId, runId } : undefined;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

/** Add, update, or remove the `?panel=...` search param on an internal path while preserving other params/hash. */
export function withDetailPanel(path: string, panel: DetailPanel | undefined): string {
  const match = path.match(/^([^?#]*)(\?[^#]*)?(#.*)?$/);
  const pathname = match?.[1] ?? '/';
  const rawSearch = match?.[2] ?? '';
  const hash = match?.[3] ?? '';
  const params = new URLSearchParams(rawSearch);
  if (panel) {
    params.set('panel', serializeDetailPanel(panel));
  } else {
    params.delete('panel');
  }
  const nextSearch = params.toString();
  return `${pathname}${nextSearch ? `?${nextSearch}` : ''}${hash}`;
}

export function dispatchPopState(): void {
  if (typeof window === 'undefined') return;
  const ev =
    typeof PopStateEvent !== 'undefined' ? new PopStateEvent('popstate') : new Event('popstate');
  window.dispatchEvent(ev);
}

let nextEntryId = 1;
const MAX_SCROLL_ENTRIES = 64;
const scrollPositions = new Map<number, number>();

/** Read structured Quokka state from `window.history.state`. */
export function currentHistoryState(): RouterHistoryState {
  if (typeof window === 'undefined') return {};
  const raw = window.history.state;
  if (!raw || typeof raw !== 'object') return {};
  const obj = raw as Record<string, unknown>;
  const from = normalizePlace(obj.from);
  const entryId =
    typeof obj.entryId === 'number' && Number.isFinite(obj.entryId) ? obj.entryId : undefined;
  const depth = typeof obj.depth === 'number' && Number.isFinite(obj.depth) ? obj.depth : undefined;
  const prevPath = typeof obj.prevPath === 'string' ? obj.prevPath : undefined;
  const overlay = typeof obj.overlay === 'string' ? obj.overlay : undefined;
  return {
    ...(from ? { from } : {}),
    ...(entryId !== undefined ? { entryId } : {}),
    ...(depth !== undefined ? { depth } : {}),
    ...(prevPath ? { prevPath } : {}),
    ...(overlay ? { overlay } : {}),
  };
}

/** Stamp the initial history entry with an `entryId` and `depth: 0` so Back/scroll restoration can anchor to it. */
export function ensureInitialHistoryEntry(): number {
  if (typeof window === 'undefined') return 0;
  const state = currentHistoryState();
  if (state.entryId !== undefined && state.depth !== undefined) {
    nextEntryId = Math.max(nextEntryId, state.entryId);
    return state.entryId;
  }
  const entryId = state.entryId ?? ++nextEntryId;
  const depth = state.depth ?? 0;
  const currentUrl = window.location.pathname + window.location.search + window.location.hash;
  window.history.replaceState({ ...state, entryId, depth }, '', currentUrl);
  return entryId;
}

/** Record scroll offset for the given history entry so Back/Forward restores where the user left off. */
export function saveScrollPosition(entryId: number | undefined, top: number): void {
  if (entryId === undefined || !Number.isFinite(top)) return;
  scrollPositions.delete(entryId);
  scrollPositions.set(entryId, Math.max(0, Math.round(top)));
  if (scrollPositions.size > MAX_SCROLL_ENTRIES) {
    const oldest = scrollPositions.keys().next().value;
    if (oldest !== undefined) scrollPositions.delete(oldest);
  }
}

/** Read a previously saved scroll offset for a history entry (undefined on a fresh visit). */
export function readScrollPosition(entryId: number | undefined): number | undefined {
  return entryId === undefined ? undefined : scrollPositions.get(entryId);
}

/** True when `window.history.back()` will stay inside this Quokka session rather than leaving the app. */
export function canGoBackInApp(): boolean {
  const depth = currentHistoryState().depth;
  return typeof depth === 'number' && depth > 0;
}

const subscribe = (notify: () => void) => {
  window.addEventListener('popstate', notify);
  return () => window.removeEventListener('popstate', notify);
};

/** Where a page was opened from, so Back returns there (DESIGN 2: tasks open in context). */
export function openedFrom(): PagePlace | undefined {
  return currentHistoryState().from;
}

const readSnapshot = () => {
  const state = currentHistoryState();
  return [
    window.location.pathname,
    window.location.search,
    window.location.hash,
    state.from ?? '',
    state.entryId ?? '',
  ].join('\0');
};
const readServerSnapshot = () => '/\0\0\0\0';

export function useRoute(): Route {
  const snapshot = useSyncExternalStore(subscribe, readSnapshot, readServerSnapshot);
  const [pathname = '/', search = '', hash = '', rawFrom = '', rawEntryId = ''] =
    snapshot.split('\0');
  const from = rawFrom ? normalizePlace(rawFrom) : undefined;
  const entryId = rawEntryId ? Number(rawEntryId) : undefined;

  useEffect(() => {
    applyLegacyRedirect();
  }, [pathname]);

  return useMemo(() => {
    const base = routeOf(pathname, from);
    const panel = parseDetailPanel(search);
    return {
      ...base,
      ...(search ? { search } : {}),
      ...(hash ? { hash } : {}),
      ...(panel ? { panel } : {}),
      ...(entryId !== undefined && Number.isFinite(entryId) ? { entryId } : {}),
    };
  }, [pathname, search, hash, from, entryId]);
}

export const usePlace = (): Place => useRoute().place;

function buildHistoryState(
  from: PagePlace | undefined,
  extra: Pick<RouterHistoryState, 'entryId' | 'depth' | 'prevPath'>,
): RouterHistoryState {
  return {
    ...(from ? { from } : {}),
    ...(extra.entryId !== undefined ? { entryId: extra.entryId } : {}),
    ...(extra.depth !== undefined ? { depth: extra.depth } : {}),
    ...(extra.prevPath ? { prevPath: extra.prevPath } : {}),
  };
}

export function navigateTo(path: string, from?: Place): void {
  const target = canonicalizePath(path);
  const current = window.location.pathname + window.location.search + window.location.hash;
  const currentState = currentHistoryState();
  const normalizedFrom = normalizePlace(from);

  if (current === target) {
    // Opening the page you are already on (a desktop notification, the command palette) without
    // naming an origin keeps the one it has. Dropping it made the back link fall back to the default
    // while history still led to where the page was opened from (#207, DESIGN 2).
    const originChanged = Boolean(from && openedFrom() !== normalizedFrom);
    const hadOverlay = Boolean(currentState.overlay);
    if (originChanged || hadOverlay) {
      const nextFrom = originChanged ? normalizedFrom : currentState.from;
      const nextState = buildHistoryState(nextFrom, {
        ...(currentState.entryId !== undefined ? { entryId: currentState.entryId } : {}),
        ...(currentState.depth !== undefined ? { depth: currentState.depth } : {}),
        ...(currentState.prevPath ? { prevPath: currentState.prevPath } : {}),
      });
      window.history.replaceState(nextState, '', target);
      dispatchPopState();
    }
    return;
  }

  const prevDepth = currentState.depth ?? 0;
  // When navigating directly from an open mobile overlay sentinel, replace the sentinel entry so
  // overlay cleanup never triggers a stale history.back() over the newly navigated route.
  if (currentState.overlay) {
    const nextState = buildHistoryState(normalizedFrom, {
      entryId: ++nextEntryId,
      depth: Math.max(1, prevDepth),
      prevPath: current,
    });
    window.history.replaceState(nextState, '', target);
    dispatchPopState();
    return;
  }

  const nextState = buildHistoryState(normalizedFrom, {
    entryId: ++nextEntryId,
    depth: prevDepth + 1,
    prevPath: current,
  });
  window.history.pushState(nextState, '', target);
  dispatchPopState();
}

/**
 * Replace the current URL in place without adding a history entry (e.g. switching Settings desktop
 * sections, Report past runs, or Records tabs). Pass `from: null` to clear origin, omit `from` to
 * preserve the existing origin.
 */
export function replaceTo(path: string, from?: Place | null): void {
  const target = canonicalizePath(path);
  const currentState = currentHistoryState();
  const nextFrom =
    from === undefined ? currentState.from : from === null ? undefined : normalizePlace(from);
  const nextState = buildHistoryState(nextFrom, {
    ...(currentState.entryId !== undefined ? { entryId: currentState.entryId } : {}),
    ...(currentState.depth !== undefined ? { depth: currentState.depth } : {}),
    ...(currentState.prevPath ? { prevPath: currentState.prevPath } : {}),
  });
  window.history.replaceState(nextState, '', target);
  dispatchPopState();
}

/**
 * Whether a stored previous path (`state.prevPath`) belongs to the named `place`, so a back link
 * labeled "返回对话" / "返回需要你" only uses `history.back()` when the previous entry really is
 * that place instead of dumping the user back into an unrelated task or settings subpage.
 */
export function pathMatchesPlace(prevPath: string, place: PagePlace): boolean {
  const pathname = prevPath.split(/[?#]/, 1)[0] ?? '/';
  if (place === 'settings') {
    const clean = pathname.replace(/\/+$/, '') || '/';
    return clean === PATHS.settings;
  }
  return placeOf(pathname) === place;
}

/**
 * Navigate back using real browser history when inside an in-app session (preventing history
 * ping-pong and preserving scroll/tab state), or fall back to `fallback` on a cold deep link.
 */
export function navigateBack(
  fallback: PagePlace | string,
  options?: { matchPrevPath?: (prevPath: string) => boolean },
): void {
  const state = currentHistoryState();
  const canUseHistory =
    typeof window !== 'undefined' &&
    typeof state.depth === 'number' &&
    state.depth > 0 &&
    typeof window.history.back === 'function' &&
    (!options?.matchPrevPath ||
      (state.prevPath !== undefined && options.matchPrevPath(state.prevPath)));
  if (canUseHistory) {
    window.history.back();
    return;
  }
  const target = fallback in PATHS ? PATHS[fallback as PagePlace] : fallback;
  navigateTo(target);
}

export const navigate = (place: PagePlace) => navigateTo(PATHS[place]);

/** Plain clicks stay in the app; modified clicks open a new tab as the browser would. */
export function onLinkClick(target: Place | string, from?: Place) {
  return (event: React.MouseEvent<HTMLAnchorElement>) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
      return;
    event.preventDefault();
    navigateTo(target in PATHS ? PATHS[target as PagePlace] : target, from);
  };
}

/** Plain clicks replace in place; modified clicks still open a new tab as the browser would. */
export function onReplaceLinkClick(target: Place | string, from?: Place | null) {
  return (event: React.MouseEvent<HTMLAnchorElement>) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
      return;
    event.preventDefault();
    replaceTo(target in PATHS ? PATHS[target as PagePlace] : target, from);
  };
}

/** Plain clicks go back through in-app history with a safe deep-link fallback; modified clicks open a new tab. */
export function onBackLinkClick(
  fallback: PagePlace | string,
  options?: { matchPrevPath?: (prevPath: string) => boolean },
) {
  return (event: React.MouseEvent<HTMLAnchorElement>) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
      return;
    event.preventDefault();
    navigateBack(fallback, options);
  };
}
