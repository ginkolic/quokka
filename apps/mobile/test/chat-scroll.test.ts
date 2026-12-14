import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createChatScrollController,
  distanceFromBottom,
  maxScrollOffset,
} from '../src/lib/chat-scroll.ts';

test('distanceFromBottom and maxScrollOffset clamp safely for short and empty content', () => {
  assert.equal(distanceFromBottom(0, 0, 700), 0);
  assert.equal(distanceFromBottom(400, 0, 700), 0);
  assert.equal(distanceFromBottom(2000, 1200, 700), 100);
  assert.equal(maxScrollOffset(400, 700), 0);
  assert.equal(maxScrollOffset(2000, 700), 1300);
});

test('opening from sidebar lands at latest message; opening from Today anchors at the question', () => {
  const fromSidebar = createChatScrollController({ initialPinned: true });
  fromSidebar.onViewportLayout(740, 1000);
  const landedEnd = fromSidebar.onContentSizeChange(2000, 1005, 'initial');
  assert.deepEqual(landedEnd.scrollTo, { y: 1260, animated: false, toEnd: true });
  assert.equal(landedEnd.showScrollBtn, false);

  const fromToday = createChatScrollController({ initialPinned: false });
  fromToday.onViewportLayout(740, 1000);
  fromToday.onContentSizeChange(2400, 1005, 'initial');
  const landedQuestion = fromToday.onOpenAtQuestion(1100, 1010);
  assert.deepEqual(landedQuestion.scrollTo, { y: 1076, animated: false });
  assert.equal(fromToday.getAnchorY(), 1076);
  assert.equal(landedQuestion.showScrollBtn, true);

  // Window/keyboard resize keeps the opened question anchored until the user drags.
  const resized = fromToday.onViewportLayout(480, 1200);
  assert.deepEqual(resized.scrollTo, { y: 1076, animated: false });
});

test('only the person own send moves the page; streaming and queued messages never scroll', () => {
  const ctrl = createChatScrollController({ initialPinned: true });
  ctrl.onViewportLayout(740, 1000);
  ctrl.onContentSizeChange(2000, 1005, 'initial');

  // Person sends a question at y=2000 -> page moves to bring question to top (-24px).
  const sent = ctrl.onSend(1500, 2000);
  assert.deepEqual(sent.scrollTo, { y: 1976, animated: false });
  assert.equal(ctrl.isFollowingStreaming(), false);

  // Too little below the question at first: the move to the top finishes as the answer grows.
  const stream1 = ctrl.onContentSizeChange(2400, 1600, 'streaming');
  assert.deepEqual(stream1.scrollTo, { y: 1660, animated: false });
  const stream2 = ctrl.onContentSizeChange(3000, 1800, 'streaming');
  assert.deepEqual(stream2.scrollTo, { y: 1976, animated: false });
  assert.equal(stream2.showScrollBtn, true);

  // Once the question leads the page, a growing answer MUST NOT scroll.
  const stream3 = ctrl.onContentSizeChange(3600, 1850, 'streaming');
  assert.equal(stream3.scrollTo, undefined);

  // Nor when the person has taken over.
  const dragged = createChatScrollController({ initialPinned: true });
  dragged.onViewportLayout(740, 1000);
  dragged.onContentSizeChange(2000, 1005, 'initial');
  dragged.onSend(1500, 2000);
  dragged.onScrollBeginDrag();
  assert.equal(dragged.onContentSizeChange(2400, 1600, 'streaming').scrollTo, undefined);

  // Person types a queued follow-up while assistant is still replying -> MUST NOT scroll.
  const queued = ctrl.onQueuedMessage();
  assert.equal(queued.scrollTo, undefined);
  const queuedGrowth = ctrl.onContentSizeChange(3080, 1900, 'queued');
  assert.equal(queuedGrowth.scrollTo, undefined);
});

