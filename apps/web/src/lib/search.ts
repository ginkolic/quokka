// Pure search indexing and filtering over real daemon data: tasks, assistant messages, routine
// reports (latest run results), and routines (Today redesign §5.1 Search).
import {
  ended,
  finishedRoutineLabel,
  groupTasks,
  isFinishedRoutine,
  memoryDisplayLabel,
  requestChatJump,
  routinePreview,
  taskLine,
  taskRowTime,
} from '@quokka/client-core';
import type { ChatMessage, MemoryNode, Routine, Task } from '@quokka/protocol';
import { t } from '@quokka/strings';
import {
  navigateTo,
  PATHS,
  routineReportPath,
  settingsPath,
  taskPath,
  type Place,
  type SettingsSection,
} from './router.ts';
import { dayAndTime, relativeTime } from './time.ts';

export type SearchGroupKind = 'tasks' | 'chat' | 'reports' | 'routines' | 'memory' | 'settings';

export interface SearchItem {
  id: string;
  kind: SearchGroupKind;
  title: string;
  detail: string;
  when: string;
  targetPath: string;
  searchText: string;
  /** The message a chat result stands for; opening the result shows it. */
  messageId?: number;
  /** The report a result stands for, so it can open beside the page. */
  report?: { routineId: string; runId: string };
}

/** Open a result: its page and, for a message, the place in the conversation where it was said. */
export function openSearchItem(item: SearchItem, from?: Place): void {
  if (item.messageId !== undefined) requestChatJump(item.messageId);
  navigateTo(item.targetPath, from);
}

export interface SearchGroup {
  kind: SearchGroupKind;
  label: string;
  items: SearchItem[];
}

const MAX_RESULTS_PER_GROUP = 6;

function firstLine(text: string): string {
  const line = text
    .split(/\r?\n/)
    .map((part) => part.trim())
    .find(Boolean);
  return line ?? '';
}

/** Strip trailing Chinese period ("。") on single-line search titles and summaries. */
function stripTrailingPeriod(text: string): string {
  return text.trim().replace(/\u3002+$/u, '');
}

function buildTaskItems(tasks: readonly Task[], now: number): SearchItem[] {
  const { active, ended: done } = groupTasks([...tasks]);
  const sortedDone = [...done].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return [...active, ...sortedDone].map((task) => {
    const statusLabel = t(`task.status.${task.status}`);
    const line = taskLine(task);
    const detail = line && line.trim() !== statusLabel ? line : statusLabel;
    const when = !ended(task)
      ? task.status === 'running' && !task.startedAt
        ? statusLabel
        : taskRowTime(task, now).short
      : relativeTime(task.updatedAt, now);
    return {
      id: `task:${task.id}`,
      kind: 'tasks',
      title: task.title,
      detail,
      when,
      targetPath: taskPath(task.id),
      searchText: [
        task.title,
        detail,
        task.repository,
        task.branch,
        task.summary,
        task.currentStep,
        task.error,
      ]
        .filter(Boolean)
        .join(' '),
    };
  });
}

function buildChatItems(messages: readonly ChatMessage[], now: number): SearchItem[] {
  const items: SearchItem[] = [];
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]!;
    if (msg.role !== 'user' || msg.routineId) continue;
    const rawTitle = firstLine(msg.text);
    const title = (rawTitle ? routinePreview(rawTitle) : undefined) ?? rawTitle;
    if (!title) continue;
    let reply: ChatMessage | undefined;
    for (let j = i + 1; j < messages.length; j++) {
      const next = messages[j]!;
      if (next.role === 'user') break;
      if (next.role === 'assistant' && !next.routineId && next.text.trim()) {
        reply = next;
        break;
      }
    }
    const rawReplyLine = reply ? firstLine(reply.text) : '';
    const replyLine =
      (reply ? (routinePreview(rawReplyLine) ?? routinePreview(reply.text)) : undefined) ??
      rawReplyLine;
    items.push({
      id: `chat:${msg.id}`,
      kind: 'chat',
      title,
      detail: replyLine ? t('command.assistantPrefix', { text: replyLine }) : '',
      when: dayAndTime(msg.at, now),
      targetPath: PATHS.chat,
      messageId: msg.id,
      searchText: [msg.text, reply?.text ?? ''].join(' '),
    });
  }
  return items.reverse();
}

