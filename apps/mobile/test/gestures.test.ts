import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  clampPagerOffset,
  clampSheetOffset,
  clampZoomScale,
  clampZoomTranslation,
  leftDeskPanOffsets,
  PAGER_ACTIVATE_X,
  PAGER_FAIL_OPPOSITE_X,
  PAGER_FAIL_Y,
  resolvePagerTargetIndex,
  scrubTabIndex,
  sheetBackdropOpacity,
  shouldDismissCardSwipe,
  shouldDismissImagePreview,
  shouldDismissSheet,
  tabIndicatorMetrics,
} from '../src/lib/gestures.ts';

test('pager axis-gating thresholds keep activation cone narrow and intentional', () => {
  assert.ok(PAGER_ACTIVATE_X >= 32);
  assert.ok(PAGER_FAIL_Y > 0 && PAGER_FAIL_Y < PAGER_ACTIVATE_X / 2);
  assert.ok(PAGER_FAIL_OPPOSITE_X > 0 && PAGER_FAIL_OPPOSITE_X < PAGER_ACTIVATE_X);
});

test('leftDeskPanOffsets gates swipe direction so leftward drags never steal horizontal table scrolls', () => {
  const closed = leftDeskPanOffsets(false);
  assert.ok(closed.activeOffsetX > 0, 'closed Left Desk should only activate on rightward swipe');
  assert.ok(closed.failOffsetX < 0, 'closed Left Desk should fail immediately on leftward swipe');

  const open = leftDeskPanOffsets(true);
  assert.ok(open.activeOffsetX < 0, 'open Left Desk should activate on leftward close swipe');
  assert.ok(open.failOffsetX > 0);
});

test('clampPagerOffset bounds track translation cleanly to [-(count-1)*width, 0]', () => {
  assert.equal(clampPagerOffset(0, 390), 0);
  assert.equal(clampPagerOffset(40, 390), 0);
  assert.equal(clampPagerOffset(-150, 390), -150);
  assert.equal(clampPagerOffset(-390, 390), -390);
  assert.equal(clampPagerOffset(-520, 390), -390);
  assert.equal(clampPagerOffset(-100, 0), 0);
});

test('resolvePagerTargetIndex rejects accidental nudges and commits deliberate swipes', () => {
  const width = 390; // 35% = 136.5px

  // Small horizontal drift or twitchy fling from Assistant stays on Assistant
  assert.equal(resolvePagerTargetIndex(0, -48, -200, width), 0);
  assert.equal(resolvePagerTargetIndex(0, -100, -400, width), 0);
  assert.equal(resolvePagerTargetIndex(0, -45, -1200, width), 0);

  // Deliberate drag past 35% or committed horizontal fling switches to Tasks
  assert.equal(resolvePagerTargetIndex(0, -140, -100, width), 1);
  assert.equal(resolvePagerTargetIndex(0, -70, -800, width), 1);

  // Changing mind mid-drag (flicking back right) cancels switch
  assert.equal(resolvePagerTargetIndex(0, -150, 450, width), 0);

  // Swiping right from Assistant (out of bounds) stays on Assistant
  assert.equal(resolvePagerTargetIndex(0, 180, 900, width), 0);

  // Returning from Tasks to Assistant mirrors the same thresholds
  assert.equal(resolvePagerTargetIndex(1, 50, 1100, width), 1);
  assert.equal(resolvePagerTargetIndex(1, 140, 100, width), 0);
  assert.equal(resolvePagerTargetIndex(1, 70, 800, width), 0);
  assert.equal(resolvePagerTargetIndex(1, 150, -450, width), 1);
  assert.equal(resolvePagerTargetIndex(1, -180, -900, width), 1);

  // Narrow viewport still enforces >= 110px floor for slow drags
  assert.equal(resolvePagerTargetIndex(0, -105, -50, 280), 0);
  assert.equal(resolvePagerTargetIndex(0, -112, -50, 280), 1);
});