test('explicit jump-to-bottom during streaming follows until user scrolls up', () => {
  const ctrl = createChatScrollController({ initialPinned: true });
  ctrl.onViewportLayout(740, 1000);
  ctrl.onContentSizeChange(2000, 1005, 'initial');

  // Streaming alone does not move the page.
  const noAuto = ctrl.onContentSizeChange(2200, 1100, 'streaming');
  assert.equal(noAuto.scrollTo, undefined);
  assert.equal(noAuto.showScrollBtn, true);

  // User explicitly taps jump-to-bottom while streaming is active -> follows streaming.
  const jumped = ctrl.onJumpToBottom(1200, true);
  assert.deepEqual(jumped.scrollTo, { y: 1460, animated: true, toEnd: true });
  assert.equal(ctrl.isFollowingStreaming(), true);
  assert.equal(jumped.showScrollBtn, false);

  const followed = ctrl.onContentSizeChange(2350, 1300, 'streaming');
  assert.deepEqual(followed.scrollTo, { y: 1610, animated: false, toEnd: true });

  // User drags upward -> immediately stops following streaming.
  ctrl.onScrollBeginDrag();
  const dragged = ctrl.onScroll({ y: 900, contentHeight: 2350, viewportHeight: 740 }, 1400);
  assert.equal(ctrl.isFollowingStreaming(), false);
  assert.equal(ctrl.isPinned(), false);
  assert.equal(dragged.showScrollBtn, true);

  const afterDrag = ctrl.onContentSizeChange(2500, 1500, 'streaming');
  assert.equal(afterDrag.scrollTo, undefined);
  assert.equal(afterDrag.showScrollBtn, true);
});

test('opening and closing keyboard preserves reading place while scrolled up', () => {
  const ctrl = createChatScrollController({ initialPinned: true });
  ctrl.onViewportLayout(740, 1000);
  ctrl.onContentSizeChange(2000, 1005, 'initial');

  // User scrolls up to read [600, 1340].
  ctrl.onScrollBeginDrag();
  const dragged = ctrl.onScroll({ y: 600, contentHeight: 2000, viewportHeight: 740 }, 1500);
  assert.equal(ctrl.isPinned(), false);
  assert.equal(dragged.showScrollBtn, true);
  ctrl.onScrollSettle({ y: 600, contentHeight: 2000, viewportHeight: 740 });

  // Keyboard opens: viewport shrinks by 300px -> scroll shifts +300 so bottom edge stays above composer.
  const opened = ctrl.onViewportLayout(440, 2000);
  assert.deepEqual(opened.scrollTo, { y: 900, animated: false });
  assert.equal(opened.showScrollBtn, true);

  // Keyboard closes: viewport expands by 300px -> scroll restores to 600.
  const closed = ctrl.onViewportLayout(740, 2500);
  assert.deepEqual(closed.scrollTo, { y: 600, animated: false });
});

test('font-size change preserves reading anchor without jumping to bottom', () => {
  const ctrl = createChatScrollController({ initialPinned: false });
  ctrl.onViewportLayout(740, 1000);
  ctrl.onContentSizeChange(2000, 1005, 'initial');
  ctrl.onOpenAtQuestion(800, 1010);

  // Font size increases from standard to large -> question re-measures from 800 to 940.
  ctrl.onContentSizeChange(2350, 1200, 'message');
  const adjusted = ctrl.onFontSizeChange(916, 1210);
  assert.deepEqual(adjusted.scrollTo, { y: 916, animated: false });
  assert.equal(ctrl.getAnchorY(), 916);
  assert.equal(adjusted.showScrollBtn, true);

  // Even after user dragged freely, font-size change restores the re-measured bookmark offset.
  ctrl.onScrollBeginDrag();
  ctrl.onScrollSettle({ y: 500, contentHeight: 2350, viewportHeight: 740 });
  const afterFreeFont = ctrl.onFontSizeChange(585, 1400);
  assert.deepEqual(afterFreeFont.scrollTo, { y: 585, animated: false });
  assert.equal(ctrl.getAnchorY(), undefined);
});

test('approval card collapse near bottom holds scroll position without jumping', () => {
  const ctrl = createChatScrollController({ initialPinned: true });
  ctrl.onViewportLayout(740, 1000);
  ctrl.onContentSizeChange(2000, 1005, 'initial');

  // Reader is at y=1260 viewing the approval card near the bottom.
  const settled = ctrl.onCardCollapse(220, 1500);
  assert.deepEqual(settled.scrollTo, { y: 1260, animated: false });
});

test('sending without explicit targetY scrolls to end and does not auto-follow streaming', () => {
  const ctrl = createChatScrollController({ initialPinned: true });
  ctrl.onViewportLayout(740, 1000);
  ctrl.onContentSizeChange(2000, 1005, 'initial');

  ctrl.onScrollBeginDrag();
  ctrl.onScroll({ y: 300, contentHeight: 2000, viewportHeight: 740 }, 1500);
  ctrl.onScrollSettle({ y: 300, contentHeight: 2000, viewportHeight: 740 });
  assert.equal(ctrl.showScrollBtn(), true);

  const sent = ctrl.onSend(2000);
  assert.equal(ctrl.isPinned(), true);
  assert.equal(ctrl.isFollowingStreaming(), false);
  assert.equal(sent.showScrollBtn, false);
  assert.deepEqual(sent.scrollTo, { y: 1260, animated: false, toEnd: true });

  // Streaming growth after send stays put instead of yanking the reader.
  const grew = ctrl.onContentSizeChange(2400, 2100, 'streaming');
  assert.equal(grew.scrollTo, undefined);
  assert.equal(grew.showScrollBtn, true);
});

