import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Approval, ChatMessage, Routine, Task } from '@quokka/protocol';
import {
  activeSheetPlace,
  cycleThreadTarget,
  detectMobileEvent,
  filterMobileSheetSearch,
  mobileNavBadgeCount,
  orbIndicator,
  parseHomePageParam,
  resolveQuokkaHeaderState,
  selectRecentTasks,
  SHEET_PLACES,
} from '../src/lib/mobile-events.ts';

function makeTask(id: string, status: Task['status'], updatedAt: string, title?: string): Task {
  return {
    id,
    title: title ?? `Task ${id}`,
    goal: `Goal ${id}`,
    status,
    runtime: 'codex',
    createdAt: updatedAt,
    updatedAt,
  };
}

function makeApproval(id: string, taskId: string, what: string): Approval {
  return {
    id,
    taskId,
    what,
    where: 'repo',
    preview: 'git push origin fix-ci',
    why: 'crosses boundary',
    effect: 'external-write',
    reversible: true,
    confirmFloor: false,
    answers: ['once', 'deny'],
    runtime: 'codex',
    state: 'waiting',
    createdAt: '2026-11-29T10:00:00Z',
  };
}

test('parseHomePageParam keeps only Needs you; old task-list links stay in Conversation', () => {
  assert.equal(parseHomePageParam('today'), 'today');
  assert.equal(parseHomePageParam('tasks'), undefined);
  assert.equal(parseHomePageParam('assistant'), undefined);
});

test('phone home lands directly in Conversation with LivingQuokkaHeader and 1:1 Right-Push MobileLeftDesk', () => {
  const indexSource = readFileSync(
    fileURLToPath(new URL('../app/(tabs)/index.tsx', import.meta.url)),
    'utf8',
  );
  assert.match(indexSource, /<LivingQuokkaHeader\b/);
  assert.match(indexSource, /<MobileLeftDesk\b/);
  assert.match(indexSource, /<AssistantPane\b/);
  assert.doesNotMatch(indexSource, /<NavOrb\b/);
  assert.match(indexSource, /Gesture\.Pan\(\)/);
  assert.match(indexSource, /overlay\.scrim/);
});

