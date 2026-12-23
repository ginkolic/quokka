// Pure, worklet-safe math helpers for mobile gestures (DESIGN 10, 11, 14):
// home pager swipe gating, sheet drag-to-dismiss, settled card swipe-to-dismiss,
// image zoom/pan/dismiss, and floating tab bar scrub indexing.

/** Deliberate horizontal travel (px) required before the home pager starts tracking. */
export const PAGER_ACTIVATE_X = 36;
/** Vertical travel (px) before horizontal activation that cancels the home pager (~18° cone). */
export const PAGER_FAIL_Y = 12;
/** Opposite-direction travel (px) before activation that cancels the home pager. */
export const PAGER_FAIL_OPPOSITE_X = 14;

/**
 * Directional axis-gating offsets for the mobile Left Desk pan gesture:
 * - While closed, only rightward swipes activate so leftward swipes inside horizontal tables and
 *   code blocks fail the desk pan immediately and scroll cleanly.
 * - While open, leftward swipes close the desk.
 */
export function leftDeskPanOffsets(deskOpen: boolean): {
  activeOffsetX: number;
  failOffsetX: number;
  failOffsetY: [number, number];
} {
  return deskOpen
    ? { activeOffsetX: -16, failOffsetX: 12, failOffsetY: [-12, 12] }
    : { activeOffsetX: 16, failOffsetX: -12, failOffsetY: [-12, 12] };
}

/** Clamp horizontal pager track offset cleanly within [-(pageCount - 1) * pageWidth, 0]. */
export function clampPagerOffset(offset: number, pageWidth: number, pageCount = 2): number {
  'worklet';
  if (pageWidth <= 0 || pageCount <= 1) return 0;
  const minOffset = -(pageCount - 1) * pageWidth;
  if (offset > 0) return 0;
  if (offset < minOffset) return minOffset;
  return offset;
}

/**
 * Decide which page index the home pager settles on after releasing a horizontal drag.
 * Requires either a deliberate drag (>= 35% of width, at least 110px) or a committed fling
 * (>= 750 px/s over at least 64px), and cancels if the user flicks back toward the origin page.
 */
export function resolvePagerTargetIndex(
  currentIndex: number,
  translationX: number,
  velocityX: number,
  pageWidth: number,
  pageCount = 2,
): number {
  'worklet';
  if (pageWidth <= 0 || pageCount <= 1) return 0;
  const clampedCurrent = Math.max(0, Math.min(pageCount - 1, currentIndex));
  const distanceThreshold = Math.max(110, pageWidth * 0.35);

  if (translationX < 0 && clampedCurrent < pageCount - 1) {
    if (velocityX > 350) return clampedCurrent;
    const dragged = -translationX;
    if (dragged >= distanceThreshold || (velocityX <= -750 && dragged >= 64)) {
      return clampedCurrent + 1;
    }
    return clampedCurrent;
  }

  if (translationX > 0 && clampedCurrent > 0) {
    if (velocityX < -350) return clampedCurrent;
    const dragged = translationX;
    if (dragged >= distanceThreshold || (velocityX >= 750 && dragged >= 64)) {
      return clampedCurrent - 1;
    }
    return clampedCurrent;
  }

  return clampedCurrent;
}

/** Upward drag on a bottom sheet gets subtle rubber-band resistance; downward drag is 1:1. */
export function clampSheetOffset(translationY: number): number {
  'worklet';
  if (translationY >= 0) return translationY;
  return -Math.min(16, Math.abs(translationY) * 0.12);
}

/** Whether releasing a downward drag on a sheet or modal header should dismiss it. */
export function shouldDismissSheet(
  translationY: number,
  velocityY: number,
  sheetHeight = 320,
): boolean {
  'worklet';
  const distanceThreshold = Math.min(110, Math.max(64, sheetHeight * 0.28));
  return translationY >= distanceThreshold || (velocityY >= 700 && translationY > 24);
}

/** Backdrop opacity while dragging a bottom sheet downward. */
export function sheetBackdropOpacity(
  translationY: number,
  baseOpacity = 0.35,
  range = 260,
): number {
  'worklet';
  if (translationY <= 0 || range <= 0) return baseOpacity;
  const progress = Math.min(1, translationY / range);
  return Math.max(0, baseOpacity * (1 - progress));
}

/** Whether releasing a horizontal swipe on a SettledCard should dismiss it. */
export function shouldDismissCardSwipe(translationX: number, velocityX: number): boolean {
  'worklet';
  const absX = Math.abs(translationX);
  const absV = Math.abs(velocityX);
  return absX >= 88 || (absV >= 750 && absX >= 28);
}

/** Clamp pinch/double-tap zoom scale within [min, max]. */
export function clampZoomScale(scale: number, min = 1, max = 4): number {
  'worklet';
  if (scale < min) return min;
  if (scale > max) return max;
  return scale;
}

/** Clamp pan translation along one axis so a zoomed image cannot be dragged off-screen. */
export function clampZoomTranslation(offset: number, scale: number, viewportSize: number): number {
  'worklet';
  if (scale <= 1 || viewportSize <= 0) return 0;
  const maxOffset = ((scale - 1) * viewportSize) / 2;
  if (offset > maxOffset) return maxOffset;
  if (offset < -maxOffset) return -maxOffset;
  return offset;
}

/** Whether releasing a downward drag on an unzoomed image preview should dismiss it. */
export function shouldDismissImagePreview(translationY: number, velocityY: number): boolean {
  'worklet';
  return translationY >= 100 || (velocityY >= 800 && translationY > 24);
}

/** Map a local X coordinate inside the floating tab pill track to a clamped tab index. */
export function scrubTabIndex(x: number, trackWidth: number, count: number): number {
  'worklet';
  if (count <= 1 || trackWidth <= 0) return 0;
  const clampedX = Math.max(0, Math.min(trackWidth - 0.001, x));
  const raw = Math.floor((clampedX / trackWidth) * count);
  return Math.max(0, Math.min(count - 1, raw));
}

/** Compute segment width and X offset for the sliding active indicator inside FloatingTabBar. */
export function tabIndicatorMetrics(
  index: number,
  trackWidth: number,
  count: number,
  gap: number,
): { width: number; x: number } {
  'worklet';
  if (count <= 0 || trackWidth <= 0) return { width: 0, x: 0 };
  const safeIndex = Math.max(0, Math.min(count - 1, index));
  const totalGap = Math.max(0, count - 1) * gap;
  const width = Math.max(0, (trackWidth - totalGap) / count);
  return { width, x: safeIndex * (width + gap) };
}
