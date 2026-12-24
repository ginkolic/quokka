// Pure mobile navigation & background event logic (testable in Node without RN runtime).
import {
  ended,
  groupTasks,
  isConversationApproval,
  routinePreview,
  taskLine,
  type Connection,
} from '@quokka/client-core';
import type { Approval, ChatMessage, Routine, Task } from '@quokka/protocol';
import { t } from '@quokka/strings';

export type HomePage = 'chat' | 'today';
export type MobilePlace = 'chat' | 'tasks' | 'today' | 'routines' | 'settings';
export type ActiveScreen = 'today' | 'chat' | 'needs-you' | 'other';
export type OrbIndicator = 'needs-you' | 'running' | 'idle';
export type QuokkaHeaderKind =
  'signed-out' | 'offline' | 'needs-you' | 'working' | 'new-report' | 'idle';

export interface QuokkaHeaderState {
  kind: QuokkaHeaderKind;
  needsYouCount: number;
  runningCount: number;
  replying: boolean;
  workingTitle?: string;
}

/** Resolve the native Living Quokka header state by priority (DESIGN 2). */
export function resolveQuokkaHeaderState(params: {
  connection: Connection;
  needsYouCount: number;
  tasks: readonly Task[];
  replying: boolean;
  /** A routine report nobody has read yet: worth a word at rest, never a count. */
  newReport?: boolean;
}): QuokkaHeaderState {
  const { connection, needsYouCount, tasks, replying, newReport } = params;
  const activeTasks = tasks.filter((task) => !ended(task));
  const runningTasks = activeTasks.filter((task) => task.status !== 'waiting');
  const runningCount = runningTasks.length;
  const workingTitle = runningTasks[0]?.title;

  if (connection === 'signedOut') {
    return { kind: 'signed-out', needsYouCount, runningCount, replying };
  }
  if (connection === 'reconnecting') {
    return { kind: 'offline', needsYouCount, runningCount, replying };
  }
  if (needsYouCount > 0) {
    return {
      kind: 'needs-you',
      needsYouCount,
      runningCount,
      replying,
      ...(workingTitle ? { workingTitle } : {}),
    };
  }
  if (runningCount > 0 || replying) {
    return {
      kind: 'working',
      needsYouCount: 0,
      runningCount,
      replying,
      ...(workingTitle ? { workingTitle } : {}),
    };
  }
  return {
    kind: newReport ? 'new-report' : 'idle',
    needsYouCount: 0,
    runningCount: 0,
    replying: false,
  };
}

export interface MobileEventAlert {
  id: string;
  kind: 'needs-you' | 'task-done' | 'task-failed';
  title: string;
  targetId?: string;
}

export interface ActiveViewContext {
  screen: ActiveScreen;
  activeTaskId?: string;
}

export interface MobileSheetSearchResult {
  id: string;
  kind: 'task' | 'chat' | 'report' | 'routine' | 'settings';
  title: string;
  detail: string;
  targetId?: string;
}

export const SHEET_PLACES: readonly MobilePlace[] = [
  'today',
  'chat',
  'tasks',
  'routines',
  'settings',
];

export function parseHomePageParam(value: string | string[] | undefined): HomePage | undefined {
  const raw = Array.isArray(value) ? value[0] : value;
  if (raw === 'today') return raw;
  return undefined;
}

/** Resolve which place is currently active on mobile (DESIGN 2: Conversation is home `/`). */
export function activeSheetPlace(ctx: {
  pathname: string;
  activePage: HomePage;
  activeTaskId?: string | undefined;
}): MobilePlace {
  if (ctx.activeTaskId || ctx.pathname.startsWith('/tasks')) return 'tasks';
  if (ctx.pathname === '/' || ctx.pathname === '/chat' || ctx.pathname === '/assistant') {
    return 'chat';
  }
  if (ctx.pathname === '/routines') return 'routines';
  if (ctx.pathname.startsWith('/settings')) return 'settings';
  if (ctx.pathname === '/needs-you') return 'today';
  return ctx.activePage;
}

/** DESIGN 2 ("One count only"): only Today carries the Needs you badge count. */
export function mobileNavBadgeCount(place: MobilePlace, needsYouCount: number): number {
  return place === 'today' && needsYouCount > 0 ? needsYouCount : 0;
}

/**
 * Pick up to `limit` tasks for the one-handed quick-switch sheet and composer swipe ring:
 * active tasks first (waiting before running, newest first), then recently ended tasks.
 */