test('jumping to an earlier quoted message unpins cleanly and shows jump-to-bottom button', () => {
  const ctrl = createChatScrollController({ initialPinned: true });
  ctrl.onViewportLayout(740, 1000);
  ctrl.onContentSizeChange(2000, 1005, 'initial');

  const quoted = ctrl.onJumpToOffset(240, 2800);
  assert.equal(ctrl.isPinned(), false);
  assert.deepEqual(quoted.scrollTo, { y: 240, animated: true });
  assert.equal(quoted.showScrollBtn, true);

  const nearBottom = ctrl.onJumpToOffset(1240, 3200);
  assert.equal(ctrl.isPinned(), true);
  assert.deepEqual(nearBottom.scrollTo, { y: 1240, animated: true });
  assert.equal(nearBottom.showScrollBtn, false);
});

test('Issue #176: pinned mobile chat follows new messages and streaming without redundant scrolls, unpins on drag up, and restores bottom on tab re-entry', () => {
  const ctrl = createChatScrollController({ initialPinned: true, followPinnedStreaming: true });
  ctrl.onViewportLayout(740, 1000);
  const landed = ctrl.onContentSizeChange(1800, 1005, 'initial');
  assert.deepEqual(landed.scrollTo, { y: 1060, animated: false, toEnd: true });
  assert.equal(landed.showScrollBtn, false);

  // Sending pins to bottom and follows the inserted message row height.
  const sent = ctrl.onSend(1100);
  assert.deepEqual(sent.scrollTo, { y: 1060, animated: false, toEnd: true });
  assert.equal(ctrl.isPinned(), true);
  const afterInsert = ctrl.onContentSizeChange(1920, 1120, 'message');
  assert.deepEqual(afterInsert.scrollTo, { y: 1180, animated: false, toEnd: true });

  // Streaming growth scrolls only when content actually grew; unchanged height does NOT re-scroll.
  const streamGrow = ctrl.onContentSizeChange(2100, 1200, 'streaming');
  assert.deepEqual(streamGrow.scrollTo, { y: 1360, animated: false, toEnd: true });
  const streamSameHeight = ctrl.onContentSizeChange(2100, 1220, 'streaming');
  assert.equal(streamSameHeight.scrollTo, undefined);

  // User drags upward -> immediately unpins and shows jump-to-bottom button; further streaming does NOT yank back.
  ctrl.onScrollBeginDrag();
  const draggedUp = ctrl.onScroll({ y: 600, contentHeight: 2100, viewportHeight: 740 }, 1300);
  assert.equal(ctrl.isPinned(), false);
  assert.equal(ctrl.isFollowingStreaming(), false);
  assert.equal(draggedUp.showScrollBtn, true);

  const streamWhileUp = ctrl.onContentSizeChange(2400, 1400, 'streaming');
  assert.equal(streamWhileUp.scrollTo, undefined);
  assert.equal(streamWhileUp.showScrollBtn, true);

  // Re-entering chat tab restores pinned bottom immediately.
  const restored = ctrl.onResetToBottom(1500);
  assert.equal(ctrl.isPinned(), true);
  assert.equal(restored.showScrollBtn, false);
  assert.deepEqual(restored.scrollTo, { y: 1660, animated: false, toEnd: true });
});

test('onContentPrepend shifts scroll offset by prepended height without animation or jumping', () => {
  const ctrl = createChatScrollController({ initialPinned: true });
  ctrl.onViewportLayout(700, 1000);
  ctrl.onContentSizeChange(2400, 1010, 'initial');

  // Reader scrolls near the top to inspect earlier messages.
  ctrl.onScrollBeginDrag();
  ctrl.onScroll({ y: 100, contentHeight: 2400, viewportHeight: 700 }, 1100);
  ctrl.onScrollSettle({ y: 100, contentHeight: 2400, viewportHeight: 700 });
  assert.equal(ctrl.isPinned(), false);

  // Older batch prepends 1800px above current content -> offset shifts to 100 + 1800 = 1900.
  const prepended = ctrl.onContentPrepend(4200, 1900, 1200);
  assert.deepEqual(prepended.scrollTo, { y: 1900, animated: false });
  assert.equal(prepended.showScrollBtn, true);
  assert.equal(ctrl.isPinned(), false);
});
