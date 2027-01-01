import assert from 'node:assert/strict';
import { before, describe, test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Task } from '@quokka/protocol';
import { loadWebModule } from './ssr-loader.ts';

type MarkdownModule = typeof import('../src/components/markdown.tsx');
type ContextModule = typeof import('../src/components/markdown-context.tsx');
type TaskCardModule = typeof import('../src/components/task-result-card.tsx');

describe('web conversation images and mermaid rendering', () => {
  let Markdown: MarkdownModule['Markdown'];
  let MarkdownMediaProvider: ContextModule['MarkdownMediaProvider'];
  let TaskResultCard: TaskCardModule['TaskResultCard'];

  before(async () => {
    const [mdMod, ctxMod, cardMod] = await Promise.all([
      loadWebModule<MarkdownModule>('src/components/markdown.tsx'),
      loadWebModule<ContextModule>('src/components/markdown-context.tsx'),
      loadWebModule<TaskCardModule>('src/components/task-result-card.tsx'),
    ]);
    Markdown = mdMod.Markdown;
    MarkdownMediaProvider = ctxMod.MarkdownMediaProvider;
    TaskResultCard = cardMod.TaskResultCard;
  });

  test('Markdown renders allowed task/https images, quiet unavailable chips for blocked sources, and Mermaid SVGs', () => {
    const md = [
      '![营收图](/api/tasks/task-1/image?path=plots%2Frev.png)',
      '',
      '![本机图](/Users/alice/secret.png)',
      '',
      '```mermaid',
      'flowchart LR',
      '  A[开始] --> B[生成图表]',
      '```',
    ].join('\n');

    const html = renderToStaticMarkup(
      React.createElement(
        MarkdownMediaProvider,
        { value: { onPreviewImage: () => {} } },
        React.createElement(Markdown, { reading: true, children: md }),
      ),
    );

    assert.match(html, /\/api\/tasks\/task-1\/image\?path=plots%2Frev\.png/);
    assert.match(html, /图片无法显示：本机图/);
    assert.match(html, /data-mermaid=""/);
    assert.match(html, /<svg/);
    assert.match(html, /开始/);
    assert.match(html, /生成图表/);
    assert.match(html, /图表/);
    assert.match(html, /源码/);
  });

  test('TaskResultCard displays task outputImages thumbnail gallery inside Conversation', () => {
    const task: Task = {
      id: 'task-42',
      title: '生成月度图表',
      goal: '汇总数据并输出图表',
      status: 'done',
      runtime: 'claude',
      createdAt: '2027-01-01T00:00:00.000Z',
      updatedAt: '2027-01-01T00:02:00.000Z',
      summary: '已完成图表绘制',
      outputImages: [
        {
          path: 'plots/revenue.png',
          mimeType: 'image/png',
          bytes: 4096,
          width: 800,
          height: 450,
        },
      ],
    };

    const html = renderToStaticMarkup(
      React.createElement(
        MarkdownMediaProvider,
        { value: { onPreviewImage: () => {} } },
        React.createElement(TaskResultCard, {
          task,
          now: Date.parse('2027-01-01T00:03:00.000Z'),
        }),
      ),
    );

    assert.match(html, /生成的图片/);
    assert.match(html, /\/api\/tasks\/task-42\/image\?path=plots%2Frevenue\.png/);
    assert.match(html, /aspect-ratio:800 \/ 450/);
  });
});
