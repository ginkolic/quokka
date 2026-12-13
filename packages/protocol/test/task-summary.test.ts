import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  earlierRoundResults,
  extractStructuredConclusion,
  sanitizeTaskConclusion,
  TASK_CONCLUSION_MAX_CHARS,
  TASK_SUMMARY_MAX_OUTPUTS,
  validateTaskResultSummary,
} from '../src/index.ts';

test('sanitizeTaskConclusion filters empty, too-short, boilerplate, and sentinel strings', () => {
  assert.equal(sanitizeTaskConclusion(undefined), undefined);
  assert.equal(sanitizeTaskConclusion(123), undefined);
  assert.equal(sanitizeTaskConclusion(''), undefined);
  assert.equal(sanitizeTaskConclusion('   '), undefined);
  assert.equal(sanitizeTaskConclusion('好'), undefined);
  assert.equal(sanitizeTaskConclusion('ok'), undefined);
  assert.equal(sanitizeTaskConclusion('已完成。'), undefined);
  assert.equal(sanitizeTaskConclusion('任务被停止了'), undefined);
  assert.equal(
    sanitizeTaskConclusion('任务完成了，但执行器没有留下说明。', {
      noSummarySentinel: '任务完成了，但执行器没有留下说明。',
    }),
    undefined,
  );
  assert.equal(
    sanitizeTaskConclusion('**修了** `chat.tsx` 滚动贴底，测试通过'),
    '修了 chat.tsx 滚动贴底，测试通过',
  );

  const overlong = `${'甲'.repeat(TASK_CONCLUSION_MAX_CHARS + 40)}`;
  const clamped = sanitizeTaskConclusion(overlong);
  assert.ok(clamped);
  assert.ok(Array.from(clamped).length <= TASK_CONCLUSION_MAX_CHARS + 1);
});

test('validateTaskResultSummary enforces schema bounds and omits empty shells', () => {
  assert.equal(validateTaskResultSummary(null), undefined);
  assert.equal(validateTaskResultSummary('bad'), undefined);
  assert.equal(validateTaskResultSummary([]), undefined);
  assert.equal(validateTaskResultSummary({}), undefined);
  assert.equal(
    validateTaskResultSummary({
      conclusion: 'ok',
      outputFilesCount: -3,
      changedFilesCount: 1.5,
      outputs: ['   ', 42],
    }),
    undefined,
  );

  const valid = validateTaskResultSummary({
    conclusion: '修复了对话贴底与任务卡片预览，测试通过',
    outputFilesCount: 0,
    changedFilesCount: 4,
    outputs: [
      'apps\\web\\src\\pages\\chat.tsx',
      './apps/web/src/pages/chat.tsx',
      'apps/web/src/pages/today.tsx',
      'a.ts',
      'b.ts',
      'c.ts',
      'd.ts',
    ],
  });
  assert.deepEqual(valid, {
    conclusion: '修复了对话贴底与任务卡片预览，测试通过',
    outputFilesCount: 0,
    changedFilesCount: 4,
    outputs: [
      'apps/web/src/pages/chat.tsx',
      'apps/web/src/pages/today.tsx',
      'a.ts',
      'b.ts',
      'c.ts',
    ],
  });
  assert.equal(valid.outputs?.length, TASK_SUMMARY_MAX_OUTPUTS);
});

test('extractStructuredConclusion prefers structured sources and never blindly truncates long prose', () => {
  // 1. Explicit research conclusion wins over everything.
  assert.equal(
    extractStructuredConclusion({
      researchConclusion: '已完成接口兼容方案并补齐单元测试',
      findings: ['其他发现'],
      replyText: '## 结论\n另一条结论',
    }),
    '已完成接口兼容方案并补齐单元测试',
  );

  // 2. Explicit conclusion marker in reply wins over findings.
  assert.equal(
    extractStructuredConclusion({
      findings: ['备选发现'],
      replyText: [
        '## 背景',
        '先排查了历史日志和复现路径。',
        '',
        '## 结论',
        '修了消息贴底与结果摘要，全部测试通过。',
      ].join('\n'),
    }),
    '修了消息贴底与结果摘要，全部测试通过。',
  );

  assert.equal(
    extractStructuredConclusion({
      replyText: '先看了代码。\n\n**结论**：补齐了图片应用内预览，二进制走下载。',
    }),
    '补齐了图片应用内预览，二进制走下载。',
  );

  // 3. Falls back to research findings[0] when reply has no conclusion section.
  assert.equal(
    extractStructuredConclusion({
      findings: ['LanceDB 适合十万级以上向量检索'],
      replyText: '## 调研过程\n读了很多文档...\n\n## 详细对比\n| A | B |\n|---|---|\n| 1 | 2 |',
    }),
    'LanceDB 适合十万级以上向量检索',
  );

  // 4. Concise short 1-line worker reply is accepted as conclusion.
  assert.equal(
    extractStructuredConclusion({
      replyText: '补了 8 个键盘导航用例，全部通过。',
    }),
    '补了 8 个键盘导航用例，全部通过。',
  );

  // 5. Long unstructured multi-section prose without explicit conclusion returns undefined (NO blind truncation).
  assert.equal(
    extractStructuredConclusion({
      replyText: [
        '## 排查过程',
        '我先阅读了 apps/web/src/pages/chat.tsx，发现有多个地方影响了渲染性能。',
        '',
        '## 细节记录',
        '第一处是在滚动监听里做了多次 DOM 测量，第二处是在列表项里重新创建了回调函数。',
      ].join('\n'),
    }),
    undefined,
  );
});

test('earlierRoundResults keeps what earlier rounds concluded, newest last', () => {
  const rounds = [
    { num: 1, reply: '# 标题\n\n登录失败是因为令牌过期没有刷新。' },
    { num: 2, reply: '半截', stopped: true },
    { num: 3, reply: '改完了刷新逻辑，测试全部通过。' },
    { num: 4, reply: '这是当前这一轮的回答内容。' },
  ];
  assert.deepEqual(earlierRoundResults(rounds, 4), [
    { round: 1, conclusion: '登录失败是因为令牌过期没有刷新。' },
    { round: 3, conclusion: '改完了刷新逻辑，测试全部通过。' },
  ]);
  assert.deepEqual(earlierRoundResults(rounds, 1), []);
  const summary = validateTaskResultSummary({
    conclusion: '这是当前这一轮的回答内容。',
    earlier: earlierRoundResults(rounds, 4),
  });
  assert.equal(summary?.earlier?.length, 2);
});

test('closing marks are ignored when judging a conclusion, and long runs of them stay fast', () => {
  assert.equal(sanitizeTaskConclusion('已完成。！!.'), undefined);
  assert.equal(sanitizeTaskConclusion('搜索跳转已经修好！'), '搜索跳转已经修好！');
  const started = performance.now();
  assert.ok(sanitizeTaskConclusion(`${'!'.repeat(200_000)} 搜索跳转已经修好`));
  assert.ok(performance.now() - started < 2_000);
});
