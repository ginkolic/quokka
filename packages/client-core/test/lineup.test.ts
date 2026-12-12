// Several agents on one task: the lineup, whose output is whose, and the handover that waits.
import type { Task, TaskAssignmentState, TaskTurn } from '@quokka/protocol';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  agentTurnHeadings,
  assignmentGroups,
  composerPlaceholder,
  formatHandoffWorker,
  isAssignmentPrompt,
  otherRuntime,
  pendingHandover,
  taskLineup,
  taskRounds,
  buildTaskSessionStream,
  worksTogether,
} from '../src/index.ts';

const NOW = new Date(2026, 11, 2, 15, 0).getTime();
const at = (hour: number, minute: number) => new Date(2026, 11, 2, hour, minute).toISOString();

const parts = (
  first: TaskAssignmentState['state'],
  second: TaskAssignmentState['state'],
): TaskAssignmentState[] => [
  { title: '起草方案', instruction: '写方案。', runtime: 'claude', pauseAfter: true, state: first },
  { title: '实现', instruction: '按方案实现。', runtime: 'codex', state: second },
];

const closure = (stage: 'pending-next' | 'settled'): NonNullable<Task['closure']> => ({
  stage,
  headline: '起草方案做完了，等你看过',
  nextActions: [],
  updatedAt: at(14, 5),
});

const entry = (turn: Partial<TaskTurn> & { num: number }) => ({
  turn: { at: at(14, 0), prompt: 'x', ...turn } as TaskTurn,
});

test('one agent has no lineup, no caption and no fold', () => {
  assert.equal(taskLineup({}), undefined);
  const [group, ...rest] = assignmentGroups({}, [entry({ num: 1 }), entry({ num: 2 })], NOW);
  assert.equal(rest.length, 0);
  assert.equal(group?.turns.length, 2);
  assert.equal(group?.caption, undefined);
  assert.equal(group?.finished, undefined);
});

test('the lineup says who works now in words too', () => {
  const lineup = taskLineup({ assignments: parts('done', 'current') });
  assert.deepEqual(
    lineup?.map((item) => item.label),
    ['claude，起草方案，已完成', 'codex，实现，当前'],
  );
});

test('only a task that waits with work left can be handed over', () => {
  const waiting = {
    status: 'waiting' as const,
    closure: closure('pending-next'),
    assignments: parts('current', 'pending'),
  };
  assert.equal(pendingHandover(waiting)?.from.runtime, 'claude');
  assert.equal(pendingHandover(waiting)?.to.runtime, 'codex');
  // The last agent is done: what comes next is a real choice, not a handover.
  assert.equal(pendingHandover({ ...waiting, assignments: parts('done', 'current') }), undefined);
  // Waiting for an approval in the middle of the first part.
  assert.equal(
    pendingHandover({ status: 'waiting', assignments: parts('current', 'pending') }),
    undefined,
  );
  assert.equal(pendingHandover({ ...waiting, status: 'stopped' }), undefined);
});

test('turns are grouped by agent; a part folds once a later one has started', () => {
  const task = { assignments: parts('done', 'current') };
  const groups = assignmentGroups(
    task,
    [
      entry({ num: 1, assignment: 0, at: at(14, 0), finishedAt: at(14, 3) }),
      entry({ num: 2, assignment: 0, at: at(14, 4), finishedAt: at(14, 5) }),
      entry({ num: 3, assignment: 1, at: at(14, 6), prompt: '按方案实现。' }),
      // Shown before the daemon answered.
      entry({ num: 4 }),
    ],
    NOW,
  );
  assert.deepEqual(
    groups.map((group) => group.turns.map(({ turn }) => turn.num)),
    [
      [1, 2],
      [3, 4],
    ],
  );
  assert.equal(groups[0]?.finished, 'claude 起草方案 · 用时 4 分钟');
  assert.equal(groups[1]?.caption, 'codex 实现 · 14:06');
  assert.equal(groups[1]?.finished, undefined);
});

test('the caption names the agent that did the work, not the one planned', () => {
  const groups = assignmentGroups(
    { assignments: parts('done', 'current') },
    [entry({ num: 1, assignment: 0 }), entry({ num: 2, assignment: 1, runtime: 'pi' })],
    NOW,
  );
  assert.match(groups[1]?.caption ?? '', /^pi 实现/);
});

