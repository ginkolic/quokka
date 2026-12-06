// The task page shows a worker's opening summary in full and folds the rest of a long report by
// its top-level sections (DESIGN 4: result clear, record folded).
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { splitReport } from '../src/lib/task-report.ts';

describe('splitReport', () => {
  test('splits at the shallowest heading level and keeps the summary', () => {
    const report = [
      '结论：已定位主因。',
      '',
      '---',
      '',
      '# 一、卡顿主因与证据',
      '',
      '### 1. 已验证的主因',
      '正文一',
      '',
      '# 二、修复方案',
      '正文二',
      '',
      '---',
    ].join('\n');
    const split = splitReport(report);
    assert.equal(split.intro, '结论：已定位主因。');
    assert.deepEqual(
      split.sections.map((s) => s.title),
      ['一、卡顿主因与证据', '二、修复方案'],
    );
    assert.equal(split.sections[0]!.body, '### 1. 已验证的主因\n正文一');
    assert.equal(split.sections[1]!.body, '正文二');
  });

  test('ignores headings inside fenced code', () => {
    const report = ['摘要', '## 一', '```md', '## not a heading', '```', '## 二', 'x'].join('\n');
    const split = splitReport(report);
    assert.deepEqual(
      split.sections.map((s) => s.title),
      ['一', '二'],
    );
    assert.match(split.sections[0]!.body, /not a heading/);
  });

  test('a single heading is not worth folding', () => {
    const report = '摘要\n\n## 细节\n正文';
    assert.deepEqual(splitReport(report), { intro: report, sections: [] });
  });

  test('strips inline Markdown from section titles', () => {
    const split = splitReport('## 改 `chat-window.ts`\na\n## **验证**\nb');
    assert.deepEqual(
      split.sections.map((s) => s.title),
      ['改 chat-window.ts', '验证'],
    );
    assert.equal(split.intro, '');
  });
});
