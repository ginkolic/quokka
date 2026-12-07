// Universal post-turn closure evaluator & dynamic next-action sanitizer (v2 zero-custom design).
// Separates "worker turn finished" from "user goal settled" using two domain-agnostic signals:
// 1. Physical boundary guard (unsettled isolated workspace deliverables)
// 2. Semantic worker handoff (`.quokka/handoff.json`, with optional Rule-of-Two-safe fallback)
import { existsSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type {
  DynamicNextAction,
  NextActionExecutor,
  TaskClosure,
  TaskClosureStage,
  TaskMandate,
  TaskOrigin,
  TaskResultSummary,
  TaskWatch,
} from '@quokka/protocol';
import { t } from '@quokka/strings';
import { commitsSince, git, headCommit, listWorkspaceFiles, remoteUrl } from './workspace.ts';

/** Workspace-relative path for optional worker-emitted handoff JSON (excluded from git via `.quokka/`). */
export const HANDOFF_FILE_REL = '.quokka/handoff.json';
/** Prefix for deduplicated Needs you `review` items representing tasks paused in `pending-next`. */
export const REVIEW_ITEM_PREFIX = 'review:';
/** Needs you sort rank for `review` items (after approvals=0 & watchdog=10, ahead of routine/event). */
export const REVIEW_ITEM_RANK = 12;

const HANDOFF_MAX_BYTES = 32 * 1024;
const MAX_NEXT_ACTIONS = 3;
const MAX_PENDING_CHECKS = 3;
const CONTROL_CHARS_RE = /[\u0000-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/g;
const WHITESPACE_RE = /\s+/g;

const VALID_STAGES = new Set<TaskClosureStage>([
  'pending-next',
  'watching',
  'settled',
  'discarded',
]);
const VALID_EXECUTORS = new Set<NextActionExecutor>(['worker', 'assistant', 'tool']);
const ALLOWED_TOOL_REFS = new Set(['task.push', 'task.create_pr']);

export const reviewItemId = (taskId: string): string => `${REVIEW_ITEM_PREFIX}${taskId}`;

function cleanText(raw: unknown, maxChars: number): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw.replace(CONTROL_CHARS_RE, '').replace(WHITESPACE_RE, ' ').trim();
  if (!cleaned) return undefined;
  const chars = Array.from(cleaned);
  return chars.length <= maxChars
    ? cleaned
    : `${chars
        .slice(0, maxChars - 1)
        .join('')
        .trimEnd()}…`;
}

function sanitizeActionId(raw: unknown, fallback: string): string {
  if (typeof raw === 'string') {
    const cleaned = raw
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48);
    if (cleaned) return cleaned;
  }
  return fallback;
}

export function sanitizeDynamicNextActions(raw: unknown): DynamicNextAction[] {
  if (!Array.isArray(raw)) return [];
  const out: DynamicNextAction[] = [];
  const seenIds = new Set<string>();
  let hasPrimary = false;

  for (const item of raw) {
    if (out.length >= MAX_NEXT_ACTIONS) break;
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const label = cleanText(obj['label'], 48);
    const summary = cleanText(obj['summary'], 140);
    const instruction = cleanText(obj['instruction'], 2_000);
    const rawExecutor = obj['executor'];
    const executor: NextActionExecutor =
      typeof rawExecutor === 'string' && VALID_EXECUTORS.has(rawExecutor as NextActionExecutor)
        ? (rawExecutor as NextActionExecutor)
        : 'assistant';
    if (!label || !instruction) continue;

    let id = sanitizeActionId(obj['id'], `next-${out.length + 1}`);
    while (seenIds.has(id)) id = `${id}-${out.length + 1}`;
    seenIds.add(id);

    const capabilityHint = cleanText(obj['capabilityHint'], 32);
    const rawToolRef = typeof obj['toolRef'] === 'string' ? obj['toolRef'].trim() : undefined;
    const toolRef =
      executor === 'tool' && rawToolRef && ALLOWED_TOOL_REFS.has(rawToolRef)
        ? rawToolRef
        : undefined;
    const normalizedExecutor: NextActionExecutor =
      executor === 'tool' && !toolRef ? 'assistant' : executor;
    const crossesBoundary = obj['crossesBoundary'] === true;
    const primary = obj['primary'] === true && !hasPrimary;
    if (primary) hasPrimary = true;

    out.push({
      id,
      label,
      summary:
        summary ??
        (normalizedExecutor === 'worker'
          ? t('task.closure.executorWorker')
          : t('task.closure.executorAssistant')),
      executor: normalizedExecutor,
      instruction,
      ...(capabilityHint ? { capabilityHint } : {}),
      ...(crossesBoundary ? { crossesBoundary: true } : {}),
      ...(toolRef ? { toolRef } : {}),
      ...(primary ? { primary: true } : {}),
    });
  }

  // Ensure the first action carries the single primary mark when none was set explicitly.
  if (out.length > 0 && !hasPrimary) {
    out[0] = { ...out[0]!, primary: true };
  }
  return out;
}