test('clampSheetOffset passes downward drag 1:1 and resists upward drag', () => {
  assert.equal(clampSheetOffset(0), 0);
  assert.equal(clampSheetOffset(48), 48);
  assert.equal(clampSheetOffset(-50), -6);
  assert.equal(clampSheetOffset(-500), -16);
});

test('shouldDismissSheet triggers on distance threshold or fast downward fling', () => {
  assert.equal(shouldDismissSheet(30, 100, 320), false);
  assert.equal(shouldDismissSheet(90, 0, 320), true);
  assert.equal(shouldDismissSheet(30, 800, 320), true);
  // Tiny downward jitter even at high velocity should not accidentally dismiss
  assert.equal(shouldDismissSheet(10, 900, 320), false);
  // Short sheets cap threshold at >= 64px
  assert.equal(shouldDismissSheet(63, 0, 120), false);
  assert.equal(shouldDismissSheet(64, 0, 120), true);
});

test('sheetBackdropOpacity fades linearly down to zero', () => {
  assert.equal(sheetBackdropOpacity(0, 0.35, 200), 0.35);
  assert.equal(sheetBackdropOpacity(-10, 0.35, 200), 0.35);
  assert.ok(Math.abs(sheetBackdropOpacity(100, 0.35, 200) - 0.175) < 1e-6);
  assert.equal(sheetBackdropOpacity(260, 0.35, 200), 0);
});

test('shouldDismissCardSwipe supports both directions and fling velocity', () => {
  assert.equal(shouldDismissCardSwipe(40, 100), false);
  assert.equal(shouldDismissCardSwipe(-88, 0), true);
  assert.equal(shouldDismissCardSwipe(92, 0), true);
  assert.equal(shouldDismissCardSwipe(-32, -800), true);
  assert.equal(shouldDismissCardSwipe(20, 900), false);
});

test('zoom clamping bounds scale and pan translation safely', () => {
  assert.equal(clampZoomScale(0.5), 1);
  assert.equal(clampZoomScale(2.5), 2.5);
  assert.equal(clampZoomScale(6), 4);

  assert.equal(clampZoomTranslation(50, 1, 400), 0);
  // At 2x on a 400px viewport, max pan is +/- 200px
  assert.equal(clampZoomTranslation(120, 2, 400), 120);
  assert.equal(clampZoomTranslation(260, 2, 400), 200);
  assert.equal(clampZoomTranslation(-260, 2, 400), -200);
});

test('shouldDismissImagePreview triggers on drag distance or downward fling', () => {
  assert.equal(shouldDismissImagePreview(60, 200), false);
  assert.equal(shouldDismissImagePreview(100, 0), true);
  assert.equal(shouldDismissImagePreview(30, 850), true);
  assert.equal(shouldDismissImagePreview(12, 950), false);
});

test('scrubTabIndex and tabIndicatorMetrics map coordinates cleanly across 5 tabs', () => {
  assert.equal(scrubTabIndex(-10, 350, 5), 0);
  assert.equal(scrubTabIndex(0, 350, 5), 0);
  assert.equal(scrubTabIndex(69, 350, 5), 0);
  assert.equal(scrubTabIndex(71, 350, 5), 1);
  assert.equal(scrubTabIndex(175, 350, 5), 2);
  assert.equal(scrubTabIndex(349, 350, 5), 4);
  assert.equal(scrubTabIndex(500, 350, 5), 4);

  const m0 = tabIndicatorMetrics(0, 316, 5, 4);
  const m2 = tabIndicatorMetrics(2, 316, 5, 4);
  const m4 = tabIndicatorMetrics(4, 316, 5, 4);
  // (316 - 4*4) / 5 = 60
  assert.equal(m0.width, 60);
  assert.equal(m0.x, 0);
  assert.equal(m2.x, 128);
  assert.equal(m4.x, 256);
});
