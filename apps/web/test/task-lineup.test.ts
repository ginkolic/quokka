// Several agents on one task (DESIGN 4): the lineup, folding a finished part, handing over.
import type { Task } from '@quokka/protocol';
import { t } from '@quokka/strings';
import assert from 'node:assert/strict';
import { before, describe, test } from 'node:test';
import { createElement, createRef } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { loadWebModule } from './ssr-loader.ts';

type LineupModule = typeof import('../src/components/task-lineup.tsx');
type NextCardModule = typeof import('../src/components/task-next-card.tsx');
type ResultCardModule = typeof import('../src/components/task-result-card.tsx');

const waitingTask: Task = {
  id: 'task-lineup-1',
  title: '登录改版',
  goal: '让 claude 起草方案，先给我看，再交给 codex 实现',
  status: 'waiting',
  runtime: 'claude',
  workspaceState: 'active',
  createdAt: '2026-12-06T08:00:00Z',
  updatedAt: '2026-12-06T08:15:00Z',
  assignments: [
    {
      title: '起草方案',
      instruction: '写方案。',
      runtime: 'claude',
      pauseAfter: true,
      state: 'current',
    },
    { title: '实现', instruction: '按方案实现。', runtime: 'codex', state: 'pending' },
  ],
  closure: {
    stage: 'pending-next',
    headline: '起草方案做完了，等你看过',
    nextActions: [],
    updatedAt: '2026-12-06T08:15:00Z',
  },
};

describe('several agents on one task', () => {
  let lineup: LineupModule;
  let nextCard: NextCardModule;
  let resultCard: ResultCardModule;

  before(async () => {
    lineup = await loadWebModule<LineupModule>('/src/components/task-lineup.tsx');
    nextCard = await loadWebModule<NextCardModule>('/src/components/task-next-card.tsx');
    resultCard = await loadWebModule<ResultCardModule>('/src/components/task-result-card.tsx');
  });

  test('the lineup marks the current agent and says each state to screen readers', () => {
    const html = renderToStaticMarkup(createElement(lineup.TaskLineup, { task: waitingTask }));
    assert.match(html, /font-semibold text-text-primary">claude</);
    assert.match(html, /text-text-muted">codex</);
    assert.ok(html.includes('claude，起草方案，当前；codex，实现，还没开始'));
  });

  test('a waiting handover is not offered as a choice at the end of the task', () => {
    assert.equal(
      renderToStaticMarkup(createElement(nextCard.TaskNextCard, { task: waitingTask })),
      '',
    );
  });

  test('the conversation card opens the task page and has no button of its own', () => {
    const html = renderToStaticMarkup(
      createElement(resultCard.TaskResultCard, {
        task: waitingTask,
        now: Date.parse('2026-12-06T08:20:00Z'),
        resultKey: 'k',
      }),
    );
    assert.ok(html.includes('起草方案做完了，等你看过'));
    assert.ok(html.includes('/tasks/task-lineup-1'));
    assert.ok(!html.includes('<button'));
    assert.ok(!html.includes(t('task.closure.settle')));
  });

  test('the handover button says when the draft goes along', () => {
    const row = (withNote: boolean) =>
      renderToStaticMarkup(
        createElement(lineup.HandoverRow, {
          headline: '起草方案做完了，等你看过',
          runtime: 'codex',
          withNote,
          busy: false,
          disabled: false,
          onHandOver: () => {},
        }),
      );
    assert.ok(row(false).includes('>交给 codex<'));
    assert.ok(row(true).includes('>附上这句，交给 codex<'));
  });

  test('a part that is over opens as one row; the part at work is captioned and open', () => {
    const part = waitingTask.assignments![0]!;
    const section = (finished?: string, completed = true) =>
      renderToStaticMarkup(
        createElement(lineup.AssignmentSection<number>, {
          group: {
            key: '0-1',
            idx: 0,
            turns: [1],
            part,
            caption: 'claude 起草方案 · 14:06',
            ...(finished ? { finished, completed } : {}),
          },
          divided: false,
          scrollRef: createRef<HTMLElement>(),
          children: '方案全文',
        }),
      );
    const over = section('claude 起草方案 · 用时 4 分钟');
    assert.ok(over.includes('aria-expanded="false"'));
    assert.ok(over.includes('用时 4 分钟'));
    assert.ok(over.includes(t('task.status.done')));
    // An agent that was replaced halfway did not finish the part.
    assert.ok(!section('codex 实现', false).includes(t('task.status.done')));
    const atWork = section();
    assert.ok(!atWork.includes('aria-expanded'));
    assert.ok(atWork.includes('claude 起草方案 · 14:06'));
  });
});
