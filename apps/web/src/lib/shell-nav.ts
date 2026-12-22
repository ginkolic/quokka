// Pure shell navigation, Living Quokka status, and keyboard shortcut helpers (DESIGN 2).
import { ended, type Connection } from '@quokka/client-core';
import type { Task } from '@quokka/protocol';
import { railPlaceOf, type Place, type Route } from './router.ts';

export const RAIL_PRIMARY_PLACES: readonly Place[] = ['chat'];
export const RAIL_FOOT_PLACES: readonly Place[] = ['settings'];
export const ALL_PLACES: readonly Place[] = ['chat', 'today', 'settings'];

export type QuokkaAnchorKind =
  'signed-out' | 'offline' | 'needs-you' | 'working' | 'new-report' | 'idle';

export interface QuokkaAnchorState {
  kind: QuokkaAnchorKind;
  needsYouCount: number;
  runningCount: number;
  replying: boolean;
  /** True when any task or assistant reply is active (keeps the 2px top-rim activity bar visible
   *  even when the open task's title is omitted from the center anchor). */
  anyWorking?: boolean;
  /** Short single-line summary when working (active task title, or undefined if replying). */
  workingTitle?: string;
}

/** Resolve the Living Quokka top anchor's single live state by priority (DESIGN 2). */
export function resolveQuokkaAnchorState(params: {
  connection: Connection;
  needsYouCount: number;
  tasks: readonly Task[];
  replying: boolean;
  /** A routine report nobody has read yet: worth a word at rest, never a count. */
  newReport?: boolean;
  /** Task already open on screen (full page or right panel), so the anchor does not echo its title. */
  excludeTaskId?: string | undefined;
}): QuokkaAnchorState {
  const { connection, needsYouCount, tasks, replying, newReport, excludeTaskId } = params;
  const activeTasks = tasks.filter((task) => !ended(task));
  const runningTasks = activeTasks.filter((task) => task.status !== 'waiting');
  const visibleRunning = excludeTaskId
    ? runningTasks.filter((task) => task.id !== excludeTaskId)
    : runningTasks;
  const runningCount = visibleRunning.length;
  const anyWorking = runningTasks.length > 0 || replying;
  const workingTitle = visibleRunning[0]?.title;

  if (connection === 'signedOut') {
    return { kind: 'signed-out', needsYouCount, runningCount, replying, anyWorking };
  }
  if (connection === 'reconnecting') {
    return { kind: 'offline', needsYouCount, runningCount, replying, anyWorking };
  }
  if (needsYouCount > 0) {
    return {
      kind: 'needs-you',
      needsYouCount,
      runningCount,
      replying,
      anyWorking,
      ...(workingTitle ? { workingTitle } : {}),
    };
  }
  if (runningCount > 0 || replying) {
    return {
      kind: 'working',
      needsYouCount: 0,
      runningCount,
      replying,
      anyWorking: true,
      ...(workingTitle ? { workingTitle } : {}),
    };
  }
  return {
    kind: newReport ? 'new-report' : 'idle',
    needsYouCount: 0,
    runningCount: 0,
    replying: false,
    anyWorking,
  };
}

/** DESIGN 2 ("One count only"): only Needs you carries a count badge. */
export function navBadgeCount(place: Place, needsYouCount: number): number {
  return place === 'today' && needsYouCount > 0 ? needsYouCount : 0;
}

/** Highlights the place the current page belongs to, never its origin (DESIGN 2). */
export function isRailPlaceActive(place: Place, route: Route): boolean {
  return railPlaceOf(route) === place;
}

/** Matches Cmd+K (macOS) or Ctrl+K (Windows/Linux) to toggle the Quokka hub & search. */
export function isSearchShortcut(event: {
  key: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
}): boolean {
  if (event.altKey) return false;
  return Boolean(event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k';
}

/** A shortcut as this computer's keyboard names it: `⌘ ,` on a Mac, `Ctrl ,` elsewhere. */
export function shortcutLabel(
  key: string,
  userAgent = typeof navigator === 'undefined' ? '' : navigator.userAgent,
): string {
  return `${/Mac|iPhone|iPad/.test(userAgent) ? '⌘' : 'Ctrl'} ${key}`;
}

/** Matches Cmd+, (macOS) or Ctrl+, (Windows/Linux) to open Settings. */
export function isSettingsShortcut(event: {
  key: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
}): boolean {
  if (event.altKey || event.shiftKey) return false;
  return Boolean(event.metaKey || event.ctrlKey) && event.key === ',';
}