function sanitizePendingChecks(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: string[] = [];
  for (const item of raw) {
    if (out.length >= MAX_PENDING_CHECKS) break;
    const text = cleanText(item, 140);
    if (text && !out.includes(text)) out.push(text);
  }
  return out.length > 0 ? out : undefined;
}

function sanitizeWatch(raw: unknown): TaskWatch | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as Record<string, unknown>;
  const kind = obj['kind'];
  if (kind !== 'event-source' && kind !== 'routine-check') return undefined;
  const summary = cleanText(obj['summary'], 140);
  if (!summary) return undefined;
  const detail = cleanText(obj['detail'], 140);
  const url =
    typeof obj['url'] === 'string' && /^https?:\/\//i.test(obj['url'].trim())
      ? obj['url'].trim().slice(0, 500)
      : undefined;
  const routineId = cleanText(obj['routineId'], 64);
  const updatedAt =
    typeof obj['updatedAt'] === 'string' && !Number.isNaN(Date.parse(obj['updatedAt']))
      ? obj['updatedAt']
      : new Date().toISOString();
  return {
    kind,
    summary,
    ...(detail ? { detail } : {}),
    ...(url ? { url } : {}),
    ...(routineId ? { routineId } : {}),
    updatedAt,
  };
}

/** Validate and sanitize a stored `TaskClosure` JSON payload from SQLite. */
export function validateTaskClosure(raw: unknown): TaskClosure | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as Record<string, unknown>;
  const stage = obj['stage'];
  if (typeof stage !== 'string' || !VALID_STAGES.has(stage as TaskClosureStage)) return undefined;
  const headline = cleanText(obj['headline'], 160);
  if (!headline) return undefined;
  const reasonLabel = cleanText(obj['reasonLabel'], 48);
  const pendingChecks = sanitizePendingChecks(obj['pendingChecks']);
  const nextActions = sanitizeDynamicNextActions(obj['nextActions']);
  const watch = sanitizeWatch(obj['watch']);
  const reviewItemIdVal = cleanText(obj['reviewItemId'], 96);
  const updatedAt =
    typeof obj['updatedAt'] === 'string' && !Number.isNaN(Date.parse(obj['updatedAt']))
      ? obj['updatedAt']
      : new Date().toISOString();
  return {
    stage: stage as TaskClosureStage,
    headline,
    ...(reasonLabel ? { reasonLabel } : {}),
    ...(pendingChecks ? { pendingChecks } : {}),
    nextActions,
    ...(watch ? { watch } : {}),
    ...(reviewItemIdVal ? { reviewItemId: reviewItemIdVal } : {}),
    updatedAt,
  };
}

/** Parsed optional worker handoff from `.quokka/handoff.json`. */
export interface WorkerHandoff {
  settled?: boolean;
  headline?: string;
  reasonLabel?: string;
  pendingChecks?: string[];
  nextActions?: DynamicNextAction[];
}

