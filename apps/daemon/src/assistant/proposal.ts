// Structured task proposals ("开任务 · 你点开始才动手"): sanitize planned branch names, summarize
// the goal, and infer expected approval prompts ("会先问你") from daemon permission rules so the
// card never relies solely on what the main assistant claims.
import { randomUUID } from 'node:crypto';
import type {
  ApprovalMode,
  ApprovalReasonCode,
  TaskAssignment,
  TaskProposal,
  TaskProposalState,
  TaskRepository,
} from '@quokka/protocol';
import { t } from '@quokka/strings';
import { isApprovalMode, isApprovalReasonCode } from '../approvals/reason.ts';

export interface TaskProposalHandoffMeta {
  /** True when edits happen directly inside an in-place host directory (no git branch isolation). */
  inPlaceWrite?: boolean;
  /** Local space alias when started from a local mount or single-folder local project. */
  mount?: string;
  /** Selected skill IDs passed to the worker. */
  skillIds?: string[];
  /** Conversation attachment IDs passed to the worker. */
  attachmentIds?: string[];
  /** Referenced prior task IDs passed to the worker. */
  contextTaskIds?: string[];
  /** Selected prior conversation message IDs attached verbatim. */
  contextMessageIds?: number[];
  /** Optional async synthesis wakeup mode when the started task settles. */
  reportBack?: 'synthesize';
}

export interface TaskProposalRow {
  approval_id: string;
  message_id: number | null;
  title: string;
  runtime: string;
  model: string | null;
  thinking: string | null;
  repository: string | null;
  branch: string | null;
  mandate?: string | null;
  where_label: string;
  summary: string;
  goal: string;
  context?: string | null;
  will_ask: string;
  context_items?: string | null;
  handoff_meta?: string | null;
  project?: string | null;
  repositories?: string | null;
  assignments?: string | null;
  state: TaskProposalState;
  task_id: string | null;
  feedback: string | null;
  settled_at: number | null;
  reason_code?: string | null;
  reason?: string | null;
  approval_mode?: string | null;
}

export function parseHandoffMeta(raw: string | null | undefined): TaskProposalHandoffMeta {
  if (typeof raw !== 'string' || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object') return {};
    const strList = (v: unknown) =>
      Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.length > 0) : [];
    const skillIds = strList(parsed['skillIds']);
    const attachmentIds = strList(parsed['attachmentIds']);
    const contextTaskIds = strList(parsed['contextTaskIds']);
    const mount =
      typeof parsed['mount'] === 'string' && parsed['mount'].trim()
        ? parsed['mount'].trim()
        : undefined;
    const contextMessageIds = Array.isArray(parsed['contextMessageIds'])
      ? parsed['contextMessageIds'].filter(
          (x): x is number => typeof x === 'number' && Number.isInteger(x) && x > 0,
        )
      : [];
    return {
      ...(parsed['inPlaceWrite'] === true ? { inPlaceWrite: true } : {}),
      ...(mount ? { mount } : {}),
      ...(skillIds.length > 0 ? { skillIds } : {}),
      ...(attachmentIds.length > 0 ? { attachmentIds } : {}),
      ...(contextTaskIds.length > 0 ? { contextTaskIds } : {}),
      ...(contextMessageIds.length > 0 ? { contextMessageIds } : {}),
      ...(parsed['reportBack'] === 'synthesize' ? { reportBack: 'synthesize' as const } : {}),
    };
  } catch {
    return {};
  }
}

