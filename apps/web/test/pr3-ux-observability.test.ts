// PR 3 UX & Live Observability tests (DESIGN 2, 3, 4, 5):
// - Decoupled Living Quokka anchor (Working + NeedsYou coexist with one count badge only)
// - Hub waiting-task overflow visibility
// - Inline collapsible live tool & worker activity strips
// - Disambiguated diff file paths, Unified/Split diff toggle, semantic token highlighting
// - Inline worker runtime picker on waiting TaskHandoffCard
// - In-place phone approval review button & workbench pending cue bar
import assert from 'node:assert/strict';
import { before, describe, test } from 'node:test';
import type { NeedsYouState } from '@quokka/client-core';
import type { Approval, ChatActivity, NeedsYouItem, Task, TaskProposal } from '@quokka/protocol';
import { t } from '@quokka/strings';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { routeOf } from '../src/lib/router.ts';
import { loadWebModule } from './ssr-loader.ts';

type HubModule = typeof import('../src/components/quokka-hub.tsx');
type PartsModule = typeof import('../src/components/parts.tsx');
type ActivityModule = typeof import('../src/components/chat-activity.tsx');
type SessionBlocksModule = typeof import('../src/components/task-session-blocks.tsx');
type ArtifactsModule = typeof import('../src/components/task-artifacts.tsx');
type HandoffModule = typeof import('../src/components/task-handoff-card.tsx');
type TaskPageModule = typeof import('../src/pages/task.tsx');

function makeTask(id: string, overrides: Partial<Task> = {}): Task {
  return {
    id,
    title: `Task ${id}`,
    goal: `Goal ${id}`,
    status: 'running',
    runtime: 'claude',
    createdAt: '2026-12-27T08:00:00Z',
    updatedAt: '2026-12-27T08:05:00Z',
    ...overrides,
  };
}

function makeBaseState(overrides: Partial<NeedsYouState> = {}): NeedsYouState {
  return {
    items: [],
    approvals: {},
    settled: {},
    tasks: [],
    assistant: undefined,
    routines: [],
    settings: undefined,
    connection: 'live',
    ...overrides,
  };
}