test('LivingQuokkaHeader resolves live states, MobileLeftDesk keeps single Settings footer, and search filters real data', () => {
  assert.deepEqual(SHEET_PLACES, ['today', 'chat', 'tasks', 'routines', 'settings']);
  assert.equal(mobileNavBadgeCount('today', 3), 3);
  assert.equal(mobileNavBadgeCount('today', 0), 0);
  for (const place of ['chat', 'tasks', 'routines', 'settings'] as const) {
    assert.equal(mobileNavBadgeCount(place, 3), 0);
  }

  assert.equal(activeSheetPlace({ pathname: '/', activePage: 'chat' }), 'chat');
  assert.equal(activeSheetPlace({ pathname: '/chat', activePage: 'chat' }), 'chat');
  assert.equal(activeSheetPlace({ pathname: '/routines', activePage: 'chat' }), 'routines');
  assert.equal(
    activeSheetPlace({ pathname: '/settings/approvals', activePage: 'chat' }),
    'settings',
  );
  assert.equal(
    activeSheetPlace({ pathname: '/tasks/t1', activePage: 'chat', activeTaskId: 't1' }),
    'tasks',
  );

  const running = [makeTask('t-run', 'running', '2026-12-01T08:00:00Z', '优化查询')];
  assert.equal(
    resolveQuokkaHeaderState({ connection: 'live', needsYouCount: 0, tasks: [], replying: false })
      .kind,
    'idle',
  );
  assert.equal(
    resolveQuokkaHeaderState({
      connection: 'live',
      needsYouCount: 0,
      tasks: running,
      replying: false,
    }).kind,
    'working',
  );
  assert.equal(
    resolveQuokkaHeaderState({
      connection: 'live',
      needsYouCount: 2,
      tasks: running,
      replying: false,
    }).kind,
    'needs-you',
  );
  assert.equal(
    resolveQuokkaHeaderState({
      connection: 'reconnecting',
      needsYouCount: 2,
      tasks: running,
      replying: false,
    }).kind,
    'offline',
  );

  // A new report is only worth a word at rest.
  const atRest = {
    connection: 'live',
    needsYouCount: 0,
    replying: false,
    newReport: true,
  } as const;
  assert.equal(resolveQuokkaHeaderState({ ...atRest, tasks: [] }).kind, 'new-report');
  assert.equal(resolveQuokkaHeaderState({ ...atRest, tasks: running }).kind, 'working');

  const thumbSource = readFileSync(
    fileURLToPath(new URL('../src/components/thumb-nav.tsx', import.meta.url)),
    'utf8',
  );
  assert.match(thumbSource, /LivingQuokkaHeader/);
  assert.match(thumbSource, /MobileLeftDesk/);
  assert.match(thumbSource, /useSettle\(\)/);
  assert.match(thumbSource, /router\.push\('\/settings'\)/);
  assert.doesNotMatch(thumbSource, /connection\.connected/);

  const tasks = [makeTask('t1', 'waiting', '2026-12-01T08:00:00Z', '修复 #123 的 CI 失败')];
  const messages: ChatMessage[] = [
    { id: 1, at: '2026-12-01T07:42:00Z', role: 'user', text: '向量数据库怎么选' },
    { id: 2, at: '2026-12-01T07:42:10Z', role: 'assistant', text: '先用 sqlite-vec' },
  ];
  const routines: Routine[] = [
    {
      id: 'r1',
      title: 'GitHub 趋势',
      kind: 'check',
      schedule: { type: 'daily', time: '08:30', weekdays: false },
      when: '每天 08:30',
      text: '检查趋势榜',
      enabled: true,
      confirmed: true,
      lastRunAt: '2026-12-01T08:30:00Z',
      lastStatus: 'done',
      lastResult: 'diagram-design 升了 5 位',
      createdAt: '2026-11-30T08:00:00Z',
    },
  ];
  assert.deepEqual(filterMobileSheetSearch({ tasks, routines, messages, query: '' }), []);
  const taskMatch = filterMobileSheetSearch({ tasks, routines, messages, query: '#123' });
  assert.equal(taskMatch.length, 1);
  assert.equal(taskMatch[0]?.kind, 'task');
  const chatMatch = filterMobileSheetSearch({ tasks, routines, messages, query: 'sqlite-vec' });
  assert.equal(chatMatch.length, 1);
  assert.equal(chatMatch[0]?.kind, 'chat');
  const reportMatch = filterMobileSheetSearch({
    tasks,
    routines,
    messages,
    query: 'diagram-design',
  });
  assert.equal(reportMatch.length, 1);
  assert.equal(reportMatch[0]?.kind, 'report');
});

test('selectRecentTasks orders waiting first, then running, then recent ended up to limit', () => {
  const tasks = [
    makeTask('done-old', 'done', '2026-11-29T08:00:00Z'),
    makeTask('run-1', 'running', '2026-11-29T10:00:00Z'),
    makeTask('wait-1', 'waiting', '2026-11-29T09:00:00Z'),
    makeTask('done-new', 'done', '2026-11-29T11:00:00Z'),
    makeTask('done-3', 'done', '2026-11-29T07:00:00Z'),
  ];
  assert.deepEqual(
    selectRecentTasks(tasks, 4).map((t) => t.id),
    ['wait-1', 'run-1', 'done-new', 'done-old'],
  );
  assert.deepEqual(
    selectRecentTasks(tasks, 2).map((t) => t.id),
    ['wait-1', 'run-1'],
  );
});

test('orbIndicator prioritizes needs-you over running over idle', () => {
  const running = [makeTask('t1', 'running', '2026-11-29T10:00:00Z')];
  const done = [makeTask('t2', 'done', '2026-11-29T10:00:00Z')];
  assert.equal(orbIndicator(2, running), 'needs-you');
  assert.equal(orbIndicator(1, done), 'needs-you');
  assert.equal(orbIndicator(0, running), 'running');
  assert.equal(orbIndicator(0, done), 'idle');
});

test('cycleThreadTarget cycles across Conversation and recent tasks in both directions', () => {
  const tasks = [
    makeTask('wait-1', 'waiting', '2026-11-29T10:00:00Z'),
    makeTask('run-1', 'running', '2026-11-29T09:00:00Z'),
  ];
  assert.equal(cycleThreadTarget('wait-1', tasks, 1), 'run-1');
  assert.equal(cycleThreadTarget('run-1', tasks, 1), null);
  assert.equal(cycleThreadTarget(null, tasks, 1), 'wait-1');
  assert.equal(cycleThreadTarget('wait-1', tasks, -1), null);
  assert.equal(cycleThreadTarget(null, tasks, -1), 'run-1');
});

