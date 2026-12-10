// Runs tasks: a workspace, multi-turn worker sessions with context continuity, queued/interrupt
// follow-ups, and guarded git push / pull request delivery. The worker asks the gate before every
// action that leaves its workspace; the daemon owns the workspace, turns, queue, push and PR flow.
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import type { RepoProvider, TaskReferenceInput } from '@quokka/plugin-sdk';
import {
  extractStructuredConclusion,
  TASK_SUMMARY_MAX_OUTPUTS,
  validateTaskResultSummary,
  type ChatAttachment,
  type TaskClosure,
  type TaskDraft,
  type TaskFile,
  type TaskMandate,
  type TaskNextRequest,
  type TaskOrigin,
  type TaskOutputImage,
  type TaskPrRequest,
  type TaskResultSummary,
  type WorkerModelCatalog,
} from '@quokka/protocol';
import { t } from '@quokka/strings';
import type { ApprovalGate } from '../approvals/gate.ts';
import { isImageAttachment } from '../assistant/attachments.ts';
import type { QuokkaMcpGateway, WorkerMcpGatewayInfo } from '../mcp/gateway.ts';
import type { Ledger } from '../platform/ledger.ts';
import { UserError } from '../shared/errors.ts';
import { redact } from '../shared/redact.ts';
import type { SkillRegistry } from '../skills/store.ts';
import {
  compactTurnSummary,
  DEFAULT_BRIEF_PROFILE,
  LATER_INSTRUCTIONS_MAX,
  PRIOR_SUMMARY_INLINE_COUNT,
  PRIOR_SUMMARY_INLINE_MAX,
  renderFollowUpDelta,
  renderTaskBrief,
  type BriefReference,
  type ReferencedTaskBrief,
  type TaskBrief,
} from './brief.ts';
import { removeTaskWorkspace } from './cleanup.ts';
import {
  detectActualBranch,
  detectDirectNextIntent,
  evaluateTaskClosure,
  REVIEW_ITEM_RANK,
  reviewItemId,
  snapshotGitState,
  type ClosureJudgeInput,
  type ClosureJudgment,
  type GitRepoSnapshot,
} from './closure.ts';
import { ResearchTracker } from './research.ts';
import {
  readWorkerConfig,
  SessionResumeError,
  type WorkerFileAttachment,
  type WorkerImage,
  type WorkerMount,
  type WorkerRuntime,
  type WorkerStep,
  type WorkerStreamDelta,
  type WorkerTurn,
  type WorkerUpdateRun,
} from './worker.ts';
import { BUILTIN_RUNTIME_NAME } from './builtin-worker.ts';
import { ENDED, isMultiRepo, type TaskRecord, type TaskRepoRecord } from './store.ts';
import { reachesOutside } from './outside-workspace.ts';
import {
  collectNewWorkspaceImages,
  commitLog,
  commitsSince,
  diffStat,
  ensureQuokkaGitExcluded,
  ensureWorkspaceBranch,
  extractWorkspaceMarkdownImagePaths,
  git,
  hasWorkspaceChanges,
  headCommit,
  listChangedReposFiles,
  listChangedWorkspaceFiles,
  listStagedWorkspaceFiles,
  listStagedWorkspaceImages,
  listWorkspaceFiles,
  prepareReadonlyWorkspace,
  prepareStandaloneWorkspace,
  prepareWorkspace,
  pushBranch,
  pushFingerprint,
  pushRefspec,
  readStagedBriefReferences,
  readWorkspaceContextTaskIds,
  readWorkspaceSkillIds,
  remoteBranchCommit,
  remoteUrl,
  reopenWorkspace,
  rewriteWorkspaceMarkdownImagePaths,
  saveWorkspaceContextTaskIds,
  saveWorkspaceSkillIds,
  snapshotWorkspaceImages,
  stageBriefReferences,
  stageEnabledSkills,
  stagePriorTurnsFile,
  stageReferencedTaskFiles,
  stageWorkspaceAttachments,
  taskBranch,
  writeReposAgentsFile,
  type StagedSkill,
  type TaskAttachmentInput,
  type Workspace,
  type WorkspaceRepo,
} from './workspace.ts';

/** Where a task works and what it is told, found once the task has started. */
export interface Prepared {
  repository: string;
  base?: string;
  goal?: string;
  references?: TaskReferenceInput[];
}

export interface TaskInput {
  title: string;
  goal: string;
  /** The user's own request, separate from external context such as CI logs (for Auto approvals). */
  intent?: string;
  /** Optional structured reference context separated from `goal` as read-only data. */
  references?: TaskReferenceInput[];
  /** A local repository path; or leave it to `prepare`. */
  repository?: string;
  /** Human-readable repository slug such as `owner/name`. */
  repoName?: string;
  base?: string;
  /** Optional planned branch name for a new repository task. */
  branch?: string;
  /** Where the task was started from. */
  origin?: TaskOrigin;
  /** Finds the repository and the goal after the task shows up, such as by cloning it. */
  prepare?: (task: { id: string; signal: AbortSignal }) => Promise<Prepared>;
  runtime?: string;
  /** Optional model override for this task; falls back to Settings per-runtime default or CLI default. */
  model?: string;
  /** Optional thinking/reasoning level override for this task. */
  thinking?: string;
  /** Reference images and files from the conversation to stage inside the task's workspace. */
  attachments?: TaskAttachmentInput[];
  /** Optional up to 3 prior task ids whose summaries and files are attached as context. */
  contextTaskIds?: string[];
  /** Optional explicit skill ids to surface in the task prompt (all enabled skills stay staged on disk). */
  skillIds?: string[];
  /** Someone is following the task, so its approval cards wait rather than expire. */
  watched?: boolean;
  /** Immutable execution scope boundary; defaults to `'workspace-write'`. */
  mandate?: TaskMandate;
  /** True when launched via Sync-until-Async inline fast path. */
  inline?: boolean;
  /** Optional named local directory mount resolved from Settings. */
  mount?: WorkerMount;
  /** Token usage attribution bucket for this task (`'triage'` for speculative read-only triage). */
  usageSource?: 'task' | 'triage';
  /** The project the repositories came from, when the task started from one. */
  project?: string;
  /**
   * For a task on several repositories: each one, in order. `prepare` fills in the checkout of
   * those from the plugin that provides repositories.
   */
  repos?: {
    name: string;
    source: 'provider' | 'local';
    access: 'write' | 'readonly';
    repository?: string;
    base?: string;
  }[];
}

/** Default foreground Sync-until-Async fast-path window (25 seconds). */
export const DEFAULT_INLINE_WAIT_MS = 25_000;

export type StartAndWaitResult =
  | {
      outcome: 'done' | 'failed' | 'stopped';
      task: TaskRecord;
      reply: string;
      files: TaskFile[];
      /** Raster images produced in the inline task's workspace (ready to attach to the assistant's reply). */
      outputImages?: TaskOutputImage[];
    }
  | {
      outcome: 'yielded';
      reason: 'timeout' | 'approval' | 'aborted';
      task: TaskRecord;
      approvalId?: string;
    };

function attachmentMetas(
  attachments?: readonly TaskAttachmentInput[],
): ChatAttachment[] | undefined {
  if (!attachments || attachments.length === 0) return undefined;
  const metas = attachments.flatMap((a) => (a.meta ? [a.meta] : []));
  return metas.length > 0 ? metas : undefined;
}

export interface StartAndWaitOptions {
  /** Maximum milliseconds to wait inline before yielding to background (default 25_000). */
  waitMs?: number;
  /** Abort signal from the active assistant turn (stops the inline task if aborted before yield). */
  signal?: AbortSignal;
  /** Live worker step callback so the conversation draft can show progress while waiting. */
  onStep?: (step: WorkerStep) => void;
}

export interface RunnerOptions {
  ledger: Ledger;
  gate: ApprovalGate;
  /** Where workspaces live: the state directory's workspaces/. */
  workspaces: string;
  runtimes: Record<string, WorkerRuntime>;
  /** Optional built-in sandboxed micro-worker (`builtin`) for `readonly-compute` tasks. */
  builtinRuntime?: WorkerRuntime | undefined;
  /** The runtime a task uses when it names none; read when the task starts. */
  defaultRuntime: () => string;
  /** The active repository plugin, for opening pull requests from pushed task branches. */
  repoProvider?: () => RepoProvider | undefined;
  /** Unified skill registry; enabled skills are staged read-only under .quokka/skills/. */
  skills?: SkillRegistry;
  /** Loopback MCP Gateway; grants each turn an ephemeral token to invoke Quokka plugins & skills. */
  mcpGateway?: QuokkaMcpGateway | undefined;
  /** Called once when a task reaches a terminal or pending-next state after a turn completes. */
  onTaskEnded?: (task: TaskRecord, meta: { inlineCompleted: boolean }) => void;
  /** Daemon-side Rule-of-Two-safe Closure Judge deciding semantic closure and next actions. */
  judgeClosure?: (input: ClosureJudgeInput) => Promise<ClosureJudgment | undefined>;
  /** Enabled plugin/capability display names passed only as names to the Closure Judge. */
  enabledCapabilities?: () => string[];
}

/** Outcome of a push proposal triggered via `TaskRunner.push`. */
export type PushSettlement =
  | { status: 'pushed'; branch: string }
  | { status: 'failed'; branch: string; reason: string }
  | {
      status: 'not-pushed';
      branch: string;
      reason: 'blocked' | 'denied' | 'expired' | 'void' | 'cancelled';
    };

export interface PushOptions {
  /** Force a confirm-floor card (never bypassed by Auto, Full access, or standing grants). */
  confirmFloor?: boolean;
  /** Whether someone is watching; defaults to true. False lets the card expire without acting. */
  watched?: boolean;
  /** Called once the push approval card is raised. */
  onAsk?: (approvalId: string) => void;
  /** Called once the push attempt finishes, fails, or is not approved. */
  onSettled?: (result: PushSettlement) => void;
}

/** The longest instruction the user can give a task. */
export const INSTRUCTION_MAX = 4000;
const PR_TITLE_MAX = 120;
const PR_BODY_MAX = 10_000;
const RESUME_FOLLOW_UP_PROMPT =
  'The user resumed this task after stopping it earlier. Continue from where you left off in this workspace without starting over, keeping your prior progress and findings.';

export class TaskRunner {
  private readonly options: RunnerOptions;
  private readonly running = new Map<
    string,
    { stop: AbortController; done: Promise<void>; control: TurnControl }
  >();
  private readonly inlineWaiters = new Map<string, InlineWaiter>();
  private readonly queuedAttachments = new Map<string, TaskAttachmentInput[]>();
  private readonly usageSources = new Map<string, 'task' | 'triage'>();
  private readonly creatingPr = new Set<string>();
  private readonly directNextControllers = new Map<string, AbortController>();
  private readonly closing = new AbortController();
  private readonly taskDraftListeners = new Set<(draft: TaskDraft) => void>();
  private readonly activeDrafts = new Map<string, Map<string, TaskDraft>>();
  private readonly draftFlushTimers = new Map<string, ReturnType<typeof setTimeout>>();

  /**
   * Subscribe to ephemeral live streaming updates (`event: task.draft`) across active tasks.
   * Immediately replays any currently active streaming items so clients joining mid-turn see
   * live prose/thinking/tool output with zero blank gap.
   */
  subscribeTaskDrafts(listener: (draft: TaskDraft) => void): () => void {
    this.taskDraftListeners.add(listener);
    for (const items of this.activeDrafts.values()) {
      for (const draft of items.values()) {
        try {
          listener(draft);
        } catch {
          // Listener errors must never disrupt other subscribers.
        }
      }
    }
    return () => {
      this.taskDraftListeners.delete(listener);
    };
  }

  private broadcastTaskDraft(draft: TaskDraft): void {
    for (const listener of this.taskDraftListeners) {
      try {
        listener(draft);
      } catch {
        // Ignore broken listener; stream close handler unsubscribes it.
      }
    }
  }

  private pushTaskDraftDelta(taskId: string, turn: number, update: WorkerStreamDelta): void {
    const key = `${taskId}:${update.itemId}`;
    let perTask = this.activeDrafts.get(taskId);
    if (!perTask) {
      perTask = new Map();
      this.activeDrafts.set(taskId, perTask);
    }
    const existing = perTask.get(update.itemId);
    const maxLen = update.kind === 'tool_output' ? 16_000 : 120_000;
    const combined = (existing?.text ?? '') + update.delta;
    const bounded =
      update.kind === 'tool_output' && combined.length > maxLen
        ? combined.slice(-maxLen)
        : combined.slice(0, maxLen);

    if (update.done) {
      const pendingTimer = this.draftFlushTimers.get(key);
      if (pendingTimer) {
        clearTimeout(pendingTimer);
        this.draftFlushTimers.delete(key);
      }
      perTask.delete(update.itemId);
      if (perTask.size === 0) this.activeDrafts.delete(taskId);
      this.broadcastTaskDraft({
        taskId,
        turn,
        itemId: update.itemId,
        kind: update.kind,
        text: '',
        done: true,
      });
      return;
    }

    if (!update.delta) return;
    const next: TaskDraft = {
      taskId,
      turn,
      itemId: update.itemId,
      kind: update.kind,
      text: bounded,
    };
    perTask.set(update.itemId, next);
    if (!this.draftFlushTimers.has(key)) {
      // Send first chunk promptly, then coalesce high-frequency token bursts every 50ms.
      if (!existing) {
        this.broadcastTaskDraft(next);
      }
      const timer = setTimeout(() => {
        this.draftFlushTimers.delete(key);
        const latest = this.activeDrafts.get(taskId)?.get(update.itemId);
        if (latest) this.broadcastTaskDraft(latest);
      }, 50);
      timer.unref?.();
      this.draftFlushTimers.set(key, timer);
    }
  }

  private clearTaskDrafts(taskId: string): void {
    for (const [key, timer] of this.draftFlushTimers) {
      if (key.startsWith(`${taskId}:`)) {
        clearTimeout(timer);
        this.draftFlushTimers.delete(key);
      }
    }
    const perTask = this.activeDrafts.get(taskId);
    if (!perTask) return;
    this.activeDrafts.delete(taskId);
    for (const draft of perTask.values()) {
      this.broadcastTaskDraft({
        taskId: draft.taskId,
        turn: draft.turn,
        itemId: draft.itemId,
        kind: draft.kind,
        text: '',
        done: true,
      });
    }
  }

