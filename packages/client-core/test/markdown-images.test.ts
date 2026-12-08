import assert from 'node:assert/strict';
import test from 'node:test';
import { groupConversation } from '../src/derived.ts';
import {
  extractMarkdownImageTargets,
  normalizeWorkspaceImagePath,
  resolveMarkdownImageUrl,
} from '../src/markdown-images.ts';

test('resolveMarkdownImageUrl allows https external images and blocks unsafe schemes', () => {
  assert.deepEqual(resolveMarkdownImageUrl('https://example.com/pic.png?w=600'), {
    url: 'https://example.com/pic.png?w=600',
    external: true,
  });
  assert.equal(resolveMarkdownImageUrl('http://example.com/pic.png'), undefined);
  assert.equal(resolveMarkdownImageUrl('javascript:alert(1)'), undefined);
  assert.equal(resolveMarkdownImageUrl('data:image/png;base64,AAAA'), undefined);
  assert.equal(resolveMarkdownImageUrl('file:///etc/passwd'), undefined);
  assert.equal(resolveMarkdownImageUrl('blob:https://example.com/123'), undefined);
  assert.equal(resolveMarkdownImageUrl('//example.com/pic.png'), undefined);
  assert.equal(resolveMarkdownImageUrl(''), undefined);
});

test('resolveMarkdownImageUrl resolves first-party attachment and task image routes', () => {
  assert.deepEqual(
    resolveMarkdownImageUrl('/api/assistant/attachments/att-123', {
      base: 'https://host.local/api',
    }),
    {
      url: 'https://host.local/api/assistant/attachments/att-123',
      external: false,
      attachmentId: 'att-123',
    },
  );
  assert.deepEqual(resolveMarkdownImageUrl('/assistant/attachments/att-123'), {
    url: '/api/assistant/attachments/att-123',
    external: false,
    attachmentId: 'att-123',
  });
  assert.deepEqual(
    resolveMarkdownImageUrl('/api/tasks/t-1/image?path=charts%2Frev.png', {
      base: 'https://host.local/api',
    }),
    {
      url: 'https://host.local/api/tasks/t-1/image?path=charts%2Frev.png',
      external: false,
      workspacePath: 'charts/rev.png',
    },
  );
  assert.equal(resolveMarkdownImageUrl('/api/tasks/t-1/image?path=..%2Fsecret.png'), undefined);
  assert.equal(resolveMarkdownImageUrl('/api/tasks/t-1/image?path=icon.svg'), undefined);
});

test('resolveMarkdownImageUrl resolves safe workspace-relative raster images when taskId is set', () => {
  assert.deepEqual(resolveMarkdownImageUrl('./out/chart.png', { taskId: 'task-9' }), {
    url: '/api/tasks/task-9/image?path=out%2Fchart.png',
    external: false,
    workspacePath: 'out/chart.png',
  });
  assert.deepEqual(
    resolveMarkdownImageUrl('screenshots/mobile%20view.webp', {
      taskId: 'task-9',
      base: 'https://remote.example/api',
    }),
    {
      url: 'https://remote.example/api/tasks/task-9/image?path=screenshots%2Fmobile%20view.webp',
      external: false,
      workspacePath: 'screenshots/mobile view.webp',
    },
  );
  // Disallowed without taskId
  assert.equal(resolveMarkdownImageUrl('out/chart.png'), undefined);
  // Disallowed traversal, hidden internals, absolute paths, and non-raster types
  assert.equal(resolveMarkdownImageUrl('../escape.png', { taskId: 'task-9' }), undefined);
  assert.equal(
    resolveMarkdownImageUrl('.quokka/attachments/image-1.png', { taskId: 'task-9' }),
    undefined,
  );
  assert.equal(resolveMarkdownImageUrl('.git/logo.png', { taskId: 'task-9' }), undefined);
  assert.equal(resolveMarkdownImageUrl('/abs/chart.png', { taskId: 'task-9' }), undefined);
  assert.equal(resolveMarkdownImageUrl('C:\\temp\\chart.png', { taskId: 'task-9' }), undefined);
  assert.equal(resolveMarkdownImageUrl('diagram.svg', { taskId: 'task-9' }), undefined);
  assert.equal(resolveMarkdownImageUrl('report.html', { taskId: 'task-9' }), undefined);
});

test('normalizeWorkspaceImagePath strips dot prefixes and rejects invalid paths', () => {
  assert.equal(normalizeWorkspaceImagePath('./a/./b.jpg?v=1#top'), 'a/b.jpg');
  assert.equal(normalizeWorkspaceImagePath('a\\b\\c.GIF'), 'a/b/c.GIF');
  assert.equal(normalizeWorkspaceImagePath('a/../b.png'), undefined);
  assert.equal(normalizeWorkspaceImagePath('.git/a.png'), undefined);
  assert.equal(normalizeWorkspaceImagePath('.quokka/a.png'), undefined);
  assert.equal(normalizeWorkspaceImagePath('noext'), undefined);
});

test('extractMarkdownImageTargets finds workspace paths and attachment ids outside code blocks', () => {
  const md = [
    'Here is the chart:',
    '![Revenue](./charts/rev.png "Q4")',
    '![Attachment](/api/assistant/attachments/att-42)',
    '![TaskRoute](/api/tasks/t-1/image?path=plots%2Fbar.webp)',
    '![External](https://example.com/photo.jpg)',
    'Inline code `![ignored](ignored.png)` should not match.',
    '```md',
    '![fenced](fenced.png)',
    '```',
    '![Spaced](<out/my plot.jpeg>)',
  ].join('\n');
  const targets = extractMarkdownImageTargets(md);
  assert.deepEqual([...targets.workspacePaths].sort(), [
    'charts/rev.png',
    'out/my plot.jpeg',
    'plots/bar.webp',
  ]);
  assert.deepEqual([...targets.attachmentIds], ['att-42']);
});

test('groupConversation merges and deduplicates assistant attachments across multi-step tool turns', () => {
  const imgA = {
    id: 'att-1',
    kind: 'image' as const,
    mimeType: 'image/png',
    bytes: 120,
    filename: 'a.png',
  };
  const imgB = {
    id: 'att-2',
    kind: 'image' as const,
    mimeType: 'image/png',
    bytes: 240,
    filename: 'b.png',
  };
  const grouped = groupConversation([
    {
      id: 1,
      at: '2026-01-01T00:00:00.000Z',
      role: 'assistant',
      text: '',
      activity: [{ tool: 'read_task_file', label: '读取文件', status: 'done' }],
      attachments: [imgA],
    },
    {
      id: 2,
      at: '2026-01-01T00:00:02.000Z',
      role: 'assistant',
      text: '图表如下。',
      attachments: [imgA, imgB],
    },
  ]);
  assert.equal(grouped.entries.length, 1);
  const entry = grouped.entries[0]!;
  assert.equal(entry.kind, 'assistant');
  if (entry.kind === 'assistant') {
    assert.deepEqual(
      entry.attachments?.map((a) => a.id),
      ['att-1', 'att-2'],
    );
  }
});