export function toTaskProposal(row: TaskProposalRow): TaskProposal {
  let willAsk: string[] = [];
  try {
    const parsed = JSON.parse(row.will_ask);
    if (Array.isArray(parsed)) willAsk = parsed.filter((x): x is string => typeof x === 'string');
  } catch {
    willAsk = [];
  }
  let contextItems: string[] = [];
  if (typeof row.context_items === 'string' && row.context_items) {
    try {
      const parsed = JSON.parse(row.context_items);
      if (Array.isArray(parsed))
        contextItems = parsed.filter((x): x is string => typeof x === 'string');
    } catch {
      contextItems = [];
    }
  }
  let repositories: TaskRepository[] = [];
  if (typeof row.repositories === 'string' && row.repositories) {
    try {
      const parsed = JSON.parse(row.repositories);
      if (Array.isArray(parsed))
        repositories = parsed.filter(
          (x): x is TaskRepository =>
            typeof x === 'object' &&
            x !== null &&
            typeof x.name === 'string' &&
            (x.source === 'provider' || x.source === 'local') &&
            (x.access === 'write' || x.access === 'readonly'),
        );
    } catch {
      repositories = [];
    }
  }
  let assignments: TaskAssignment[] = [];
  if (row.assignments) {
    try {
      const parsed = JSON.parse(row.assignments);
      if (Array.isArray(parsed)) assignments = parsed as TaskAssignment[];
    } catch {
      assignments = [];
    }
  }
  const reasonCode: ApprovalReasonCode | undefined = isApprovalReasonCode(row.reason_code)
    ? row.reason_code
    : undefined;
  const reason =
    typeof row.reason === 'string' && row.reason.trim() ? row.reason.trim() : undefined;
  const approvalMode: ApprovalMode | undefined = isApprovalMode(row.approval_mode)
    ? row.approval_mode
    : undefined;
  const handoffMeta = parseHandoffMeta(row.handoff_meta);
  const context =
    typeof row.context === 'string' && row.context.trim() ? row.context.trim() : undefined;
  return {
    approvalId: row.approval_id,
    title: row.title,
    runtime: row.runtime,
    ...(row.model === null ? {} : { model: row.model }),
    ...(row.thinking === null ? {} : { thinking: row.thinking }),
    ...(row.repository === null ? {} : { repository: row.repository }),
    ...(row.branch === null ? {} : { branch: row.branch }),
    ...(row.project ? { project: row.project } : {}),
    ...(repositories.length > 0 ? { repositories } : {}),
    ...(assignments.length > 0 ? { assignments } : {}),
    where: row.where_label,
    ...(handoffMeta.inPlaceWrite ? { inPlaceWrite: true } : {}),
    summary: row.summary,
    goal: row.goal,
    ...(context ? { context } : {}),
    willAsk,
    ...(contextItems.length > 0 ? { contextItems } : {}),
    state: row.state,
    ...(row.task_id === null ? {} : { taskId: row.task_id }),
    ...(row.feedback === null ? {} : { feedback: row.feedback }),
    ...(handoffMeta.reportBack === 'synthesize' ? { reportBack: 'synthesize' } : {}),
    ...(row.settled_at === null ? {} : { settledAt: new Date(row.settled_at).toISOString() }),
    ...(reasonCode ? { reasonCode } : {}),
    ...(reason ? { reason } : {}),
    ...(approvalMode ? { approvalMode } : {}),
  };
}

const BRANCH_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,63}$/;
const SUMMARY_MAX = 160;
const WILL_ASK_ITEM_MAX = 80;
const WILL_ASK_MAX = 6;
const CONTEXT_NAME_MAX = 28;

export type TaskProposalInput = Omit<
  TaskProposal,
  | 'approvalId'
  | 'state'
  | 'taskId'
  | 'feedback'
  | 'settledAt'
  | 'reasonCode'
  | 'reason'
  | 'approvalMode'
> & {
  /** Internal handoff metadata persisted in `task_proposal.handoff_meta` for faithful "改一下". */
  handoffMeta?: TaskProposalHandoffMeta;
};

export interface InferWillAskInput {
  /** Expected approval items suggested by the assistant (optional; daemon rules are authoritative). */
  assistantWillAsk?: readonly string[] | undefined;
  title: string;
  goal: string;
  runtime: string;
  repository?: string | undefined;
  /** True when the target includes a git repository (provider repo, local git-worktree, or multi-repo git member). */
  hasGitTarget?: boolean | undefined;
  /** Whether a git branch is planned upfront (false for detached inspection/review tasks). */
  branchPlanned?: boolean | undefined;
  /** Effective native approval mode configured for this external worker in Settings. */
  workerApprovalMode?: string | undefined;
  approvalMode: ApprovalMode;
}

/** Validate and clean a planned git branch name; undefined when absent or unsafe. */
export function sanitizeBranchName(raw?: string): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim().replace(/^refs\/heads\//, '');
  if (!trimmed || !BRANCH_PATTERN.test(trimmed)) return undefined;
  if (
    trimmed.includes('..') ||
    trimmed.includes('//') ||
    trimmed.includes('@{') ||
    trimmed.endsWith('/') ||
    trimmed.endsWith('.') ||
    trimmed.endsWith('.lock')
  )
    return undefined;
  return trimmed;
}

/** Pick a valid planned new branch name for a repository task. */
export function plannedBranchName(requested?: string): string {
  return sanitizeBranchName(requested) ?? `quokka/${randomUUID().slice(0, 8)}`;
}