function buildReportItems(routines: readonly Routine[], now: number): SearchItem[] {
  return [...routines]
    .filter((routine) => Boolean(routine.lastResult && routine.lastResult.trim()))
    .sort((a, b) => (b.lastRunAt ?? b.createdAt).localeCompare(a.lastRunAt ?? a.createdAt))
    .map((routine) => {
      const result = routine.lastResult ?? '';
      const runId = routine.lastRunId ?? routine.lastRunAt ?? 'latest';
      const rawLine = firstLine(result);
      const headline = stripTrailingPeriod(
        (rawLine ? routinePreview(rawLine) : undefined) ?? (rawLine || routine.title),
      );
      return {
        id: `report:${routine.id}`,
        kind: 'reports',
        title: headline,
        detail: routine.title,
        when: routine.lastRunAt ? dayAndTime(routine.lastRunAt, now) : '',
        targetPath: routineReportPath(routine.id, runId),
        report: { routineId: routine.id, runId },
        searchText: [routine.title, result].join(' '),
      };
    });
}

function buildRoutineItems(routines: readonly Routine[], now: number): SearchItem[] {
  return [...routines]
    .sort((a, b) => {
      if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
      const aKey = a.nextRunAt ?? '9999';
      const bKey = b.nextRunAt ?? '9999';
      return aKey.localeCompare(bKey);
    })
    .map((routine) => {
      const scheduleWhen =
        routine.schedule.type === 'every' &&
        routine.schedule.minutes >= 60 &&
        routine.schedule.minutes % 60 === 0
          ? routine.schedule.minutes >= 1440 && routine.schedule.minutes % 1440 === 0
            ? t('routines.p5.everyDays', { days: routine.schedule.minutes / 1440 })
            : t('routines.p5.everyHours', { hours: routine.schedule.minutes / 60 })
          : routine.when;
      const failedLine = routine.lastResult ? firstLine(routine.lastResult) : '';
      const textLine = routine.text ? firstLine(routine.text) : '';
      const detail =
        routine.lastStatus === 'failed' && failedLine
          ? stripTrailingPeriod(routinePreview(failedLine) ?? failedLine)
          : [
              scheduleWhen,
              textLine ? stripTrailingPeriod(routinePreview(textLine) ?? textLine) : '',
            ]
              .filter(Boolean)
              .join(' · ');
      const when = routine.nextRunAt
        ? dayAndTime(routine.nextRunAt, now)
        : isFinishedRoutine(routine, now)
          ? finishedRoutineLabel(routine)
          : routine.enabled
            ? scheduleWhen
            : t('routines.groupPaused');
      return {
        id: `routine:${routine.id}`,
        kind: 'routines',
        title: routine.title,
        detail,
        when,
        targetPath: PATHS.routines,
        searchText: [
          routine.title,
          scheduleWhen,
          routine.when,
          routine.text,
          routine.lastResult ?? '',
        ].join(' '),
      };
    });
}

function buildSettingsItems(): SearchItem[] {
  const defs: {
    section: SettingsSection;
    title: string;
    detail: string;
    keywords: string;
  }[] = [
    {
      section: 'assistant',
      title: t('settings.assistant.title'),
      detail: t('command.setting.assistant'),
      keywords: `${t('command.setting.keywords.assistant')} deepseek openai claude assistant model api key gateway ollama subscription`,
    },
    {
      section: 'workers',
      title: t('settings.nav.workers'),
      detail: t('command.setting.workers'),
      keywords: `${t('command.setting.keywords.workers')} worker cli agy codex pi claude`,
    },
    {
      section: 'projects',
      title: t('settings.nav.projects'),
      detail: t('command.setting.projects'),
      keywords: `${t('command.setting.keywords.projects')} project folder directory repo git mount`,
    },
    {
      section: 'approvals',
      title: t('settings.nav.approvals'),
      detail: t('command.setting.approvals'),
      keywords: `${t('command.setting.keywords.approvals')} approval security permission auto ask full grant`,
    },
    {
      section: 'routines',
      title: t('settings.nav.routines'),
      detail: t('command.setting.routines'),
      keywords: `${t('command.setting.keywords.routines')} routine brief reminder schedule check cron`,
    },
    {
      section: 'plugins',
      title: t('settings.plugins.title'),
      detail: t('command.setting.plugins'),
      keywords: `${t('command.setting.keywords.plugins')} plugin github feishu mcp web search`,
    },
    {
      section: 'skills',
      title: t('settings.skills.title'),
      detail: t('command.setting.skills'),
      keywords: `${t('command.setting.keywords.skills')} skill skill.md import`,
    },
    {
      section: 'memory',
      title: t('settings.memory.title'),
      detail: t('command.setting.memory'),
      keywords: `${t('command.setting.keywords.memory')} memory dream profile`,
    },
    {
      section: 'general',
      title: t('settings.nav.general'),
      detail: t('command.setting.general'),
      keywords: `${t('command.setting.keywords.general')} general appearance theme dark light font width cleanup desktop autostart update`,
    },
    {
      section: 'devices',
      title: t('settings.devices.title'),
      detail: t('command.setting.devices'),
      keywords: `${t('command.setting.keywords.devices')} device pair phone remote ssh cloudflare`,
    },
    {
      section: 'records',
      title: t('settings.nav.records'),
      detail: t('command.setting.records'),
      keywords: `${t('command.setting.keywords.records')} audit usage token history undo`,
    },
  ];
  return defs.map((def) => ({
    id: `settings:${def.section}`,
    kind: 'settings',
    title: def.title,
    detail: def.detail,
    when: '',
    targetPath: settingsPath(def.section),
    searchText: `${def.title} ${def.detail} ${def.keywords}`,
  }));
}

