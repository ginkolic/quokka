import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  computeOrderedMarkerWidth,
  computeTableColumnWidths,
  extractH2Titles,
  inlineText,
  isSameMarkdownBlockRender,
  lexMarkdown,
  safeHref,
  splitParagraphSegments,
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