/** Produce a concise one-line goal summary for the handoff card ("要做什么"). */
export function summarizeGoal(goal: string, requestedSummary?: string): string {
  const clean = (value: string) => value.replace(/\s+/g, ' ').trim();
  const clamp = (value: string) =>
    value.length > SUMMARY_MAX ? `${value.slice(0, SUMMARY_MAX - 1).trimEnd()}…` : value;
  const preferred = requestedSummary ? clean(requestedSummary) : '';
  if (preferred) return clamp(preferred);
  const firstLine =
    goal
      .split(/\r?\n/)
      .map((line) => clean(line))
      .find(Boolean) ?? clean(goal);
  const sentence = firstLine.match(/^(.+?[。！？!?]|.+?\.(?=\s|$))/)?.[1] ?? firstLine;
  return clamp(sentence);
}

/** Reading or changing files inside the task's workspace (PRODUCT 5, "What asks"). */
const WORKSPACE_ONLY_HINT =
  /新建文件|创建文件|修改文件|编辑文件|改动文件|删除文件|写入文件|读取文件|读文件|改代码|写代码|工作区(?:里|内|中)|\b(?:create|edit|modify|write|read|delete)\s+(?:a\s+)?files?\b/i;
const LEAVES_WORKSPACE_HINT = /工作区(?:外|以外|之外)|outside/i;

/**
 * True for an assistant hint that names only steps inside the task's workspace. Those never ask
 * in any approval mode, so the start-task card must not promise to ask about them.
 */
export function isWorkspaceOnlyHint(hint: string): boolean {
  return WORKSPACE_ONLY_HINT.test(hint) && !LEAVES_WORKSPACE_HINT.test(hint);
}

/**
 * Merge assistant-provided `willAsk` hints with daemon permission rules for the target runtime,
 * repository, and approval mode. Never trusts the assistant alone: repository tasks always disclose
 * pushing branches, confirm-floor intents (PRs / public comments) are added when detected, and
 * runtimes or modes that ask for shell commands or boundary crossings disclose them too.
 */