test('a part that changed hands is captioned for each agent, and only the last one counts as done', () => {
  const turns = [
    entry({ num: 1, assignment: 0, runtime: 'claude' }),
    entry({ num: 2, assignment: 0, runtime: 'codex' }),
    // Shown before the daemon answered: still the same agent.
    entry({ num: 3 }),
  ];
  const still = assignmentGroups({ assignments: parts('current', 'pending') }, turns, NOW);
  assert.deepEqual(
    still.map((group) => [group.caption?.split(' ')[0], group.turns.length, group.finished]),
    [
      ['claude', 1, undefined],
      ['codex', 2, undefined],
    ],
  );
  const after = assignmentGroups(
    { assignments: parts('done', 'current') },
    [...turns, entry({ num: 4, assignment: 1, runtime: 'codex' })],
    NOW,
  );
  assert.deepEqual(
    after.map((group) => group.completed),
    [false, true, undefined],
  );
  assert.equal(new Set(after.map((group) => group.key)).size, 3);
});

test('what Quokka told the next agent is not shown as words of the person', () => {
  const task = { assignments: parts('done', 'current') };
  const turn = (over: Partial<TaskTurn>) => entry({ num: 2, assignment: 1, ...over }).turn;
  assert.equal(isAssignmentPrompt(task, turn({ prompt: '按方案实现。' })), true);
  assert.equal(isAssignmentPrompt(task, turn({ prompt: '按钮放右边' })), false);
  assert.equal(isAssignmentPrompt(task, turn({ num: 1, assignment: 0 })), false);
});

test('after a failure, an agent already on the task is offered first', () => {
  const task = { runtime: 'codex', assignments: parts('done', 'current') };
  assert.equal(otherRuntime(task, ['agy', 'codex', 'claude']), 'claude');
  assert.equal(otherRuntime(task, ['agy', 'codex']), 'agy');
  assert.equal(otherRuntime({ runtime: 'codex' }, ['codex']), undefined);
});

test('the composer names the agent that hears the person', () => {
  const task = { status: 'running' as const, repository: 'acme/web' };
  assert.equal(
    composerPlaceholder({ ...task, assignments: parts('done', 'current') }),
    '告诉 codex',
  );
  assert.equal(
    composerPlaceholder({ ...task, assignments: parts('current', 'pending') }),
    '告诉 claude',
  );
});

test('the start card names each agent, its part and where the person looks', () => {
  assert.equal(
    formatHandoffWorker({
      approvalId: 'a',
      title: '登录改版',
      runtime: 'claude',
      goal: '登录改版',
      state: 'waiting',
      createdAt: at(14, 0),
      assignments: parts('current', 'pending'),
    } as never),
    'claude 起草方案（做完先给你看） › codex 实现',
  );
});

test('adding an agent to a task keeps the part that is on the page', () => {
  const before = assignmentGroups({}, [entry({ num: 1 }), entry({ num: 2 })], NOW);
  // The task changes first; its turns are read again a moment later.
  const added = { assignments: parts('done', 'current') };
  const during = assignmentGroups(added, [entry({ num: 1 }), entry({ num: 2 })], NOW);
  const after = assignmentGroups(
    added,
    [
      entry({ num: 1, assignment: 0 }),
      entry({ num: 2, assignment: 0 }),
      entry({ num: 3, assignment: 1 }),
    ],
    NOW,
  );
  assert.equal(during[0]!.key, before[0]!.key);
  assert.equal(after[0]!.key, before[0]!.key);
  assert.equal(after.length, 2);
});

const three = (
  ...states: [
    TaskAssignmentState['state'],
    TaskAssignmentState['state'],
    TaskAssignmentState['state'],
  ]
): TaskAssignmentState[] => [
  { title: '方案甲', instruction: '甲。', runtime: 'claude', state: states[0] },
  { title: '方案乙', instruction: '乙。', runtime: 'codex', together: true, state: states[1] },
  { title: '实现', instruction: '做。', runtime: 'pi', state: states[2] },
];