  constructor(options: RunnerOptions) {
    this.options = options;
    // Tasks that were running when the daemon stopped have lost their worker.
    for (const task of options.ledger.tasks.interrupted())
      options.ledger.tasks.update(task.id, {
        status: 'failed',
        currentStep: null,
        error: t('task.interrupted'),
      });
  }

  private resolveRuntime(name: string): WorkerRuntime | undefined {
    if (name === BUILTIN_RUNTIME_NAME && this.options.builtinRuntime) {
      return this.options.builtinRuntime;
    }
    return this.options.runtimes[name];
  }

  /** Whether the built-in sandboxed micro-worker is registered. */
  hasBuiltin(): boolean {
    return this.options.builtinRuntime !== undefined;
  }

  /** Why the built-in micro-worker cannot run now; undefined when ready. */
  builtinUnavailable(): string | undefined {
    if (!this.options.builtinRuntime) {
      return t('task.unknownRuntime', { runtime: BUILTIN_RUNTIME_NAME });
    }
    return this.options.builtinRuntime.unavailable?.();
  }

  private createAndLaunch(
    input: TaskInput,
    beforeLaunch?: (created: TaskRecord) => void,
  ): TaskRecord {
    const runtimeName = input.runtime ?? this.options.defaultRuntime();
    const runtime = this.resolveRuntime(runtimeName);
    if (!runtime) throw new UserError(t('task.unknownRuntime', { runtime: runtimeName }));
    const unavailable = runtime.unavailable?.();
    if (unavailable) {
      const anyAvailable = Object.values(this.options.runtimes).some(
        (rt) => rt.unavailable?.() === undefined,
      );
      throw new UserError(
        !input.runtime && !anyAvailable ? t('task.noAvailableWorker') : unavailable,
      );
    }
    const savedConfig = readWorkerConfig(this.options.ledger, runtime.name);
    const model = input.model?.trim() || savedConfig.model;
    const thinking = input.thinking?.trim() || savedConfig.thinking;
    const task = this.options.ledger.tasks.create({
      title: input.title,
      goal: input.goal,
      runtime: runtime.name,
      ...(model ? { model } : {}),
      ...(thinking ? { thinking } : {}),
      repository: input.repository ?? '',
      ...(input.repoName === undefined ? {} : { repoName: input.repoName }),
      ...(input.base === undefined ? {} : { base: input.base }),
      ...(input.branch === undefined ? {} : { branch: input.branch }),
      ...(input.intent === undefined ? {} : { intent: input.intent }),
      ...(input.origin === undefined ? {} : { origin: input.origin }),
      ...(input.mandate === undefined ? {} : { mandate: input.mandate }),
      ...(input.inline === undefined ? {} : { inline: input.inline }),
      ...(input.project ? { project: input.project } : {}),
      ...(input.repos && input.repos.length > 0 ? { repos: input.repos } : {}),
    });
    const firstTurnMetas = attachmentMetas(input.attachments);
    const firstTurn = this.options.ledger.tasks.startTurn(
      task.id,
      input.goal,
      firstTurnMetas ? { attachments: firstTurnMetas } : {},
    );
    if (input.usageSource) this.usageSources.set(task.id, input.usageSource);
    const created = this.options.ledger.tasks.get(task.id)!;
    beforeLaunch?.(created);
    this.launch(
      created,
      runtime,
      input.watched ?? true,
      input.prepare,
      false,
      firstTurn.num,
      undefined,
      input.attachments,
      input.contextTaskIds,
      input.mount,
      input.references,
      input.skillIds,
    );
    return created;
  }

  start(input: TaskInput): TaskRecord {
    return this.createAndLaunch(input);
  }

  /**
   * Sync-until-Async fast path for lightweight tasks (PRODUCT 3.2): starts a task and waits up to
   * `waitMs` (default 25s) while streaming live steps. Finishes inline if the task ends cleanly
   * within the window; immediately yields to a background task if it exceeds `waitMs` OR triggers
   * any approval card (preventing conversation deadlocks).
   */
  async startAndWait(
    input: TaskInput,
    options: StartAndWaitOptions = {},
  ): Promise<StartAndWaitResult> {
    const waitMs = Math.max(50, options.waitMs ?? DEFAULT_INLINE_WAIT_MS);
    let resolveRace!: (result: StartAndWaitResult) => void;
    const race = new Promise<StartAndWaitResult>((resolve) => (resolveRace = resolve));
    let settled = false;
    let taskId = '';
    let timer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      if (taskId) this.inlineWaiters.delete(taskId);
      options.signal?.removeEventListener('abort', onAbort);
    };

    const promoteToBackground = (id: string): TaskRecord => {
      const latest = this.options.ledger.tasks.get(id);
      if (latest?.inline) {
        return this.options.ledger.tasks.update(id, { inline: false });
      }
      return latest!;
    };