/** Clear any previous turn's `.quokka/handoff.json` before starting a fresh turn. */
export function clearHandoffFile(workspacePath: string | undefined): void {
  if (!workspacePath) return;
  try {
    const file = join(workspacePath, '.quokka', 'handoff.json');
    if (existsSync(file)) rmSync(file, { force: true });
  } catch {
    // Best-effort cleanup.
  }
}

/** Read and validate optional `.quokka/handoff.json` produced during the latest worker turn. */
export function readWorkerHandoff(workspacePath: string | undefined): WorkerHandoff | undefined {
  if (!workspacePath) return undefined;
  const file = join(workspacePath, '.quokka', 'handoff.json');
  if (!existsSync(file)) return undefined;
  try {
    const stat = statSync(file);
    if (!stat.isFile() || stat.size === 0 || stat.size > HANDOFF_MAX_BYTES) return undefined;
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object') return undefined;
    const settled = typeof parsed['settled'] === 'boolean' ? parsed['settled'] : undefined;
    const headline = cleanText(parsed['headline'], 160);
    const reasonLabel = cleanText(parsed['reasonLabel'], 48);
    const pendingChecks = sanitizePendingChecks(parsed['pendingChecks']);
    const nextActions = sanitizeDynamicNextActions(parsed['nextActions']);
    if (
      settled === undefined &&
      !headline &&
      !reasonLabel &&
      !pendingChecks &&
      nextActions.length === 0
    ) {
      return undefined;
    }
    return {
      ...(settled !== undefined ? { settled } : {}),
      ...(headline ? { headline } : {}),
      ...(reasonLabel ? { reasonLabel } : {}),
      ...(pendingChecks ? { pendingChecks } : {}),
      ...(nextActions.length > 0 ? { nextActions } : {}),
    };
  } catch {
    return undefined;
  }
}

