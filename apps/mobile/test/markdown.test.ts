import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  computeOrderedMarkerWidth,
  computeScrollTrackMetrics,
  computeTableColumnWidths,
  extractH2Titles,
  formatOutlineTitle,
  inlineText,
  isLongInlineCode,
  isSameMarkdownBlockRender,
  lexMarkdown,
  safeHref,
  splitParagraphSegments,
  splitTextWithLinks,
  type Tokens,
} from '../src/lib/markdown-ast.ts';

test('safeHref permits only http, https and mailto URLs', () => {
  assert.equal(safeHref('https://github.com/owner/repo'), 'https://github.com/owner/repo');
  assert.equal(safeHref('http://example.com'), 'http://example.com');
  assert.equal(safeHref('mailto:test@example.com'), 'mailto:test@example.com');
  assert.equal(safeHref('javascript:alert(1)'), undefined);
  assert.equal(safeHref('data:text/html,hi'), undefined);
  assert.equal(safeHref('not-a-url'), undefined);
  assert.equal(safeHref(undefined), undefined);
});

test('lexMarkdown splits streaming blocks cleanly for paragraphs, code, lists and tables', () => {
  const md = [
    '# 标题',
    '',
    '正文包含 `code` 和 **加粗**。',
    '',
    '```ts',
    'const x = 1;',
    '```',
    '',
    '- 第一项',
    '- 第二项',
    '',
    '| 列一 | 列二 |',
    '| :--- | ---: |',
    '| 内容 | 123 |',
  ].join('\n');
  const blocks = lexMarkdown(md).filter((t) => t.type !== 'space');
  assert.deepEqual(
    blocks.map((b) => b.type),
    ['heading', 'paragraph', 'code', 'list', 'table'],
  );
  assert.deepEqual(lexMarkdown(''), []);
});

test('inlineText extracts rendered text without markdown syntax or link URLs', () => {
  const [table] = lexMarkdown(
    '| **名称** | [详情](https://example.com/very/long/url/that/should/not/stretch) | `ok` |\n' +
      '| --- | --- | --- |\n' +
      '| 普通 | ![图标](https://example.com/a.png) | <b>hi</b> |',
  ) as [Tokens.Table];
  assert.equal(inlineText(table.header[0]?.tokens), '名称');
  assert.equal(inlineText(table.header[1]?.tokens), '详情');
  assert.equal(inlineText(table.header[2]?.tokens), ' ok ');
  assert.equal(inlineText(table.rows[0]?.[1]?.tokens), '图标');
});

test('computeTableColumnWidths keeps columns aligned, clamps long cells, and expands narrow tables', () => {
  const [narrow] = lexMarkdown('| 项目 | 状态 |\n| --- | --- |\n| A | 完成 |') as [Tokens.Table];
  const expanded = computeTableColumnWidths(narrow, { containerWidth: 340 });
  assert.equal(expanded.length, 2);
  assert.equal(
    expanded.reduce((a, b) => a + b, 0),
    340,
  );

  const [wide] = lexMarkdown(
    [
      '| 名称 | 说明 | 链接 | 状态 |',
      '| :--- | :--- | :---: | ---: |',
      '| 短 | 这是一段非常非常非常非常非常非常非常非常长的中文说明文本，用于验证最大列宽限制与自动换行 | [查看](https://github.com/owner/repo/pull/1234567890/files) | 已完成 |',
    ].join('\n'),
  ) as [Tokens.Table];
  const widths = computeTableColumnWidths(wide, {
    containerWidth: 340,
    minWidth: 72,
    maxWidth: 220,
  });
  assert.equal(widths.length, 4);
  assert.equal(widths[0], 72);
  assert.equal(widths[1], 220);
  // Link column should reflect visible label ("查看"), not the long URL.
  assert.equal(widths[2], 72);
  assert.ok(widths.reduce((a, b) => a + b, 0) > 340);
});

test('lexMarkdown handles CJK and ASCII punctuation inside bold spans and preserves code spans and nested lists', () => {
  const [p] = lexMarkdown(
    '不是**“更好”**，注意**含钙：**不能混输，支持**(括号)**、**文字(a)**、**"引号"**、**50%**、**C++**、**`code`**、**含钙:**和**[标签]**，代码 `**不加粗**` 保持原样。',
  ) as [Tokens.Paragraph];
  const strongs = (p.tokens ?? [])
    .filter((tok): tok is Tokens.Strong => tok.type === 'strong')
    .map((tok) => inlineText(tok.tokens));
  assert.deepEqual(strongs, [
    '“更好”',
    '含钙：',
    '(括号)',
    '文字(a)',
    '"引号"',
    '50%',
    'C++',
    ' code ',
    '含钙:',
    '[标签]',
  ]);
  const codes = (p.tokens ?? [])
    .filter((tok): tok is Tokens.Codespan => tok.type === 'codespan')
    .map((tok) => tok.text);
  assert.deepEqual(codes, ['**不加粗**']);

  const [list] = lexMarkdown('- 父项\n  - 子项一\n  - 子项二\n\n- 宽松项') as [Tokens.List];
  assert.equal(list.items.length, 2);
  assert.ok(list.items[0]!.tokens.some((tok) => tok.type === 'list'));
});