function buildMemoryItems(memories: readonly MemoryNode[], now: number): SearchItem[] {
  return [...memories]
    .filter((node) => node.status === 'active' || node.status === 'candidate')
    .sort((a, b) => {
      if (a.status !== b.status) return a.status === 'active' ? -1 : 1;
      return b.updatedAt.localeCompare(a.updatedAt);
    })
    .map((node) => {
      const displayLabel = memoryDisplayLabel(node);
      const groupLabel =
        node.status === 'candidate'
          ? t('settings.memory.group.candidate')
          : t(
              node.scope === 'user'
                ? 'settings.memory.group.user'
                : node.scope === 'repo'
                  ? 'settings.memory.group.repo'
                  : 'settings.memory.group.topic',
            );
      const detail = displayLabel ? `${groupLabel} · ${displayLabel}` : groupLabel;
      return {
        id: `memory:${node.id}`,
        kind: 'memory',
        title: stripTrailingPeriod(node.abstract),
        detail,
        when: dayAndTime(node.updatedAt, now),
        targetPath: settingsPath('memory'),
        searchText: [node.abstract, node.overview, displayLabel ?? '', groupLabel]
          .filter(Boolean)
          .join(' '),
      };
    });
}

/**
 * Build the search groups (tasks, chat, reports, routines, and memory/settings when typing):
 * - Empty query: latest 1 item of each non-empty activity category, prefixed with "最近的…".
 * - Non-empty query: case-insensitive filter across each category plus long-term memory and Settings.
 */
export function buildSearchGroups(params: {
  tasks: readonly Task[];
  routines: readonly Routine[];
  messages: readonly ChatMessage[];
  memories?: readonly MemoryNode[];
  query: string;
  now: number;
}): SearchGroup[] {
  const { tasks, routines, messages, memories, query, now } = params;
  const wanted = query.trim().toLowerCase();

  const buckets: {
    kind: SearchGroupKind;
    recentLabel: string;
    matchLabel: string;
    items: SearchItem[];
    queryOnly?: boolean;
  }[] = [
    {
      kind: 'tasks',
      recentLabel: t('command.recentTasks'),
      matchLabel: t('command.tasks'),
      items: buildTaskItems(tasks, now),
    },
    {
      kind: 'chat',
      recentLabel: t('command.recentChat'),
      matchLabel: t('command.chat'),
      items: buildChatItems(messages, now),
    },
    {
      kind: 'reports',
      recentLabel: t('command.recentReports'),
      matchLabel: t('command.reports'),
      items: buildReportItems(routines, now),
    },
    {
      kind: 'routines',
      recentLabel: t('command.recentRoutines'),
      matchLabel: t('command.routines'),
      items: buildRoutineItems(routines, now),
    },
    {
      kind: 'memory',
      recentLabel: t('command.memory'),
      matchLabel: t('command.memory'),
      items: wanted && memories && memories.length > 0 ? buildMemoryItems(memories, now) : [],
      queryOnly: true,
    },
    {
      kind: 'settings',
      recentLabel: t('command.settings'),
      matchLabel: t('command.settings'),
      items: wanted ? buildSettingsItems() : [],
      queryOnly: true,
    },
  ];

  return buckets
    .map((bucket) => ({
      kind: bucket.kind,
      label: wanted ? bucket.matchLabel : bucket.recentLabel,
      items: wanted
        ? bucket.items
            .filter((item) => item.searchText.toLowerCase().includes(wanted))
            .slice(0, MAX_RESULTS_PER_GROUP)
        : bucket.queryOnly
          ? []
          : bucket.items.slice(0, 1),
    }))
    .filter((group) => group.items.length > 0);
}