describe('PR 3 UX observability and workbench upgrades', () => {
  let hubMod: HubModule;
  let partsMod: PartsModule;
  let activityMod: ActivityModule;
  let blocksMod: SessionBlocksModule;
  let artifactsMod: ArtifactsModule;
  let handoffMod: HandoffModule;
  let taskPageMod: TaskPageModule;

  before(async () => {
    hubMod = await loadWebModule<HubModule>('/src/components/quokka-hub.tsx');
    partsMod = await loadWebModule<PartsModule>('/src/components/parts.tsx');
    activityMod = await loadWebModule<ActivityModule>('/src/components/chat-activity.tsx');
    blocksMod = await loadWebModule<SessionBlocksModule>('/src/components/task-session-blocks.tsx');
    artifactsMod = await loadWebModule<ArtifactsModule>('/src/components/task-artifacts.tsx');
    handoffMod = await loadWebModule<HandoffModule>('/src/components/task-handoff-card.tsx');
    taskPageMod = await loadWebModule<TaskPageModule>('/src/pages/task.tsx');
  });

  test('Living Quokka anchor shows active work alongside the single NeedsYou badge without hiding rim activity', () => {
    const runningTask = makeTask('t-run', { title: '重构协议层', status: 'running' });
    const item: NeedsYouItem = {
      id: 'item-1',
      kind: 'approval',
      source: 'task',
      title: '推送分支',
      why: '需要确认',
      createdAt: '2026-12-27T08:03:00Z',
    };
    const html = renderToStaticMarkup(
      createElement(hubMod.QuokkaTopBar, {
        route: routeOf('/chat'),
        state: makeBaseState({ items: [item], tasks: [runningTask] }),
        now: Date.parse('2026-12-27T08:05:00Z'),
        hubMode: 'closed',
        onHubModeChange: () => {},
        onOpenPhoneDesk: () => {},
        needsYouBadge: createElement(partsMod.NeedsYouCount, { count: 2 }),
      }),
    );

    assert.ok(html.includes('重构协议层'), 'running task title stays visible alongside NeedsYou');
    assert.match(html, /qk-indeterminate-bar/, 'top-rim activity bar stays visible');
    assert.equal(
      (html.match(/bg-status-needs-you/g) ?? []).length,
      1,
      'strictly one NeedsYou count badge (DESIGN 2)',
    );
    assert.ok(
      html.includes(t('shell.hub.ariaNeedsYouWorking', { summary: '重构协议层', count: 1 })),
    );
  });

  test('Hub keeps waiting tasks overflowed past the top-4 NeedsYou slice visible without duplicating shown ones', () => {
    const approvals: Record<string, Approval> = {};
    const items: NeedsYouItem[] = Array.from({ length: 5 }, (_, idx) => {
      const n = idx + 1;
      const approvalId = `apr-${n}`;
      const taskId = `t-wait-${n}`;
      approvals[approvalId] = {
        id: approvalId,
        taskId,
        runtime: 'claude',
        what: `推送任务 ${n}`,
        where: 'repo',
        preview: 'git push',
        why: '需要确认',
        effect: 'external-write',
        answers: ['once', 'deny'],
        reversible: false,
        confirmFloor: false,
        state: 'waiting',
        createdAt: `2026-12-27T08:0${n}:00Z`,
      };
      return {
        id: `item-${n}`,
        kind: 'approval',
        source: 'task',
        approvalId,
        taskId,
        title: `推送任务 ${n}`,
        why: '需要确认',
        createdAt: `2026-12-27T08:0${n}:00Z`,
      };
    });
    const tasks = Array.from({ length: 5 }, (_, idx) =>
      makeTask(`t-wait-${idx + 1}`, {
        status: 'waiting',
        title: `等待审批任务 ${idx + 1}`,
      }),
    );
    const deskHtml = renderToStaticMarkup(
      createElement(hubMod.PhoneLeftDesk, {
        open: true,
        state: makeBaseState({ items, approvals, tasks }),
        now: Date.parse('2026-12-27T08:10:00Z'),
        currentPlace: 'chat',
        onClose: () => {},
      }),
    );

    // The 5th waiting task was sliced out of top-4 NeedsYou, so it MUST surface in Active.
    assert.ok(deskHtml.includes('等待审批任务 5'));
    // Tasks 1..4 are already in NeedsYou and must not duplicate in Active.
    assert.ok(!deskHtml.includes('等待审批任务 1'));
  });

  test('ConversationLiveIndicator renders collapsible live tool strip while replying and ChatActivityGroup stays quiet', () => {
    const activities: ChatActivity[] = [
      { tool: 'get_status', label: '检查当前状态', status: 'done', durationMs: 120 },
      { tool: 'read_task', label: '查看任务详情', status: 'running' },
    ];
    const collapsedHtml = renderToStaticMarkup(
      createElement(activityMod.ConversationLiveIndicator, {
        phase: {
          kind: 'searching',
          label: t('assistant.livePhase.searching'),
          hasRunningTool: true,
        },
        since: Date.now(),
        delayMs: 0,
        activities,
      }),
    );
    assert.match(collapsedHtml, /data-live-tools=""/);
    assert.match(collapsedHtml, /aria-expanded="false"/);
    assert.ok(
      collapsedHtml.includes(t('assistant.liveToolsCurrent', { label: '查看任务详情', count: 2 })),
    );
    assert.ok(
      !collapsedHtml.includes('检查当前状态'),
      'collapsed resting DOM omits finished tools',
    );

    const expandedHtml = renderToStaticMarkup(
      createElement(activityMod.ConversationLiveIndicator, {
        phase: {
          kind: 'searching',
          label: t('assistant.livePhase.searching'),
          hasRunningTool: true,
        },
        since: Date.now(),
        delayMs: 0,
        activities,
        defaultOpen: true,
      }),
    );
    assert.match(expandedHtml, /aria-expanded="true"/);
    assert.ok(expandedHtml.includes('检查当前状态'));
    assert.equal(
      renderToStaticMarkup(createElement(activityMod.ChatActivityGroup, { activities })),
      '',
    );
  });

  test('TaskLiveActivityStrip stays calm when collapsed and reveals live thought, steps, and output tail when expanded', () => {
    const activity = {
      thought: 'Comparing tokenizer output against edge cases.',
      runningStep: {
        id: 2,
        title: '运行 pnpm test',
        status: 'running' as const,
        category: 'command' as const,
        outputTail: 'ok 12 tests passed',
      },
      recentSteps: [
        { id: 1, title: '读取 src/diff.ts', status: 'done' as const, category: 'read' as const },
        {
          id: 2,
          title: '运行 pnpm test',
          status: 'running' as const,
          category: 'command' as const,
          outputTail: 'ok 12 tests passed',
        },
      ],
      totalSteps: 2,
      completedSteps: 1,
      hasFailure: false,
    };

    const collapsedHtml = renderToStaticMarkup(
      createElement(blocksMod.TaskLiveActivityStrip, {
        activity,
        onOpenAllSteps: () => {},
      }),
    );
    assert.match(collapsedHtml, /data-live-activity=""/);
    assert.match(collapsedHtml, /aria-expanded="false"/);
    assert.ok(collapsedHtml.includes(t('task.liveActivity.summary', { count: 2 })));
    assert.ok(!collapsedHtml.includes('Comparing tokenizer output against edge cases.'));
    assert.ok(!collapsedHtml.includes('读取 src/diff.ts'));
    assert.ok(!collapsedHtml.includes('ok 12 tests passed'));

    const expandedHtml = renderToStaticMarkup(
      createElement(blocksMod.TaskLiveActivityStrip, {
        activity,
        onOpenAllSteps: () => {},
        defaultOpen: true,
      }),
    );
    assert.match(expandedHtml, /aria-expanded="true"/);
    assert.ok(
      expandedHtml.includes(t('task.liveActivity.running', { step: '运行 pnpm test', count: 2 })),
    );
    assert.ok(expandedHtml.includes('Comparing tokenizer output against edge cases.'));
    assert.ok(expandedHtml.includes('ok 12 tests passed'));
    assert.ok(expandedHtml.includes(t('task.liveActivity.openAllSteps')));
  });

  test('TaskArtifactWorkbench disambiguates colliding paths, highlights tokens, offers Split toggle on desktop, and shows pending cue on phone', () => {
    const task = makeTask('t-diff', { status: 'done', branch: 'fix/diff' });
    const parsedDiff = {
      added: 2,
      removed: 1,
      files: [
        {
          path: 'apps/web/src/index.ts',
          added: 1,
          removed: 1,
          status: 'modified' as const,
          lines: [
            '@@ -1,2 +1,2 @@',
            ' export const x = 1;',
            '-const oldVal = 2;',
            '+const newVal = 3;',
          ],
        },
        {
          path: 'apps/mobile/src/index.ts',
          added: 1,
          removed: 0,
          status: 'modified' as const,
          lines: ['@@ -1,1 +1,2 @@', ' export const y = 1;', '+export const z = 2;'],
        },
      ],
    };

    const desktopHtml = renderToStaticMarkup(
      createElement(artifactsMod.TaskArtifactWorkbench, {
        task,
        mode: 'desktop-split',
        workbench: { tab: 'diff', index: 0 },
        diff: { stat: '2 files changed', patch: 'diff' },
        parsedDiff,
        researchData: undefined,
        canPreviewWorkspace: true,
        hasRepository: true,
        outputFiles: [],
        toolSteps: [],
        onSelectTab: () => {},
        onSelectIndex: () => {},
        onClose: () => {},
      }),
    );
    assert.ok(desktopHtml.includes('web/src/index.ts'), 'disambiguated web tab');
    assert.ok(desktopHtml.includes('mobile/src/index.ts'), 'disambiguated mobile tab');
    assert.ok(
      desktopHtml.includes(t('task.artifact.diffSplit')),
      'Split toggle present on desktop',
    );
    assert.match(desktopHtml, /text-accent/, 'semantic token syntax highlighting applied');

    const phoneHtml = renderToStaticMarkup(
      createElement(artifactsMod.TaskArtifactWorkbench, {
        task,
        mode: 'phone-in-place',
        workbench: { tab: 'diff', index: 0 },
        diff: { stat: '2 files changed', patch: 'diff' },
        parsedDiff,
        researchData: undefined,
        canPreviewWorkspace: true,
        hasRepository: true,
        outputFiles: [],
        toolSteps: [],
        pendingApprovalsCount: 1,
        onOpenPendingApproval: () => {},
        onSelectTab: () => {},
        onSelectIndex: () => {},
        onClose: () => {},
      }),
    );
    assert.ok(!phoneHtml.includes(t('task.artifact.diffSplit')), 'Split toggle omitted on phone');
    assert.ok(phoneHtml.includes(t('task.artifact.pendingBannerOne')));
    assert.ok(phoneHtml.includes(t('task.artifact.pendingAction')));
  });

  test('TaskHandoffCard renders inline runtime picker when multiple ready runtimes exist and hides it for multi-agent lineups', () => {
    const proposal: TaskProposal = {
      approvalId: 'apr-handoff-1',
      title: '修复构建',
      runtime: 'claude',
      where: '隔离工作区',
      summary: '修复构建脚本',
      goal: '修复构建脚本',
      willAsk: ['推送代码'],
      state: 'waiting',
    };

    const multiRuntimeHtml = renderToStaticMarkup(
      createElement(handoffMod.TaskHandoffCard, {
        proposal,
        tasks: [],
        availableRuntimes: ['claude', 'codex'],
        replying: false,
        offline: false,
      }),
    );
    assert.match(multiRuntimeHtml, /data-runtime-picker=""/);
    assert.ok(multiRuntimeHtml.includes('claude'));
    assert.ok(multiRuntimeHtml.includes('codex'));

    const singleRuntimeHtml = renderToStaticMarkup(
      createElement(handoffMod.TaskHandoffCard, {
        proposal,
        tasks: [],
        availableRuntimes: ['claude'],
        replying: false,
        offline: false,
      }),
    );
    assert.doesNotMatch(singleRuntimeHtml, /data-runtime-picker=""/);

    const lineupHtml = renderToStaticMarkup(
      createElement(handoffMod.TaskHandoffCard, {
        proposal: {
          ...proposal,
          assignments: [
            {
              runtime: 'claude',
              title: '写代码',
              instruction: '写代码',
              together: false,
              pauseAfter: false,
            },
            {
              runtime: 'codex',
              title: '审阅',
              instruction: '审阅',
              together: false,
              pauseAfter: false,
            },
          ],
        },
        tasks: [],
        availableRuntimes: ['claude', 'codex'],
        replying: false,
        offline: false,
      }),
    );
    assert.doesNotMatch(lineupHtml, /data-runtime-picker=""/);
  });

  test('TaskPage renders in-place review button on phone approval card instead of forcing navigation to /today', () => {
    const task = makeTask('t-wait', { status: 'waiting', title: '等待推送' });
    const approval: Approval = {
      id: 'apr-push-1',
      taskId: task.id,
      runtime: 'claude',
      what: '推送分支到远端',
      where: 'acme/web',
      preview: 'git push origin fix',
      why: '将提交发到远端',
      effect: 'external-write',
      answers: ['once', 'deny'],
      reversible: false,
      confirmFloor: false,
      state: 'waiting',
      createdAt: '2026-12-27T08:04:00Z',
    };
    const html = renderToStaticMarkup(
      createElement(taskPageMod.TaskPage, {
        id: task.id,
        state: makeBaseState({ tasks: [task], approvals: { [approval.id]: approval } }),
        initialTurns: [{ num: 1, at: task.createdAt, prompt: task.goal }],
        initialSteps: [],
      }),
    );
    assert.ok(html.includes(t('task.p4.reviewAndDecide')));
    assert.doesNotMatch(html, /href="\/today\?approval=apr-push-1"/);
  });
});