test('detectMobileEvent announces background approvals and task completions while muting active view', () => {
  const running = makeTask('t1', 'running', '2026-11-29T10:00:00Z');
  const finished = makeTask('t1', 'done', '2026-11-29T10:01:00Z');
  const failed = makeTask('t1', 'failed', '2026-11-29T10:01:00Z');
  const approval = makeApproval('a1', 't1', 'Push fix-ci');
  const assistantApproval = makeApproval('a2', 'assistant', 'Create routine');

  // New approval while user is in Chat -> emits event
  const evApproval = detectMobileEvent({}, { a1: approval }, [running], [running], {
    screen: 'chat',
  });
  assert.equal(evApproval?.kind, 'needs-you');
  assert.equal(evApproval?.targetId, 'a1');

  // Assistant approval while user is in Chat -> muted (shown inline)
  assert.equal(
    detectMobileEvent({}, { a2: assistantApproval }, [running], [running], {
      screen: 'chat',
    }),
    undefined,
  );

  // Unwatched routine approval while user is in Chat -> NOT shown inline in chat, so emits event
  const routineApproval: Approval = {
    ...makeApproval('a-routine', 'assistant', '开始任务「巡检修复」'),
    expiresAt: '2026-11-29T10:15:00Z',
    reasonCode: 'proposal_unwatched',
  };
  const evRoutine = detectMobileEvent({}, { 'a-routine': routineApproval }, [running], [running], {
    screen: 'chat',
  });
  assert.equal(evRoutine?.kind, 'needs-you');
  assert.equal(evRoutine?.targetId, 'a-routine');

  // Assistant approval while user is on Routines/Settings -> emits event
  const evAssistantOther = detectMobileEvent({}, { a2: assistantApproval }, [running], [running], {
    screen: 'other',
  });
  assert.equal(evAssistantOther?.kind, 'needs-you');
  assert.equal(evAssistantOther?.targetId, 'a2');

  // New approval while user is already on Today or standalone Needs you screen -> muted
  assert.equal(
    detectMobileEvent({}, { a1: approval }, [running], [running], { screen: 'today' }),
    undefined,
  );
  assert.equal(
    detectMobileEvent({}, { a1: approval }, [running], [running], { screen: 'needs-you' }),
    undefined,
  );

  // New approval while user is already inside that task -> muted
  assert.equal(
    detectMobileEvent({}, { a1: approval }, [running], [running], {
      screen: 'other',
      activeTaskId: 't1',
    }),
    undefined,
  );

  // Task finishes while user is in Chat -> emits done event
  const evDone = detectMobileEvent({}, {}, [running], [finished], { screen: 'chat' });
  assert.equal(evDone?.kind, 'task-done');
  assert.equal(evDone?.targetId, 't1');

  // Task fails while user is in Needs you -> emits failed event
  const evFailed = detectMobileEvent({}, {}, [running], [failed], { screen: 'needs-you' });
  assert.equal(evFailed?.kind, 'task-failed');

  // Task finishes while user is watching that task -> muted
  assert.equal(
    detectMobileEvent({}, {}, [running], [finished], { screen: 'other', activeTaskId: 't1' }),
    undefined,
  );
});

test('mobile sheet search indexes Settings sections and home wires Android BackHandler + stack routes', () => {
  const generalMatches = filterMobileSheetSearch({
    tasks: [],
    routines: [],
    messages: [],
    query: '深色',
  });
  assert.equal(generalMatches[0]?.kind, 'settings');
  assert.equal(generalMatches[0]?.targetId, '/settings/general');

  const usageMatches = filterMobileSheetSearch({
    tasks: [],
    routines: [],
    messages: [],
    query: 'token',
  });
  assert.equal(usageMatches[0]?.kind, 'settings');
  assert.equal(usageMatches[0]?.targetId, '/settings/usage');

  const indexSource = readFileSync(
    fileURLToPath(new URL('../app/(tabs)/index.tsx', import.meta.url)),
    'utf8',
  );
  assert.match(indexSource, /BackHandler\.addEventListener\('hardwareBackPress'/);

  const layoutSource = readFileSync(
    fileURLToPath(new URL('../app/_layout.tsx', import.meta.url)),
    'utf8',
  );
  assert.match(layoutSource, /name="decision\/\[id\]"/);
  assert.match(layoutSource, /name="settings\/general"/);
});
