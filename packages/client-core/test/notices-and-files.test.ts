import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { NeedsYouItem, Routine, Task } from '@quokka/protocol';
import { t } from '@quokka/strings';
import {
  buildTaskSessionStream,
  finishedRoutineLabel,
  isFinishedRoutine,
  isNoticeItem,
  onChatJump,
  repositoryLabel,
  requestChatJump,
  suggestedAction,
  takeChatJump,
  taskOutputFiles,
  workspaceFileForLink,
} from '../src/index.ts';

const NOW = Date.parse('2026-12-12T10:00:00Z');
const item = (overrides: Partial<NeedsYouItem>): NeedsYouItem => ({
  id: 'routine:1',
  kind: 'event',
  title: '喝水',
  why: '',
  createdAt: '2026-12-12T09:00:00Z',
  source: 'routine',
  ...overrides,
});
const routine = (overrides: Partial<Routine>): Routine => ({
  id: '1',
  title: '喝水',
  kind: 'reminder',
  schedule: { type: 'once', at: '2026-12-12T09:00:00Z' },
  when: '',
  text: '喝水',
  enabled: false,
  confirmed: true,
  createdAt: '2026-12-12T08:00:00Z',
  ...overrides,
});

test('a reminder is acknowledged, not decided; confirming the brief time stays a decision', () => {
  assert.equal(suggestedAction(item({}), undefined, undefined, true), 'acknowledge');
  assert.equal(isNoticeItem(item({ id: 'routine:confirm-brief' })), false);
  assert.equal(isNoticeItem(item({ id: 'github:1', source: 'github' })), false);
});

test('a one-off is over once its time has passed, however it was left', () => {
  assert.equal(isFinishedRoutine(routine({}), NOW), true);
  // Switched back on by an older version: on, with no next run.
  assert.equal(isFinishedRoutine(routine({ enabled: true }), NOW), true);
  assert.equal(
    isFinishedRoutine(routine({ enabled: true, nextRunAt: '2026-12-12T09:00:00Z' }), NOW),
    false,
    'due, about to run',
  );
  assert.equal(isFinishedRoutine(routine({ running: true }), NOW), false);
  assert.equal(
    isFinishedRoutine(routine({ schedule: { type: 'once', at: '2026-12-13T09:00:00Z' } }), NOW),
    false,
    'paused before its time',
  );
  assert.equal(
    isFinishedRoutine(routine({ schedule: { type: 'every', minutes: 60 } }), NOW),
    false,
  );
  const ran = { lastRunAt: '2026-12-12T09:00:00Z' };
  assert.equal(
    finishedRoutineLabel(routine({ ...ran, lastStatus: 'done' })),
    t('routines.finished.reminded'),
  );
  assert.equal(
    finishedRoutineLabel(routine({ ...ran, lastStatus: 'missed' })),
    t('routines.finished.missed'),
  );
  assert.equal(finishedRoutineLabel(routine({})), t('routines.finished.passed'));
});

test('workspaceFileForLink opens only files the page lists', () => {
  const paths = ['report.md', 'out/report.md', '图表.png'];
  assert.equal(workspaceFileForLink('report.md', paths), 'report.md');
  assert.equal(workspaceFileForLink('./report.md:12', paths), 'report.md');
  assert.equal(workspaceFileForLink('file:///ws/out/report.md', paths), 'out/report.md');
  assert.equal(workspaceFileForLink('/ws/%E5%9B%BE%E8%A1%A8.png', paths), '图表.png');
  assert.equal(workspaceFileForLink('file:///etc/passwd', paths), undefined);
  assert.equal(workspaceFileForLink('https://example.com/report.md', paths), undefined);
  assert.equal(workspaceFileForLink('//example.com/report.md', paths), undefined);
});

test('taskOutputFiles lists files only while the workspace that holds them is there', () => {
  const files = [{ path: 'report.md', size: 1 }];
  const resultSummary = { outputFilesCount: 1 };
  assert.equal(taskOutputFiles({ resultSummary }, files).length, 1);
  assert.equal(taskOutputFiles({ resultSummary, workspaceState: 'cleaned' }, files).length, 0);
  assert.equal(taskOutputFiles({}, files).length, 0);
});

test('a local folder is named in words, a repository as it is', () => {
  assert.equal(repositoryLabel('mount:quokka'), t('mounts.where', { alias: 'quokka' }));
  assert.equal(repositoryLabel('acme/web'), 'acme/web');
});

test('a search result asks the conversation for its message once, mounted or not', () => {
  requestChatJump(7);
  assert.equal(takeChatJump(), 7);
  assert.equal(takeChatJump(), undefined);
  let heard = 0;
  const stop = onChatJump(() => (heard += 1));
  requestChatJump(8);
  stop();
  requestChatJump(9);
  assert.equal(heard, 1);
  assert.equal(takeChatJump(), 9);
});

test('a failure is said once: the stream leaves it to the recovery card', () => {
  const task: Task = {
    id: 't',
    title: 't',
    goal: 'g',
    status: 'failed',
    runtime: 'agy',
    error: '没做成',
    createdAt: '2026-12-12T08:00:00Z',
    updatedAt: '2026-12-12T08:01:00Z',
  };
  const turns = [{ num: 1, at: task.createdAt, prompt: 'g', reply: '没做成' }];
  const blocks = (over: Partial<Task>) =>
    buildTaskSessionStream({ task: { ...task, ...over }, turns, steps: [] }).turns[0]!.blocks;
  assert.equal(blocks({}).length, 0);
  assert.equal(blocks({ error: '别的原因' }).length, 1);
});

test('a link with a query, a fragment or a long run of # still names its file', () => {
  const paths = ['report.md'];
  assert.equal(workspaceFileForLink('report.md#part?x=1', paths), 'report.md');
  assert.equal(workspaceFileForLink('report.md?x=1#part', paths), 'report.md');
  assert.equal(workspaceFileForLink(`${'#'.repeat(100_000)}\n`, paths), undefined);
});