export function selectRecentTasks(tasks: readonly Task[], limit = 4): Task[] {
  if (limit <= 0 || tasks.length === 0) return [];
  const { active, ended: done } = groupTasks([...tasks]);
  const sortedDone = [...done].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return [...active, ...sortedDone].slice(0, limit);
}

/**
 * Determine the single calm status indicator on the bottom `[≡]` orb (DESIGN 2):
 * Needs you count takes priority; otherwise show a quiet running ring if any task is active.
 */
export function orbIndicator(needsYouCount: number, tasks: readonly Task[]): OrbIndicator {
  if (needsYouCount > 0) return 'needs-you';
  if (tasks.some((task) => !ended(task))) return 'running';
  return 'idle';
}

/**
 * Cycle horizontally across `[null (chat), ...recentTasks]` when swiping on a task composer.
 * Returns `null` to navigate back to Conversation, or a task id to switch directly to that task.
 */
export function cycleThreadTarget(
  currentTaskId: string | null,
  tasks: readonly Task[],
  delta: 1 | -1,
  limit = 4,
): string | null {
  const recent = selectRecentTasks(tasks, limit);
  const ring: (string | null)[] = [null, ...recent.map((task) => task.id)];
  if (currentTaskId && !ring.includes(currentTaskId)) {
    ring.splice(1, 0, currentTaskId);
  }
  if (ring.length <= 1) return null;
  const idx = ring.indexOf(currentTaskId);
  const start = idx >= 0 ? idx : 0;
  return ring[(start + delta + ring.length) % ring.length] ?? null;
}

function firstLine(text: string): string {
  return (
    text
      .split(/\r?\n/)
      .map((s) => s.trim())
      .find(Boolean) ?? ''
  );
}

/** Filter real tasks, chat turns, routine reports, and routines for the phone nav sheet search. */
export function filterMobileSheetSearch(params: {
  tasks: readonly Task[];
  routines: readonly Routine[];
  messages: readonly ChatMessage[];
  query: string;
  limit?: number;
}): MobileSheetSearchResult[] {
  const q = params.query.trim().toLowerCase();
  if (!q) return [];
  const limit = params.limit ?? 6;
  const results: MobileSheetSearchResult[] = [];

  for (const task of selectRecentTasks(params.tasks, params.tasks.length)) {
    const detail = taskLine(task) ?? '';
    const hay = [task.title, detail, task.repository, task.branch, task.summary, task.error]
      .filter(Boolean)
      .join(' ')
      .toLowerCase();
    if (hay.includes(q)) {
      results.push({
        id: `task:${task.id}`,
        kind: 'task',
        title: task.title,
        detail,
        targetId: task.id,
      });
    }
    if (results.length >= limit) return results;
  }

  for (let i = params.messages.length - 1; i >= 0; i--) {
    const msg = params.messages[i]!;
    if (msg.role !== 'user' || msg.routineId) continue;
    const title = firstLine(msg.text);
    if (!title) continue;
    let replyText = '';
    for (let j = i + 1; j < params.messages.length; j++) {
      const next = params.messages[j]!;
      if (next.role === 'user') break;
      if (next.role === 'assistant' && !next.routineId && next.text.trim()) {
        replyText = firstLine(next.text);
        break;
      }
    }
    if (`${msg.text} ${replyText}`.toLowerCase().includes(q)) {
      results.push({
        id: `chat:${msg.id}`,
        kind: 'chat',
        title,
        detail: replyText,
        targetId: String(msg.id),
      });
    }
    if (results.length >= limit) return results;
  }

  for (const routine of params.routines) {
    if (routine.lastResult && routine.lastResult.trim()) {
      const headline = routinePreview(routine.lastResult) ?? firstLine(routine.lastResult);
      if (`${routine.title} ${routine.lastResult}`.toLowerCase().includes(q)) {
        results.push({
          id: `report:${routine.id}`,
          kind: 'report',
          title: headline || routine.title,
          detail: routine.title,
          targetId: routine.id,
        });
        if (results.length >= limit) return results;
      }
    }
    const detail = [routine.when, routine.text ? firstLine(routine.text) : '']
      .filter(Boolean)
      .join(' · ');
    if (`${routine.title} ${routine.when} ${routine.text}`.toLowerCase().includes(q)) {
      results.push({
        id: `routine:${routine.id}`,
        kind: 'routine',
        title: routine.title,
        detail,
        targetId: routine.id,
      });
      if (results.length >= limit) return results;
    }
  }

  for (const entry of buildMobileSettingsSearchEntries()) {
    if (`${entry.title} ${entry.detail} ${entry.keywords}`.toLowerCase().includes(q)) {
      results.push({
        id: `settings:${entry.id}`,
        kind: 'settings',
        title: entry.title,
        detail: entry.detail,
        targetId: entry.route,
      });
      if (results.length >= limit) return results;
    }
  }

  return results;
}

