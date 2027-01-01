// Runs tasks: a workspace, multi-turn worker sessions with context continuity, queued/interrupt
// follow-ups, and guarded git push / pull request delivery. The worker asks the gate before every
// action that leaves its workspace; the daemon owns the workspace, turns, queue, push and PR flow.
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import type { RepoProvider, TaskReferenceInput } from '@quokka/plugin-sdk';
import {
  extractStructuredConclusion,
  earlierRoundResults,
  TASK_SUMMARY_MAX_OUTPUTS,
  validateTaskResultSummary,
  type ChatAttachment,
  type LocalMountMode,
  type TaskAssignment,
  type TaskClosure,
  type TaskDraft,
  type TaskNextRequest,
  type TaskOrigin,
  type TaskOutputImage,
  type TaskPrRequest,
  type TaskResultSummary,
  type TaskStep,
  type WorkerModelCatalog,
} from '@quokka/protocol';
import { t } from '@quokka/strings';
import type { ApprovalGate } from '../approvals/gate.ts';
import { isImageAttachment } from '../assistant/attachments.ts';
import type { QuokkaMcpGateway, WorkerMcpGatewayInfo } from '../mcp/gateway.ts';
import type { Ledger } from '../platform/ledger.ts';
import type { ActiveSpan, TraceRecorder, TraceUsage } from '../platform/trace.ts';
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
import { freshBase } from './repos.ts';
import { ResearchTracker } from './research.ts';
import {
  readWorkerConfig,
  SessionResumeError,
  type WorkerFileAttachment,
  type WorkerImage,
  type WorkerRuntime,
  type WorkerStreamDelta,
  type WorkerTurn,
  type WorkerUpdateRun,
} from './worker.ts';
import {
  attachmentMetas,
  TaskSchedule,
  type PendingInstruction,
  type RunInbox,
} from './schedule.ts';
import {
  assignmentAt,
  awaitsHandover,
  ENDED,
  ASSIGNMENTS_MAX,
  isCrashInterruptedTask,
  isMultiRepo,
  stageAround,
  type TaskChange,
  type TaskRecord,
  type TaskRepoRecord,
} from './store.ts';
import {
  changesNote,
  copiesFolder,
  copyWorkspace,
  leaveCopy,
  keepChanges,
  removeCopy,
  type KeptChanges,
  type WorkspaceCopy,
} from './copies.ts';
import {
  captureTurnSnapshot,
  collectCommitFacts,
  extractTurnVerificationFacts,
  materializeContextFs,
  parseCommitFacts,
  validateConstraints,
  validateFocusPaths,
  type TurnWorkspaceSnapshot,
} from './context-fs.ts';
import { createTurnContextTools, type SubmittedTurnReceipt } from './context-tools.ts';
import { HAND_OVER_TOOL, handOverTool, type HandOver } from './hand-over.ts';
import { DirectoryLeasePool, TaskConcurrencyLimiter } from './locks.ts';
import { reachesOutside } from './outside-workspace.ts';
import { WorkerPidTracker } from './pid-tracker.ts';
import type { EventInboxStore } from '../proactivity/inbox.ts';
import type { AttachmentStore } from '../assistant/attachments.ts';
import {
  collectNewWorkspaceImages,
  collectTaskCardImages,
  commitLog,
  commitsSince,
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
  originRepoName,
  prepareReadonlyWorkspace,
  prepareStandaloneWorkspace,
  prepareWorkspace,
  pruneRepoWorktrees,
  pushBranch,
  pushFingerprint,
  pushRefspec,
  pushStat,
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
  stageHandoverOutput,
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
  /**
   * Several agents on this task, in turn, in the same workspace. The first one starts now; `runtime`,
   * `model` and `thinking` above do not apply.
   */
  assignments?: TaskAssignment[];
  /** Reference images and files from the conversation to stage inside the task's workspace. */
  attachments?: TaskAttachmentInput[];
  /** Optional up to 3 prior task ids whose summaries and files are attached as context. */
  contextTaskIds?: string[];
  /** Optional explicit skill ids to surface in the task prompt (all enabled skills stay staged on disk). */
  skillIds?: string[];
  /** Someone is following the task, so its approval cards wait rather than expire. */
  watched?: boolean;
  /** Optional named local directory mount resolved from Settings (for in-place read-write folders). */
  mount?: { alias: string; mode: LocalMountMode; realPath: string };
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
  /**
   * Whether the main assistant should wake via EventInbox to synthesize a concise summary when
   * this task settles (`'synthesize'`), or keep Conversation quiet (`'silent'`, default).
   */
  reportBack?: 'silent' | 'synthesize';
}

export interface RunnerOptions {
  ledger: Ledger;
  gate: ApprovalGate;
  /** Where workspaces live: the state directory's workspaces/. */
  workspaces: string;
  /** Optional cached repositories directory for best-effort startup `git worktree prune`. */
  reposDir?: string;
  /** Optional conversation attachment store for rehydrating persisted queued attachments after restarts. */
  attachments?: AttachmentStore;
  runtimes: Record<string, WorkerRuntime>;
  /** The runtime a task uses when it names none; read when the task starts. */
  defaultRuntime: () => string;
  /** The active repository plugin, for opening pull requests from pushed task branches. */
  repoProvider?: () => RepoProvider | undefined;
  /** Unified skill registry; enabled skills are staged read-only under .quokka/skills/. */
  skills?: SkillRegistry;
  /** Loopback MCP Gateway; grants each turn an ephemeral token to invoke Quokka plugins & skills. */
  mcpGateway?: QuokkaMcpGateway | undefined;
  /** Called once when a task reaches a terminal or pending-next state after a turn completes. */
  onTaskEnded?: (task: TaskRecord) => void;
  /** Daemon-side Rule-of-Two-safe Closure Judge deciding semantic closure and next actions. */
  judgeClosure?: (input: ClosureJudgeInput) => Promise<ClosureJudgment | undefined>;
  /** Enabled plugin/capability display names passed only as names to the Closure Judge. */
  enabledCapabilities?: () => string[];
  /** Maximum number of tasks allowed to execute concurrently (default 6). */
  maxConcurrentTasks?: number;
  /** Host-side timeout (ms) for interactive worker permission cards (default 10 minutes). */
  workerApprovalTimeoutMs?: number;
  /** Optional durable event inbox for enqueuing `task_ended` events on settlement. */
  inbox?: EventInboxStore;
  /** Optional local interaction trace recorder. */
  trace?: TraceRecorder;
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
const DEFAULT_WORKER_APPROVAL_TIMEOUT_MS = 10 * 60_000;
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
  /** What each task has been told and not yet acted on: the one place that says what runs next. */
  private readonly schedule: TaskSchedule;
  /** Atomic exclusive leases preventing concurrent tasks from trampling shared in-place folders. */
  private readonly dirLeases = new DirectoryLeasePool();
  /** Bounded FIFO concurrency semaphore preventing runaway worker fan-out. */
  private readonly slotLimiter: TaskConcurrencyLimiter;
  /** Per-daemon child PID registry for reaping orphaned worker processes after an abrupt crash. */
  private readonly pidTracker: WorkerPidTracker;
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

  /** Take back what is still being written: by every agent on a task, or in one turn. */
  private clearTaskDrafts(taskId: string, turn?: number): void {
    const perTask = this.activeDrafts.get(taskId);
    if (!perTask) return;
    for (const draft of [...perTask.values()]) {
      if (turn !== undefined && draft.turn !== turn) continue;
      perTask.delete(draft.itemId);
      const key = `${taskId}:${draft.itemId}`;
      clearTimeout(this.draftFlushTimers.get(key));
      this.draftFlushTimers.delete(key);
      this.broadcastTaskDraft({
        taskId: draft.taskId,
        turn: draft.turn,
        itemId: draft.itemId,
        kind: draft.kind,
        text: '',
        done: true,
      });
    }
    if (perTask.size === 0) this.activeDrafts.delete(taskId);
  }

  constructor(options: RunnerOptions) {
    this.options = options;
    this.pidTracker = new WorkerPidTracker(options.workspaces);
    this.pidTracker.reapOrphans();
    this.schedule = new TaskSchedule(options.ledger.tasks, {
      ...(options.attachments
        ? {
            rehydrateAttachments: (metas) => {
              const restored: TaskAttachmentInput[] = [];
              for (const meta of metas) {
                const loaded = options.attachments?.readFile(meta.id);
                if (!loaded) continue;
                restored.push({
                  meta: loaded.meta,
                  ...(loaded.meta.kind ? { kind: loaded.meta.kind } : {}),
                  ...(loaded.meta.filename ? { filename: loaded.meta.filename } : {}),
                  mimeType: loaded.meta.mimeType,
                  bytes: loaded.bytes,
                });
              }
              return restored;
            },
          }
        : {}),
    });
    this.slotLimiter = new TaskConcurrencyLimiter(options.maxConcurrentTasks);
    // Tasks that were running when the daemon stopped have lost their worker.
    for (const task of options.ledger.tasks.interrupted()) {
      const [left] = options.ledger.tasks.unfinishedTogether(task.id);
      options.ledger.tasks.update(task.id, {
        status: 'failed',
        currentStep: null,
        error: t('task.interrupted'),
        ...(left ? { runtime: left.runtime } : {}),
      });
    }
    // Tasks paused in `pending-next` whose pre-raised `directNext` approval card was voided on
    // restart lose their card AND had removed their `review:<id>` item; restore the review item
    // so they are never orphaned out of Needs you.
    const activeApprovalTaskIds = new Set(options.gate.list().map((card) => card.taskId));
    for (const task of options.ledger.tasks.list()) {
      if (
        task.status === 'waiting' &&
        task.closure?.stage === 'pending-next' &&
        !activeApprovalTaskIds.has(task.id) &&
        !options.ledger.needsYou.get(reviewItemId(task.id))
      ) {
        this.upsertReviewItem(task, task.closure);
      }
    }
    // Copies of agents that worked at the same time when the daemon stopped: their agents are gone.
    if (existsSync(options.workspaces))
      for (const name of readdirSync(options.workspaces))
        if (name.endsWith('.copies'))
          rmSync(join(options.workspaces, name), { recursive: true, force: true, maxRetries: 3 });
    if (options.reposDir) {
      void pruneRepoWorktrees(options.reposDir).catch(() => {});
    }
  }

  private resolveRuntime(name: string): WorkerRuntime | undefined {
    return this.options.runtimes[name];
  }

  /** A runtime by name that can run now. */
  private usableRuntime(name: string): WorkerRuntime {
    const runtime = this.resolveRuntime(name);
    if (!runtime) throw new UserError(t('task.unknownRuntime', { runtime: name }));
    const unavailable = runtime.unavailable?.();
    if (unavailable) throw new UserError(unavailable);
    return runtime;
  }

  /** Each part with an agent that can run now and the model it will use. */
  private resolveAssignments(
    parts: readonly TaskAssignment[],
    workspacePath?: string,
  ): TaskAssignment[] {
    return parts.map((part, idx) => {
      const worker = this.usableRuntime(part.runtime);
      const saved = readWorkerConfig(this.options.ledger, worker.name);
      const model = part.model?.trim() || saved.model;
      const thinking = part.thinking?.trim() || saved.thinking;
      const focusPaths = validateFocusPaths(part.focusPaths, workspacePath);
      const constraints = validateConstraints(part.constraints);
      const isolation =
        part.isolation === 'copy' || part.isolation === 'shared' ? part.isolation : undefined;
      return {
        title: part.title,
        instruction: part.instruction,
        runtime: worker.name,
        ...(model ? { model } : {}),
        ...(thinking ? { thinking } : {}),
        ...(part.pauseAfter ? { pauseAfter: true } : {}),
        ...(part.together && idx > 0 ? { together: true } : {}),
        ...(isolation ? { isolation } : {}),
        ...(focusPaths.length > 0 ? { focusPaths } : {}),
        ...(constraints.length > 0 ? { constraints } : {}),
      };
    });
  }

