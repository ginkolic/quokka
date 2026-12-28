// Pure view-model helpers shared by web and mobile so both surfaces rank, group and label state the
// exact same way (DESIGN 3, 4, 15).
import {
  extractStructuredConclusion,
  sanitizeTaskConclusion,
  validateTaskResultSummary,
  type Approval,
  type ChatAbout,
  type ChatActivity,
  type ChatAttachment,
  type ChatMessage,
  type NeedsYouItem,
  type NewChatMessage,
  type Routine,
  type RoutineKind,
  type Task,
  type TaskDiff,
  type TaskDraft,
  type TaskFile,
  type TaskProposal,
  type TaskResearchPlanStep,
  type TaskResearchSource,
  type TaskResultSummary,
  type TaskStep,
  type TaskStepCategory,
  type TaskTurn,
  type WorkerChoice,
} from '@quokka/protocol';
import { t } from '@quokka/strings';
import type { ConversationState, NeedsYouState } from './needs-you.ts';
import { listeningRuntime, openTurnNums, pendingHandover, taskRounds } from './lineup.ts';
import { isConversationApproval } from './task-handoff.ts';
import { clockTime, duration, relativeTime } from './time.ts';

/** The item that asks to confirm the brief's time, as the daemon names it. */
export const BRIEF_CONFIRM_ID = 'routine:confirm-brief';

const GITHUB_THREAD = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/(?:pull|issues)\/\d+$/;
const GITHUB_REPO = /^[\w.-]+\/[\w.-]+$/;

/** Whether a task is no longer running or waiting. */
export const ended = (task: Task): boolean =>
  task.status === 'done' || task.status === 'failed' || task.status === 'stopped';

/** True when a task's turn finished and is paused in `waiting` awaiting the user's next step. */
export const isPendingNextTask = (task: Pick<Task, 'status' | 'closure'>): boolean =>
  task.status === 'waiting' && task.closure?.stage === 'pending-next';

/** True when a task is quietly watching an external condition outside `Needs you`. */
export const isWatchingTask = (task: Pick<Task, 'closure'>): boolean =>
  task.closure?.stage === 'watching' && Boolean(task.closure.watch);

/** Plain-text view model for an approval's `replyTo` bubble, or undefined when absent/blank. */
export function approvalReplyToView(
  approval: Pick<Approval, 'replyTo'>,
): { author: string; text: string; url?: string } | undefined {
  const raw = approval.replyTo;
  if (!raw || typeof raw.text !== 'string' || !raw.text.trim()) return undefined;
  const author = raw.author?.trim() || t('approval.replyToDefaultAuthor');
  return {
    author,
    text: raw.text,
    ...(raw.url ? { url: raw.url } : {}),
  };
}

export interface ApprovalPreviewMeta {
  /** Full exact preview text (never rewritten or summarized). */
  text: string;
  /** Compact leading excerpt shown by default when `collapsible` is true. */
  compact: string;
  /** Total line count of `text`. */
  lineCount: number;
  /** True when `text` exceeds compact bounds and should show an expand/collapse toggle. */
  collapsible: boolean;
}

/**
 * Compute compact-by-default preview metadata for an approval card so long payloads stay calm and
 * keep action buttons above the fold while the exact full text remains one tap away (DESIGN 3).
 */
export function approvalPreviewMeta(
  preview: string,
  options: { maxLines?: number; maxChars?: number } = {},
): ApprovalPreviewMeta {
  const maxLines = options.maxLines ?? 5;
  const maxChars = options.maxChars ?? 240;
  const lines = preview.split(/\r?\n/);
  const lineCount = lines.length;
  const chars = Array.from(preview);
  if (lineCount <= maxLines && chars.length <= maxChars) {
    return { text: preview, compact: preview, lineCount, collapsible: false };
  }
  const head = lines.slice(0, maxLines).join('\n');
  const headChars = Array.from(head);
  const clipped = (
    headChars.length > maxChars ? headChars.slice(0, maxChars).join('') : head
  ).trimEnd();
  return {
    text: preview,
    compact: `${clipped}…`,
    lineCount,
    collapsible: true,
  };
}

/** Pre-filled PR title and body for the inline task-page PR composer. */
export function defaultTaskPrDraft(task: Pick<Task, 'title' | 'summary' | 'goal'>): {
  title: string;
  body: string;
} {
  const title = task.title
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .join(' ')
    .slice(0, 120);
  const body = (task.summary?.trim() || task.goal.trim()).slice(0, 10_000);
  return { title, body };
}

/** Whether an empty Needs you should point to the GitHub plugin: only when it is known to be off. */
export const needsGithubHint = (state: Pick<NeedsYouState, 'settings'>): boolean =>
  state.settings !== undefined && !state.settings.plugins.some((p) => p.id === 'github' && p.on);

/** Whether `repository` looks like a GitHub `owner/name` slug. */
export const isGithubRepo = (repository: string | undefined): boolean =>
  repository !== undefined && GITHUB_REPO.test(repository);

const MOUNT_PREFIX = 'mount:';

/** Where a task works, in words: a local folder is kept as `mount:<alias>`, which nobody typed. */
export const repositoryLabel = (repository: string): string =>
  repository.startsWith(MOUNT_PREFIX)
    ? t('mounts.where', { alias: repository.slice(MOUNT_PREFIX.length) })
    : repository;

/** Elapsed active time in ms for a running/waiting task (uses the current turn's start when set). */
export const taskElapsedMs = (task: Task, now: number): number =>
  Math.max(0, now - Date.parse(task.startedAt ?? task.createdAt));

/** A turn's tool steps, without prose/thought records or boilerplate instruction/reply rows. */
export function filterToolSteps(steps: TaskStep[]): TaskStep[] {
  const shown: string[] = [
    t('task.step.instruction'),
    t('task.step.reply'),
    t('task.step.replyBefore'),
  ];
  return steps.filter(
    (step) =>
      step.kind !== 'thought' &&
      step.kind !== 'text' &&
      !(step.kind === 'message' && shown.includes(step.title)),
  );
}