/** Detect the actual checked-out git branch in `workspacePath` (handles worker `git checkout -b`). */
export async function detectActualBranch(
  workspacePath: string,
  fallbackBranch?: string,
): Promise<string | undefined> {
  try {
    const current = (await git(workspacePath, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
    if (current && current !== 'HEAD') return current;
  } catch {
    // Fall back to tracked branch when git cannot inspect HEAD.
  }
  return fallbackBranch;
}

/**
 * Count commits since `baseCommit` on `workspacePath` that are not yet on `origin/<branch>`.
 * Returns `{ totalCommits, unpushedCommits, hasRemote }`.
 */
export async function inspectGitDelivery(
  workspacePath: string,
  baseCommit: string,
  branch: string | undefined,
): Promise<{
  actualBranch: string | undefined;
  dirty: boolean;
  totalCommits: number;
  unpushedCommits: number;
  hasRemote: boolean;
}> {
  const actualBranch = await detectActualBranch(workspacePath, branch);
  let dirty = false;
  try {
    const statusOut = await git(workspacePath, ['status', '--porcelain']);
    dirty = statusOut.trim().length > 0;
  } catch {
    dirty = false;
  }

  let totalCommits = 0;
  try {
    totalCommits = await commitsSince(workspacePath, baseCommit);
  } catch {
    totalCommits = 0;
  }

  const remote = await remoteUrl(workspacePath);
  const hasRemote = Boolean(remote);
  if (totalCommits === 0) {
    return { actualBranch, dirty, totalCommits: 0, unpushedCommits: 0, hasRemote };
  }

  if (!hasRemote || !actualBranch) {
    return { actualBranch, dirty, totalCommits, unpushedCommits: totalCommits, hasRemote };
  }

  try {
    const head = await headCommit(workspacePath);
    await git(workspacePath, [
      'merge-base',
      '--is-ancestor',
      head,
      `refs/remotes/origin/${actualBranch}`,
    ]);
    return { actualBranch, dirty, totalCommits, unpushedCommits: 0, hasRemote };
  } catch {
    // Count commits ahead of remote ref if it exists, otherwise all commits since baseCommit.
    try {
      const ahead = await git(workspacePath, [
        'rev-list',
        '--count',
        `refs/remotes/origin/${actualBranch}..HEAD`,
      ]);
      const n = Number.parseInt(ahead, 10);
      return {
        actualBranch,
        dirty,
        totalCommits,
        unpushedCommits: Number.isFinite(n) && n > 0 ? n : totalCommits,
        hasRemote,
      };
    } catch {
      return { actualBranch, dirty, totalCommits, unpushedCommits: totalCommits, hasRemote };
    }
  }
}

export interface ClosureSuggestionInput {
  taskId: string;
  title: string;
  goal: string;
  resultSummary?: TaskResultSummary;
  workspaceFacts: {
    kind: 'git' | 'standalone' | 'readonly';
    branch?: string;
    unpushedCommits?: number;
    dirty?: boolean;
    hasRemote?: boolean;
    outputFiles?: string[];
  };
  enabledCapabilities: string[];
}

export interface ClosureSuggestionResult {
  headline?: string;
  reasonLabel?: string;
  nextActions: DynamicNextAction[];
}

export interface EvaluateClosureInput {
  taskId: string;
  title: string;
  goal: string;
  mandate: TaskMandate;
  inline?: boolean;
  watched: boolean;
  origin?: TaskOrigin;
  workspacePath?: string;
  branch?: string;
  baseCommit?: string;
  /** For a task on several repositories: each repository's worktree in the task's folder. */
  repos?: { path: string; baseCommit: string; branch?: string; access: 'write' | 'readonly' }[];
  prUrl?: string;
  resultSummary?: TaskResultSummary;
  enabledCapabilities?: string[];
  /** Optional Rule-of-Two-safe fallback suggester when worker omitted `.quokka/handoff.json`. */
  suggestFallback?: (input: ClosureSuggestionInput) => Promise<ClosureSuggestionResult | undefined>;
  now?: number;
}

export interface EvaluatedClosure {
  closure: TaskClosure | null;
  pendingNext: boolean;
  actualBranch?: string;
  pushState?: 'none' | 'pushed' | 'unpushed';
  unpushedCommits?: number;
  workspaceState?: 'active' | 'kept-unpushed' | 'kept-dirty';
}

function buildDeterministicFallbackActions(params: {
  title: string;
  branch?: string;
  unpushedCommits: number;
  dirty: boolean;
  hasRemote: boolean;
  hasStandaloneFiles: boolean;
}): DynamicNextAction[] {
  const actions: DynamicNextAction[] = [];

  if (params.dirty) {
    actions.push({
      id: 'commit-changes',
      label: t('task.closure.fallbackCommitLabel'),
      summary: t('task.closure.fallbackCommitSummary'),
      executor: 'worker',
      instruction: t('task.closure.fallbackCommitInstruction'),
      primary: true,
    });
  } else if (params.unpushedCommits > 0 && params.branch && params.hasRemote) {
    actions.push({
      id: 'push-branch',
      label: t('task.closure.fallbackPushLabel'),
      summary: t('task.closure.fallbackPushSummary'),
      executor: 'tool',
      toolRef: 'task.push',
      crossesBoundary: true,
      instruction: t('task.closure.fallbackPushInstruction', { branch: params.branch }),
      primary: true,
    });
  }

  actions.push({
    id: 'assistant-next',
    label: t('task.closure.fallbackReviewLabel'),
    summary: t('task.closure.fallbackReviewSummary'),
    executor: 'assistant',
    instruction: t('task.closure.fallbackReviewInstruction', { title: params.title }),
    ...(actions.length === 0 ? { primary: true } : {}),
  });

  if (actions.length < MAX_NEXT_ACTIONS) {
    actions.push({
      id: 'worker-continue',
      label: t('task.closure.fallbackContinueLabel'),
      summary: t('task.closure.fallbackContinueSummary'),
      executor: 'worker',
      instruction: t('task.closure.fallbackContinueInstruction'),
    });
  }

  return actions.slice(0, MAX_NEXT_ACTIONS);
}

/**
 * Evaluate whether a normally finished worker turn is truly settled or enters `pending-next`.
 */
export async function evaluateTaskClosure(input: EvaluateClosureInput): Promise<EvaluatedClosure> {
  const nowIso = new Date(input.now ?? Date.now()).toISOString();
  const handoff = readWorkerHandoff(input.workspacePath);
  const multi = (input.repos?.length ?? 0) > 0 && input.mandate === 'workspace-write';
  const isGitWritable = Boolean(
    multi ||
    (input.workspacePath &&
      input.baseCommit &&
      input.branch &&
      existsSync(input.workspacePath) &&
      input.mandate === 'workspace-write'),
  );
  const isStandaloneWritable = Boolean(
    !multi &&
    input.workspacePath &&
    !input.baseCommit &&
    existsSync(input.workspacePath) &&
    input.mandate === 'workspace-write',
  );

  // Inspect physical workspace deliverables (zero-LLM, universal).
  let actualBranch = input.branch;
  let shownBranch: string | undefined;
  let dirty = false;
  let totalCommits = 0;
  let unpushedCommits = 0;
  let hasRemote = false;
  let standaloneFiles: string[] = [];

  if (multi) {
    // Every repository: commits only count where the task may change it; edits count everywhere.
    for (const repo of input.repos!) {
      if (!existsSync(repo.path)) continue;
      const info = await inspectGitDelivery(repo.path, repo.baseCommit, repo.branch);
      dirty ||= info.dirty;
      if (repo.access !== 'write') continue;
      if (info.unpushedCommits > 0) shownBranch ??= info.actualBranch;
      totalCommits += info.totalCommits;
      unpushedCommits += info.unpushedCommits;
      hasRemote ||= info.hasRemote;
    }
    // A repository's own branch, for what the card says; the task keeps no single branch.
    actualBranch = undefined;
  } else if (isGitWritable && input.workspacePath && input.baseCommit) {
    const gitInfo = await inspectGitDelivery(input.workspacePath, input.baseCommit, input.branch);
    actualBranch = gitInfo.actualBranch;
    dirty = gitInfo.dirty;
    totalCommits = gitInfo.totalCommits;
    unpushedCommits = gitInfo.unpushedCommits;
    hasRemote = gitInfo.hasRemote;
  } else if (isStandaloneWritable && input.workspacePath) {
    standaloneFiles = listWorkspaceFiles(input.workspacePath).map((f) => f.path);
  }

  const pushState: 'none' | 'pushed' | 'unpushed' | undefined = isGitWritable
    ? totalCommits === 0
      ? undefined
      : !hasRemote
        ? 'none'
        : unpushedCommits > 0
          ? 'unpushed'
          : 'pushed'
    : undefined;

  const workspaceState: 'active' | 'kept-unpushed' | 'kept-dirty' | undefined = isGitWritable
    ? dirty
      ? 'kept-dirty'
      : unpushedCommits > 0
        ? 'kept-unpushed'
        : undefined
    : undefined;

  if (!multi) shownBranch = actualBranch;

  // Anti-noise guard: inline turns and unattended routine runs stay silent and self-settled.
  if (input.inline || !input.watched || input.origin?.kind === 'routine') {
    return {
      closure: null,
      pendingNext: false,
      ...(actualBranch ? { actualBranch } : {}),
      ...(pushState ? { pushState } : {}),
      ...(isGitWritable ? { unpushedCommits } : {}),
      ...(workspaceState ? { workspaceState } : {}),
    };
  }

  // Signal A: Physical boundary guard (unsettled isolated deliverables).
  const hasPhysicalUnsettled = dirty || unpushedCommits > 0 || standaloneFiles.length > 0;
  // Signal B: Semantic goal-check from worker handoff.
  const workerSaysIncomplete = handoff?.settled === false;

  if (!hasPhysicalUnsettled && !workerSaysIncomplete) {
    return {
      closure: null,
      pendingNext: false,
      ...(actualBranch ? { actualBranch } : {}),
      ...(pushState ? { pushState } : {}),
      ...(isGitWritable ? { unpushedCommits } : {}),
      ...(workspaceState ? { workspaceState } : {}),
    };
  }

  // Determine factual headline & reasonLabel.
  const defaultReasonLabel =
    dirty || unpushedCommits > 0
      ? t('task.closure.reasonWorkspaceChanges')
      : standaloneFiles.length > 0
        ? t('task.closure.reasonWorkspaceFiles')
        : t('task.closure.reasonStageIncomplete');

  const defaultHeadline = dirty
    ? t('task.closure.headlineDirty')
    : unpushedCommits > 0
      ? shownBranch
        ? t('task.closure.headlineUnpushed', { branch: shownBranch })
        : t('task.closure.headlineUnpushedShort', { count: unpushedCommits })
      : standaloneFiles.length > 0
        ? t('task.closure.headlineFiles', { count: standaloneFiles.length })
        : t('task.closure.headlineStage');

  // Resolve dynamic next actions: worker handoff > Rule-of-Two fallback suggester > deterministic fallback.
  let nextActions: DynamicNextAction[] = handoff?.nextActions ?? [];
  let fallbackHeadline: string | undefined;
  let fallbackReasonLabel: string | undefined;

  if (nextActions.length === 0 && input.suggestFallback) {
    try {
      const suggested = await input.suggestFallback({
        taskId: input.taskId,
        title: input.title,
        goal: input.goal,
        ...(input.resultSummary ? { resultSummary: input.resultSummary } : {}),
        workspaceFacts: {
          kind: isGitWritable ? 'git' : isStandaloneWritable ? 'standalone' : 'readonly',
          ...(shownBranch ? { branch: shownBranch } : {}),
          ...(isGitWritable ? { unpushedCommits, dirty, hasRemote } : {}),
          ...(standaloneFiles.length > 0 ? { outputFiles: standaloneFiles.slice(0, 8) } : {}),
        },
        enabledCapabilities: input.enabledCapabilities ?? [],
      });
      if (suggested && suggested.nextActions.length > 0) {
        nextActions = sanitizeDynamicNextActions(suggested.nextActions);
        fallbackHeadline = cleanText(suggested.headline, 160);
        fallbackReasonLabel = cleanText(suggested.reasonLabel, 48);
      }
    } catch {
      // Never block task settlement if fallback suggestion fails.
    }
  }

  if (nextActions.length === 0) {
    nextActions = buildDeterministicFallbackActions({
      title: input.title,
      ...(shownBranch ? { branch: shownBranch } : {}),
      unpushedCommits,
      dirty,
      hasRemote,
      hasStandaloneFiles: standaloneFiles.length > 0,
    });
  }

  const closure: TaskClosure = {
    stage: 'pending-next',
    headline: handoff?.headline ?? fallbackHeadline ?? defaultHeadline,
    reasonLabel: handoff?.reasonLabel ?? fallbackReasonLabel ?? defaultReasonLabel,
    ...(handoff?.pendingChecks ? { pendingChecks: handoff.pendingChecks } : {}),
    nextActions,
    reviewItemId: reviewItemId(input.taskId),
    updatedAt: nowIso,
  };

  return {
    closure,
    pendingNext: true,
    ...(actualBranch ? { actualBranch } : {}),
    ...(pushState ? { pushState } : {}),
    ...(isGitWritable ? { unpushedCommits } : {}),
    ...(workspaceState ? { workspaceState } : {}),
  };
}

const NEGATED_PUSH_RE =
  /(?:不要|别|不用|无需|暂不|先不|先别|切勿|禁止)\s*(?:直接|自动|帮我)?\s*(?:推送|推上去|推到远端|推分支|git\s+push|push)|(?:do\s+not|don't|never|without)\s+(?:auto[- ]?|git\s+)?push/i;
const NEGATED_PR_RE =
  /(?:不要|别|不用|无需|暂不|先不|先别|切勿|禁止)\s*(?:直接|自动|帮我)?\s*(?:提|创建|发|开)\s*(?:个|一个)?\s*pr|(?:do\s+not|don't|never|without)\s+(?:open|create|submit|raise)\s+(?:a\s+)?(?:pr|pull\s+request)/i;
const NEGATED_SEND_RE =
  /(?:不要|别|不用|无需|暂不|先不|先别|切勿|禁止)\s*(?:直接|自动|帮我)?\s*(?:发|发送|同步|发布|提交|通知)|(?:do\s+not|don't|never|without)\s+(?:send|post|publish|notify|sync)/i;

const EXPLICIT_PUSH_RE =
  /(?:推送|推上去|推到远端|推分支|直接推|顺便推|\bgit\s+push\b|\bpush\s+(?:the\s+|this\s+|my\s+)?branch\b|\bpush\s+it\b|\bpush\s+and\b|\bthen\s+push\b)/i;
const EXPLICIT_PR_RE =
  /(?:提\s*(?:个|一个)?\s*pr|创建\s*(?:个|一个)?\s*pr|发\s*(?:个|一个)?\s*pr|开\s*(?:个|一个)?\s*pr|\b(?:open|create|submit|raise)\s+(?:a\s+)?(?:pr|pull\s+request)\b)/i;
const CHAIN_CONNECTOR_RE =
  /(?:完后|完之后|完成后|做好后|改完后|写完后|之后直接|然后直接|顺便|并直接|接着发|接着同步|\band\s+then\b|\bthen\s+(?:send|post|publish|sync|notify|create|update|draft)\b)/i;
const TARGET_KEYWORDS = [
  '飞书',
  'feishu',
  '邮件',
  'email',
  'notion',
  'linear',
  'slack',
  'github',
  '通知',
  '同步',
  '发布',
  '汇报',
  '草稿',
  '合入',
  'merge',
];

/**
 * Phase 3: Conservatively detect whether the user's own `task.intent` (NEVER external data or
 * worker output) explicitly requested carrying out `action` right after the current stage.
 * Returning true ONLY pre-raises a confirm-floor approval card in Needs you; nothing ever auto-runs.
 */
export function detectDirectNextIntent(
  intent: string | undefined,
  action: DynamicNextAction | undefined,
): boolean {
  if (!intent?.trim() || !action) return false;
  const raw = intent.trim();
  const lower = raw.toLowerCase();

  if (action.executor === 'tool' && action.toolRef === 'task.push') {
    if (NEGATED_PUSH_RE.test(raw)) return false;
    if (EXPLICIT_PUSH_RE.test(raw)) return true;
    return !NEGATED_PR_RE.test(raw) && EXPLICIT_PR_RE.test(raw);
  }

  if (action.executor === 'tool' && action.toolRef === 'task.create_pr') {
    if (NEGATED_PR_RE.test(raw)) return false;
    return EXPLICIT_PR_RE.test(raw);
  }

  if (NEGATED_SEND_RE.test(raw)) return false;
  if (!CHAIN_CONNECTOR_RE.test(raw)) return false;

  const hint = action.capabilityHint?.trim().toLowerCase();
  if (hint && hint.length >= 2) {
    // Require word boundaries for ASCII hints so short substrings like "in" never falsely match.
    const matched = /^[a-z0-9_-]+$/.test(hint)
      ? hint.length >= 3 &&
        new RegExp(`\\b${hint.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(lower)
      : lower.includes(hint);
    if (matched) return true;
  }

  const actionText = `${action.label} ${action.summary}`.toLowerCase();
  return TARGET_KEYWORDS.some((kw) => lower.includes(kw) && actionText.includes(kw));
}
