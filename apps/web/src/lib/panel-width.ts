// Resizable wide-screen right detail panel helpers (DESIGN 2, 7, 14).
// Keeps the default 420px width while allowing pointer drag and keyboard adjustment up to 760px
// (bounded to at most 55% of viewport width so Conversation stays readable beside it).

export const PANEL_DEFAULT_WIDTH = 420;
export const PANEL_MIN_WIDTH = 360;
export const PANEL_MAX_WIDTH = 760;
export const PANEL_VIEWPORT_RATIO_MAX = 0.55;
export const PANEL_KEYBOARD_STEP = 24;
export const PANEL_KEYBOARD_FAST_STEP = 64;
export const PANEL_WIDTH_STORAGE_KEY = 'quokka.detailPanelWidth';

export function maxDetailPanelWidth(viewportWidth?: number): number {
  if (viewportWidth === undefined || !Number.isFinite(viewportWidth) || viewportWidth <= 0) {
    return PANEL_MAX_WIDTH;
  }
  const viewportCap = Math.round(viewportWidth * PANEL_VIEWPORT_RATIO_MAX);
  return Math.max(PANEL_MIN_WIDTH, Math.min(PANEL_MAX_WIDTH, viewportCap));
}

export function clampDetailPanelWidth(width: number, viewportWidth?: number): number {
  if (!Number.isFinite(width)) return PANEL_DEFAULT_WIDTH;
  const max = maxDetailPanelWidth(viewportWidth);
  return Math.max(PANEL_MIN_WIDTH, Math.min(max, Math.round(width)));
}

export function readStoredPanelWidth(viewportWidth?: number): number {
  if (typeof window === 'undefined') return PANEL_DEFAULT_WIDTH;
  try {
    const raw = window.localStorage.getItem(PANEL_WIDTH_STORAGE_KEY);
    if (!raw) return PANEL_DEFAULT_WIDTH;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) return PANEL_DEFAULT_WIDTH;
    return clampDetailPanelWidth(parsed, viewportWidth);
  } catch {
    return PANEL_DEFAULT_WIDTH;
  }
}

export function writeStoredPanelWidth(width: number): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(PANEL_WIDTH_STORAGE_KEY, String(Math.round(width)));
  } catch {
    // Ignore private-mode or quota errors.
  }
}

/**
 * Keyboard resize handler for the right detail panel separator:
 * - ArrowLeft widens the right panel; ArrowRight narrows it (Shift multiplies step).
 * - Home sets minimum width; End sets maximum width; Enter / 0 restores the 420px default.
 */
export function nextPanelWidthForKey(
  key: string,
  shiftKey: boolean,
  currentWidth: number,
  viewportWidth?: number,
): number | undefined {
  const step = shiftKey ? PANEL_KEYBOARD_FAST_STEP : PANEL_KEYBOARD_STEP;
  const max = maxDetailPanelWidth(viewportWidth);
  switch (key) {
    case 'ArrowLeft':
      return clampDetailPanelWidth(currentWidth + step, viewportWidth);
    case 'ArrowRight':
      return clampDetailPanelWidth(currentWidth - step, viewportWidth);
    case 'Home':
      return PANEL_MIN_WIDTH;
    case 'End':
      return max;
    case 'Enter':
    case '0':
      return clampDetailPanelWidth(PANEL_DEFAULT_WIDTH, viewportWidth);
    default:
      return undefined;
  }
}
