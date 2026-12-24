// Unified LIFO dismiss stack for Escape handling and mobile back-gesture overlay sync.
// Replaces ad-hoc capture-phase Escape listeners so overlays always close from top to bottom
// without breaking Base UI popovers/dialogs, and pushes a lightweight history sentinel for
// full-screen mobile overlays so OS swipe-back dismisses the overlay instead of leaving the route.
import { useEffect, useId, useRef } from 'react';
import { currentHistoryState, dispatchPopState } from './router.ts';

interface DismissEntry {
  id: string;
  onDismiss: () => void;
  historyKey?: string;
}

const stack: DismissEntry[] = [];
let fallbackEscapeHandler: ((event: KeyboardEvent) => void) | undefined;
let keyListenerAttached = false;

function onGlobalKeyDown(event: KeyboardEvent): void {
  if (event.key !== 'Escape' || event.defaultPrevented) return;
  const top = stack.at(-1);
  if (top) {
    event.preventDefault();
    top.onDismiss();
    return;
  }
  fallbackEscapeHandler?.(event);
}

function ensureKeyListener(): void {
  if (keyListenerAttached || typeof window === 'undefined') return;
  window.addEventListener('keydown', onGlobalKeyDown);
  keyListenerAttached = true;
}

function maybeDetachKeyListener(): void {
  if (!keyListenerAttached || typeof window === 'undefined') return;
  if (stack.length === 0 && !fallbackEscapeHandler) {
    window.removeEventListener('keydown', onGlobalKeyDown);
    keyListenerAttached = false;
  }
}

/** Register the shell-level Escape fallback (runs only when no dismiss layer is active). */
export function registerEscapeFallback(handler: (event: KeyboardEvent) => void): () => void {
  fallbackEscapeHandler = handler;
  ensureKeyListener();
  return () => {
    if (fallbackEscapeHandler === handler) {
      fallbackEscapeHandler = undefined;
      maybeDetachKeyListener();
    }
  };
}

/**
 * Push an active overlay onto the LIFO dismiss stack.
 *
 * When `historyKey` is set (for full-screen mobile overlays), a sentinel history entry is pushed
 * so OS swipe-back / browser Back closes the overlay cleanly instead of popping the route beneath.
 * Navigating to a new route while the overlay is open automatically replaces the sentinel entry
 * (see `navigateTo` in router.ts), so no stale `history.back()` ever races with the new route.
 */
export function pushDismissLayer(
  id: string,
  onDismiss: () => void,
  options?: { historyKey?: string | undefined },
): () => void {
  const historyKey = options?.historyKey;
  const entry: DismissEntry = {
    id,
    onDismiss,
    ...(historyKey ? { historyKey } : {}),
  };
  const existingIdx = stack.findIndex((item) => item.id === id);
  if (existingIdx >= 0) stack.splice(existingIdx, 1);
  stack.push(entry);
  ensureKeyListener();

  let pushedSentinel = false;
  let closedByPopState = false;
  const overlayToken = historyKey ? `${historyKey}:${id}` : undefined;

  const onPopState = () => {
    if (!overlayToken) return;
    if (currentHistoryState().overlay !== overlayToken) {
      closedByPopState = true;
      const idx = stack.findIndex((item) => item.id === id);
      if (idx >= 0) stack.splice(idx, 1);
      onDismiss();
    }
  };

  if (overlayToken && typeof window !== 'undefined') {
    const state = currentHistoryState();
    if (state.overlay !== overlayToken) {
      const currentUrl = window.location.pathname + window.location.search + window.location.hash;
      window.history.pushState(
        {
          ...state,
          depth: (state.depth ?? 0) + 1,
          overlay: overlayToken,
        },
        '',
        currentUrl,
      );
      pushedSentinel = true;
    }
    window.addEventListener('popstate', onPopState);
  }

  return () => {
    const idx = stack.findIndex((item) => item.id === id);
    if (idx >= 0) stack.splice(idx, 1);
    maybeDetachKeyListener();

    if (overlayToken && typeof window !== 'undefined') {
      window.removeEventListener('popstate', onPopState);
      // Only pop our sentinel if it is still the top history entry (a navigation inside the
      // overlay replaces it via router.ts, clearing `overlay` before cleanup runs).
      if (pushedSentinel && !closedByPopState && currentHistoryState().overlay === overlayToken) {
        if (typeof window.history.back === 'function') {
          window.history.back();
        } else {
          const prev = { ...currentHistoryState() };
          delete prev.overlay;
          const currentUrl =
            window.location.pathname + window.location.search + window.location.hash;
          window.history.replaceState(prev, '', currentUrl);
          dispatchPopState();
        }
      }
    }
  };
}

/** React hook binding an open overlay/drawer/workbench to the global LIFO dismiss stack. */
export function useDismissLayer(
  active: boolean,
  onDismiss: () => void,
  options?: { historyKey?: string | undefined },
): void {
  const id = useId();
  const dismissRef = useRef(onDismiss);
  dismissRef.current = onDismiss;
  const historyKey = options?.historyKey;

  useEffect(() => {
    if (!active) return;
    return pushDismissLayer(id, () => dismissRef.current(), { historyKey });
  }, [active, id, historyKey]);
}

/** Exposed for tests to inspect active stack depth. */
export function activeDismissLayerCount(): number {
  return stack.length;
}
