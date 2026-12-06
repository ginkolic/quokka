// Pure desktop rail & search shortcut helpers (DESIGN 2, Today redesign §3.2).
import { railPlaceOf, type Place, type Route } from './router.ts';

export const RAIL_PRIMARY_PLACES: readonly Place[] = ['today', 'chat', 'tasks'];
export const RAIL_FOOT_PLACES: readonly Place[] = ['routines', 'settings'];
export const ALL_PLACES: readonly Place[] = ['today', 'chat', 'tasks', 'routines', 'settings'];

/** DESIGN 2 ("One count only"): only Today carries the Needs you badge count. */
export function navBadgeCount(place: Place, needsYouCount: number): number {
  return place === 'today' && needsYouCount > 0 ? needsYouCount : 0;
}

/** The rail highlights the place the current page belongs to, never its origin (DESIGN 2). */
export function isRailPlaceActive(place: Place, route: Route): boolean {
  return railPlaceOf(route) === place;
}

/** Matches Cmd+K (macOS) or Ctrl+K (Windows/Linux) to toggle the search overlay. */
export function isSearchShortcut(event: {
  key: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
}): boolean {
  if (event.altKey) return false;
  return Boolean(event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k';
}
