// What a worker runtime is to the task runner (PRODUCT 4): something that carries out one turn in
// a task's workspace, asks before each action through `ask`, and reports progress through `step`.
// The runner owns the workspace, the approval gate, the record and the push; a runtime only works.
// External CLIs (ACP agents such as agy, and `pi --mode rpc`) plug in here the same way: a new
// agent is a new WorkerRuntime, nothing else changes.
import type {
  ApprovalReasonCode,
  EffectKind,
  ImageMimeType,
  TaskDraftKind,
  TaskStep,
  TaskStepCategory,
  WorkerApprovalModeChoice,
  WorkerModelCatalog,
} from '@quokka/protocol';
import type { ApprovalMode, Operation } from '../approvals/gate.ts';
import type { WorkerMcpGatewayInfo } from '../mcp/gateway.ts';
import type { BriefRenderProfile, TaskBrief } from './brief.ts';
import type { ObservedSource, RawPlanEntry } from './research.ts';

/** A reference image staged in the task's workspace for the worker. */
export interface WorkerImage {
  mimeType: ImageMimeType;
  bytes: Buffer;
  /** Workspace-relative path, such as `.quokka/attachments/image-1.png`. */
  relativePath: string;
}

/** A general (non-image) reference file staged in the task's workspace for the worker. */
export interface WorkerFileAttachment {
  filename: string;
  mimeType: string;
  bytes: number;
  /** Workspace-relative path, such as `.quokka/attachments/orders.csv`. */
  relativePath: string;
}

/** Mechanical isolation tier of a worker runtime's shell/tool execution. */
export type WorkerIsolation = 'workspace-sandbox' | 'host';

/** How a runtime guards against writes when inspecting a repository. */
export type WorkerWriteGuard = 'enforced' | 'detect';

/** One workspace-autonomous action recorded into the unified audit trail. */
export interface WorkspaceAuditEntry {
  tool: string;
  /** What the action really did; a runtime records the effect it observed, not a default. */
  effect: EffectKind;
  what: string;
  where?: string;
  outcome: 'done' | 'failed';
  detail?: string;
  scope?: string;
  reversible?: boolean;
  /** Why it ran without a card; omitted means it stayed in the workspace. */
  reasonCode?: ApprovalReasonCode;
  /** The approval mode the runtime ran this turn under. */
  approvalMode?: ApprovalMode;
}

/** An action the worker wants to take, as the gate sees it; the runner fills in who asks. */
export type WorkerAction = Omit<Operation, 'taskId' | 'runtime' | 'actor'>;

/** A let-through action; say what came of it once it finished. */
export interface Allowed {
  /** Confirmed text when an editable confirm-floor card was modified by the user. */
  content?: string;
  settle(outcome: 'done' | 'failed', detail?: string): void;
}

/** One normalized token usage sample reported by a worker runtime during a turn. */
export interface WorkerUsageSample {
  provider?: string;
  model?: string;
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
  total?: number;
  calls?: number;
}

/** One line in the task's record. Reporting the same id again updates it. */
export interface WorkerStep {
  id: string;
  kind?: TaskStep['kind'];
  category?: TaskStepCategory;
  title: string;
  status: 'running' | 'done' | 'failed';
  detail?: string;
}

/** Ephemeral live streaming delta emitted during a worker turn (text, thought, or tool output). */
export interface WorkerStreamDelta {
  itemId: string;
  kind: TaskDraftKind;
  delta: string;
  done?: boolean;
}

export interface WorkerTurn {
  taskId: string;
  /** The task's workspace: a git worktree (named branch or detached) or an isolated directory. */
  cwd: string;
  /** The git branch the workspace is on; omitted for standalone (non-repository) tasks. */
  branch?: string;
  /** True when all mounted workspace targets are read-only so sandboxes enforce read-only access. */
  readOnly?: boolean;
  /** Full prompt (rendered from `brief`) used when starting a fresh session. */
  prompt: string;
  /** Structured 4-layer task brief used to render `prompt`. */
  brief?: TaskBrief;
  /** Just this turn's follow-up prompt (with any new attachment delta) when continuing a preserved session. */
  followUpPrompt?: string;
  /** Newly staged images added specifically on this follow-up turn. */
  followUpImages?: WorkerImage[];
  /** Saved session identifier (ACP session id or pi session file path) from an earlier turn. */
  sessionId?: string;
  /** Record the session identifier so later turns can try to resume it. */
  onSessionId?(sessionId: string): void;
  /** Report whether this turn resumed the prior worker session or started a fresh session. */
  onSessionState?(state: 'resumed' | 'fresh'): void;
  /** Optional model override for this turn; omitted follows the external CLI's default. */
  model?: string;
  /** Optional thinking/reasoning level override for this turn; omitted follows the CLI's default. */
  thinking?: string;
  /** Report the effective model/thinking level once the worker session starts. */
  onRuntimeMeta?(meta: { model?: string; thinking?: string }): void;
  /** Optional reference images attached by the user and staged in the workspace. */
  images?: WorkerImage[];
  /** Ephemeral per-task loopback Quokka MCP Gateway descriptor (revoked when the turn ends). */
  mcpGateway?: WorkerMcpGatewayInfo;
  /** Effective global approval mode for Quokka-side actions; external workers use `workerApprovalMode`. */
  approvalMode?: ApprovalMode;
  /** Configured native approval mode id for this external worker (e.g. `auto`, `on-request`). */
  workerApprovalMode?: string;
  /** Whether someone is actively watching this task; false keeps runtimes fail-closed. */
  watched?: boolean;
  /** True when the user created an active "ask me next time" rule for `tool`. */
  hasAskRule?(tool: string): boolean;
  /** Record an action the runtime executed autonomously inside its workspace sandbox. */
  recordWorkspaceAudit?(entry: WorkspaceAuditEntry): void;
  /** The task was stopped or interrupted. */
  signal: AbortSignal;
  /** Ask the gate; undefined when the action may not run. */
  ask(action: WorkerAction): Promise<Allowed | undefined>;
  step(step: WorkerStep): void;
  /** Emit ephemeral live streaming deltas (`text`, `thought`, `tool_output`) during a turn. */
  onDelta?(delta: WorkerStreamDelta): void;
  /** Report a native plan update from the runtime (e.g. Codex `turn/plan/updated`, ACP `plan`). */
  onPlan?(entries: readonly RawPlanEntry[]): void;
  /** Report daemon-observed read sources (fetched/browsed URLs, read file paths). */
  onSources?(sources: readonly ObservedSource[]): void;
  /** Report normalized token usage consumed by one model step or one worker turn. */
  onUsage?(usage: WorkerUsageSample): void;
  /** Register a spawned external CLI child PID for crash-orphan cleanup; returns an untrack callback. */
  trackPid?(pid: number, command?: string): () => void;
  /** Optional Level 3 wire protocol logger (populated only when `QUOKKA_TRACE=wire`). */
  onWireFrame?(frame: {
    dir: 'in' | 'out' | 'stderr';
    type?: string;
    data: unknown;
    deltaKey?: string;
    deltaText?: string;
  }): void;
  /** Optional structured diagnostics hook for `worker.turn` trace spans. */
  onDiagnostics?(diag: {
    startupMs?: number;
    modeDegraded?: string;
    failureCategory?: string;
    stderrTail?: string;
  }): void;
}