test('computeTableColumnWidths relieves clamped text columns before growing short numeric columns', () => {
  const [table] = lexMarkdown(
    [
      '| 仓库 | 新增 | 变化 |',
      '| :--- | ---: | ---: |',
      '| jingyaogong/minimind (Python) | 353 | -2 |',
      '| Tracer-Cloud/opensre (Python) | 309 | +1 |',
    ].join('\n'),
  ) as [Tokens.Table];
  const widths = computeTableColumnWidths(table, { containerWidth: 360 });
  assert.equal(widths.length, 3);
  assert.equal(
    widths.reduce((a, b) => a + b, 0),
    360,
  );
  // First column should expand past the 220px default clamp using spare width instead of gifting
  // excess width to the short numeric columns.
  assert.ok(widths[0]! > 220, `expected first column > 220, got ${widths[0]}`);
  assert.ok(widths[1]! < 72, `expected second column < 72, got ${widths[1]}`);
  assert.ok(widths[2]! < 72, `expected third column < 72, got ${widths[2]}`);
});

test('isSameMarkdownBlockRender invalidates memo when fontSize or theme mode changes', () => {
  const base = {
    raw: '正文段落',
    mode: 'light',
    fontSize: 'standard',
    isFirst: true,
    hasNext: false,
    tone: 'primary' as const,
  };
  assert.equal(isSameMarkdownBlockRender(base, { ...base }), true);
  assert.equal(isSameMarkdownBlockRender(base, { ...base, fontSize: 'large' }), false);
  assert.equal(isSameMarkdownBlockRender(base, { ...base, fontSize: 'small' }), false);
  assert.equal(isSameMarkdownBlockRender(base, { ...base, mode: 'dark' }), false);
  assert.equal(isSameMarkdownBlockRender(base, { ...base, raw: '新段落' }), false);
  assert.equal(isSameMarkdownBlockRender(base, { ...base, tone: 'secondary' }), false);
});

test('computeOrderedMarkerWidth scales with fontSize and marker digit count', () => {
  const singleStd = computeOrderedMarkerWidth(15, 4);
  const doubleStd = computeOrderedMarkerWidth(15, 12);
  const singleLarge = computeOrderedMarkerWidth(17, 4);
  assert.ok(singleStd >= 17 && singleStd <= 20);
  assert.ok(doubleStd > singleStd);
  assert.ok(singleLarge > singleStd);
});

test('computeTableColumnWidths handles narrow 390px report table at standard and large font sizes (#119)', () => {
  const [table] = lexMarkdown(
    [
      '| 项目 | 名次 | 日增 |',
      '| --- | --- | ---: |',
      '| diagram-design | 升 5 位 | 多了 208 |',
      '| app-store-compliance | 回到第 10 | −176 → 569 |',
    ].join('\n'),
  ) as [Tokens.Table];
  const cardInnerWidth = 390 - 32 - 32 - 2; // 324px inside PhoneReportModal card
  const stdWidths = computeTableColumnWidths(table, {
    containerWidth: cardInnerWidth,
    fontSize: 15,
    cellHorizontalPadding: 24,
  });
  const largeWidths = computeTableColumnWidths(table, {
    containerWidth: cardInnerWidth,
    fontSize: 17,
    cellHorizontalPadding: 24,
  });
  assert.equal(stdWidths.length, 3);
  assert.equal(largeWidths.length, 3);
  assert.ok(
    largeWidths.reduce((a, b) => a + b, 0) > cardInnerWidth,
    'large-text report table overflows 390px card inner width and scrolls horizontally',
  );
  assert.ok(
    largeWidths[2]! > stdWidths[2]!,
    'rightmost numeric column widens proportionally with large font size instead of clipping',
  );
});