  start(input: TaskInput): TaskRecord {
    // Every agent must be usable before the first one starts, so a task cannot get halfway and stop
    // for a reason that was known at the beginning.
    const assignments =
      input.assignments && input.assignments.length > 1
        ? this.resolveAssignments(input.assignments)
        : undefined;
    if (assignments && assignments.length > ASSIGNMENTS_MAX)
      throw new UserError(t('task.assignment.tooMany', { max: ASSIGNMENTS_MAX }));
    if (
      assignments?.some((part) => part.together) &&
      ((input.repos?.length ?? 0) > 0 || input.mount?.mode === 'read-write')
    )
      throw new UserError(t('task.assignment.togetherNeedsCopy'));
    if (
      assignments?.some((part) => !part.together && part.isolation === 'copy') &&
      ((input.repos?.length ?? 0) > 0 || input.mount?.mode === 'read-write')
    )
      throw new UserError(t('task.assignment.copyNeedsCopy'));
    // With several agents starting at the same time, the task is on the last of them.
    const first = assignments?.[stageAround(assignments, 0).end];
    const runtimeName = first?.runtime ?? input.runtime ?? this.options.defaultRuntime();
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
    const model = first ? first.model : input.model?.trim() || savedConfig.model;
    const thinking = first ? first.thinking : input.thinking?.trim() || savedConfig.thinking;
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
      ...(input.project ? { project: input.project } : {}),
      ...(input.repos && input.repos.length > 0 ? { repos: input.repos } : {}),
      ...(assignments ? { assignments } : {}),
      ...(input.reportBack ? { reportBack: input.reportBack } : {}),
    });
    const firstTurnMetas = attachmentMetas(input.attachments);
    const firstTurn = this.options.ledger.tasks.startTurn(task.id, input.goal, {
      ...(firstTurnMetas ? { attachments: firstTurnMetas } : {}),
      ...(assignments ? { part: 0 } : {}),
    });
    this.startTogether(task.id, { skip: 0 });
    const created = this.options.ledger.tasks.get(task.id)!;
    this.options.trace?.bindTaskTrace(created.id);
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

  private settleTaskEnded(task: TaskRecord): void {
    if (this.closing.signal.aborted) return;
    if (this.options.inbox) {
      try {
        this.options.inbox.enqueue({
          kind: 'task_ended',
          payload: {
            taskId: task.id,
            status: task.status,
            turnCount: task.turnCount,
            ...(task.repoName ? { repository: task.repoName } : {}),
            ...(task.branch ? { branch: task.branch } : {}),
          },
          trustLevel: 'first_party',
          dedupeKey: `task-ended:${task.id}:${task.turnCount}:${task.status}`,
        });
      } catch {
        // Inbox enqueue is best-effort and must never disrupt task settlement.
      }
    }
    this.options.onTaskEnded?.(task);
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
      /** Hand a task that waits for it to its next agent; `text` is the user's word to that agent. */
      handover?: boolean;
      /** On a task that is not running: the runtime that carries on from here. */
      runtime?: string;
    },
  ): TaskRecord {
    const { ledger } = this.options;
    let task = ledger.tasks.get(id);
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
    if (options?.handover) {
      if (this.running.has(id) || !awaitsHandover(task))
        throw new UserError(t('task.assignment.notWaiting'));
      return this.handOver(task, effectiveSaid, extraAttachments);
    }
    const nextRuntime = options?.runtime?.trim();
    const changesRuntime = Boolean(nextRuntime && nextRuntime !== task.runtime);
    if (changesRuntime && !idle) throw new UserError(t('task.assignment.changeWhileRunning'));
    if (!effectiveSaid && !idle) throw new UserError(t('task.instructionEmpty'));

    if (!idle) {
      if (modelUpdate.model !== undefined || modelUpdate.thinking !== undefined) {
        ledger.tasks.update(id, modelUpdate);
      }
      // Cutting in would throw away what every agent is doing, so it waits until they are done.
      if (mode === 'queue' || this.running.get(id)?.control.together) {
        this.schedule.queue(id, effectiveSaid, extraAttachments);
        return ledger.tasks.get(id)!;
      }
      const entry = this.running.get(id);
      if (!entry) throw new UserError(t('task.cannotRunAgain'));
      entry.control.inbox.interrupt(effectiveSaid, extraAttachments);
      entry.control.phase?.abort();
      return ledger.tasks.get(id)!;
    }

    const runtime = this.usableRuntime(changesRuntime ? nextRuntime! : task.runtime);
    if (!task.canRunAgain)
      throw new UserError(
        t(task.workspaceState === 'cleaned' ? 'task.cleanedCannotRunAgain' : 'task.cannotRunAgain'),
      );

    const now = Date.now();
    this.cancelDirectNext(id);
    // Another runtime cannot read this one's session, so it always starts a new one.
    const freshSession = options?.freshSession === true || changesRuntime;
    if (changesRuntime) {
      const saved = readWorkerConfig(ledger, runtime.name);
      task = ledger.tasks.changeRuntime(
        id,
        {
          runtime: runtime.name,
          ...(saved.model ? { model: saved.model } : {}),
          ...(saved.thinking ? { thinking: saved.thinking } : {}),
        },
        now,
      );
    }
    const turnPrompt =
      effectiveSaid ||
      (options?.freshSession && task.sessionResumeFailed
        ? t('task.step.continueFreshSession')
        : (assignmentAt(task)?.current.instruction ?? task.goal));
    const willStartFresh = freshSession || !task.sessionId || !effectiveSaid;
    ledger.needsYou.remove(reviewItemId(id), now);
    if (ledger.tasks.unfinishedTogether(id).length > 0)
      return this.restartTogether(task, effectiveSaid, extraAttachments);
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
   * Add agents to the end of a task that already exists (PRODUCT 3.2). While it works they wait
   * their turn; once it is finished the first one starts right away. `pauseBefore` lets the user see
   * what is there before the first added agent starts.
   */
  assign(
    id: string,
    parts: readonly TaskAssignment[],
    options: { pauseBefore?: boolean } = {},
  ): TaskRecord {
    const { ledger } = this.options;
    const task = ledger.tasks.get(id);
    if (!task) throw new UserError(t('task.notFound'));
    const added = this.checkAdded(task, parts);
    const entry = this.running.get(id);
    // Only a push is going on: no turn is left that would hand over once it ends.
    if (entry?.control.pushing) throw new UserError(t('task.assignment.addWhilePushing'));
    const finished =
      !entry &&
      (task.status === 'done' ||
        (task.status === 'waiting' && task.closure?.stage === 'pending-next'));
    // Stopped or failed halfway: the part it is on has to be finished first, by this agent or another.
    if (!entry && !finished) throw new UserError(t('task.assignment.addUnfinished'));
    if (finished && !task.canRunAgain)
      throw new UserError(
        t(task.workspaceState === 'cleaned' ? 'task.cleanedCannotRunAgain' : 'task.cannotRunAgain'),
      );
    const waitsAlready = awaitsHandover(task);
    if (finished && !waitsAlready) this.cancelDirectNext(id);
    return ledger.atomic(() => {
      ledger.tasks.addAssignments(id, added, options);
      const current = this.addIntent(task, added);
      if (!finished || waitsAlready) return current;
      if (options.pauseBefore) return this.waitForHandover(id);
      return this.handOver(current, '');
    });
  }

  /**
   * Launch a read-only cross-harness acceptance verification pass by a second worker runtime
   * (SoduWork pattern): audits diffs, objective QFS checks (`stale_after_edits`), and acceptance
   * criteria in an isolated snapshot copy whenever supported so the implementer's workspace stays
   * untouched.
   */
  startCrossReview(id: string, reviewerRuntime: string): TaskRecord {
    const { ledger } = this.options;
    const task = ledger.tasks.get(id);
    if (!task) throw new UserError(t('task.notFound'));
    const trimmed = reviewerRuntime.trim();
    if (!trimmed || trimmed === task.runtime) {
      throw new UserError(t('task.crossReview.sameRuntime'));
    }
    this.usableRuntime(trimmed);
    if (this.running.has(id) || awaitsHandover(task)) {
      throw new UserError(t('task.closure.notPending'));
    }
    const canIsolateCopy =
      !isMultiRepo(task) && !(task.workspace !== undefined && this.worksInPlace(task));
    const reviewPart: TaskAssignment = {
      title: t('task.crossReview.title'),
      instruction: buildCrossReviewInstruction(task.goal),
      runtime: trimmed,
      ...(canIsolateCopy ? { isolation: 'copy' } : {}),
    };
    const now = Date.now();
    const auditId = ledger.audit.record(
      {
        taskId: id,
        actor: 'user',
        tool: 'task.cross_review',
        effect: 'read-only',
        what: t('task.crossReview.auditWhat', { runtime: trimmed, title: task.title }),
        target: task.repoName ?? task.title,
        decision: 'allowed',
        decidedBy: 'user',
      },
      now,
    );
    try {
      const updated = this.assign(id, [reviewPart]);
      ledger.audit.settle(auditId, 'done', undefined, Date.now());
      return updated;
    } catch (err) {
      ledger.audit.settle(
        auditId,
        'failed',
        err instanceof Error ? err.message : String(err),
        Date.now(),
      );
      throw err;
    }
  }

  /** The parts with the models they will use. Throws when the task cannot take them. */
  private checkAdded(task: TaskRecord, parts: readonly TaskAssignment[]): TaskAssignment[] {
    if (parts.length === 0) throw new UserError(t('task.badInput'));
    if ((task.assignments?.length ?? 1) + parts.length > ASSIGNMENTS_MAX)
      throw new UserError(t('task.assignment.tooMany', { max: ASSIGNMENTS_MAX }));
    const added = this.resolveAssignments(parts, task.workspace);
    if (
      added.some((part) => part.together) &&
      (isMultiRepo(task) || (task.workspace !== undefined && this.worksInPlace(task)))
    )
      throw new UserError(t('task.assignment.togetherNeedsCopy'));
    if (
      added.some((part) => !part.together && part.isolation === 'copy') &&
      (isMultiRepo(task) || (task.workspace !== undefined && this.worksInPlace(task)))
    )
      throw new UserError(t('task.assignment.copyNeedsCopy'));
    return added;
  }

  /**
   * The tool with which a working agent brings in others, for one turn. Undefined when there is no
   * other agent to bring in or no room for one.
   */
  private handOverTool(options: {
    taskId: string;
    runtime: string;
    turnNum: number;
    watched: boolean;
    signal: AbortSignal;
    control: TurnControl;
    onAsk: (what: string) => void;
    onAskEnd: () => void;
  }): HandOver | undefined {
    const { gate, ledger } = this.options;
    const { taskId, runtime, control } = options;
    const runtimes = Object.values(this.options.runtimes)
      .filter((one) => one.unavailable?.() === undefined)
      .map((one) => one.name);
    if (!runtimes.some((name) => name !== runtime)) return undefined;
    if ((ledger.tasks.get(taskId)!.assignments?.length ?? 1) >= ASSIGNMENTS_MAX) return undefined;
    return handOverTool({
      gate,
      runtime,
      runtimes,
      watched: options.watched,
      signal: options.signal,
      task: () => ledger.tasks.get(taskId)!,
      worksInPlace: (task) => this.worksInPlace(task),
      check: (task, parts) => this.checkAdded(task, parts),
      add: (parts, byUser) => {
        ledger.atomic(() => {
          const task = ledger.tasks.get(taskId)!;
          const added = this.checkAdded(task, parts);
          ledger.tasks.addAssignments(taskId, added, { next: control.broughtIn ?? 0 });
          // An agent wrote these words. They count as asked for only once the user has seen them.
          if (byUser) this.addIntent(task, added);
          ledger.tasks.step(taskId, {
            kind: 'tool',
            title: t('task.handOver.step', {
              agents: added
                .map((part) => `${part.runtime} ${part.title}`)
                .join(t('handoff.listSeparator')),
            }),
            status: 'done',
            turn: options.turnNum,
          });
        });
        control.broughtIn = (control.broughtIn ?? 0) + parts.length;
      },
      onAsk: options.onAsk,
      onAskEnd: options.onAskEnd,
    });
  }

  /** What the user agreed to, so the approval model knows these agents are asked for. */
  private addIntent(task: TaskRecord, added: readonly TaskAssignment[]): TaskRecord {
    return this.options.ledger.tasks.update(task.id, {
      intent: [
        task.intent ?? [task.title, task.goal].join('\n'),
        added.map((part) => `${part.runtime}：${part.title}。${part.instruction}`).join('\n'),
      ].join('\n\n'),
    });
  }

  /** True when a task changes the user's own folder, so nothing brings the earlier files back. */
  worksInPlace(task: TaskRecord): boolean {
    if (isMultiRepo(task))
      return task.repos.some((repo) => repo.access === 'write' && !repo.baseCommit);
    return (
      !task.repositoryPath &&
      (!task.workspace ||
        resolve(task.workspace) !== resolve(join(this.options.workspaces, task.id)))
    );
  }

  /** Let the user look at what one agent did before the next one starts. */
  private waitForHandover(id: string, changes: TaskChange = {}): TaskRecord {
    const { tasks } = this.options.ledger;
    const part = assignmentAt(tasks.get(id)!)!;
    const closure: TaskClosure = {
      stage: 'pending-next',
      headline: t('task.assignment.ready', {
        title: part.stage.map((one) => one.title).join(t('handoff.listSeparator')),
      }),
      nextActions: [],
      reviewItemId: reviewItemId(id),
      updatedAt: new Date().toISOString(),
    };
    const waiting = tasks.update(id, { ...changes, status: 'waiting', currentStep: null, closure });
    this.upsertReviewItem(waiting, closure);
    return waiting;
  }

  /**
   * One new turn for each of the agents that work at the same time and is not done. `skip` already
   * has one. Returns the last turn's number, or undefined when one agent works alone.
   */
  private startTogether(
    id: string,
    options: { said?: string; skip?: number; resumed?: boolean; metas?: ChatAttachment[] } = {},
  ): number | undefined {
    const { tasks } = this.options.ledger;
    let last: number | undefined;
    for (const part of tasks.unfinishedTogether(id)) {
      if (part.idx === options.skip) continue;
      last = tasks.startTurn(id, options.said || part.instruction, {
        part: part.idx,
        ...(options.resumed ? { resumed: true } : {}),
        ...(options.metas ? { attachments: options.metas } : {}),
      }).num;
    }
    return last;
  }

  /** Run the agents that work at the same time again, leaving alone those that are done. */
  private restartTogether(
    task: TaskRecord,
    said = '',
    attachments?: TaskAttachmentInput[],
    resumed = false,
  ): TaskRecord {
    const { ledger } = this.options;
    const now = Date.now();
    const metas = attachmentMetas(attachments);
    const { turnNum, started } = ledger.atomic(() => {
      const turnNum = this.startTogether(task.id, {
        said,
        resumed,
        ...(metas ? { metas } : {}),
      })!;
      if (said) this.recordInstruction(task.id, task, said, turnNum, now);
      const started = ledger.tasks.update(
        task.id,
        {
          status: 'queued',
          currentStep: null,
          error: null,
          startedAt: now,
          sessionResumeFailed: false,
          closure: null,
        },
        now,
      );
      return { turnNum, started };
    });
    const runtime = this.usableRuntime(task.runtime);
    this.launch(started, runtime, true, undefined, true, turnNum, undefined, attachments);
    return started;
  }

  /** Start the next agent on a task, in the same workspace, with what the user added if anything. */
  private handOver(
    task: TaskRecord,
    said: string,
    attachments?: TaskAttachmentInput[],
  ): TaskRecord {
    const { ledger } = this.options;
    const next = assignmentAt(task)?.next;
    if (!next) throw new UserError(t('task.assignment.notWaiting'));
    for (const part of next) this.usableRuntime(part.runtime);
    const runtime = this.usableRuntime(next.at(-1)!.runtime);
    if (!task.canRunAgain)
      throw new UserError(
        t(task.workspaceState === 'cleaned' ? 'task.cleanedCannotRunAgain' : 'task.cannotRunAgain'),
      );
    const now = Date.now();
    ledger.needsYou.remove(reviewItemId(task.id), now);
    const { turnNum } = this.startAssignment(task.id, said, attachments);
    const started = ledger.tasks.update(
      task.id,
      {
        status: 'queued',
        currentStep: null,
        error: null,
        startedAt: now,
        closure: null,
      },
      now,
    );
    this.launch(started, runtime, true, undefined, true, turnNum, undefined, attachments);
    return started;
  }

  /**
   * Record that the next agent takes over: the task's part, runtime and model, and the first turn of
   * that part. All in one transaction, so a crash leaves the task on one part or the other.
   */
  private startAssignment(
    id: string,
    said = '',
    attachments?: TaskAttachmentInput[],
  ): { task: TaskRecord; turnNum: number } {
    const { ledger } = this.options;
    const metas = attachmentMetas(attachments);
    return ledger.atomic(() => {
      const task = ledger.tasks.startNextAssignment(id);
      if (!task) throw new UserError(t('task.assignment.notWaiting'));
      const turnNum =
        this.startTogether(id, { said, ...(metas ? { metas } : {}) }) ??
        ledger.tasks.startTurn(id, said || assignmentAt(task)!.current.instruction, {
          ...(metas ? { attachments: metas } : {}),
        }).num;
      if (said) this.recordInstruction(id, task, said, turnNum, Date.now(), true);
      return { task, turnNum };
    });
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
    if ((task.status !== 'stopped' && !isCrashInterruptedTask(task)) || this.running.has(id)) {
      throw new UserError(t('task.resume.notStopped'));
    }
    if (ledger.tasks.unfinishedTogether(id).length > 0 && existsSync(task.workspace ?? ''))
      return this.restartTogether(task, '', undefined, true);
    // Stopped while it waited to be handed over: the agent it stopped after had already finished,
    // so going on means the next one.
    if (assignmentAt(task)?.next && existsSync(task.workspace ?? '')) {
      const last = ledger.tasks.turns(id).at(-1);
      if (last?.finishedAt && !last.stopped) return this.handOver(task, '');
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
    const item = this.schedule.take(id, queueId);
    if (!item) throw new UserError(t('task.queuedNotFound'));
    return this.instruct(
      id,
      item.text,
      'interrupt',
      item.attachments ? { attachments: item.attachments } : undefined,
    );
  }

  /** Cancel one queued instruction before it runs. */
  cancelQueued(id: string, queueId: string): TaskRecord {
    const { ledger } = this.options;
    const task = ledger.tasks.get(id);
    if (!task) throw new UserError(t('task.notFound'));
    if (!this.schedule.cancel(id, queueId)) throw new UserError(t('task.queuedNotFound'));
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
    if (awaitsHandover(task)) throw new UserError(t('task.assignment.pushWhileWaiting'));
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
    const control: TurnControl = { phase, inbox: this.schedule.open(id), pushing: true };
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
          const pending = control.inbox.next();
          if (pending) {
            try {
              this.instruct(
                id,
                pending.text,
                pending.interrupting ? 'interrupt' : 'queue',
                pending.attachments ? { attachments: pending.attachments } : undefined,
              );
              const nextEntry = this.running.get(id);
              if (nextEntry) control.inbox.moveInterruptsTo(nextEntry.control.inbox);
              resumedByFollowUp = true;
            } catch (err) {
              console.error(redact(err instanceof Error ? err.message : String(err)));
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
        ledger.tasks.dropPendingAssignments(id);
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
        ledger.tasks.dropPendingAssignments(id);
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
        ledger.tasks.dropPendingAssignments(id);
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

    if (request.kind === 'cross-review') {
      const reviewerRuntime = request.runtime?.trim();
      if (!reviewerRuntime) throw new UserError(t('task.closure.badRequest'));
      return this.startCrossReview(id, reviewerRuntime);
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
          reversible: !primary.crossesBoundary && !this.worksInPlace(task),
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
    handover = false,
  ): void {
    const { ledger } = this.options;
    ledger.atomic(() => {
      ledger.tasks.step(
        id,
        {
          externalId: `${handover ? 'handover' : 'instruction'}:${now}:${turnNum}`,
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

  /** Collect and persist daemon-observed commit facts for one finished assignment (best-effort). */
  private async recordCommitFacts(params: {
    taskId: string;
    assignmentIdx: number;
    part: Pick<TaskAssignment, 'runtime' | 'title' | 'model' | 'isolation' | 'together'>;
    isolation: 'shared' | 'copy';
    workspace: Workspace;
    before?: TurnWorkspaceSnapshot;
    turnNums: ReadonlySet<number>;
    research?: ResearchTracker;
    keptCopyChanges?: KeptChanges;
    durationMs?: number;
    inPlace: boolean;
  }): Promise<void> {
    try {
      const { tasks } = this.options.ledger;
      const priorFailedCheckKeys = new Set<string>();
      for (const rec of tasks.commitFacts(params.taskId)) {
        if (rec.assignmentIdx >= params.assignmentIdx) continue;
        const parsed = parseCommitFacts(rec);
        for (const ch of parsed?.execution.checks ?? []) {
          if (ch.status === 'failed') priorFailedCheckKeys.add(ch.key);
        }
      }
      const steps = tasks
        .steps(params.taskId)
        .filter((st) => st.turn !== undefined && params.turnNums.has(st.turn));
      const { record } = await collectCommitFacts({
        assignmentIdx: params.assignmentIdx,
        part: params.part,
        isolation: params.isolation,
        workspace: params.workspace,
        ...(params.before ? { before: params.before } : {}),
        steps,
        priorFailedCheckKeys,
        ...(params.research?.snapshot() ? { research: params.research.snapshot()! } : {}),
        ...(params.keptCopyChanges ? { keptCopyChanges: params.keptCopyChanges } : {}),
        ...(params.durationMs !== undefined ? { durationMs: params.durationMs } : {}),
        inPlace: params.inPlace,
      });
      tasks.saveCommitFact(params.taskId, record);
    } catch {
      // Best effort: commit fact capture must never break task completion.
    }
  }

  /** Execute one worker runtime turn inside a `worker.turn` trace span (with optional Level 2 payload & Level 3 wire log). */
  private async runTracedWorkerTurn(
    runtime: WorkerRuntime,
    builtTurn: WorkerTurn,
    info: {
      taskId: string;
      turnNum: number;
      assignmentIdx?: number;
      isolation?: 'shared' | 'copy';
      span?: ActiveSpan;
    },
  ): Promise<Awaited<ReturnType<WorkerRuntime['run']>>> {
    const trace = this.options.trace;
    const span =
      info.span ??
      trace?.startSpan({
        kind: 'worker.turn',
        name: runtime.name,
        refs: {
          taskId: info.taskId,
          turnNum: info.turnNum,
          ...(info.assignmentIdx !== undefined ? { assignmentIdx: info.assignmentIdx } : {}),
        },
        meta: {
          runtime: runtime.name,
          ...(info.isolation ? { isolation: info.isolation } : {}),
        },
      });
    if (!span) {
      return runtime.run(builtTurn);
    }

    const startAt = span.startAt;
    const wireLogger = trace?.openWireLog(info.taskId, info.turnNum, runtime.name);
    if (wireLogger) span.setWireRef(wireLogger.relPath);

    let ttftMs: number | undefined;
    let effectiveModel: string | undefined = builtTurn.model;
    let effectiveThinking: string | undefined = builtTurn.thinking;
    let returnedSessionId: string | undefined;
    let sessionState: 'resumed' | 'fresh' | undefined;
    let nativeApprovalCount = 0;
    let usageReported = false;
    let usageAcc: TraceUsage | undefined;
    const stepStatusById = new Map<string, { category: string; status: string }>();
    const diag: {
      startupMs?: number;
      modeDegraded?: string;
      failureCategory?: string;
      stderrTail?: string;
    } = {};

    const markFirstActivity = () => {
      if (ttftMs === undefined) ttftMs = Math.max(0, Date.now() - startAt);
    };

    const wrappedTurn: WorkerTurn = {
      ...builtTurn,
      onSessionId: (sid) => {
        returnedSessionId = sid;
        builtTurn.onSessionId?.(sid);
      },
      onSessionState: (state) => {
        sessionState = state;
        builtTurn.onSessionState?.(state);
      },
      onRuntimeMeta: (meta) => {
        if (meta.model) effectiveModel = meta.model;
        if (meta.thinking) effectiveThinking = meta.thinking;
        builtTurn.onRuntimeMeta?.(meta);
      },
      onDelta: (delta) => {
        markFirstActivity();
        builtTurn.onDelta?.(delta);
      },
      step: (step) => {
        markFirstActivity();
        stepStatusById.set(step.id, {
          category: step.category ?? step.kind ?? 'step',
          status: step.status,
        });
        builtTurn.step(step);
      },
      ask: async (action) => {
        if (action.nativeApproval) nativeApprovalCount += 1;
        return builtTurn.ask(action);
      },
      onUsage: (sample) => {
        const input = Math.max(0, sample.input || 0);
        const output = Math.max(0, sample.output || 0);
        const cacheRead = Math.max(0, sample.cacheRead ?? 0);
        const cacheWrite = Math.max(0, sample.cacheWrite ?? 0);
        const sum = input + output + cacheRead + cacheWrite;
        const total = sum > 0 ? sum : Math.max(0, sample.total ?? 0);
        if (total > 0) {
          usageReported = true;
          usageAcc = usageAcc
            ? {
                input: usageAcc.input + input,
                output: usageAcc.output + output,
                cacheRead: usageAcc.cacheRead + cacheRead,
                cacheWrite: usageAcc.cacheWrite + cacheWrite,
                total: usageAcc.total + total,
                calls: (usageAcc.calls ?? 0) + (sample.calls ?? 1),
              }
            : { input, output, cacheRead, cacheWrite, total, calls: sample.calls ?? 1 };
        }
        builtTurn.onUsage?.(sample);
      },
      onDiagnostics: (next) => {
        if (next.startupMs !== undefined) diag.startupMs = next.startupMs;
        if (next.modeDegraded) diag.modeDegraded = next.modeDegraded;
        if (next.failureCategory) diag.failureCategory = next.failureCategory;
        if (next.stderrTail) diag.stderrTail = next.stderrTail;
        builtTurn.onDiagnostics?.(next);
      },
      ...(wireLogger
        ? {
            onWireFrame: (frame) => {
              wireLogger.record(frame);
            },
          }
        : {}),
    };

    const buildSummaryMeta = (stopReason?: string): Record<string, unknown> => {
      const stepCounts: Record<string, number> = {};
      let failedSteps = 0;
      for (const entry of stepStatusById.values()) {
        stepCounts[entry.category] = (stepCounts[entry.category] ?? 0) + 1;
        if (entry.status === 'failed') failedSteps += 1;
      }
      return {
        runtime: runtime.name,
        ...(info.isolation ? { isolation: info.isolation } : {}),
        ...(builtTurn.model ? { requestedModel: builtTurn.model } : {}),
        ...(effectiveModel ? { model: effectiveModel } : {}),
        ...(builtTurn.thinking ? { requestedThinking: builtTurn.thinking } : {}),
        ...(effectiveThinking ? { thinking: effectiveThinking } : {}),
        ...(builtTurn.workerApprovalMode
          ? { workerApprovalMode: builtTurn.workerApprovalMode }
          : {}),
        ...(builtTurn.readOnly ? { readOnly: true } : {}),
        ...(builtTurn.sessionId ? { requestedSessionId: builtTurn.sessionId } : {}),
        ...(returnedSessionId ? { returnedSessionId } : {}),
        ...(sessionState ? { sessionState } : {}),
        briefChars: builtTurn.prompt.length,
        ...(builtTurn.followUpPrompt ? { followUpChars: builtTurn.followUpPrompt.length } : {}),
        hasQfs: Boolean(builtTurn.brief?.currentStateYaml || builtTurn.brief?.contextIndexMd),
        ...(ttftMs !== undefined ? { ttftMs } : {}),
        ...(diag.startupMs !== undefined ? { startupMs: diag.startupMs } : {}),
        ...(stopReason ? { stopReason } : {}),
        stepCount: stepStatusById.size,
        ...(Object.keys(stepCounts).length > 0 ? { stepCounts } : {}),
        ...(failedSteps > 0 ? { failedSteps } : {}),
        ...(nativeApprovalCount > 0 ? { nativeApprovalCount } : {}),
        usageReported,
        ...(diag.modeDegraded ? { modeDegraded: diag.modeDegraded } : {}),
        ...(diag.failureCategory ? { failureCategory: diag.failureCategory } : {}),
      };
    };

    try {
      const result = await span.run(() => runtime.run(wrappedTurn));
      span.end({
        status:
          result.stopReason === 'cancelled'
            ? 'aborted'
            : result.stopReason === 'refusal'
              ? 'denied'
              : 'ok',
        ...(usageAcc ? { usage: usageAcc } : {}),
        meta: buildSummaryMeta(result.stopReason),
        payload: {
          prompt: builtTurn.prompt,
          ...(builtTurn.followUpPrompt ? { followUpPrompt: builtTurn.followUpPrompt } : {}),
          ...(builtTurn.brief?.currentStateYaml
            ? { qfsStateYaml: builtTurn.brief.currentStateYaml }
            : {}),
          reply: result.text,
          ...(diag.stderrTail ? { stderrTail: diag.stderrTail } : {}),
        },
      });
      return result;
    } catch (err) {
      const aborted = builtTurn.signal.aborted;
      span.end({
        status: aborted ? 'aborted' : 'error',
        ...(usageAcc ? { usage: usageAcc } : {}),
        meta: buildSummaryMeta(),
        payload: {
          prompt: builtTurn.prompt,
          ...(builtTurn.followUpPrompt ? { followUpPrompt: builtTurn.followUpPrompt } : {}),
          ...(builtTurn.brief?.currentStateYaml
            ? { qfsStateYaml: builtTurn.brief.currentStateYaml }
            : {}),
          ...(diag.stderrTail ? { stderrTail: diag.stderrTail } : {}),
        },
        error: err,
      });
      throw err;
    } finally {
      wireLogger?.close();
    }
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
    mount?: TaskInput['mount'],
    references?: TaskReferenceInput[],
    skillIds?: string[],
  ): void {
    const stop = new AbortController();
    const control: TurnControl = {
      inbox: this.schedule.open(task.id),
      together: this.options.ledger.tasks.unfinishedTogether(task.id).length > 0,
    };
    const entry = { stop, control } as {
      stop: AbortController;
      control: TurnControl;
      done: Promise<void>;
    };
    const releaseRunning = () => {
      if (this.running.get(task.id) === entry) this.running.delete(task.id);
    };
    const trace = this.options.trace;
    const lifecycleSpan = trace?.startSpan({
      kind: 'task.lifecycle',
      name: runtime.name,
      traceId: trace.taskTraceId(task.id),
      refs: { taskId: task.id, turnNum: initialTurnNum },
      meta: {
        runtime: runtime.name,
        watched,
        again,
        ...(task.repoName ? { repoName: task.repoName } : {}),
        ...(task.assignments ? { assignmentCount: task.assignments.length } : {}),
      },
    });
    const runTask = () =>
      this.run(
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
      );
    entry.done = (lifecycleSpan ? lifecycleSpan.run(runTask) : runTask()).finally(() => {
      const latest = this.options.ledger.tasks.get(task.id);
      lifecycleSpan?.end({
        status:
          latest?.status === 'failed' ? 'error' : latest?.status === 'stopped' ? 'aborted' : 'ok',
        meta: {
          ...(latest?.status ? { finalStatus: latest.status } : {}),
          ...(latest?.closure?.stage ? { closureStage: latest.closure.stage } : {}),
          ...(latest?.durationMs !== undefined ? { totalDurationMs: latest.durationMs } : {}),
          ...(latest?.branch ? { branch: latest.branch } : {}),
        },
        ...(latest?.error ? { error: latest.error } : {}),
      });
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
    isolation: 'workspace-sandbox' | 'host';
    writeGuard: 'enforced' | 'detect';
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
        isolation: runtime.isolation ?? 'host',
        writeGuard: runtime.writeGuard ?? 'detect',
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
    const entry = this.running.get(id);
    // Waiting to be handed over: no agent is running, so the stop is only recorded. Its workspace
    // and what the earlier agents wrote stay.
    if (!entry && awaitsHandover(task)) {
      this.options.ledger.needsYou.remove(reviewItemId(id));
      return this.options.ledger.tasks.update(id, {
        status: 'stopped',
        currentStep: null,
        closure: null,
        error: t('task.stopped'),
      });
    }
    entry?.stop.abort();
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
    mount?: TaskInput['mount'],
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

    let releaseSlot = () => {};
    let releaseDirLease = () => {};

    try {
      const prepStart = Date.now();
      const slotStart = Date.now();
      releaseSlot = await this.slotLimiter.acquire({
        signal,
        onWait: () => {
          set({ status: 'running', currentStep: t('task.step.waitingSlot') });
        },
      });
      const slotWaitMs = Math.max(0, Date.now() - slotStart);
      if (signal.aborted) throw new Stopped();
      let repoPrepareMs = 0;
      if (prepare) {
        const repoPrepStart = Date.now();
        set({
          status: 'running',
          currentStep: t('task.step.fetchingRepo'),
          startedAt: turnStartedAt,
        });
        const found = await prepare({ id: task.id, signal });
        repoPrepareMs = Math.max(0, Date.now() - repoPrepStart);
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
      const wsStart = Date.now();
      set({ status: 'running', currentStep: t('task.step.preparing'), startedAt: turnStartedAt });
      const workspace = await this.workspace(task, again, mount);
      const workspacePrepMs = Math.max(0, Date.now() - wsStart);
      const isInPlaceWorkspace =
        !workspace.repos &&
        !workspace.baseCommit &&
        (mount?.mode === 'read-write' ||
          resolve(workspace.path) !== resolve(join(this.options.workspaces, task.id)));
      const inPlaceLeasePaths: string[] = [];
      if (isInPlaceWorkspace) {
        inPlaceLeasePaths.push(workspace.path);
      } else if (workspace.repos) {
        for (const repo of workspace.repos) {
          if (repo.localFolder && repo.access === 'write') {
            inPlaceLeasePaths.push(join(workspace.path, repo.dir));
          }
        }
      }
      let dirLeaseWaitMs = 0;
      if (inPlaceLeasePaths.length > 0) {
        const leaseStart = Date.now();
        releaseDirLease = await this.dirLeases.acquire(inPlaceLeasePaths, {
          signal,
          onWait: () => {
            set({ status: 'running', currentStep: t('task.step.waitingWorkspace') });
          },
        });
        dirLeaseWaitMs = Math.max(0, Date.now() - leaseStart);
        if (signal.aborted) throw new Stopped();
        set({ status: 'running', currentStep: t('task.step.preparing'), startedAt: turnStartedAt });
      }
      await ensureQuokkaGitExcluded(workspace);
      this.options.trace?.recordInstant({
        kind: 'task.prepare',
        name: runtime.name,
        startAt: prepStart,
        durationMs: Math.max(0, Date.now() - prepStart),
        refs: { taskId: task.id, turnNum },
        meta: {
          runtime: runtime.name,
          slotWaitMs,
          ...(repoPrepareMs > 0 ? { repoPrepareMs } : {}),
          workspacePrepMs,
          ...(dirLeaseWaitMs > 0 ? { dirLeaseWaitMs } : {}),
          workspaceKind: workspace.repos ? 'repos' : workspace.baseCommit ? 'git' : 'standalone',
          inPlace: isInPlaceWorkspace,
          ...(workspace.branch ? { branch: workspace.branch } : {}),
          ...(task.repoName ? { repoName: task.repoName } : {}),
        },
      });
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

      /** Turn an instruction into this task's next turn. The loop then runs it. */
      const startPending = async (
        pending: PendingInstruction,
        options: { cutShort?: boolean; summary?: string; partialReply?: string } = {},
      ): Promise<void> => {
        if (options.cutShort) {
          const partial = options.partialReply?.trim();
          const interruptedReply = partial
            ? `${partial}\n\n---\n${t('task.turnInterruptedPartialNote')}`
            : t('task.turnInterruptedReply');
          tasks.finishTurn(task.id, turnNum, interruptedReply);
        }
        const latest = tasks.get(task.id)!;
        const next = tasks.startTurn(task.id, pending.text || latest.goal, {
          ...(pending.interrupting ? { interruptedPrev: true } : {}),
          sessionFresh: !latest.sessionId || !pending.text,
          ...(pending.attachmentMetas ? { attachments: pending.attachmentMetas } : {}),
        });
        turnNum = next.num;
        followUpPrompt = pending.text;
        await applyTurnAttachments(pending.attachments);
        if (pending.text) this.recordInstruction(task.id, latest, pending.text, turnNum);
        set({
          ...(options.summary !== undefined ? { summary: options.summary } : {}),
          durationMs: accumulateDuration(),
        });
      };

      let restarted = false;
      let restartStep = t('task.step.newInstruction');

      /**
       * The user has nothing more to say to this agent, so the next one takes over, unless the user
       * asked to see this result first. Undefined when no agent is left.
       */
      const takeNextAssignment = (
        replyText: string,
        resultSummary: TaskResultSummary | undefined,
        said?: PendingInstruction,
      ): 'started' | 'waits' | undefined => {
        const part = assignmentAt(tasks.get(task.id)!);
        if (!part?.next) return undefined;
        const changes = {
          summary: replyText,
          durationMs: accumulateDuration(),
          ...(workspace.branch ? { branch: workspace.branch } : {}),
        };
        if (part.stage.some((one) => one.pauseAfter)) {
          this.options.trace?.recordInstant({
            kind: 'task.handoff',
            name: `${runtime.name}->pause`,
            refs: { taskId: task.id, turnNum, assignmentIdx: part.idx },
            meta: {
              fromIdx: part.idx,
              fromRuntime: runtime.name,
              nextRuntimes: part.next.map((n) => n.runtime),
              pauseAfter: true,
            },
          });
          const waiting = this.waitForHandover(task.id, {
            ...changes,
            resultSummary: resultSummary ?? null,
          });
          releaseRunning();
          this.settleTaskEnded(waiting);
          return 'waits';
        }
        set(changes);
        const prevRuntime = runtime.name;
        const started = this.startAssignment(task.id, said?.text, said?.attachments);
        this.options.trace?.recordInstant({
          kind: 'task.handoff',
          name: `${prevRuntime}->${started.task.runtime}`,
          refs: { taskId: task.id, turnNum: started.turnNum, assignmentIdx: part.idx },
          meta: {
            fromIdx: part.idx,
            fromRuntime: prevRuntime,
            toRuntime: started.task.runtime,
            nextRuntimes: part.next.map((n) => n.runtime),
            pauseAfter: false,
            withUserNote: Boolean(said?.text),
          },
        });
        control.broughtIn = 0;
        turnNum = started.turnNum;
        followUpPrompt = undefined;
        runtime = this.usableRuntime(started.task.runtime);
        restartStep = t('task.assignment.handingOver', { runtime: runtimeNames(part.next) });
        return 'started';
      };

      /**
       * Carry on with what the user said while work was going on. It goes to the agent that was
       * working. What was said to several working at the same time goes to the one after them, which
       * builds on all of their work, unless the user looks at it first.
       */
      const follow = async (
        pending: PendingInstruction,
        replyText: string,
        wasTogether: boolean,
      ): Promise<void> => {
        const part = assignmentAt(tasks.get(task.id)!);
        if (wasTogether && part?.next && !part.stage.some((one) => one.pauseAfter)) {
          await applyTurnAttachments(pending.attachments);
          takeNextAssignment(replyText, undefined, pending);
        } else await startPending(pending, { summary: replyText });
      };

      /**
       * The work going on is done and recorded: what comes next? True when there is more to run;
       * false once the task has settled or waits for the user.
       */
      const settleOrGoOn = async (
        replyText: string,
        normalizedTurnText: string,
        wasTogether: boolean,
        submittedReceipt?: SubmittedTurnReceipt,
      ): Promise<boolean> => {
        // More to do: an interrupt first, then what the user queued while this turn was running.
        if (signal.aborted) throw new Stopped();
        const afterTurn = control.inbox.next();
        if (afterTurn) {
          await follow(afterTurn, replyText, wasTogether);
          return true;
        }

        let resultSummary = await this.collectResultSummary(
          workspace,
          research,
          replyText,
          isInPlaceWorkspace,
          task.id,
        );
        if (submittedReceipt && !wasTogether) {
          if (resultSummary) {
            const existingPaths = new Set(resultSummary.outputs ?? []);
            const mergedOutputs = [...(resultSummary.outputs ?? [])];
            for (const artifact of submittedReceipt.verifiedArtifacts) {
              if (mergedOutputs.length >= TASK_SUMMARY_MAX_OUTPUTS) break;
              if (!existingPaths.has(artifact)) {
                existingPaths.add(artifact);
                mergedOutputs.push(artifact);
              }
            }
            resultSummary = {
              ...resultSummary,
              conclusion: submittedReceipt.summary,
              ...(mergedOutputs.length > 0 ? { outputs: mergedOutputs } : {}),
            };
          } else {
            const outputs = submittedReceipt.verifiedArtifacts.slice(0, TASK_SUMMARY_MAX_OUTPUTS);
            resultSummary = validateTaskResultSummary({
              conclusion: submittedReceipt.summary,
              ...(outputs.length > 0 ? { outputs } : {}),
            });
          }
        }
        if (wasTogether && resultSummary)
          resultSummary.conclusion = t('task.together.done', {
            runtimes: runtimeNames(assignmentAt(tasks.get(task.id)!)!.stage),
          });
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
        const afterSummary = control.inbox.next();
        if (afterSummary) {
          await follow(afterSummary, replyText, wasTogether);
          return true;
        }

        // What is left to deliver is judged only after the last agent. Nothing may be awaited here
        // either, for the same reason as below.
        const moved = takeNextAssignment(replyText, resultSummary);
        if (moved === 'waits') return false;
        if (moved === 'started') return true;

        const latestBeforeEval = tasks.get(task.id) ?? task;
        const currentTurnPrompt = followUpPrompt?.trim() || latestBeforeEval.goal;
        const verificationFacts = extractTurnVerificationFacts(tasks.steps(task.id), turnNum);
        const evaluated = await evaluateTaskClosure({
          taskId: task.id,
          title: latestBeforeEval.title,
          goal: latestBeforeEval.goal,
          turnPrompt: currentTurnPrompt,
          turnNum,
          replyText: normalizedTurnText || replyText,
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
          verificationFacts,
          ...(submittedReceipt ? { submittedReceipt } : {}),
          ...(this.options.enabledCapabilities
            ? { enabledCapabilities: this.options.enabledCapabilities() }
            : {}),
          ...(this.options.judgeClosure ? { judgeClosure: this.options.judgeClosure } : {}),
        });
        if (evaluated.actualBranch) {
          workspace.branch = evaluated.actualBranch;
        }

        // Synchronous critical section: drain any interrupt or queued instruction that arrived
        // during closure evaluation before marking the task settled and releasing `running`. Nothing
        // may be awaited between an empty inbox and settling, or an instruction could be left behind.
        if (signal.aborted) throw new Stopped();
        const beforeSettling = control.inbox.next();
        if (beforeSettling) {
          await follow(beforeSettling, replyText, wasTogether);
          return true;
        }
        // An agent may have been added while that was judged.
        const movedLate = takeNextAssignment(replyText, resultSummary);
        if (movedLate === 'waits') return false;
        if (movedLate === 'started') return true;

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
          return false;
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
        return false;
      };

      // Track pre-stage workspace snapshot per assignment index so multi-turn assignments capture
      // full cumulative deltas across all turns of that assignment.
      const assignmentSnapshots = new Map<number, TurnWorkspaceSnapshot>();

      // An interrupt that arrived while preparing the workspace supersedes the initial turn
      // before the worker starts, instead of being cleared when entering the loop.
      const early = control.inbox.nextInterrupt();
      if (early) {
        await startPending(early, { cutShort: true });
        restarted = true;
      }

      for (; ; restarted = true) {
        if (signal.aborted) throw new Stopped();
        if (restarted) {
          turnStartedAt = Date.now();
          set({
            status: 'running',
            currentStep: restartStep,
            startedAt: turnStartedAt,
          });
          restartStep = t('task.step.newInstruction');
        }
        control.together = tasks.unfinishedTogether(task.id).length > 0;
        if (control.together) {
          const outcome = await this.runTogether({
            task: tasks.get(task.id)!,
            workspace,
            watched,
            signal,
            control,
            research,
            contextTaskIds: effectiveContextTaskIds,
            stagedContextFiles,
            stagedSkills,
            skillIds: effectiveSkillIds,
          });
          turnNum = outcome.turnNum;
          if (signal.aborted) throw new Stopped();
          control.together = false;
          turnNewImages = [];
          turnNewFiles = [];
          if (outcome.error !== undefined) {
            const failed = set({
              status: 'failed',
              currentStep: null,
              durationMs: accumulateDuration(),
              error: outcome.error,
            });
            releaseRunning();
            this.settleTaskEnded(failed);
            return;
          }
          if (!(await settleOrGoOn(outcome.text, outcome.text, true))) return;
          continue;
        }
        const phase = new AbortController();
        control.phase = phase;
        const phaseSignal = AbortSignal.any([signal, phase.signal]);
        let turnDenial: 'denied' | 'expired' | 'blocked' | undefined;
        const noteDenial = (reason: 'denied' | 'expired' | 'blocked') => {
          turnDenial = reason;
        };
        const asks = {
          onAsk: (what: string) => {
            tasks.update(task.id, {
              status: 'waiting',
              currentStep: t('task.waitingFor', { what }),
            });
          },
          onAskEnd: () => {
            if (tasks.get(task.id)?.status === 'waiting') {
              tasks.update(task.id, { status: 'running', currentStep: t('task.step.working') });
            }
          },
        };
        const handOver = this.handOverTool({
          taskId: task.id,
          runtime: runtime.name,
          turnNum,
          watched,
          signal: phaseSignal,
          control,
          ...asks,
        });
        let turnReportedUsage = false;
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
              source: 'task',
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
        const activeTaskState = tasks.get(task.id)!;
        const activePart = assignmentAt(activeTaskState);
        const activeAssignmentIdx = activePart?.idx ?? 0;
        const singleCopyMode = Boolean(
          activePart && activePart.current.isolation === 'copy' && !activePart.current.together,
        );
        const singleCopyFolder = singleCopyMode
          ? copiesFolder(this.options.workspaces, task.id)
          : undefined;
        let singleCopy: WorkspaceCopy | undefined;
        let keptSingleCopy: KeptChanges | undefined;
        let preStageSnapshot: TurnWorkspaceSnapshot | undefined;
        let runtimeAbortedByInterrupt = false;
        let turn: Awaited<ReturnType<WorkerRuntime['run']>> | undefined;
        let beforeImages: ReturnType<typeof snapshotWorkspaceImages> = new Map();
        let shouldContinueLoop = false;
        let shouldReturn = false;
        let grantedMcp: (WorkerMcpGatewayInfo & { revoke: () => void }) | undefined;

        try {
          if (singleCopyMode) {
            singleCopy = await copyWorkspace(
              workspace,
              join(singleCopyFolder!, String(activeAssignmentIdx + 1)),
            );
          } else {
            if (!assignmentSnapshots.has(activeAssignmentIdx)) {
              assignmentSnapshots.set(
                activeAssignmentIdx,
                await captureTurnSnapshot(workspace, isInPlaceWorkspace),
              );
            }
            preStageSnapshot = assignmentSnapshots.get(activeAssignmentIdx);
          }
          const turnWorkspace: Workspace = singleCopy ?? workspace;
          const priorCompletedTurns = tasks
            .turns(task.id)
            .filter((tr) => tr.num < turnNum && Boolean(tr.reply));
          const willHaveQfs = Boolean(
            existsSync(join(turnWorkspace.path, '.quokka', 'context')) ||
            (activePart && activePart.idx > 0) ||
            (!activePart && priorCompletedTurns.length > 0 && !activeTaskState.sessionId),
          );
          const turnContextTools = createTurnContextTools({
            workspacePath: turnWorkspace.path,
            includeContextTools: willHaveQfs,
          });
          const ownTools = [...(handOver ? [handOver.tool] : []), ...turnContextTools.tools];
          const workerSpan = this.options.trace?.startSpan({
            kind: 'worker.turn',
            name: runtime.name,
            refs: {
              taskId: task.id,
              turnNum,
              ...(activePart ? { assignmentIdx: activePart.idx } : {}),
            },
            meta: {
              runtime: runtime.name,
              isolation: singleCopyMode ? 'copy' : 'shared',
            },
          });
          grantedMcp = this.options.mcpGateway?.grantTask({
            taskId: task.id,
            runtime: runtime.name,
            watched,
            signal: phaseSignal,
            ...asks,
            ...(ownTools.length > 0 ? { own: ownTools } : {}),
            onDeny: noteDenial,
            ...(workerSpan
              ? { traceId: workerSpan.traceId, parentSpanId: workerSpan.spanId, turnNum }
              : {}),
          });
          beforeImages = snapshotWorkspaceImages(turnWorkspace.path);
          const builtTurn = await this.turn(
            task.id,
            runtime,
            turnWorkspace,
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
            noteDenial,
            recordTurnUsage,
            undefined,
            singleCopyMode,
          );
          turnNewImages = [];
          turnNewFiles = [];
          if (signal.aborted) {
            workerSpan?.end({ status: 'aborted' });
            grantedMcp?.revoke();
            throw new Stopped();
          }
          const beforeRun = phase.signal.aborted ? control.inbox.nextInterrupt() : undefined;
          if (beforeRun) {
            workerSpan?.end({ status: 'aborted', meta: { interruptedBeforeRun: true } });
            control.phase = undefined;
            grantedMcp?.revoke();
            await startPending(beforeRun, { cutShort: true });
            shouldContinueLoop = true;
          } else {
            try {
              turn = await this.runTracedWorkerTurn(runtime, builtTurn, {
                taskId: task.id,
                turnNum,
                ...(activePart ? { assignmentIdx: activePart.idx } : {}),
                isolation: singleCopyMode ? 'copy' : 'shared',
                ...(workerSpan ? { span: workerSpan } : {}),
              });
              if (turn.stopReason !== 'end_turn') handOver?.cancel();
              await handOver?.settled();
            } catch (err) {
              handOver?.cancel();
              if (
                !signal.aborted &&
                !(err instanceof SessionResumeError) &&
                phase.signal.aborted &&
                control.inbox.interrupted
              ) {
                runtimeAbortedByInterrupt = true;
              } else {
                throw err;
              }
            } finally {
              this.clearTaskDrafts(task.id);
              grantedMcp?.revoke();
              research.checkFile({ force: true, workspacePath: turnWorkspace.path });
            }
            if (!turnReportedUsage) {
              try {
                const latestTask = tasks.get(task.id);
                this.options.ledger.usage.record({
                  source: 'task',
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
            const duringRun =
              runtimeAbortedByInterrupt || phase.signal.aborted
                ? control.inbox.nextInterrupt()
                : undefined;
            if (duringRun) {
              const partialReply = extractPartialTurnText(
                turn?.text,
                tasks.steps(task.id),
                turnNum,
                turnWorkspace.path,
              );
              await startPending(duringRun, { cutShort: true, partialReply });
              shouldContinueLoop = true;
            } else {
              const completedTurn = turn!;
              let normalizedTurnText = completedTurn.text
                ? rewriteWorkspaceMarkdownImagePaths(completedTurn.text, turnWorkspace.path)
                : '';
              const collectTurnOutputImages = (): TaskOutputImage[] => {
                if (singleCopy) {
                  return keptSingleCopy
                    ? collectNewWorkspaceImages(workspace.path, new Map()).filter((image) =>
                        [...keptSingleCopy!.moved.values()].includes(image.path),
                      )
                    : [];
                }
                // Deduplicate only against the final conclusion text displayed in the main stream so
                // images mentioned only in intermediate narration (hidden into Execution Steps on settle)
                // are still collected onto the turn.
                const referenced = extractWorkspaceMarkdownImagePaths(normalizedTurnText);
                if (!normalizedTurnText) {
                  const lastTextStep = tasks
                    .steps(task.id)
                    .findLast(
                      (s) => s.turn === turnNum && s.kind === 'text' && Boolean(s.detail?.trim()),
                    );
                  if (lastTextStep?.detail) {
                    const normalized = rewriteWorkspaceMarkdownImagePaths(
                      lastTextStep.detail,
                      workspace.path,
                    );
                    for (const p of extractWorkspaceMarkdownImagePaths(normalized))
                      referenced.add(p);
                  }
                }
                return collectNewWorkspaceImages(workspace.path, beforeImages, referenced);
              };
              // Causal turn outcome: external CLIs may end a turn with `end_turn` and empty output
              // after a permission denial/expiry/block rather than returning `stopReason: 'cancelled'`.
              // Treat an empty turn following a denial as failed so it never reports a false "done".
              // A CLI can also refuse an action itself, which Quokka never hears about; then the only
              // signs are no reply and no work that succeeded, or a last action that failed.
              const endedEmpty =
                completedTurn.stopReason === 'end_turn' &&
                turnDenial === undefined &&
                !normalizedTurnText &&
                endedWithoutResult(tasks.steps(task.id), turnNum);
              if (
                completedTurn.stopReason === 'cancelled' ||
                (turnDenial !== undefined && !normalizedTurnText) ||
                endedEmpty
              ) {
                if (singleCopy && normalizedTurnText) {
                  normalizedTurnText = leaveCopy(normalizedTurnText, singleCopy.path, undefined);
                }
                const error =
                  turnDenial === 'denied'
                    ? t('task.cancelledByDenial')
                    : turnDenial === 'expired'
                      ? t('task.cancelledByExpiry')
                      : turnDenial === 'blocked'
                        ? t('task.cancelledByBlock')
                        : endedEmpty
                          ? t('task.endedWithoutResult')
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
                const cardImages = collectTaskCardImages(
                  workspace.path,
                  normalizedTurnText,
                  outputImages,
                );
                tasks.finishTurn(
                  task.id,
                  turnNum,
                  normalizedTurnText || error,
                  Date.now(),
                  outputImages,
                  cardImages,
                );
                const resultSummary = await this.collectResultSummary(
                  workspace,
                  research,
                  normalizedTurnText,
                  isInPlaceWorkspace,
                  task.id,
                );
                if (signal.aborted) throw new Stopped();
                const interrupt = control.inbox.nextInterrupt();
                if (interrupt) {
                  await startPending(
                    interrupt,
                    normalizedTurnText ? { summary: normalizedTurnText } : {},
                  );
                  shouldContinueLoop = true;
                } else {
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
                  shouldReturn = true;
                }
              } else {
                if (singleCopy) {
                  keptSingleCopy = await keepChanges(
                    workspace,
                    singleCopy,
                    activeAssignmentIdx,
                    runtime.name,
                  );
                  if (signal.aborted) throw new Stopped();
                  const settledCopy = (text: string) =>
                    leaveCopy(text, singleCopy!.path, keptSingleCopy);
                  normalizedTurnText = settledCopy(normalizedTurnText);
                  tasks.rewriteTexts(task.id, turnNum, settledCopy);
                  if (keptSingleCopy) {
                    tasks.step(task.id, {
                      kind: 'tool',
                      title: t(
                        singleCopy.baseTree ? 'task.together.keptPatch' : 'task.together.keptFiles',
                        {
                          count: keptSingleCopy.files,
                          path: keptSingleCopy.path,
                        },
                      ),
                      status: 'done',
                      turn: turnNum,
                    });
                  }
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
                const cardImages = collectTaskCardImages(
                  workspace.path,
                  normalizedTurnText || replyText,
                  turnOutputImages,
                );
                tasks.finishTurn(
                  task.id,
                  turnNum,
                  replyText,
                  Date.now(),
                  turnOutputImages,
                  cardImages,
                );
                if (
                  completedTurn.stopReason === 'refusal' ||
                  completedTurn.stopReason === 'max_turn_requests'
                ) {
                  const resultSummary = await this.collectResultSummary(
                    workspace,
                    research,
                    normalizedTurnText,
                    isInPlaceWorkspace,
                    task.id,
                  );
                  if (signal.aborted) throw new Stopped();
                  const interrupt = control.inbox.nextInterrupt();
                  if (interrupt) {
                    await startPending(interrupt, { summary: normalizedTurnText });
                    shouldContinueLoop = true;
                  } else {
                    const failed = set({
                      status: 'failed',
                      currentStep: null,
                      summary: normalizedTurnText,
                      resultSummary: resultSummary ?? null,
                      durationMs: accumulateDuration(),
                      error: t(
                        completedTurn.stopReason === 'refusal'
                          ? 'task.refused'
                          : 'task.tooManyTurns',
                      ),
                    });
                    releaseRunning();
                    this.settleTaskEnded(failed);
                    shouldReturn = true;
                  }
                } else {
                  const latestAfterTurn = tasks.get(task.id)!;
                  const partForFacts = assignmentAt(latestAfterTurn)?.current ?? {
                    runtime: runtime.name,
                    title: latestAfterTurn.title,
                    ...(latestAfterTurn.model ? { model: latestAfterTurn.model } : {}),
                  };
                  const partTurnNums = new Set(
                    tasks
                      .turns(task.id)
                      .filter(
                        (tr) =>
                          tr.assignment === activeAssignmentIdx ||
                          (!latestAfterTurn.assignments && tr.num <= turnNum),
                      )
                      .map((tr) => tr.num),
                  );
                  partTurnNums.add(turnNum);
                  await this.recordCommitFacts({
                    taskId: task.id,
                    assignmentIdx: activeAssignmentIdx,
                    part: partForFacts,
                    isolation: singleCopy ? 'copy' : 'shared',
                    workspace,
                    ...(preStageSnapshot ? { before: preStageSnapshot } : {}),
                    turnNums: partTurnNums,
                    research,
                    ...(keptSingleCopy ? { keptCopyChanges: keptSingleCopy } : {}),
                    inPlace: isInPlaceWorkspace,
                  });
                  if (
                    !(await settleOrGoOn(
                      replyText,
                      normalizedTurnText,
                      false,
                      turnContextTools.getReceipt(),
                    ))
                  ) {
                    shouldReturn = true;
                  }
                }
              }
            }
          }
        } finally {
          grantedMcp?.revoke();
          if (singleCopy) {
            await removeCopy(workspace, singleCopy.path).catch(() => {});
            if (singleCopyFolder) {
              rmSync(singleCopyFolder, { recursive: true, force: true, maxRetries: 3 });
            }
          }
        }
        if (shouldReturn) return;
        if (shouldContinueLoop) continue;
      }
    } catch (err) {
      control.phase = undefined;
      const durationMs = accumulateDuration();
      let settled: TaskRecord;
      if (
        err instanceof Stopped ||
        (err instanceof Error && err.name === 'AbortError') ||
        signal.aborted
      ) {
        const partialReply = extractPartialTurnText(
          undefined,
          tasks.steps(task.id),
          turnNum,
          tasks.get(task.id)?.workspace,
        );
        tasks.stopTurn(task.id, turnNum, Date.now(), partialReply || undefined);
        // With several agents, an earlier agent's finished turn does not make the task finished.
        const hasPriorDone =
          !tasks.get(task.id)?.assignments && tasks.hasCompletedTurn(task.id, turnNum);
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
    } finally {
      releaseDirLease();
      releaseSlot();
    }
  }

  /**
   * Run the agents that work at the same time, each in its own copy of the workspace, until all of
   * them are done or have failed. One that fails does not cut the others short, and what is done
   * stays done when the rest is tried again.
   */
  private async runTogether(run: {
    task: TaskRecord;
    workspace: Workspace;
    watched: boolean;
    signal: AbortSignal;
    control: TurnControl;
    research: ResearchTracker;
    contextTaskIds: string[];
    stagedContextFiles: Map<string, { path: string; stagedPath: string }[]>;
    stagedSkills: readonly StagedSkill[];
    skillIds: readonly string[] | undefined;
  }): Promise<{ text: string; turnNum: number; error?: string }> {
    const { task, workspace, signal } = run;
    const { tasks, usage } = this.options.ledger;
    const turns = tasks.turns(task.id);
    const open = tasks
      .unfinishedTogether(task.id)
      .map((part) => ({ part, turnNum: turns.findLast((tr) => tr.assignment === part.idx)!.num }));
    const folder = copiesFolder(this.options.workspaces, task.id);

    // The task waits for the user while any of its agents does.
    const asking = new Map<number, string>();
    const working = t('task.together.working', { runtimes: runtimeNames(open.map((o) => o.part)) });
    const showAsking = () => {
      const [what] = asking.values();
      if (signal.aborted) return;
      tasks.update(
        task.id,
        what === undefined
          ? { status: 'running', currentStep: working }
          : { status: 'waiting', currentStep: t('task.waitingFor', { what }) },
      );
    };
    const copies = new Map<number, WorkspaceCopy>();

    const runOne = async (
      part: TaskAssignment & { idx: number },
      turnNum: number,
    ): Promise<string | undefined> => {
      const copy = copies.get(part.idx)!;
      const runtime = this.usableRuntime(part.runtime);
      let denial: 'denied' | 'expired' | 'blocked' | undefined;
      const onDeny = (reason: 'denied' | 'expired' | 'blocked') => {
        denial = reason;
      };
      const hooks = {
        ask: (what: string) => {
          asking.set(turnNum, what);
          showAsking();
        },
        answered: () => {
          if (asking.delete(turnNum)) showAsking();
        },
      };
      const asks = { onAsk: hooks.ask, onAskEnd: hooks.answered };
      const handOver = this.handOverTool({
        taskId: task.id,
        runtime: runtime.name,
        turnNum,
        watched: run.watched,
        signal,
        control: run.control,
        ...asks,
      });
      const copyContextTools = createTurnContextTools({
        workspacePath: copy.path,
        includeContextTools: part.idx > 0 || existsSync(join(copy.path, '.quokka', 'context')),
      });
      const ownTools = [...(handOver ? [handOver.tool] : []), ...copyContextTools.tools];
      const workerSpan = this.options.trace?.startSpan({
        kind: 'worker.turn',
        name: runtime.name,
        refs: { taskId: task.id, turnNum, assignmentIdx: part.idx },
        meta: { runtime: runtime.name, isolation: 'copy', together: true },
      });
      const grant = this.options.mcpGateway?.grantTask({
        taskId: task.id,
        runtime: runtime.name,
        watched: run.watched,
        signal,
        ...asks,
        ...(ownTools.length > 0 ? { own: ownTools } : {}),
        onDeny,
        ...(workerSpan
          ? { traceId: workerSpan.traceId, parentSpanId: workerSpan.spanId, turnNum }
          : {}),
      });
      let reported = false;
      const onUsage: NonNullable<WorkerTurn['onUsage']> = (sample) => {
        try {
          const sum =
            Math.max(0, sample.input) +
            Math.max(0, sample.output) +
            Math.max(0, sample.cacheRead ?? 0) +
            Math.max(0, sample.cacheWrite ?? 0);
          const total = sum > 0 ? sum : Math.max(0, sample.total ?? 0);
          if (total <= 0) return;
          reported = true;
          const model = sample.model ?? part.model;
          usage.record({
            source: 'task',
            runtime: runtime.name,
            ...(sample.provider ? { provider: sample.provider } : {}),
            ...(model ? { model } : {}),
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
      let result: Awaited<ReturnType<WorkerRuntime['run']>>;
      try {
        const builtParallelTurn = await this.turn(
          task.id,
          runtime,
          copy,
          run.watched,
          signal,
          false,
          turnNum,
          undefined,
          listStagedWorkspaceImages(copy.path),
          listStagedWorkspaceFiles(copy.path),
          readStagedBriefReferences(copy.path),
          run.contextTaskIds,
          run.stagedContextFiles,
          run.stagedSkills,
          run.skillIds,
          [],
          [],
          grant,
          run.research,
          onDeny,
          onUsage,
          { idx: part.idx, ...hooks },
        );
        result = await this.runTracedWorkerTurn(runtime, builtParallelTurn, {
          taskId: task.id,
          turnNum,
          assignmentIdx: part.idx,
          isolation: 'copy',
          ...(workerSpan ? { span: workerSpan } : {}),
        });
        if (result.stopReason !== 'end_turn') handOver?.cancel();
        await handOver?.settled();
      } finally {
        workerSpan?.end({ status: signal.aborted ? 'aborted' : 'error' });
        handOver?.cancel();
        hooks.answered();
        grant?.revoke();
        run.research.checkFile({ force: true, workspacePath: copy.path });
      }
      if (!reported)
        usage.record({
          source: 'task',
          runtime: runtime.name,
          ...(part.model ? { model: part.model } : {}),
          taskId: task.id,
          turnNum,
          reported: false,
        });
      if (signal.aborted) throw new Stopped();
      const written = result.text ? rewriteWorkspaceMarkdownImagePaths(result.text, copy.path) : '';
      const problem =
        result.stopReason === 'end_turn' &&
        denial === undefined &&
        !written &&
        endedWithoutResult(tasks.steps(task.id), turnNum)
          ? t('task.endedWithoutResult')
          : result.stopReason === 'cancelled' || (denial !== undefined && !written)
            ? t(
                denial === 'denied'
                  ? 'task.cancelledByDenial'
                  : denial === 'expired'
                    ? 'task.cancelledByExpiry'
                    : denial === 'blocked'
                      ? 'task.cancelledByBlock'
                      : 'task.cancelledByWorker',
              )
            : result.stopReason === 'refusal'
              ? t('task.refused')
              : result.stopReason === 'max_turn_requests'
                ? t('task.tooManyTurns')
                : undefined;
      if (problem) {
        tasks.finishTurn(task.id, turnNum, leaveCopy(written, copy.path, undefined) || problem);
        return problem;
      }
      const kept = await keepChanges(workspace, copy, part.idx, runtime.name);
      if (signal.aborted) throw new Stopped();
      const settled = (text: string) => leaveCopy(text, copy.path, kept);
      const reply = settled(written) || t('task.noSummary');
      tasks.rewriteTexts(task.id, turnNum, settled);
      if (written)
        tasks.step(task.id, {
          kind: 'message',
          title: t('task.step.reply'),
          status: 'done',
          detail: reply,
          turn: turnNum,
        });
      if (kept)
        tasks.step(task.id, {
          kind: 'tool',
          title: t(copy.baseTree ? 'task.together.keptPatch' : 'task.together.keptFiles', {
            count: kept.files,
            path: kept.path,
          }),
          status: 'done',
          turn: turnNum,
        });
      const images = kept
        ? collectNewWorkspaceImages(workspace.path, new Map()).filter((image) =>
            [...kept.moved.values()].includes(image.path),
          )
        : [];
      const cardImages = collectTaskCardImages(workspace.path, reply, images);
      tasks.finishTurn(task.id, turnNum, reply, Date.now(), images, cardImages);
      tasks.finishTogether(task.id, part.idx);
      await this.recordCommitFacts({
        taskId: task.id,
        assignmentIdx: part.idx,
        part,
        isolation: 'copy',
        workspace,
        turnNums: new Set([turnNum]),
        research: run.research,
        ...(kept ? { keptCopyChanges: kept } : {}),
        inPlace: false,
      });
      return undefined;
    };

    const problems: { part: TaskAssignment & { idx: number }; message: string }[] = [];
    try {
      tasks.update(task.id, { currentStep: working });
      // One after another: git locks the repository while it adds a worktree.
      for (const { part } of open) {
        if (signal.aborted) throw new Stopped();
        copies.set(part.idx, await copyWorkspace(workspace, join(folder, String(part.idx + 1))));
      }
      await Promise.all(
        open.map(async ({ part, turnNum }) => {
          let message: string | undefined;
          try {
            message = await runOne(part, turnNum);
          } catch (err) {
            if (signal.aborted) return;
            message = err instanceof UserError ? err.message : t('task.failed');
            if (!(err instanceof UserError))
              tasks.step(task.id, {
                kind: 'tool',
                title: t('task.step.error'),
                status: 'failed',
                detail: (err as Error).message,
                turn: turnNum,
              });
            tasks.finishTurn(task.id, turnNum, undefined);
          } finally {
            // Only now that the reply is kept, so the text does not vanish in between.
            this.clearTaskDrafts(task.id, turnNum);
          }
          if (message !== undefined) problems.push({ part, message });
        }),
      );
    } finally {
      if (signal.aborted)
        for (const { part, turnNum } of open)
          if (tasks.unfinishedTogether(task.id).some((left) => left.idx === part.idx))
            tasks.stopTurn(task.id, turnNum);
      for (const copy of copies.values()) await removeCopy(workspace, copy.path).catch(() => {});
      rmSync(folder, { recursive: true, force: true, maxRetries: 3 });
    }

    const left = tasks.unfinishedTogether(task.id);
    // The task shows the agent that is not done, so trying another one means instead of it.
    if (left[0]) tasks.update(task.id, { runtime: left[0].runtime });
    // A stop closes this turn, so it must be one that was not done.
    const turnNum = open.find((o) => left.some((p) => p.idx === o.part.idx))?.turnNum;
    if (problems.length > 0) {
      return {
        text: '',
        turnNum: turnNum!,
        error: problems
          .map(({ part, message }) =>
            t('task.together.failed', { runtime: part.runtime, reason: message }),
          )
          .join('\n'),
      };
    }
    const current = tasks.get(task.id)!;
    const { stage, idx } = assignmentAt(current)!;
    const last = stage.at(-1)!;
    // From here on the task is on the last of them, in its own workspace and a new session.
    tasks.update(task.id, {
      runtime: last.runtime,
      model: last.model ?? null,
      thinking: last.thinking ?? null,
      sessionId: null,
      sessionKept: false,
    });
    const replies = tasks.turns(task.id);
    const text = stage
      .map((part, offset) => {
        const at = idx - stage.length + 1 + offset;
        const reply = replies.findLast((tr) => tr.assignment === at && tr.reply)?.reply ?? '';
        return `## ${part.runtime} ${part.title}\n\n${reply}`;
      })
      .join('\n\n');
    return { text, turnNum: turnNum ?? open.at(-1)!.turnNum };
  }

  /** Collect structured concise result summary (conclusion + changed/output file counts) at turn end. */
  private async collectResultSummary(
    workspace: Workspace,
    research: ResearchTracker,
    replyText: string | undefined,
    inPlace: boolean,
    taskId: string,
  ): Promise<TaskResultSummary | undefined> {
    const conclusion = extractStructuredConclusion({
      researchConclusion: research.getConclusion(),
      findings: research.snapshot()?.findings,
      replyText,
      noSummarySentinel: t('task.noSummary'),
    });
    const tasks = this.options.ledger.tasks;
    const task = tasks.get(taskId);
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
        // With several agents each turn is one agent's part, not an answer to the user.
        ...(task && !task.assignments
          ? {
              earlier: earlierRoundResults(
                tasks.turns(taskId),
                task.turnCount ?? 1,
                t('task.noSummary'),
              ),
            }
          : {}),
      },
      { noSummarySentinel: t('task.noSummary') },
    );
  }

  /** The task's workspace: a new one, or for a task that runs again, the one it had. */
  private async workspace(
    task: TaskRecord,
    again: boolean,
    mount?: TaskInput['mount'],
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
      const fresh =
        again || effectiveBase ? undefined : await this.startingPoint(task.id, task.repositoryPath);
      const ws = await prepareReadonlyWorkspace(
        task.repositoryPath,
        path,
        effectiveBase ?? fresh?.base,
      );
      return { ...ws, ...(fresh?.note ? { baseNote: fresh.note } : {}) };
    }
    if (again && task.branch && task.baseCommit) {
      if (task.workspace && existsSync(task.workspace))
        return { path: task.workspace, branch: task.branch, baseCommit: task.baseCommit };
      return reopenWorkspace(task.repositoryPath, path, task.branch, task.baseCommit);
    }
    const fresh = task.base ? undefined : await this.startingPoint(task.id, task.repositoryPath);
    const ws = await prepareWorkspace(
      task.repositoryPath,
      path,
      task.id,
      task.base ?? fresh?.base,
      task.branch,
    );
    return { ...ws, ...(fresh?.note ? { baseNote: fresh.note } : {}) };
  }

  /**
   * Where a new task on the user's own checkout starts. A checkout that fell behind starts from the
   * remote's newest commit, and the task's steps say so; when that is not possible, the worker is
   * told too, so its answer can say the code may not be the newest.
   */
  private async startingPoint(
    taskId: string,
    repository: string,
    label?: string,
  ): Promise<{ base?: string; note?: string }> {
    const { gate, ledger } = this.options;
    const fresh = await freshBase(repository, gate, taskId).catch(() => undefined);
    if (!fresh || (fresh.behind === 0 && !fresh.failed)) return {};
    const { remote, behind, base, failed } = fresh;
    const said = base
      ? t('repo.base.moved', { remote, count: behind })
      : failed
        ? t('repo.base.unknown', { remote })
        : t('repo.base.diverged', { remote, count: behind });
    ledger.tasks.step(taskId, {
      kind: 'tool',
      title: label ? `${label}：${said}` : said,
      status: 'done',
      ...(failed ? { detail: failed } : {}),
      turn: ledger.tasks.get(taskId)?.turnCount ?? 1,
    });
    const where = label ? `${label}: ` : '';
    const stale = failed
      ? `${where}${remote} could not be read when this task started, so this code may not be the newest.`
      : base
        ? undefined
        : `${where}${remote} has ${behind} commits this code does not have, because the user's checkout has commits of its own.`;
    return { ...(base ? { base } : {}), ...(stale ? { note: stale } : {}) };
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
    const notes: string[] = [];
    const startFrom = async (repository: string, name: string) => {
      if (again) return undefined;
      const fresh = await this.startingPoint(task.id, repository, name);
      if (fresh.note) notes.push(fresh.note);
      return fresh.base;
    };
    const results = await Promise.allSettled(
      task.repos.map(async (repo): Promise<WorkspaceRepo> => {
        const path = join(folder, repo.dir);
        const named = { dir: repo.dir, name: repo.name, access: repo.access };
        if (!repo.repositoryPath) throw new UserError(t('task.repos.unknown', { repo: repo.name }));
        // Local folder that is changed in place: link directly into the task folder without
        // creating a git worktree; cleanup unlinks the symlink/junction without touching user-owned
        // files. Settings decides this, not `.git` alone: a folder whose `.git` git cannot open is
        // an ordinary folder there. One that already has a worktree here keeps it.
        const inPlace =
          !repo.baseCommit && this.options.ledger.mounts.get(repo.name)?.mode === 'read-write';
        if (
          repo.source === 'local' &&
          (inPlace || !existsSync(join(repo.repositoryPath, '.git')))
        ) {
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
          const ws = await prepareReadonlyWorkspace(
            repo.repositoryPath,
            path,
            repo.base ?? (await startFrom(repo.repositoryPath, repo.name)),
          );
          tasks.updateRepo(task.id, repo.idx, { baseCommit: ws.baseCommit! });
          return { ...named, baseCommit: ws.baseCommit! };
        }
        if (again && repo.branch && repo.baseCommit) {
          if (!existsSync(path))
            await reopenWorkspace(repo.repositoryPath, path, repo.branch, repo.baseCommit);
          return { ...named, branch: repo.branch, baseCommit: repo.baseCommit };
        }
        const ws = await prepareWorkspace(
          repo.repositoryPath,
          path,
          task.id,
          repo.base ?? (await startFrom(repo.repositoryPath, repo.name)),
          wanted,
        );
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
    return { path: folder, repos, ...(notes.length > 0 ? { baseNote: notes.join(' ') } : {}) };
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
    onDeny?: (reason: 'denied' | 'expired' | 'blocked') => void,
    onUsage?: WorkerTurn['onUsage'],
    /** For one of several agents that work at the same time: its part, and who hears it ask. */
    own?: { idx: number; ask: (what: string) => void; answered: () => void },
    /** True when a single assignment runs in its own isolated snapshot copy. */
    isolatedSingleCopy = false,
  ): Promise<WorkerTurn> {
    const { gate, ledger } = this.options;
    const tasks = ledger.tasks;
    const current = tasks.get(taskId)!;
    // Agents that run at the same time may name their steps alike.
    const stepId = (id: string) => (own ? `${turnNum}:${id}` : id);
    const allTurns = tasks.turns(taskId);
    const turns = allTurns.filter((tr) => tr.num < turnNum && Boolean(tr.reply));
    const part = own
      ? { idx: own.idx, current: current.assignments![own.idx]! }
      : assignmentAt(current);
    const stage = own ? stageAround(current.assignments!, own.idx) : undefined;
    // This agent's own earlier turns. What the agents before it wrote comes in full, separately.
    const ownTurns = part ? turns.filter((tr) => tr.assignment === part.idx) : turns;
    const earlierEndIdx = stage?.start ?? part?.idx ?? 0;
    const immediateStartIdx =
      part && earlierEndIdx > 0 ? stageAround(current.assignments!, earlierEndIdx - 1).start : 0;
    const memoryRepoNames: string[] = [];
    if (current.repos && current.repos.length > 0) {
      for (const repo of current.repos) {
        if (repo.source === 'provider') {
          memoryRepoNames.push(repo.name);
        } else {
          if (repo.repositoryPath && existsSync(repo.repositoryPath)) {
            const origin = await originRepoName(repo.repositoryPath);
            if (origin) memoryRepoNames.push(origin);
          }
          memoryRepoNames.push(`mount:${repo.name}`);
        }
      }
    } else if (current.repoName) {
      if (
        current.repoName.startsWith('mount:') &&
        current.repositoryPath &&
        existsSync(current.repositoryPath)
      ) {
        const origin = await originRepoName(current.repositoryPath);
        if (origin) memoryRepoNames.push(origin);
      }
      memoryRepoNames.push(current.repoName);
    }
    const memoryBlock = ledger.memory.workerMemory(memoryRepoNames, current.project);
    const referencedTasks = this.collectReferencedTasks(contextTaskIds, stagedContextFiles);
    const inPlace = !workspace.repos && this.worksInPlace(current);
    const instructionRecords = tasks.instructionRecords(taskId);
    const laterInstructions = instructionRecords
      .map((item) => item.text)
      .slice(-LATER_INSTRUCTIONS_MAX);

    let materializedQfs: Awaited<ReturnType<typeof materializeContextFs>> | undefined;
    if (part && earlierEndIdx > 0) {
      const earlierSlice = current.assignments!.slice(0, earlierEndIdx);
      const laterSlice = current
        .assignments!.slice((stage?.end ?? part.idx) + 1)
        .map((later) => ({ runtime: later.runtime, title: later.title }));
      const alongsideSlice = stage
        ? current
            .assignments!.slice(stage.start, stage.end + 1)
            .filter((_one, offset) => stage.start + offset !== part.idx)
            .map((one) => ({ runtime: one.runtime, title: one.title }))
        : undefined;
      try {
        materializedQfs = await materializeContextFs({
          task: current,
          workspace,
          currentPart: part.current,
          earlierAssignments: earlierSlice.map((earlierPart, idx) => ({
            idx,
            part: earlierPart,
            ...((note) => (note ? { changesNote: note } : {}))(changesNote(workspace.path, idx)),
          })),
          ...(alongsideSlice ? { alongside: alongsideSlice } : {}),
          later: laterSlice,
          allTurns: allTurns.filter((tr) => tr.num < turnNum),
          allSteps: tasks.steps(taskId),
          storedFacts: tasks.commitFacts(taskId).filter((f) => f.assignmentIdx < earlierEndIdx),
          instructions: instructionRecords,
          ...(memoryBlock ? { memoryBlock } : {}),
          references,
          referencedTasks,
          images,
          files,
          ...(research?.snapshot() ? { research: research.snapshot()! } : {}),
          inPlace,
        });
      } catch {
        // Best effort: fall back to standard prompt rendering if disk materialization fails.
      }
    } else if (!part && turns.length > 0 && !current.sessionId) {
      const storedFacts = tasks.commitFacts(taskId);
      const priorFact = storedFacts.find((f) => f.assignmentIdx === 0);
      const priorRuntime = priorFact?.runtime || current.runtime;
      const priorPart: TaskAssignment = {
        runtime: priorRuntime,
        title: current.title,
        instruction: current.goal,
        ...(current.model ? { model: current.model } : {}),
      };
      const currentPart: TaskAssignment = {
        runtime: runtime.name,
        title: current.title,
        instruction: followUpPrompt || current.goal,
        ...(current.model ? { model: current.model } : {}),
      };
      try {
        materializedQfs = await materializeContextFs({
          task: current,
          workspace,
          currentPart,
          earlierAssignments: [{ idx: 0, part: priorPart }],
          later: [],
          allTurns: allTurns.filter((tr) => tr.num < turnNum),
          allSteps: tasks.steps(taskId),
          storedFacts,
          instructions: instructionRecords,
          ...(memoryBlock ? { memoryBlock } : {}),
          references,
          referencedTasks,
          images,
          files,
          ...(research?.snapshot() ? { research: research.snapshot()! } : {}),
          inPlace,
        });
      } catch {
        // Best effort: fall back to standard prompt rendering if disk materialization fails.
      }
    }

    const assignment = part
      ? {
          instruction: part.current.instruction,
          ...(part.current.isolation ? { isolation: part.current.isolation } : {}),
          ...(part.current.focusPaths ? { focusPaths: part.current.focusPaths } : {}),
          ...(part.current.constraints ? { constraints: part.current.constraints } : {}),
          earlier: await Promise.all(
            current.assignments!.slice(0, earlierEndIdx).map(async (earlier, idx) => ({
              runtime: earlier.runtime,
              title: earlier.title,
              isImmediate: idx >= immediateStartIdx,
              ...(materializedQfs?.commitDirByIdx.get(idx)
                ? { commitDir: materializedQfs.commitDirByIdx.get(idx)! }
                : {}),
              ...((note) => (note ? { changes: note } : {}))(changesNote(workspace.path, idx)),
              ...(await stageHandoverOutput(
                workspace,
                idx,
                turns.filter(
                  (tr) =>
                    tr.assignment === idx &&
                    !tr.stopped &&
                    tr.reply !== t('task.turnInterruptedReply'),
                ),
              )),
            })),
          ),
          later: current
            .assignments!.slice((stage?.end ?? part.idx) + 1)
            .map((later) => ({ runtime: later.runtime, title: later.title })),
          ...(stage
            ? {
                alongside: current
                  .assignments!.slice(stage.start, stage.end + 1)
                  .filter((_one, offset) => stage.start + offset !== part.idx)
                  .map((one) => ({ runtime: one.runtime, title: one.title })),
              }
            : {}),
        }
      : undefined;
    const priorTurns = ownTurns.map((tr) => ({ num: tr.num, prompt: tr.prompt, reply: tr.reply! }));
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

    if (part) again = ownTurns.length > 0;
    const hasContinuation = again || recentSummaries.length > 0 || laterInstructions.length > 0;
    const brief: TaskBrief = {
      goal: current.goal,
      ...(workspace.baseNote ? { baseNote: workspace.baseNote } : {}),
      ...(assignment ? { assignment } : {}),
      ...(materializedQfs?.stateYaml ? { currentStateYaml: materializedQfs.stateYaml } : {}),
      ...(materializedQfs?.indexMd ? { contextIndexMd: materializedQfs.indexMd } : {}),
      references,
      referencedTasks,
      images,
      files,
      ...(memoryBlock ? { memoryBlock } : {}),
      skills: briefSkills,
      ...(skillsFiltered ? { skillsFiltered: true } : {}),
      totalStagedSkills: stagedSkills.length,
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

    const setup = own ? part!.current : current;
    const ephemeralCopy = Boolean(own || isolatedSingleCopy);
    const prompt = renderTaskBrief(brief, runtime.briefProfile ?? DEFAULT_BRIEF_PROFILE);
    const effectiveFollowUp = followUpPrompt
      ? renderFollowUpDelta(followUpPrompt, {
          images: turnNewImages,
          files: turnNewFiles,
          ...(workspace.branch ? { branch: workspace.branch } : {}),
        })
      : undefined;

    const allReadOnly = Boolean(
      workspace.repos &&
      workspace.repos.length > 0 &&
      workspace.repos.every((r) => r.access === 'readonly'),
    );

    return {
      taskId,
      cwd: workspace.path,
      ...(workspace.branch ? { branch: workspace.branch } : {}),
      ...(allReadOnly ? { readOnly: true } : {}),
      prompt,
      brief,
      ...(images.length > 0 ? { images } : {}),
      ...(mcpGateway ? { mcpGateway } : {}),
      ...(effectiveFollowUp ? { followUpPrompt: effectiveFollowUp } : {}),
      ...(turnNewImages.length > 0 ? { followUpImages: [...turnNewImages] } : {}),
      ...(current.sessionId && !ephemeralCopy ? { sessionId: current.sessionId } : {}),
      ...(setup.model ? { model: setup.model } : {}),
      ...(setup.thinking ? { thinking: setup.thinking } : {}),
      approvalMode: gate.mode(),
      ...(readWorkerConfig(ledger, runtime.name).approvalMode
        ? { workerApprovalMode: readWorkerConfig(ledger, runtime.name).approvalMode! }
        : {}),
      watched,
      hasAskRule: (tool) => gate.hasAskRuleForTool(tool),
      trackPid: (pid, command) =>
        this.pidTracker.track({
          pid,
          taskId,
          runtime: runtime.name,
          ...(command ? { command } : {}),
        }),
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
          ...(entry.reversible === undefined
            ? {}
            : { reversible: entry.reversible && !(inPlace && entry.effect === 'local-write') }),
          ...(outsideWorkspace ? { outsideWorkspace } : {}),
        });
        ledger.audit.settle(auditId, entry.outcome, entry.detail);
      },
      onSessionId: (sessionId) => {
        // The task has room for one session, and this one belongs to a copy that goes away.
        if (ephemeralCopy) return;
        tasks.update(taskId, { sessionId, sessionKept: true });
      },
      onSessionState: (state) => {
        if (turnNum > 1 && !ephemeralCopy) {
          tasks.setTurnSessionFresh(taskId, turnNum, state === 'fresh');
        }
      },
      onRuntimeMeta: (meta) => {
        const latest = tasks.get(taskId);
        if (!latest || own) return;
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
          {
            ...action,
            reversible: action.reversible && !(inPlace && action.effect === 'local-write'),
            taskId,
            runtime: runtime.name,
            actor: `worker:${runtime.name}`,
          },
          {
            watched,
            signal,
            ...(watched
              ? {
                  timeoutMs:
                    this.options.workerApprovalTimeoutMs ?? DEFAULT_WORKER_APPROVAL_TIMEOUT_MS,
                }
              : {}),
            onAsk: () => {
              if (own) return own.ask(action.what);
              tasks.update(taskId, {
                status: 'waiting',
                currentStep: t('task.waitingFor', { what: action.what }),
              });
            },
          },
        );
        // Once answered, the "waiting for you" step goes right away, not when the task ends.
        if (own) own.answered();
        else if (tasks.get(taskId)?.status === 'waiting')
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
        // Every CLI writes a tool's name its own way; this one is ours, so it gets plain words.
        const title = step.title.includes(HAND_OVER_TOOL) ? t('task.handOver.calling') : step.title;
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
          externalId: stepId(step.id),
          kind,
          ...(step.category ? { category: step.category } : {}),
          title,
          status: step.status,
          ...(stepDetail === undefined ? {} : { detail: stepDetail }),
          turn: turnNum,
          ...(outsideWorkspace ? { outsideWorkspace } : {}),
        });
        if ((kind === 'text' || kind === 'thought') && step.status !== 'running') {
          this.pushTaskDraftDelta(taskId, turnNum, {
            itemId: stepId(step.id),
            kind: kind === 'thought' ? 'thought' : 'text',
            delta: '',
            done: true,
          });
        } else if (kind === 'tool' && step.status !== 'running') {
          this.pushTaskDraftDelta(taskId, turnNum, {
            itemId: stepId(step.id),
            kind: 'tool_output',
            delta: '',
            done: true,
          });
        }
        // With several at work, the step names them rather than whoever moved last.
        if (kind === 'tool' && step.status === 'running' && step.title && !own)
          tasks.update(taskId, { currentStep: title });
        if (kind === 'tool' && (step.status === 'done' || step.status === 'failed')) {
          research?.checkFile({ workspacePath: workspace.path });
        }
      },
      onDelta: (delta) => {
        this.pushTaskDraftDelta(taskId, turnNum, { ...delta, itemId: stepId(delta.itemId) });
      },
      onPlan: (entries) => {
        if (own) return;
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
    const log = await commitLog(workspace, baseCommit, head);
    const stat = await pushStat(workspace, baseCommit, head);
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
        reason:
          outcome.reason === 'revised' || outcome.reason === 'deferred' ? 'void' : outcome.reason,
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
      const log = await commitLog(c.path, c.repo.baseCommit!, c.head);
      const stat = await pushStat(c.path, c.repo.baseCommit!, c.head);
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
        reason:
          outcome.reason === 'revised' || outcome.reason === 'deferred' ? 'void' : outcome.reason,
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

/**
 * Whether a turn that ended without a reply has nothing to show for it: it said nothing, and none
 * of its actions succeeded or the last one failed. Reporting that as done would be untrue.
 */
export function endedWithoutResult(
  steps: readonly Pick<TaskStep, 'kind' | 'status' | 'turn'>[],
  turnNum: number,
): boolean {
  const own = steps.filter((step) => step.turn === turnNum);
  const lastToolIdx = own.findLastIndex((step) => step.kind === 'tool');
  if (lastToolIdx >= 0 && own[lastToolIdx]!.status === 'failed') {
    const repliedAfterFailure = own
      .slice(lastToolIdx + 1)
      .some((step) => step.kind === 'text' || step.kind === 'message');
    if (!repliedAfterFailure) return true;
  }
  if (own.some((step) => step.kind === 'text' || step.kind === 'message')) return false;
  return !own.some((step) => step.kind === 'tool' && step.status === 'done');
}

/**
 * Extract any partial assistant prose emitted during `turnNum` before an interrupt or stop so
 * valuable intermediate findings are preserved instead of wiped.
 */
export function extractPartialTurnText(
  turnText: string | undefined,
  steps: readonly Pick<TaskStep, 'kind' | 'detail' | 'turn'>[],
  turnNum: number,
  workspacePath?: string,
): string {
  const direct = turnText?.trim();
  const raw =
    direct ||
    steps
      .filter(
        (step) => step.turn === turnNum && step.kind === 'text' && Boolean(step.detail?.trim()),
      )
      .map((step) => step.detail!.trim())
      .join('\n\n')
      .trim();
  if (!raw) return '';
  return workspacePath ? rewriteWorkspaceMarkdownImagePaths(raw, workspacePath) : raw;
}

/**
 * Build a concise, bounded read-only cross-harness acceptance review instruction (SoduWork
 * pattern) for a secondary worker runtime verifying the prior worker's changes and checks.
 */
export function buildCrossReviewInstruction(goal: string): string {
  const clippedGoal =
    goal.trim().length > 260 ? `${goal.trim().slice(0, 259).trimEnd()}…` : goal.trim();
  return [
    `Independently review and verify the prior worker's changes against the task goal: ${clippedGoal}`,
    'Audit `git diff`, inspect `.quokka/context/state.yaml` (especially checks and `stale_after_edits`), run read-only verification/tests if needed, and report a concise acceptance verdict (Pass / Issues Found with exact file/line findings). Do not modify project files.',
  ].join('\n');
}

/**
 * How an interrupting instruction reaches a running task: it stops the current phase (the worker's
 * turn, or the push waiting on its card) and carries pending instructions for immediate follow-up.
 */
/** `claude、codex`, for what several agents do at the same time. */
const runtimeNames = (parts: readonly Pick<TaskAssignment, 'runtime'>[]): string =>
  parts.map((part) => part.runtime).join(t('handoff.listSeparator'));

interface TurnControl {
  phase?: AbortController | undefined;
  inbox: RunInbox;
  /** Only pushes what is there; no agent is working. */
  pushing?: boolean;
  /** Several agents are working at the same time. */
  together?: boolean;
  /** How many parts the agents at work have brought in, so the next ones go after those. */
  broughtIn?: number;
}