    const finish = (result: StartAndWaitResult) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolveRace(result);
    };

    const onAbort = () => {
      if (settled || !taskId) return;
      try {
        this.stop(taskId);
      } catch {
        // Already ended.
      }
      const latest = promoteToBackground(taskId);
      finish({ outcome: 'yielded', reason: 'aborted', task: latest });
    };

    const created = this.createAndLaunch({ ...input, inline: true }, (rec) => {
      taskId = rec.id;
      this.inlineWaiters.set(rec.id, {
        ...(options.onStep ? { onStep: options.onStep } : {}),
        resolveDone: (doneTask) => {
          const files =
            doneTask.workspace && existsSync(doneTask.workspace)
              ? listWorkspaceFiles(doneTask.workspace)
              : [];
          const outputImages =
            doneTask.workspace && existsSync(doneTask.workspace)
              ? collectNewWorkspaceImages(doneTask.workspace, new Map())
              : [];
          const outcome =
            doneTask.status === 'done'
              ? 'done'
              : doneTask.status === 'stopped'
                ? 'stopped'
                : 'failed';
          finish({
            outcome,
            task: doneTask,
            reply: doneTask.summary ?? doneTask.error ?? t('task.noSummary'),
            files,
            ...(outputImages.length > 0 ? { outputImages } : {}),
          });
        },
        resolveYield: (reason, approvalId) => {
          const latest = promoteToBackground(rec.id);
          finish({
            outcome: 'yielded',
            reason,
            task: latest,
            ...(approvalId ? { approvalId } : {}),
          });
        },
      });
    });

    if (options.signal?.aborted) {
      onAbort();
      return race;
    }
    options.signal?.addEventListener('abort', onAbort, { once: true });

    timer = setTimeout(() => {
      if (settled) return;
      const latest = promoteToBackground(created.id);
      finish({ outcome: 'yielded', reason: 'timeout', task: latest });
    }, waitMs);
    timer.unref();

    return race;
  }

  private yieldInline(taskId: string, reason: 'approval', approvalId?: string): void {
    const waiter = this.inlineWaiters.get(taskId);
    if (!waiter) return;
    waiter.resolveYield(reason, approvalId);
  }

  private settleTaskEnded(task: TaskRecord): void {
    const waiter = this.inlineWaiters.get(task.id);
    if (waiter) {
      waiter.resolveDone(task);
      if (!this.closing.signal.aborted) {
        this.options.onTaskEnded?.(task, { inlineCompleted: true });
      }
      return;
    }
    if (!this.closing.signal.aborted) {
      this.options.onTaskEnded?.(task, { inlineCompleted: false });
    }
  }

  /**
   * Tell a task something new (PRODUCT 3.2). While active, defaults to `queue` (runs automatically
   * after the current turn ends without interrupting or withdrawing approvals), or `interrupt`
   * (stops the current turn, takes back waiting cards, and starts a new turn right away). Once
   * ended, continues in the same workspace with preserved session context.
   */
  instruct(
    id: string,
    text?: string,
    mode: 'queue' | 'interrupt' = 'queue',
    options?: {
      freshSession?: boolean;
      attachments?: TaskAttachmentInput[];
      model?: string;
      thinking?: string;
    },
  ): TaskRecord {
    const { ledger } = this.options;
    const task = ledger.tasks.get(id);
    if (!task) throw new UserError(t('task.notFound'));
    const nextModel =
      options?.model !== undefined
        ? options.model.trim()
          ? options.model.trim()
          : null
        : undefined;
    const nextThinking =
      options?.thinking !== undefined
        ? options.thinking.trim()
          ? options.thinking.trim()
          : null
        : undefined;
    const modelUpdate: { model?: string | null; thinking?: string | null } = {
      ...(nextModel !== undefined ? { model: nextModel } : {}),
      ...(nextThinking !== undefined ? { thinking: nextThinking } : {}),
    };
    const said = text?.trim() ?? '';
    if (said.length > INSTRUCTION_MAX) throw new UserError(t('task.instructionTooLong'));
    const extraAttachments =
      options?.attachments && options.attachments.length > 0 ? options.attachments : undefined;
    const effectiveSaid =
      said ||
      (extraAttachments
        ? `[${t(
            extraAttachments.every((a) => isImageAttachment(a))
              ? 'assistant.imageCount'
              : 'assistant.attachmentCount',
            { count: extraAttachments.length },
          )}]`
        : '');
    // A run still winding down counts as running, so a task never runs twice at once.
    // A `waiting` task paused in `pending-next` (not actively running) is idle and ready for a new turn.
    const idle =
      !this.running.has(id) &&
      (ENDED.includes(task.status) ||
        (task.status === 'waiting' && task.closure?.stage === 'pending-next'));
    if (!effectiveSaid && !idle) throw new UserError(t('task.instructionEmpty'));

    if (!idle) {
      if (modelUpdate.model !== undefined || modelUpdate.thinking !== undefined) {
        ledger.tasks.update(id, modelUpdate);
      }
      if (mode === 'queue') {
        const queued = ledger.tasks.enqueue(
          id,
          effectiveSaid,
          Date.now(),
          attachmentMetas(extraAttachments),
        );
        if (extraAttachments) this.queuedAttachments.set(queued.id, extraAttachments);
        return ledger.tasks.get(id)!;
      }
      const entry = this.running.get(id);
      if (!entry) throw new UserError(t('task.cannotRunAgain'));
      entry.control.interrupts.push({
        text: effectiveSaid,
        ...(extraAttachments ? { attachments: extraAttachments } : {}),
      });
      entry.control.phase?.abort();
      return ledger.tasks.get(id)!;
    }

    const runtime = this.resolveRuntime(task.runtime);
    if (!runtime) throw new UserError(t('task.unknownRuntime', { runtime: task.runtime }));
    const unavailable = runtime.unavailable?.();
    if (unavailable) throw new UserError(unavailable);
    if (!task.canRunAgain)
      throw new UserError(
        t(task.workspaceState === 'cleaned' ? 'task.cleanedCannotRunAgain' : 'task.cannotRunAgain'),
      );

    const now = Date.now();
    this.cancelDirectNext(id);
    const freshSession = options?.freshSession === true;
    const turnPrompt =
      effectiveSaid ||
      (freshSession && task.sessionResumeFailed ? t('task.step.continueFreshSession') : task.goal);
    const willStartFresh = freshSession || !task.sessionId || !effectiveSaid;
    ledger.needsYou.remove(reviewItemId(id), now);
    const extraMetas = attachmentMetas(extraAttachments);
    const nextTurn = ledger.tasks.startTurn(
      id,
      turnPrompt,
      {
        sessionFresh: willStartFresh,
        ...(extraMetas ? { attachments: extraMetas } : {}),
      },
      now,
    );
    if (effectiveSaid) this.recordInstruction(id, task, effectiveSaid, nextTurn.num, now);
    const again = ledger.tasks.update(
      id,
      {
        status: 'queued',
        currentStep: null,
        error: null,
        startedAt: now,
        sessionResumeFailed: false,
        closure: null,
        ...modelUpdate,
        ...(freshSession ? { sessionId: null, sessionKept: false } : {}),
      },
      now,
    );
    this.launch(
      again,
      runtime,
      true,
      undefined,
      true,
      nextTurn.num,
      freshSession ? undefined : effectiveSaid || undefined,
      extraAttachments,
    );
    return again;
  }

  /**
   * Resume a stopped task in its kept workspace with preserved session context, continuing from
   * where it left off rather than starting over. Refuses with a clear reason if the task is not
   * stopped or its workspace was cleaned or removed.
   */
  resume(id: string): TaskRecord {
    const { ledger } = this.options;
    const task = ledger.tasks.get(id);
    if (!task) throw new UserError(t('task.notFound'));
    if (task.status !== 'stopped' || this.running.has(id)) {
      throw new UserError(t('task.resume.notStopped'));
    }
    const runtime = this.resolveRuntime(task.runtime);
    if (!runtime) throw new UserError(t('task.unknownRuntime', { runtime: task.runtime }));
    const unavailable = runtime.unavailable?.();
    if (unavailable) throw new UserError(unavailable);
    if (task.workspaceState === 'cleaned') {
      throw new UserError(t('task.resume.cleaned'));
    }
    if (!task.workspace) {
      throw new UserError(t('task.resume.noWorkspace'));
    }
    if (!existsSync(task.workspace)) {
      ledger.tasks.forgetWorkspace(id, true);
      throw new UserError(t('task.resume.workspaceMissing'));
    }

    const now = Date.now();
    const nextTurn = ledger.tasks.startTurn(
      id,
      t('task.step.resumed'),
      { sessionFresh: !task.sessionId, resumed: true },
      now,
    );
    const resumed = ledger.tasks.update(
      id,
      {
        status: 'queued',
        currentStep: null,
        error: null,
        startedAt: now,
        sessionResumeFailed: false,
      },
      now,
    );
    this.launch(resumed, runtime, true, undefined, true, nextTurn.num, RESUME_FOLLOW_UP_PROMPT);
    return resumed;
  }

  /** Promote one queued instruction to interrupt the current turn and run immediately. */
  promoteQueued(id: string, queueId: string): TaskRecord {
    const { ledger } = this.options;
    const task = ledger.tasks.get(id);
    if (!task) throw new UserError(t('task.notFound'));
    const item = ledger.tasks.takeQueued(id, queueId);
    if (!item) throw new UserError(t('task.queuedNotFound'));
    const attachments = this.queuedAttachments.get(queueId);
    this.queuedAttachments.delete(queueId);
    return this.instruct(id, item.text, 'interrupt', attachments ? { attachments } : undefined);
  }

  /** Cancel one queued instruction before it runs. */
  cancelQueued(id: string, queueId: string): TaskRecord {
    const { ledger } = this.options;
    const task = ledger.tasks.get(id);
    if (!task) throw new UserError(t('task.notFound'));
    if (!ledger.tasks.removeQueued(id, queueId)) throw new UserError(t('task.queuedNotFound'));
    this.queuedAttachments.delete(queueId);
    return ledger.tasks.get(id)!;
  }

  /** Propose pushing unpushed commits on an idle repository task through the approval gate. */
  async push(id: string, options: PushOptions = {}): Promise<TaskRecord> {
    const { ledger } = this.options;
    const task = ledger.tasks.get(id);
    if (!task) throw new UserError(t('task.notFound'));
    const idle =
      !this.running.has(id) &&
      (ENDED.includes(task.status) ||
        (task.status === 'waiting' && task.closure?.stage === 'pending-next'));
    if (!idle) throw new UserError(t('task.pushAlreadyRunning'));
    let branch: string;
    if (isMultiRepo(task)) {
      if (!task.workspace || !existsSync(task.workspace))
        throw new UserError(t('task.pushNoCommits'));
      const left = await this.reposWithCommits(task.workspace, task.repos);
      if (left.length === 0) throw new UserError(t('task.pushNoCommits'));
      branch = left[0]!.repo.branch!;
    } else {
      if (!task.workspace || !task.baseCommit || !existsSync(task.workspace))
        throw new UserError(t('task.pushNoCommits'));
      const count = await commitsSince(task.workspace, task.baseCommit);
      if (count === 0) throw new UserError(t('task.pushNoCommits'));
      const detected =
        (await detectActualBranch(task.workspace, task.branch)) ??
        (await ensureWorkspaceBranch(task.workspace, task.id));
      branch = detected;
      const remote = await remoteUrl(task.workspace);
      if (!remote) throw new UserError(t('task.pushNoCommits'));
    }
    this.cancelDirectNext(id);

    const turnNum = Math.max(1, ledger.tasks.turnCount(id));
    const stop = new AbortController();
    const phase = new AbortController();
    const control: TurnControl = { phase, interrupts: [] };
    const entry = { stop, control } as {
      stop: AbortController;
      control: TurnControl;
      done: Promise<void>;
    };
    const prevStatus = task.status;
    const prevSummary = task.summary;
    const wasPendingNext = prevStatus === 'waiting' && task.closure?.stage === 'pending-next';
    const signal = AbortSignal.any([stop.signal, this.closing.signal]);
    const pushSignal = AbortSignal.any([signal, phase.signal]);
    let markAsked!: () => void;
    const asked = new Promise<void>((resolve) => (markAsked = resolve));
    let settledReported = false;
    const reportSettled = (result: PushSettlement) => {
      if (settledReported) return;
      settledReported = true;
      options.onSettled?.(result);
    };
    const pushHooks: PushOptions = {
      ...(options.confirmFloor ? { confirmFloor: true } : {}),
      ...(options.watched === undefined ? {} : { watched: options.watched }),
      onAsk: (approvalId) => {
        markAsked();
        options.onAsk?.(approvalId);
      },
      onSettled: reportSettled,
    };
    let chainDirectNext = false;
    entry.done = (async () => {
      try {
        if (isMultiRepo(task))
          await this.proposeReposPush(
            task,
            task.workspace!,
            options.watched ?? true,
            pushSignal,
            turnNum,
            pushHooks,
          );
        else
          await this.proposePush(
            task,
            task.workspace!,
            branch,
            task.baseCommit!,
            options.watched ?? true,
            pushSignal,
            turnNum,
            pushHooks,
          );
        const refreshed = ledger.tasks.get(id)!;
        if (refreshed.pushState === 'pushed') {
          const nowIso = new Date().toISOString();
          const canCreatePr = Boolean(
            refreshed.repoName &&
            !refreshed.prUrl &&
            this.options.repoProvider?.()?.createPullRequest,
          );
          if (wasPendingNext && canCreatePr) {
            const nextClosure: TaskClosure = {
              stage: 'pending-next',
              headline: t('task.closure.headlinePushedNoPr', { branch }),
              reasonLabel: t('task.closure.reasonPushedNoPr'),
              nextActions: [
                {
                  id: 'create-pr',
                  label: t('task.closure.fallbackCreatePrLabel'),
                  summary: t('task.closure.fallbackCreatePrSummary'),
                  executor: 'tool',
                  toolRef: 'task.create_pr',
                  crossesBoundary: true,
                  instruction: t('task.closure.fallbackCreatePrInstruction', { branch }),
                  primary: true,
                },
                {
                  id: 'worker-continue',
                  label: t('task.closure.fallbackContinueLabel'),
                  summary: t('task.closure.fallbackContinueSummary'),
                  executor: 'worker',
                  instruction: t('task.closure.fallbackContinueInstruction'),
                },
              ],
              reviewItemId: reviewItemId(id),
              updatedAt: nowIso,
            };
            ledger.tasks.update(id, {
              status: 'waiting',
              branch,
              currentStep: null,
              workspaceState: 'active',
              closure: nextClosure,
              ...(prevSummary ? { summary: prevSummary } : {}),
            });
            this.upsertReviewItem(ledger.tasks.get(id)!, nextClosure);
            chainDirectNext = options.watched ?? true;
          } else {
            ledger.needsYou.remove(reviewItemId(id));
            ledger.tasks.update(id, {
              status: 'done',
              branch,
              currentStep: null,
              workspaceState: 'active',
              closure: {
                stage: 'settled',
                headline: t('task.closure.settledNotice', { title: refreshed.title }),
                nextActions: [],
                updatedAt: nowIso,
              },
              ...(prevSummary ? { summary: prevSummary } : {}),
            });
          }
        } else {
          ledger.tasks.update(id, {
            status: prevStatus,
            branch,
            currentStep: null,
            ...(prevSummary ? { summary: prevSummary } : {}),
          });
        }
      } catch (err) {
        if (err instanceof Stopped || pushSignal.aborted) {
          reportSettled({ status: 'not-pushed', branch, reason: 'cancelled' });
          ledger.tasks.update(id, { status: prevStatus, branch, currentStep: null });
        } else {
          reportSettled({
            status: 'failed',
            branch,
            reason: (err as Error).message,
          });
          ledger.tasks.update(id, {
            status: prevStatus,
            branch,
            currentStep: null,
            error: (err as Error).message,
          });
        }
      } finally {
        control.phase = undefined;
        if (this.running.get(id) === entry) this.running.delete(id);
        let resumedByFollowUp = false;
        if (!signal.aborted) {
          const pendingInterrupts = control.interrupts.splice(0);
          if (pendingInterrupts.length > 0) {
            const [first, ...rest] = pendingInterrupts;
            try {
              this.instruct(
                id,
                first!.text,
                'interrupt',
                first!.attachments ? { attachments: first!.attachments } : undefined,
              );
              if (rest.length > 0) {
                const nextEntry = this.running.get(id);
                if (nextEntry) nextEntry.control.interrupts.push(...rest);
              }
              resumedByFollowUp = true;
            } catch (err) {
              console.error(redact(err instanceof Error ? err.message : String(err)));
            }
          } else {
            const nextQueued = ledger.tasks.dequeue(id);
            if (nextQueued) {
              const queuedAtts = this.queuedAttachments.get(nextQueued.id);
              this.queuedAttachments.delete(nextQueued.id);
              try {
                this.instruct(
                  id,
                  nextQueued.text,
                  'queue',
                  queuedAtts ? { attachments: queuedAtts } : undefined,
                );
                resumedByFollowUp = true;
              } catch (err) {
                console.error(redact(err instanceof Error ? err.message : String(err)));
              }
            }
          }
        }
        if (chainDirectNext && !resumedByFollowUp) {
          queueMicrotask(() => this.maybeTriggerDirectNext(id, true));
        }
      }
    })();
    this.running.set(id, entry);
    // Wait until proposePush raises its approval card or finishes without one.
    await Promise.race([asked, entry.done]);
    return ledger.tasks.get(id)!;
  }

  /**
   * Open a pull request for a pushed task branch directly after the user reviewed and confirmed
   * its title, body, and draft flag on the task page. Runs through `gate.confirmDirect` so block
   * rules and the audit trail apply without raising an asynchronous Needs you card.
   */
  async createPr(
    id: string,
    input: TaskPrRequest = {},
    internal?: { approvedAuditId?: number },
  ): Promise<TaskRecord> {
    const { ledger, gate } = this.options;
    const task = ledger.tasks.get(id);
    if (!task) throw new UserError(t('task.notFound'));
    if (task.prUrl) return task;
    if (!task.branch || task.pushState !== 'pushed') throw new UserError(t('task.prNeedsPush'));
    const repo = task.repoName;
    if (!repo) throw new UserError(t('task.prNoProvider'));
    const provider = this.options.repoProvider?.();
    if (!provider) throw new UserError(t('task.prNoProvider'));
    if (!provider.createPullRequest) throw new UserError(t('task.prNotSupported'));
    if (this.creatingPr.has(id)) throw new UserError(t('task.prCreating'));
    if (internal?.approvedAuditId === undefined) this.cancelDirectNext(id);

    const title = (input.title !== undefined ? input.title : task.title)
      .replace(/\s*\r?\n\s*/g, input.title !== undefined ? '\n' : ' ')
      .trim();
    if (!title || title.length > PR_TITLE_MAX || /[\r\n]/.test(title)) {
      throw new UserError(t('github.badTitle', { max: PR_TITLE_MAX }));
    }
    const body =
      input.body !== undefined
        ? input.body.trim()
        : (task.summary?.trim() || task.goal.trim()).slice(0, PR_BODY_MAX);
    if (body.length > PR_BODY_MAX) {
      throw new UserError(t('github.longBody', { max: PR_BODY_MAX }));
    }
    const draft = input.draft === true;
    const turnNum = Math.max(1, ledger.tasks.turnCount(id));

    let auditId: number;
    if (internal?.approvedAuditId !== undefined) {
      auditId = internal.approvedAuditId;
    } else {
      const outcome = gate.confirmDirect({
        taskId: task.id,
        runtime: 'quokka',
        actor: 'user',
        tool: 'github.create_pr',
        effect: 'public',
        what: t(draft ? 'github.op.createPrDraft' : 'github.op.createPr', { title }),
        where: `${repo} (${task.branch})`,
        preview: body,
        reversible: false,
        why: t('github.why.createPr'),
        scope: `github.create_pr:${repo}`,
      });
      if (!outcome.run) throw new UserError(t('task.prBlocked'));
      auditId = outcome.auditId;
    }

    this.creatingPr.add(id);
    const stepId = `pr:${Date.now()}`;
    ledger.tasks.step(task.id, {
      externalId: stepId,
      kind: 'tool',
      title: t(draft ? 'github.op.createPrDraft' : 'github.op.createPr', { title }),
      status: 'running',
      turn: turnNum,
    });
    try {
      const url = await provider.createPullRequest({
        repository: repo,
        title,
        head: task.branch,
        body,
        ...(draft ? { draft: true } : {}),
      });
      gate.settle(auditId, 'done');
      ledger.tasks.step(task.id, {
        externalId: stepId,
        kind: 'tool',
        title: t('task.prCreatedTitle'),
        status: 'done',
        detail: url,
        turn: turnNum,
      });
      ledger.needsYou.remove(reviewItemId(task.id));
      const nowIso = new Date().toISOString();
      const watchingClosure: TaskClosure = {
        stage: 'watching',
        headline: t('task.closure.watchingPrSummary'),
        nextActions: [],
        watch: {
          kind: 'event-source',
          summary: t('task.closure.watchingPrSummary'),
          url,
          updatedAt: nowIso,
        },
        updatedAt: nowIso,
      };
      ledger.tasks.update(task.id, {
        status: 'done',
        prUrl: url,
        currentStep: null,
        closure: watchingClosure,
      });
      return ledger.tasks.get(id)!;
    } catch (err) {
      const detail = redact((err as Error).message);
      gate.settle(auditId, 'failed', detail);
      ledger.tasks.step(task.id, {
        externalId: stepId,
        kind: 'tool',
        title: t('github.notice.prFailed', { detail }),
        status: 'failed',
        detail,
        turn: turnNum,
      });
      throw new UserError(t('github.notice.prFailed', { detail }));
    } finally {
      this.creatingPr.delete(id);
    }
  }

  /** Manually remove an idle task's local workspace. */
  async cleanWorkspace(id: string): Promise<TaskRecord> {
    const { ledger } = this.options;
    const task = ledger.tasks.get(id);
    if (!task) throw new UserError(t('task.notFound'));
    const idle =
      !this.running.has(id) &&
      (ENDED.includes(task.status) ||
        (task.status === 'waiting' && task.closure?.stage === 'pending-next'));
    if (!idle) throw new UserError(t('task.workspaceCleanRunning'));
    try {
      await removeTaskWorkspace(ledger, task, this.options.workspaces);
    } catch (err) {
      if (err instanceof UserError) throw err;
      console.error(`workspace cleanup failed ${id}: ${(err as Error).message}`);
      throw new UserError(t('task.workspaceCleanFailed'), { cause: err });
    }
    if (task.status === 'waiting' && task.closure?.stage === 'pending-next') {
      ledger.needsYou.remove(reviewItemId(id));
      ledger.tasks.update(id, {
        status: 'done',
        currentStep: null,
        closure: {
          stage: 'discarded',
          headline: t('task.closure.discardedNotice', { title: task.title }),
          nextActions: [],
          updatedAt: new Date().toISOString(),
        },
      });
    }
    return ledger.tasks.get(id)!;
  }

  /**
   * Universal in-task closure router (`POST /tasks/{id}/next`): advance via a dynamic next action
   * (`worker` / optional `tool`), settle manually, discard & clean, or attach watch.
   */
  async advanceNext(id: string, request: TaskNextRequest): Promise<TaskRecord> {
    const { ledger } = this.options;
    const task = ledger.tasks.get(id);
    if (!task) throw new UserError(t('task.notFound'));
    if (this.running.has(id)) throw new UserError(t('task.closure.notPending'));
    this.cancelDirectNext(id);
    const now = Date.now();
    const nowIso = new Date(now).toISOString();

    if (request.kind === 'settle') {
      return ledger.atomic(() => {
        const auditId = ledger.audit.record(
          {
            taskId: id,
            actor: 'user',
            tool: 'task.settle',
            effect: 'local-write',
            what: t('task.closure.auditSettle', { title: task.title }),
            target: task.repoName ?? task.title,
            decision: 'allowed',
            decidedBy: 'user',
          },
          now,
        );
        ledger.audit.settle(auditId, 'done', undefined, now);
        ledger.needsYou.remove(reviewItemId(id), now);
        return ledger.tasks.update(
          id,
          {
            status: 'done',
            currentStep: null,
            closure: {
              stage: 'settled',
              headline: t('task.closure.settledNotice', { title: task.title }),
              nextActions: [],
              updatedAt: nowIso,
            },
          },
          now,
        );
      });
    }

    if (request.kind === 'discard') {
      if (task.workspace && task.workspaceState !== 'cleaned') {
        try {
          await removeTaskWorkspace(ledger, task, this.options.workspaces);
        } catch (err) {
          if (err instanceof UserError) throw err;
          throw new UserError(t('task.workspaceCleanFailed'), { cause: err });
        }
      }
      return ledger.atomic(() => {
        const auditId = ledger.audit.record(
          {
            taskId: id,
            actor: 'user',
            tool: 'task.discard',
            effect: 'local-write',
            what: t('task.closure.auditDiscard', { title: task.title }),
            target: task.repoName ?? task.title,
            decision: 'allowed',
            decidedBy: 'user',
          },
          now,
        );
        ledger.audit.settle(auditId, 'done', undefined, now);
        ledger.needsYou.remove(reviewItemId(id), now);
        return ledger.tasks.update(
          id,
          {
            status: 'done',
            currentStep: null,
            closure: {
              stage: 'discarded',
              headline: t('task.closure.discardedNotice', { title: task.title }),
              nextActions: [],
              updatedAt: nowIso,
            },
          },
          now,
        );
      });
    }

    if (request.kind === 'watch') {
      const watch = request.watch;
      if (
        !watch ||
        (watch.kind !== 'event-source' && watch.kind !== 'routine-check') ||
        !watch.summary?.trim()
      ) {
        throw new UserError(t('task.closure.badRequest'));
      }
      return ledger.atomic(() => {
        ledger.needsYou.remove(reviewItemId(id), now);
        return ledger.tasks.update(
          id,
          {
            status: 'done',
            currentStep: null,
            closure: {
              stage: 'watching',
              headline: watch.summary.trim(),
              nextActions: [],
              watch: {
                kind: watch.kind,
                summary: watch.summary.trim(),
                ...(watch.detail?.trim() ? { detail: watch.detail.trim() } : {}),
                ...(watch.url?.trim() ? { url: watch.url.trim() } : {}),
                ...(watch.routineId?.trim() ? { routineId: watch.routineId.trim() } : {}),
                updatedAt: nowIso,
              },
              updatedAt: nowIso,
            },
          },
          now,
        );
      });
    }

    if (request.kind === 'action') {
      const actionId = request.actionId?.trim();
      const action = actionId
        ? task.closure?.nextActions.find((candidate) => candidate.id === actionId)
        : undefined;
      if (!action) throw new UserError(t('task.closure.actionNotFound'));
      const instruction = request.editedInstruction?.trim() || action.instruction;

      if (action.executor === 'tool' && action.toolRef === 'task.push') {
        return this.push(id);
      }

      if (action.executor === 'tool' && action.toolRef === 'task.create_pr') {
        return this.createPr(id);
      }

      return this.instruct(id, instruction);
    }

    throw new UserError(t('task.closure.badRequest'));
  }

  private upsertReviewItem(task: TaskRecord, closure: TaskClosure): void {
    const primary = closure.nextActions.find((a) => a.primary) ?? closure.nextActions[0];
    this.options.ledger.needsYou.put({
      id: reviewItemId(task.id),
      kind: 'review',
      rank: REVIEW_ITEM_RANK,
      title: task.title,
      why: closure.headline,
      createdAt: closure.updatedAt,
      taskId: task.id,
      ...(primary ? { suggestion: primary.label } : {}),
      ...(task.repoName ? { repository: task.repoName } : {}),
    });
  }

  private cancelDirectNext(id: string): void {
    const ctrl = this.directNextControllers.get(id);
    if (!ctrl) return;
    this.directNextControllers.delete(id);
    ctrl.abort();
  }

  /**
   * Phase 3: When a watched task pauses in `pending-next` and the user's own original intent
   * explicitly asked for the primary follow-up step, pre-raise that step's confirm-floor card
   * directly into Needs you (removing the duplicate review row while pending) so the user can
   * confirm in one tap. Never auto-executes; denial/expiry calmly restores the review row.
   */
  private maybeTriggerDirectNext(id: string, watched: boolean): void {
    if (!watched || this.closing.signal.aborted || this.running.has(id)) return;
    if (this.directNextControllers.has(id)) return;
    const { ledger, gate } = this.options;
    const task = ledger.tasks.get(id);
    if (!task || task.status !== 'waiting' || task.closure?.stage !== 'pending-next') return;
    const primary = task.closure.nextActions.find((a) => a.primary) ?? task.closure.nextActions[0];
    if (!primary) return;

    // Rule of Two: inspect only the user's own words, never external CI logs or worker output.
    const userIntent =
      task.intent ??
      (task.origin?.kind === 'needs-you' ? task.title : `${task.title}\n${task.goal}`);
    if (!detectDirectNextIntent(userIntent, primary)) return;

    const restoreReviewIfPending = () => {
      const cur = ledger.tasks.get(id);
      if (cur?.status === 'waiting' && cur.closure?.stage === 'pending-next') {
        this.upsertReviewItem(cur, cur.closure);
      }
    };

    if (primary.executor === 'tool' && primary.toolRef === 'task.push') {
      ledger.needsYou.remove(reviewItemId(id));
      void this.push(id, {
        confirmFloor: true,
        watched: true,
        onSettled: (res) => {
          if (res.status !== 'pushed') restoreReviewIfPending();
        },
      }).catch(() => {
        restoreReviewIfPending();
      });
      return;
    }

    if (primary.executor === 'tool' && primary.toolRef === 'task.create_pr') {
      const repo = task.repoName;
      const provider = this.options.repoProvider?.();
      if (!repo || !task.branch || !provider?.createPullRequest || task.prUrl) return;
      const ctrl = new AbortController();
      const signal = AbortSignal.any([this.closing.signal, ctrl.signal]);
      this.directNextControllers.set(id, ctrl);
      ledger.needsYou.remove(reviewItemId(id));
      const preview = (task.summary?.trim() || task.goal.trim()).slice(0, PR_BODY_MAX);
      void gate
        .request(
          {
            taskId: task.id,
            runtime: 'quokka',
            actor: 'assistant',
            tool: 'github.create_pr',
            effect: 'public',
            what: t('github.op.createPr', { title: task.title }),
            where: `${repo} (${task.branch})`,
            preview,
            reversible: false,
            why: t('task.closure.directPrWhy'),
            scope: `github.create_pr:${repo}`,
            confirmFloor: true,
            edit: { maxLength: PR_BODY_MAX },
          },
          { watched: true, signal },
        )
        .then(async (outcome) => {
          if (this.directNextControllers.get(id) === ctrl) {
            this.directNextControllers.delete(id);
          }
          if (!outcome.run) {
            restoreReviewIfPending();
            return;
          }
          try {
            await this.createPr(
              id,
              { ...(outcome.content !== undefined ? { body: outcome.content } : {}) },
              { approvedAuditId: outcome.auditId },
            );
          } catch {
            restoreReviewIfPending();
          }
        })
        .catch(() => {
          if (this.directNextControllers.get(id) === ctrl) {
            this.directNextControllers.delete(id);
          }
          restoreReviewIfPending();
        });
      return;
    }

    const ctrl = new AbortController();
    const signal = AbortSignal.any([this.closing.signal, ctrl.signal]);
    this.directNextControllers.set(id, ctrl);
    ledger.needsYou.remove(reviewItemId(id));
    void gate
      .request(
        {
          taskId: task.id,
          runtime: 'quokka',
          actor: 'assistant',
          tool: 'task.next_handoff',
          effect: primary.crossesBoundary ? 'external-write' : 'local-write',
          what: t('task.closure.directNextWhat', { label: primary.label }),
          where: task.repoName ?? task.title,
          preview: primary.instruction,
          reversible: !primary.crossesBoundary,
          why: t('task.closure.directNextWhy'),
          scope: `task.next_handoff:${task.id}`,
          confirmFloor: true,
          edit: { maxLength: INSTRUCTION_MAX },
        },
        { watched: true, signal },
      )
      .then(async (outcome) => {
        if (this.directNextControllers.get(id) === ctrl) {
          this.directNextControllers.delete(id);
        }
        if (!outcome.run) {
          restoreReviewIfPending();
          return;
        }
        try {
          await this.advanceNext(id, {
            kind: 'action',
            actionId: primary.id,
            ...(outcome.content !== undefined ? { editedInstruction: outcome.content } : {}),
          });
          gate.settle(outcome.auditId, 'done');
        } catch (err) {
          gate.settle(outcome.auditId, 'failed', redact((err as Error).message));
          restoreReviewIfPending();
        }
      })
      .catch(() => {
        if (this.directNextControllers.get(id) === ctrl) {
          this.directNextControllers.delete(id);
        }
        restoreReviewIfPending();
      });
  }

  private recordInstruction(
    id: string,
    task: TaskRecord,
    said: string,
    turnNum: number,
    now = Date.now(),
  ): void {
    const { ledger } = this.options;
    ledger.atomic(() => {
      ledger.tasks.step(
        id,
        {
          externalId: `instruction:${now}:${turnNum}`,
          kind: 'message',
          title: t('task.step.instruction'),
          status: 'done',
          detail: said,
          turn: turnNum,
        },
        now,
      );
      // The user's own words, so the approval model reads them as what they asked for.
      ledger.tasks.update(
        id,
        {
          intent: [task.intent ?? [task.title, task.goal].join('\n'), said].join('\n\n'),
        },
        now,
      );
    });
  }

  private launch(
    task: TaskRecord,
    runtime: WorkerRuntime,
    watched: boolean,
    prepare: TaskInput['prepare'],
    again: boolean,
    initialTurnNum: number,
    initialFollowUp?: string,
    attachments?: TaskInput['attachments'],
    contextTaskIds?: string[],
    mount?: WorkerMount,
    references?: TaskReferenceInput[],
    skillIds?: string[],
  ): void {
    const stop = new AbortController();
    const control: TurnControl = { interrupts: [] };
    const entry = { stop, control } as {
      stop: AbortController;
      control: TurnControl;
      done: Promise<void>;
    };
    const releaseRunning = () => {
      if (this.running.get(task.id) === entry) this.running.delete(task.id);
    };
    entry.done = this.run(
      task,
      runtime,
      watched,
      stop.signal,
      control,
      releaseRunning,
      prepare,
      again,
      initialTurnNum,
      initialFollowUp,
      attachments,
      contextTaskIds,
      mount,
      references,
      skillIds,
    ).finally(() => {
      releaseRunning();
      if (watched) {
        queueMicrotask(() => this.maybeTriggerDirectNext(task.id, watched));
      }
    });
    this.running.set(task.id, entry);
  }

  /** The worker runtimes, each with why it cannot run now when it cannot. */
  runtimes(): {
    name: string;
    unavailable?: string;
    configurable: boolean;
    hasVersion: boolean;
    updatable: boolean;
    approvalModes?: readonly import('@quokka/protocol').WorkerApprovalModeChoice[];
    defaultApprovalMode?: string;
  }[] {
    return Object.entries(this.options.runtimes).map(([name, runtime]) => {
      const unavailable = runtime.unavailable?.();
      const approvalModes = runtime.approvalModes?.();
      const configurable =
        typeof runtime.listModels === 'function' ||
        (approvalModes !== undefined && approvalModes.length > 0);
      const hasVersion = typeof runtime.version === 'function';
      const updatable = typeof runtime.update === 'function';
      return {
        name,
        ...(unavailable ? { unavailable } : {}),
        configurable,
        hasVersion,
        updatable,
        ...(approvalModes !== undefined ? { approvalModes } : {}),
        ...(runtime.defaultApprovalMode
          ? { defaultApprovalMode: runtime.defaultApprovalMode }
          : {}),
      };
    });
  }

  /** Probe the installed CLI version for one worker runtime. */
  async runtimeVersion(
    name: string,
    options?: { signal?: AbortSignal },
  ): Promise<string | undefined> {
    const runtime = this.options.runtimes[name];
    if (!runtime?.version) return undefined;
    return runtime.version(options);
  }

  /** Run the official update command for one worker runtime. */
  async updateRuntime(
    name: string,
    options?: { signal?: AbortSignal },
  ): Promise<WorkerUpdateRun | undefined> {
    const runtime = this.options.runtimes[name];
    if (!runtime?.update) return undefined;
    return runtime.update(options);
  }

  /** Probe available models and thinking levels for one worker runtime. */
  async listRuntimeModels(
    name: string,
    options?: { signal?: AbortSignal },
  ): Promise<WorkerModelCatalog | undefined> {
    const runtime = this.options.runtimes[name];
    if (!runtime) return undefined;
    if (!runtime.listModels) {
      return { runtime: name, supported: false, models: [] };
    }
    return runtime.listModels(options);
  }

  /** The runtime a task uses when it names none. */
  defaultRuntime(): string {
    return this.options.defaultRuntime();
  }

  /** Stop a task that has not ended. Its waiting cards are taken back. */
  stop(id: string): TaskRecord | undefined {
    const task = this.options.ledger.tasks.get(id);
    if (!task) return undefined;
    if (ENDED.includes(task.status)) throw new UserError(t('task.alreadyEnded'));
    this.cancelDirectNext(id);
    this.running.get(id)?.stop.abort();
    return this.options.ledger.tasks.get(id);
  }

  /** Stop every task and wait until none writes the ledger. */
  async close(): Promise<void> {
    this.closing.abort();
    for (const ctrl of this.directNextControllers.values()) ctrl.abort();
    this.directNextControllers.clear();
    for (const { stop } of this.running.values()) stop.abort();
    await Promise.all([...this.running.values()].map((r) => r.done));
  }

  /** Wait for a task to end; for tests and the CLI. */
  async settled(id: string): Promise<TaskRecord | undefined> {
    while (this.running.has(id)) {
      await this.running.get(id)?.done;
    }
    return this.options.ledger.tasks.get(id);
  }

  private async run(
    task: TaskRecord,
    runtime: WorkerRuntime,
    watched: boolean,
    signal: AbortSignal,
    control: TurnControl,
    releaseRunning: () => void,
    prepare: TaskInput['prepare'] | undefined,
    again: boolean,
    initialTurnNum: number,
    initialFollowUp?: string,
    attachments?: TaskInput['attachments'],
    contextTaskIds?: string[],
    mount?: WorkerMount,
    references?: TaskReferenceInput[],
    skillIds?: string[],
  ): Promise<void> {
    const { ledger } = this.options;
    const tasks = ledger.tasks;
    const set = (change: Parameters<typeof tasks.update>[1]) => tasks.update(task.id, change);
    let turnNum = initialTurnNum;
    let followUpPrompt = initialFollowUp;
    let turnStartedAt = Date.now();
    let pendingReferences: TaskReferenceInput[] = [...(references ?? [])];
    const accumulateDuration = () => {
      const current = tasks.get(task.id);
      const elapsed = Math.max(0, Date.now() - turnStartedAt);
      turnStartedAt = Date.now();
      return (current?.durationMs ?? 0) + elapsed;
    };

    try {
      if (prepare) {
        set({
          status: 'running',
          currentStep: t('task.step.fetchingRepo'),
          startedAt: turnStartedAt,
        });
        const found = await prepare({ id: task.id, signal });
        task = set({
          repository: found.repository,
          ...(found.base === undefined ? {} : { base: found.base }),
          ...(found.goal === undefined ? {} : { goal: found.goal }),
        });
        if (found.goal) tasks.updateTurnPrompt(task.id, turnNum, found.goal);
        if (found.references && found.references.length > 0) {
          pendingReferences = [...pendingReferences, ...found.references];
        }
        if (signal.aborted) throw new Stopped();
      }
      set({ status: 'running', currentStep: t('task.step.preparing'), startedAt: turnStartedAt });
      const workspace = await this.workspace(task, again, mount);
      await ensureQuokkaGitExcluded(workspace);
      let activeMount: WorkerMount | undefined = mount?.mode === 'read-only' ? mount : undefined;
      const mountMetaFile = join(workspace.path, '.quokka', 'mount.json');
      if (activeMount) {
        try {
          mkdirSync(join(workspace.path, '.quokka'), { recursive: true });
          writeFileSync(mountMetaFile, JSON.stringify({ alias: activeMount.alias }), {
            mode: 0o600,
          });
        } catch {
          // Best-effort persistence for follow-up turns.
        }
      } else if (existsSync(mountMetaFile)) {
        try {
          const parsed = JSON.parse(readFileSync(mountMetaFile, 'utf8')) as { alias?: string };
          if (typeof parsed.alias === 'string') {
            const resolved = ledger.mounts.resolveForWorker(parsed.alias);
            if (resolved.mode === 'read-only') activeMount = resolved;
          }
        } catch {
          // Mount removed or unavailable on follow-up turn; continue without it.
        }
      }
      const storedResearch = tasks.storedResearch(task.id);
      const research = new ResearchTracker({
        workspacePath: workspace.path,
        ...(storedResearch ? { initial: storedResearch } : {}),
        onChange: (next, observed, hasNativePlan, now) => {
          tasks.setResearch(task.id, next, observed, hasNativePlan, now);
        },
      });
      let turnNewImages: WorkerImage[] = [];
      let turnNewFiles: WorkerFileAttachment[] = [];
      if (attachments && attachments.length > 0) {
        const added = await stageWorkspaceAttachments(workspace, attachments);
        if (again) {
          turnNewImages = added.images;
          turnNewFiles = added.files;
        }
      }
      let stagedImages = listStagedWorkspaceImages(workspace.path);
      let stagedFiles = listStagedWorkspaceFiles(workspace.path);
      const stagedReferences: BriefReference[] =
        pendingReferences.length > 0
          ? await stageBriefReferences(workspace, pendingReferences)
          : readStagedBriefReferences(workspace.path);
      const effectiveContextTaskIds =
        contextTaskIds && contextTaskIds.length > 0
          ? contextTaskIds
          : readWorkspaceContextTaskIds(workspace.path);
      if (contextTaskIds && contextTaskIds.length > 0) {
        await saveWorkspaceContextTaskIds(workspace, contextTaskIds);
      }
      const effectiveSkillIds =
        skillIds && skillIds.length > 0 ? skillIds : readWorkspaceSkillIds(workspace.path);
      if (skillIds && skillIds.length > 0) {
        await saveWorkspaceSkillIds(workspace, skillIds);
      }
      const stagedContextFiles = new Map<string, { path: string; stagedPath: string }[]>();
      for (const priorId of effectiveContextTaskIds.slice(0, 3)) {
        const prior = tasks.get(priorId);
        if (prior && !prior.repositoryPath && prior.workspace && existsSync(prior.workspace)) {
          const files = await stageReferencedTaskFiles(workspace, priorId, prior.workspace);
          if (files.length > 0) stagedContextFiles.set(priorId, files);
        }
      }
      const stagedSkills = this.options.skills
        ? await stageEnabledSkills(workspace, this.options.skills.listEnabledWithDirs())
        : [];
      task = set({
        workspace: workspace.path,
        workspaceState: 'active',
        ...(workspace.branch ? { branch: workspace.branch } : {}),
        ...(workspace.baseCommit ? { baseCommit: workspace.baseCommit } : {}),
        currentStep: t('task.step.working'),
      });
      // Before the worker runs: what a later push depends on besides its commits (#251).
      if (workspace.baseCommit && !tasks.pushPin(task.id)) {
        tasks.pinPush(
          task.id,
          await pushFingerprint(workspace.path, workspace.branch ?? taskBranch(task.id)),
        );
      }
      if (signal.aborted) throw new Stopped();

      const isInPlaceWorkspace =
        !workspace.repos &&
        !workspace.baseCommit &&
        (mount?.mode === 'read-write' ||
          resolve(workspace.path) !== resolve(join(this.options.workspaces, task.id)));
      const hadCompletedTurnBeforeRun = tasks.hasCompletedTurn(task.id, initialTurnNum);
      let beforeGit: GitRepoSnapshot | undefined;
      const beforeReposGit = new Map<string, GitRepoSnapshot>();
      if (workspace.repos) {
        await Promise.all(
          workspace.repos.map(async (r) => {
            if (r.localFolder || !r.baseCommit) return;
            beforeReposGit.set(r.dir, await snapshotGitState(join(workspace.path, r.dir)));
          }),
        );
      } else if (workspace.baseCommit && existsSync(workspace.path)) {
        beforeGit = await snapshotGitState(workspace.path);
      }
      if (signal.aborted) throw new Stopped();

      const applyTurnAttachments = async (nextAttachments?: TaskAttachmentInput[]) => {
        if (!nextAttachments || nextAttachments.length === 0) return;
        const added = await stageWorkspaceAttachments(workspace, nextAttachments);
        turnNewImages = added.images;
        turnNewFiles = added.files;
        stagedImages = listStagedWorkspaceImages(workspace.path);
        stagedFiles = listStagedWorkspaceFiles(workspace.path);
      };

      const startPendingInterrupt = async (options: {
        finishCurrentAsInterrupted: boolean;
        summary?: string;
      }): Promise<boolean> => {
        const pending = control.interrupts.shift();
        if (!pending) return false;
        const intMetas = attachmentMetas(pending.attachments);
        if (options.finishCurrentAsInterrupted) {
          tasks.finishTurn(task.id, turnNum, t('task.turnInterruptedReply'));
        }
        const latest = tasks.get(task.id)!;
        const next = tasks.startTurn(task.id, pending.text || latest.goal, {
          interruptedPrev: true,
          sessionFresh: !latest.sessionId || !pending.text,
          ...(intMetas ? { attachments: intMetas } : {}),
        });
        turnNum = next.num;
        followUpPrompt = pending.text;
        await applyTurnAttachments(pending.attachments);
        if (pending.text) this.recordInstruction(task.id, latest, pending.text, turnNum);
        set({
          ...(options.summary !== undefined ? { summary: options.summary } : {}),
          durationMs: accumulateDuration(),
        });
        return true;
      };

      const startNextQueued = async (summary?: string): Promise<boolean> => {
        const nextQueued = tasks.dequeue(task.id);
        if (!nextQueued) return false;
        const queuedAtts = this.queuedAttachments.get(nextQueued.id);
        this.queuedAttachments.delete(nextQueued.id);
        const queuedMetas = nextQueued.attachments ?? attachmentMetas(queuedAtts);
        const latest = tasks.get(task.id)!;
        const next = tasks.startTurn(task.id, nextQueued.text, {
          sessionFresh: !latest.sessionId || !nextQueued.text,
          ...(queuedMetas ? { attachments: queuedMetas } : {}),
        });
        turnNum = next.num;
        followUpPrompt = nextQueued.text;
        await applyTurnAttachments(queuedAtts);
        this.recordInstruction(task.id, latest, nextQueued.text, turnNum);
        set({
          ...(summary !== undefined ? { summary } : {}),
          durationMs: accumulateDuration(),
        });
        return true;
      };

      let restarted = false;
      // An interrupt that arrived while preparing the workspace supersedes the initial turn
      // before the worker starts, instead of being cleared when entering the loop.
      if (control.interrupts.length > 0) {
        await startPendingInterrupt({ finishCurrentAsInterrupted: true });
        restarted = true;
      }

      for (; ; restarted = true) {
        if (signal.aborted) throw new Stopped();
        if (restarted) {
          turnStartedAt = Date.now();
          set({
            status: 'running',
            currentStep: t('task.step.newInstruction'),
            startedAt: turnStartedAt,
          });
        }
        const phase = new AbortController();
        control.phase = phase;
        const phaseSignal = AbortSignal.any([signal, phase.signal]);
        let turnDenial: 'denied' | 'expired' | 'blocked' | undefined;
        const noteDenial = (reason: 'denied' | 'expired' | 'blocked') => {
          turnDenial = reason;
        };
        const grantedMcp = this.options.mcpGateway?.grantTask({
          taskId: task.id,
          runtime: runtime.name,
          watched,
          signal: phaseSignal,
          onAsk: (what) => {
            tasks.update(task.id, {
              status: 'waiting',
              currentStep: t('task.waitingFor', { what }),
            });
            this.yieldInline(task.id, 'approval');
          },
          onAskEnd: () => {
            if (tasks.get(task.id)?.status === 'waiting') {
              tasks.update(task.id, { status: 'running', currentStep: t('task.step.working') });
            }
          },
          onDeny: noteDenial,
        });
        let turnReportedUsage = false;
        const usageSource = this.usageSources.get(task.id) ?? 'task';
        const recordTurnUsage: WorkerTurn['onUsage'] = (sample) => {
          try {
            const latestTask = tasks.get(task.id);
            const sum =
              Math.max(0, sample.input) +
              Math.max(0, sample.output) +
              Math.max(0, sample.cacheRead ?? 0) +
              Math.max(0, sample.cacheWrite ?? 0);
            const total = sum > 0 ? sum : Math.max(0, sample.total ?? 0);
            if (total <= 0) return;
            turnReportedUsage = true;
            const effectiveModel = sample.model ?? latestTask?.model;
            this.options.ledger.usage.record({
              source: usageSource,
              runtime: runtime.name,
              ...(sample.provider ? { provider: sample.provider } : {}),
              ...(effectiveModel ? { model: effectiveModel } : {}),
              taskId: task.id,
              turnNum,
              reported: true,
              input: sample.input,
              output: sample.output,
              cacheRead: sample.cacheRead ?? 0,
              cacheWrite: sample.cacheWrite ?? 0,
              total,
              calls: sample.calls ?? 1,
            });
          } catch {
            // Usage tracking must never disrupt worker execution.
          }
        };
        const beforeImages = snapshotWorkspaceImages(workspace.path);
        const builtTurn = await this.turn(
          task.id,
          runtime,
          workspace,
          watched,
          phaseSignal,
          again || restarted,
          turnNum,
          followUpPrompt,
          stagedImages,
          stagedFiles,
          stagedReferences,
          effectiveContextTaskIds,
          stagedContextFiles,
          stagedSkills,
          effectiveSkillIds,
          turnNewImages,
          turnNewFiles,
          grantedMcp,
          research,
          activeMount,
          noteDenial,
          recordTurnUsage,
        );
        turnNewImages = [];
        turnNewFiles = [];
        if (signal.aborted) {
          grantedMcp?.revoke();
          throw new Stopped();
        }
        if (phase.signal.aborted && control.interrupts.length > 0) {
          control.phase = undefined;
          grantedMcp?.revoke();
          await startPendingInterrupt({ finishCurrentAsInterrupted: true });
          continue;
        }
        let runtimeAbortedByInterrupt = false;
        let turn: Awaited<ReturnType<WorkerRuntime['run']>> | undefined;
        try {
          turn = await runtime.run(builtTurn);
        } catch (err) {
          if (
            !signal.aborted &&
            !(err instanceof SessionResumeError) &&
            phase.signal.aborted &&
            control.interrupts.length > 0
          ) {
            runtimeAbortedByInterrupt = true;
          } else {
            throw err;
          }
        } finally {
          this.clearTaskDrafts(task.id);
          grantedMcp?.revoke();
          research.checkFile({ force: true });
        }
        if (!turnReportedUsage) {
          try {
            const latestTask = tasks.get(task.id);
            this.options.ledger.usage.record({
              source: usageSource,
              runtime: runtime.name,
              ...(latestTask?.model ? { model: latestTask.model } : {}),
              taskId: task.id,
              turnNum,
              reported: false,
            });
          } catch {
            // Usage tracking must never disrupt worker execution.
          }
        }
        if (signal.aborted) throw new Stopped();
        control.phase = undefined;
        if (runtimeAbortedByInterrupt || (phase.signal.aborted && control.interrupts.length > 0)) {
          await startPendingInterrupt({ finishCurrentAsInterrupted: true });
          continue;
        }
        const completedTurn = turn!;
        const normalizedTurnText = completedTurn.text
          ? rewriteWorkspaceMarkdownImagePaths(completedTurn.text, workspace.path)
          : '';
        const collectTurnOutputImages = (): TaskOutputImage[] => {
          const referenced = extractWorkspaceMarkdownImagePaths(normalizedTurnText);
          for (const s of tasks.steps(task.id)) {
            if (s.turn === turnNum && s.kind === 'text' && s.detail) {
              for (const p of extractWorkspaceMarkdownImagePaths(s.detail)) referenced.add(p);
            }
          }
          return collectNewWorkspaceImages(workspace.path, beforeImages, referenced);
        };
        // Causal turn outcome: external CLIs may end a turn with `end_turn` and empty output
        // after a permission denial/expiry/block rather than returning `stopReason: 'cancelled'`.
        // Treat an empty turn following a denial as failed so it never reports a false "done".
        if (
          completedTurn.stopReason === 'cancelled' ||
          (turnDenial !== undefined && !normalizedTurnText)
        ) {
          const error =
            turnDenial === 'denied'
              ? t('task.cancelledByDenial')
              : turnDenial === 'expired'
                ? t('task.cancelledByExpiry')
                : turnDenial === 'blocked'
                  ? t('task.cancelledByBlock')
                  : t('task.cancelledByWorker');
          if (normalizedTurnText)
            tasks.step(task.id, {
              kind: 'message',
              title: t('task.step.reply'),
              status: 'done',
              detail: normalizedTurnText,
              turn: turnNum,
            });
          const outputImages = collectTurnOutputImages();
          tasks.finishTurn(task.id, turnNum, normalizedTurnText || error, Date.now(), outputImages);
          const resultSummary = await this.collectResultSummary(
            workspace,
            research,
            normalizedTurnText,
            isInPlaceWorkspace,
          );
          if (signal.aborted) throw new Stopped();
          if (control.interrupts.length > 0) {
            await startPendingInterrupt({
              finishCurrentAsInterrupted: false,
              ...(normalizedTurnText ? { summary: normalizedTurnText } : {}),
            });
            continue;
          }
          const failed = set({
            status: 'failed',
            currentStep: null,
            ...(normalizedTurnText ? { summary: normalizedTurnText } : {}),
            resultSummary: resultSummary ?? null,
            durationMs: accumulateDuration(),
            error,
          });
          releaseRunning();
          this.settleTaskEnded(failed);
          return;
        }
        const replyText = normalizedTurnText || t('task.noSummary');
        if (normalizedTurnText)
          tasks.step(task.id, {
            kind: 'message',
            title: t('task.step.reply'),
            status: 'done',
            detail: normalizedTurnText,
            turn: turnNum,
          });
        const turnOutputImages = collectTurnOutputImages();
        tasks.finishTurn(task.id, turnNum, replyText, Date.now(), turnOutputImages);
        if (
          completedTurn.stopReason === 'refusal' ||
          completedTurn.stopReason === 'max_turn_requests'
        ) {
          const resultSummary = await this.collectResultSummary(
            workspace,
            research,
            normalizedTurnText,
            isInPlaceWorkspace,
          );
          if (signal.aborted) throw new Stopped();
          if (control.interrupts.length > 0) {
            await startPendingInterrupt({
              finishCurrentAsInterrupted: false,
              summary: normalizedTurnText,
            });
            continue;
          }
          const failed = set({
            status: 'failed',
            currentStep: null,
            summary: normalizedTurnText,
            resultSummary: resultSummary ?? null,
            durationMs: accumulateDuration(),
            error: t(completedTurn.stopReason === 'refusal' ? 'task.refused' : 'task.tooManyTurns'),
          });
          releaseRunning();
          this.settleTaskEnded(failed);
          return;
        }

        // Immediate interrupts take precedence over queued instructions and must never be lost.
        if (signal.aborted) throw new Stopped();
        if (control.interrupts.length > 0) {
          await startPendingInterrupt({ finishCurrentAsInterrupted: false, summary: replyText });
          continue;
        }

        // If the user queued a follow-up while this turn was running, run it next with context!
        if (tasks.queued(task.id).length > 0) {
          if (await startNextQueued(replyText)) continue;
        }

        const resultSummary = await this.collectResultSummary(
          workspace,
          research,
          replyText,
          isInPlaceWorkspace,
        );
        // Lazy branch promotion: detached git worktrees stay branchless while clean (zero local
        // branch pollution) and automatically attach a task branch once edits or commits appear, so
        // any task can inspect on Turn 1 and edit/commit/push on Turn 2+ in the same workspace.
        if (workspace.baseCommit && !workspace.branch && existsSync(workspace.path)) {
          const changed = await hasWorkspaceChanges(workspace.path, workspace.baseCommit);
          if (changed) {
            workspace.branch = await ensureWorkspaceBranch(workspace.path, task.id);
          }
        }

        if (signal.aborted) throw new Stopped();
        if (control.interrupts.length > 0) {
          await startPendingInterrupt({ finishCurrentAsInterrupted: false, summary: replyText });
          continue;
        }
        if (tasks.queued(task.id).length > 0) {
          if (await startNextQueued(replyText)) continue;
        }

        const latestBeforeEval = tasks.get(task.id) ?? task;
        const currentTurnPrompt = followUpPrompt?.trim() || latestBeforeEval.goal;
        const evaluated = await evaluateTaskClosure({
          taskId: task.id,
          title: latestBeforeEval.title,
          goal: latestBeforeEval.goal,
          turnPrompt: currentTurnPrompt,
          turnNum,
          replyText: normalizedTurnText || replyText,
          mandate: latestBeforeEval.mandate ?? 'workspace-write',
          ...(latestBeforeEval.inline ? { inline: true } : {}),
          watched,
          ...(latestBeforeEval.origin ? { origin: latestBeforeEval.origin } : {}),
          workspacePath: workspace.path,
          ...(isInPlaceWorkspace ? { inPlace: true } : {}),
          ...(workspace.branch ? { branch: workspace.branch } : {}),
          ...(workspace.baseCommit ? { baseCommit: workspace.baseCommit } : {}),
          ...(hadCompletedTurnBeforeRun ? { hasPriorCompletedTurn: true } : {}),
          ...(beforeGit ? { beforeGit } : {}),
          ...(workspace.repos
            ? {
                repos: workspace.repos.map((r) => ({
                  path: join(workspace.path, r.dir),
                  baseCommit: r.baseCommit,
                  ...(r.branch ? { branch: r.branch } : {}),
                  access: r.access,
                  ...(r.localFolder ? { localFolder: true } : {}),
                  ...(beforeReposGit.has(r.dir) ? { beforeGit: beforeReposGit.get(r.dir)! } : {}),
                })),
              }
            : {}),
          ...(latestBeforeEval.prUrl ? { prUrl: latestBeforeEval.prUrl } : {}),
          ...(resultSummary ? { resultSummary } : {}),
          ...(this.options.enabledCapabilities
            ? { enabledCapabilities: this.options.enabledCapabilities() }
            : {}),
          ...(this.options.judgeClosure ? { judgeClosure: this.options.judgeClosure } : {}),
        });
        if (evaluated.actualBranch) {
          workspace.branch = evaluated.actualBranch;
        }

        // Synchronous critical section: drain any interrupt or queued instruction that arrived
        // during closure evaluation before marking the task settled and releasing `running`.
        if (signal.aborted) throw new Stopped();
        if (control.interrupts.length > 0) {
          await startPendingInterrupt({ finishCurrentAsInterrupted: false, summary: replyText });
          continue;
        }
        if (tasks.queued(task.id).length > 0) {
          if (await startNextQueued(replyText)) continue;
        }

        if (evaluated.pendingNext && evaluated.closure) {
          const pending = set({
            status: 'waiting',
            currentStep: null,
            summary: replyText,
            resultSummary: resultSummary ?? null,
            closure: evaluated.closure,
            ...(evaluated.actualBranch ? { branch: evaluated.actualBranch } : {}),
            ...(evaluated.pushState ? { pushState: evaluated.pushState } : {}),
            ...(evaluated.unpushedCommits !== undefined
              ? { unpushedCommits: evaluated.unpushedCommits }
              : {}),
            ...(evaluated.workspaceState ? { workspaceState: evaluated.workspaceState } : {}),
            durationMs: accumulateDuration(),
          });
          this.upsertReviewItem(pending, evaluated.closure);
          releaseRunning();
          this.settleTaskEnded(pending);
          return;
        }

        this.options.ledger.needsYou.remove(reviewItemId(task.id));
        const done = set({
          status: 'done',
          currentStep: null,
          summary: replyText,
          resultSummary: resultSummary ?? null,
          closure: null,
          ...(evaluated.actualBranch ? { branch: evaluated.actualBranch } : {}),
          ...(evaluated.pushState ? { pushState: evaluated.pushState } : {}),
          ...(evaluated.unpushedCommits !== undefined
            ? { unpushedCommits: evaluated.unpushedCommits }
            : {}),
          ...(evaluated.workspaceState ? { workspaceState: evaluated.workspaceState } : {}),
          durationMs: accumulateDuration(),
        });
        releaseRunning();
        this.settleTaskEnded(done);
        return;
      }
    } catch (err) {
      control.phase = undefined;
      const durationMs = accumulateDuration();
      let settled: TaskRecord;
      if (err instanceof Stopped || signal.aborted) {
        tasks.stopTurn(task.id, turnNum);
        const hasPriorDone = tasks.hasCompletedTurn(task.id, turnNum);
        settled = hasPriorDone
          ? set({
              status: 'done',
              currentStep: null,
              durationMs,
              error: null,
            })
          : set({
              status: 'stopped',
              currentStep: null,
              durationMs,
              error: t('task.stopped'),
            });
      } else if (err instanceof SessionResumeError) {
        tasks.step(task.id, {
          kind: 'tool',
          title: t('task.step.sessionResumeFailed'),
          status: 'failed',
          ...(err.detail ? { detail: err.detail } : {}),
          turn: turnNum,
        });
        tasks.finishTurn(task.id, turnNum, undefined);
        settled = set({
          status: 'failed',
          currentStep: null,
          durationMs,
          sessionResumeFailed: true,
          error: t('task.sessionResumeFailed'),
        });
      } else if (err instanceof UserError)
        settled = set({ status: 'failed', currentStep: null, durationMs, error: err.message });
      else {
        // What the user reads says what happened and what to do; the raw cause (a git or agent
        // message) goes in the record for whoever wants it (DESIGN 12).
        tasks.step(task.id, {
          kind: 'tool',
          title: t('task.step.error'),
          status: 'failed',
          detail: (err as Error).message,
          turn: turnNum,
        });
        settled = set({ status: 'failed', currentStep: null, durationMs, error: t('task.failed') });
      }
      releaseRunning();
      this.settleTaskEnded(settled);
    }
  }

  /** Collect structured concise result summary (conclusion + changed/output file counts) at turn end. */
  private async collectResultSummary(
    workspace: Workspace,
    research: ResearchTracker,
    replyText: string | undefined,
    inPlace = false,
  ): Promise<TaskResultSummary | undefined> {
    const conclusion = extractStructuredConclusion({
      researchConclusion: research.getConclusion(),
      findings: research.snapshot()?.findings,
      replyText,
      noSummarySentinel: t('task.noSummary'),
    });
    let outputFilesCount: number | undefined;
    let changedFilesCount: number | undefined;
    let outputs: string[] | undefined;

    try {
      if (workspace.repos) {
        const changed = await listChangedReposFiles(workspace.path, workspace.repos);
        if (changed.length > 0) {
          changedFilesCount = changed.length;
          outputs = changed.slice(0, TASK_SUMMARY_MAX_OUTPUTS);
        }
      } else if (workspace.baseCommit) {
        const changed = await listChangedWorkspaceFiles(workspace.path, workspace.baseCommit);
        if (changed.length > 0) {
          changedFilesCount = changed.length;
          outputs = changed.slice(0, TASK_SUMMARY_MAX_OUTPUTS);
        }
      } else if (!inPlace && existsSync(workspace.path)) {
        const files = listWorkspaceFiles(workspace.path);
        if (files.length > 0) {
          outputFilesCount = files.length;
          outputs = files.slice(0, TASK_SUMMARY_MAX_OUTPUTS).map((f) => f.path);
        }
      }
    } catch {
      // Best effort: never disrupt task completion if workspace inspection fails.
    }

    return validateTaskResultSummary(
      {
        ...(conclusion ? { conclusion } : {}),
        ...(outputFilesCount !== undefined ? { outputFilesCount } : {}),
        ...(changedFilesCount !== undefined ? { changedFilesCount } : {}),
        ...(outputs ? { outputs } : {}),
      },
      { noSummarySentinel: t('task.noSummary') },
    );
  }

  /** The task's workspace: a new one, or for a task that runs again, the one it had. */
  private async workspace(
    task: TaskRecord,
    again: boolean,
    mount?: WorkerMount,
  ): Promise<Workspace> {
    if (isMultiRepo(task)) return this.reposWorkspace(task, again);
    if (mount?.mode === 'read-write' && !task.repositoryPath) {
      return { path: mount.realPath };
    }
    const path = join(this.options.workspaces, task.id);
    if (!task.repositoryPath) {
      if (again && task.workspace && existsSync(task.workspace)) return { path: task.workspace };
      return prepareStandaloneWorkspace(path);
    }
    if (!task.branch) {
      if (again && task.workspace && existsSync(task.workspace)) {
        return {
          path: task.workspace,
          ...(task.baseCommit ? { baseCommit: task.baseCommit } : {}),
        };
      }
      // When a reclaimed clean detached repo copy is followed up later, refresh origin best-effort
      // so the fresh copy reads the repository's latest code.
      let effectiveBase = task.base;
      if (again) {
        const fetched = await git(
          task.repositoryPath,
          ['fetch', '--quiet', '--prune', 'origin'],
          5 * 60_000,
        ).then(
          () => true,
          () => false,
        );
        if (fetched && !effectiveBase) {
          const originHead = await git(task.repositoryPath, [
            'rev-parse',
            '--verify',
            'origin/HEAD^{commit}',
          ]).catch(() => '');
          if (originHead) effectiveBase = 'origin/HEAD';
        }
      }
      return prepareReadonlyWorkspace(task.repositoryPath, path, effectiveBase);
    }
    if (again && task.branch && task.baseCommit) {
      if (task.workspace && existsSync(task.workspace))
        return { path: task.workspace, branch: task.branch, baseCommit: task.baseCommit };
      return reopenWorkspace(task.repositoryPath, path, task.branch, task.baseCommit);
    }
    return prepareWorkspace(task.repositoryPath, path, task.id, task.base, task.branch);
  }

  /**
   * The folder of a task on several repositories: one worktree per repository under it, all
   * prepared at once. Writable ones get the task's branch (with a suffix only in a repository where
   * that name is taken), read-only ones a detached copy. Push configuration and hooks are pinned
   * for each writable one before the worker runs (#251).
   */
  private async reposWorkspace(
    task: TaskRecord & { repos: TaskRepoRecord[] },
    again: boolean,
  ): Promise<Workspace> {
    const tasks = this.options.ledger.tasks;
    const folder = join(this.options.workspaces, task.id);
    mkdirSync(folder, { recursive: true });
    const wanted = task.branch ?? taskBranch(task.id);
    const results = await Promise.allSettled(
      task.repos.map(async (repo): Promise<WorkspaceRepo> => {
        const path = join(folder, repo.dir);
        const named = { dir: repo.dir, name: repo.name, access: repo.access };
        if (!repo.repositoryPath) throw new UserError(t('task.repos.unknown', { repo: repo.name }));
        // Non-Git local folder in a multi-folder project: link directly into the task folder
        // without creating a git worktree; cleanup unlinks the symlink/junction without touching
        // user-owned files.
        if (repo.source === 'local' && !existsSync(join(repo.repositoryPath, '.git'))) {
          let linked = false;
          try {
            lstatSync(path);
            linked = true;
          } catch {
            linked = false;
          }
          if (!linked) {
            symlinkSync(
              repo.repositoryPath,
              path,
              process.platform === 'win32' ? 'junction' : 'dir',
            );
          }
          return { ...named, localFolder: true, baseCommit: '' };
        }
        if (repo.access === 'readonly') {
          if (again && repo.baseCommit && existsSync(path))
            return { ...named, baseCommit: repo.baseCommit };
          const ws = await prepareReadonlyWorkspace(repo.repositoryPath, path, repo.base);
          tasks.updateRepo(task.id, repo.idx, { baseCommit: ws.baseCommit! });
          return { ...named, baseCommit: ws.baseCommit! };
        }
        if (again && repo.branch && repo.baseCommit) {
          if (!existsSync(path))
            await reopenWorkspace(repo.repositoryPath, path, repo.branch, repo.baseCommit);
          return { ...named, branch: repo.branch, baseCommit: repo.baseCommit };
        }
        const ws = await prepareWorkspace(repo.repositoryPath, path, task.id, repo.base, wanted);
        tasks.updateRepo(task.id, repo.idx, { branch: ws.branch, baseCommit: ws.baseCommit });
        return { ...named, branch: ws.branch, baseCommit: ws.baseCommit };
      }),
    );
    const failed = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
    if (failed) throw failed.reason;
    const repos = results.map((r) => (r as PromiseFulfilledResult<WorkspaceRepo>).value);
    writeReposAgentsFile(folder, repos);
    for (const repo of repos)
      if (repo.branch && !tasks.pushPin(task.id, repo.dir))
        tasks.pinPush(
          task.id,
          await pushFingerprint(join(folder, repo.dir), repo.branch),
          repo.dir,
        );
    return { path: folder, repos };
  }

  /** Writable repositories of a task's folder with commits not yet pushed from it. */
  private async reposWithCommits(
    folder: string,
    repos: readonly TaskRepoRecord[],
  ): Promise<{ repo: TaskRepoRecord; path: string; count: number; head: string }[]> {
    const out: { repo: TaskRepoRecord; path: string; count: number; head: string }[] = [];
    for (const repo of repos) {
      if (repo.access !== 'write' || !repo.branch || !repo.baseCommit) continue;
      const path = join(folder, repo.dir);
      if (!existsSync(path)) continue;
      const count = await commitsSince(path, repo.baseCommit);
      if (count === 0) continue;
      const head = await headCommit(path);
      if (repo.pushedCommit === head) continue;
      out.push({ repo, path, count, head });
    }
    return out;
  }

  /** Build structured entries for prior tasks explicitly linked via `contextTaskIds`. */
  private collectReferencedTasks(
    ids?: string[],
    stagedFiles?: Map<string, { path: string; stagedPath: string }[]>,
  ): ReferencedTaskBrief[] {
    if (!ids || ids.length === 0) return [];
    const tasks = this.options.ledger.tasks;
    const out: ReferencedTaskBrief[] = [];
    for (const id of ids.slice(0, 3)) {
      const prior = tasks.get(id);
      if (!prior) continue;
      const staged = stagedFiles?.get(id);
      let fallbackFiles: string[] | undefined;
      if (
        (!staged || staged.length === 0) &&
        !prior.repositoryPath &&
        prior.workspace &&
        existsSync(prior.workspace)
      ) {
        try {
          const files = listWorkspaceFiles(prior.workspace).slice(0, 10);
          if (files.length > 0) fallbackFiles = files.map((f) => f.path);
        } catch {
          // Ignore unreadable workspace directory.
        }
      }
      out.push({
        id: prior.id,
        title: prior.title,
        status: prior.status,
        ...(prior.repoName ? { repoName: prior.repoName } : {}),
        ...(prior.summary ? { summary: prior.summary } : {}),
        ...(staged && staged.length > 0 ? { stagedFiles: staged } : {}),
        ...(fallbackFiles ? { fallbackFiles } : {}),
      });
    }
    return out;
  }

  /** What the runtime gets for one turn: the workspace, structured brief, gate, session and record. */
  private async turn(
    taskId: string,
    runtime: WorkerRuntime,
    workspace: Workspace,
    watched: boolean,
    signal: AbortSignal,
    again: boolean,
    turnNum: number,
    followUpPrompt: string | undefined,
    images: WorkerImage[],
    files: WorkerFileAttachment[],
    references: readonly BriefReference[],
    contextTaskIds: string[] | undefined,
    stagedContextFiles: Map<string, { path: string; stagedPath: string }[]>,
    stagedSkills: readonly StagedSkill[],
    selectedSkillIds: readonly string[] | undefined,
    turnNewImages: readonly WorkerImage[],
    turnNewFiles: readonly WorkerFileAttachment[],
    mcpGateway?: WorkerMcpGatewayInfo,
    research?: ResearchTracker,
    mount?: WorkerMount,
    onDeny?: (reason: 'denied' | 'expired' | 'blocked') => void,
    onUsage?: WorkerTurn['onUsage'],
  ): Promise<WorkerTurn> {
    const { gate, ledger } = this.options;
    const tasks = ledger.tasks;
    const current = tasks.get(taskId)!;
    const priorTurns = tasks
      .turns(taskId)
      .filter((tr) => tr.num < turnNum && Boolean(tr.reply))
      .map((tr) => ({ num: tr.num, prompt: tr.prompt, reply: tr.reply! }));
    const needsPriorTurnsFile =
      priorTurns.length > PRIOR_SUMMARY_INLINE_COUNT ||
      priorTurns.some((tr) => tr.reply.trim().length > PRIOR_SUMMARY_INLINE_MAX);
    const priorTurnsPath = needsPriorTurnsFile
      ? await stagePriorTurnsFile(workspace, priorTurns)
      : undefined;
    const recentSummaries = priorTurns.slice(-PRIOR_SUMMARY_INLINE_COUNT).map((tr) => ({
      turn: tr.num,
      summary: compactTurnSummary(tr.reply),
    }));
    const laterInstructions = tasks.instructions(taskId).slice(-LATER_INSTRUCTIONS_MAX);
    const mandate = current.mandate ?? 'workspace-write';
    const memoryBlock =
      mandate === 'readonly-compute'
        ? undefined
        : ledger.memory.workerMemory(current.repoName, current.project);
    const referencedTasks = this.collectReferencedTasks(contextTaskIds, stagedContextFiles);

    let briefSkills = stagedSkills;
    let skillsFiltered = false;
    if (selectedSkillIds && selectedSkillIds.length > 0 && stagedSkills.length > 0) {
      const wanted = new Set(selectedSkillIds);
      const matched = stagedSkills.filter((s) => wanted.has(s.id));
      if (matched.length > 0) {
        briefSkills = matched;
        skillsFiltered = true;
      }
    }

    const hasContinuation = again || recentSummaries.length > 0 || laterInstructions.length > 0;
    const brief: TaskBrief = {
      goal: current.goal,
      references,
      referencedTasks,
      images,
      files,
      ...(mount ? { mount } : {}),
      ...(memoryBlock ? { memoryBlock } : {}),
      skills: briefSkills,
      ...(skillsFiltered ? { skillsFiltered: true } : {}),
      totalStagedSkills: stagedSkills.length,
      mandate,
      workspace: workspace.repos
        ? { kind: 'repos', repos: workspace.repos.map(({ baseCommit: _c, ...repo }) => repo) }
        : workspace.branch
          ? { kind: 'git', branch: workspace.branch }
          : workspace.baseCommit
            ? {
                kind: 'git',
                ...(current.repoName ? { repoName: current.repoName } : {}),
              }
            : { kind: 'standalone' },
      ...(hasContinuation
        ? {
            continuation: {
              again,
              recentSummaries,
              ...(priorTurnsPath ? { priorTurnsPath } : {}),
              laterInstructions,
            },
          }
        : {}),
    };

    const prompt = renderTaskBrief(brief, runtime.briefProfile ?? DEFAULT_BRIEF_PROFILE);
    const effectiveFollowUp = followUpPrompt
      ? renderFollowUpDelta(followUpPrompt, {
          images: turnNewImages,
          files: turnNewFiles,
          ...(workspace.branch ? { branch: workspace.branch } : {}),
        })
      : undefined;

    return {
      taskId,
      mandate,
      cwd: workspace.path,
      ...(workspace.branch ? { branch: workspace.branch } : {}),
      prompt,
      brief,
      ...(images.length > 0 ? { images } : {}),
      ...(mount ? { mount } : {}),
      ...(mcpGateway ? { mcpGateway } : {}),
      ...(effectiveFollowUp ? { followUpPrompt: effectiveFollowUp } : {}),
      ...(turnNewImages.length > 0 ? { followUpImages: [...turnNewImages] } : {}),
      ...(current.sessionId ? { sessionId: current.sessionId } : {}),
      ...(current.model ? { model: current.model } : {}),
      ...(current.thinking ? { thinking: current.thinking } : {}),
      approvalMode: gate.mode(),
      ...(readWorkerConfig(ledger, runtime.name).approvalMode
        ? { workerApprovalMode: readWorkerConfig(ledger, runtime.name).approvalMode! }
        : {}),
      watched,
      hasAskRule: (tool) => gate.hasAskRuleForTool(tool),
      recordWorkspaceAudit: (entry) => {
        const outsideWorkspace = reachesOutside(workspace.path, [entry.what, entry.scope]);
        const auditId = ledger.audit.record({
          taskId,
          actor: `worker:${runtime.name}`,
          tool: entry.tool,
          effect: entry.effect,
          what: entry.what,
          ...(entry.where === undefined ? {} : { target: entry.where }),
          decision: 'allowed',
          decidedBy: 'mode',
          reason:
            entry.reasonCode === undefined || entry.reasonCode === 'auto_allowed_workspace'
              ? 'workspace'
              : 'mode',
          ...(entry.reasonCode === undefined ? {} : { reasonCode: entry.reasonCode }),
          ...(entry.approvalMode === undefined ? {} : { approvalMode: entry.approvalMode }),
          ...(entry.scope === undefined ? {} : { scope: entry.scope }),
          ...(entry.reversible === undefined ? {} : { reversible: entry.reversible }),
          ...(outsideWorkspace ? { outsideWorkspace } : {}),
        });
        ledger.audit.settle(auditId, entry.outcome, entry.detail);
      },
      onSessionId: (sessionId) => {
        tasks.update(taskId, { sessionId, sessionKept: true });
      },
      onSessionState: (state) => {
        if (turnNum > 1) {
          tasks.setTurnSessionFresh(taskId, turnNum, state === 'fresh');
        }
      },
      onRuntimeMeta: (meta) => {
        const latest = tasks.get(taskId);
        if (!latest) return;
        const change: { model?: string; thinking?: string } = {};
        if (meta.model && meta.model !== latest.model) change.model = meta.model;
        if (meta.thinking && meta.thinking !== latest.thinking) change.thinking = meta.thinking;
        if (change.model !== undefined || change.thinking !== undefined) {
          tasks.update(taskId, change);
        }
      },
      ...(onUsage ? { onUsage } : {}),
      signal,
      ask: async (action) => {
        const outcome = await gate.request(
          { ...action, taskId, runtime: runtime.name, actor: `worker:${runtime.name}` },
          {
            watched,
            signal,
            onAsk: (approvalId) => {
              tasks.update(taskId, {
                status: 'waiting',
                currentStep: t('task.waitingFor', { what: action.what }),
              });
              this.yieldInline(taskId, 'approval', approvalId);
            },
          },
        );
        // Once answered, the "waiting for you" step goes right away, not when the task ends.
        if (tasks.get(taskId)?.status === 'waiting')
          tasks.update(taskId, { status: 'running', currentStep: t('task.step.working') });
        if (!outcome.run) {
          if (
            outcome.reason === 'denied' ||
            outcome.reason === 'expired' ||
            outcome.reason === 'blocked'
          ) {
            onDeny?.(outcome.reason);
          }
          return undefined;
        }
        return {
          ...(outcome.content === undefined ? {} : { content: outcome.content }),
          settle: (result, detail) => gate.settle(outcome.auditId, result, detail),
        };
      },
      step: (step) => {
        const kind = step.kind ?? 'tool';
        // The title names the command or file; while a step runs its detail is the tool's input.
        // Once it settles the detail is output, which can name any path, so it is not read then.
        const outsideWorkspace =
          kind === 'tool' &&
          reachesOutside(workspace.path, [
            step.title,
            step.status === 'running' ? step.detail : undefined,
          ]);
        const stepDetail =
          kind === 'text' && step.detail !== undefined
            ? rewriteWorkspaceMarkdownImagePaths(step.detail, workspace.path)
            : step.detail;
        tasks.step(taskId, {
          externalId: step.id,
          kind,
          ...(step.category ? { category: step.category } : {}),
          title: step.title,
          status: step.status,
          ...(stepDetail === undefined ? {} : { detail: stepDetail }),
          turn: turnNum,
          ...(outsideWorkspace ? { outsideWorkspace } : {}),
        });
        if ((kind === 'text' || kind === 'thought') && step.status !== 'running') {
          this.pushTaskDraftDelta(taskId, turnNum, {
            itemId: step.id,
            kind: kind === 'thought' ? 'thought' : 'text',
            delta: '',
            done: true,
          });
        } else if (kind === 'tool' && step.status !== 'running') {
          this.pushTaskDraftDelta(taskId, turnNum, {
            itemId: step.id,
            kind: 'tool_output',
            delta: '',
            done: true,
          });
        }
        if (kind === 'tool' && step.status === 'running' && step.title)
          tasks.update(taskId, { currentStep: step.title });
        if (kind === 'tool') {
          this.inlineWaiters.get(taskId)?.onStep?.(step);
        }
        if (kind === 'tool' && (step.status === 'done' || step.status === 'failed')) {
          research?.checkFile();
        }
      },
      onDelta: (delta) => {
        this.pushTaskDraftDelta(taskId, turnNum, delta);
      },
      onPlan: (entries) => {
        research?.setNativePlan(entries);
      },
      onSources: (sources) => {
        research?.addObservedSources(sources);
      },
    };
  }

  /** When the task committed, ask before pushing its branch, and push exactly what was shown. */
  private async proposePush(
    task: TaskRecord,
    workspace: string,
    branch: string,
    baseCommit: string,
    watched: boolean,
    signal: AbortSignal,
    turnNum: number,
    options?: PushOptions,
  ): Promise<void> {
    const { gate, ledger } = this.options;
    const count = await commitsSince(workspace, baseCommit);
    if (count === 0) return;
    const remote = await remoteUrl(workspace);
    if (!remote) {
      ledger.tasks.update(task.id, { pushState: 'none', unpushedCommits: count });
      return;
    }
    // A worktree shares its .git with the checkout it came from, and workers can write there: if
    // the configuration or hooks a push runs with changed since the workspace was made, push
    // nothing (#251). Tasks from before pinning are pinned now, which still covers the card.
    const pinned = await pushFingerprint(workspace, branch);
    const recorded = ledger.tasks.pushPin(task.id);
    if (recorded === undefined) ledger.tasks.pinPush(task.id, pinned);
    else if (recorded !== pinned) {
      ledger.tasks.step(task.id, {
        kind: 'tool',
        title: t('task.push.pinChanged'),
        status: 'failed',
        turn: turnNum,
      });
      ledger.tasks.update(task.id, {
        pushState: 'unpushed',
        unpushedCommits: count,
        workspaceState: 'kept-unpushed',
      });
      options?.onSettled?.({ status: 'not-pushed', branch, reason: 'void' });
      return;
    }
    const refspec = await pushRefspec(workspace, branch);
    const head = await headCommit(workspace);
    const log = await commitLog(workspace, baseCommit);
    const stat = await diffStat(workspace, baseCommit);
    const plain = refspec === `refs/heads/${branch}:refs/heads/${branch}`;
    const command = `git push origin ${plain ? branch : refspec}`;
    const preview = [command, log, stat].filter(Boolean).join('\n\n');
    const what = t('task.push.what', { branch });
    ledger.tasks.update(task.id, { pushState: 'pending', unpushedCommits: count });
    const outcome = await gate.request(
      {
        taskId: task.id,
        runtime: task.runtime,
        actor: 'tool:git',
        tool: 'git.push',
        effect: 'external-write',
        ...(options?.confirmFloor ? { confirmFloor: true } : {}),
        what,
        where: task.repoName ?? remote,
        preview,
        reversible: true,
        scope: `git.push:${remote}:${branch}`,
      },
      {
        watched,
        signal,
        // Approved commits only, with the same configuration and hooks: if either changed since
        // the card was raised, it is void.
        stillCurrent: async () =>
          (await headCommit(workspace)) === head &&
          (await pushFingerprint(workspace, branch)) === pinned,
        onAsk: (approvalId) => {
          // Only a push that actually asks shows "waiting for you"; one the gate lets through
          // never did.
          ledger.tasks.update(task.id, {
            status: 'waiting',
            currentStep: t('task.waitingFor', { what }),
          });
          options?.onAsk?.(approvalId);
        },
      },
    );
    if (ledger.tasks.get(task.id)?.status === 'waiting')
      ledger.tasks.update(task.id, { status: 'running', currentStep: t('task.step.working') });
    if (!outcome.run) {
      if (signal.aborted) {
        options?.onSettled?.({ status: 'not-pushed', branch, reason: 'cancelled' });
        throw new Stopped();
      }
      ledger.tasks.step(task.id, {
        kind: 'tool',
        title: t('task.push.notPushed'),
        status: 'failed',
        turn: turnNum,
      });
      ledger.tasks.update(task.id, {
        pushState: 'unpushed',
        unpushedCommits: count,
        workspaceState: 'kept-unpushed',
      });
      options?.onSettled?.({
        status: 'not-pushed',
        branch,
        reason: outcome.reason === 'revised' ? 'void' : outcome.reason,
      });
      return;
    }
    const stepId = `push:${head}`;
    ledger.tasks.step(task.id, {
      externalId: stepId,
      kind: 'tool',
      title: what,
      status: 'running',
      turn: turnNum,
    });
    try {
      const pushedCommit = await headCommit(workspace);
      // Undo (deleting the remote branch) only applies when the branch went to its own name.
      const remoteBefore = plain
        ? await remoteBranchCommit(workspace, branch).catch(() => undefined)
        : undefined;
      const output = await pushBranch(workspace, refspec);
      gate.settle(outcome.auditId, 'done');
      if (remoteBefore !== undefined && outcome.decidedBy !== 'user' && !options?.confirmFloor) {
        ledger.audit.setUndoSpec(outcome.auditId, {
          kind: 'git.delete_remote_branch',
          taskId: task.id,
          branch,
          commit: pushedCommit,
          createdBranch: remoteBefore === null,
        });
      }
      ledger.tasks.step(task.id, {
        externalId: stepId,
        kind: 'tool',
        title: t('task.push.done', { branch }),
        status: 'done',
        detail: output,
        turn: turnNum,
      });
      ledger.tasks.update(task.id, { pushState: 'pushed', unpushedCommits: 0 });
      options?.onSettled?.({ status: 'pushed', branch });
    } catch (err) {
      const reason = (err as Error).message;
      gate.settle(outcome.auditId, 'failed', reason);
      ledger.tasks.step(task.id, {
        externalId: stepId,
        kind: 'tool',
        title: t('task.push.failed'),
        status: 'failed',
        detail: reason,
        turn: turnNum,
      });
      ledger.tasks.update(task.id, {
        pushState: 'unpushed',
        unpushedCommits: count,
        workspaceState: 'kept-unpushed',
      });
      options?.onSettled?.({ status: 'failed', branch, reason });
    }
  }

  /**
   * For a task on several repositories: one card for every writable repository with commits not
   * yet pushed, then each pushed on its own with `git push origin` and that repository's own push
   * configuration. One failing does not stop the others; what did not go out can be pushed again
   * through a new card. A repository whose push configuration or hooks changed is left out.
   */
  private async proposeReposPush(
    task: TaskRecord,
    folder: string,
    watched: boolean,
    signal: AbortSignal,
    turnNum: number,
    options?: PushOptions,
  ): Promise<void> {
    const { gate, ledger } = this.options;
    const tasks = ledger.tasks;
    const found = await this.reposWithCommits(folder, tasks.repos(task.id));
    if (found.length === 0) return;
    const candidates: {
      repo: TaskRepoRecord;
      path: string;
      count: number;
      head: string;
      pinned: string;
      refspec: string;
      branch: string;
    }[] = [];
    let voided = false;
    for (const { repo, path, count, head } of found) {
      const branch = repo.branch!;
      if (!(await remoteUrl(path))) {
        tasks.updateRepo(task.id, repo.idx, { pushState: 'none', unpushedCommits: count });
        continue;
      }
      const pinned = await pushFingerprint(path, branch);
      const recorded = tasks.pushPin(task.id, repo.dir);
      if (recorded === undefined) tasks.pinPush(task.id, pinned, repo.dir);
      else if (recorded !== pinned) {
        voided = true;
        tasks.step(task.id, {
          kind: 'tool',
          title: t('task.push.repoPinChanged', { repo: repo.name }),
          status: 'failed',
          turn: turnNum,
        });
        tasks.updateRepo(task.id, repo.idx, { pushState: 'unpushed', unpushedCommits: count });
        continue;
      }
      const refspec = await pushRefspec(path, branch);
      candidates.push({ repo, path, count, head, pinned, refspec, branch });
    }
    const branch = candidates[0]?.branch ?? found[0]!.repo.branch!;
    if (candidates.length === 0) {
      this.settleReposPush(task.id);
      if (voided) options?.onSettled?.({ status: 'not-pushed', branch, reason: 'void' });
      return;
    }
    const sections: string[] = [];
    for (const c of candidates) {
      const plain = c.refspec === `refs/heads/${c.branch}:refs/heads/${c.branch}`;
      const log = await commitLog(c.path, c.repo.baseCommit!);
      const stat = await diffStat(c.path, c.repo.baseCommit!);
      sections.push(
        [`## ${c.repo.name}`, `git push origin ${plain ? c.branch : c.refspec}`, log, stat]
          .filter(Boolean)
          .join('\n\n'),
      );
    }
    const names = candidates.map((c) => c.repo.name);
    const what = t('task.push.whatRepos', { count: candidates.length });
    const where = task.project
      ? t('task.repos.whereProject', { project: task.project, count: candidates.length })
      : names.join(', ');
    for (const c of candidates)
      tasks.updateRepo(task.id, c.repo.idx, { pushState: 'pending', unpushedCommits: c.count });
    tasks.update(task.id, { pushState: 'pending' });
    const outcome = await gate.request(
      {
        taskId: task.id,
        runtime: task.runtime,
        actor: 'tool:git',
        tool: 'git.push',
        effect: 'external-write',
        ...(options?.confirmFloor ? { confirmFloor: true } : {}),
        what,
        where,
        preview: sections.join('\n\n'),
        reversible: true,
        scope: `git.push:repos:${[...names].sort().join(',')}`,
      },
      {
        watched,
        signal,
        // Approved commits only, with the same configuration and hooks in every repository.
        stillCurrent: async () => {
          for (const c of candidates) {
            if ((await headCommit(c.path)) !== c.head) return false;
            if ((await pushFingerprint(c.path, c.branch)) !== c.pinned) return false;
          }
          return true;
        },
        onAsk: (approvalId) => {
          tasks.update(task.id, { status: 'waiting', currentStep: t('task.waitingFor', { what }) });
          options?.onAsk?.(approvalId);
        },
      },
    );
    if (tasks.get(task.id)?.status === 'waiting')
      tasks.update(task.id, { status: 'running', currentStep: t('task.step.working') });
    if (!outcome.run) {
      for (const c of candidates)
        tasks.updateRepo(task.id, c.repo.idx, { pushState: 'unpushed', unpushedCommits: c.count });
      this.settleReposPush(task.id);
      if (signal.aborted) {
        options?.onSettled?.({ status: 'not-pushed', branch, reason: 'cancelled' });
        throw new Stopped();
      }
      tasks.step(task.id, {
        kind: 'tool',
        title: t('task.push.notPushed'),
        status: 'failed',
        turn: turnNum,
      });
      options?.onSettled?.({
        status: 'not-pushed',
        branch,
        reason: outcome.reason === 'revised' ? 'void' : outcome.reason,
      });
      return;
    }
    const failures: string[] = [];
    for (const c of candidates) {
      const stepId = `push:${c.repo.dir}:${c.head}`;
      tasks.step(task.id, {
        externalId: stepId,
        kind: 'tool',
        title: t('task.push.repoRunning', { repo: c.repo.name }),
        status: 'running',
        turn: turnNum,
      });
      try {
        const output = await pushBranch(c.path, c.refspec);
        tasks.step(task.id, {
          externalId: stepId,
          kind: 'tool',
          title: t('task.push.repoDone', { repo: c.repo.name }),
          status: 'done',
          detail: output,
          turn: turnNum,
        });
        tasks.updateRepo(task.id, c.repo.idx, {
          pushState: 'pushed',
          unpushedCommits: 0,
          pushedCommit: c.head,
        });
      } catch (err) {
        const reason = redact((err as Error).message);
        failures.push(`${c.repo.name}: ${reason}`);
        tasks.step(task.id, {
          externalId: stepId,
          kind: 'tool',
          title: t('task.push.repoFailed', { repo: c.repo.name }),
          status: 'failed',
          detail: reason,
          turn: turnNum,
        });
        tasks.updateRepo(task.id, c.repo.idx, { pushState: 'unpushed', unpushedCommits: c.count });
      }
    }
    gate.settle(
      outcome.auditId,
      failures.length === 0 ? 'done' : 'failed',
      failures.length === 0 ? undefined : failures.join('\n'),
    );
    this.settleReposPush(task.id);
    if (failures.length === 0 && !voided) options?.onSettled?.({ status: 'pushed', branch });
    else if (failures.length > 0)
      options?.onSettled?.({ status: 'failed', branch, reason: failures.join('\n') });
    else options?.onSettled?.({ status: 'not-pushed', branch, reason: 'void' });
  }

  /** The task's push state from its repositories': pushed only when nothing is left to push. */
  private settleReposPush(taskId: string): void {
    const tasks = this.options.ledger.tasks;
    const repos = tasks.repos(taskId).filter((r) => r.pushState !== undefined);
    if (repos.length === 0) return;
    const left = repos.filter((r) => r.pushState === 'unpushed' || r.pushState === 'pending');
    const unpushed = left.reduce((sum, r) => sum + (r.unpushedCommits ?? 0), 0);
    if (left.length > 0)
      tasks.update(taskId, {
        pushState: 'unpushed',
        unpushedCommits: unpushed,
        workspaceState: 'kept-unpushed',
      });
    else if (repos.some((r) => r.pushState === 'pushed'))
      tasks.update(taskId, { pushState: 'pushed', unpushedCommits: 0 });
    else tasks.update(taskId, { pushState: 'none' });
  }
}

class Stopped extends Error {}

interface PendingInterrupt {
  text: string;
  attachments?: TaskAttachmentInput[] | undefined;
}

/**
 * How an interrupting instruction reaches a running task: it stops the current phase (the worker's
 * turn, or the push waiting on its card) and carries pending instructions for immediate follow-up.
 */
interface TurnControl {
  phase?: AbortController | undefined;
  interrupts: PendingInterrupt[];
}

interface InlineWaiter {
  onStep?: (step: WorkerStep) => void;
  resolveDone: (task: TaskRecord) => void;
  resolveYield: (reason: 'approval', approvalId?: string) => void;
}
