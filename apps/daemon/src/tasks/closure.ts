// Universal post-turn closure evaluator & dynamic next-action sanitizer.
// Default-to-done model with two domain-agnostic signals:
// 1. Structural isolation trap (new unlanded changes inside an isolated git worktree)
// 2. Daemon-side Closure Judge (Rule-of-Two isolated, default-settled semantic check for
//    blocking decisions or user-requested boundary actions)
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type {
  DynamicNextAction,
  NextActionExecutor,
  TaskClosure,
  TaskClosureStage,
  TaskOrigin,
  TaskResultSummary,
  TaskWatch,
} from '@quokka/protocol';
import { t } from '@quokka/strings';
import type { SubmittedTurnReceipt } from './context-tools.ts';
import { commitsSince, git, headCommit, listWorkspaceFiles, remoteUrl } from './workspace.ts';

/** Prefix for deduplicated Needs you `review` items representing tasks paused in `pending-next`. */
export const REVIEW_ITEM_PREFIX = 'review:';
/** Needs you sort rank for `review` items (after approvals=0 & watchdog=10, ahead of routine/event). */
export const REVIEW_ITEM_RANK = 12;

const MAX_NEXT_ACTIONS = 3;
const MAX_PENDING_CHECKS = 3;
const REPLY_EXCERPT_MAX = 1_600;
const REPLY_EXCERPT_HEAD = 600;
const REPLY_EXCERPT_TAIL = 980;
const CONTROL_CHARS_RE = /[\u0000-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/g;
const WHITESPACE_RE = /\s+/g;

const VALID_STAGES = new Set<TaskClosureStage>([
  'pending-next',
  'watching',
  'settled',
  'discarded',
]);
const VALID_EXECUTORS = new Set<NextActionExecutor>(['worker', 'tool']);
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
        : 'worker';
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
      executor === 'tool' && !toolRef ? 'worker' : executor;
    const crossesBoundary = obj['crossesBoundary'] === true;
    const primary = obj['primary'] === true && !hasPrimary;
    if (primary) hasPrimary = true;

    out.push({
      id,
      label,
      summary:
        summary ??
        (normalizedExecutor === 'tool'
          ? t('task.closure.executorTool')
          : t('task.closure.executorWorker')),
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

export function sanitizePendingChecks(raw: unknown): string[] | undefined {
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

/** Snapshot of a git worktree's HEAD and working-tree status before a turn starts. */
export interface GitRepoSnapshot {
  head: string | undefined;
  statusPorcelain: string;
}

/** Capture lightweight git state before running a turn so closure can detect per-turn deltas. */
export async function snapshotGitState(workspacePath: string): Promise<GitRepoSnapshot> {
  if (!existsSync(workspacePath)) return { head: undefined, statusPorcelain: '' };
  const [head, statusPorcelain] = await Promise.all([
    headCommit(workspacePath).catch(() => undefined),
    git(workspacePath, ['status', '--porcelain']).catch(() => ''),
  ]);
  return { head, statusPorcelain };
}

/** Build a bounded head+tail excerpt of the worker's final reply for the Closure Judge. */
export function buildReplyExcerpt(replyText: string | undefined): string | undefined {
  if (!replyText) return undefined;
  const trimmed = replyText.trim();
  if (!trimmed) return undefined;
  if (trimmed.length <= REPLY_EXCERPT_MAX) return trimmed;
  const head = trimmed.slice(0, REPLY_EXCERPT_HEAD).trimEnd();
  const tail = trimmed.slice(-REPLY_EXCERPT_TAIL).trimStart();
  return `${head}\n...\n${tail}`;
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
 * Inspect a git worktree's branch, dirty state, HEAD commit, and commits ahead of `origin/<branch>`.
 */
export async function inspectGitDelivery(
  workspacePath: string,
  baseCommit: string,
  branch: string | undefined,
): Promise<{
  actualBranch: string | undefined;
  head: string | undefined;
  statusPorcelain: string;
  dirty: boolean;
  totalCommits: number;
  unpushedCommits: number;
  hasRemote: boolean;
}> {
  const actualBranch = await detectActualBranch(workspacePath, branch);
  let statusPorcelain = '';
  try {
    statusPorcelain = (await git(workspacePath, ['status', '--porcelain'])).trim();
  } catch {
    statusPorcelain = '';
  }
  const dirty = statusPorcelain.length > 0;
  const head = await headCommit(workspacePath).catch(() => undefined);

  let totalCommits = 0;
  try {
    totalCommits = await commitsSince(workspacePath, baseCommit);
  } catch {
    totalCommits = 0;
  }

  const remote = await remoteUrl(workspacePath);
  const hasRemote = Boolean(remote);
  if (totalCommits === 0) {
    return {
      actualBranch,
      head,
      statusPorcelain,
      dirty,
      totalCommits: 0,
      unpushedCommits: 0,
      hasRemote,
    };
  }

  if (!hasRemote || !actualBranch || !head) {
    return {
      actualBranch,
      head,
      statusPorcelain,
      dirty,
      totalCommits,
      unpushedCommits: totalCommits,
      hasRemote,
    };
  }

  try {
    await git(workspacePath, [
      'merge-base',
      '--is-ancestor',
      head,
      `refs/remotes/origin/${actualBranch}`,
    ]);
    return {
      actualBranch,
      head,
      statusPorcelain,
      dirty,
      totalCommits,
      unpushedCommits: 0,
      hasRemote,
    };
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
        head,
        statusPorcelain,
        dirty,
        totalCommits,
        unpushedCommits: Number.isFinite(n) && n > 0 ? n : totalCommits,
        hasRemote,
      };
    } catch {
      return {
        actualBranch,
        head,
        statusPorcelain,
        dirty,
        totalCommits,
        unpushedCommits: totalCommits,
        hasRemote,
      };
    }
  }
}

export type ClosureVerdict = 'settled' | 'needs_decision' | 'needs_boundary_action';

export interface ClosureVerificationFacts {
  /** Deduplicated latest status per verification/failed command executed in this turn. */
  checks: { command: string; status: 'passed' | 'failed'; staleAfterEdits?: boolean }[];
  /** Total failed tool steps recorded during this turn. */
  failedSteps: number;
  /** True when an edit step ran after any passing verification command in this turn. */
  editedAfterLastPass: boolean;
}

export interface ClosureJudgeInput {
  taskId: string;
  title: string;
  goal: string;
  /** The specific user prompt for THIS turn (follow-up instruction or Turn 1 goal). */
  turnPrompt: string;
  turnNum: number;
  /** Bounded excerpt (head + tail) of the worker's final reply for this turn. */
  replyExcerpt?: string;
  resultSummary?: TaskResultSummary;
  workspaceFacts: {
    kind: 'git' | 'in-place' | 'standalone' | 'readonly';
    branch?: string;
    unpushedCommits?: number;
    dirty?: boolean;
    hasRemote?: boolean;
    turnMutatedGit?: boolean;
    outputFiles?: string[];
  };
  /** Objective daemon-observed verification checks and step failures from this turn. */
  verificationFacts?: ClosureVerificationFacts;
  /** Optional host-verified structured delivery receipt submitted via `quokka_submit_result`. */
  submittedReceipt?: SubmittedTurnReceipt;
  /** True when Condition 1 (isolated git worktree with new unlanded changes) already triggered. */
  physicalTrap: boolean;
  enabledCapabilities: string[];
}

export interface ClosureJudgment {
  verdict: ClosureVerdict;
  headline?: string;
  reasonLabel?: string;
  pendingChecks?: string[];
  nextActions: DynamicNextAction[];
}

export interface EvaluateClosureInput {
  taskId: string;
  title: string;
  goal: string;
  /** What the user asked in THIS turn (defaults to `goal`). */
  turnPrompt?: string;
  turnNum?: number;
  /** Worker's final reply text for this turn (bounded before sending to the Closure Judge). */
  replyText?: string;
  watched: boolean;
  origin?: TaskOrigin;
  workspacePath?: string;
  /** True when `workspacePath` is an in-place writable local folder (not an isolated shadow copy). */
  inPlace?: boolean;
  branch?: string;
  baseCommit?: string;
  /** True when an earlier turn of this task already finished cleanly (enables per-turn delta gating). */
  hasPriorCompletedTurn?: boolean;
  /** Pre-turn git state snapshot for single-repo workspaces. */
  beforeGit?: GitRepoSnapshot;
  /** For a task on several repositories: each member under the task's folder. */
  repos?: {
    path: string;
    baseCommit: string;
    branch?: string;
    access: 'write' | 'readonly';
    localFolder?: boolean;
    beforeGit?: GitRepoSnapshot;
  }[];
  prUrl?: string;
  resultSummary?: TaskResultSummary;
  /** Objective daemon-observed verification checks and step failures from this turn. */
  verificationFacts?: ClosureVerificationFacts;
  /** Optional host-verified structured delivery receipt submitted via `quokka_submit_result`. */
  submittedReceipt?: SubmittedTurnReceipt;
  enabledCapabilities?: string[];
  /** Daemon-side Rule-of-Two-safe Closure Judge (decides semantic closure & next actions). */
  judgeClosure?: (input: ClosureJudgeInput) => Promise<ClosureJudgment | undefined>;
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
  branch?: string;
  unpushedCommits: number;
  dirty: boolean;
  hasRemote: boolean;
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

  if (actions.length < MAX_NEXT_ACTIONS) {
    actions.push({
      id: 'worker-continue',
      label: t('task.closure.fallbackContinueLabel'),
      summary: t('task.closure.fallbackContinueSummary'),
      executor: 'worker',
      instruction: t('task.closure.fallbackContinueInstruction'),
      ...(actions.length === 0 ? { primary: true } : {}),
    });
  }

  return actions.slice(0, MAX_NEXT_ACTIONS);
}

/**
 * Evaluate whether a normally finished worker turn is settled (`done`) or enters `pending-next`.
 * Default-to-done: only a new unlanded mutation inside an isolated git worktree (Condition 1) or
 * an explicit Daemon Closure Judge non-settled verdict (Condition 2) raises `Needs you`.
 */
export async function evaluateTaskClosure(input: EvaluateClosureInput): Promise<EvaluatedClosure> {
  const nowIso = new Date(input.now ?? Date.now()).toISOString();
  const gitRepos = (input.repos ?? []).filter((r) => !r.localFolder && Boolean(r.baseCommit));
  const hasReposList = (input.repos?.length ?? 0) > 0;
  const multiGit = gitRepos.length > 0;
  const isGitWritable = Boolean(
    multiGit ||
    (!hasReposList && input.workspacePath && input.baseCommit && existsSync(input.workspacePath)),
  );
  const isInPlace = Boolean(
    !isGitWritable && (input.inPlace || (hasReposList && gitRepos.length === 0)),
  );
  const isStandalone = Boolean(
    !isGitWritable && !isInPlace && input.workspacePath && existsSync(input.workspacePath),
  );

  // Inspect physical workspace state (strictly scoped to real isolated git worktrees).
  let actualBranch = input.branch;
  let shownBranch: string | undefined;
  let dirty = false;
  let totalCommits = 0;
  let unpushedCommits = 0;
  let pushableUnpushedCommits = 0;
  let hasRemote = false;
  let turnMutatedGit = false;
  let standaloneFiles: string[] = [];

  if (multiGit) {
    for (const repo of gitRepos) {
      if (!existsSync(repo.path)) continue;
      const info = await inspectGitDelivery(repo.path, repo.baseCommit, repo.branch);
      const mutated = repo.beforeGit
        ? info.head !== repo.beforeGit.head ||
          info.statusPorcelain !== repo.beforeGit.statusPorcelain
        : true;
      if (mutated) turnMutatedGit = true;
      dirty ||= info.dirty;
      if (repo.access !== 'write') continue;
      if (info.hasRemote && info.unpushedCommits > 0) {
        shownBranch ??= info.actualBranch;
        pushableUnpushedCommits += info.unpushedCommits;
      }
      totalCommits += info.totalCommits;
      unpushedCommits += info.unpushedCommits;
      hasRemote ||= info.hasRemote;
    }
    actualBranch = undefined;
  } else if (isGitWritable && input.workspacePath && input.baseCommit) {
    const gitInfo = await inspectGitDelivery(input.workspacePath, input.baseCommit, input.branch);
    actualBranch = gitInfo.actualBranch;
    dirty = gitInfo.dirty;
    totalCommits = gitInfo.totalCommits;
    unpushedCommits = gitInfo.unpushedCommits;
    hasRemote = gitInfo.hasRemote;
    pushableUnpushedCommits = hasRemote ? unpushedCommits : 0;
    turnMutatedGit = input.beforeGit
      ? gitInfo.head !== input.beforeGit.head ||
        gitInfo.statusPorcelain !== input.beforeGit.statusPorcelain
      : true;
  } else if (isStandalone && input.workspacePath) {
    // Informational only for the Closure Judge; standalone files never force `pending-next`.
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

  if (!multiGit) shownBranch = actualBranch;

  const gitMeta = {
    ...(actualBranch ? { actualBranch } : {}),
    ...(pushState ? { pushState } : {}),
    ...(isGitWritable ? { unpushedCommits } : {}),
    ...(workspaceState ? { workspaceState } : {}),
  };

  // Anti-noise guard: unattended runs (`watched: false`) stay silent and self-settled, whereas
  // tasks explicitly approved and started by the user (`watched: true`, including from a routine
  // proposal) evaluate closure normally.
  if (!input.watched) {
    return { closure: null, pendingNext: false, ...gitMeta };
  }

  // Condition 1: Structural isolation trap — only isolated git worktrees with NEW unlanded
  // dirty edits or pushable unpushed commits (first completed turn or per-turn git delta).
  const gitDeltaApplies = !input.hasPriorCompletedTurn || turnMutatedGit;
  // Commits the user asked to keep local are where they belong: nothing is left to decide.
  const keepLocal = userKeepsLocal(input);
  const physicalTrap =
    isGitWritable && gitDeltaApplies && (dirty || (pushableUnpushedCommits > 0 && !keepLocal));

  // Condition 2: Daemon-side Closure Judge (default-settled; runs both to enrich Condition 1
  // next actions and to detect semantic blocking decisions / user-requested boundary actions).
  let judgment: ClosureJudgment | undefined;
  if (input.judgeClosure) {
    const replyExcerpt = buildReplyExcerpt(input.replyText);
    const workspaceKind: ClosureJudgeInput['workspaceFacts']['kind'] = isGitWritable
      ? 'git'
      : isInPlace
        ? 'in-place'
        : isStandalone
          ? 'standalone'
          : 'readonly';
    try {
      judgment = await input.judgeClosure({
        taskId: input.taskId,
        title: input.title,
        goal: input.goal,
        turnPrompt: input.turnPrompt?.trim() || input.goal,
        turnNum: input.turnNum ?? 1,
        ...(replyExcerpt ? { replyExcerpt } : {}),
        ...(input.resultSummary ? { resultSummary: input.resultSummary } : {}),
        workspaceFacts: {
          kind: workspaceKind,
          ...(shownBranch ? { branch: shownBranch } : {}),
          ...(isGitWritable
            ? { unpushedCommits: pushableUnpushedCommits, dirty, hasRemote, turnMutatedGit }
            : {}),
          ...(isStandalone && standaloneFiles.length > 0
            ? { outputFiles: standaloneFiles.slice(0, 8) }
            : {}),
        },
        ...(input.verificationFacts ? { verificationFacts: input.verificationFacts } : {}),
        ...(input.submittedReceipt ? { submittedReceipt: input.submittedReceipt } : {}),
        physicalTrap,
        enabledCapabilities: input.enabledCapabilities ?? [],
      });
    } catch {
      // Never block task settlement if the Closure Judge fails or times out.
      judgment = undefined;
    }
  }

  const sanitizedJudgeActions =
    judgment && judgment.verdict !== 'settled'
      ? sanitizeDynamicNextActions(
          // Never suggest the very step the user ruled out.
          keepLocal && Array.isArray(judgment.nextActions)
            ? judgment.nextActions.filter(
                (action) => action?.toolRef !== 'task.push' && action?.toolRef !== 'task.create_pr',
              )
            : judgment.nextActions,
        )
      : [];
  const semanticPending =
    Boolean(judgment) && judgment!.verdict !== 'settled' && sanitizedJudgeActions.length > 0;

  if (!physicalTrap && !semanticPending) {
    return { closure: null, pendingNext: false, ...gitMeta };
  }

  // Resolve factual defaults + judge enrichments.
  const defaultReasonLabel =
    dirty || pushableUnpushedCommits > 0
      ? t('task.closure.reasonWorkspaceChanges')
      : t('task.closure.reasonStageIncomplete');

  const defaultHeadline = dirty
    ? t('task.closure.headlineDirty')
    : pushableUnpushedCommits > 0
      ? shownBranch
        ? t('task.closure.headlineUnpushed', { branch: shownBranch })
        : t('task.closure.headlineUnpushedShort', { count: pushableUnpushedCommits })
      : t('task.closure.headlineStage');

  const nextActions =
    sanitizedJudgeActions.length > 0
      ? sanitizedJudgeActions
      : buildDeterministicFallbackActions({
          ...(shownBranch ? { branch: shownBranch } : {}),
          unpushedCommits: pushableUnpushedCommits,
          dirty,
          hasRemote,
        });

  const judgeHeadline =
    judgment && judgment.verdict !== 'settled' ? cleanText(judgment.headline, 160) : undefined;
  const judgeReasonLabel =
    judgment && judgment.verdict !== 'settled' ? cleanText(judgment.reasonLabel, 48) : undefined;
  const judgePendingChecks =
    judgment && judgment.verdict !== 'settled'
      ? sanitizePendingChecks(judgment.pendingChecks)
      : undefined;

  const closure: TaskClosure = {
    stage: 'pending-next',
    headline: judgeHeadline ?? defaultHeadline,
    reasonLabel: judgeReasonLabel ?? defaultReasonLabel,
    ...(judgePendingChecks ? { pendingChecks: judgePendingChecks } : {}),
    nextActions,
    reviewItemId: reviewItemId(input.taskId),
    updatedAt: nowIso,
  };

  return {
    closure,
    pendingNext: true,
    ...gitMeta,
  };
}

const NEGATED_PUSH_RE =
  /(?:不要|别|不用|无需|暂不|先不|先别|切勿|禁止)\s*(?:直接|自动|帮我)?\s*(?:推送|推上去|推到远端|推分支|git\s+push|push)|(?:do\s+not|don't|never|without)\s+(?:auto[- ]?|git\s+)?push/i;
const NEGATED_PR_RE =
  /(?:不要|别|不用|无需|暂不|先不|先别|切勿|禁止)\s*(?:直接|自动|帮我)?\s*(?:提|创建|发|开)\s*(?:个|一个)?\s*pr|(?:do\s+not|don't|never|without)\s+(?:open|create|submit|raise)\s+(?:a\s+)?(?:pr|pull\s+request)/i;
const NEGATED_SEND_RE =
  /(?:不要|别|不用|无需|暂不|先不|先别|切勿|禁止)\s*(?:直接|自动|帮我)?\s*(?:发|发送|同步|发布|提交|通知)|(?:do\s+not|don't|never|without)\s+(?:send|post|publish|notify|sync)/i;

/**
 * Whether the user said not to push. What they said last decides; a goal built from a Needs you
 * item quotes GitHub, so only their follow-ups count there.
 */
function userKeepsLocal(
  input: Pick<EvaluateClosureInput, 'goal' | 'turnPrompt' | 'turnNum' | 'origin'>,
): boolean {
  const followUp = (input.turnNum ?? 1) > 1 ? input.turnPrompt?.trim() : undefined;
  if (followUp) {
    if (NEGATED_PUSH_RE.test(followUp)) return true;
    if (EXPLICIT_PUSH_RE.test(followUp) || EXPLICIT_PR_RE.test(followUp)) return false;
  }
  return input.origin?.kind !== 'needs-you' && NEGATED_PUSH_RE.test(input.goal);
}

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