function buildMobileSettingsSearchEntries(): readonly {
  id: string;
  route: string;
  title: string;
  detail: string;
  keywords: string;
}[] {
  return [
    {
      id: 'assistant',
      route: '/settings/assistant',
      title: t('settings.assistant.title'),
      detail: t('command.setting.assistant'),
      keywords: 'assistant model api key gateway ollama subscription',
    },
    {
      id: 'workers',
      route: '/settings/workers',
      title: t('settings.nav.workers'),
      detail: t('command.setting.workers'),
      keywords: 'worker cli agy codex pi claude',
    },
    {
      id: 'projects',
      route: '/settings/projects',
      title: t('settings.nav.projects'),
      detail: t('command.setting.projects'),
      keywords: 'project folder directory repo git mount',
    },
    {
      id: 'approvals',
      route: '/settings/approvals',
      title: t('settings.nav.approvals'),
      detail: t('command.setting.approvals'),
      keywords: 'approval security permission auto ask full grant',
    },
    {
      id: 'plugins',
      route: '/settings/plugins',
      title: t('settings.plugins.title'),
      detail: t('command.setting.plugins'),
      keywords: 'plugin github feishu mcp web search',
    },
    {
      id: 'skills',
      route: '/settings/skills',
      title: t('settings.skills.title'),
      detail: t('command.setting.skills'),
      keywords: 'skill skill.md import',
    },
    {
      id: 'memory',
      route: '/settings/memory',
      title: t('settings.memory.title'),
      detail: t('command.setting.memory'),
      keywords: 'memory dream profile',
    },
    {
      id: 'general',
      route: '/settings/general',
      title: t('settings.nav.general'),
      detail: t('command.setting.general'),
      keywords: 'general appearance theme dark light font cleanup',
    },
    {
      id: 'devices',
      route: '/settings/devices',
      title: t('settings.devices.title'),
      detail: t('command.setting.devices'),
      keywords: 'device pair phone remote ssh',
    },
    {
      id: 'audit',
      route: '/settings/audit',
      title: t('settings.audit.title'),
      detail: t('command.setting.audit'),
      keywords: 'audit history undo',
    },
    {
      id: 'usage',
      route: '/settings/usage',
      title: t('settings.usage.title'),
      detail: t('command.setting.usage'),
      keywords: 'usage token',
    },
  ];
}

/**
 * Detect a newly arrived background approval or completed/failed task transition that warrants
 * a transient top event pill, ignoring items for the exact screen the user is already watching.
 */
export function detectMobileEvent(
  prevApprovals: Record<string, Approval>,
  nextApprovals: Record<string, Approval>,
  prevTasks: readonly Task[],
  nextTasks: readonly Task[],
  view: ActiveViewContext,
): MobileEventAlert | undefined {
  // 1. New waiting approval takes top priority.
  for (const approval of Object.values(nextApprovals)) {
    if (prevApprovals[approval.id]) continue;
    const watchingNeedsYou =
      !view.activeTaskId && (view.screen === 'needs-you' || view.screen === 'today');
    const watchingSameTask =
      (isConversationApproval(approval) && !view.activeTaskId && view.screen === 'chat') ||
      (view.activeTaskId !== undefined && view.activeTaskId === approval.taskId);
    if (watchingNeedsYou || watchingSameTask) continue;
    return {
      id: `approval:${approval.id}`,
      kind: 'needs-you',
      title: approval.what,
      targetId: approval.id,
    };
  }

  // 2. Background task transitioning from active to done or failed.
  const prevById = new Map(prevTasks.map((task) => [task.id, task]));
  for (const task of nextTasks) {
    const prev = prevById.get(task.id);
    if (!prev || ended(prev)) continue;
    if (task.status !== 'done' && task.status !== 'failed') continue;
    if (view.activeTaskId === task.id) continue;
    return {
      id: `task:${task.id}:${task.status}:${task.updatedAt}`,
      kind: task.status === 'done' ? 'task-done' : 'task-failed',
      title: task.title,
      targetId: task.id,
    };
  }

  return undefined;
}