test('lexMarkdown caches immutable AST results and extractH2Titles returns only H2 headings', () => {
  const sample = '# 一级标题\n\n## **第一部分**\n\n正文段落\n\n### 三级标题\n\n## 第二部分 `code`';
  const first = lexMarkdown(sample);
  const second = lexMarkdown(sample);
  assert.equal(first, second, 'repeated lexMarkdown calls should hit LRU cache');

  assert.deepEqual(extractH2Titles(sample), ['第一部分', '第二部分  code']);
  assert.deepEqual(extractH2Titles('普通正文，不含二级标题'), []);
  assert.deepEqual(extractH2Titles(''), []);
});

test('splitParagraphSegments separates inline text runs from standalone image tokens', () => {
  const [p] = lexMarkdown(
    '前面的文字\n![图一](https://example.com/a.png)\n![图二](charts/b.png)\n后面的文字',
  ) as [Tokens.Paragraph];
  const segments = splitParagraphSegments(p.tokens);
  assert.deepEqual(
    segments.map((s) => s.kind),
    ['inline', 'image', 'image', 'inline'],
  );
  const imgs = segments.filter((s) => s.kind === 'image').map((s) => s.token.href);
  assert.deepEqual(imgs, ['https://example.com/a.png', 'charts/b.png']);
});

test('splitParagraphSegments unwraps images inside links, emphasis, and list items', () => {
  const [linked] = lexMarkdown(
    '[![链接图](https://example.com/linked.png)](https://example.com)',
  ) as [Tokens.Paragraph];
  const linkedSegs = splitParagraphSegments(linked.tokens);
  assert.equal(linkedSegs.length, 1);
  assert.equal(linkedSegs[0]!.kind, 'image');
  assert.equal(
    (linkedSegs[0] as { kind: 'image'; token: Tokens.Image }).token.href,
    'https://example.com/linked.png',
  );

  const [list] = lexMarkdown('- 第一项\n  ![列表图](https://example.com/in-list.png)') as [
    Tokens.List,
  ];
  const itemChild = list.items[0]!.tokens[0] as Tokens.Text;
  const listSegs = splitParagraphSegments(itemChild.tokens);
  assert.equal(
    listSegs.some((s) => s.kind === 'image' && s.token.href === 'https://example.com/in-list.png'),
    true,
  );
});

test('computeTableColumnWidths fits 3-column mobile summary tables cleanly while overflowing 4-column tables', () => {
  const [threeCol] = lexMarkdown(
    [
      '| 组件 | 作用 | 关键点 |',
      '| --- | --- | --- |',
      '| 事件收件箱 | 接住 webhook、用户消息、定时任务等所有触发 | 把“接收”和“处理”拆开：先落盘再后台拉取。崩溃也不丢消息，同时只跑一个，消息可合并 |',
      '| 定时器 | 让 Agent 到点自己醒 | 分两类：一次性提醒和周期性计划，到点自动唤醒 Agent |',
    ].join('\n'),
  ) as [Tokens.Table];
  const fitWidths = computeTableColumnWidths(threeCol, {
    containerWidth: 328,
    fontSize: 14,
    cellHorizontalPadding: 12,
    flushOuterEdges: true,
  });
  assert.equal(fitWidths.length, 3);
  assert.equal(
    fitWidths.reduce((a, b) => a + b, 0),
    328,
    '3-column summary table should fit within 328px phone content width without horizontal clipping',
  );
  // First column preserves natural width for 5 CJK chars without wrapping.
  assert.ok(fitWidths[0]! >= 72 && fitWidths[0]! <= 84, `unexpected col0 width ${fitWidths[0]}`);
  // Prose columns stay readable (>= 100px each).
  assert.ok(fitWidths[1]! >= 100, `unexpected col1 width ${fitWidths[1]}`);
  assert.ok(fitWidths[2]! >= 110, `unexpected col2 width ${fitWidths[2]}`);

  const [fourCol] = lexMarkdown(
    [
      '| 组件 | 作用 | 关键点 | 成本 |',
      '| --- | --- | --- | --- |',
      '| 事件收件箱 | 接住 webhook、用户消息等所有触发 | 接收与处理拆开：先落盘再拉取，崩溃不丢消息 | 极低 |',
    ].join('\n'),
  ) as [Tokens.Table];
  const wideWidths = computeTableColumnWidths(fourCol, {
    containerWidth: 328,
    fontSize: 14,
    cellHorizontalPadding: 12,
    flushOuterEdges: true,
  });
  assert.equal(wideWidths.length, 4);
  assert.ok(
    wideWidths.reduce((a, b) => a + b, 0) > 328,
    '4-column wide table should overflow cleanly for horizontal scrolling',
  );
});