test('agents that work at the same time stand side by side, and hear nothing one by one', () => {
  const task = { status: 'running' as const, assignments: three('current', 'current', 'pending') };
  assert.equal(
    taskLineup(task)!
      .map((item) => item.separator + item.runtime)
      .join(''),
    'claude、codex › pi',
  );
  assert.equal(worksTogether(task), true);
  // What is said now goes to the agent after them, unless the person looks at their work first.
  assert.equal(composerPlaceholder(task), '告诉 pi');
  const looks = { ...task, assignments: task.assignments.map((p) => ({ ...p })) };
  looks.assignments[1]!.pauseAfter = true;
  assert.equal(composerPlaceholder(looks), '告诉 codex');
  const next = { status: 'running' as const, assignments: three('done', 'done', 'current') };
  assert.equal(worksTogether(next), false);
  assert.equal(composerPlaceholder(next), '告诉 pi');
});

test('both agents are live at once and neither folds until the one after them starts', () => {
  const turns = [
    { num: 1, at: at(14, 0), prompt: '做登录', runtime: 'claude', assignment: 0 },
    { num: 2, at: at(14, 0), prompt: '乙。', runtime: 'codex', assignment: 1 },
  ];
  const task = {
    id: 't',
    title: '登录',
    goal: '做登录',
    status: 'running',
    runtime: 'codex',
    createdAt: at(14, 0),
    updatedAt: at(14, 0),
    assignments: three('current', 'current', 'pending'),
  } as Task;
  const draft = (turn: number) => ({
    taskId: 't',
    turn,
    itemId: `${turn}:a`,
    kind: 'text' as const,
    text: `第 ${turn} 个`,
  });
  const stream = buildTaskSessionStream({
    task,
    turns,
    steps: [],
    drafts: { a: draft(1), b: draft(2) },
  });
  assert.deepEqual(
    stream.turns.map((turn) => [turn.isInFlight, turn.blocks.length]),
    [
      [true, 1],
      [true, 1],
    ],
  );
  assert.deepEqual(
    assignmentGroups(task, stream.turns, NOW).map((group) => group.finished),
    [undefined, undefined],
  );
  // The first is done and the second still works.
  const half = buildTaskSessionStream({
    task: { ...task, assignments: three('done', 'current', 'pending') },
    turns: [{ ...turns[0]!, reply: '甲', finishedAt: at(14, 2) }, turns[1]!],
    steps: [],
  });
  assert.deepEqual(
    half.turns.map((turn) => turn.isInFlight),
    [false, true],
  );
  const after = assignmentGroups(
    { assignments: three('done', 'done', 'current') },
    [...turns, { num: 3, at: at(14, 5), prompt: '做。', runtime: 'pi', assignment: 2 }].map(
      (turn) => ({ turn }),
    ),
    NOW,
  );
  assert.deepEqual(
    after.map((group) => group.completed),
    [true, true, undefined],
  );
});

test('a handover to two agents names both', () => {
  const parts3 = three('current', 'pending', 'pending').map((part, idx) => ({
    ...part,
    together: idx === 2,
  }));
  const waiting = pendingHandover({
    status: 'waiting',
    closure: closure('pending-next'),
    assignments: parts3,
  });
  assert.equal(waiting?.toRuntimes, 'codex、pi');
});

test('agents that started at the same time share a round, and their steps go by name', () => {
  assert.equal(taskRounds({}), 1);
  assert.equal(taskRounds({ turnCount: 3 }), 3);
  assert.equal(taskRounds({ turnCount: 2, roundCount: 1 }), 1);

  const turns = [
    entry({ num: 1, runtime: 'claude', assignment: 0 }).turn,
    entry({ num: 2, runtime: 'codex', assignment: 1 }).turn,
  ];
  const [first, second] = parts('current', 'current');
  const task = { assignments: [first!, { ...second!, together: true }] };
  assert.deepEqual(
    [...agentTurnHeadings(task, turns, NOW)!],
    [
      [1, 'claude 起草方案 · 14:00'],
      [2, 'codex 实现 · 14:00'],
    ],
  );
  assert.equal(agentTurnHeadings({}, turns, NOW), undefined);
});