export interface TurnResult {
  /** refusal: the worker declined; cancelled: it was stopped. Anything else counts as finished. */
  stopReason: 'end_turn' | 'refusal' | 'cancelled' | 'max_tokens' | 'max_turn_requests';
  /** What the worker said at the end, for the task's summary. */
  text: string;
}

/**
 * Thrown by a worker runtime when a follow-up turn had a saved `sessionId` to resume, but
 * resuming it failed (missing/corrupt session or rejected resume). TaskRunner surfaces this
 * explicitly as a failed turn so the user can choose whether to continue in a fresh session.
 */
export class SessionResumeError extends Error {
  readonly detail?: string;

  constructor(detail?: string) {
    super(detail ? `Session resume failed: ${detail}` : 'Session resume failed');
    this.name = 'SessionResumeError';
    if (detail) this.detail = detail;
  }
}

export interface WorkerUpdateRun {
  ok: boolean;
  timedOut?: boolean;
  detail?: string;
}

export interface WorkerRuntime {
  /** The name tasks, cards and Settings show, such as `agy`, `pi`, or `codex`. */
  readonly name: string;
  /** Mechanical isolation tier of this runtime's shell/tool execution (`'host'` when omitted). */
  readonly isolation?: WorkerIsolation;
  /** How this runtime guards writes inside a detached/read-only worktree (`'detect'` when omitted). */
  readonly writeGuard?: WorkerWriteGuard;
  /** Native approval modes supported by this runtime (empty/omitted when it has no built-in approval). */
  readonly approvalModes?: () => readonly WorkerApprovalModeChoice[];
  /** Default native approval mode id used when the user has not picked one. */
  readonly defaultApprovalMode?: string;
  /** How `TaskBrief` should render for this runtime's capabilities (systemPrompt, native plan). */
  readonly briefProfile?: BriefRenderProfile;
  /** Why it cannot run now, such as no model set up; undefined when it can. */
  unavailable?(): string | undefined;
  /** Probe the installed CLI version string (such as `1.6.1`), or undefined when unknown. */
  version?(options?: { signal?: AbortSignal }): Promise<string | undefined>;
  /** Run this external CLI's official update command. */
  update?(options?: { signal?: AbortSignal }): Promise<WorkerUpdateRun>;
  /** Probe models and supported thinking levels exposed by this external CLI. */
  listModels?(options?: { signal?: AbortSignal }): Promise<WorkerModelCatalog>;
  run(turn: WorkerTurn): Promise<TurnResult>;
}

/** Optional per-runtime default model, thinking, and native approval mode persisted in Settings. */
export interface WorkerRuntimeConfig {
  model?: string;
  thinking?: string;
  approvalMode?: string;
}

export const workerConfigKey = (runtime: string) => `worker.config.${runtime}`;

export function readWorkerConfig(
  store: { setting(key: string): string | undefined },
  runtime: string,
): WorkerRuntimeConfig {
  const raw = store.setting(workerConfigKey(runtime));
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const rec = parsed as Record<string, unknown>;
    const model =
      typeof rec['model'] === 'string' && rec['model'].trim() ? rec['model'].trim() : undefined;
    const thinking =
      typeof rec['thinking'] === 'string' && rec['thinking'].trim()
        ? rec['thinking'].trim()
        : undefined;
    const approvalMode =
      typeof rec['approvalMode'] === 'string' && rec['approvalMode'].trim()
        ? rec['approvalMode'].trim()
        : undefined;
    return {
      ...(model ? { model } : {}),
      ...(thinking ? { thinking } : {}),
      ...(approvalMode ? { approvalMode } : {}),
    };
  } catch {
    return {};
  }
}

export function writeWorkerConfig(
  store: {
    setSetting(key: string, value: string): void;
    db: { prepare(sql: string): { run(...params: unknown[]): unknown } };
  },
  runtime: string,
  config: WorkerRuntimeConfig,
): void {
  const key = workerConfigKey(runtime);
  if (!config.model && !config.thinking && !config.approvalMode) {
    store.db.prepare('DELETE FROM setting WHERE key = ?').run(key);
    return;
  }
  store.setSetting(key, JSON.stringify(config));
}