export function inferProposalWillAsk(input: InferWillAskInput): string[] {
  const items: string[] = [];
  const seen = new Set<string>();
  const add = (raw: string) => {
    const cleaned = raw.replace(/\s+/g, ' ').trim();
    if (!cleaned) return;
    const bounded =
      cleaned.length > WILL_ASK_ITEM_MAX
        ? `${cleaned.slice(0, WILL_ASK_ITEM_MAX - 1).trimEnd()}…`
        : cleaned;
    const key = bounded.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    items.push(bounded);
  };
  const hasTopic = (pattern: RegExp) => items.some((item) => pattern.test(item));

  for (const hint of input.assistantWillAsk ?? []) {
    if (typeof hint === 'string' && !isWorkspaceOnlyHint(hint)) add(hint);
  }

  const combined = `${input.title}\n${input.goal}`;
  const hasRepo = input.hasGitTarget ?? Boolean(input.repository?.trim());
  const expectsBranchPush = hasRepo && input.branchPlanned !== false;

  if (expectsBranchPush) {
    // Repo tasks with a planned branch cross the workspace boundary when pushing commits.
    if (!hasTopic(/推送|push/i)) add(t('taskProposal.willAsk.pushBranch'));
  }
  if (hasRepo) {
    // Opening a PR is a confirm-floor public action.
    if (
      /\bPR\b|pull\s*request|拉取请求|开\s*PR|创建\s*PR/i.test(combined) &&
      !hasTopic(/\bPR\b|pull\s*request|拉取请求/i)
    ) {
      add(t('taskProposal.willAsk.openPr'));
    }
    // Posting comments or replies on an issue or PR is a confirm-floor public action.
    if (/评论|回复|comment|reply/i.test(combined) && !hasTopic(/评论|回复|comment|reply/i)) {
      const issueNum = combined.match(/#(\d{1,7})\b/)?.[1];
      add(
        issueNum
          ? t('taskProposal.willAsk.commentIssue', { number: issueNum })
          : t('taskProposal.willAsk.commentGithub'),
      );
    }
  }

  // Derive terminal-command prompting honestly from the runtime's actual configured native mode
  // (#248, #249): `pi` has no built-in approval; `agy` prompts in `default`/`accept-edits` (not
  // `auto`/`full-access`); `codex` prompts in `untrusted`/`on-request` (not `auto-review`/`full-access`);
  // `claude` prompts in `default`/`acceptEdits` (not `auto`/`bypassPermissions`).
  const nativeMode = input.workerApprovalMode?.trim();
  const asksOnShell =
    input.runtime === 'pi'
      ? false
      : input.runtime === 'agy'
        ? nativeMode === 'default' || nativeMode === 'accept-edits'
        : input.runtime === 'codex'
          ? nativeMode === undefined || nativeMode === 'untrusted' || nativeMode === 'on-request'
          : input.runtime === 'claude'
            ? nativeMode === undefined || nativeMode === 'default' || nativeMode === 'acceptEdits'
            : input.approvalMode === 'ask';
  if (asksOnShell && !hasTopic(/命令|终端|shell|command|bash|powershell/i)) {
    add(t('taskProposal.willAsk.runCommand'));
  }

  // Tasks without a planned branch still ask on anything crossing the workspace boundary or
  // writing externally, so the list is never misleadingly empty.
  if (
    !expectsBranchPush &&
    !hasTopic(/工作区外|外部|对外|越界|推送|发布|评论|发送|删除|outside|external|publish/i)
  ) {
    add(t('taskProposal.willAsk.outsideBoundary'));
  }

  return items.slice(0, WILL_ASK_MAX);
}

function formatShortNames(names: readonly string[], maxShown = 2): string {
  const clean = names
    .map((n) => n.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .map((n) =>
      n.length > CONTEXT_NAME_MAX ? `${n.slice(0, CONTEXT_NAME_MAX - 1).trimEnd()}…` : n,
    );
  if (clean.length <= maxShown) return clean.join(t('handoff.listSeparator'));
  const head = clean.slice(0, maxShown).join(t('handoff.listSeparator'));
  return `${head}${t('taskProposal.context.moreSuffix', { count: clean.length })}`;
}

/** Build compact, named disclosure labels ("带入") for the handoff card from attached context. */
export function buildProposalContextItems(input: {
  conversationTurns?: number;
  hasQuotedContext?: boolean;
  memoryLabels?: readonly string[];
  memoryCount?: number;
  attachmentNames?: readonly string[];
  attachmentCount?: number;
  allImages?: boolean;
  contextTaskTitles?: readonly string[];
  contextTaskCount?: number;
  skillNames?: readonly string[];
  skillCount?: number;
  hasReference?: boolean;
}): string[] {
  const items: string[] = [];
  if (input.conversationTurns && input.conversationTurns > 0) {
    items.push(t('taskProposal.context.conversationTurns', { count: input.conversationTurns }));
  }
  if (input.hasQuotedContext) {
    items.push(t('taskProposal.context.quoted'));
  }
  if (input.memoryLabels && input.memoryLabels.length > 0) {
    items.push(input.memoryLabels.join(t('handoff.listSeparator')));
  } else if (input.memoryCount && input.memoryCount > 0) {
    items.push(t('taskProposal.context.memory', { count: input.memoryCount }));
  }
  const namedAttachments = (input.attachmentNames ?? []).filter((n) => n.trim().length > 0);
  if (
    namedAttachments.length > 0 &&
    namedAttachments.length === (input.attachmentCount ?? namedAttachments.length)
  ) {
    items.push(
      t('taskProposal.context.attachmentsNamed', {
        names: formatShortNames(namedAttachments),
      }),
    );
  } else if (input.attachmentCount && input.attachmentCount > 0) {
    items.push(
      t(input.allImages ? 'taskProposal.context.images' : 'taskProposal.context.attachments', {
        count: input.attachmentCount,
      }),
    );
  }
  const namedTasks = (input.contextTaskTitles ?? []).filter((n) => n.trim().length > 0);
  if (namedTasks.length > 0) {
    items.push(
      t('taskProposal.context.tasksNamed', {
        names: formatShortNames(namedTasks.map((title) => `「${title}」`)),
      }),
    );
  } else if (input.contextTaskCount && input.contextTaskCount > 0) {
    items.push(t('taskProposal.context.tasks', { count: input.contextTaskCount }));
  }
  const namedSkills = (input.skillNames ?? []).filter((n) => n.trim().length > 0);
  if (namedSkills.length > 0) {
    items.push(
      t('taskProposal.context.skillsNamed', {
        names: formatShortNames(namedSkills),
      }),
    );
  } else if (input.skillCount && input.skillCount > 0) {
    items.push(t('taskProposal.context.skills', { count: input.skillCount }));
  }
  if (input.hasReference) {
    items.push(t('taskProposal.context.reference'));
  }
  return items;
}

/** Each agent's part on a line of its own, for a preview, the approval model and the assistant. */
export function formatAssignments(parts: readonly TaskAssignment[]): string[] {
  return parts.map((part, idx) => {
    const worker = [part.runtime, part.model, part.thinking].filter(Boolean).join(' · ');
    const notes = [
      ...(part.together ? [t('handoff.assignment.together')] : []),
      ...(!part.together && part.isolation === 'copy' ? [t('handoff.assignment.copy')] : []),
      ...(part.pauseAfter ? [t('handoff.assignment.pause')] : []),
    ];
    const note = notes.length > 0 ? `（${notes.join('，')}）` : '';
    const extras = [
      ...(part.focusPaths && part.focusPaths.length > 0
        ? [t('task.assignment.focusNote', { paths: part.focusPaths.join(', ') })]
        : []),
      ...(part.constraints && part.constraints.length > 0
        ? [t('task.assignment.constraintNote', { constraints: part.constraints.join('；') })]
        : []),
    ];
    const suffix = extras.length > 0 ? ` ${extras.join(' ')}` : '';
    return `${idx + 1}. ${worker}：${part.title}${note}。${part.instruction}${suffix}`;
  });
}

/** `claude、codex › pi`: 、 between agents that work at the same time, › from one to the next. */
export function formatLineup(
  parts: readonly Pick<TaskAssignment, 'runtime' | 'together'>[],
): string {
  return parts
    .map((part, idx) => (idx === 0 ? '' : part.together ? '、' : ' › ') + part.runtime)
    .join('');
}

/** Plain-text fallback preview for non-handoff surfaces such as Feishu cards. */
export function formatProposalPreview(proposal: TaskProposalInput, imageNote = ''): string {
  const parts = proposal.assignments ?? [];
  const worker =
    parts.length > 0
      ? formatLineup(parts)
      : [proposal.runtime, proposal.model, proposal.thinking].filter(Boolean).join(' · ');
  const whereBase = proposal.repository
    ? proposal.branch
      ? `${proposal.repository} · ${proposal.branch}`
      : proposal.repository
    : proposal.branch
      ? `${proposal.where} · ${proposal.branch}`
      : proposal.where;
  const where = proposal.inPlaceWrite ? `${whereBase} · ${t('handoff.inPlaceWrite')}` : whereBase;
  const lines = [
    `${proposal.title} · ${worker}`,
    where,
    ...(proposal.repositories ?? []).map(
      (r) =>
        `- ${r.name}${r.access === 'readonly' ? ` (${t('projects.readonlyMark')})` : proposal.branch ? ` · ${proposal.branch}` : ''}`,
    ),
    '',
    // Before the goal, so a long goal never pushes a worker out of what the approval model reads.
    ...(parts.length > 0 ? [...formatAssignments(parts), ''] : []),
    proposal.goal,
    ...(proposal.contextItems && proposal.contextItems.length > 0
      ? [
          '',
          `${t('handoff.field.context')}：${proposal.contextItems.join(t('handoff.listSeparator'))}`,
        ]
      : []),
    ...(proposal.willAsk.length > 0 ? ['', proposal.willAsk.join('、')] : []),
  ];
  return `${lines.join('\n')}${imageNote}`;
}

/**
 * The user-confirmed intent of an approved task proposal: only the fields displayed on the handoff
 * card that the user explicitly pressed 开始 on (title, target location, and concise summary).
 * Excludes stale unrelated chat messages and the unexpanded full goal body (which may quote
 * untrusted external text).
 */
export function proposalIntent(proposal: TaskProposalInput): string {
  const title = proposal.title.trim();
  const where = (
    proposal.repository
      ? proposal.branch
        ? `${proposal.repository} (${proposal.branch})`
        : proposal.repository
      : proposal.where
  ).trim();
  const summary = proposal.summary.trim();
  const lines = [title];
  if (where) lines.push(where);
  // Every repository by name, so naming the project counts as naming each of them (#251).
  if (proposal.repositories && proposal.repositories.length > 0)
    lines.push(proposal.repositories.map((r) => r.name).join(', '));
  if (summary && summary !== title) lines.push(summary);
  for (const part of proposal.assignments ?? []) lines.push(`${part.runtime}：${part.title}`);
  return lines.join('\n');
}
