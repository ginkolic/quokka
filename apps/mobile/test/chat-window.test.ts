import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  computeVisibleWindow,
  expandWindowByStep,
  expandWindowForIndex,
  INITIAL_VISIBLE_ENTRIES,
  shouldAutoFillShortWindow,
  shouldLoadOlderOnScroll,
  VISIBLE_ENTRIES_STEP,
} from '../src/lib/chat-window.ts';

test('computeVisibleWindow slices only the latest tail entries for long conversations', () => {
  assert.deepEqual(computeVisibleWindow(0, INITIAL_VISIBLE_ENTRIES), {
    startIndex: 0,
    endIndex: 0,
    visibleCount: 0,
    hiddenCount: 0,
  });
  assert.deepEqual(computeVisibleWindow(12, INITIAL_VISIBLE_ENTRIES), {
    startIndex: 0,
    endIndex: 12,
    visibleCount: 12,
    hiddenCount: 0,
  });
  assert.deepEqual(computeVisibleWindow(200, INITIAL_VISIBLE_ENTRIES), {
    startIndex: 200 - INITIAL_VISIBLE_ENTRIES,
    endIndex: 200,
    visibleCount: INITIAL_VISIBLE_ENTRIES,
    hiddenCount: 200 - INITIAL_VISIBLE_ENTRIES,
  });
});

test('expandWindowByStep grows monotonically and clamps at totalEntries', () => {
  const step1 = expandWindowByStep(60, INITIAL_VISIBLE_ENTRIES);
  assert.equal(step1, INITIAL_VISIBLE_ENTRIES + VISIBLE_ENTRIES_STEP);
  const step2 = expandWindowByStep(60, step1);
  assert.equal(step2, 60);
  const step3 = expandWindowByStep(60, step2);
  assert.equal(step3, 60);
});

test('expandWindowForIndex reveals an older quoted or outline entry with context buffer', () => {
  // 200 entries, currently showing [180, 200). Jumping to index 40 should expand to cover 36..199.
  const next = expandWindowForIndex(200, 20, 40, 4);
  assert.equal(next, 164);
  const win = computeVisibleWindow(200, next);
  assert.equal(win.startIndex, 36);
  assert.ok(win.startIndex <= 40);

  // Jumping near index 0 clamps cleanly to totalEntries.
  assert.equal(expandWindowForIndex(200, 20, 1, 4), 200);
  // Jumping to an already-visible entry never shrinks the window.
  assert.equal(expandWindowForIndex(200, 50, 190, 4), 50);
});

test('shouldLoadOlderOnScroll only triggers near top when not dragging or already pending', () => {
  assert.equal(
    shouldLoadOlderOnScroll({ y: 120, hiddenCount: 30, pendingPrepend: false, dragging: false }),
    true,
  );
  assert.equal(
    shouldLoadOlderOnScroll({ y: 120, hiddenCount: 30, pendingPrepend: false, dragging: true }),
    false,
  );
  assert.equal(
    shouldLoadOlderOnScroll({ y: 120, hiddenCount: 30, pendingPrepend: true, dragging: false }),
    false,
  );
  assert.equal(
    shouldLoadOlderOnScroll({ y: 120, hiddenCount: 0, pendingPrepend: false, dragging: false }),
    false,
  );
  assert.equal(
    shouldLoadOlderOnScroll({ y: 400, hiddenCount: 30, pendingPrepend: false, dragging: false }),
    false,
  );
});

test('shouldAutoFillShortWindow expands when short tail messages leave too little scroll runway', () => {
  assert.equal(
    shouldAutoFillShortWindow({
      contentHeight: 820,
      viewportHeight: 740,
      hiddenCount: 40,
      pendingPrepend: false,
    }),
    true,
  );
  assert.equal(
    shouldAutoFillShortWindow({
      contentHeight: 1500,
      viewportHeight: 740,
      hiddenCount: 40,
      pendingPrepend: false,
    }),
    false,
  );
  assert.equal(
    shouldAutoFillShortWindow({
      contentHeight: 820,
      viewportHeight: 740,
      hiddenCount: 0,
      pendingPrepend: false,
    }),
    false,
  );
});
