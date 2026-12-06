// Pure tail-windowing helpers for mobile conversation history rendering: keeps initial mount
// bounded to the latest entries near the bottom while seamlessly revealing older messages on
// upward scroll or quote/outline jumps (DESIGN 17.2).

export const INITIAL_VISIBLE_ENTRIES = 20;
export const VISIBLE_ENTRIES_STEP = 24;
export const LOAD_OLDER_THRESHOLD_PX = 240;
export const MIN_RUNWAY_ABOVE_VIEWPORT_PX = 320;
export const JUMP_WINDOW_BUFFER = 4;

export interface VisibleWindow {
  /** Inclusive start index into the full `visibleEntries` array. */
  startIndex: number;
  /** Exclusive end index into the full `visibleEntries` array. */
  endIndex: number;
  /** Number of entries currently mounted. */
  visibleCount: number;
  /** Number of older entries deferred above the current window. */
  hiddenCount: number;
}

/** Compute the tail slice `[startIndex, endIndex)` for a conversation of `totalEntries`. */
export function computeVisibleWindow(totalEntries: number, windowSize: number): VisibleWindow {
  const safeTotal = Math.max(0, Math.floor(totalEntries));
  const safeWindow = Math.max(1, Math.floor(windowSize));
  const startIndex = Math.max(0, safeTotal - safeWindow);
  return {
    startIndex,
    endIndex: safeTotal,
    visibleCount: safeTotal - startIndex,
    hiddenCount: startIndex,
  };
}

/** Expand the tail window by one step, clamped to `totalEntries`. */
export function expandWindowByStep(
  totalEntries: number,
  currentWindowSize: number,
  step = VISIBLE_ENTRIES_STEP,
): number {
  const safeTotal = Math.max(0, Math.floor(totalEntries));
  const safeStep = Math.max(1, Math.floor(step));
  return Math.min(safeTotal, Math.max(currentWindowSize, INITIAL_VISIBLE_ENTRIES) + safeStep);
}

/** Ensure `targetIndex` (plus `buffer` entries above it) is included inside the tail window. */
export function expandWindowForIndex(
  totalEntries: number,
  currentWindowSize: number,
  targetIndex: number,
  buffer = JUMP_WINDOW_BUFFER,
): number {
  const safeTotal = Math.max(0, Math.floor(totalEntries));
  if (safeTotal === 0 || targetIndex < 0 || targetIndex >= safeTotal) {
    return currentWindowSize;
  }
  const needed = safeTotal - Math.max(0, targetIndex - Math.max(0, buffer));
  return Math.min(safeTotal, Math.max(currentWindowSize, needed));
}

/** Whether upward scroll position is close enough to the top to reveal the next older batch. */
export function shouldLoadOlderOnScroll(params: {
  y: number;
  hiddenCount: number;
  pendingPrepend: boolean;
  dragging: boolean;
  threshold?: number;
}): boolean {
  if (params.hiddenCount <= 0 || params.pendingPrepend || params.dragging) return false;
  const threshold = params.threshold ?? LOAD_OLDER_THRESHOLD_PX;
  return params.y <= threshold;
}

/**
 * When the initial tail window of short messages does not even fill the viewport plus a modest
 * scroll runway, auto-expand so the user can always scroll upward smoothly.
 */
export function shouldAutoFillShortWindow(params: {
  contentHeight: number;
  viewportHeight: number;
  hiddenCount: number;
  pendingPrepend: boolean;
  minRunway?: number;
}): boolean {
  if (
    params.hiddenCount <= 0 ||
    params.pendingPrepend ||
    params.contentHeight <= 0 ||
    params.viewportHeight <= 0
  ) {
    return false;
  }
  const minRunway = params.minRunway ?? MIN_RUNWAY_ABOVE_VIEWPORT_PX;
  return params.contentHeight < params.viewportHeight + minRunway;
}
