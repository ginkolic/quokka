// Per-device resizable width for the desktop Tasks workbench sidebar (DESIGN 2, 7, 14).
// Stored locally in localStorage so each device remembers its preferred width immediately on boot,
// while clamping dynamically against the workbench container so the task detail pane never collapses.
import { useSyncExternalStore } from 'react';

export const TASKS_SIDEBAR_STORAGE_KEY = 'quokka.tasks.sidebarWidth.v1';

/** Default width on wide desktop (>=1280px), aligned to the 4px grid (DESIGN 7). */
export const TASKS_SIDEBAR_DEFAULT_WIDTH = 304;
export const TASKS_SIDEBAR_MIN_WIDTH = 240;
export const TASKS_SIDEBAR_MAX_WIDTH = 520;
/** Minimum width preserved for the right-hand task detail pane when resizing or narrowing windows. */
export const TASKS_DETAIL_MIN_WIDTH = 480;
export const TASKS_SIDEBAR_KEY_STEP = 16;
export const TASKS_SIDEBAR_KEY_STEP_LARGE = 48;

export function maxTasksSidebarWidth(containerWidth?: number): number {
  if (containerWidth === undefined || !Number.isFinite(containerWidth) || containerWidth <= 0) {
    return TASKS_SIDEBAR_MAX_WIDTH;
  }
  const byContainer = Math.floor(containerWidth - TASKS_DETAIL_MIN_WIDTH);
  return Math.max(TASKS_SIDEBAR_MIN_WIDTH, Math.min(TASKS_SIDEBAR_MAX_WIDTH, byContainer));
}

export function clampTasksSidebarWidth(width: number, containerWidth?: number): number {
  if (!Number.isFinite(width)) return TASKS_SIDEBAR_DEFAULT_WIDTH;
  const max = maxTasksSidebarWidth(containerWidth);
  return Math.max(TASKS_SIDEBAR_MIN_WIDTH, Math.min(max, Math.round(width)));
}

export function parseTasksSidebarWidth(raw: string | null | undefined): number {
  if (!raw) return TASKS_SIDEBAR_DEFAULT_WIDTH;
  const trimmed = raw.trim();
  if (!trimmed) return TASKS_SIDEBAR_DEFAULT_WIDTH;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) return TASKS_SIDEBAR_DEFAULT_WIDTH;
  return clampTasksSidebarWidth(parsed);
}

export function loadTasksSidebarWidth(): number {
  if (typeof window === 'undefined') return TASKS_SIDEBAR_DEFAULT_WIDTH;
  try {
    return parseTasksSidebarWidth(window.localStorage.getItem(TASKS_SIDEBAR_STORAGE_KEY));
  } catch {
    return TASKS_SIDEBAR_DEFAULT_WIDTH;
  }
}

export function saveTasksSidebarWidth(width: number): number {
  const clamped = clampTasksSidebarWidth(width);
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(TASKS_SIDEBAR_STORAGE_KEY, String(clamped));
    } catch {
      // Non-fatal in private browsing or full storage.
    }
  }
  return clamped;
}

/**
 * Compute the next sidebar width for a WAI-ARIA vertical window splitter key press, or undefined
 * when the key is unrelated.
 */
export function nextTasksSidebarWidthForKey(params: {
  key: string;
  shiftKey?: boolean | undefined;
  currentWidth: number;
  containerWidth?: number | undefined;
}): number | undefined {
  const step = params.shiftKey ? TASKS_SIDEBAR_KEY_STEP_LARGE : TASKS_SIDEBAR_KEY_STEP;
  const max = maxTasksSidebarWidth(params.containerWidth);
  switch (params.key) {
    case 'ArrowLeft':
      return clampTasksSidebarWidth(params.currentWidth - step, params.containerWidth);
    case 'ArrowRight':
      return clampTasksSidebarWidth(params.currentWidth + step, params.containerWidth);
    case 'Home':
      return TASKS_SIDEBAR_MIN_WIDTH;
    case 'End':
      return max;
    case 'Enter':
      return clampTasksSidebarWidth(TASKS_SIDEBAR_DEFAULT_WIDTH, params.containerWidth);
    default:
      return undefined;
  }
}

let currentWidth: number = loadTasksSidebarWidth();
let listening = false;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

function ensureStorageListener(): void {
  if (listening || typeof window === 'undefined') return;
  listening = true;
  window.addEventListener('storage', (event) => {
    if (event.key !== null && event.key !== TASKS_SIDEBAR_STORAGE_KEY) return;
    const next = parseTasksSidebarWidth(event.newValue);
    if (next !== currentWidth) {
      currentWidth = next;
      notify();
    }
  });
}

export function setTasksSidebarWidth(width: number, persist = true): number {
  const next = persist ? saveTasksSidebarWidth(width) : clampTasksSidebarWidth(width);
  if (next !== currentWidth) {
    currentWidth = next;
    notify();
  }
  return next;
}

export function resetTasksSidebarWidth(): number {
  return setTasksSidebarWidth(TASKS_SIDEBAR_DEFAULT_WIDTH, true);
}

const subscribe = (listener: () => void) => {
  ensureStorageListener();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

export function useTasksSidebarWidth(): number {
  return useSyncExternalStore(
    subscribe,
    () => currentWidth,
    () => TASKS_SIDEBAR_DEFAULT_WIDTH,
  );
}