const WORKSPACE_PATH_PREFIX =
  /(?:\/?[A-Za-z]:)?(?:[\\/][^\\/\s"'`]+)*?[\\/]\.quokka[\\/]workspaces[\\/][^\\/\s"'`]+[\\/]/g;

/** Clean raw worker step titles: collapse newlines, unwrap single quoted strings, strip internal workspace paths, unescape `\"`. */
export function cleanStepTitle(title: string): string {
  let s = title.replace(/\s+/g, ' ').trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    const inner = s.slice(1, -1);
    if (!/(?<!\\)"/.test(inner)) s = inner;
  }
  s = s.replaceAll('\\"', '"').replaceAll('\\\\', '\\').trim();
  // Strip internal `.quokka/workspaces/<id>/` absolute paths (including Windows `/C:/...` URIs).
  s = s.replace(WORKSPACE_PATH_PREFIX, '');
  // Normalize Windows file-URI leading slash (`/C:/foo` -> `C:/foo`).
  s = s.replace(/(^|\s)\/([A-Za-z]:\/)/g, '$1$2');
  // Strip noisy ACP `File ` prefix at start or right after a localized verb prefix (`读取 · File ...`).
  s = s.replace(/(^| · )File\s+(?=\S)/, '$1');
  return s.trim();
}

const GENERIC_PARENT_DIRS = new Set(['src', 'lib', 'app', 'dist', 'build', 'pkg', 'internal']);
const SHELL_WRAPPER_PREFIX =
  /^(?:(?:pwsh|powershell)(?:\.exe)?(?:\s+-\w+)*\s+-(?:Command|c)|(?:bash|sh|zsh)(?:\s+-\w+)*\s+-[a-z]*c|cmd(?:\.exe)?\s+\/c)\s+/i;
const DEEP_PATH_IN_CMD =
  /(^|[\s"'`=:(])((?:(?:[A-Za-z]:|[.~]?)[\\/])(?:[\w.@+-]+[\\/]){2,}[\w.@+-]+|(?:[\w.@+-]+[\\/]){2,}[\w.@+-]+\.[A-Za-z0-9]{1,10})(?=$|[\s"'`,;):])/g;

function shortenFilePath(rawPath: string): string {
  const normalized = rawPath.replace(/\\/g, '/').replace(/^\.\//, '');
  const parts = normalized.split('/').filter(Boolean);
  if (parts.length <= 2) return normalized;
  const parent = parts.at(-2) ?? '';
  const keep = GENERIC_PARENT_DIRS.has(parent) && parts.length >= 3 ? 3 : 2;
  return parts.slice(-keep).join('/');
}

/**
 * Compact a cleaned worker step title for narrow surfaces such as Today's right column:
 * - Shortens deep file paths (`apps/web/src/pages/chat.tsx` -> `pages/chat.tsx`,
 *   `packages/client-core/src/index.ts` -> `client-core/src/index.ts`).
 * - Strips redundant shell launcher wrappers and collapses deep embedded file paths inside commands.
 * - Drops `https://` on fetched URLs so the domain stays visible in narrow columns.
 * Plain human-readable steps (e.g. research plan items) pass through untouched.
 */
export function compactStepTitle(title: string): string {
  const cleaned = cleanStepTitle(title);
  if (!cleaned) return cleaned;

  const sepIdx = cleaned.indexOf(' · ');
  const prefix = sepIdx >= 0 ? cleaned.slice(0, sepIdx + 3) : '';
  const body = sepIdx >= 0 ? cleaned.slice(sepIdx + 3).trim() : cleaned;
  if (!body) return cleaned;

  // Fetched URLs: omit scheme so the host/path starts immediately.
  if (/^https?:\/\/\S+$/i.test(body)) {
    return `${prefix}${body.replace(/^https?:\/\//i, '')}`;
  }

  // File-path steps (with optional ` (+N)` multi-file suffix from Codex).
  const pathMatch = body.match(/^([^\s"'`]+?)(\s*\(\+\d+\))?$/);
  if (pathMatch?.[1] && /[\\/]/.test(pathMatch[1])) {
    const short = shortenFilePath(pathMatch[1]);
    return `${prefix}${short}${pathMatch[2] ?? ''}`;
  }

  // Shell command steps: drop launcher wrapper and collapse deep embedded file paths to basename.
  if (prefix === `${t('worker.step.execute', { title: '' })}`) {
    let cmd = body.replace(SHELL_WRAPPER_PREFIX, '');
    if (
      cmd.length >= 2 &&
      ((cmd.startsWith('"') && cmd.endsWith('"')) || (cmd.startsWith("'") && cmd.endsWith("'")))
    ) {
      cmd = cmd.slice(1, -1).trim();
    }
    cmd = cmd.replace(DEEP_PATH_IN_CMD, (_match, lead: string, pathToken: string) => {
      const normalized = pathToken.replace(/\\/g, '/');
      const base = normalized.split('/').filter(Boolean).at(-1);
      return base ? `${lead}${base}` : `${lead}${pathToken}`;
    });
    return `${prefix}${cmd}`;
  }

  return cleaned;
}

export interface RunningTimelineItem {
  key: string;
  status: 'done' | 'running' | 'failed' | 'queued';
  /** Compact label for narrow timelines (Today aside / phone). */
  label: string;
  /** Full cleaned step title for hover tooltips. */
  fullLabel: string;
}

/**
 * Build the mini-timeline shown for a running or queued task on Today (DESIGN 4):
 * - Scopes to the active turn on multi-turn tasks so earlier turns' steps never leak in.
 * - For `queued` tasks, shows a single quiet queued entry rather than a running ring.
 * - For `running` tasks whose recent tool steps have all settled (e.g. worker is thinking or
 *   writing between tool calls), keeps up to `maxItems - 1` completed steps and appends one live
 *   working row so the active ring stays visible.
 */
export function selectRunningTaskTimeline(
  task: Task,
  steps: readonly TaskStep[] | undefined,
  maxItems = 3,
): RunningTimelineItem[] {
  const limit = Math.max(1, maxItems);

  if (task.status === 'queued') {
    const raw = task.currentStep?.trim() || t('task.status.queued');
    return [
      {
        key: 'queued',
        status: 'queued',
        label: compactStepTitle(raw),
        fullLabel: cleanStepTitle(raw),
      },
    ];
  }

  const toolSteps = filterToolSteps([...(steps ?? [])]);
  const activeTurn = task.turnCount ?? 1;
  const scopedSteps =
    activeTurn > 1 && toolSteps.some((s) => s.turn !== undefined)
      ? toolSteps.filter((s) => s.turn === activeTurn)
      : toolSteps;

  const toItem = (step: TaskStep): RunningTimelineItem => ({
    key: String(step.id),
    status: step.status,
    label: compactStepTitle(step.title),
    fullLabel: cleanStepTitle(step.title),
  });

  if (scopedSteps.length === 0) {
    const raw = task.currentStep?.trim() || t('task.step.working');
    return [
      {
        key: 'live',
        status: 'running',
        label: compactStepTitle(raw),
        fullLabel: cleanStepTitle(raw),
      },
    ];
  }

  const tail = scopedSteps.slice(-limit);
  if (tail.some((step) => step.status === 'running')) {
    return tail.map(toItem);
  }

  // All recent tool steps have finished while the task is still running: append one live row.
  const lastStepClean = cleanStepTitle(scopedSteps.at(-1)!.title);
  const currentClean = task.currentStep ? cleanStepTitle(task.currentStep) : '';
  const liveRaw =
    currentClean && currentClean !== lastStepClean ? task.currentStep! : t('task.step.working');
  const liveItem: RunningTimelineItem = {
    key: 'live',
    status: 'running',
    label: compactStepTitle(liveRaw),
    fullLabel: cleanStepTitle(liveRaw),
  };

  if (limit === 1) return [liveItem];
  return [...scopedSteps.slice(-(limit - 1)).map(toItem), liveItem];
}

const TASK_META_LINE =
  /^(?:分支名?|提交|工作区|仓库|路径|branch|commit|workspace|repo(?:sitory)?|path)\s*[:：]/i;
const MARKDOWN_RULE = /^(?:[-*_]\s*){3,}$/;
const MARKDOWN_HEADING = /^#{1,6}\s/;

function stripMarkdownLinkPass(text: string, image: boolean): string {
  const token = image ? '![' : '[';
  let out = '';
  let i = 0;
  while (i < text.length) {
    const start = text.indexOf(token, i);
    if (start < 0) {
      out += text.slice(i);
      break;
    }
    const labelStart = start + token.length;
    const closeBracket = text.indexOf(']', labelStart);
    if (closeBracket < 0) {
      out += text.slice(i);
      break;
    }
    if (text.charCodeAt(closeBracket + 1) !== 40 /* '(' */) {
      out += text.slice(i, closeBracket + 1);
      i = closeBracket + 1;
      continue;
    }
    const closeParen = text.indexOf(')', closeBracket + 2);
    if (closeParen < 0) {
      out += text.slice(i);
      break;
    }
    if (!image && closeBracket === labelStart) {
      out += text.slice(i, closeBracket + 1);
      i = closeBracket + 1;
      continue;
    }
    out += text.slice(i, start);
    out += text.slice(labelStart, closeBracket);
    i = closeParen + 1;
  }
  return out;
}

function cleanSummaryLine(line: string): string {
  return stripMarkdownLinkPass(stripMarkdownLinkPass(line, true), false)
    .replace(/^#{1,6}\s+/, '')
    .replace(/^(?:>\s*)+/, '')
    .replace(/^\s*(?:[-*+]|\d+[.)])\s+/, '')
    .replace(/^\[[ xX]\]\s+/, '')
    .replace(/[*_`~]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** The one line under a task's title: what it is doing now, or how it ended. */
export function taskLine(task: Task): string | undefined {
  if (isPendingNextTask(task)) {
    return task.closure?.headline?.trim() || t('task.closure.headlineStage');
  }
  if (isWatchingTask(task)) {
    return task.closure?.watch?.summary?.trim() || task.closure?.headline?.trim();
  }
  if (!ended(task)) return task.currentStep ? cleanStepTitle(task.currentStep) : undefined;
  // The ledger's one-sentence conclusion is how the task ended; `summary` is everything the worker
  // wrote, often starting mid-run ("正在等待…"). The result card leads with the same conclusion.
  const conclusion = validateTaskResultSummary(task.resultSummary, {
    noSummarySentinel: t('task.noSummary'),
  })?.conclusion;
  if (conclusion) return conclusion;
  if (task.error) return task.error;
  if (!task.summary) return undefined;
  // A heading such as "结论" says little by itself, so the first line of text comes first; then a
  // heading, then whatever else there is.
  let heading: string | undefined;
  let fallback: string | undefined;
  let inFence = false;
  for (const raw of task.summary.split('\n')) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('```')) {
      inFence = !inFence;
      continue;
    }
    if (inFence || MARKDOWN_RULE.test(trimmed)) continue;
    const cleaned = cleanSummaryLine(trimmed);
    if (!cleaned) continue;
    fallback ??= cleaned;
    if (TASK_META_LINE.test(cleaned) || trimmed.startsWith('|')) continue;
    if (!MARKDOWN_HEADING.test(trimmed)) return cleaned;
    heading ??= cleaned;
  }
  return heading ?? fallback;
}

/**
 * The time beside a task's title in lists: `short` is shown, `full` says what it means (how long
 * the turn has run, or when the task ended and how long it took) for tooltips and screen readers.
 */
export function taskRowTime(task: Task, now: number): { short: string; full: string } {
  if (!ended(task) && !isPendingNextTask(task)) {
    const time = duration(taskElapsedMs(task, now));
    const multi = taskRounds(task) > 1;
    return { short: time, full: t(multi ? 'task.elapsedTurn' : 'task.elapsed', { time }) };
  }
  const when = relativeTime(task.updatedAt, now);
  const end = isPendingNextTask(task)
    ? t('task.closure.turnEndedAt', { when })
    : t('task.endedAt', { when });
  const full =
    task.durationMs !== undefined && task.durationMs >= 1000
      ? `${end} · ${t('task.duration', { time: duration(task.durationMs) })}`
      : end;
  return { short: when, full };
}

/**
 * Whether a task's line already says its status in words. A waiting task's line always starts with
 * what it waits for you to approve, so its row does not say "needs you" again.
 */
export const taskLineSaysStatus = (task: Task): boolean =>
  task.status === 'waiting' && taskLine(task) !== undefined;

/** Tasks waiting on the person first (DESIGN 1.2), then the newest. */
export function sidebarOrder(a: Task, b: Task): number {
  const waiting = Number(b.status === 'waiting') - Number(a.status === 'waiting');
  return waiting || Date.parse(b.createdAt) - Date.parse(a.createdAt);
}

/** Ended tasks by when they ended (`updatedAt`, the time their rows show), newest first. */
export function endedOrder(a: Task, b: Task): number {
  return (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0);
}

/**
 * Split tasks into active (waiting first, then newest) and ended (most recently ended first, so
 * the list reads in the order of the end times it shows, DESIGN 4).
 */
export function groupTasks(tasks: Task[]): { active: Task[]; ended: Task[] } {
  const active: Task[] = [];
  const done: Task[] = [];
  for (const task of tasks) {
    if (ended(task)) done.push(task);
    else active.push(task);
  }
  active.sort(sidebarOrder);
  done.sort(endedOrder);
  return { active, ended: done };
}

/**
 * The conversation message that started a task, for its "opened from the conversation" link
 * (DESIGN 2: tasks open in context). Only a task the assistant started has one: a task started from
 * Needs you, a routine or by hand is never labelled as coming from the conversation, even though
 * its result notice lands there later. The starting message is the assistant turn whose proposal
 * became this task, or whose tools started it directly; result and watchdog notices also carry
 * the task id but are not where it began.
 */
export function taskOriginMessage(
  task: Pick<Task, 'id' | 'origin'>,
  messages: readonly ChatMessage[] | undefined,
): ChatMessage | undefined {
  if (task.origin?.kind !== 'assistant' || !messages) return undefined;
  return messages.find(
    (m) =>
      m.role === 'assistant' &&
      (m.proposals?.some((p) => p.taskId === task.id) || m.taskIds?.includes(task.id)),
  );
}

/** Merge fetched step records with live SSE step updates without duplicating or losing order. */
export function mergeTaskSteps(
  fetched: TaskStep[] | undefined,
  live: TaskStep[] | undefined,
): TaskStep[] | undefined {
  if (!fetched && !live) return undefined;
  const byId = new Map<number, TaskStep>();
  for (const s of fetched ?? []) byId.set(s.id, s);
  for (const s of live ?? []) byId.set(s.id, s);
  return [...byId.values()].sort((a, b) => a.id - b.id);
}

export type DiffFileStatus = 'added' | 'deleted' | 'modified';

export interface DiffFile {
  path: string;
  added: number;
  removed: number;
  lines: string[];
  status?: DiffFileStatus;
}

export interface DiffLine {
  kind: 'add' | 'remove' | 'hunk' | 'context';
  oldNum?: number;
  newNum?: number;
  text: string;
}

export interface ParsedDiff {
  files: DiffFile[];
  added: number;
  removed: number;
}

/** Parse a unified git patch into per-file sections with line counts for both web and mobile. */
export function parseDiffFiles(diff: TaskDiff): ParsedDiff {
  const files: DiffFile[] = [];
  if (!diff.patch) return { files, added: 0, removed: 0 };
  const rawLines = diff.patch.split('\n');
  let current: DiffFile | undefined;
  let totalAdded = 0;
  let totalRemoved = 0;

  for (const line of rawLines) {
    if (line.startsWith('diff --git ')) {
      let path = line.slice('diff --git '.length);
      if (line.startsWith('diff --git a/')) {
        const sep = line.indexOf(' b/', 'diff --git a/'.length + 1);
        if (sep >= 0 && sep + 3 < line.length) path = line.slice(sep + 3);
      }
      current = {
        path,
        added: 0,
        removed: 0,
        lines: [],
        status: 'modified',
      };
      files.push(current);
      continue;
    }
    if (!current) {
      if (line.startsWith('+++ b/')) {
        current = { path: line.slice(6), added: 0, removed: 0, lines: [], status: 'modified' };
        files.push(current);
      }
      continue;
    }
    if (line.startsWith('new file mode ')) {
      current.status = 'added';
      continue;
    }
    if (line.startsWith('deleted file mode ')) {
      current.status = 'deleted';
      continue;
    }
    if (
      line.startsWith('index ') ||
      line.startsWith('--- ') ||
      line.startsWith('+++ ') ||
      line.startsWith('old mode ') ||
      line.startsWith('new mode ')
    ) {
      continue;
    }
    if (line.startsWith('+') && !line.startsWith('+++')) {
      current.added++;
      totalAdded++;
    } else if (line.startsWith('-') && !line.startsWith('---')) {
      current.removed++;
      totalRemoved++;
    }
    current.lines.push(line);
  }
  return { files, added: totalAdded, removed: totalRemoved };
}

/** Parse unified patch lines of a single file into structured lines with old/new line numbers. */
export function parseDiffLines(lines: string[]): DiffLine[] {
  const out: DiffLine[] = [];
  let oldLine: number | undefined;
  let newLine: number | undefined;

  for (const text of lines) {
    if (text.startsWith('@@')) {
      const m = text.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
      if (m) {
        oldLine = Number(m[1]);
        newLine = Number(m[2]);
      }
      out.push({ kind: 'hunk', text });
      continue;
    }
    if (text.startsWith('\\')) {
      out.push({ kind: 'hunk', text });
      continue;
    }
    if (text.startsWith('+') && !text.startsWith('+++')) {
      const num = newLine;
      if (newLine !== undefined) newLine++;
      out.push({ kind: 'add', ...(num !== undefined ? { newNum: num } : {}), text });
      continue;
    }
    if (text.startsWith('-') && !text.startsWith('---')) {
      const num = oldLine;
      if (oldLine !== undefined) oldLine++;
      out.push({ kind: 'remove', ...(num !== undefined ? { oldNum: num } : {}), text });
      continue;
    }
    const o = oldLine;
    const n = newLine;
    if (oldLine !== undefined) oldLine++;
    if (newLine !== undefined) newLine++;
    out.push({
      kind: 'context',
      ...(o !== undefined ? { oldNum: o } : {}),
      ...(n !== undefined ? { newNum: n } : {}),
      text,
    });
  }
  return out;
}

/** Answered by a person, as opposed to running out of time or being voided. */
export const answered = (approval: Approval): boolean =>
  approval.state === 'approved' || approval.state === 'denied';

export type NeedsYouSegment =
  | { kind: 'approval'; item: NeedsYouItem; approval: Approval }
  | { kind: 'rows'; items: NeedsYouItem[] };

/** Preserve exact item order while giving approval cards standalone frames and grouping rows. */
export function segmentItems(
  items: NeedsYouItem[],
  approvals: Record<string, Approval>,
): NeedsYouSegment[] {
  const segments: NeedsYouSegment[] = [];
  for (const item of items) {
    const approval = item.approvalId ? approvals[item.approvalId] : undefined;
    if (approval) {
      segments.push({ kind: 'approval', item, approval });
    } else {
      const prev = segments.at(-1);
      if (prev?.kind === 'rows') prev.items.push(item);
      else segments.push({ kind: 'rows', items: [item] });
    }
  }
  return segments;
}

export interface PhoneNeedsPreview {
  heroApproval: Approval | undefined;
  secondaryApprovals: Approval[];
  previewEvents: NeedsYouItem[];
  showViewAll: boolean;
}

const PHONE_EVENT_PREVIEW_MAX = 3;

/**
 * Pick what phone Today shows under "N 件事需要你" (DESIGN 2, 15; Today redesign §5.2):
 * - With waiting approvals: first approval as hero card, plus up to 1 secondary row (second
 *   approval if any, else first event item).
 * - With only event items (no waiting approvals): up to 3 event items directly on Today so the
 *   screen is never reduced to a lone "查看全部 N 件" link.
 * - Shows "查看全部 N 件" whenever more items remain hidden behind the preview, or when
 *   event-feed items (kind === 'event', e.g. GitHub) are present so Done/Dismiss/cleanup stay
 *   reachable (#190) while lone self-contained questions (like brief-confirm) stay clean.
 */
export function selectPhoneNeedsPreview(
  waitingApprovals: readonly Approval[],
  eventItems: readonly NeedsYouItem[],
): PhoneNeedsPreview {
  const totalCount = waitingApprovals.length + eventItems.length;
  const heroApproval = waitingApprovals[0];
  const secondaryApprovals = waitingApprovals.slice(1, 2);
  const previewEvents = heroApproval
    ? secondaryApprovals.length === 0
      ? eventItems.slice(0, 1)
      : []
    : eventItems.slice(0, PHONE_EVENT_PREVIEW_MAX);
  const shownCount = (heroApproval ? 1 : 0) + secondaryApprovals.length + previewEvents.length;
  const hasFeedEvent = eventItems.some((item) => item.kind === 'event');
  return {
    heroApproval,
    secondaryApprovals,
    previewEvents,
    showViewAll: totalCount > shownCount || hasFeedEvent,
  };
}

const GITHUB_NOTIFICATION_ID = /^github:\d{1,20}$/;

/** A GitHub pull request or issue, which the assistant can read and reply on. */
export const isGithubThread = (item: NeedsYouItem): boolean =>
  item.source === 'github' && item.url !== undefined && GITHUB_THREAD.test(item.url);

/**
 * Whether a Needs you item can be marked done at its source (e.g. a GitHub notification thread
 * that can be marked read). Assigned open issues without a notification thread use Dismiss only.
 */
export const canMarkItemDone = (item: Pick<NeedsYouItem, 'id' | 'source'>): boolean =>
  item.source === 'github' && GITHUB_NOTIFICATION_ID.test(item.id);

/** The one suggested action a Needs you row shows, by what the item is. */
export type SuggestedAction = 'view-fix' | 'fix-ci' | 'keep-brief' | 'ask' | 'acknowledge';

/** A reminder, brief or missed run: it only has to be seen, so there is nothing to decide. */
export const isNoticeItem = (item: Pick<NeedsYouItem, 'id' | 'source'>): boolean =>
  item.source === 'routine' && item.id !== BRIEF_CONFIRM_ID;

/**
 * A one-off whose time has passed. It never runs again unless it gets a new time, so it is over
 * rather than paused, whether or not it is still switched on.
 */
export function isFinishedRoutine(routine: Routine, now: number): boolean {
  if (routine.schedule.type !== 'once' || routine.running) return false;
  if (routine.enabled && routine.nextRunAt) return false;
  return Date.parse(routine.schedule.at) <= now;
}

/** How a finished one-off ended, in a word or two. */
export function finishedRoutineLabel(routine: Routine): string {
  if (routine.lastStatus === 'missed') return t('routines.finished.missed');
  if (routine.lastStatus === 'failed') return t('routines.finished.failed');
  if (!routine.lastRunAt) return t('routines.finished.passed');
  return t(routine.kind === 'reminder' ? 'routines.finished.reminded' : 'routines.finished.ran');
}

/** What the button to an item's own task says: only a GitHub item's task is a fix (修复). */
export const viewTaskLabel = (item: Pick<NeedsYouItem, 'source'>): string =>
  t(item.source === 'github' ? 'needsYou.viewFix' : 'needsYou.viewTask');

export function suggestedAction(
  item: NeedsYouItem,
  task: Task | undefined,
  brief: Routine | undefined,
  canAsk: boolean,
): SuggestedAction | undefined {
  if (task && !ended(task)) return 'view-fix';
  if (item.action === 'fix-ci') return 'fix-ci';
  if (brief) return 'keep-brief';
  if (item.source === 'github' && canAsk) return 'ask';
  if (isNoticeItem(item)) return 'acknowledge';
  return undefined;
}

/** The latest question about an approval card, and what the assistant said after it. */
export function cardQuestionThread(
  conversation: ConversationState | undefined,
  approvalId: string,
): { question: ChatMessage; answer: string | undefined; latest: boolean } | undefined {
  if (!conversation) return undefined;
  const { messages } = conversation;
  const at = messages.findLastIndex(
    (m) => m.role === 'user' && m.about?.kind === 'approval' && m.about.id === approvalId,
  );
  if (at < 0) return undefined;
  const after = messages.slice(at + 1);
  const next = after.findIndex((m) => m.role === 'user');
  const replies = (next < 0 ? after : after.slice(0, next)).filter(
    (m) => m.role === 'assistant' && m.text,
  );
  return { question: messages[at]!, answer: replies.at(-1)?.text, latest: next < 0 };
}

/** Whether the person can ask the assistant now: it has a model set up. */
export const canAskAssistant = (conversation: ConversationState | undefined): boolean =>
  conversation?.runtime !== undefined;

export interface AssistantSegment {
  /** Underlying ChatMessage id for this segment (last merged id when consecutive text blocks combine). */
  id: number;
  /** Reply text emitted in this segment. */
  text: string;
  /** Tool calls emitted after this segment's text (including immediately following pure-activity turns). */
  activity: ChatActivity[];
}

export type ConversationEntry =
  | { kind: 'message'; message: ChatMessage }
  | {
      kind: 'assistant';
      /** Stable key: id of the primary (last) message in this grouped assistant response. */
      id: number;
      /** All underlying ChatMessage ids merged into this grouped assistant entry. */
      messageIds: number[];
      /** ISO timestamp of the primary (last) message in this grouped assistant response. */
      at: string;
      /** Tool calls that ran before the reply text (from preceding pure-activity turns). */
      leadingActivity: ChatActivity[];
      /** The assistant's combined reply text across all merged segments, if any. */
      text: string;
      /** Ordered text + tool-activity segments within this single assistant response. */
      segments: AssistantSegment[];
      /** Tool calls emitted alongside or after text across the merged turns, if any. */
      trailingActivity: ChatActivity[];
      /** Failure message, if this turn failed. */
      error?: string;
      /** Deduplicated task ids referenced or started across the merged turns. */
      taskIds: string[];
      /** Deduplicated images or files attached across the merged assistant turns, if any. */
      attachments?: ChatAttachment[];
    };

/** ISO timestamp of any grouped conversation entry (for day dividers and quiet timestamps). */
export function entryAt(entry: ConversationEntry): string {
  return entry.kind === 'message' ? entry.message.at : entry.at;
}

export interface GroupedConversation {
  entries: ConversationEntry[];
  /**
   * Completed tool calls from trailing pure-activity messages while the assistant is still
   * replying, so the live streaming view merges them smoothly with the active draft step.
   */
  livePrefixActivity: ChatActivity[];
  /** Any taskIds from those trailing pure-activity messages while still replying. */
  livePrefixTaskIds: string[];
}

const dedupe = (ids: string[]): string[] => [...new Set(ids)];

/**
 * Group consecutive assistant turns (including multi-segment text + tool-call chains and leading
 * pure-activity turns) into one calm conversation entry so web and mobile render a single action
 * bar at the end of the assistant's reply instead of repeating actions under every paragraph
 * (DESIGN 4, 15).
 */
export function groupConversation(messages: ChatMessage[], replying = false): GroupedConversation {
  const entries: ConversationEntry[] = [];

  type ActiveAssistant = {
    id: number | undefined;
    at: string | undefined;
    messageIds: number[];
    leadingActivity: ChatActivity[];
    segments: AssistantSegment[];
    trailingPendingActivity: ChatActivity[];
    trailingPendingTaskIds: string[];
    trailingPendingMessageIds: number[];
    trailingPendingAttachments: ChatAttachment[];
    trailingPendingId: number | undefined;
    trailingPendingAt: string | undefined;
    error: string | undefined;
    taskIds: string[];
    attachments: ChatAttachment[];
  };

  let current: ActiveAssistant | undefined;

  const dedupeAttachments = (list: ChatAttachment[]): ChatAttachment[] => {
    const seen = new Set<string>();
    const out: ChatAttachment[] = [];
    for (const att of list) {
      if (seen.has(att.id)) continue;
      seen.add(att.id);
      out.push(att);
    }
    return out;
  };

  const absorbPending = (group: ActiveAssistant) => {
    if (group.trailingPendingActivity.length === 0 && group.trailingPendingAttachments.length === 0)
      return;
    if (group.segments.length === 0) {
      group.leadingActivity.push(...group.trailingPendingActivity);
    } else {
      group.segments[group.segments.length - 1]!.activity.push(...group.trailingPendingActivity);
    }
    group.messageIds.push(...group.trailingPendingMessageIds);
    group.taskIds.push(...group.trailingPendingTaskIds);
    group.attachments.push(...group.trailingPendingAttachments);
    if (group.id === undefined) group.id = group.trailingPendingId;
    if (group.at === undefined || group.segments.length === 0) {
      group.at = group.trailingPendingAt ?? group.at;
    }
    group.trailingPendingActivity = [];
    group.trailingPendingTaskIds = [];
    group.trailingPendingMessageIds = [];
    group.trailingPendingAttachments = [];
    group.trailingPendingId = undefined;
    group.trailingPendingAt = undefined;
  };

  const emitGroup = (group: ActiveAssistant) => {
    if (group.id === undefined || group.at === undefined) return;
    const text = group.segments
      .map((seg) => seg.text)
      .filter((part) => part.trim().length > 0)
      .join('\n\n');
    const trailingActivity = group.segments.flatMap((seg) => seg.activity);
    const attachments = dedupeAttachments(group.attachments);
    entries.push({
      kind: 'assistant',
      id: group.id,
      messageIds: group.messageIds,
      at: group.at,
      leadingActivity: group.leadingActivity,
      text,
      segments: group.segments,
      trailingActivity,
      ...(group.error ? { error: group.error } : {}),
      taskIds: dedupe(group.taskIds),
      ...(attachments.length > 0 ? { attachments } : {}),
    });
  };

  const flushCurrent = () => {
    if (!current) return;
    absorbPending(current);
    emitGroup(current);
    current = undefined;
  };

  for (const message of messages) {
    if (message.role !== 'assistant') {
      flushCurrent();
      entries.push({ kind: 'message', message });
      continue;
    }
    current ??= {
      id: undefined,
      at: undefined,
      messageIds: [],
      leadingActivity: [],
      segments: [],
      trailingPendingActivity: [],
      trailingPendingTaskIds: [],
      trailingPendingMessageIds: [],
      trailingPendingAttachments: [],
      trailingPendingId: undefined,
      trailingPendingAt: undefined,
      error: undefined,
      taskIds: [],
      attachments: [],
    };
    const hasText = Boolean(message.text.trim());
    const hasError = Boolean(message.error);
    const acts = message.activity ?? [];
    const tids = message.taskIds ?? [];
    const atts = message.attachments ?? [];
    if (!hasText && !hasError && acts.length > 0) {
      current.trailingPendingActivity.push(...acts);
      current.trailingPendingTaskIds.push(...tids);
      current.trailingPendingMessageIds.push(message.id);
      current.trailingPendingAttachments.push(...atts);
      current.trailingPendingId ??= message.id;
      current.trailingPendingAt = message.at;
      continue;
    }
    absorbPending(current);
    current.id = message.id;
    current.at = message.at;
    current.messageIds.push(message.id);
    current.taskIds.push(...tids);
    current.attachments.push(...atts);
    if (hasError) current.error = message.error;
    if (hasText) {
      const prevSeg = current.segments.at(-1);
      if (prevSeg && prevSeg.activity.length === 0) {
        prevSeg.id = message.id;
        prevSeg.text = `${prevSeg.text}\n\n${message.text}`;
        prevSeg.activity.push(...acts);
      } else {
        current.segments.push({ id: message.id, text: message.text, activity: [...acts] });
      }
    } else if (acts.length > 0) {
      if (current.segments.length > 0) {
        current.segments[current.segments.length - 1]!.activity.push(...acts);
      } else {
        current.leadingActivity.push(...acts);
      }
    }
  }

  if (current) {
    if (replying && current.trailingPendingActivity.length > 0) {
      const livePrefixActivity = current.trailingPendingActivity;
      const livePrefixTaskIds = dedupe(current.trailingPendingTaskIds);
      current.trailingPendingActivity = [];
      current.trailingPendingTaskIds = [];
      current.trailingPendingMessageIds = [];
      current.trailingPendingId = undefined;
      current.trailingPendingAt = undefined;
      emitGroup(current);
      return { entries, livePrefixActivity, livePrefixTaskIds };
    }
    flushCurrent();
  }
  return { entries, livePrefixActivity: [], livePrefixTaskIds: [] };
}

/**
 * Filter out superseded pre-tool intermediate narration segments once a settled final reply exists
 * (matching DESIGN 4 for Task turns):
 * - While the assistant is still replying, or when there is only one segment, or when no text
 *   segment follows the last tool-calling segment, all segments stay visible so live progress and
 *   partial findings are never lost.
 * - Once a settled reply has trailing text after its last tool-calling segment, return only those
 *   concluding segment(s) so pre-tool promises never contradict the final outcome.
 */
export function selectVisibleAssistantSegments(
  segments: readonly AssistantSegment[],
  options: { settled?: boolean } = {},
): readonly AssistantSegment[] {
  if (!options.settled || segments.length <= 1) return segments;
  let lastToolIndex = -1;
  for (let i = 0; i < segments.length; i++) {
    if ((segments[i]?.activity.length ?? 0) > 0) lastToolIndex = i;
  }
  if (lastToolIndex < 0) return segments;
  const trailing = segments.slice(lastToolIndex + 1).filter((seg) => seg.text.trim().length > 0);
  return trailing.length > 0 ? trailing : segments;
}

/**
 * Shared state machine for editable confirm-floor approval cards across web and mobile.
 * Separates editing mode (`editing`) from committed user edits (`saved`) so clicking "改好了"
 * preserves the edited content instead of reverting to the original draft.
 */
export interface ApprovalEditState {
  readonly editing: boolean;
  /** Latest confirmed edit (undefined when still identical to `approval.preview`). */
  readonly saved: string | undefined;
  /** Active textarea text while `editing` is true. */
  readonly input: string | undefined;
}

export const INITIAL_APPROVAL_EDIT: ApprovalEditState = {
  editing: false,
  saved: undefined,
  input: undefined,
};

export function beginApprovalEdit(state: ApprovalEditState, preview: string): ApprovalEditState {
  return {
    editing: true,
    saved: state.saved,
    input: state.saved ?? preview,
  };
}

export function updateApprovalEdit(state: ApprovalEditState, nextInput: string): ApprovalEditState {
  return {
    ...state,
    input: nextInput,
  };
}

export function finishApprovalEdit(
  state: ApprovalEditState,
  preview: string,
): { ok: true; state: ApprovalEditState } | { ok: false; state: ApprovalEditState } {
  const trimmed = (state.input ?? '').trim();
  if (!trimmed) return { ok: false, state };
  return {
    ok: true,
    state: {
      editing: false,
      saved: trimmed === preview ? undefined : trimmed,
      input: undefined,
    },
  };
}

export function cancelApprovalEdit(state: ApprovalEditState): ApprovalEditState {
  return {
    editing: false,
    saved: state.saved,
    input: undefined,
  };
}

export function approvalDisplayPreview(state: ApprovalEditState, preview: string): string {
  return state.saved ?? preview;
}

export function isApprovalEdited(state: ApprovalEditState, preview: string): boolean {
  return state.saved !== undefined && state.saved !== preview;
}

export function approvalSubmitContent(
  state: ApprovalEditState,
  preview: string,
): { empty: true } | { empty: false; content?: string } {
  const raw = state.editing ? (state.input ?? '') : (state.saved ?? preview);
  const trimmed = raw.trim();
  if ((state.editing || state.saved !== undefined) && !trimmed) {
    return { empty: true };
  }
  return trimmed !== preview ? { empty: false, content: trimmed } : { empty: false };
}

const LOW_SIGNAL_TOOLS = new Set(['list_tasks', 'list_needs_you', 'list_routines']);

export interface ActivitySummary {
  total: number;
  failedCount: number;
  waitingCount: number;
  runningCount: number;
  state: 'running' | 'failed' | 'waiting' | 'done';
  highlight: ChatActivity;
  totalDurationMs?: number;
}

/** Pick the overall status, key step label and total duration for a collapsed activity group. */
export function summarizeActivity(activities: ChatActivity[]): ActivitySummary | undefined {
  if (activities.length === 0) return undefined;
  const running = activities.filter((a) => a.status === 'running');
  const failed = activities.filter((a) => a.status === 'failed');
  const waiting = activities.filter((a) => a.status === 'waiting');
  const state: ActivitySummary['state'] =
    running.length > 0
      ? 'running'
      : failed.length > 0
        ? 'failed'
        : waiting.length > 0
          ? 'waiting'
          : 'done';

  let highlight: ChatActivity;
  if (running.length > 0) highlight = running.at(-1)!;
  else if (failed.length > 0) highlight = failed.at(-1)!;
  else if (waiting.length > 0) highlight = waiting.at(-1)!;
  else {
    const specific = [...activities].reverse().find((a) => !LOW_SIGNAL_TOOLS.has(a.tool));
    highlight = specific ?? activities.at(-1)!;
  }

  let sum = 0;
  let hasDuration = false;
  for (const a of activities) {
    if (typeof a.durationMs === 'number' && Number.isFinite(a.durationMs) && a.durationMs >= 0) {
      sum += a.durationMs;
      hasDuration = true;
    }
  }
  return {
    total: activities.length,
    failedCount: failed.length,
    waitingCount: waiting.length,
    runningCount: running.length,
    state,
    highlight,
    ...(hasDuration ? { totalDurationMs: sum } : {}),
  };
}

const SEARCH_PHASE_TOOLS = new Set([
  'web_search',
  'web_fetch',
  'read_github_item',
  'read_github_file',
  'search_github_issues',
  'search_github_code',
  'list_github_repos',
  'list_github_runs',
  'search_history',
  'read_history',
  'read_task',
  'list_task_files',
  'read_task_file',
  'read_task_diff',
]);

const COMPUTE_PHASE_TOOLS = new Set(['start_task']);

const THINKING_PHASE_TOOLS = new Set([
  'get_status',
  'list_needs_you',
  'list_tasks',
  'list_routines',
  'list_audit',
  'list_grants',
  'read_memory',
  'read_routine_report',
  'list_skills',
  'read_skill',
]);

export type LiveReplyPhaseKind = 'thinking' | 'searching' | 'computing' | 'working';

export interface LiveReplyPhase {
  kind: LiveReplyPhaseKind;
  /** Calm, plain-language phase label shown only after the initial pure-motion window. */
  label: string;
  /** True while a tool call is actively executing (even if partial draft text already streamed). */
  hasRunningTool: boolean;
  /** ISO start timestamp of the active running tool, when present. */
  startedAt?: string;
}

/**
 * Derive a calm, tool-agnostic live reply phase for the conversation eating-leaf indicator
 * (DESIGN 1.1, 4, 11, 15). Never exposes internal tool names or rapid lookup churn.
 */
export function resolveLiveReplyPhase(
  activities: readonly ChatActivity[] | undefined,
): LiveReplyPhase {
  const running = activities
    ? [...activities].reverse().find((step) => step.status === 'running')
    : undefined;
  if (!running) {
    return {
      kind: 'thinking',
      label: t('assistant.livePhase.thinking'),
      hasRunningTool: false,
    };
  }
  const tool = running.tool;
  let kind: LiveReplyPhaseKind;
  if (COMPUTE_PHASE_TOOLS.has(tool)) {
    kind = 'computing';
  } else if (
    SEARCH_PHASE_TOOLS.has(tool) ||
    /^(?:web_|search_|fetch_|github_(?:get|list|search)_)/.test(tool)
  ) {
    kind = 'searching';
  } else if (THINKING_PHASE_TOOLS.has(tool)) {
    kind = 'thinking';
  } else {
    kind = 'working';
  }
  return {
    kind,
    label: t(`assistant.livePhase.${kind}`),
    hasRunningTool: true,
    ...(running.startedAt ? { startedAt: running.startedAt } : {}),
  };
}

function classifyTaskPhaseText(text: string): LiveReplyPhaseKind {
  if (
    /读|查|搜|浏览|抓取|检索|文档|\bread\b|\bsearch\b|\bgrep\b|\bglob\b|\bfind\b|\bfetch\b|\bweb\b/i.test(
      text,
    )
  ) {
    return 'searching';
  }
  if (/计算|统计|分析数据|\bcompute\b|\bcalc\b/i.test(text)) {
    return 'computing';
  }
  if (/思考|准备|排队|\bthink\b|\bqueue\b|\bprepar/i.test(text)) {
    return 'thinking';
  }
  return 'working';
}

/**
 * Derive a calm, tool-agnostic live phase for an active task turn, mirroring Conversation's
 * `resolveLiveReplyPhase` (DESIGN 1.1, 4, 11, 15). Avoids rapid step-title churn while signaling
 * the active phase (`思考中` / `查资料中` / `计算中` / `处理中`).
 */
export function resolveTaskLivePhase(input: {
  task: Pick<Task, 'status' | 'currentStep' | 'startedAt' | 'createdAt'>;
  steps?: readonly TaskStep[] | undefined;
  drafts?: Readonly<Record<string, TaskDraft>> | undefined;
  turn?: number | undefined;
}): LiveReplyPhase {
  const { task, steps, drafts, turn } = input;
  const toolSteps = filterToolSteps([...(steps ?? [])]);
  const scopedSteps =
    turn !== undefined && toolSteps.some((s) => s.turn !== undefined)
      ? toolSteps.filter((s) => s.turn === turn)
      : toolSteps;

  const runningTool = [...scopedSteps].reverse().find((s) => s.status === 'running');
  if (runningTool) {
    const category = inferTaskStepCategory(runningTool);
    const kind: LiveReplyPhaseKind =
      category === 'read' || category === 'search' || category === 'web'
        ? 'searching'
        : category === 'edit' || category === 'command' || category === 'mcp'
          ? 'working'
          : classifyTaskPhaseText(cleanStepTitle(runningTool.title));
    return {
      kind,
      label: t(`assistant.livePhase.${kind}`),
      hasRunningTool: true,
      startedAt: runningTool.at,
    };
  }

  const hasActiveThought = Object.values(drafts ?? {}).some(
    (d) => !d.done && d.kind === 'thought' && (turn === undefined || d.turn === turn),
  );
  if (hasActiveThought || task.status === 'queued') {
    return {
      kind: 'thinking',
      label: t('assistant.livePhase.thinking'),
      hasRunningTool: false,
    };
  }

  const currentClean = task.currentStep ? cleanStepTitle(task.currentStep) : '';
  const lastStepClean = scopedSteps.length > 0 ? cleanStepTitle(scopedSteps.at(-1)!.title) : '';
  if (currentClean && currentClean !== lastStepClean) {
    const kind = classifyTaskPhaseText(currentClean);
    return {
      kind,
      label: t(`assistant.livePhase.${kind}`),
      hasRunningTool: false,
    };
  }

  return {
    kind: 'thinking',
    label: t('assistant.livePhase.thinking'),
    hasRunningTool: false,
  };
}

/**
 * Resolve tool-activity rows shown on a settled assistant conversation entry (DESIGN 1.1, 4, 17.4):
 * - Settled conversation replies never show inline tool-call trees (routine or failed), so
 *   transient exploratory errors never clutter the conversation; the assistant's reply, turn
 *   error recovery, approval cards, task cards, and Audit already surface every outcome and effect.
 */
export function resolveConversationActivities(
  _activities: readonly ChatActivity[],
  _options: {
    proposals?: readonly TaskProposal[] | undefined;
    taskIds?: readonly string[] | undefined;
    approvals?: Readonly<Record<string, Approval>> | undefined;
  } = {},
): ChatActivity[] {
  return [];
}

/** Compact duration for tool execution rows; omits sub-50ms local reads to stay quiet. */
export function formatActivityDuration(ms: number | undefined): string | undefined {
  if (ms === undefined || !Number.isFinite(ms) || ms < 50) return undefined;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const totalSeconds = Math.round(ms / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
}

/** Split routines into enabled (in scheduled order) and paused, matching Tasks grouping. */
export function groupRoutines(routines: Routine[]): { active: Routine[]; paused: Routine[] } {
  const active: Routine[] = [];
  const paused: Routine[] = [];
  for (const routine of routines) {
    if (routine.enabled) active.push(routine);
    else paused.push(routine);
  }
  return { active, paused };
}

/**
 * Turn potentially long Markdown routine text or lastResult into a calm single-paragraph preview
 * suitable for 2-line clamping in the Routines list (DESIGN 1.1, 15).
 */
export function routinePreview(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const cleaned = raw
    .replace(/```[\s\S]*?```/g, (block) =>
      block
        .replace(/^```[^\n]*\n?/, '')
        .replace(/\n?```$/, '')
        .trim(),
    )
    .replace(/^\s*\|?[\s:|-]+\|\s*$/gm, '')
    .replace(/^\s*(?:[-*_]\s*){3,}$/gm, '')
    .replace(/^\s*\|(.+)\|\s*$/gm, (_match, row: string) =>
      row
        .split('|')
        .map((cell) => cell.trim())
        .filter(Boolean)
        .join(' · '),
    )
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^>\s?/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/[*_`~]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned || undefined;
}

const GENERIC_REPORT_HEADINGS = new Set([
  '结论',
  '核心结论',
  '本期结论',
  '今日结论',
  '总结',
  '摘要',
  '核心摘要',
  '概览',
  '要点',
  '重点',
  'conclusion',
  'summary',
  'overview',
  'tldr',
  'tl;dr',
  'key takeaways',
  'highlights',
]);

const REPORT_TABLE_OR_RULE_RE = /^(?:\||(?:[-*_]\s*){3,}$)/;
const REPORT_HEADING_RE = /^#{1,6}\s+/;

function trimTrailingChars(text: string, chars: string): string {
  let end = text.length;
  while (end > 0 && chars.includes(text[end - 1]!)) {
    end -= 1;
  }
  return end === text.length ? text : text.slice(0, end);
}

/** Strip trailing Chinese period ("。") on single-line titles/conclusions; keep body paragraphs intact. */
export function stripTrailingPeriod(text: string): string {
  return trimTrailingChars(text.trim(), '\u3002');
}

function isGenericReportHeading(rawLine: string, cleaned: string): boolean {
  const normalized = trimTrailingChars(cleaned.trim(), ':：\u3002.\uff01!').toLowerCase();
  if (!normalized) return false;
  if (GENERIC_REPORT_HEADINGS.has(normalized)) return true;
  if (REPORT_HEADING_RE.test(rawLine)) {
    const withoutPrefix = normalized.replace(
      /^(?:\d+[.、)\s]+|[一二三四五六七八九十]+[、.\s]+)/,
      '',
    );
    if (GENERIC_REPORT_HEADINGS.has(withoutPrefix)) return true;
  }
  return false;
}

/**
 * Split a routine result into a headline ("先看结论") and optional detail body ("再看细节").
 * Skips bare generic leading section headings (such as "## 结论" or "**摘要：**") when body text
 * follows so neither the report page display title nor routine list rows render just "结论".
 */
export function splitReportResult(raw: string | undefined): {
  headline: string;
  detail: string | undefined;
  /** Remaining Markdown from the headline line onward (with any leading generic heading removed). */
  body?: string | undefined;
} {
  if (!raw || !raw.trim()) return { headline: '', detail: undefined };
  const lines = raw.split(/\r?\n/);
  let idx = lines.findIndex((line) => line.trim().length > 0);
  if (idx < 0) return { headline: '', detail: undefined };

  const firstRaw = lines[idx]!.trim();
  const firstCleaned = stripTrailingPeriod(routinePreview(firstRaw) ?? firstRaw);
  const restAfterFirst = lines
    .slice(idx + 1)
    .join('\n')
    .trim();

  if (restAfterFirst && isGenericReportHeading(firstRaw, firstCleaned)) {
    const nextOffset = lines.slice(idx + 1).findIndex((line) => line.trim().length > 0);
    if (nextOffset >= 0) {
      idx = idx + 1 + nextOffset;
    }
  }

  const lineRaw = lines[idx]!.trim();
  const bodyFromIdx = lines.slice(idx).join('\n').trim();
  if (REPORT_TABLE_OR_RULE_RE.test(lineRaw) || (idx > 0 && REPORT_HEADING_RE.test(lineRaw))) {
    return { headline: '', detail: bodyFromIdx || undefined, body: bodyFromIdx || undefined };
  }

  const headline = stripTrailingPeriod(routinePreview(lineRaw) ?? lineRaw);
  const detail = lines
    .slice(idx + 1)
    .join('\n')
    .trim();
  return {
    headline,
    detail: detail || undefined,
    body: bodyFromIdx || undefined,
  };
}

const EXPANDABLE_CHARS = 72;

/** Whether a routine's instruction or last run output benefits from an expanded detail view. */
export function hasExpandableRoutineContent(routine: Routine): boolean {
  const fields = [routine.text, routine.lastResult].filter((v): v is string => Boolean(v?.trim()));
  return fields.some((field) => field.includes('\n') || field.trim().length > EXPANDABLE_CHARS);
}

/**
 * Resolve the routine kind for a conversation notice message (preferring the persisted
 * `routineKind` field and falling back to the current routines list for older messages).
 */
export function routineMessageKind(
  message: ChatMessage,
  routines?: readonly Routine[],
): RoutineKind | undefined {
  if (!message.routineId) return undefined;
  if (message.routineKind) return message.routineKind;
  return routines?.find((r) => r.id === message.routineId)?.kind;
}

const MESSAGE_QUOTE_MAX = 72;

/** A report's id in a `ChatAbout`: `<routineId>/<runId>`. */
export const reportRefId = (routineId: string, runId: string): string => `${routineId}/${runId}`;

export function parseReportRef(id: string): { routineId: string; runId: string } {
  const cut = id.indexOf('/');
  return cut < 0
    ? { routineId: id, runId: '' }
    : { routineId: id.slice(0, cut), runId: id.slice(cut + 1) };
}

/** A routine report as what a message is about; the daemon names it the same way. */
export function reportAbout(routine: Pick<Routine, 'id' | 'title'>, runId: string, at: string) {
  const date = new Date(at);
  const pad = (n: number) => String(n).padStart(2, '0');
  return {
    kind: 'report',
    id: reportRefId(routine.id, runId),
    title: t('routine.report.title', {
      title: routine.title,
      month: date.getMonth() + 1,
      day: date.getDate(),
      time: `${pad(date.getHours())}:${pad(date.getMinutes())}`,
    }),
  } satisfies ChatAbout;
}

/**
 * A reminder whose time has come. Along with decisions and urgent findings it is the only thing
 * that sends a system notification (PRODUCT 3.3); a check that was missed only waits in Needs you.
 */
export const isReminderItem = (item: NeedsYouItem): boolean =>
  item.source === 'routine' && item.kind === 'event' && item.url === '/assistant';

/** Something Quokka was watching that changed and should not wait (PRODUCT 3.3). */
export const isUrgentFindingItem = (item: NeedsYouItem): boolean =>
  item.kind === 'event' && item.notify === true;

export type RoutineWithReport = Routine & { report: NonNullable<Routine['report']> };

/**
 * The routines that show in the Quokka panel (DESIGN 2), one row each however often they ran:
 * reports not read yet first, then the newest. A paused or finished one stays until it is read.
 */
export function routineReports(routines: readonly Routine[] | undefined): RoutineWithReport[] {
  return (routines ?? [])
    .filter((r): r is RoutineWithReport => Boolean(r.report && (r.enabled || r.report.unread)))
    .sort(
      (a, b) =>
        Number(b.report.unread) - Number(a.report.unread) || b.report.at.localeCompare(a.report.at),
    );
}

/** Whether a report came that nobody has opened on any device. It is never counted (DESIGN 2). */
export const hasNewReport = (routines: readonly Routine[] | undefined): boolean =>
  (routines ?? []).some((r) => r.report?.unread === true);

/** Convert a UI `ChatAbout` reference into the wire shape accepted by `POST /assistant/messages`. */
export function chatAboutRef(about: ChatAbout): NonNullable<NewChatMessage['about']> {
  if (about.kind === 'approval') return { approvalId: about.id };
  if (about.kind === 'task') return { taskId: about.id };
  if (about.kind === 'message') return { messageId: Number(about.id) };
  if (about.kind === 'report') return { report: parseReportRef(about.id) };
  return { itemId: about.id };
}

/** Calm single-line summary for a quoted message in the composer and above sent replies. */
export function messageQuoteTitle(
  input: { text?: string; routineTitle?: string },
  fallback: string,
  max = MESSAGE_QUOTE_MAX,
): string {
  const preview = routinePreview(input.text);
  const raw = input.routineTitle
    ? preview && preview !== input.routineTitle
      ? `${input.routineTitle} · ${preview}`
      : input.routineTitle
    : (preview ?? fallback);
  if (raw.length <= max) return raw;
  return `${raw.slice(0, max - 1).trimEnd()}…`;
}

export interface TaskTurnEntry {
  turn: TaskTurn;
  /** Tool steps scoped strictly to this turn (Turn 1 absorbs legacy steps without `turn`). */
  toolSteps: TaskStep[];
  /** True for the latest turn in this task. */
  isLatest: boolean;
  /** True when this turn is currently queued or running without a reply yet. */
  isInFlight: boolean;
  /** True when this turn is the latest turn and the task is waiting on an approval. */
  isWaiting: boolean;
}

export interface TaskTurnView {
  /** Chronological turns (synthesizing Turn 1 for legacy tasks with no turn rows). */
  turns: TaskTurn[];
  /** Chronological turn entries paired with per-turn tool steps and live flags. */
  turnEntries: TaskTurnEntry[];
  /** Follow-up turns after Turn 1, strictly chronological. */
  followUps: TaskTurn[];
  /** Turn 1's reply shown in the top Conclusion card (never overwritten by later follow-ups). */
  initialReply: string | undefined;
  /** Whether this task has follow-up turns beyond Turn 1. */
  isMultiTurn: boolean;
  /** 1-based number of the latest turn. */
  activeTurnNum: number;
  /** Steps belonging to the active turn (multi-turn) or all steps (single-turn). */
  activeTurnSteps: TaskStep[];
  /** Whether the latest follow-up turn is queued or running without a reply yet. */
  activeFollowUpInFlight: boolean;
  /** Live step label to display beneath an active follow-up turn while queued or working. */
  activeStepLabel: string | undefined;
}

/**
 * Shared chronological turn view-model for Web and Mobile task detail screens (DESIGN 4, 15).
 * Keeps Turn 1 at the top, preserves every follow-up turn's prompt, reply and per-turn tool steps
 * in chronological order below, and anchors live progress beneath the active turn.
 */
export function taskTurnView(
  task: Task,
  turns: readonly TaskTurn[] | undefined,
  steps: readonly TaskStep[] | undefined,
): TaskTurnView {
  const over = ended(task);
  const baseTurns: TaskTurn[] =
    turns && turns.length > 0
      ? [...turns]
      : [
          {
            num: 1,
            at: task.createdAt,
            prompt: task.goal,
            ...(task.summary ? { reply: task.summary } : {}),
            ...(over ? { finishedAt: task.updatedAt } : {}),
          },
        ];

  // If the task just finished and SSE delivered the new summary before GET /turns resolved,
  // surface that summary directly beneath the latest follow-up bubble with zero blank gap.
  const last = baseTurns.at(-1);
  const resolvedTurns =
    baseTurns.length > 1 &&
    task.status === 'done' &&
    last &&
    !last.reply &&
    task.summary &&
    // Until the daemon starts a follow-up just sent, the summary is still an earlier turn's.
    !baseTurns.slice(0, -1).some((turn) => turn.reply === task.summary)
      ? [...baseTurns.slice(0, -1), { ...last, reply: task.summary }]
      : baseTurns;

  const isMultiTurn = resolvedTurns.length > 1;
  const latestReply = resolvedTurns.at(-1)?.reply ?? task.summary;
  const initialReply = isMultiTurn ? resolvedTurns[0]?.reply : latestReply;
  const activeTurnNum = resolvedTurns.at(-1)?.num ?? 1;
  const allToolSteps = filterToolSteps([...(steps ?? [])]);
  const firstTurnNum = resolvedTurns[0]?.num ?? 1;

  const stepsByTurn = new Map<number, TaskStep[]>();
  for (const step of allToolSteps) {
    const bucket = isMultiTurn ? (step.turn ?? firstTurnNum) : firstTurnNum;
    const list = stepsByTurn.get(bucket);
    if (list) list.push(step);
    else stepsByTurn.set(bucket, [step]);
  }

  const activeTurnSteps = isMultiTurn
    ? (steps ?? []).filter((step) => step.turn === activeTurnNum)
    : [...(steps ?? [])];
  const lastResolved = resolvedTurns.at(-1);
  const activeFollowUpInFlight =
    isMultiTurn && (task.status === 'queued' || task.status === 'running') && !lastResolved?.reply;
  const activeStepLabel =
    task.currentStep ??
    (task.status === 'queued'
      ? t('task.status.queued')
      : task.status === 'running'
        ? t('task.step.working')
        : undefined);

  const openTurns = openTurnNums(task, resolvedTurns);
  const turnEntries: TaskTurnEntry[] = resolvedTurns.map((turn) => {
    const isLatest = turn.num === activeTurnNum;
    return {
      turn,
      toolSteps: stepsByTurn.get(turn.num) ?? [],
      isLatest,
      isInFlight:
        openTurns.has(turn.num) &&
        (task.status === 'queued' || task.status === 'running') &&
        !turn.reply,
      isWaiting: openTurns.has(turn.num) && task.status === 'waiting',
    };
  });

  return {
    turns: resolvedTurns,
    turnEntries,
    followUps: resolvedTurns.slice(1),
    initialReply,
    isMultiTurn,
    activeTurnNum,
    activeTurnSteps,
    activeFollowUpInFlight,
    activeStepLabel,
  };
}

/** Infer a semantic tool-step category for signal-filtered grouping, falling back for legacy steps. */
export function inferTaskStepCategory(
  step: Pick<TaskStep, 'kind' | 'category' | 'title'>,
): TaskStepCategory | undefined {
  if (step.kind !== 'tool') return undefined;
  if (step.category) return step.category;
  const title = cleanStepTitle(step.title);
  if (title.startsWith(t('worker.step.read', { title: '' }))) return 'read';
  if (title.startsWith(t('worker.step.search', { title: '' }))) return 'search';
  if (title.startsWith(t('worker.step.edit', { title: '' }))) return 'edit';
  if (title.startsWith(t('worker.step.execute', { title: '' }))) return 'command';
  if (title.startsWith(t('worker.step.fetch', { title: '' }))) return 'web';
  const lower = title.toLowerCase();
  if (lower.startsWith('read ') || lower.startsWith('读取')) return 'read';
  if (
    lower.startsWith('search') ||
    lower.startsWith('grep') ||
    lower.startsWith('glob') ||
    lower.startsWith('find') ||
    lower.startsWith('搜索') ||
    lower.startsWith('查找')
  ) {
    return 'search';
  }
  if (
    lower.startsWith('edit') ||
    lower.startsWith('write') ||
    lower.startsWith('patch') ||
    lower.startsWith('修改') ||
    lower.startsWith('写入')
  ) {
    return 'edit';
  }
  if (
    lower.startsWith('bash') ||
    lower.startsWith('run') ||
    lower.startsWith('exec') ||
    lower.startsWith('运行') ||
    lower.startsWith('执行')
  ) {
    return 'command';
  }
  if (
    lower.startsWith('web') ||
    lower.startsWith('fetch') ||
    lower.startsWith('http') ||
    lower.startsWith('浏览') ||
    lower.startsWith('抓取')
  ) {
    return 'web';
  }
  if (lower.startsWith('mcp') || lower.includes('mcp:')) return 'mcp';
  return undefined;
}

export type TaskSessionBlock =
  | { kind: 'thought'; id: string; text: string; streaming?: boolean; stepId?: number }
  | {
      kind: 'text';
      id: string;
      text: string;
      streaming?: boolean;
      stepId?: number;
      fromReplyFallback?: boolean;
    }
  | {
      kind: 'tool-group';
      id: string;
      steps: TaskStep[];
      running: boolean;
      failedCount: number;
      liveOutputs?: Record<number, string>;
    };

export interface TaskSessionTurn {
  turn: TaskTurn;
  isFirst: boolean;
  isLatest: boolean;
  isInFlight: boolean;
  isWaiting: boolean;
  /**
   * True when this turn finished normally (not in flight, not paused mid-turn on an approval,
   * and not stopped/failed), so the main stream shows only its final conclusion block while
   * intermediate narration and thoughts live in the Execution Steps inspector (DESIGN 4).
   */
  isSettled: boolean;
  blocks: TaskSessionBlock[];
}

export interface TaskSessionStream {
  turns: TaskSessionTurn[];
  activeTurnNum: number;
  hasStreamingDraft: boolean;
}

/**
 * Build the interleaved single-session timeline for a task (DESIGN 4):
 * - Every turn has its user message followed by chronologically interleaved `thought`, `text`,
 *   and collapsed `tool-group` blocks (grouping every contiguous run of tool calls into one quiet
 *   conversation-style disclosure row instead of flattening each tool call into its own card).
 * - Live `task.draft` items attach to the active turn (and `tool_output` drafts attach to their
 *   matching running tool step inside its `tool-group`).
 * - Historical tasks without persisted `kind: 'text'` steps seamlessly fall back to `turn.reply`.
 */
export function buildTaskSessionStream(input: {
  task: Task;
  turns: readonly TaskTurn[] | undefined;
  steps: readonly TaskStep[] | undefined;
  drafts?: Readonly<Record<string, TaskDraft>> | undefined;
}): TaskSessionStream {
  const { task, turns, steps, drafts } = input;
  const view = taskTurnView(task, turns, steps);
  const shownMessageTitles = new Set([
    t('task.step.instruction'),
    t('task.step.reply'),
    t('task.step.replyBefore'),
  ]);
  const firstTurnNum = view.turns[0]?.num ?? 1;
  const orderedSteps = [...(steps ?? [])]
    .filter((step) => !(step.kind === 'message' && shownMessageTitles.has(step.title)))
    .sort((a, b) => a.id - b.id);

  const stepsByTurn = new Map<number, TaskStep[]>();
  for (const step of orderedSteps) {
    const bucket = view.isMultiTurn ? (step.turn ?? firstTurnNum) : firstTurnNum;
    const list = stepsByTurn.get(bucket);
    if (list) list.push(step);
    else stepsByTurn.set(bucket, [step]);
  }

  const activeDraftList =
    !ended(task) && drafts ? Object.values(drafts).filter((d) => !d.done) : [];
  const liveToolOutputs = activeDraftList.filter((d) => d.kind === 'tool_output' && d.text);

  let hasStreamingDraft = false;
  const openTurns = openTurnNums(task, view.turns);

  const sessionTurns: TaskSessionTurn[] = view.turns.map((turn, idx) => {
    const isFirst = idx === 0;
    const isLatest = turn.num === view.activeTurnNum;
    const isOpen = openTurns.has(turn.num);
    const isInFlight =
      isOpen && (task.status === 'queued' || task.status === 'running') && !turn.reply;
    const isWaiting = isOpen && task.status === 'waiting';
    const isSettled =
      !isInFlight &&
      !turn.stopped &&
      (!isOpen ||
        task.status === 'done' ||
        isPendingNextTask(task) ||
        isWatchingTask(task) ||
        (task.status === 'waiting' && Boolean(turn.finishedAt || turn.reply?.trim())));
    const turnSteps = stepsByTurn.get(turn.num) ?? [];
    const latestToolOutput = isOpen
      ? liveToolOutputs.findLast((d) => d.turn === turn.num)?.text
      : undefined;
    // Attach live command output to the last running command (or running tool) step.
    let liveOutputTargetId: number | undefined;
    if (latestToolOutput) {
      const runningCmd = turnSteps.findLast(
        (s) =>
          s.kind === 'tool' && s.status === 'running' && inferTaskStepCategory(s) === 'command',
      );
      const runningAny =
        runningCmd ?? turnSteps.findLast((s) => s.kind === 'tool' && s.status === 'running');
      liveOutputTargetId = runningAny?.id;
    }

    const blocks: TaskSessionBlock[] = [];
    let pendingGroup: TaskStep[] = [];
    let pendingLiveOutputs: Record<number, string> | undefined;
    let hasCommittedText = false;

    const flushGroup = () => {
      if (pendingGroup.length === 0) return;
      const firstId = pendingGroup[0]!.id;
      const lastId = pendingGroup.at(-1)!.id;
      blocks.push({
        kind: 'tool-group',
        id: `group-${turn.num}-${firstId}-${lastId}`,
        steps: pendingGroup,
        running: pendingGroup.some((s) => s.status === 'running'),
        failedCount: pendingGroup.filter((s) => s.status === 'failed').length,
        ...(pendingLiveOutputs ? { liveOutputs: pendingLiveOutputs } : {}),
      });
      pendingGroup = [];
      pendingLiveOutputs = undefined;
    };

    for (const step of turnSteps) {
      if (step.kind === 'thought') {
        const text = (step.detail ?? step.title).trim();
        if (!text) continue;
        flushGroup();
        blocks.push({ kind: 'thought', id: `step-${step.id}`, text, stepId: step.id });
        continue;
      }
      if (step.kind === 'text') {
        const text = (step.detail ?? step.title).trim();
        if (!text) continue;
        flushGroup();
        hasCommittedText = true;
        blocks.push({ kind: 'text', id: `step-${step.id}`, text, stepId: step.id });
        continue;
      }
      pendingGroup.push(step);
      if (step.id === liveOutputTargetId && latestToolOutput) {
        pendingLiveOutputs = { ...pendingLiveOutputs, [step.id]: latestToolOutput };
      }
    }
    flushGroup();

    let hasStreamingText = false;
    if (isOpen && activeDraftList.length > 0) {
      for (const draft of activeDraftList) {
        if (draft.turn !== turn.num) continue;
        if (draft.kind === 'tool_output') continue;
        if (!draft.text.trim()) continue;
        hasStreamingDraft = true;
        if (draft.kind === 'thought') {
          blocks.push({
            kind: 'thought',
            id: `draft-${draft.itemId}`,
            text: draft.text,
            streaming: true,
          });
        } else {
          hasStreamingText = true;
          blocks.push({
            kind: 'text',
            id: `draft-${draft.itemId}`,
            text: draft.text,
            streaming: true,
          });
        }
      }
    }

    const replyText =
      task.status === 'stopped' && isLatest
        ? taskResultSummary({
            status: task.status,
            ...(turn.reply !== undefined ? { summary: turn.reply } : {}),
          })
        : (turn.reply?.trim() ?? '');
    // The recovery card below the stream already says why the task failed.
    const saidByRecovery =
      isLatest && task.status === 'failed' && replyText === (task.error?.trim() ?? '');
    if (!hasCommittedText && !hasStreamingText && replyText && !saidByRecovery) {
      blocks.push({
        kind: 'text',
        id: `reply-${turn.num}`,
        text: replyText,
        fromReplyFallback: true,
      });
    }

    return {
      turn,
      isFirst,
      isLatest,
      isInFlight,
      isWaiting,
      isSettled,
      blocks,
    };
  });

  return {
    turns: sessionTurns,
    activeTurnNum: view.activeTurnNum,
    hasStreamingDraft,
  };
}

/**
 * Select blocks rendered in the calm main task timeline for one turn (DESIGN 4):
 * - `thought` and `tool-group` blocks always stay out of the main timeline (they live in the
 *   Execution Steps inspector).
 * - While a turn is in flight, waiting mid-turn on an approval, or ended via stop/failure, all
 *   `text` blocks remain visible so live progress and partial findings are never lost.
 * - Once a turn settles normally (`entry.isSettled`), only its final committed conclusion `text`
 *   block renders in the main timeline; earlier intermediate narration stays inspectable in the
 *   Execution Steps inspector alongside tool steps and thoughts.
 */
export function selectMainStreamBlocks(entry: TaskSessionTurn): {
  blocks: TaskSessionBlock[];
  conclusionId: string | undefined;
} {
  const textBlocks = entry.blocks.filter((b) => b.kind === 'text');
  const lastCommitted = textBlocks.findLast((b) => !b.streaming);
  const conclusionId = lastCommitted?.id;
  if (!entry.isSettled) {
    return { blocks: textBlocks, conclusionId };
  }
  return {
    blocks: lastCommitted ? [lastCommitted] : [],
    conclusionId,
  };
}

/**
 * Chronological execution-process timeline for the Execution Steps inspector (DESIGN 4, 15).
 * Combines tool steps with persisted `thought` records and intermediate narration (`kind: 'text'`)
 * in causal `step.id` order, excluding boilerplate instruction/reply rows and each turn's final
 * conclusion text (which already renders as the turn's main reply).
 */
export function filterProcessSteps(
  steps: readonly TaskStep[],
  sessionStream?: TaskSessionStream,
): TaskStep[] {
  const shown: string[] = [
    t('task.step.instruction'),
    t('task.step.reply'),
    t('task.step.replyBefore'),
  ];
  const ordered = [...steps]
    .filter((step) => !(step.kind === 'message' && shown.includes(step.title)))
    .sort((a, b) => a.id - b.id);

  const defaultTurnNum =
    sessionStream && sessionStream.turns.length === 1 ? sessionStream.turns[0]!.turn.num : 1;
  const isMultiTurn = (sessionStream?.turns.length ?? 0) > 1;
  const turnBucket = (step: TaskStep) =>
    isMultiTurn ? (step.turn ?? defaultTurnNum) : defaultTurnNum;

  const conclusionStepIds = new Set<number>();
  const unsettledTurns = new Set<number>();
  if (sessionStream) {
    for (const entry of sessionStream.turns) {
      const lastCommitted = entry.blocks.findLast(
        (b): b is Extract<TaskSessionBlock, { kind: 'text' }> =>
          b.kind === 'text' && !b.streaming && b.stepId !== undefined,
      );
      if (lastCommitted?.stepId !== undefined) {
        conclusionStepIds.add(lastCommitted.stepId);
      }
      if (!entry.isSettled) {
        unsettledTurns.add(entry.turn.num);
      }
    }
  } else {
    const lastTextByTurn = new Map<number, number>();
    for (const step of ordered) {
      if (step.kind === 'text' && (step.detail ?? step.title).trim()) {
        lastTextByTurn.set(step.turn ?? 1, step.id);
      }
    }
    for (const id of lastTextByTurn.values()) conclusionStepIds.add(id);
  }

  const lastToolIdByTurn = new Map<number, number>();
  for (const step of ordered) {
    if (step.kind !== 'thought' && step.kind !== 'text') {
      lastToolIdByTurn.set(turnBucket(step), step.id);
    }
  }

  return ordered.filter((step) => {
    if (step.kind === 'thought') {
      return Boolean((step.detail ?? step.title).trim());
    }
    if (step.kind === 'text') {
      if (!(step.detail ?? step.title).trim()) return false;
      if (!conclusionStepIds.has(step.id)) return true;
      const bucket = turnBucket(step);
      if (unsettledTurns.has(bucket)) {
        const lastToolId = lastToolIdByTurn.get(bucket);
        return lastToolId !== undefined && lastToolId > step.id;
      }
      return false;
    }
    return true;
  });
}

/** Single-line plain preview for a thought or intermediate narration entry in Execution Steps. */
export function processStepPreview(step: Pick<TaskStep, 'kind' | 'title' | 'detail'>): string {
  const raw = (step.detail ?? step.title ?? '').trim();
  const fallback =
    step.kind === 'thought' ? t('task.session.thoughtTitle') : t('task.session.narrationTitle');
  if (!raw) return fallback;
  const flat = raw
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/[*_~]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!flat) return fallback;
  return flat.length > 96 ? `${flat.slice(0, 96).trimEnd()}…` : flat;
}

/**
 * The turn whose reply the task's result cards (changes, files, sources) stay under while a newer
 * turn has no result yet (DESIGN 4). Undefined when they belong under the newest turn.
 */
export function resultCardsTurn(task: Task, turns: readonly TaskSessionTurn[]): number | undefined {
  const settled = ended(task) || Boolean(task.closure);
  const open = turns.findIndex(({ turn, isInFlight, isWaiting, isLatest }) => {
    if (turn.reply || turn.finishedAt) return false;
    if (!settled) return isInFlight || isWaiting;
    // Just sent: the page shows the turn before the daemon says the task is at work again.
    return isLatest && Date.parse(turn.at) > Date.parse(task.updatedAt);
  });
  return turns[open - 1]?.turn.num;
}

export interface LiveTurnActivityStep {
  id: number;
  title: string;
  status: TaskStep['status'];
  category: TaskStepCategory | undefined;
  outsideWorkspace?: boolean;
  outputTail?: string;
}

export interface LiveTurnActivity {
  /** Latest non-empty thought excerpt for this in-flight turn. */
  thought?: string;
  /** Currently running tool step, if any. */
  runningStep?: LiveTurnActivityStep;
  /** Most recent tool steps (chronological, up to `recentLimit`). */
  recentSteps: LiveTurnActivityStep[];
  /** Total tool steps observed in this turn so far. */
  totalSteps: number;
  /** Completed (non-running) tool steps observed in this turn so far. */
  completedSteps: number;
  /** True when any tool step in this turn failed. */
  hasFailure: boolean;
}

const LIVE_THOUGHT_MAX_CHARS = 600;
const LIVE_OUTPUT_MAX_LINES = 6;
const LIVE_OUTPUT_MAX_CHARS = 420;

function trimLiveOutputTail(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const lines = trimmed.split(/\r?\n/);
  let tail =
    lines.length > LIVE_OUTPUT_MAX_LINES ? lines.slice(-LIVE_OUTPUT_MAX_LINES).join('\n') : trimmed;
  if (tail.length > LIVE_OUTPUT_MAX_CHARS) {
    tail = `…${tail.slice(-(LIVE_OUTPUT_MAX_CHARS - 1)).trimStart()}`;
  } else if (lines.length > LIVE_OUTPUT_MAX_LINES) {
    tail = `…\n${tail}`;
  }
  return tail;
}

/**
 * Extract calm, bounded live observability data (latest thought excerpt, running step, recent tool
 * steps, and trimmed command output tail) for an in-flight turn without altering the main stream
 * prose selection (DESIGN 4). Returns undefined once a turn settles or when no live activity exists.
 */
export function deriveLiveTurnActivity(
  entry: TaskSessionTurn,
  options: { recentLimit?: number } = {},
): LiveTurnActivity | undefined {
  if (entry.isSettled || (!entry.isInFlight && !entry.isWaiting)) return undefined;
  const recentLimit = options.recentLimit ?? 5;

  let latestThought: string | undefined;
  const allSteps: LiveTurnActivityStep[] = [];

  for (const block of entry.blocks) {
    if (block.kind === 'thought') {
      const cleaned = block.text.trim();
      if (cleaned) {
        latestThought =
          cleaned.length > LIVE_THOUGHT_MAX_CHARS
            ? `${cleaned.slice(0, LIVE_THOUGHT_MAX_CHARS).trimEnd()}…`
            : cleaned;
      }
      continue;
    }
    if (block.kind === 'tool-group') {
      for (const step of block.steps) {
        const rawOutput = block.liveOutputs?.[step.id] ?? step.detail;
        const outputTail = trimLiveOutputTail(rawOutput);
        allSteps.push({
          id: step.id,
          title: cleanStepTitle(step.title),
          status: step.status,
          category: inferTaskStepCategory(step),
          ...(step.outsideWorkspace ? { outsideWorkspace: true } : {}),
          ...(outputTail ? { outputTail } : {}),
        });
      }
    }
  }

  if (!latestThought && allSteps.length === 0) return undefined;

  const runningStep = allSteps.findLast((step) => step.status === 'running');
  const recentSteps = allSteps.length > recentLimit ? allSteps.slice(-recentLimit) : allSteps;
  const completedSteps = allSteps.filter((step) => step.status !== 'running').length;
  const hasFailure = allSteps.some((step) => step.status === 'failed');

  return {
    ...(latestThought ? { thought: latestThought } : {}),
    ...(runningStep ? { runningStep } : {}),
    recentSteps,
    totalSteps: allSteps.length,
    completedSteps,
    hasFailure,
  };
}

/** Maximum number of recent tool steps shown inline while a task is active before folding earlier ones. */
export const TASK_RECENT_STEPS_LIMIT = 3;

export interface TaskStepsSummaryView {
  /** Total step count including any synthetic current step row. */
  totalCount: number;
  /** Steps rendered right now (empty when collapsed in ended mode; last N when folded in active mode). */
  visibleSteps: TaskStep[];
  /** Number of steps currently folded away behind the summary toggle. */
  hiddenCount: number;
  /** Whether the user can toggle between folded and full views. */
  canToggle: boolean;
  /** Whether the synthetic currentStep row should be rendered after visibleSteps. */
  showSyntheticCurrent: boolean;
}

/**
 * Pure folding view-model shared by Web and Mobile `ProgressStepsCard` (DESIGN 4, 15):
 * - While active (`defaultCollapsed = false`), shows a summary plus at most the latest
 *   `recentLimit` steps by default, folding earlier steps behind an expand toggle so streaming tool
 *   steps never flood the page.
 * - Once ended (`defaultCollapsed = true`), hides the entire step list behind a collapsed summary
 *   disclosure by default so the result summary leads the page.
 */
export function selectVisibleTaskSteps(options: {
  toolSteps: readonly TaskStep[];
  currentStep?: string | undefined;
  running: boolean;
  defaultCollapsed: boolean;
  expandedAll: boolean;
  recentLimit?: number;
}): TaskStepsSummaryView {
  const {
    toolSteps,
    currentStep,
    running,
    defaultCollapsed,
    expandedAll,
    recentLimit = TASK_RECENT_STEPS_LIMIT,
  } = options;
  const cleanCurrent = currentStep ? cleanStepTitle(currentStep) : undefined;
  const hasRunningStep = toolSteps.some((s) => s.status === 'running');
  const showSyntheticCurrent = Boolean(
    running &&
    cleanCurrent &&
    !hasRunningStep &&
    cleanStepTitle(toolSteps.at(-1)?.title ?? '') !== cleanCurrent,
  );
  const totalCount = toolSteps.length + (showSyntheticCurrent ? 1 : 0);

  if (defaultCollapsed) {
    const canToggle = totalCount > 0;
    if (!expandedAll) {
      return {
        totalCount,
        visibleSteps: [],
        hiddenCount: totalCount,
        canToggle,
        showSyntheticCurrent: false,
      };
    }
    return {
      totalCount,
      visibleSteps: [...toolSteps],
      hiddenCount: 0,
      canToggle,
      showSyntheticCurrent,
    };
  }

  const recentSlots = showSyntheticCurrent ? Math.max(1, recentLimit - 1) : recentLimit;
  const canToggle = toolSteps.length > recentSlots;
  if (!canToggle || expandedAll) {
    return {
      totalCount,
      visibleSteps: [...toolSteps],
      hiddenCount: 0,
      canToggle,
      showSyntheticCurrent,
    };
  }
  const visibleSteps = toolSteps.slice(-recentSlots);
  return {
    totalCount,
    visibleSteps,
    hiddenCount: toolSteps.length - visibleSteps.length,
    canToggle: true,
    showSyntheticCurrent,
  };
}

/** Active watchdog NeedsYou alert targeting this task while it is active (running, queued, or waiting on an approval). */
export function selectTaskWatchdogAlert(
  task: Pick<Task, 'id' | 'status' | 'closure'> | undefined,
  items: readonly NeedsYouItem[] | undefined,
): NeedsYouItem | undefined {
  if (!task || !items) return undefined;
  const activeWaiting =
    task.status === 'waiting' &&
    task.closure?.stage !== 'pending-next' &&
    task.closure?.stage !== 'watching';
  if (task.status !== 'running' && task.status !== 'queued' && !activeWaiting) return undefined;
  return items.find((item) => item.source === 'watchdog' && item.taskId === task.id);
}

/** Runtimes whose own sandbox can read files outside the workspace without asking Quokka (#205). */
const READS_OUTSIDE_WITHOUT_ASKING = new Set(['agy', 'codex']);

/** Accurate plain-language boundary note derived from repository scope. */
export function taskBoundaryMessage(task: Pick<Task, 'repository'>): string {
  if (task.repository) return t('task.p4.boundaryRepo');
  return t('task.p4.boundaryStandalone');
}

/** What the task's runtime cannot enforce, shown quietly on the task detail metadata (#205, #249). */
export function runtimeLimitNote(task: Pick<Task, 'runtime'>): string | undefined {
  if (!READS_OUTSIDE_WITHOUT_ASKING.has(task.runtime)) {
    return undefined;
  }
  return t('task.p4.boundaryOwnSandbox', { runtime: task.runtime });
}

/**
 * Whether the task info section should display the workspace retention/cleanup row (#249).
 * Clean detached tasks with no branch, no uncommitted changes, and no exported files hide
 * internal workspace chrome.
 */
export function shouldShowWorkspaceRow(
  task: Pick<Task, 'branch' | 'workspaceState'>,
  opts?: { hasChanges?: boolean; hasFiles?: boolean },
): boolean {
  if (task.branch) return true;
  if (task.workspaceState === 'kept-dirty' || task.workspaceState === 'kept-unpushed') return true;
  if (opts?.hasChanges || opts?.hasFiles) return true;
  return false;
}

/** Strip Markdown syntax into a clean single-line preview for collapsed initial goals (#249). */
export function plainGoalPreview(goal: string): string {
  return goal
    .replace(/```[\s\S]*?```/g, (block) =>
      block
        .replace(/^```[^\n]*\n?/, '')
        .replace(/\n?```$/, '')
        .trim(),
    )
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^>\s?/gm, '')
    .replace(/^\s*(?:[-*+]|\d+[.)])\s+/gm, '')
    .replace(/[*_`~]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

const PROSE_DIFF_EXTS = new Set(['.md', '.markdown', '.mdx', '.txt', '.rst']);

/** True when a file path is human-readable prose whose diff lines should wrap cleanly (#249). */
export function isProseFile(path: string): boolean {
  const dot = path.lastIndexOf('.');
  if (dot < 0) return false;
  return PROSE_DIFF_EXTS.has(path.slice(dot).toLowerCase());
}

/** Newly added Markdown files default to rendered preview in DiffView; modified files default to diff (#249). */
export function defaultDiffPreviewMode(file: Pick<DiffFile, 'path' | 'status'>): boolean {
  if (file.status !== 'added') return false;
  const lower = file.path.toLowerCase();
  return lower.endsWith('.md') || lower.endsWith('.markdown');
}

/** Contextual placeholder for the task follow-up composer, disclosing reclaimed detached copies (#249). */
export function composerPlaceholder(
  task: Pick<
    Task,
    'status' | 'repository' | 'branch' | 'workspaceState' | 'closure' | 'assignments'
  >,
  opts?: { phone?: boolean },
): string {
  const over =
    task.status === 'done' ||
    task.status === 'failed' ||
    task.status === 'stopped' ||
    isPendingNextTask(task);
  if (over && Boolean(task.repository) && task.workspaceState === 'cleaned' && !task.branch) {
    return t('task.p4.composerReclaimed');
  }
  const agent = listeningRuntime(task);
  if (agent) return t('task.composerTell', { runtime: agent });
  if (opts?.phone) return t('task.p4.composerPhone');
  return t(over ? 'task.p4.composerEnded' : 'task.p4.composerActive');
}

/** Default folding thresholds for task workspace files list. */
export const TASK_FILES_FOLD_THRESHOLD = 5;
export const TASK_FILES_COLLAPSED_COUNT = 4;

/** Decide how many workspace files to fold when a standalone task produces many artifacts. */
export function selectWorkspaceFilesWindow(
  fileCount: number,
  threshold = TASK_FILES_FOLD_THRESHOLD,
  collapsedCount = TASK_FILES_COLLAPSED_COUNT,
): TaskSourcesWindow {
  return selectTaskSourcesWindow(fileCount, threshold, collapsedCount);
}

/** Default folding thresholds for task detail Progress and Read Materials sections (DESIGN 4, 13, 15). */
export const TASK_PROGRESS_FOLD_THRESHOLD = 5;
export const TASK_PROGRESS_COLLAPSED_COUNT = 4;
export const TASK_SOURCES_FOLD_THRESHOLD = 4;
export const TASK_SOURCES_COLLAPSED_COUNT = 3;

export interface TaskProgressWindow {
  /** Number of earlier tool steps hidden above the visible recent slice when collapsed. */
  hiddenCount: number;
  /** True when the list exceeds the fold threshold and offers an expand/collapse toggle. */
  foldable: boolean;
}

/**
 * Decide how many earlier tool steps to fold in ProgressStepsCard when collapsed.
 * Keeps trailing live/waiting items plus the most recent tool steps visible so live status never
 * hides behind a disclosure, and only folds when at least 2 earlier steps would be collapsed.
 */
export function selectTaskProgressWindow(
  toolStepCount: number,
  trailingCount = 0,
  threshold = TASK_PROGRESS_FOLD_THRESHOLD,
  collapsedCount = TASK_PROGRESS_COLLAPSED_COUNT,
): TaskProgressWindow {
  const total = toolStepCount + trailingCount;
  if (total <= threshold) return { hiddenCount: 0, foldable: false };
  const visibleTools = Math.max(0, collapsedCount - trailingCount);
  const hiddenCount = Math.max(0, toolStepCount - visibleTools);
  if (hiddenCount < 2) return { hiddenCount: 0, foldable: false };
  return { hiddenCount, foldable: true };
}

export interface TaskPlanWindow {
  /** Inclusive start index of the focused slice shown while collapsed. */
  start: number;
  /** Exclusive end index of the focused slice shown while collapsed. */
  end: number;
  hiddenBefore: number;
  hiddenAfter: number;
  foldable: boolean;
}

/**
 * Pick a focused slice of structured research plan steps around the active step (`current`,
 * otherwise the first `planned` boundary, otherwise the tail when all steps are done).
 */
export function selectTaskPlanWindow(
  plan: readonly Pick<TaskResearchPlanStep, 'status'>[],
  threshold = TASK_PROGRESS_FOLD_THRESHOLD,
  collapsedCount = TASK_PROGRESS_COLLAPSED_COUNT,
): TaskPlanWindow {
  const len = plan.length;
  if (len <= threshold || len - collapsedCount < 2) {
    return { start: 0, end: len, hiddenBefore: 0, hiddenAfter: 0, foldable: false };
  }
  const currentIdx = plan.findIndex((s) => s.status === 'current');
  let start: number;
  if (currentIdx >= 0) {
    start = Math.max(0, currentIdx - 1);
  } else {
    const firstPlannedIdx = plan.findIndex((s) => s.status === 'planned');
    if (firstPlannedIdx > 0) {
      start = Math.max(0, firstPlannedIdx - 1);
    } else if (firstPlannedIdx === 0) {
      start = 0;
    } else {
      start = len - collapsedCount;
    }
  }
  start = Math.min(start, len - collapsedCount);
  const end = start + collapsedCount;
  return {
    start,
    end,
    hiddenBefore: start,
    hiddenAfter: len - end,
    foldable: true,
  };
}

export interface TaskSourcesWindow {
  /** Number of sources shown while collapsed. */
  visibleCount: number;
  /** Number of remaining sources hidden while collapsed. */
  hiddenCount: number;
  foldable: boolean;
}

/**
 * Decide how many read sources to fold in the "读过的资料" section when collapsed.
 * Shows all items up to the threshold (4) and folds to 3 items once 5+ sources exist so folding
 * always reclaims vertical space rather than replacing 1 row with a 1-row toggle.
 */
export function selectTaskSourcesWindow(
  sourceCount: number,
  threshold = TASK_SOURCES_FOLD_THRESHOLD,
  collapsedCount = TASK_SOURCES_COLLAPSED_COUNT,
): TaskSourcesWindow {
  if (sourceCount <= threshold) {
    return { visibleCount: sourceCount, hiddenCount: 0, foldable: false };
  }
  const visibleCount = Math.min(collapsedCount, sourceCount);
  const hiddenCount = sourceCount - visibleCount;
  if (hiddenCount < 2) {
    return { visibleCount: sourceCount, hiddenCount: 0, foldable: false };
  }
  return { visibleCount, hiddenCount, foldable: true };
}

const SOURCE_WEB_TLDS = new Set([
  'com',
  'org',
  'net',
  'io',
  'dev',
  'ai',
  'app',
  'gov',
  'edu',
  'info',
  'biz',
  'xyz',
  'site',
  'tech',
  'cloud',
  'wiki',
  'cn',
  'uk',
  'jp',
  'de',
  'fr',
  'au',
  'ca',
  'eu',
  'me',
  'tv',
  'gg',
  'so',
  'to',
  'co',
]);

function looksLikeBareWebHostRef(ref: string): boolean {
  const firstSegment = (ref.split('/', 1)[0] ?? '').replace(/:\d+$/, '').toLowerCase();
  if (!firstSegment || !firstSegment.includes('.') || firstSegment.includes('..')) return false;
  if (!/^[a-z0-9.-]+$/i.test(firstSegment)) return false;
  if (firstSegment.startsWith('.') || firstSegment.endsWith('.')) return false;
  const lastLabel = firstSegment.split('.').at(-1) ?? '';
  return SOURCE_WEB_TLDS.has(lastLabel);
}

/** Return a validated `http://` or `https://` URL for a task research source, or undefined when absent/unsafe. */
export function safeSourceExternalUrl(url: string | undefined): string | undefined {
  if (typeof url !== 'string') return undefined;
  const trimmed = url.trim();
  if (!/^https?:\/\//i.test(trimmed)) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    if (!parsed.host || parsed.username || parsed.password) return undefined;
    return parsed.href;
  } catch {
    return undefined;
  }
}

/**
 * Resolve a safe relative workspace path when a research source can be previewed via
 * `GET /tasks/{id}/file`, or undefined for external URLs, mounts, cleaned workspaces, or web refs.
 */
export function previewableSourceFilePath(
  source: Pick<TaskResearchSource, 'ref' | 'url' | 'kind'>,
  options: {
    canPreviewWorkspace: boolean;
    workspaceFiles?: readonly Pick<TaskFile, 'path'>[] | undefined;
    hasRepository: boolean;
  },
): string | undefined {
  if (!options.canPreviewWorkspace) return undefined;
  if (safeSourceExternalUrl(source.url)) return undefined;
  const ref = source.ref.trim().replaceAll('\\', '/');
  if (
    !ref ||
    ref.startsWith('/') ||
    ref.startsWith('~') ||
    ref.startsWith('@mount/') ||
    ref.includes('\0') ||
    /^https?:\/\//i.test(ref) ||
    ref.split('/').includes('..')
  ) {
    return undefined;
  }
  if (options.workspaceFiles !== undefined) {
    return options.workspaceFiles.some((f) => f.path === ref) ? ref : undefined;
  }
  if (!options.hasRepository) return undefined;
  if (source.kind !== 'file' && source.kind !== 'readme') return undefined;
  if (looksLikeBareWebHostRef(ref)) return undefined;
  return ref;
}

/**
 * The files a task left in its own workspace, when nothing else on the page shows them: repository
 * work has its diff, and a task in the user's own folder must not list what was there before.
 */
export function taskOutputFiles(
  task: Pick<Task, 'resultSummary' | 'workspaceState'>,
  files: readonly TaskFile[] | undefined,
): readonly TaskFile[] {
  if (task.workspaceState === 'cleaned' || !task.resultSummary?.outputFilesCount) return [];
  return files ?? [];
}

/**
 * The workspace file a Markdown link means, if it is one of `paths`. Workers write such links as
 * `report.md`, `./report.md`, or the full path on disk (`file:///…/report.md`), sometimes with a
 * line number. Anything else is undefined, so no link can open a file the page does not list.
 */
export function workspaceFileForLink(
  href: string | undefined,
  paths: readonly string[],
): string | undefined {
  if (!href || paths.length === 0) return undefined;
  let path = href.trim();
  if (/^file:\/\//i.test(path)) path = path.replace(/^file:\/\/(?:localhost)?/i, '');
  else if (/^[a-z][a-z0-9+.-]+:/i.test(path) || path.startsWith('//')) return undefined;
  path = path.split(/[?#]/, 1)[0]!;
  try {
    path = decodeURIComponent(path);
  } catch {
    // A stray percent sign: take the path as written.
  }
  path = path.replaceAll('\\', '/').replace(/^(?:\.\/)+/, '');
  const find = (wanted: string) =>
    /^(?:\/|[A-Za-z]:\/)/.test(wanted)
      ? [...paths]
          .sort((a, b) => b.length - a.length)
          .find((candidate) => wanted.endsWith(`/${candidate}`))
      : paths.find((candidate) => candidate === wanted);
  return find(path) ?? find(path.replace(/(?::\d+){1,2}$/, ''));
}

const TEMPLATE_SENTINEL = '\0';

function splitTemplate(rendered: string): string[] {
  return rendered.split(TEMPLATE_SENTINEL);
}

function isTaskEndedNoticeText(text: string, title: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (trimmed === t('assistant.notice.taskDoneNoSummary', { title })) return true;
  if (trimmed === t('assistant.notice.taskStopped', { title })) return true;
  const donePrefix = t('assistant.notice.taskDone', { title, summary: '' });
  if (donePrefix && trimmed.startsWith(donePrefix)) return true;
  const failedPrefix = t('assistant.notice.taskFailed', { title, reason: '' });
  if (failedPrefix && trimmed.startsWith(failedPrefix)) return true;
  const pendingPrefix = t('assistant.notice.taskPendingNext', { title, headline: '' });
  if (pendingPrefix && trimmed.startsWith(pendingPrefix)) return true;
  return false;
}

function isOperationalTaskNoticeText(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  const prefixes = [
    splitTemplate(t('assistant.notice.started', { title: TEMPLATE_SENTINEL }))[0],
    splitTemplate(t('assistant.notice.instructed', { title: TEMPLATE_SENTINEL }))[0],
    splitTemplate(t('assistant.notice.instructedQueued', { title: TEMPLATE_SENTINEL }))[0],
    splitTemplate(t('assistant.notice.instructedInterrupt', { title: TEMPLATE_SENTINEL }))[0],
    splitTemplate(t('assistant.notice.assigned', { title: TEMPLATE_SENTINEL }))[0],
    splitTemplate(t('assistant.notice.pushed', { title: TEMPLATE_SENTINEL, branch: '' }))[0],
    splitTemplate(t('assistant.notice.stopped', { title: TEMPLATE_SENTINEL }))[0],
    splitTemplate(t('assistant.notice.denied', { what: TEMPLATE_SENTINEL }))[0],
    splitTemplate(t('taskProposal.notice.skipped', { title: TEMPLATE_SENTINEL }))[0],
    splitTemplate(t('assistant.notice.done', { title: TEMPLATE_SENTINEL }))[0],
    splitTemplate(t('assistant.notice.dismissed', { title: TEMPLATE_SENTINEL }))[0],
  ].filter((part): part is string => Boolean(part));
  if (prefixes.some((prefix) => trimmed.startsWith(prefix))) return true;

  const suffixes = [
    splitTemplate(t('assistant.notice.expired', { what: TEMPLATE_SENTINEL }))[1],
    splitTemplate(t('assistant.notice.notRun', { what: TEMPLATE_SENTINEL }))[1],
  ].filter((part): part is string => Boolean(part));
  if (suffixes.some((suffix) => trimmed.endsWith(suffix))) return true;

  const infixes = [
    splitTemplate(
      t('assistant.notice.watchdog', { title: TEMPLATE_SENTINEL, reason: TEMPLATE_SENTINEL }),
    )[1],
    splitTemplate(
      t('assistant.notice.failed', { what: TEMPLATE_SENTINEL, reason: TEMPLATE_SENTINEL }),
    )[1],
  ].filter((part): part is string => Boolean(part));
  return infixes.some((infix) => trimmed.includes(infix));
}

/**
 * The ended task a conversation notice represents as a Task Result Card, or `undefined` when the
 * notice is an operational notice (started, instructed, pushed, watchdog, stop-command, etc.) or
 * its task is still active.
 */
export function taskResultNoticeTask(
  message: ChatMessage,
  tasks: readonly Task[],
): Task | undefined {
  if (message.role !== 'notice' || message.routineId || message.taskIds?.length !== 1) {
    return undefined;
  }
  const task = tasks.find(
    (tk) => tk.id === message.taskIds![0] && (ended(tk) || isPendingNextTask(tk)),
  );
  if (!task) return undefined;
  if (isTaskEndedNoticeText(message.text, task.title)) return task;
  if (isOperationalTaskNoticeText(message.text)) return undefined;
  return task;
}

/** Stable composite deduplication key for one task result card (`taskId::resultId`). */
export function taskResultKey(taskId: string, resultId: string | number): string {
  return `${taskId}::${resultId}`;
}

export interface ResolvedTaskResult {
  /** The ended task represented by this result card. */
  task: Task;
  /** Stable identifier of this specific result within the task (e.g. explicit resultId or turn slot). */
  resultId: string;
  /** Stable composite key (`taskId::resultId`) used for deduplication and rendering keys. */
  resultKey: string;
}

export interface TaskResultResolution {
  /** Winning task result cards keyed by their ChatMessage id. */
  cardsByMessageId: Map<number, ResolvedTaskResult>;
  /** Duplicate task-result notice message ids to omit from rendering and the outline. */
  duplicateMessageIds: Set<number>;
}

interface TaskResultCandidate {
  message: ChatMessage;
  task: Task;
  entryIndex: number;
  canonicalEnded: boolean;
  explicitResultId?: string;
}

function pickCanonicalWinner(bucket: readonly TaskResultCandidate[]): TaskResultCandidate {
  let best = bucket[0]!;
  for (let i = 1; i < bucket.length; i++) {
    const candidate = bucket[i]!;
    if (candidate.canonicalEnded !== best.canonicalEnded) {
      if (candidate.canonicalEnded) best = candidate;
      continue;
    }
    if (candidate.message.id > best.message.id) {
      best = candidate;
    }
  }
  return best;
}

/**
 * Resolve task result cards across conversation entries so each task renders at most ONE
 * result card in the main conversation — always its latest result notice:
 * - Duplicate notices from reconnect/replay overlap (same `message.id`) or event + history
 *   backfill collapse into the canonical winner.
 * - Multi-turn follow-ups (`task.turnCount > 1`) also collapse to the task's latest result
 *   notice (earlier turn details remain on the task's detail page), avoiding stacked cards
 *   that repeat the latest task summary.
 */
export function resolveTaskResultCards(
  entries: readonly ConversationEntry[],
  tasks: readonly Task[],
): TaskResultResolution {
  const cardsByMessageId = new Map<number, ResolvedTaskResult>();
  const duplicateMessageIds = new Set<number>();
  const byTask = new Map<string, TaskResultCandidate[]>();

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    if (entry.kind !== 'message') continue;
    const task = taskResultNoticeTask(entry.message, tasks);
    if (!task) continue;
    const rawResultId = (entry.message as ChatMessage & { resultId?: unknown }).resultId;
    const explicitResultId =
      typeof rawResultId === 'string' && rawResultId.trim() ? rawResultId.trim() : undefined;
    const list = byTask.get(task.id) ?? [];
    list.push({
      message: entry.message,
      task,
      entryIndex: i,
      canonicalEnded: isTaskEndedNoticeText(entry.message.text, task.title),
      ...(explicitResultId ? { explicitResultId } : {}),
    });
    byTask.set(task.id, list);
  }

  for (const [taskId, rawCandidates] of byTask) {
    // 1. Deduplicate any repeated message.id first (e.g. reconnect/replay overlap).
    const seenMsgIds = new Set<number>();
    const uniqueByMsg: TaskResultCandidate[] = [];
    for (const candidate of rawCandidates) {
      if (seenMsgIds.has(candidate.message.id)) continue;
      seenMsgIds.add(candidate.message.id);
      uniqueByMsg.push(candidate);
    }
    if (uniqueByMsg.length === 0) continue;

    // 2. Keep only the latest canonical result notice for this task in the main conversation.
    const winner = pickCanonicalWinner(uniqueByMsg);
    const resultId = winner.explicitResultId ?? `turn:${Math.max(1, winner.task.turnCount ?? 1)}`;
    cardsByMessageId.set(winner.message.id, {
      task: winner.task,
      resultId,
      resultKey: taskResultKey(taskId, resultId),
    });
    for (const item of uniqueByMsg) {
      if (item.message.id !== winner.message.id) duplicateMessageIds.add(item.message.id);
    }
  }

  return { cardsByMessageId, duplicateMessageIds };
}

function isTaskStartedNoticeText(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  const [prefix, suffix] = splitTemplate(
    t('assistant.notice.started', { title: TEMPLATE_SENTINEL }),
  );
  return Boolean(prefix && trimmed.startsWith(prefix) && (!suffix || trimmed.endsWith(suffix)));
}

function isTaskInstructedNoticeText(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  const templates = [
    t('assistant.notice.instructed', { title: TEMPLATE_SENTINEL }),
    t('assistant.notice.instructedQueued', { title: TEMPLATE_SENTINEL }),
    t('assistant.notice.instructedInterrupt', { title: TEMPLATE_SENTINEL }),
    t('assistant.notice.assigned', { title: TEMPLATE_SENTINEL }),
  ];
  return templates.some((tpl) => {
    const [prefix, suffix] = splitTemplate(tpl);
    return Boolean(prefix && trimmed.startsWith(prefix) && (!suffix || trimmed.endsWith(suffix)));
  });
}

function isWatchdogNoticeText(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  const infix = splitTemplate(
    t('assistant.notice.watchdog', { title: TEMPLATE_SENTINEL, reason: TEMPLATE_SENTINEL }),
  )[1];
  return Boolean(infix && trimmed.includes(infix));
}

/**
 * Match a task-ended completion notice for any known task — even when that task has since been
 * continued for a follow-up turn (`!ended(task)`), so earlier turn-ended notices never leak back
 * into the timeline as stale raw text alongside the active card.
 */
function taskEndedNoticeTask(
  message: ChatMessage,
  tasksById: ReadonlyMap<string, Task>,
): Task | undefined {
  if (message.role !== 'notice' || message.routineId || message.taskIds?.length !== 1) {
    return undefined;
  }
  const task = tasksById.get(message.taskIds[0]!);
  if (!task) return undefined;
  if (isTaskEndedNoticeText(message.text, task.title)) return task;
  if (isOperationalTaskNoticeText(message.text)) return undefined;
  return ended(task) || isPendingNextTask(task) ? task : undefined;
}

function mergeProposalSnapshot(
  persisted: TaskProposal,
  approvals?: Readonly<Record<string, Approval>>,
  settled?: Readonly<Record<string, Approval>>,
): TaskProposal {
  const candidates = [
    settled?.[persisted.approvalId]?.proposal,
    approvals?.[persisted.approvalId]?.proposal,
    persisted,
  ].filter((item): item is TaskProposal => item !== undefined);
  return (
    candidates.find((item) => item.state === 'started' && Boolean(item.taskId)) ??
    candidates.find((item) => item.state !== 'waiting') ??
    candidates[0] ??
    persisted
  );
}

export interface ConversationTaskCards {
  /**
   * Winning task cards anchored to a notice message (for external-origin tasks without a
   * conversation handoff proposal or direct assistant start entry), keyed by ChatMessage id.
   * Stays anchored in-place across follow-up turns (`task.status` may be active or ended).
   */
  cardsByMessageId: Map<number, ResolvedTaskResult>;
  /**
   * Tasks whose newest result arrived after the conversation had moved on from their card, keyed by
   * that result's notice message id. The card stays where it is; one quiet line stands here, so the
   * result is also seen where the person is reading.
   */
  finishedLinesByMessageId: Map<number, Task>;
  /** Ended task ids currently represented by a notice-anchored Task Result Card. */
  resultCardTaskIds: ReadonlySet<string>;
  /** All task ids anchored to a notice card in `cardsByMessageId` (ended or active follow-up). */
  cardAnchoredTaskIds: ReadonlySet<string>;
  /**
   * Notice message ids to omit from rendering and the outline:
   * - duplicate, superseded, or origin-anchored task-ended notices (including across follow-up
   *   turns when the task is active again),
   * - `已开始任务「...」` notices whose task already has a started TaskHandoffCard,
   * - `已继续任务` / queued / interrupt notices whose task already has an in-place timeline card,
   * - `没开任务：「...」` notices whose proposal already has a skipped TaskHandoffCard.
   */
  omittedMessageIds: Set<number>;
  /**
   * Deduplicated task ids for inline `<Tasks>` / `<TaskLinks>` cards, keyed by conversation entry id
   * (`entry.id` for grouped assistant entries, `entry.message.id` for message entries).
   */
  taskLinkIdsByEntryId: Map<number, string[]>;
  /** Filter streaming `livePrefixTaskIds` against tasks already shown by a handoff or result card. */
  filterLiveTaskIds: (taskIds: readonly string[]) => string[];
}

/**
 * The notice whose place in the conversation gets a finished line, if any: the task's newest result,
 * unless nothing was said since its card (the card is in view then) or the person stopped it.
 */
function finishedLineNotice(
  notices: readonly TaskResultCandidate[],
  anchorIndex: number | undefined,
  entries: readonly ConversationEntry[],
): ChatMessage | undefined {
  if (anchorIndex === undefined) return undefined;
  const { task, message, entryIndex } = pickCanonicalWinner(notices);
  if (task.status === 'stopped' || (!ended(task) && !isPendingNextTask(task))) return undefined;
  if (message.text.trim() === t('assistant.notice.taskStopped', { title: task.title }))
    return undefined;
  const movedOn = entries
    .slice(anchorIndex + 1, entryIndex)
    .some((entry) =>
      entry.kind === 'assistant'
        ? Boolean(entry.text.trim())
        : entry.message.role === 'user' || entry.message.routineId !== undefined,
    );
  return movedOn ? message : undefined;
}

/**
 * Coordinate all task cards and notices across a conversation so every task occupies at most ONE
 * stable timeline slot across its entire lifecycle (DESIGN 4, 15, 17.4):
 * - Tasks started from a Task Handoff Proposal stay anchored in-place on their `TaskHandoffCard`
 *   (live while active, `TaskResultCard` when ended, updating in-place on follow-up turns).
 * - Tasks started directly by an assistant turn stay anchored in-place on their originating
 *   assistant entry (never jumping to later notices or follow-up assistant turns).
 * - External-origin tasks (Needs you / Routine / legacy) stay anchored in-place on their
 *   first result notice (swapping between `TaskResultCard` and live card on follow-up turns).
 * - All redundant turn-ended, started, instructed, and skipped notices are omitted deterministically
 *   across refresh, reconnect, and history replay. A task's newest result keeps its place as one
 *   quiet line, with its conclusion, when the conversation has moved on from the card.
 */
export function resolveConversationTaskCards(input: {
  entries: readonly ConversationEntry[];
  messages: readonly ChatMessage[];
  tasks: readonly Task[];
  approvals?: Readonly<Record<string, Approval>> | undefined;
  settled?: Readonly<Record<string, Approval>> | undefined;
}): ConversationTaskCards {
  const { entries, messages, tasks, approvals, settled } = input;
  const tasksById = new Map<string, Task>();
  for (const task of tasks) tasksById.set(task.id, task);

  const cardsByMessageId = new Map<number, ResolvedTaskResult>();
  const resultCardTaskIds = new Set<string>();
  const cardAnchoredTaskIds = new Set<string>();
  const finishedLinesByMessageId = new Map<number, Task>();
  const omittedMessageIds = new Set<number>();

  // 1. Collect all live-resolved task proposals rendered in the conversation:
  //    - `attachedStartedProposalTaskIds`: proposals bound to a visible message in `messages`
  //      (they have a stable chronological timeline slot in `entries`).
  //    - `orphanStartedProposalTaskIds`: live main-conversation proposals in `approvals`/`settled`
  //      not yet attached to a visible message (e.g. mid-stream). Non-conversation approvals (such
  //      as unwatched routine checks whose messages are internal) are excluded so they never
  //      suppress a completed task's notice card or pin a result card to the conversation tail.
  const attachedStartedProposalTaskIds = new Set<string>();
  const orphanStartedProposalTaskIds = new Set<string>();
  const skippedProposalTitles = new Set<string>();
  const seenProposalIds = new Set<string>();

  const recordProposal = (persisted: TaskProposal, attached: boolean) => {
    if (seenProposalIds.has(persisted.approvalId)) return;
    seenProposalIds.add(persisted.approvalId);
    const live = mergeProposalSnapshot(persisted, approvals, settled);
    if (live.state === 'started' && live.taskId) {
      if (attached) attachedStartedProposalTaskIds.add(live.taskId);
      else orphanStartedProposalTaskIds.add(live.taskId);
    } else if (live.state === 'skipped' && live.title.trim()) {
      skippedProposalTitles.add(live.title.trim());
    }
  };

  for (const msg of messages) {
    for (const proposal of msg.proposals ?? []) recordProposal(proposal, true);
  }
  if (settled) {
    for (const approval of Object.values(settled)) {
      if (isConversationApproval(approval) && approval.proposal) {
        recordProposal(approval.proposal, false);
      }
    }
  }
  if (approvals) {
    for (const approval of Object.values(approvals)) {
      if (isConversationApproval(approval) && approval.proposal) {
        recordProposal(approval.proposal, false);
      }
    }
  }

  // 2. Find the earliest direct assistant entry anchor for tasks started without an attached proposal.
  const assistantAnchorEntryIdByTask = new Map<string, number>();
  for (const entry of entries) {
    if (entry.kind === 'assistant') {
      for (const tid of entry.taskIds) {
        if (
          !attachedStartedProposalTaskIds.has(tid) &&
          tasksById.has(tid) &&
          !assistantAnchorEntryIdByTask.has(tid)
        ) {
          assistantAnchorEntryIdByTask.set(tid, entry.id);
        }
      }
      continue;
    }
    const msg = entry.message;
    if (msg.role === 'assistant' && msg.taskIds?.length) {
      for (const tid of msg.taskIds) {
        if (
          !attachedStartedProposalTaskIds.has(tid) &&
          tasksById.has(tid) &&
          !assistantAnchorEntryIdByTask.has(tid)
        ) {
          assistantAnchorEntryIdByTask.set(tid, msg.id);
        }
      }
    }
  }

  // Where each anchored task's card stands, to tell whether the conversation moved on since.
  const anchorIndexByTask = new Map<string, number>();
  const messagesById = new Map(messages.map((message) => [message.id, message]));
  entries.forEach((entry, index) => {
    const ids = entry.kind === 'assistant' ? entry.messageIds : [entry.message.id];
    for (const id of ids) {
      for (const persisted of messagesById.get(id)?.proposals ?? []) {
        const { taskId } = mergeProposalSnapshot(persisted, approvals, settled);
        if (taskId && !anchorIndexByTask.has(taskId)) anchorIndexByTask.set(taskId, index);
      }
    }
    const entryId = entry.kind === 'assistant' ? entry.id : entry.message.id;
    for (const [taskId, anchorId] of assistantAnchorEntryIdByTask) {
      if (anchorId === entryId) anchorIndexByTask.set(taskId, index);
    }
  });

  // 3. Collect all task-ended notices across both ended AND re-running tasks.
  const endedNoticesByTask = new Map<string, TaskResultCandidate[]>();
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    if (entry.kind !== 'message') continue;
    const task = taskEndedNoticeTask(entry.message, tasksById);
    if (!task) continue;
    const rawResultId = (entry.message as ChatMessage & { resultId?: unknown }).resultId;
    const explicitResultId =
      typeof rawResultId === 'string' && rawResultId.trim() ? rawResultId.trim() : undefined;
    const list = endedNoticesByTask.get(task.id) ?? [];
    list.push({
      message: entry.message,
      task,
      entryIndex: i,
      canonicalEnded: isTaskEndedNoticeText(entry.message.text, task.title),
      ...(explicitResultId ? { explicitResultId } : {}),
    });
    endedNoticesByTask.set(task.id, list);
  }

  for (const [taskId, rawCandidates] of endedNoticesByTask) {
    const seenMsgIds = new Set<number>();
    const uniqueByMsg: TaskResultCandidate[] = [];
    for (const candidate of rawCandidates) {
      if (seenMsgIds.has(candidate.message.id)) continue;
      seenMsgIds.add(candidate.message.id);
      uniqueByMsg.push(candidate);
    }
    if (uniqueByMsg.length === 0) continue;

    // Tasks anchored in-place on their originating visible proposal or assistant entry omit all
    // separate turn-ended notices so the single card updates in-place with zero position jumping.
    // Unattached proposals (no visible message in `messages`) never suppress completion notices so
    // the result card stays anchored in chronological order instead of floating at the tail.
    if (attachedStartedProposalTaskIds.has(taskId) || assistantAnchorEntryIdByTask.has(taskId)) {
      const line = finishedLineNotice(uniqueByMsg, anchorIndexByTask.get(taskId), entries);
      if (line) finishedLinesByMessageId.set(line.id, uniqueByMsg[0]!.task);
      for (const item of uniqueByMsg) {
        if (item.message.id !== line?.id) omittedMessageIds.add(item.message.id);
      }
      continue;
    }

    // External-origin task: its first result's notice is the card's place, and the card stays there.
    // A later result follows the same rule as above: one line, if the conversation has moved on.
    const winner = uniqueByMsg.find((item) => item.canonicalEnded) ?? uniqueByMsg[0]!;
    const newest = pickCanonicalWinner(uniqueByMsg);
    const line = finishedLineNotice(uniqueByMsg, winner.entryIndex, entries);
    if (line) finishedLinesByMessageId.set(line.id, winner.task);
    const resultId = newest.explicitResultId ?? `turn:${Math.max(1, winner.task.turnCount ?? 1)}`;
    cardsByMessageId.set(winner.message.id, {
      task: winner.task,
      resultId,
      resultKey: taskResultKey(taskId, resultId),
    });
    cardAnchoredTaskIds.add(taskId);
    if (ended(winner.task) || isPendingNextTask(winner.task)) {
      resultCardTaskIds.add(taskId);
    }
    for (const item of uniqueByMsg) {
      if (item.message.id !== winner.message.id && item.message.id !== line?.id)
        omittedMessageIds.add(item.message.id);
    }
  }

  // 4. Omit redundant proposal-settlement and task-continuation notices.
  const hasProposalCard = (tid: string): boolean =>
    attachedStartedProposalTaskIds.has(tid) ||
    (orphanStartedProposalTaskIds.has(tid) && !cardAnchoredTaskIds.has(tid));
  const anchoredTaskIds = new Set<string>([
    ...attachedStartedProposalTaskIds,
    ...orphanStartedProposalTaskIds,
    ...assistantAnchorEntryIdByTask.keys(),
    ...cardAnchoredTaskIds,
  ]);

  for (const entry of entries) {
    if (entry.kind !== 'message') continue;
    const msg = entry.message;
    if (msg.role !== 'notice' || msg.routineId) continue;
    if (
      omittedMessageIds.has(msg.id) ||
      cardsByMessageId.has(msg.id) ||
      finishedLinesByMessageId.has(msg.id)
    )
      continue;

    if (msg.taskIds?.length === 1) {
      const tid = msg.taskIds[0]!;
      if (hasProposalCard(tid) && isTaskStartedNoticeText(msg.text)) {
        omittedMessageIds.add(msg.id);
        continue;
      }
      if (anchoredTaskIds.has(tid) && isTaskInstructedNoticeText(msg.text)) {
        omittedMessageIds.add(msg.id);
        continue;
      }
    }

    if ((!msg.taskIds || msg.taskIds.length === 0) && skippedProposalTitles.size > 0) {
      const trimmed = msg.text.trim();
      for (const title of skippedProposalTitles) {
        if (trimmed === t('taskProposal.notice.skipped', { title })) {
          omittedMessageIds.add(msg.id);
          break;
        }
      }
    }
  }

  // 5. Keep at most one inline `<Tasks>` / `<TaskLinks>` card per task at its single stable anchor:
  //    - Assistant-started tasks stay pinned to `assistantAnchorEntryIdByTask`.
  //    - Proposal-anchored and notice-card-anchored tasks emit NO extra link cards (except active
  //      watchdog alerts so stuck tasks stay one tap away while stuck).
  //    - Any remaining notice-only tasks stay pinned to their earliest notice entry.
  interface LinkCandidate {
    entryId: number;
    taskIds: string[];
    isWatchdog: boolean;
  }
  const linkCandidates: LinkCandidate[] = [];
  const fallbackEntryIdForTask = new Map<string, number>();

  for (const entry of entries) {
    if (entry.kind === 'assistant') {
      if (entry.taskIds.length === 0) continue;
      linkCandidates.push({ entryId: entry.id, taskIds: entry.taskIds, isWatchdog: false });
      continue;
    }
    const msg = entry.message;
    if (
      msg.role === 'user' ||
      omittedMessageIds.has(msg.id) ||
      cardsByMessageId.has(msg.id) ||
      finishedLinesByMessageId.has(msg.id)
    ) {
      continue;
    }
    if (msg.role === 'notice' && msg.routineId) continue;
    const rawIds = msg.taskIds ?? [];
    if (rawIds.length === 0) continue;
    const isWatchdog = msg.role === 'notice' && isWatchdogNoticeText(msg.text);
    linkCandidates.push({ entryId: msg.id, taskIds: rawIds, isWatchdog });
    for (const tid of rawIds) {
      if (assistantAnchorEntryIdByTask.has(tid)) continue;
      if (cardAnchoredTaskIds.has(tid) || hasProposalCard(tid)) {
        if (isWatchdog) {
          const task = tasksById.get(tid);
          if (!task || !ended(task)) fallbackEntryIdForTask.set(tid, msg.id);
        }
        continue;
      }
      if (!fallbackEntryIdForTask.has(tid) || isWatchdog) {
        fallbackEntryIdForTask.set(tid, msg.id);
      }
    }
  }

  const taskLinkIdsByEntryId = new Map<number, string[]>();
  for (const candidate of linkCandidates) {
    const kept = dedupe(candidate.taskIds).filter((tid) => {
      if (assistantAnchorEntryIdByTask.has(tid)) {
        return assistantAnchorEntryIdByTask.get(tid) === candidate.entryId;
      }
      if (cardAnchoredTaskIds.has(tid) || hasProposalCard(tid)) {
        if (!candidate.isWatchdog) return false;
        const task = tasksById.get(tid);
        if (task && ended(task)) return false;
        return fallbackEntryIdForTask.get(tid) === candidate.entryId;
      }
      return fallbackEntryIdForTask.get(tid) === candidate.entryId;
    });
    if (kept.length > 0) taskLinkIdsByEntryId.set(candidate.entryId, kept);
  }

  const filterLiveTaskIds = (taskIds: readonly string[]): string[] =>
    dedupe([...taskIds]).filter(
      (tid) =>
        !resultCardTaskIds.has(tid) && !cardAnchoredTaskIds.has(tid) && !hasProposalCard(tid),
    );

  return {
    cardsByMessageId,
    finishedLinesByMessageId,
    resultCardTaskIds,
    cardAnchoredTaskIds,
    omittedMessageIds,
    taskLinkIdsByEntryId,
    filterLiveTaskIds,
  };
}

/** Format a task's local start clock time as quiet card metadata, e.g. "02:25 开始". */
export function formatTaskStartedAt(iso: string | undefined): string | undefined {
  if (!iso) return undefined;
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return undefined;
  return t('task.startedAt', { time: clockTime(iso) });
}

/**
 * Who asks for an approval: the worker's name, or 助手 for the main assistant. The daemon records
 * the assistant's own actions under the engine it runs on (`pi`), so the task id decides.
 */
export function approvalRuntimeLabel(approval: Pick<Approval, 'taskId' | 'runtime'>): string {
  return approval.taskId === 'assistant' || approval.runtime === 'assistant'
    ? t('today.approvalAssistant')
    : approval.runtime;
}

export interface ComposerActionInput {
  replying: boolean;
  stopRequested: boolean;
  hasContent: boolean;
  busy?: boolean;
  offline?: boolean;
  instructMode?: boolean;
}

export interface ComposerActionState {
  /** Single button mode: 'stop' while assistant is generating (until Stop is clicked), else 'send'. */
  mode: 'send' | 'stop';
  /** Distinct icon silhouette: 'plane' (paper plane) for send, 'square' (filled square) for stop. */
  icon: 'plane' | 'square';
  /** Localized accessible label for the single button ("发送" / "停止生成", etc.). */
  label: string;
  /** Disabled only when in send mode and either busy or input has no content. */
  disabled: boolean;
}

/**
 * Shared state machine for the unified Send/Stop composer button across web, desktop, and mobile:
 * - Idle: paper-plane send button, disabled when empty, enabled when content is present.
 * - Generating with empty input (`replying && !stopRequested && !instructMode && !hasContent`):
 *   solid square stop button, always enabled.
 * - Generating with typed content (`hasContent = true`): paper-plane send button so the user can
 *   queue a follow-up message immediately without interrupting; once sent and cleared, returns to Stop.
 * - Immediately after clicking Stop (`stopRequested = true`): optimistically returns to send mode
 *   without waiting for the stop request to settle.
 */
export function resolveComposerAction(input: ComposerActionInput): ComposerActionState {
  const {
    replying,
    stopRequested,
    hasContent,
    busy = false,
    offline = false,
    instructMode = false,
  } = input;
  if (replying && !stopRequested && !instructMode && !hasContent) {
    return {
      mode: 'stop',
      icon: 'square',
      label: t('assistant.stopGenerate'),
      disabled: false,
    };
  }
  const label = busy
    ? t('assistant.sending')
    : instructMode
      ? t('assistant.taskCard.instructSend')
      : offline
        ? t('chat.composer.sendOffline')
        : t('assistant.send');
  return {
    mode: 'send',
    icon: 'plane',
    label,
    disabled: busy || !hasContent,
  };
}

export const STOP_REPLY_TIMEOUT_MS = 10_000;

export type StopReplyOutcome =
  { ok: true } | { ok: false; reason: 'timeout' | 'failed'; message: string };

/**
 * Call `stopReply` with a bounded timeout and map network, HTTP, or timeout failures into clear
 * user-facing messages (DESIGN 12).
 */
export async function requestStopReply(
  callStop: (options: {
    signal?: AbortSignal;
  }) => Promise<{ ok: boolean; status?: number; message?: string }>,
  timeoutMs = STOP_REPLY_TIMEOUT_MS,
): Promise<StopReplyOutcome> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  try {
    const res = await callStop({ signal: controller.signal });
    if (res.ok) return { ok: true };
    if (timedOut) {
      return { ok: false, reason: 'timeout', message: t('assistant.stopTimeout') };
    }
    return {
      ok: false,
      reason: 'failed',
      message:
        res.status === 0 ? t('assistant.stopFailed') : res.message || t('assistant.stopFailed'),
    };
  } catch {
    return timedOut
      ? { ok: false, reason: 'timeout', message: t('assistant.stopTimeout') }
      : { ok: false, reason: 'failed', message: t('assistant.stopFailed') };
  } finally {
    clearTimeout(timer);
  }
}

/** Meaningful summary text for a Task Result Card (omits bare redundant "任务被停止了"). */
export function taskResultSummary(task: Pick<Task, 'status' | 'summary'>): string {
  const raw = task.summary?.trim() ?? '';
  if (!raw) return '';
  if (task.status === 'stopped' && (raw === t('task.stopped') || raw === '任务被停止了')) return '';
  return raw;
}

/** Failure error line for a Task Result Card; stopped tasks are never rendered as red errors. */
export function taskResultError(task: Pick<Task, 'status' | 'error'>): string | undefined {
  if (task.status === 'stopped') return undefined;
  const raw = task.error?.trim();
  return raw || undefined;
}

/** Non-redundant note for a stopped task (calm secondary text, never red; omits bare `task.stopped`). */
export function taskResultStoppedNote(task: Pick<Task, 'status' | 'error'>): string | undefined {
  if (task.status !== 'stopped') return undefined;
  const raw = task.error?.trim();
  if (!raw || raw === t('task.stopped') || raw === '任务被停止了') return undefined;
  return raw;
}

/** Whether a Task Result Card or task composer can offer direct follow-up instructions. */
export function canContinueTaskResult(
  task: Pick<Task, 'workspaceState' | 'canRunAgain' | 'repository' | 'branch'>,
): boolean {
  const isReclaimedDetachedRepo =
    task.workspaceState === 'cleaned' && Boolean(task.repository) && !task.branch;
  if (isReclaimedDetachedRepo) return task.canRunAgain !== false;
  return task.workspaceState !== 'cleaned' && task.canRunAgain !== false;
}

export type TaskFilePreviewKind = 'markdown' | 'image' | 'text' | 'binary';

const MARKDOWN_PREVIEW_EXTS = new Set(['.md', '.markdown', '.mdx']);
const IMAGE_PREVIEW_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);
const BINARY_DOWNLOAD_EXTS = new Set([
  '.pdf',
  '.zip',
  '.gz',
  '.tar',
  '.tgz',
  '.bz2',
  '.xz',
  '.7z',
  '.rar',
  '.xlsx',
  '.xls',
  '.docx',
  '.doc',
  '.pptx',
  '.ppt',
  '.exe',
  '.dll',
  '.so',
  '.dylib',
  '.dmg',
  '.pkg',
  '.msi',
  '.apk',
  '.ipa',
  '.bin',
  '.wasm',
  '.mp3',
  '.mp4',
  '.mov',
  '.avi',
  '.mkv',
  '.wav',
  '.flac',
  '.ico',
  '.ttf',
  '.otf',
  '.woff',
  '.woff2',
  '.sqlite',
  '.db',
]);

/**
 * Decide how clicking a task workspace file should behave (Issue #176):
 * - markdown / text / image open in-app preview first;
 * - binary files fall back to download.
 */
export function classifyTaskFilePreview(filePath: string): TaskFilePreviewKind {
  const clean = filePath.replaceAll('\\', '/').trim();
  const base = clean.split('/').pop() ?? '';
  const dot = base.lastIndexOf('.');
  if (dot <= 0) return 'text';
  const ext = base.slice(dot).toLowerCase();
  if (MARKDOWN_PREVIEW_EXTS.has(ext)) return 'markdown';
  if (IMAGE_PREVIEW_EXTS.has(ext)) return 'image';
  if (BINARY_DOWNLOAD_EXTS.has(ext)) return 'binary';
  return 'text';
}

export type NeedsYouFilter = 'all' | 'approvals' | 'events';

/** Show the Needs you triage filter only when both approvals and non-approval event items exist (DESIGN 1, 2). */
export function canFilterNeedsYou(
  waitingApprovals: readonly Approval[],
  eventItems: readonly NeedsYouItem[],
): boolean {
  return waitingApprovals.length > 0 && eventItems.length > 0;
}

/** Filter Needs you approval cards and external/event items according to the active triage filter. */
export function filterNeedsYouCollections<
  TApproval extends Approval = Approval,
  TItem extends NeedsYouItem = NeedsYouItem,
>({
  filter,
  waitingApprovals,
  eventItems,
}: {
  filter: NeedsYouFilter;
  waitingApprovals: readonly TApproval[];
  eventItems: readonly TItem[];
}): {
  waitingApprovals: readonly TApproval[];
  eventItems: readonly TItem[];
} {
  if (filter === 'approvals') return { waitingApprovals, eventItems: [] };
  if (filter === 'events') return { waitingApprovals: [], eventItems };
  return { waitingApprovals, eventItems };
}

/**
 * Build a pre-filled Conversation prompt to convert a finished task into a recurring Routine.
 * Goes through the main assistant + approval gate so the user reviews schedule & scope before creation.
 */
export function buildSaveTaskAsRoutinePrompt(
  task: Pick<Task, 'title' | 'goal' | 'repository' | 'project'>,
): string {
  const goal = plainGoalPreview(task.goal) || task.title;
  const repo = task.repository ? repositoryLabel(task.repository) : task.project;
  if (repo) {
    return t('task.saveAsRoutinePromptWithRepo', {
      repo,
      title: task.title,
      goal,
    });
  }
  return t('task.saveAsRoutinePrompt', {
    title: task.title,
    goal,
  });
}

export interface TaskCardSummaryView {
  /** One-sentence structured conclusion (omitted if empty or too short; never truncated prose). */
  conclusion?: string;
  /** What earlier rounds answered, oldest first, as ready-to-show lines. */
  earlier: string[];
  /** Localized status label (`task.status.<status>`). */
  statusLabel: string;
  /** Formatted duration text (`耗时 ...`), when `durationMs >= 1000`. */
  durationText?: string;
  /** Short output count label (`产出 N 个文件` or `改动 N 个文件`), when known. */
  outputText?: string;
  /** Repository branch name, when present. */
  branch?: string;
  /** Associated pull request URL, when present. */
  prUrl?: string;
  /** Short PR label (`PR #123` or `已开 PR`), when `prUrl` is present. */
  prLabel?: string;
  /** True when a valid structured conclusion is present. */
  hasConclusion: boolean;
  /** Validated structured summary object, when present on the task. */
  structured?: TaskResultSummary;
}

const PR_NUMBER_RE = /\/pull\/(\d+)(?:[/?#]|$)/i;

function formatTaskPrLabel(prUrl: string): string {
  const match = PR_NUMBER_RE.exec(prUrl.trim());
  if (match?.[1]) {
    return t('task.result.prLabel', { number: match[1] });
  }
  return t('task.result.prCreated');
}

/**
 * Build the structured compact summary view-model shared by Today's Results cards and
 * Conversation Task Result Cards (Issue #176):
 * - Prefers validated `task.resultSummary` structured fields.
 * - Gracefully degrades for historical tasks without `resultSummary` using existing structured
 *   fields (`research.findings`, `error`, `prUrl`, `branch`, `durationMs`) and short 1-sentence
 *   replies, without blindly truncating multi-section markdown prose.
 * - Omits empty or too-short conclusions so callers never render an empty shell.
 */
export function buildTaskCardSummary(
  task: Pick<
    Task,
    | 'status'
    | 'summary'
    | 'error'
    | 'durationMs'
    | 'branch'
    | 'prUrl'
    | 'research'
    | 'resultSummary'
  >,
): TaskCardSummaryView {
  const noSummarySentinel = t('task.noSummary');
  const structured = validateTaskResultSummary(task.resultSummary, { noSummarySentinel });

  let conclusion = structured?.conclusion;
  if (!conclusion) {
    if (task.status === 'failed') {
      conclusion = sanitizeTaskConclusion(task.error, { noSummarySentinel });
    } else if (task.status === 'stopped') {
      conclusion = sanitizeTaskConclusion(taskResultStoppedNote(task), { noSummarySentinel });
    } else {
      conclusion = extractStructuredConclusion({
        findings: task.research?.findings,
        replyText: task.summary,
        noSummarySentinel,
      });
    }
  }

  let outputText: string | undefined;
  if (structured?.outputFilesCount !== undefined && structured.outputFilesCount > 0) {
    outputText = t('task.result.outputFiles', { count: structured.outputFilesCount });
  } else if (structured?.changedFilesCount !== undefined && structured.changedFilesCount > 0) {
    outputText = t('task.result.changedFiles', { count: structured.changedFilesCount });
  }

  const prUrl = typeof task.prUrl === 'string' && task.prUrl.trim() ? task.prUrl.trim() : undefined;
  const prLabel = prUrl ? formatTaskPrLabel(prUrl) : undefined;
  const branch =
    typeof task.branch === 'string' && task.branch.trim() ? task.branch.trim() : undefined;
  const durationText =
    typeof task.durationMs === 'number' &&
    Number.isFinite(task.durationMs) &&
    task.durationMs >= 1000
      ? t('task.result.duration', { time: duration(task.durationMs) })
      : undefined;

  return {
    ...(conclusion ? { conclusion } : {}),
    earlier: (structured?.earlier ?? []).map((item) =>
      t('task.result.earlierRound', { round: item.round, text: item.conclusion }),
    ),
    statusLabel: t(`task.status.${task.status}`),
    ...(durationText ? { durationText } : {}),
    ...(outputText ? { outputText } : {}),
    ...(branch ? { branch } : {}),
    ...(prUrl ? { prUrl } : {}),
    ...(prLabel ? { prLabel } : {}),
    hasConclusion: Boolean(conclusion),
    ...(structured ? { structured } : {}),
  };
}

/**
 * The one-sentence result shown for a task in the conversation, on its card and on its finished
 * line: what it waits for while paused for the user, its conclusion otherwise. Undefined when the
 * worker stated none; nothing is made up for it.
 */
export function taskConversationConclusion(
  task: Parameters<typeof buildTaskCardSummary>[0] & Pick<Task, 'closure'>,
): string | undefined {
  const headline = isPendingNextTask(task) ? task.closure?.headline : undefined;
  return headline || buildTaskCardSummary(task).conclusion;
}

/** Max entries shown in Today's "你上次离开之后" card to keep Today calm (DESIGN 1.1). */
export const SINCE_LEFT_LIMIT = 3;

export interface ConcisePreview {
  headline: string;
  detail?: string;
}

export interface SinceLeftSeenState {
  /** Timestamp (ms) when the user last left Today on this device. */
  today?: number;
  /** Timestamp (ms) when the user last viewed completed messages in Chat on this device. */
  chat?: number;
  /** Timestamp (ms) when the user last viewed Routines or a Routine Report on this device. */
  routines?: number;
}

const PREVIEW_TABLE_LINE = /^\|/;
const PREVIEW_RULE_LINE = /^(?:[-*_]\s*){3,}$/;
const PREVIEW_FENCE_LINE = /^```/;
const LEAD_SENTENCE_RE = /^(.{6,72}?(?:[\u3002\uff01\uff1f]|[.!?](?=\s)))\s*(.+)$/u;

function stripTrailingZhPeriod(text: string): string {
  return text.trim().replace(/\u3002+$/u, '');
}

/**
 * Distill a potentially long Markdown routine result or assistant reply into a crisp 1-line
 * headline plus an optional 1-line muted detail preview for Today cards (DESIGN 1.1, 13).
 */
export function concisePreview(raw: string | undefined): ConcisePreview | undefined {
  if (!raw || !raw.trim()) return undefined;
  const lines = raw.split(/\r?\n/);

  let firstLine: string | undefined;
  let firstIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i]!.trim();
    if (!trimmed || PREVIEW_FENCE_LINE.test(trimmed) || PREVIEW_RULE_LINE.test(trimmed)) continue;
    const cleaned = routinePreview(trimmed);
    if (cleaned) {
      firstLine = cleaned;
      firstIdx = i;
      break;
    }
  }
  if (!firstLine) {
    const fallback = routinePreview(raw);
    return fallback ? { headline: stripTrailingZhPeriod(fallback) } : undefined;
  }

  let nextDetail: string | undefined;
  for (let i = firstIdx + 1; i < lines.length; i++) {
    const trimmed = lines[i]!.trim();
    if (!trimmed) continue;
    if (
      PREVIEW_TABLE_LINE.test(trimmed) ||
      PREVIEW_RULE_LINE.test(trimmed) ||
      PREVIEW_FENCE_LINE.test(trimmed)
    ) {
      continue;
    }
    if (trimmed.startsWith('#')) break;
    const cleaned = routinePreview(trimmed);
    if (cleaned) {
      nextDetail = stripTrailingZhPeriod(cleaned);
      break;
    }
  }

  const sentenceMatch = firstLine.length > 32 ? firstLine.match(LEAD_SENTENCE_RE) : null;
  if (sentenceMatch?.[1] && sentenceMatch[2]) {
    const headline = stripTrailingZhPeriod(sentenceMatch[1]);
    const detail = stripTrailingZhPeriod(sentenceMatch[2]);
    return {
      headline,
      ...(detail && detail !== headline ? { detail } : {}),
    };
  }

  const headline = stripTrailingZhPeriod(firstLine);
  return {
    headline,
    ...(nextDetail && nextDetail !== headline ? { detail: nextDetail } : {}),
  };
}

function maxDefined(a: number | undefined, b: number | undefined): number | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return Math.max(a, b);
}

/**
 * Effective per-device cutoff (ms) for an entry in "你上次离开之后":
 * leaving Today advances `today`; viewing Chat advances `chat` so answers already read in Chat
 * never reappear on Today; viewing Routines advances `routines`.
 */
export function effectiveSinceLeftCutoff(
  kind: 'chat' | 'routine',
  seen?: SinceLeftSeenState,
): number | undefined {
  if (!seen) return undefined;
  return kind === 'chat'
    ? maxDefined(seen.today, seen.chat)
    : maxDefined(seen.today, seen.routines);
}

/** Whether an ISO timestamp is newer than `cutoff` (always true on a fresh device with no cutoff). */
export function isAfterSinceLeftCutoff(at: string, cutoff: number | undefined): boolean {
  if (cutoff === undefined) return true;
  const ms = Date.parse(at);
  return Number.isFinite(ms) && ms > cutoff;
}

/**
 * Whether a completed routine run was already read (cross-device via daemon `hasUnreadRun`, or
 * locally via the device's routine read map).
 */
export function isRoutineAlreadyRead(
  routine: Pick<Routine, 'id' | 'lastStatus' | 'lastRunAt' | 'lastRunId' | 'hasUnreadRun'>,
  readMap?: Readonly<Record<string, string>>,
): boolean {
  if (routine.lastStatus !== 'done') return false;
  if (routine.hasUnreadRun === false) return true;
  if (routine.lastRunId && routine.hasUnreadRun !== true) return true;
  return Boolean(routine.lastRunAt && readMap?.[routine.id] === routine.lastRunAt);
}

/** Latest completed non-routine assistant reply timestamp (ms), if any. */
export function latestCompletedAssistantReplyMs(
  messages?: readonly ChatMessage[],
): number | undefined {
  if (!messages || messages.length === 0) return undefined;
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]!;
    if (msg.role !== 'assistant' || msg.routineId || !msg.text.trim()) continue;
    const ms = Date.parse(msg.at);
    if (Number.isFinite(ms)) return ms;
  }
  return undefined;
}

/** Latest routine `lastRunAt` timestamp (ms) across routines, if any. */
export function latestRoutineRunMs(routines?: readonly Routine[]): number | undefined {
  if (!routines || routines.length === 0) return undefined;
  let max: number | undefined;
  for (const routine of routines) {
    if (!routine.lastRunAt) continue;
    const ms = Date.parse(routine.lastRunAt);
    if (Number.isFinite(ms) && (max === undefined || ms > max)) max = ms;
  }
  return max;
}

/**
 * The repositories of a push on several repositories: the daemon writes one `## <repo>` section
 * per repository, starting with the exact push command (PRODUCT 3.2).
 */
export function parsePushRepos(preview: string) {
  const repos: { name: string; command: string; summary?: string }[] = [];
  for (const section of preview.split(/^## /m).slice(1)) {
    const lines = section
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    const name = lines[0];
    const command = lines.find((line) => line.startsWith('git push '));
    if (!name || !command) continue;
    const summary = lines.findLast((line) => /\b\d+[ \t]+files?[ \t]+changed/.test(line));
    repos.push({ name, command, ...(summary && { summary }) });
  }
  return repos.length > 1 ? repos : [];
}

export interface PushPreviewFile {
  path: string;
  /** The folder part of `path` with its trailing slash, or empty. */
  folder: string;
  name: string;
  added: number;
  removed: number;
  /** Bar lengths in pixels, proportional to the most changed file. */
  addPx: number;
  removePx: number;
}

export interface PushPreview {
  command: string;
  /** The commits that would be pushed, newest first, one line each. */
  commits: string[];
  totalAdded: number;
  totalRemoved: number;
  files: PushPreviewFile[];
}

/**
 * Parse the preview of a push of one repository, as the daemon writes it: the exact command, the
 * commits, then `git diff --stat`, separated by blank lines. Anything it does not fully understand
 * gives undefined, so the card shows the exact text instead of leaving something out.
 */
export function parsePushPreview(preview: string): PushPreview | undefined {
  const blocks = preview
    .trim()
    .split(/\r?\n[ \t]*\r?\n/)
    .map((block) =>
      block
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean),
    )
    .filter((block) => block.length > 0);
  const [head, ...rest] = blocks;
  const stat = rest.pop();
  if (!head || head.length !== 1 || !head[0]!.startsWith('git push ') || !stat || rest.length > 1)
    return undefined;
  const summary = stat
    .at(-1)!
    .match(/^\d+ files? changed(?:, (\d+) insertions?\(\+\))?(?:, (\d+) deletions?\(-\))?$/);
  if (!summary) return undefined;
  const rows: { path: string; total: number; plus: number; minus: number }[] = [];
  for (const line of stat.slice(0, -1)) {
    // A binary file has sizes, or nothing, where a text file has its count and bar.
    const row = line.match(/^(.+?)\s*\|\s*(?:(\d+)\s*([+-]*)|Bin(?: .*)?)$/);
    if (!row) return undefined;
    const bar = row[3] ?? '';
    const plus = bar.split('+').length - 1;
    rows.push({ path: row[1]!, total: Number(row[2] ?? 0), plus, minus: bar.length - plus });
  }
  if (rows.length === 0) return undefined;
  const most = Math.max(1, ...rows.map((row) => row.total));
  return {
    command: head[0]!,
    commits: rest[0] ?? [],
    totalAdded: Number(summary[1] ?? 0),
    totalRemoved: Number(summary[2] ?? 0),
    files: rows.map(({ path, total, plus, minus }) => {
      const marks = plus + minus;
      const added = marks > 0 ? Math.round((total * plus) / marks) : total;
      const removed = total - added;
      const bar = Math.max(12, Math.round((total / most) * 68));
      const addPx = added > 0 ? Math.max(6, Math.round((added / total) * bar)) : 0;
      const slash = path.lastIndexOf('/') + 1;
      return {
        path,
        folder: path.slice(0, slash),
        name: path.slice(slash),
        added,
        removed,
        addPx,
        removePx: removed > 0 ? Math.max(6, bar - addPx) : 0,
      };
    }),
  };
}

/** The main answer of a card, naming what a confirm-floor one does (DESIGN 3). */
export function approvalAnswerLabel(approval: Approval): string {
  if (!approval.confirmFloor) return t('approval.approveOnce');
  if (approval.effect === 'sends-as-user') return t('approval.confirm.sendsAsUser');
  if (approval.effect === 'public') return t('approval.confirm.public');
  if (approval.effect === 'money') return t('approval.confirm.money');
  return t('approval.confirm');
}

export interface WorkerPostureSummary {
  /** Honest safety boundary tier derived from isolation + native approval capability. */
  tone: 'sandbox' | 'host' | 'caution';
  hasNativeApproval: boolean;
  label: string;
}

/**
 * Derive an honest, concise safety posture summary for an external worker CLI from its
 * daemon-declared isolation tier and native approval modes (never fabricating protection).
 */
export function workerPostureSummary(
  runtime: Pick<WorkerChoice, 'isolation' | 'approvalModes'>,
): WorkerPostureSummary {
  const hasNativeApproval = Boolean(runtime.approvalModes && runtime.approvalModes.length > 0);
  if (!hasNativeApproval) {
    return {
      tone: 'caution',
      hasNativeApproval: false,
      label: t('settings.workers.postureHostNoApproval'),
    };
  }
  if (runtime.isolation === 'workspace-sandbox') {
    return {
      tone: 'sandbox',
      hasNativeApproval: true,
      label: t('settings.workers.postureSandboxApproval'),
    };
  }
  return {
    tone: 'host',
    hasNativeApproval: true,
    label: t('settings.workers.postureHostApproval'),
  };
}

/**
 * Pick the best secondary ready worker runtime for 1-click read-only cross-harness acceptance
 * verification (SoduWork pattern), or `undefined` when unavailable or ineligible.
 */
export function pickCrossReviewRuntime(
  task: Task,
  runtimes: readonly WorkerChoice[] | undefined,
): string | undefined {
  if (!runtimes || runtimes.length < 2) return undefined;
  if (task.canRunAgain === false || task.workspaceState === 'cleaned') return undefined;
  if ((task.assignments?.length ?? 1) >= 5) return undefined;
  if (pendingHandover(task)) return undefined;
  const eligibleStatus = task.status === 'done' || isPendingNextTask(task);
  if (!eligibleStatus) return undefined;
  const readyOthers = runtimes.filter(
    (rt) => rt.unavailable === undefined && rt.name !== task.runtime,
  );
  if (readyOthers.length === 0) return undefined;
  const seenRuntimes = new Set([
    task.runtime,
    ...(task.assignments ?? []).map((part) => part.runtime),
  ]);
  const score = (rt: WorkerChoice): number => {
    let s = 0;
    if (!seenRuntimes.has(rt.name)) s += 10;
    if (rt.approvalModes && rt.approvalModes.length > 0) s += 4;
    if (rt.isolation === 'workspace-sandbox') s += 2;
    return s;
  };
  return [...readyOthers].sort((a, b) => score(b) - score(a))[0]?.name;
}
