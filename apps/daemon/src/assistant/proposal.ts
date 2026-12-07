// Structured task proposals ("开任务 · 你点开始才动手"): sanitize planned branch names, summarize
// the goal, and infer expected approval prompts ("会先问你") from daemon permission rules so the
// card never relies solely on what the main assistant claims.
import { randomUUID } from 'node:crypto';
import type {
  ApprovalMode,
  ApprovalReasonCode,
  TaskMandate,
  TaskProposal,
  TaskProposalState,
  TaskRepository,
} from '@quokka/protocol';
import { t } from '@quokka/strings';
import { isApprovalMode, isApprovalReasonCode } from '../approvals/reason.ts';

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
  will_ask: string;
  context_items?: string | null;
  project?: string | null;
  repositories?: string | null;
  state: TaskProposalState;
  task_id: string | null;
  feedback: string | null;
  settled_at: number | null;
  reason_code?: string | null;
  reason?: string | null;
  approval_mode?: string | null;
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
  const reasonCode: ApprovalReasonCode | undefined = isApprovalReasonCode(row.reason_code)
    ? row.reason_code
    : undefined;
  const reason =
    typeof row.reason === 'string' && row.reason.trim() ? row.reason.trim() : undefined;
  const approvalMode: ApprovalMode | undefined = isApprovalMode(row.approval_mode)
    ? row.approval_mode
    : undefined;
  const mandate: TaskMandate | undefined =
    row.mandate === 'readonly-compute' ||
    row.mandate === 'readonly-inspect' ||
    row.mandate === 'workspace-write'
      ? row.mandate
      : undefined;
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
    ...(mandate ? { mandate } : {}),
    where: row.where_label,
    summary: row.summary,
    goal: row.goal,
    willAsk,
    ...(contextItems.length > 0 ? { contextItems } : {}),
    state: row.state,
    ...(row.task_id === null ? {} : { taskId: row.task_id }),
    ...(row.feedback === null ? {} : { feedback: row.feedback }),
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
>;

export interface InferWillAskInput {
  /** Expected approval items suggested by the assistant when calling `start_task`. */
  assistantWillAsk?: readonly string[] | undefined;
  title: string;
  goal: string;
  runtime: string;
  repository?: string | undefined;
  /** Whether a git branch is planned upfront (false for detached inspection/review tasks). */
  branchPlanned?: boolean | undefined;
  mandate?: TaskMandate | undefined;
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
  const hasRepo = Boolean(input.repository?.trim());
  const expectsBranchPush =
    hasRepo && input.mandate !== 'readonly-inspect' && input.branchPlanned !== false;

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
  // `auto`/`full-access`); `codex` prompts in `untrusted`/`on-request` (not `auto-review`/`full-access`).
  const nativeMode = input.workerApprovalMode?.trim();
  const asksOnShell =
    input.runtime === 'pi'
      ? false
      : input.runtime === 'agy'
        ? nativeMode === 'default' || nativeMode === 'accept-edits'
        : input.runtime === 'codex'
          ? nativeMode === undefined || nativeMode === 'untrusted' || nativeMode === 'on-request'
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

/** Build compact disclosure labels ("带入") for the handoff card from attached context. */
export function buildProposalContextItems(input: {
  memoryCount?: number;
  attachmentCount?: number;
  allImages?: boolean;
  contextTaskCount?: number;
  skillCount?: number;
  hasReference?: boolean;
}): string[] {
  const items: string[] = [];
  if (input.memoryCount && input.memoryCount > 0) {
    items.push(t('taskProposal.context.memory', { count: input.memoryCount }));
  }
  if (input.attachmentCount && input.attachmentCount > 0) {
    items.push(
      t(input.allImages ? 'taskProposal.context.images' : 'taskProposal.context.attachments', {
        count: input.attachmentCount,
      }),
    );
  }
  if (input.contextTaskCount && input.contextTaskCount > 0) {
    items.push(t('taskProposal.context.tasks', { count: input.contextTaskCount }));
  }
  if (input.skillCount && input.skillCount > 0) {
    items.push(t('taskProposal.context.skills', { count: input.skillCount }));
  }
  if (input.hasReference) {
    items.push(t('taskProposal.context.reference'));
  }
  return items;
}

/** Plain-text fallback preview for non-handoff surfaces such as Feishu cards. */
export function formatProposalPreview(proposal: TaskProposalInput, imageNote = ''): string {
  const worker = [proposal.runtime, proposal.model, proposal.thinking].filter(Boolean).join(' · ');
  const where = proposal.repository
    ? proposal.branch
      ? `${proposal.repository} · ${proposal.branch}`
      : proposal.repository
    : proposal.where;
  const lines = [
    `${proposal.title} · ${worker}`,
    where,
    ...(proposal.repositories ?? []).map(
      (r) =>
        `- ${r.name}${r.access === 'readonly' ? ` (${t('projects.readonlyMark')})` : proposal.branch ? ` · ${proposal.branch}` : ''}`,
    ),
    '',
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
  return lines.join('\n');
}