test('computeScrollTrackMetrics maps scroll offset to clamped thumb and offset ratios', () => {
  assert.deepEqual(computeScrollTrackMetrics(0, 320, 320), { thumbRatio: 1, offsetRatio: 0 });
  const start = computeScrollTrackMetrics(0, 500, 250);
  assert.equal(start.thumbRatio, 0.5);
  assert.equal(start.offsetRatio, 0);
  const end = computeScrollTrackMetrics(250, 500, 250);
  assert.equal(end.thumbRatio, 0.5);
  assert.equal(end.offsetRatio, 0.5);
  // Very wide tables clamp thumb to >= 18% for visibility.
  const tiny = computeScrollTrackMetrics(5000, 10_000, 300);
  assert.equal(tiny.thumbRatio, 0.18);
  assert.ok(tiny.offsetRatio > 0 && tiny.offsetRatio < 0.82);
});

test('splitTextWithLinks extracts safe HTTP(S) URLs and trims surrounding punctuation', () => {
  assert.deepEqual(splitTextWithLinks('普通消息没有链接'), [
    { kind: 'text', text: '普通消息没有链接' },
  ]);
  assert.deepEqual(
    splitTextWithLinks('看这篇（https://mp.weixin.qq.com/s/3tlThXChTVhmriC3_-S7MA），总结一下。'),
    [
      { kind: 'text', text: '看这篇（' },
      {
        kind: 'link',
        text: 'https://mp.weixin.qq.com/s/3tlThXChTVhmriC3_-S7MA',
        href: 'https://mp.weixin.qq.com/s/3tlThXChTVhmriC3_-S7MA',
      },
      { kind: 'text', text: '），总结一下。' },
    ],
  );
  assert.deepEqual(splitTextWithLinks('Wiki (https://en.wikipedia.org/wiki/Agent_(AI)).'), [
    { kind: 'text', text: 'Wiki (' },
    {
      kind: 'link',
      text: 'https://en.wikipedia.org/wiki/Agent_(AI)',
      href: 'https://en.wikipedia.org/wiki/Agent_(AI)',
    },
    { kind: 'text', text: ').' },
  ]);
  assert.deepEqual(splitTextWithLinks('不要点 javascript:alert(1)'), [
    { kind: 'text', text: '不要点 javascript:alert(1)' },
  ]);
});

test('formatOutlineTitle cleans bare URLs using first H2 heading or hostname', () => {
  assert.equal(
    formatOutlineTitle(
      'https://mp.weixin.qq.com/s/3tlThXChTVhmriC3_-S7MA',
      ['五个基础组件', '实现细节'],
      '消息',
    ),
    '五个基础组件 · mp.weixin.qq.com',
  );
  assert.equal(
    formatOutlineTitle('https://www.anthropic.com/research/always-on', [], '消息'),
    'anthropic.com',
  );
  assert.equal(
    formatOutlineTitle('帮我总结一下这篇', ['五个基础组件'], '消息'),
    '帮我总结一下这篇',
  );
  assert.equal(formatOutlineTitle('   ', [], '消息'), '消息');
});

test('isLongInlineCode keeps short tokens highlighted and drops heavy pill fill on long CLI commands', () => {
  assert.equal(isLongInlineCode('0217426'), false);
  assert.equal(isLongInlineCode('report-modal.tsx'), false);
  assert.equal(isLongInlineCode('pnpm exec prettier --check'), true);
  assert.equal(
    isLongInlineCode(
      'pnpm --filter @quokka/plugin-github typecheck && pnpm --filter @quokka/daemon typecheck',
    ),
    true,
  );
  assert.equal(
    isLongInlineCode(
      'fix(github): differentiate notification poll error messages by failure cause',
    ),
    true,
  );
});

test('computeTableColumnWidths keeps short index columns compact on narrow phone screens', () => {
  const [jobs] = lexMarkdown(
    [
      '| # | 公司 | 岗位名 | 备注 |',
      '| --- | --- | --- | --- |',
      '| 1 | Shopee（Sea） | Expert/Senior Expert Software Engineer - Agent Harness（5-7年） | 强匹配 |',
      '| 2 | Manus AI | Agent Harness Engineer（3-5年） | 强匹配 |',
    ].join('\n'),
  ) as [Tokens.Table];
  const widths = computeTableColumnWidths(jobs, {
    containerWidth: 356,
    fontSize: 13,
    cellHorizontalPadding: 12,
    flushOuterEdges: true,
  });
  assert.equal(widths.length, 4);
  assert.ok(widths[0]! <= 28, `expected compact '#' column <= 28, got ${widths[0]}`);
  assert.ok(widths[1]! <= 120, `expected company column <= 120, got ${widths[1]}`);
  assert.ok(widths[2]! >= 140, `expected role column >= 140, got ${widths[2]}`);
});
