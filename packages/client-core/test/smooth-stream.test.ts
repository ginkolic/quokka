import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createSmoothStreamState,
  hasPendingSmoothText,
  snapStreamBoundary,
  stepSmoothStream,
  syncSmoothStreamTarget,
} from '../src/index.ts';

test('snapStreamBoundary preserves surrogate pairs, Markdown delimiters, and short ASCII tails', () => {
  const withEmoji = '你好🚀世界';
  // High surrogate sits at index 2, low surrogate at index 3: snapping index 3 advances past both.
  assert.equal(snapStreamBoundary(withEmoji, 3), 4);
  assert.equal(withEmoji.slice(0, snapStreamBoundary(withEmoji, 3)), '你好🚀');

  // Repeated Markdown delimiters stay paired instead of flashing a lone `*` or `` ` ``.
  assert.equal(snapStreamBoundary('看**重点**', 2), 3);
  assert.equal(snapStreamBoundary('```ts\ncode\n```', 1), 3);
  assert.equal(snapStreamBoundary('点击[这里](https://example.com)', 6), 7);

  // Short ASCII word tail (<= 3 chars) finishes cleanly; long words do not jump excessively.
  assert.equal(snapStreamBoundary('hello world', 3), 5);
  assert.equal(snapStreamBoundary('internationalization', 3), 3);
});

test('stepSmoothStream drains small backlogs steadily and catches up fast on large bursts', () => {
  let state = createSmoothStreamState('');
  state = syncSmoothStreamTarget(state, '一二三四五六七八九十');
  assert.equal(hasPendingSmoothText(state), true);

  // Single 60Hz frame reveals a calm, small slice rather than dumping the whole chunk.
  const first = stepSmoothStream(state, 16.67, { streaming: true });
  assert.ok(first.displayed.length >= 1 && first.displayed.length <= 4);

  // High-refresh 120Hz frames accumulate fractional carry smoothly without doubling speed.
  let hiHz = syncSmoothStreamTarget(createSmoothStreamState(''), '一二三四五六');
  const afterHalfFrame = stepSmoothStream(hiHz, 8.33, { streaming: true });
  assert.equal(afterHalfFrame.displayed.length, 0);
  assert.ok(afterHalfFrame.carry > 0);
  const afterSecondHalf = stepSmoothStream(afterHalfFrame, 8.33, { streaming: true });
  assert.ok(afterSecondHalf.displayed.length >= 1);

  // Large bursts accelerate proportionally so high-throughput models never lag far behind.
  const burst = syncSmoothStreamTarget(createSmoothStreamState(''), '字'.repeat(300));
  const burstStep = stepSmoothStream(burst, 16.67, { streaming: true });
  assert.ok(burstStep.displayed.length >= 30);

  // Settling after stream end drains much faster so replies finish crisply.
  const settling = stepSmoothStream(burst, 16.67, { streaming: false });
  assert.ok(settling.displayed.length > burstStep.displayed.length);
});

test('syncSmoothStreamTarget honors reducedMotion and keeps common prefix on replacement', () => {
  const immediate = syncSmoothStreamTarget(createSmoothStreamState(''), '立刻显示完整内容', true);
  assert.equal(immediate.displayed, '立刻显示完整内容');
  assert.equal(hasPendingSmoothText(immediate), false);

  const partial = { displayed: '第一句。第二', target: '第一句。第二句', carry: 0.4 };
  const extended = syncSmoothStreamTarget(partial, '第一句。第二句加第三句');
  assert.equal(extended.displayed, '第一句。第二');
  assert.equal(extended.target, '第一句。第二句加第三句');

  const replaced = syncSmoothStreamTarget(partial, '第一句。换一句');
  assert.equal(replaced.displayed, '第一句。');
  assert.equal(replaced.carry, 0);

  const cleared = syncSmoothStreamTarget(partial, '');
  assert.equal(cleared.displayed, '');
  assert.equal(cleared.target, '');
});
