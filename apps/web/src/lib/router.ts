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

const subscribe = (notify: () => void) => {
  window.addEventListener('popstate', notify);
  return () => window.removeEventListener('popstate', notify);
};

/** Where a page was opened from, so Back returns there (DESIGN 2: tasks open in context). */
export function openedFrom(): PagePlace | undefined {
  return normalizePlace((window.history.state as { from?: unknown } | null)?.from);
}

const readSnapshot = () => `${window.location.pathname}\0${openedFrom() ?? ''}`;
const readServerSnapshot = () => '/\0';

export function useRoute(): Route {
  const snapshot = useSyncExternalStore(subscribe, readSnapshot, readServerSnapshot);
  const sep = snapshot.indexOf('\0');
  const pathname = sep >= 0 ? snapshot.slice(0, sep) : snapshot;
  const from = sep >= 0 ? normalizePlace(snapshot.slice(sep + 1)) : undefined;

  useEffect(() => {
    applyLegacyRedirect();
  }, [pathname]);

  return useMemo(() => routeOf(pathname, from), [pathname, from]);
}

export const usePlace = (): Place => useRoute().place;

export function navigateTo(path: string, from?: Place): void {
  const target = canonicalizePath(path);
  const current = window.location.pathname + window.location.search + window.location.hash;
  if (current === target) {
    // Opening the page you are already on (a desktop notification, the command palette) without
    // naming an origin keeps the one it has. Dropping it made the back link fall back to the default
    // while history still led to where the page was opened from (#207, DESIGN 2).
    if (from && openedFrom() !== from) {
      window.history.replaceState(from ? { from } : null, '', target);
      window.dispatchEvent(new PopStateEvent('popstate'));
    }
    return;
  }
  window.history.pushState(from ? { from } : null, '', target);
  window.dispatchEvent(new PopStateEvent('popstate'));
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
