// The single source of the API and event spec. Clients use the types generated from it; edit this
// file, then run `pnpm --filter @quokka/protocol generate`.
import "@typespec/http";
import "@typespec/openapi";

using Http;
using OpenAPI;

/**
 * On this machine a request carries the daemon's API token, from `secrets/api-token` in the state
 * directory, or the browser's session cookie. Through a remote connection (Tailscale, Cloudflare)
 * only a paired device's credential is accepted: the app's token as a bearer token, or a browser's
 * `quokka_device` cookie.
 */
@useAuth(BearerAuth)
@service(#{ title: "Quokka" })
@server("http://127.0.0.1:4747/api", "The daemon on this machine; the web app is served at /")
@info(#{ version: "0.1.0" })
namespace Quokka;

/** What an action does to the world. Declared by the tool that performs it; never judged by content. */
enum EffectKind {
  readOnly: "read-only",
  localWrite: "local-write",
  externalWrite: "external-write",
  sendsAsUser: "sends-as-user",
  irreversible: "irreversible",
  money: "money",
  `public`: "public",
}

enum TaskStatus {
  queued: "queued",
  running: "running",
  /** Waiting on the user: an approval or a question. */
  waiting: "waiting",
  done: "done",
  failed: "failed",
  stopped: "stopped",
}

/** Where a task was started from, for context and jumping back. */
model TaskOrigin {
  kind: "assistant" | "needs-you" | "routine" | "manual";
  label: string;
  url?: string;
}

/** A follow-up instruction waiting to run once the task's current turn finishes. */
model QueuedInstruction {
  id: string;
  text: string;
  at: utcDateTime;
  /** Images or files attached to this queued follow-up instruction. */
  attachments?: ChatAttachment[];
}

/** Status of one planned step in a task's research/execution progress. */
enum TaskResearchPlanStatus {
  done: "done",
  current: "current",
  planned: "planned",
}

/** One step in a task's real execution plan (native runtime plan event or `.quokka/research.json`). */
model TaskResearchPlanStep {
  text: string;
  detail?: string;
  status: TaskResearchPlanStatus;
}

/** Kind of a source read during a task. */
enum TaskResearchSourceKind {
  doc: "doc",
  readme: "readme",
  web: "web",
  file: "file",
}

/** Reading progress of a source read during a task. */
enum TaskResearchSourceStatus {
  done: "done",
  partial: "partial",
}

/** One source (URL domain+path or file path) observed or reported during a task. */
model TaskResearchSource {
  /** Plain-text reference (URL domain + path without query/fragment, or file path). */
  ref: string;
  /** Validated `http://` or `https://` URL for clickable external verification when available. */
  url?: string;
  kind: TaskResearchSourceKind;
  note?: string;
  status?: TaskResearchSourceStatus;
}

/** Structured research progress, findings, caveat and sources for a task. */
model TaskResearch {
  plan?: TaskResearchPlanStep[];
  findings?: string[];
  caveat?: string;
  sources?: TaskResearchSource[];
  updatedAt: utcDateTime;
}

/** Structured concise result summary written when a task turn ends, for compact cards. */
model TaskResultSummary {
  /** One-sentence outcome conclusion (never truncated full prose), e.g. "修了 X，测试通过". */
  conclusion?: string;
  /** Number of workspace output files produced (for standalone tasks), when known. */
  outputFilesCount?: int32;
  /** Number of repository files changed in git diff (for repository tasks), when known. */
  changedFilesCount?: int32;
  /** Bounded list (up to 5) of output or changed file paths. */
  outputs?: string[];
  /** What the latest earlier rounds answered (up to 2, oldest first), so a follow-up's answer never hides them. */
  earlier?: TaskEarlierResult[];
}

/** The answer of one earlier round of a task, in one sentence. */
model TaskEarlierResult {
  /** The round it belongs to, counted from 1. */
  round: int32;
  conclusion: string;
}

/** Orthogonal closure stage of a task (zero domain hardcoding; pairs with the 6-word TaskStatus). */
enum TaskClosureStage {
  /** Current turn finished, but unsettled isolated deliverables or open goal steps await the user. */
  pendingNext: "pending-next",
  /** Handed off to an external wait condition (event source or routine check); out of Needs you. */
  watching: "watching",
  /** Truly settled (either self-settled or explicitly marked done by the user). */
  settled: "settled",
  /** Isolated deliverables discarded and cleaned by the user. */
  discarded: "discarded",
}

/** Universal in-task execution router for a data-driven dynamic next action. */
enum NextActionExecutor {
  /** Send instruction directly to the current task's worker (same workspace, session, and MCP gateway). */
  worker: "worker",
  /** Optional fast-path directly into an already-registered task product tool through ApprovalGate. */
  tool: "tool",
}

/** One data-driven candidate next action generated from task context (never auto-executed). */
model DynamicNextAction {
  id: string;
  /** Short verb phrase (DESIGN 12), e.g. "推送分支并创建 PR", "按方案一继续", "写入 Notion 复盘库". */
  label: string;
  /** One-line explanation of what will happen when clicked (DESIGN 1.3 & 12). */
  summary: string;
  executor: NextActionExecutor;
  /** Concrete instruction dispatched inside the task when clicked by the user. */
  instruction: string;
  /** Optional enabled capability or plugin hint shown quietly when a step uses one (e.g. "Notion", "飞书"). */
  capabilityHint?: string;
  /** True when the action is expected to cross an external boundary (shows confirmation hint/lock). */
  crossesBoundary?: boolean;
  /** Optional fast-path product tool binding (e.g. `task.push`) when an atomic tool already exists. */
  toolRef?: string;
  /** At most one primary=true per TaskClosure (DESIGN 10). */
  primary?: boolean;
}

/** Generic external wait condition attached while a task is in `watching`. */
model TaskWatch {
  kind: "event-source" | "routine-check";
  /** Plain-language summary of what is being waited on. */
  summary: string;
  /** Latest status detail (e.g. "CI 已通过" or "明晚 18:00 未回提醒"). */
  detail?: string;
  /** External object URL when applicable. */
  url?: string;
  /** Backing routine id when `kind` is `routine-check`. */
  routineId?: string;
  updatedAt: utcDateTime;
}

/** Universal post-turn closure and dynamic next-action state on a Task. */
model TaskClosure {
  stage: TaskClosureStage;
  /** One-line factual summary of current closure status. */
  headline: string;
  /** Short reason badge shown in the card header (e.g. "工作区有未落地改动", "需选定路线"). */
  reasonLabel?: string;
  /** Up to 3 human verification items reported by the worker. */
  pendingChecks?: string[];
  /** 0-3 data-driven candidate next actions. */
  nextActions: DynamicNextAction[];
  /** Present when `stage` is `watching`. */
  watch?: TaskWatch;
  /** Deduplicated Needs you review item id while `stage` is `pending-next`. */
  reviewItemId?: string;
  updatedAt: utcDateTime;
}

/** One concrete job the main assistant hands to a worker. */
/** One agent's part of a task that several agents work on in turn. */
model TaskAssignment {
  /** A few words naming this part, such as `起草方案`. */
  title: string;
  /** What this agent is asked to do. */
  instruction: string;
  /** The runtime doing this part. */
  runtime: string;
  `model`?: string;
  thinking?: string;
  /** The user asked to see this part's result before the next agent starts. */
  pauseAfter?: boolean;
  /** Runs at the same time as the part before it, in a copy of the workspace of its own. */
  together?: boolean;
  /** Runs in an isolated snapshot copy of the workspace even when alone; edits stay aside as a patch/folder. */
  isolation?: "shared" | "copy";
  /** Optional workspace-relative paths this agent should focus on. */
  focusPaths?: string[];
  /** Optional explicit constraints or non-goals for this part. */
  constraints?: string[];
}

/** An agent's part of a running task, and how far it is. */
model TaskAssignmentState extends TaskAssignment {
  /**
   * `current` is the part being worked on, waiting to be handed over, or where the task ended. With
   * agents working at the same time, every one that is not finished is `current`.
   */
  state: "pending" | "current" | "done";
}

model Task {
  id: string;
  title: string;
  /** What done looks like, in the user's words or the assistant's restatement. */
  goal: string;
  status: TaskStatus;
  /** The runtime doing the work, such as `agy`, `pi`, `codex`, or `claude`. */
  runtime: string;
  /** The model used by the worker for this task, when chosen or reported by the runtime. */
  `model`?: string;
  /** The thinking/reasoning level used by the worker for this task, when chosen or reported. */
  thinking?: string;
  createdAt: utcDateTime;
  updatedAt: utcDateTime;
  /** When the current or latest turn began, for live elapsed time without counting idle time. */
  startedAt?: utcDateTime;
  /** Total active duration in milliseconds across turns, once ended. */
  durationMs?: int64;
  /** What was done and why, once the task ends (latest turn's reply). */
  summary?: string;

  /** Structured concise result summary for compact cards (Today / Chat); full prose stays in `summary`. */
  resultSummary?: TaskResultSummary;

  /** What it is doing now, in one line, while it runs. */
  currentStep?: string;

  /** The repository it works on (owner/name or folder name; never an internal daemon path), and its branch. */
  repository?: string;

  branch?: string;

  /** Why it failed or stopped, for the user. */
  error?: string;

  /** How many turns this task has run. */
  turnCount?: int32;

  /**
   * How many rounds that is to the user: agents that started at the same time share one. Only when
   * it differs from `turnCount`.
   */
  roundCount?: int32;

  /** Whether the worker's session context is preserved across turns. */
  sessionKept?: boolean;

  /**
   * True when the latest follow-up or resume attempt failed because the worker could not resume
   * its saved session; the UI offers an explicit "continue in a new session" action.
   */
  sessionResumeFailed?: boolean;

  /** Delivery status of commits on a repository task's branch. */
  pushState?: "none" | "pending" | "pushed" | "unpushed";

  /** Number of commits on the branch not yet on the remote, when known. */
  unpushedCommits?: int32;

  /** Pull request URL opened from this task, once created. */
  prUrl?: string;

  /** Current state of the task's local workspace. */
  workspaceState?: "active" | "kept-unpushed" | "kept-dirty" | "cleaned";

  /** False when the task failed before obtaining a repository or workspace and cannot run again. */
  canRunAgain?: boolean;

  /**
   * True when a stopped task still has its local workspace intact and can be resumed in place
   * (with preserved workspace files and worker session context when available).
   */
  canResume?: boolean;

  /** Where the task came from. */
  origin?: TaskOrigin;

  /**
   * For a task several agents work on in turn: each one's part, in order. Absent for any other
   * task. A `waiting` task in `pending-next` with a part still `pending` waits for the user to
   * hand it over.
   */
  assignments?: TaskAssignmentState[];

  /** Follow-up instructions queued to run after the current turn ends. */
  queued?: QueuedInstruction[];

  /** Structured research progress (real plan steps), findings, caveat and read sources. */
  research?: TaskResearch;

  /** Aggregated token usage recorded for this task across its turns, when available. */
  usage?: TaskUsageSummary;

  /** Universal post-turn closure stage and data-driven dynamic next actions. */
  closure?: TaskClosure;

  /** The project the task's repositories came from, when it was started from one. */
  project?: string;

  /**
   * For a task on several repositories: each repository, in order. Absent for a task on one
   * repository (see `repository`) or none.
   */
  repositories?: TaskRepository[];
}

/** Where a repository comes from: a plugin that provides repositories, or a local repository. */
enum RepositorySource {
  provider: "provider",
  `local`: "local",
}

/** One repository of a task on several repositories (never a daemon path or a remote address). */
model TaskRepository {
  /** `owner/name` for a repository from a plugin, or the alias of a local repository. */
  name: string;
  source: RepositorySource;
  /** Whether the task may change this repository or only read it. */
  access: "write" | "readonly";
  /** The repository's folder inside the task's folder, as changed-file paths start with it. */
  folder?: string;
  /** The branch the task works on in this repository (writable repositories only). */
  branch?: string;
  /** Delivery status of this repository's commits. */
  pushState?: "none" | "pending" | "pushed" | "unpushed";
  /** Commits on the branch not yet on the remote, when known. */
  unpushedCommits?: int32;
}

enum TaskStepStatus {
  running: "running",
  done: "done",
  failed: "failed",
}

/** Semantic category for a worker tool step, enabling low-noise grouping in session timelines. */
enum TaskStepCategory {
  read: "read",
  search: "search",
  edit: "edit",
  command: "command",
  web: "web",
  mcp: "mcp",
}

/** Ephemeral streaming content kind for an active task turn (`event: task.draft`). */
enum TaskDraftKind {
  text: "text",
  thought: "thought",
  toolOutput: "tool_output",
}

/**
 * Ephemeral live streaming update for an active task turn, sent as SSE `event: task.draft` and
 * never persisted to the event log. When `?draft=delta` is negotiated, `delta` carries the
 * incremental suffix to append to the previous buffer for `(taskId, itemId)`.
 */
model TaskDraft {
  taskId: string;
  /** 1-based turn number this streaming item belongs to. */
  turn: int32;
  /** Stable identifier for this streaming segment or running tool step within the turn. */
  itemId: string;
  kind: TaskDraftKind;
  /** Full text so far (empty when `delta` is set); cleared when `done` is true. */
  text: string;
  /** Incremental suffix to append when `?draft=delta` is negotiated. */
  delta?: string;
  /** True once this streaming item finishes or is replaced by a persisted `TaskStep`. */
  done?: boolean;
}

/** One entry in a task's chronological record: a tool call, thinking block, narration text, or message. */
model TaskStep {
  id: int64;
  taskId: string;
  at: utcDateTime;
  kind: "tool" | "message" | "thought" | "text";
  /** Optional semantic tool category when `kind` is `"tool"`. */
  category?: TaskStepCategory;
  title: string;
  status: TaskStepStatus;
  /** The command, the change or the text; long tool output is cut while prose segments keep full text. */
  detail?: string;
  /** Which turn (1-based) this step belongs to. */
  turn?: int32;
  /** True when the step named a path outside the task's workspace, which a runtime's own sandbox may allow without asking. */
  outsideWorkspace?: boolean;
}

/** One raster image produced in a task's workspace during a turn. Served from `/tasks/{id}/image?path=...`. */
model TaskOutputImage {
  path: string;
  mimeType: ImageMimeType;
  bytes: int32;
  width?: int32;
  height?: int32;
}

/** One user-worker turn in a task's multi-turn iteration thread. */
model TaskTurn {
  num: int32;
  at: utcDateTime;
  finishedAt?: utcDateTime;
  prompt: string;
  reply?: string;
  /** Images or files attached by the user when starting or following up on this turn. */
  attachments?: ChatAttachment[];
  /** Newly produced raster images created in the task workspace during this turn (deduplicated against Markdown). */
  outputImages?: TaskOutputImage[];
  interruptedPrev?: boolean;
  /**
   * True when this follow-up turn (`num > 1`) started a fresh worker session instead of resuming
   * the prior session.
   */
  sessionFresh?: boolean;
  /** True when this turn was stopped by the user before finishing. */
  stopped?: boolean;
  /** True when this turn was started by the system "resume" action rather than a user message. */
  resumed?: boolean;
  /** The runtime that ran this turn. */
  runtime?: string;
  /** Which of the task's `assignments` this turn belongs to (0-based), for a task with several. */
  assignment?: int32;
  /** Token usage recorded for this turn, when available. */
  usage?: TaskUsageSummary;
}

/** One file saved in a task's workspace (especially standalone research/report tasks). */
model TaskFile {
  path: string;
  size: int64;
}

/** Text preview of one file from a task's workspace. */
model TaskFileContent {
  path: string;
  size: int64;
  content: string;
  truncated?: boolean;
}

/** The changes a task made in its workspace since its base commit. */
model TaskDiff {
  /** Short file summary (`git diff --stat`), empty when nothing changed. */
  stat: string;
  /** Unified diff patch, cut if very large. */
  patch: string;
  /** True when the patch was shortened to fit. */
  truncated?: boolean;
}

/** A task started directly by the user from Tasks or API. */
model NewTask {
  title: string;
  goal: string;
  /** A local git path, registered local alias, or GitHub `owner/name`; omitted runs standalone. */
  repository?: string;

  /** The branch to start from; the repository's current branch by default. */
  base?: string;

  /** Optional named project from Settings; brings its repositories by default. */
  project?: string;

  /** Optional explicit repository list for a multi-repository task. */
  repositories?: TaskRepositoryChoice[];

  /** Optional worker runtime name; uses the default in Settings when omitted. */
  runtime?: string;

  /** Optional model override for this task. */
  `model`?: string;

  /** Optional thinking/reasoning level override for this task. */
  thinking?: string;

  /** Optional uploaded attachment ids (at most 4) staged into the task workspace. */
  attachmentIds?: string[];
}

enum NeedsYouKind {
  approval: "approval",
  question: "question",
  review: "review",
  /** Something an event source reported, such as a GitHub review request. */
  event: "event",
}

/** What the product can do about an item by itself, offered as the item's own action. */
enum NeedsYouAction {
  /** Start a task that fixes a failed CI run. */
  fixCi: "fix-ci",
}

/** Something waiting on the user. */
model NeedsYouItem {
  id: string;
  kind: NeedsYouKind;
  title: string;
  /** In one line, why this needs the user. */
  why: string;
  createdAt: utcDateTime;
  taskId?: string;
  approvalId?: string;
  /** The event source, such as `github`. */
  source?: string;
  /** What the assistant suggests doing about it. */
  suggestion?: string;

  /** Where to see it, such as the pull request on GitHub. */
  url?: string;

  /** The repository it is about, such as `owner/name`. */
  repository?: string;

  action?: NeedsYouAction;

  /** Something Quokka found that cannot wait for the user to look: it sends a system notification. */
  notify?: boolean;
}

enum NeedsYouBatchAction {
  dismiss: "dismiss",
  done: "done",
  restore: "restore",
}

model NeedsYouBatchRequest {
  action: NeedsYouBatchAction;
  ids: string[];
}

model NeedsYouBatchResult {
  count: int32;
  failed: int32;
}

enum ApprovalAnswer {
  once: "once",
  /** For the rest of this task. */
  task: "task",
  always: "always",
  deny: "deny",
  /** For a task proposal: void this proposal and send revision feedback back to the assistant. */
  revise: "revise",
}

/** Machine-readable reason code explaining why the approval gate asked the user or auto-allowed an action (#183). */
enum ApprovalReasonCode {
  blockedByRule: "blocked_by_rule",
  autoAllowedWorkspace: "auto_allowed_workspace",
  autoAllowedReadOnly: "auto_allowed_read_only",
  autoAllowedGrant: "auto_allowed_grant",
  autoAllowedFullAccess: "auto_allowed_full_access",
  autoAllowedJudge: "auto_allowed_judge",
  autoAllowedUserRequest: "auto_allowed_user_request",
  autoAllowedWorkerAutonomous: "auto_allowed_worker_autonomous",
  confirmFloorPush: "confirm_floor_push",
  confirmFloorPublic: "confirm_floor_public",
  confirmFloorSendsAsUser: "confirm_floor_sends_as_user",
  confirmFloorIrreversible: "confirm_floor_irreversible",
  confirmFloorMoney: "confirm_floor_money",
  confirmFloorExternalWrite: "confirm_floor_external_write",
  confirmFloorRule: "confirm_floor_rule",
  proposalUnwatched: "proposal_unwatched",
  proposalRevised: "proposal_revised",
  askRule: "ask_rule",
  concurrentRepoTask: "concurrent_repo_task",
  autoHighRisk: "auto_high_risk",
  autoIntentMismatch: "auto_intent_mismatch",
  autoNoIntent: "auto_no_intent",
  autoJudgeFailed: "auto_judge_failed",
  askMode: "ask_mode",
  noStandingGrant: "no_standing_grant",
  workerReadOutside: "worker_read_outside",
  workerWriteOutside: "worker_write_outside",
  workerProtectedWrite: "worker_protected_write",
  workerShellCommand: "worker_shell_command",
  workerCommandOutside: "worker_command_outside",
  workerNetworkAccess: "worker_network_access",
  workerExtraPermissions: "worker_extra_permissions",
  workerExternalTool: "worker_external_tool",
  workerSwitchMode: "worker_switch_mode",
  workerWorkspaceWrite: "worker_workspace_write",
}

/** Final or current audit outcome of a task proposal. */
enum TaskProposalOutcome {
  waiting: "waiting",
  autoStarted: "auto_started",
  approved: "approved",
  revised: "revised",
  skipped: "skipped",
  expired: "expired",
  `void`: "void",
}

/** Lifecycle of a structured task proposal in the conversation. */
enum TaskProposalState {
  waiting: "waiting",
  /** User pressed 开始 and the task was created. */
  started: "started",
  /** User pressed 改一下 and sent revision feedback back to the assistant; this proposal is void. */
  revised: "revised",
  /** User pressed 先不用; no task was created. */
  skipped: "skipped",
  /** Nobody answered in an unattended routine. */
  expired: "expired",
  /** Cancelled or voided before starting. */
  `void`: "void",
}

/** Structured fields for a task proposal (`start_task`) shown as a handoff card in chat. */
model TaskProposal {
  /** Approval id backing this proposal (answer via `POST /approvals/{id}/decision`). */
  approvalId: string;
  /** Short task title shown at the top of the handoff card. */
  title: string;
  /** Worker runtime name, such as `codex`, `pi`, or `agy`. */
  runtime: string;
  /** Worker model when specified on the task or configured for the runtime. */
  `model`?: string;
  /** Worker thinking/reasoning level when specified or configured. */
  thinking?: string;
  /** Target repository (`owner/name`) for repository tasks; omitted for non-repository tasks. */
  repository?: string;
  /** Planned new branch name for repository tasks; omitted for non-repository or detached inspection tasks. */
  branch?: string;
  /** The project the repositories come from, for a task on several repositories started from one. */
  project?: string;
  /** For a task on several repositories: each one and whether the task may change it. */
  repositories?: TaskRepository[];
  /** For a task several agents work on in turn: each one's part, in order. */
  assignments?: TaskAssignment[];
  /** Display location: repository slug, local project/directory label, or standalone workspace. */
  where: string;
  /** True when edits happen directly inside an in-place host directory with no git branch isolation. */
  inPlaceWrite?: boolean;
  /** One-sentence summary of what the worker will do ("要做什么"). */
  summary: string;
  /** Full goal handed to the worker if started. */
  goal: string;
  /** Optional read-only reference context or recent conversation excerpt preview attached to this task (never folded into approval intent). */
  context?: string;
  /** Actions expected to ask the user first ("会先问你"), derived from daemon permission rules. */
  willAsk: string[];
  /** Compact labels of context attached to this task ("带入"), such as memory, attachments, referenced tasks, or skills. */
  contextItems?: string[];
  /** Live proposal state so the UI renders either the waiting card or the settled result line. */
  state: TaskProposalState;
  /** Created task id once started. */
  taskId?: string;
  /** User's revision feedback when they chose "改一下". */
  feedback?: string;
  /** When the proposal was settled (started, revised, skipped, expired, or void). */
  settledAt?: utcDateTime;
  /** Machine-readable reason code explaining why this proposal required confirmation. */
  reasonCode?: ApprovalReasonCode;
  /** Optional sanitized supplementary detail (e.g. approval model explanation); never contains internal paths or secrets. */
  reason?: string;
  /** Approval mode in effect when this proposal was evaluated. */
  approvalMode?: ApprovalMode;
}

enum ApprovalState {
  waiting: "waiting",
  approved: "approved",
  denied: "denied",
  /** Nobody was watching and it ran out of time; nothing happened. */
  expired: "expired",
  /** The world changed before it ran; a new card replaces it. */
  `void`: "void",
}

/** The external comment or message being replied to (plain text only, never rendered as Markdown/HTML or passed as model instructions). */
model ApprovalReplyTo {
  /** Author name when known; UI falls back to 「对方」 when omitted. */
  author?: string;
  /** Plain-text excerpt of the original comment or message. */
  text: string;
  /** Optional public URL of the original comment or thread. */
  url?: string;
}

/** A worker or product tool asking before an action with an effect. Binds one prepared operation. */
model Approval {
  id: string;
  taskId: string;
  runtime: string;
  /** A verb and an object, in plain words: "Push branch fix-ci to origin". */
  what: string;
  /** The target: repository, person, service, path. */
  where: string;
  /** The exact content or change. For a confirm-floor action, the full content. */
  preview: string;
  /** One short reason it asks. */
  why: string;
  /** Machine-readable reason code explaining why this card asked the user. */
  reasonCode?: ApprovalReasonCode;
  /** Approval mode in effect when this card was raised. */
  approvalMode?: ApprovalMode;
  effect: EffectKind;
  reversible: boolean;
  /** Sending on the user's behalf, payments, deleting cloud data, public posting, credential changes. */
  confirmFloor: boolean;
  /** The answers offered. A confirm-floor approval never offers `always`. */
  answers: ApprovalAnswer[];
  state: ApprovalState;
  createdAt: utcDateTime;
  /** Only for a task nobody is watching; it expires without acting. */
  expiresAt?: utcDateTime;
  /** Once answered: the answer given. */
  answer?: ApprovalAnswer;
  /** Once answered: `user`, or how it was settled without one. */
  decidedBy?: string;
  decidedAt?: utcDateTime;
  /**
   * A confirm-floor card whose content the user may change before confirming, such as the text of
   * a reply. The confirmed text is exactly what runs.
   */
  editable?: boolean;
  /** Confirmed with text the user changed; `preview` is then the text that ran. */
  edited?: boolean;
  /** Structured task proposal details when this approval is a `start_task` handoff card. */
  proposal?: TaskProposal;
  /** The external comment or message this approval replies to, when applicable. */
  replyTo?: ApprovalReplyTo;
  /** True when this card belongs to a suspended unattended run that resumes automatically upon decision. */
  deferred?: boolean;
  /**
   * When raised during an isolated routine check rather than the visible main conversation: the
   * routine's id and title. Absent for main-conversation and worker-task approvals.
   */
  routineId?: string;
  routineTitle?: string;
}

model ApprovalDecision {
  answer: ApprovalAnswer;
  /**
   * Only for `once` on an editable card: the content as the user changed it. It replaces the
   * preview and is exactly what runs.
   */
  content?: string;
  /**
   * Only for `revise` on a task proposal card: the user's requested changes, sent back to the
   * assistant so it can propose an updated task.
   */
  feedback?: string;
  /**
   * Only for `once` on a task proposal card listing several repositories: the repositories the
   * user kept, each changed or only read, for this task alone. Only repositories already on the
   * card; at least one must be changed.
   */
  repositories?: TaskRepositoryChoice[];
}

/** One repository kept on a task proposal card, and whether this task may change it. */
model TaskRepositoryChoice {
  name: string;
  access: "write" | "readonly";
}

enum ChatRole {
  user: "user",
  assistant: "assistant",
  /** Said by the product, not the assistant: an approved action ran, or was denied. */
  notice: "notice",
}

/** Outcome of one tool call in the assistant's conversation. */
enum ChatActivityStatus {
  running: "running",
  done: "done",
  failed: "failed",
  waiting: "waiting",
}

/** An object a tool call read or acted on, so the UI can open it in context (DESIGN 2). */
model ChatActivityTarget {
  kind: "task" | "url";
  /** For `task`: the task id. */
  id?: string;
  /** For `url`: a public http(s) URL. */
  url?: string;
}

/** One product tool the assistant used while replying, in plain words. */
model ChatActivity {
  /** The tool, such as `list_tasks`. */
  tool: string;
  /** What it did, for the user: "查看了任务列表". */
  label: string;
  /** Outcome once it finished (or `running` in a live draft). */
  status?: ChatActivityStatus;
  /** When this step started, while `status` is `running`, for live elapsed timers. */
  startedAt?: utcDateTime;
  /** How long the call took, in milliseconds. */
  durationMs?: int32;
  /** Short, user-readable inline note (such as "12 个任务" or "5 条结果"). */
  note?: string;
  /** Short, redacted summary shown when expanded (such as task status/runtime or failure reason). */
  detail?: string;
  /** Optional target to open directly in context. */
  target?: ChatActivityTarget;
  /** Approval id when this step raised an approval card, so the UI stops showing a waiting mark once settled. */
  approvalId?: string;
}

/** Supported MIME types for conversation image attachments. */
alias ImageMimeType = "image/png" | "image/jpeg" | "image/webp" | "image/gif";

/** An image or file attached to a conversation message. Served from `/assistant/attachments/{id}`. */
model ChatAttachment {
  id: string;
  /** `image` for inline images; `file` for text, data, code, or PDF files. Absent on older records (treated as `image`). */
  kind?: "image" | "file";
  /** Original sanitized filename, when supplied on upload. */
  filename?: string;
  mimeType: string;
  bytes: int32;
  width?: int32;
  height?: int32;
}

/** One message in the conversation with the main assistant. */
model ChatMessage {
  id: int64;
  at: utcDateTime;
  role: ChatRole;
  text: string;
  /** Images or files attached to this message (user uploads, inline task outputs, or MCP image results). */
  attachments?: ChatAttachment[];
  /** For an assistant message: the product tools it used. */
  activity?: ChatActivity[];
  /** For an assistant message that could not finish: why, for the user. */
  error?: string;
  /** Tasks this message started or is about, for links. */
  taskIds?: string[];
  /** For a message a routine said, such as the daily brief, a reminder, or a check trigger. */
  routineId?: string;
  routineTitle?: string;
  routineKind?: RoutineKind;
  /** For a user message: the card or Needs you item it asks about. */
  about?: ChatAbout;
  /** For a user message: explicit project/repository and/or skill references picked in the composer. */
  refs?: ChatRefs;
  /** Task proposals raised by this assistant turn, kept with live state for inline result lines. */
  proposals?: TaskProposal[];
}

/** A project or cached provider repository explicitly referenced from the composer. */
model ChatRefProject {
  kind: "project" | "repository";
  /** Project id (when `kind` is `"project"`) or `owner/name` (when `kind` is `"repository"`). */
  id: string;
  /** Display snapshot kept on the message so history stays readable after renames or removals. */
  name: string;
}

/** An enabled skill explicitly referenced from the composer. */
model ChatRefSkill {
  id: string;
  name: string;
}

/** Explicit structured references attached by the user from the composer. */
model ChatRefs {
  project?: ChatRefProject;
  skills?: ChatRefSkill[];
}

/** What a user message is about, shown with it. */
model ChatAbout {
  kind: "approval" | "item" | "task" | "message" | "report";
  /** For a routine report: `<routineId>/<runId>`. */
  id: string;
  /** The card's verb and object, the item's title, the task's title, the report's routine and time, or a short summary of the quoted message. */
  title: string;
}

/** The conversation and whether the assistant can take a message. */
model AssistantState {
  /** The model behind it, such as `pi · openrouter/deepseek-chat`; absent until it is set up. */
  runtime?: string;
  /** Whether the current model accepts image input; absent until a model is set up. */
  vision?: boolean;
  /** Replying now; a new message waits until it is done or stopped. */
  replying: boolean;
  /** The latest messages, oldest first. */
  messages: ChatMessage[];
}

model NewChatMessage {
  text: string;
  /** Uploaded attachment ids (at most 4). When set, `text` may be empty. */
  attachmentIds?: string[];
  /**
   * A card, Needs you item, task, routine report, or earlier message the message asks about or replies to. The
   * assistant is told what it is; the user sees its title with the message. A question about a
   * card does not decide it.
   */
  about?: {
    approvalId?: string;
    itemId?: string;
    taskId?: string;
    messageId?: int64;
    /** One recorded run of a routine (PRODUCT 3.3): the conversation holds it only once asked about. */
    report?: {
      routineId: string;
      runId: string;
    };
  };
  /** Explicit structured references picked in the composer (at most 1 project/repository and 3 enabled skills). */
  refs?: {
    projectId?: string;
    repository?: string;
    skillIds?: string[];
  };
}

/**
 * The reply so far, while it streams. Sent on the event stream as an `event: draft` message with
 * no `id`: drafts are not kept, and a client that reconnects gets the finished message instead.
 * When the stream is opened with `?draft=delta`, incremental text extensions carry `delta` with an
 * empty `text` and clients append `delta` to their current draft buffer; snapshots and clears omit
 * `delta` and replace the buffer with `text`.
 */
model ChatDraft {
  text: string;
  /** Incremental suffix to append to the previous draft text when `?draft=delta` is negotiated. */
  delta?: string;
  /** Quiet status while thinking or running a tool before text arrives. */
  status?: string;
  /** Tool calls started or finished in the current streaming turn. */
  activity?: ChatActivity[];
}

model ChatMessageAdded {
  type: "assistant.message";
  message: ChatMessage;
}

model AssistantReplying {
  type: "assistant.replying";
  replying: boolean;
}

enum RoutineKind {
  /** The daily brief: what happened since the last one, put together by the product. */
  brief: "brief",
  /** Says something at a time. */
  reminder: "reminder",
  /** The assistant carries out the routine's instruction; nobody is watching, so cards expire. */
  check: "check",
}

model ScheduleOnce {
  type: "once";
  at: utcDateTime;
}

model ScheduleDaily {
  type: "daily";
  /** HH:MM on this machine's clock. */
  time: string;
  /** Monday to Friday only. */
  weekdays: boolean;
  /** Only on these days of the week, Monday 1 to Sunday 7; absent means every day `weekdays` allows. */
  days?: int32[];
}

model ScheduleEvery {
  type: "every";
  /** At least 15. */
  minutes: int32;
}

@discriminated(#{ envelope: "none", discriminatorPropertyName: "type" })
union RoutineSchedule {
  once: ScheduleOnce,
  daily: ScheduleDaily,
  every: ScheduleEvery,
}

/** Outcome of one recorded routine run. */
enum RoutineRunStatus {
  done: "done",
  failed: "failed",
  missed: "missed",
}

/** Summary of one recorded routine run, returned in paginated run lists. */
model RoutineRunSummary {
  id: string;
  routineId: string;
  startedAt: utcDateTime;
  finishedAt: utcDateTime;
  status: RoutineRunStatus;
  /** One-line conclusion shown at the top of the report ("先看结论"). */
  summary: string;
  /** Failure reason when `status` is `"failed"`. */
  error?: string;
  /** True until the user opens/reads this run on any device; missed and quiet runs are never unread. */
  unread: boolean;
  /** True when a quiet-when-OK check finished with nothing notable to report. */
  quiet?: boolean;
  /** When this run was first marked read. */
  readAt?: utcDateTime;
}

/** Full detail of one recorded routine run, including its Markdown body. */
model RoutineRun extends RoutineRunSummary {
  /** Full Markdown report content. */
  content: string;
}

/** Paginated list of runs for one routine, newest first. */
model RoutineRunPage {
  /** Newest first. */
  runs: RoutineRunSummary[];
  /** Pass as `before` for older runs; unset when no older runs remain. */
  nextBefore?: string;
}

/** The one report a routine shows in the Quokka panel, however often it ran (DESIGN 2). */
model RoutineReport {
  runId: string;
  at: utcDateTime;
  status: RoutineRunStatus;
  /** One-line conclusion, or why it failed. */
  summary: string;
  unread: boolean;
  /** True when a quiet-when-OK check found nothing notable. */
  quiet?: boolean;
}

/** A task that starts by itself on a schedule (PRODUCT 3.3). */
model Routine {
  id: string;
  title: string;
  kind: RoutineKind;
  schedule: RoutineSchedule;
  /** The schedule in words, such as "工作日 09:00". */
  when: string;
  /** What a reminder says, or what a check asks the assistant to do. Empty for the brief. */
  text: string;
  enabled: boolean;
  /** For checks: record the run without marking it as a new report when nothing notable changed. */
  quietWhenOk?: boolean;
  /** For the brief: the user has seen its time and kept or changed it. */
  confirmed: boolean;
  nextRunAt?: utcDateTime;
  lastRunAt?: utcDateTime;
  lastStatus?: "done" | "failed" | "missed";
  /** What came of the last run, for the user. */
  lastResult?: string;
  /** Id of the latest recorded run, for opening its report directly. */
  lastRunId?: string;
  /** True while any report of this routine has not been read yet, even after later quiet runs. */
  hasUnreadRun?: boolean;
  /** For the brief and checks: the newest unread report, or the newest run when all are read. */
  report?: RoutineReport;
  /** True while this routine is currently carrying out a run. */
  running?: boolean;
  /** When the current run started, while `running` is true. */
  runningSince?: utcDateTime;
  /** Optional plain-language condition under which this check automatically settles and stops. */
  stopCondition?: string;
  /** Optional hard expiration timestamp after which this check archives itself. */
  expiresAt?: utcDateTime;
  /** Compact summary of the last observed world state (updated even on quiet runs). */
  lastStateSummary?: string;
  createdAt: utcDateTime;
}

/** What the user changes on a routine. */
model RoutineChange {
  enabled?: boolean;
  schedule?: RoutineSchedule;
  /** For checks: stay quiet when nothing notable changed. */
  quietWhenOk?: boolean;
  /** Keep the brief's time as it is. */
  confirmed?: boolean;
  /** Optional plain-language stop condition for a check routine. */
  stopCondition?: string;
  /** Optional expiration timestamp for a check routine. */
  expiresAt?: utcDateTime;
}

model RoutineUpdated {
  type: "routine.updated";
  routine: Routine;
}

model RoutineRemoved {
  type: "routine.removed";
  id: string;
}

/** How hard a model thinks before it answers. Each model supports only some of these. */
enum ThinkingLevel {
  off,
  minimal,
  low,
  medium,
  high,
  xhigh,
  max,
}

/** A built-in OpenAI-compatible gateway preset (Magpie, Ollama, LM Studio, or custom). */
model GatewayPreset {
  id: string;
  /** Pre-filled OpenAI-compatible base URL when the user has not saved one; absent for custom. */
  defaultBaseUrl?: string;
}

/** The main assistant's model, as set up. The key itself is never returned. */
model AssistantSetup {
  provider?: string;
  `model`?: string;
  /** Also used by the pi worker. Unset until saved once: the model's lowest level is used. */
  thinking?: ThinkingLevel;
  /** Absent for an API key. */
  auth?: "subscription" | "gateway";
  /** Active gateway base URL when `auth` is `"gateway"`. */
  baseUrl?: string;
  /** The model in use has its key, sign-in, or gateway URL ready. */
  hasKey: boolean;
  /** The providers a key is kept for; picking one of them needs no key. The keys are never returned. */
  keys: string[];
  /** The subscriptions signed in to through pi. The sign-ins are never returned. */
  signedIn: string[];
  /** Models set up before, to switch back to, in the order first saved; the one in use is among them. */
  saved: SavedModel[];
  /** Optional saved model used for fast background jobs (approval judge, triage, closure suggestions, history summaries); always runs with thinking off. Absent means follow the main assistant model. */
  fastModel?: SavedModel;
  /** The API-key providers that can be picked. */
  providers: string[];
  /** The providers whose subscription pi can sign in to. */
  subscriptions: string[];
  /** OpenAI-compatible gateway presets (Magpie, Ollama, LM Studio, custom). */
  gateways: GatewayPreset[];
  /** Saved gateway base URLs keyed by gateway id. */
  gatewayUrls: Record<string>;
  /** Gateway ids that have an optional API key stored. The keys are never returned. */
  gatewayKeys: string[];
  /** A sign-in under way, or why the last one failed. */
  signIn?: AssistantSignIn;
}

/** A model the user set up once. Switching back to it keeps its thinking level. */
model SavedModel {
  provider: string;
  `model`: string;
  thinking?: ThinkingLevel;
  /** Absent for an API key. */
  auth?: "subscription" | "gateway";
}

/** Set or clear the optional background fast model. Omit provider/model to follow the main assistant model. */
model FastModelChange {
  provider?: string;
  `model`?: string;
  /** Absent for an API key. */
  auth?: "key" | "subscription" | "gateway";
}

/** What a subscription sign-in asks back. */
model SignInQuestion {
  /** code: the code or address the vendor's page shows once signed in, pasted back. */
  kind: "code" | "text" | "secret" | "select";
  /** pi's own wording, in English: shown as the vendor's instruction under the product's copy. */
  message: string;
  placeholder?: string;
  options?: SignInOption[];
}

model SignInOption {
  id: string;
  label: string;
}

/** Signing in to a subscription through pi, step by step. */
model AssistantSignIn {
  provider: string;
  step: "starting" | "link" | "code" | "waiting" | "failed";
  /** The vendor's sign-in page (link), or where to enter the code (code). */
  url?: string;
  /** The code to enter on the vendor's page. */
  code?: string;
  question?: SignInQuestion;
  /** Why it failed, in plain words. */
  reason?: string;
  /** The technical cause, folded away. */
  detail?: string;
}

/** Start signing in to a subscription. */
model SignInStart {
  provider: string;
}

/** Answer what the sign-in asked. */
model SignInReply {
  answer: string;
}

enum ApprovalMode {
  ask,
  /** The approval model lets through what fits the user's request and asks about the rest. */
  auto,
  full,
}

model ApprovalSetup {
  mode: ApprovalMode;
  /** Auto can be picked only once the main assistant's model is set up, which it judges with. */
  auto: boolean;
}

/** One native approval mode offered by an external worker runtime. */
model WorkerApprovalModeChoice {
  id: string;
  label: string;
  description: string;
}

/** A worker runtime tasks can use, such as agy, pi, codex, or claude. */
model WorkerChoice {
  name: string;
  /** Why it cannot run now, such as not installed or not configured; unset when it can. */
  unavailable?: string;
  /** Installed CLI version when detected (such as `1.6.1`). */
  version?: string;
  /** Configured default model override for this runtime; unset follows the CLI's own default. */
  `model`?: string;
  /** Configured default thinking/reasoning override for this runtime; unset follows the CLI's own default. */
  thinking?: string;
  /** Configured native approval mode id for this runtime; unset uses `defaultApprovalMode`. */
  approvalMode?: string;
  /** Default native approval mode id used when `approvalMode` is unset. */
  defaultApprovalMode?: string;
  /** Available native approval modes; omitted or empty when this runtime has no built-in approval mechanism. */
  approvalModes?: WorkerApprovalModeChoice[];
  /** Whether this runtime supports choosing a model or thinking level in Settings. */
  configurable?: boolean;
  /** Whether this runtime supports updating its CLI from Settings. */
  updatable?: boolean;
  /** True while this runtime's CLI update is currently running on the daemon. */
  updating?: boolean;
  /** When the current CLI update started, while `updating` is true. */
  updatingSince?: utcDateTime;
}

/** Result of running an external worker CLI's official update command. */
model WorkerUpdateResult {
  runtime: string;
  /** Installed CLI version before running update, when known. */
  previousVersion?: string;
  /** Installed CLI version after running update, when known. */
  version?: string;
  /** True when the installed version changed after updating. */
  updated: boolean;
  /** Short human-readable summary of the update result. */
  message: string;
}

/** One model reported by an external worker runtime, with the thinking levels it supports. */
model WorkerModelChoice {
  id: string;
  name: string;
  /** Provider id when the runtime groups models by provider (such as pi). */
  provider?: string;
  /** Supported thinking/reasoning levels for this model; empty when fixed or unsupported. */
  thinking: string[];
  /** Runtime's default thinking/reasoning level for this model, when known. */
  defaultThinking?: string;
  /** True when this model is the external CLI's current default. */
  isDefault?: boolean;
  /** Whether this model accepts image input, when known. */
  vision?: boolean;
}

/** Dynamic catalog of models and thinking levels probed from one external worker runtime. */
model WorkerModelCatalog {
  runtime: string;
  supported: boolean;
  /** The external CLI's own configured default model, when known. */
  currentModel?: string;
  /** The external CLI's own configured default thinking/reasoning level, when known. */
  currentThinking?: string;
  models: WorkerModelChoice[];
  /** Non-fatal probe error (such as not signed in to the external CLI). */
  error?: string;
}

/** Update one worker runtime's default model, thinking, and native approval mode. Pass null to reset a field. */
model WorkerConfigChange {
  `model`?: string | null;
  thinking?: string | null;
  approvalMode?: string | null;
}

/** An additional external agent CLI detected on this machine (not yet wired as a worker). */
model DetectedAgent {
  /** Short CLI name such as `claude`, `opencode` or `gemini`. */
  name: string;
  /** Whether the CLI executable was found on PATH or common install locations. */
  installed: boolean;
}

model WorkerSetup {
  /** The worker a task uses when it names none. */
  runtime: string;
  runtimes: WorkerChoice[];
  /** Additional external agent CLIs scanned on this machine (claude, opencode, gemini). */
  detected?: DetectedAgent[];
}

model WorkerChange {
  runtime: string;
}

/** Cleaning up after tasks. Off until the user turns it on. */
model CleanupSetup {
  /**
   * Days after a task ends before its workspace and branch are removed (1 to 90), when nothing
   * would be lost. Unset: workspaces are never removed.
   */
  workspaceDays?: int32;
}

/** Without `workspaceDays`, cleanup is turned off. */
model CleanupChange {
  workspaceDays?: int32;
}

/** Standing permission from a "for this task" or "always" answer. */
model Grant {
  id: int32;
  /** The action answered, in plain words. */
  what: string;
  where: string;
  /** Set for "for this task"; unset for "always". */
  taskId?: string;
  taskTitle?: string;
  createdAt: utcDateTime;
  /** A sentence of the user's profile memory naming the program this grant runs, so a preference and a grant that disagree show side by side. Informational only; the gate never reads memory. */
  memoryNote?: GrantMemoryNote;
}

/** Where the user's own profile memory names the program a grant runs (#204). */
model GrantMemoryNote {
  /** The program the grant's command runs, such as `npx`. */
  program: string;
  /** The memory sentence that names it, shortened when long. */
  text: string;
  /** The memory node it came from, such as `user/profile`. */
  uri: string;
}

/** Rule created via "ask me next time" from the audit record; forces matching actions to ask. */
model AskRule {
  id: int32;
  /** Tool matched by this rule, such as `git.push`, `web.fetch`, or `pi.bash`. */
  tool: string;
  /** Optional narrower scope when restricted beyond tool name. */
  scope?: string;
  /** Plain-word description of the action this rule came from. */
  what: string;
  target?: string;
  auditId?: int32;
  createdAt: utcDateTime;
}

enum DeviceKind {
  /** A browser, such as the phone's, with an HttpOnly cookie. */
  browser,
  /** The phone app, with a token it keeps in the system keychain. */
  app,
  /** The desktop app, with a token encrypted by the OS keychain/DPAPI. */
  desktop,
}

/** A device paired with this daemon. Each is allowed on its own and removed on its own. */
model Device {
  id: string;
  /** The name it gave when it paired, such as "iPhone · Safari". */
  name: string;
  kind: DeviceKind;
  pairedAt: utcDateTime;
  lastSeenAt?: utcDateTime;
  /** The connection it was last seen through, such as `tailscale`. */
  lastVia?: string;
}

enum PairingStatus {
  /** Waiting for a device to open the link. */
  open,
  /** A device opened it and waits to be allowed. */
  waiting,
}

/** The pairing in progress; there is at most one. */
model Pairing {
  id: string;
  status: PairingStatus;
  expiresAt: utcDateTime;
  /** The name the device gave, once it waits to be allowed. */
  deviceName?: string;
}

/** A pairing just opened. Its secret is in this response only; the daemon keeps a hash. */
model OpenedPairing {
  id: string;
  expiresAt: utcDateTime;
  /** The link a device opens, with the secret after `#` so it never reaches a server log. */
  url: string;
  /** The connection the link goes through. */
  via: ConnectorName;
}

enum ConnectorStatus {
  /** Not installed on this computer. */
  missing,
  /** Installed but not running or not signed in. */
  stopped,
  /** HTTPS certificates are turned off for the tailnet. */
  noHttps,
  /** Port 443 already serves something else; Quokka leaves it alone. */
  busy,
  off,
  on,
  failed,
}

/**
 * Tailscale Serve: private to the user's tailnet. Cloudflare Tunnel: Cloudflare terminates TLS and
 * can read what it carries, and the hostname is reachable from the whole internet.
 */
alias ConnectorName = "tailscale" | "cloudflare";

/** A way devices reach the daemon from elsewhere, through a network the user already has. */
model Connector {
  name: ConnectorName;
  status: ConnectorStatus;
  /** Where devices reach the daemon through it, such as https://desk.tail1234.ts.net. */
  url?: string;
  /**
   * Reachable from the whole internet (Tailscale Funnel, or Cloudflare while on), not only the
   * user's own devices.
   */
  `public`: boolean;
  /** What went wrong, for the user. */
  reason?: string;
  /** Cloudflare: the hostname the user routed to this computer, kept while the tunnel is off. */
  hostname?: string;
  /** Cloudflare: a tunnel token is saved, so Quokka runs `cloudflared` itself. */
  hasToken?: boolean;
  /** Cloudflare: where the tunnel's hostname must point, such as http://127.0.0.1:4747. */
  target?: string;
}

model DevicesSetup {
  /** Newest first. */
  devices: Device[];
  /** The device this request came from; unset on the computer Quokka runs on. */
  thisDevice?: string;
  pairing?: Pairing;
  connections: Connector[];
}

model ConnectionChange {
  on: boolean;
  /**
   * Cloudflare, when turning on: the public hostname routed to http://127.0.0.1:<port>, such as
   * quokka.example.com. Unset keeps the saved one. Quick tunnels (trycloudflare.com) are refused.
   */
  hostname?: string;
  /**
   * Cloudflare, when turning on: the tunnel's token, so Quokka runs
   * `cloudflared tunnel run` itself. Unset keeps the saved one; empty removes it, for a tunnel the user runs as a
   * service. Never shown again or recorded.
   */
  token?: string;
}

/** What a device sends when it opens a pairing link. */
model PairRequest {
  /** The secret from the link. */
  secret: string;
  /** Up to 60 characters. */
  name: string;
  kind: DeviceKind;
}

/** Proves it is the same device when it asks whether it was allowed. */
model PairClaim {
  claim: string;
}

model PairResult {
  status: "waiting" | "allowed" | "denied" | "expired";
  /** Once allowed. */
  device?: Device;
  /** Once allowed, for the app only; a browser gets the `quokka_device` cookie instead. */
  token?: string;
}

/** Optional choice of remote connection when opening a pairing. */
model OpenPairingRequest {
  via?: ConnectorName;
}

/** Status of an event source feeding Needs you, such as GitHub. */
model SourceStatus {
  name: string;
  status: "idle" | "ok" | "error";
  detail?: string;
  checkedAt?: utcDateTime;
}

/**
 * A plugin the user can turn on: something that reaches an outside service or another program,
 * such as GitHub (PRODUCT 7). What it reaches is shown before it is turned on.
 */
model PluginState {
  /** Lowercase, such as `github`; also the source of its Needs you items. */
  id: string;
  name: string;
  summary: string;
  on: boolean;
  /** The command-line programs it runs, such as `gh`. */
  programs: string[];
  /** The services it reaches, such as `github.com`. */
  services: string[];
  /** The kinds of effect its tools and actions have. */
  effects: EffectKind[];
  /** Its event source's or channel's health, while it is on and has one. */
  health?: SourceStatus;
  /** What the user fills in. */
  fields?: PluginField[];
  /** For a plugin that answers one person on an outside service, such as Feishu. */
  binding?: PluginBinding;
  /** For a plugin that can be set up in one step, such as creating a Feishu app by scanning. */
  setup?: PluginSetup;
  /** True for a custom remote MCP plugin added by the user, which can be removed in Settings. */
  removable?: boolean;
}

/**
 * A one-step setup: the user scans `url` with the service's own app (`scan`, the default) or opens
 * it in a browser for OAuth (`browser`). Once done, its values are kept, any person is bound, and
 * the plugin is on.
 */
model PluginSetup {
  /** The button, in plain words. */
  label: string;
  /** What will happen, in plain words. */
  hint: string;
  /** How `url` is opened: `scan` shows a QR code, `browser` opens a link directly. */
  mode?: "scan" | "browser";
  /** A setup is under way. */
  running?: boolean;
  /** The link to scan or open, once ready. */
  url?: string;
  expiresAt?: utcDateTime;
  /** Why the last setup did not finish, for the user. */
  failed?: string;
}

model PluginField {
  key: string;
  label: string;
  kind: "text" | "secret" | "choice";
  options?: PluginFieldOption[];
  hint?: string;
  /** The kept value of a text or choice field. Never set for a secret. */
  value?: string;
  /** Whether a value is kept; for a secret, the only thing Settings learns. */
  set: boolean;
}

model PluginFieldOption {
  value: string;
  label: string;
}

/** Who the plugin answers, or the one-time code that binds them. */
model PluginBinding {
  /** Where to send the code, in plain words. */
  hint: string;
  /** Who is bound: their name, or their id there when it has none. */
  bound?: string;
  /** The open code, while one is open; it works once. */
  code?: string;
  expiresAt?: utcDateTime;
}

model PluginChange {
  on: boolean;
}

/** New values by field key. An empty secret keeps the kept one; an empty text clears it. */
model PluginConfigChange {
  values: Record<string>;
}

/** A user-added MCP server — remote Streamable HTTP or local stdio command (non-official: every tool starts at external-write). */
model NewCustomMcpPlugin {
  /** Short display name, up to 60 characters. */
  name: string;
  /** Transport kind (`http` when omitted for backwards compatibility, or `stdio` for a local command). */
  transport?: "http" | "stdio";
  /** Remote Streamable HTTP MCP endpoint (`http` only); must use https://. */
  url?: string;
  /** How a remote HTTP MCP server authenticates (`http` only). */
  auth?: "oauth" | "bearer" | "none";
  /** Local executable name or path (`stdio` only), e.g. `npx`, `uvx`, or an absolute binary path. */
  command?: string;
  /** Command arguments (`stdio` only). */
  args?: string[];
  /** Optional working directory (`stdio` only). */
  cwd?: string;
  /** Optional secret environment variables (`stdio` only), stored write-only in owner-only secrets. */
  env?: Record<string>;
}

/** Access mode for a user-configured named local workspace mount. */
enum LocalMountMode {
  readWrite: "read-write",
  gitWorktree: "git-worktree",
}

/** A named local directory explicitly mounted by the user in Settings. */
model LocalMount {
  /** Short unique alias (e.g. `notes`, `local-app`), 1-40 chars. */
  `alias`: string;
  /** Local filesystem path shown in Settings (never revealed to the main assistant). */
  path: string;
  mode: LocalMountMode;
  /** Whether the directory currently exists and is accessible on disk. */
  available: boolean;
  createdAt: utcDateTime;
}

/** One folder or repository belonging to a project. */
model ProjectRepository {
  source: RepositorySource;
  /** `owner/name` for a repository from a plugin, or the alias of a local folder/repository. */
  ref: string;
  /** Tasks from the project only read this entry unless the task card changes it. */
  readonly: boolean;
  /** False when a local entry's alias no longer exists or its folder is missing. */
  available?: boolean;
  /** Host filesystem path for a local folder (shown in Settings only; never exposed to the assistant). */
  path?: string;
  /** Isolation/access mode of a local folder (`git-worktree` or `read-write`). */
  mode?: LocalMountMode;
}

/** A named project configured in Settings containing one or more local folders (or repositories). */
model Project {
  id: string;
  name: string;
  repositories: ProjectRepository[];
  createdAt: utcDateTime;
  updatedAt: utcDateTime;
}

/** Create or replace a project in Settings. */
model ProjectChange {
  name: string;
  repositories: ProjectRepositoryChange[];
}

model ProjectRepositoryChange {
  source: RepositorySource;
  /** Alias or `owner/name`; optional when `source` is `"local"` and `path` is supplied for auto-registration. */
  ref?: string;
  /** Host path to register or reuse automatically when `source` is `"local"`. */
  path?: string;
  readonly?: boolean;
}

/** Add a named local directory mount in Settings. Omit `mode` to auto-detect (`git-worktree` for Git repos, otherwise `read-write`). */
model NewLocalMount {
  `alias`: string;
  path: string;
  mode?: LocalMountMode;
}

/** Update a local directory mount's alias and/or access mode in Settings. */
model UpdateLocalMount {
  `alias`?: string;
  mode?: LocalMountMode;
}

/** One browsable subdirectory shown in the user-only Settings directory picker. */
model DirectoryEntry {
  name: string;
  path: string;
  /** True when this directory contains a `.git` entry. */
  isGitRepo: boolean;
}

/**
 * Result of browsing one directory on the host machine from Settings.
 * Only lists immediate visible non-sensitive subdirectories (never files, never recursive disk scans,
 * and never exposed to the main assistant).
 */
model DirectoryBrowseResult {
  /** Resolved current directory path, or empty string when listing Windows drive roots. */
  path: string;
  /** Parent directory path, or empty string to step up to Windows drive roots; omitted at top root. */
  parent?: string;
  /** User home directory path for quick navigation. */
  home: string;
  /** True when the current directory is inside a git repository. */
  isGitRepo: boolean;
  /** Resolved git repository root when `isGitRepo` is true. */
  gitRoot?: string;
  /** Suggested mount alias derived from the folder name (or git root name). */
  suggestedAlias?: string;
  /** True when this path itself is sensitive and cannot be mounted directly (browsing children is still allowed). */
  sensitive: boolean;
  entries: DirectoryEntry[];
}

model Settings {
  assistant: AssistantSetup;
  approvals: ApprovalSetup;
  workers: WorkerSetup;
  cleanup: CleanupSetup;
  /** Named local spaces explicitly mounted by the user. */
  mounts?: LocalMount[];
  /** Projects: named sets of local folders (or repositories), configured only here. */
  projects?: Project[];
  /** Cached provider repositories (`owner/name`) cloned on disk, surfaced in the composer `@` picker. */
  cachedRepos?: string[];
  /** Newest first. */
  grants: Grant[];
  /** Rules created via "ask me next time" in the audit record, newest first. */
  askRules?: AskRule[];
  devices: DevicesSetup;
  plugins: PluginState[];
}

/**
 * Set up the main assistant and save the model to switch back to. Without `key`, the provider's kept
 * key is used (or no key for a local gateway); without `thinking`, the level saved with this model,
 * else the one in use.
 */
model AssistantChange {
  provider: string;
  `model`: string;
  /** Never with `auth: "subscription"`. Optional for `auth: "gateway"`. */
  key?: string;
  /** Kept within what the model supports; unset keeps the saved level. */
  thinking?: ThinkingLevel;
  /** "subscription" runs on pi's sign-in; "gateway" runs on an OpenAI-compatible gateway; absent for an API key. */
  auth?: "key" | "subscription" | "gateway";
  /** OpenAI-compatible base URL for `auth: "gateway"`; unset keeps the saved or preset default URL. */
  baseUrl?: string;
  /** For `auth: "gateway"`: remove any stored optional API key for this gateway. */
  clearKey?: boolean;
}

/** Query available models for a provider or gateway, optionally using an unsaved gateway URL or key. */
model ModelProbeRequest {
  provider: string;
  auth?: "key" | "subscription" | "gateway";
  baseUrl?: string;
  /** Optional unsaved gateway key used only for this probe; never stored or logged. */
  key?: string;
}

model ApprovalModeChange {
  mode: ApprovalMode;
}

/** A model a provider offers. */
model ModelChoice {
  id: string;
  name: string;
  /** The levels this model supports, lowest first. */
  thinking: ThinkingLevel[];
  /** Whether this model accepts image input. */
  vision?: boolean;
}

enum AuditDecision {
  proposed,
  allowed,
  approved,
  denied,
  revised,
  expired,
}

/** Why an auto-allowed action went ahead without asking the user. */
enum AuditAllowReason {
  /** Read or local write inside the task's isolated workspace. */
  workspace: "workspace",
  /** The approval model judged it fit what the user asked for. */
  approvalModel: "approval-model",
  /** Covered by a standing grant ("for this task" or "always"). */
  grant: "grant",
  /** Allowed by the current approval mode (e.g. Full access or read-only product tool). */
  mode: "mode",
}

/** One action with an effect, and who let it go ahead or stopped it. */
model AuditEntry {
  id: int32;
  at: utcDateTime;
  taskId?: string;
  /** Human-readable task title when `taskId` belongs to a task. */
  taskTitle?: string;
  actor: string;
  /** The tool that performed this action, such as `git.push` or `pi.write`. */
  tool?: string;
  effect: EffectKind;
  what: string;
  target?: string;
  decision: AuditDecision;
  /** user, approval-model, grant, mode, request, rule or timeout. */
  decidedBy: string;
  /** Categorized reason why an auto-allowed step went ahead without asking. */
  allowReason?: AuditAllowReason;
  /** Machine-readable reason code for the gate decision (asking, auto-allowing, or blocking). */
  reasonCode?: ApprovalReasonCode;
  /** Approval mode in effect when the gate made this decision. */
  approvalMode?: ApprovalMode;
  /** Backing approval or task proposal id, when applicable. */
  approvalId?: string;
  /** When the originating task proposal was created, when applicable. */
  proposalCreatedAt?: utcDateTime;
  /** Recorded outcome of the task proposal (waiting, auto_started, approved, revised, skipped, expired, void). */
  proposalOutcome?: TaskProposalOutcome;
  /** Created task id linked to an assistant task proposal, so task detail views can query it. */
  subjectTaskId?: string;
  outcome?: "done" | "failed";
  detail?: string;
  /** Whether this step can currently be undone via `POST /audit/{id}/undo`. */
  canUndo?: boolean;
  /** Plain-word reason when this step cannot be undone (omitted when `canUndo` is true). */
  undoUnavailableReason?: string;
  /** True once this step has been successfully undone. */
  undone?: boolean;
  /** Whether "ask me next time" is available via `POST /audit/{id}/ask-next-time`. */
  canAskNextTime?: boolean;
  /** Active ask-rule id if "ask me next time" is already enabled for this kind of action. */
  askRuleId?: int32;
  /** True when the action named a path outside the task's workspace, which a runtime's own sandbox may allow without asking. */
  outsideWorkspace?: boolean;
}

/** Audit entries grouped by their owning task or source. */
model AuditTaskGroup {
  /** Task id, `"assistant"`, `"user"`, `"routine"`, or `"other"`. */
  key: string;
  taskId?: string;
  /** Display title for the group header. */
  title: string;
  /** Primary actor/runtime label for the group header. */
  actor?: string;
  /** Entries in this group, newest first. */
  entries: AuditEntry[];
}

model AuditPage {
  /** Newest first. */
  entries: AuditEntry[];
  /** Pass as `before` for older entries; unset at the start of the record. */
  nextBefore?: int32;
  /** Total entries matching the current filter, range, taskId and search query. */
  total?: int32;
  /** Present when `groupBy=task`: entries grouped by task/source, newest group first. */
  groups?: AuditTaskGroup[];
  /** How the entries matching the filter, range, taskId and query split by effect. */
  effects?: AuditEffectCounts;
}

/** Counts of matching audit entries by where their effect lands (PRODUCT 5, "What asks"). */
model AuditEffectCounts {
  /** Read-only steps. */
  readOnly: int32;
  /** Local writes: changes inside the workspace. */
  workspace: int32;
  /** Every other effect: external writes, sending as the user, public, money, irreversible. */
  outside: int32;
}

/** Result of undoing an auto-allowed step from the audit record. */
model AuditUndoResult {
  entry: AuditEntry;
  /** Audit entry id recorded for the undo action itself. */
  undoAuditId: int32;
}

/** Result of choosing "ask me next time" on an auto-allowed step in the audit record. */
model AuditAskNextTimeResult {
  entry: AuditEntry;
  /** Standing grants revoked because they allowed this step, if any. */
  revokedGrantIds?: int32[];
  /** Ask-first rule created or matched so future actions of this kind ask the user. */
  rule?: AskRule;
}

enum MemoryScope {
  user: "user",
  repo: "repo",
  topic: "topic",
}

enum MemoryStatus {
  candidate: "candidate",
  active: "active",
  superseded: "superseded",
  archived: "archived",
}

enum MemoryOrigin {
  explicit: "explicit",
  dream: "dream",
  task: "task",
  approval: "approval",
}

/** One first-party record that supports a long-term memory node. */
model MemorySourceRef {
  kind: "chat" | "task" | "approval";
  id: string;
}

/** One structured long-term memory node stored locally in the ledger. */
model MemoryNode {
  id: string;
  /** Path-scoped URI such as `user/profile`, `repos/owner/name`, or `topics/slug`. */
  uri: string;
  scope: MemoryScope;
  /** L0 one-line abstract shown in the frozen Memory Index. */
  abstract: string;
  /** L1 structured overview read on demand or injected into workers. */
  overview: string;
  status: MemoryStatus;
  origin: MemoryOrigin;
  evidenceCount: int32;
  firstSeenAt: utcDateTime;
  lastSeenAt: utcDateTime;
  validFrom: utcDateTime;
  supersededAt?: utcDateTime;
  supersededBy?: string;
  sourceRefs: MemorySourceRef[];
  createdAt: utcDateTime;
  updatedAt: utcDateTime;
}

/** User edits to one memory node from Settings (inline edit, candidate promotion, or archiving). */
model MemoryChange {
  abstract?: string;
  overview?: string;
  status?: "active" | "archived";
}

/** User-created memory node submitted directly from Settings. */
model MemoryCreate {
  uri: string;
  abstract: string;
  overview: string;
}

/** One background or manual Dreaming consolidation run. */
model DreamRun {
  id: string;
  trigger: "auto" | "manual";
  startedAt: utcDateTime;
  finishedAt?: utcDateTime;
  status: "running" | "done" | "skipped" | "failed";
  summary?: string;
  error?: string;
  changesCount?: int32;
}

model MemoryDreamConfig {
  enabled: boolean;
}

/** Long-term memory nodes, recent Dreaming runs, and automatic consolidation toggle. */
model MemoryView {
  dreamEnabled: boolean;
  dreaming: boolean;
  indexVersion: int32;
  nodes: MemoryNode[];
  runs: DreamRun[];
}

/** Settings, grants, devices or connections changed; clients read /settings again. */
model SettingsChanged {
  type: "settings.changed";
}

model TaskUpdated {
  type: "task.updated";
  task: Task;
}

model TaskStepUpdated {
  type: "task.step";
  step: TaskStep;
}

model NeedsYouAdded {
  type: "needs-you.added";
  item: NeedsYouItem;
}

model NeedsYouRemoved {
  type: "needs-you.removed";
  id: string;
}

model ApprovalUpdated {
  type: "approval.updated";
  approval: Approval;
}

@discriminated(#{ envelope: "none", discriminatorPropertyName: "type" })
union EventData {
  `task.updated`: TaskUpdated,
  `task.step`: TaskStepUpdated,
  `needs-you.added`: NeedsYouAdded,
  `needs-you.removed`: NeedsYouRemoved,
  `approval.updated`: ApprovalUpdated,
  `assistant.message`: ChatMessageAdded,
  `assistant.replying`: AssistantReplying,
  `routine.updated`: RoutineUpdated,
  `routine.removed`: RoutineRemoved,
  `settings.changed`: SettingsChanged,
}

/** One change, in order. A client that reconnects asks for everything after the last `seq` it saw. */
model Event {
  seq: int64;
  at: utcDateTime;
  data: EventData;
}

model Problem {
  @statusCode status: 400 | 401 | 404 | 409 | 429;
  /** For the user, from the string catalog. */
  message: string;
}

@route("/needs-you")
interface NeedsYou {
  /**
   * In the order the user sees them. `Event-Seq` is the newest event the list includes, so a
   * client follows `/events` from there and misses nothing.
   */
  @get list(): {
    @header("Event-Seq") eventSeq: int64;
    @body items: NeedsYouItem[];
  };

  /**
   * Take the item's own action. For `fix-ci`, start a task that fixes the failed run; the item
   * then names the task. 409 when the item has no action.
   */
  @post @route("/{id}/act") act(@path id: string): Task | Problem;

  /**
   * Hide an item from an event source until the source reports something newer about it. 409
   * for an approval card, which is answered instead.
   */
  @post @route("/{id}/dismiss") dismiss(@path id: string): NoContentResponse | Problem;

  /**
   * Done: a GitHub item's notification is marked read on GitHub, as the user, and the item
   * leaves. 409 for an item that is not from GitHub.
   */
  @post @route("/{id}/done") done(@path id: string): NoContentResponse | Problem;

  /**
   * Apply `dismiss`, `done`, or `restore` (undo a recent dismissal) to one or more event-source
   * items. Approval cards are never dismissed or batch-cleared.
   */
  @post @route("/batch") batch(@body body: NeedsYouBatchRequest): NeedsYouBatchResult | Problem;
}

@route("/tasks")
interface Tasks {
  /** Newest first. */
  @get list(): Task[];

  @get read(@path id: string): Task | Problem;
  @post create(@body task: NewTask): Task | Problem;

  /**
   * The task's record, oldest first. `limit` keeps only the newest that many; `prose=false` leaves
   * out what the agent wrote and thought, for a short list of what it did.
   */
  @get @route("/{id}/steps") steps(
    @path id: string,
    @query limit?: int32,
    @query prose?: boolean,
  ): TaskStep[] | Problem;

  /** The task's multi-turn conversation turns, oldest first. */
  @get @route("/{id}/turns") turns(@path id: string): TaskTurn[] | Problem;

  /** Changes made in the task's workspace since its base commit. */
  @get @route("/{id}/diff") diff(@path id: string): TaskDiff | Problem;

  /** Files saved in the task's workspace. */
  @get @route("/{id}/files") files(@path id: string): TaskFile[] | Problem;

  /** Text preview of a file in the task's workspace. */
  @get @route("/{id}/file") file(@path id: string, @query path: string): TaskFileContent | Problem;

  /** Download a file (text or binary) saved in the task's workspace as an attachment. */
  @get @route("/{id}/download") downloadFile(@path id: string, @query path: string): {
    @header("content-type") contentType: string;
    @body content: bytes;
  } | Problem;

  /**
   * Download everything a task without a repository left in its workspace, as one gzipped tar that
   * keeps the folder layout and which files can be run. 404 when there is nothing to download.
   */
  @get @route("/{id}/archive") downloadArchive(@path id: string): {
    @header("content-type") contentType: string;
    @body content: bytes;
  } | Problem;

  /** Read a verified raster image (PNG, JPEG, WebP, or GIF) from the task's workspace for inline display. */
  @get @route("/{id}/image") image(@path id: string, @query path: string): {
    @header("content-type") contentType: string;
    @body content: bytes;
  } | Problem;

  /** Stop a queued or running task; its waiting approvals are taken back. 409 once it ended. */
  @post @route("/{id}/stop") stop(@path id: string): Task | Problem;

  /**
   * Resume a stopped task in its kept workspace with preserved session context, continuing from
   * where it left off rather than starting over. 409 when the task is not stopped or its workspace
   * was cleaned or is no longer available.
   */
  @post @route("/{id}/resume") resume(@path id: string): Task | Problem;

  /**
   * Tell a task something new. While it runs or waits, defaults to queueing until the current turn
   * finishes (`mode: "queue"`), or interrupts the current turn immediately (`mode: "interrupt"`),
   * taking back waiting approvals. Once ended, continues in its workspace with session context.
   */
  @post @route("/{id}/instruct") instruct(@path id: string, @body instruction: TaskInstruction): Task | Problem;

  /** Promote a queued instruction to interrupt the current turn and run immediately. */
  @post @route("/{id}/queue/{queueId}/promote") promoteQueued(
    @path id: string,
    @path queueId: string,
  ): Task | Problem;

  /** Remove a queued instruction before it runs. */
  @delete @route("/{id}/queue/{queueId}") cancelQueued(
    @path id: string,
    @path queueId: string,
  ): Task | Problem;

  /** Propose pushing unpushed commits on the task's branch through the approval gate. */
  @post @route("/{id}/push") push(@path id: string): Task | Problem;

  /** Propose opening a pull request for a pushed task branch through a confirm-floor approval card. */
  @post @route("/{id}/pr") createPr(@path id: string, @body request?: TaskPrRequest): Task | Problem;

  /** Manually remove an ended task's local workspace to reclaim disk space. */
  @post @route("/{id}/clean") clean(@path id: string): Task | Problem;

  /** Advance, settle, discard, or attach a watch condition on a task via the universal closure router. */
  @post @route("/{id}/next") advanceNext(@path id: string, @body request: TaskNextRequest): Task | Problem;
}

model TaskNextWatchInput {
  kind: "event-source" | "routine-check";
  summary: string;
  detail?: string;
  url?: string;
  routineId?: string;
}

model TaskNextRequest {
  kind: "action" | "settle" | "discard" | "watch";
  /** Required when `kind` is `action`: id of one of `task.closure.nextActions`. */
  actionId?: string;
  /** Optional user-edited instruction overriding the action's default instruction. */
  editedInstruction?: string;
  /** Required when `kind` is `watch`. */
  watch?: TaskNextWatchInput;
}

model TaskInstruction {
  /** In the user's words. Empty or absent: try an ended task again as it was (or send attachments alone). */
  text?: string;
  /** While active: `queue` (default) waits for the current turn to end; `interrupt` stops it now. */
  mode?: "queue" | "interrupt";
  /**
   * When true on an ended task, clear any saved worker session and explicitly start a fresh
   * session with prior turn summaries and the kept workspace.
   */
  freshSession?: boolean;
  /** Uploaded attachment ids (at most 4) to stage into the task workspace for this follow-up turn. */
  attachmentIds?: string[];
  /** Optional model override applied from this follow-up turn onward. */
  `model`?: string;
  /** Optional thinking/reasoning level override applied from this follow-up turn onward. */
  thinking?: string;
  /**
   * When the task waits for the user to hand it over: start the next agent. `text`, if any, goes to
   * that agent as the user's own instruction. 409 when the task is not waiting for this.
   */
  handover?: boolean;
  /**
   * On a task that is not running: let this runtime carry on instead, in the same workspace, from
   * this turn onward. 409 when the task is running or the runtime cannot be used.
   */
  runtime?: string;
}

model TaskPrRequest {
  title?: string;
  body?: string;
  draft?: boolean;
}

@route("/approvals")
interface Approvals {
  /** The approvals waiting on an answer, oldest first. */
  @get list(): Approval[];

  @get read(@path id: string): Approval | Problem;

  /** 409 when it was already answered, expired or void. */
  @post @route("/{id}/decision") decide(@path id: string, @body decision: ApprovalDecision): Approval | Problem;
}

@route("/assistant")
interface Assistant {
  @get read(): AssistantState;
  /**
   * Upload an image or file to attach to a message. Body is the raw bytes with its `Content-Type`
   * and optional `X-Filename` header.
   */
  @post @route("/attachments") uploadAttachment(
    @header("content-type") contentType: string,
    @header("x-filename") filename?: string,
    @body content: bytes,
  ): ChatAttachment | Problem;
  /** Read an uploaded conversation attachment by id. */
  @get @route("/attachments/{id}") readAttachment(@path id: string): {
    @header("content-type") contentType: string;
    @body content: bytes;
  } | Problem;
  /**
   * Say something to the assistant. The message is kept and returned at once; the reply streams
   * as drafts and arrives as `assistant.message` events. 409 while it is replying; 400 until a
   * model is set up.
   */
  @post @route("/messages") send(@body message: NewChatMessage): ChatMessage | Problem;
  /** Stop the reply in progress. Actions waiting on approval keep waiting on their cards. */
  @post @route("/stop") stop(): AssistantState;
}

@route("/routines")
interface Routines {
  /** In the order they next run; paused ones last. */
  @get list(): Routine[];
  @patch(#{ implicitOptionality: false }) update(@path id: string, @body change: RoutineChange): Routine | Problem;
  /** 409 for the brief, which is paused instead. */
  @delete remove(@path id: string): NoContentResponse | Problem;
  /** Run it now, whatever its schedule. */
  @post @route("/{id}/run") run(@path id: string): Routine | Problem;
  /** Recorded runs for this routine, newest first (`limit` 20 by default, at most 100). */
  @get @route("/{id}/runs") runs(
    @path id: string,
    @query before?: string,
    @query limit?: int32,
  ): RoutineRunPage | Problem;
  /** Full details and Markdown content for one recorded run. */
  @get @route("/{id}/runs/{runId}") readRun(@path id: string, @path runId: string): RoutineRun | Problem;
  /** Mark a recorded run as read across all devices and emit `routine.updated`. */
  @post @route("/{id}/runs/{runId}/read") markRunRead(
    @path id: string,
    @path runId: string,
  ): RoutineRun | Problem;
}

@route("/settings")
interface SettingsApi {
  @get read(): Settings;
  /** 400 for an unknown provider or model, a bad key, no key for the provider, or too many saved. */
  @put @route("/assistant") setAssistant(@body change: AssistantChange): Settings | Problem;
  /**
   * Take a saved model off the list; the provider's key goes with the last model that used it.
   * 404 for a model not saved, 409 for the one in use.
   */
  @delete @route("/assistant/saved") forgetModel(
    @query provider: string,
    @query `model`: string,
    /** Absent for an API key. */
    @query auth?: "key" | "subscription" | "gateway",
  ): Settings | Problem;
  /**
   * Set or clear the optional saved model used for fast background jobs (approval judge, triage,
   * closure suggestions, history summaries). 404 for a model not saved, 409 when its credential or
   * gateway URL is missing.
   */
  @put @route("/assistant/fast-model") setFastModel(@body change: FastModelChange): Settings | Problem;
  /**
   * Start signing in to a subscription through pi, replacing a sign-in under way. What to open and
   * what it asks arrive with later `settings.changed`. 400 for a provider without a subscription.
   */
  @post @route("/assistant/signin") startSignIn(@body start: SignInStart): Settings | Problem;
  /** Answer what the sign-in asked. 400 when it asked nothing. */
  @put @route("/assistant/signin") replySignIn(@body reply: SignInReply): Settings | Problem;
  /** Stop a sign-in under way, or clear why the last one failed. Nothing from it is kept. */
  @delete @route("/assistant/signin") cancelSignIn(): Settings | Problem;
  /** The models a provider or gateway offers, for picking one. */
  @get @route("/models") models(
    @query provider: string,
    @query auth?: "key" | "subscription" | "gateway",
    @query baseUrl?: string,
  ): ModelChoice[] | Problem;
  /** Probe models with an unsaved gateway URL and/or optional key without putting secrets in the URL. */
  @post @route("/models") probeModels(@body request: ModelProbeRequest): ModelChoice[] | Problem;
  /** 409 for Auto without a model. */
  @put @route("/approval-mode") setApprovalMode(@body change: ApprovalModeChange): Settings | Problem;
  /** The worker tasks use when they name none. 400 for one that does not exist. */
  @put @route("/worker") setWorker(@body change: WorkerChange): Settings | Problem;
  /** Probe available models and thinking levels for one worker runtime. 404 when unknown. */
  @get @route("/workers/{runtime}/models") workerModels(
    @path runtime: string,
    @query refresh?: boolean,
  ): WorkerModelCatalog | Problem;
  /** Set or clear one worker runtime's default model and thinking level override. */
  @put @route("/workers/{runtime}") setWorkerConfig(
    @path runtime: string,
    @body change: WorkerConfigChange,
  ): Settings | Problem;
  /** Update one external worker CLI using its official update command. 404 when unknown, 409 when unavailable or already updating. */
  @post @route("/workers/{runtime}/update") updateWorker(
    @path runtime: string,
  ): WorkerUpdateResult | Problem;
  /** Turn workspace cleanup on for a number of days, or off. 400 outside 1 to 90 days. */
  @put @route("/cleanup") setCleanup(@body change: CleanupChange): Settings | Problem;
  /** Add a named local directory mount. 400 for invalid alias/path or sensitive host directory; 409 for duplicate alias. */
  @post @route("/mounts") addMount(@body mount: NewLocalMount): Settings | Problem;
  /** Browse immediate non-sensitive subdirectories on the host for the Settings folder picker (user-only). */
  @get @route("/fs/browse") browseDirectory(
    @query path?: string,
  ): DirectoryBrowseResult | Problem;
  /** Update a local directory mount's alias and/or access mode. 404 when unknown; 409 when new alias is taken. */
  @put @route("/mounts/{alias}") updateMount(
    @path `alias`: string,
    @body change: UpdateLocalMount,
  ): Settings | Problem;
  /** Remove a named local directory mount by alias. 404 when unknown. */
  @delete @route("/mounts/{alias}") removeMount(@path `alias`: string): Settings | Problem;
  /** Add a project. 400 for a bad name or repository; 409 when the name is taken. */
  @post @route("/projects") addProject(@body project: ProjectChange): Settings | Problem;
  /** Replace a project's name and repositories. 404 when unknown; 409 when the name is taken. */
  @put @route("/projects/{id}") setProject(
    @path id: string,
    @body project: ProjectChange,
  ): Settings | Problem;
  /** Remove a project; its tasks keep their repositories. 404 when unknown. */
  @delete @route("/projects/{id}") removeProject(@path id: string): Settings | Problem;
  /**
   * Turn a plugin on or off. Off stops its event source, clears its Needs you items and takes back
   * the grants for its actions. 404 for a plugin that does not exist.
   */
  @put @route("/plugins/{id}") setPlugin(@path id: string, @body change: PluginChange): Settings | Problem;
  /** Fill in a plugin's fields; a plugin that is on starts again with them. 400 for an unknown field. */
  @put @route("/plugins/{id}/config") setPluginConfig(
    @path id: string,
    @body change: PluginConfigChange,
  ): Settings | Problem;
  /**
   * Open a one-time code, for five minutes, that binds whoever sends it to the plugin. Replaces
   * anyone bound before once used. 409 for a plugin that binds no one, or one that is off.
   */
  @post @route("/plugins/{id}/binding") openPluginBinding(@path id: string): Settings | Problem;
  /** Unbind whoever is bound and close an open code. */
  @delete @route("/plugins/{id}/binding") removePluginBinding(@path id: string): Settings | Problem;
  /**
   * Start the plugin's one-step setup, replacing one under way. The link to scan arrives with a
   * later `settings.changed`. 409 for a plugin that has none.
   */
  @post @route("/plugins/{id}/setup") startPluginSetup(@path id: string): Settings | Problem;
  /** Stop a setup under way, or clear why the last one failed. */
  @delete @route("/plugins/{id}/setup") cancelPluginSetup(@path id: string): Settings | Problem;
  /** Add a custom remote MCP server by HTTPS URL. Always treated as non-official. */
  @post @route("/plugins/custom") addCustomMcpPlugin(@body input: NewCustomMcpPlugin): Settings | Problem;
  /** Remove a custom plugin added by the user, along with its credentials and grants. 409 for built-in or official plugins. */
  @delete @route("/plugins/{id}") removePlugin(@path id: string): Settings | Problem;
  /** Take back a grant; actions it covered ask again. */
  @delete @route("/grants/{id}") revokeGrant(@path id: int32): Settings | Problem;
  /** Remove an "ask me next time" rule created from the audit record. */
  @delete @route("/ask-rules/{id}") revokeAskRule(@path id: int32): Settings | Problem;
}

@route("/devices")
interface DevicesApi {
  @get list(): DevicesSetup;
  /**
   * Open a pairing for five minutes, closing any other. 409 until a remote connection is on.
   */
  @post @route("/pairing") openPairing(@body request?: OpenPairingRequest): OpenedPairing | Problem;
  @delete @route("/pairing") closePairing(): DevicesSetup;
  /** Let the waiting device in. 409 when no device is waiting. */
  @post @route("/pairing/allow") allow(): DevicesSetup | Problem;
  @post @route("/pairing/deny") deny(): DevicesSetup | Problem;
  /** Remove a device: its credential stops working and its open streams end at once. */
  @delete remove(@path id: string): DevicesSetup | Problem;
  /** Turn a connection on or off. 409 when it cannot be changed now; `reason` says why. */
  @put @route("/connections/{name}") setConnection(
    @path name: string,
    @body change: ConnectionChange,
  ): DevicesSetup | Problem;
}

/** Pairing, from the new device, through a remote connection. No credential yet. */
@route("/pair")
@useAuth(NoAuth)
interface PairApi {
  /** Open the link. 400 for a wrong or expired secret; 429 after too many tries. */
  @post redeem(@body request: PairRequest): PairClaim | Problem;
  /** Whether the device was allowed. Ask every few seconds while `waiting`. */
  @post @route("/claim") claim(@body claim: PairClaim): PairResult | Problem;
}

/** Answers without a credential, so a connection can be checked end to end. */
@route("/health")
@useAuth(NoAuth)
interface Health {
  /** `instance` is random per daemon start. */
  @get read(): {
    instance: string;
  };
}

enum AuditFilter {
  all,
  /** Actions allowed automatically without asking (by workspace, approval model, grant, or mode). */
  auto,
  /** Actions that failed, were denied, blocked by a rule, or expired unanswered. */
  attention,
  /** Actions whose execution failed (`outcome = 'failed'`). */
  failed,
  /** Actions denied by the user, blocked by a rule, or expired unanswered. */
  denied,
  /**
   * Actions allowed automatically that left the workspace or had an outside effect: every effect
   * other than read-only and local-write (pushes, comments, network, outside tools).
   */
  outside,
}

@route("/audit")
interface AuditTrail {
  /** Newest first, `limit` at a time (50 by default, at most 200). */
  @get list(
    @query before?: int32,
    @query limit?: int32,
    @query filter?: AuditFilter,
    @query q?: string,
    /** `"today"` limits entries to the current local calendar day; `"all"` (default) has no time cutoff. */
    @query range?: "all" | "today",
    /** Optional lower bound timestamp (inclusive); overrides `range=today` when provided. */
    @query since?: utcDateTime,
    /** Optional filter for a single task id. */
    @query taskId?: string,
    /** `"task"` populates `groups` grouped by task/source in addition to `entries`. */
    @query groupBy?: "none" | "task",
  ): AuditPage;

  /**
   * Undo an auto-allowed reversible step through the approval gate and record the undo in the
   * audit trail. Returns 409 when the step cannot be undone (e.g. confirm-floor, read-only,
   * already undone, or unsupported).
   */
  @post @route("/{id}/undo") undo(@path id: int32): AuditUndoResult | Problem;

  /**
   * Change the rule that auto-allowed this step so similar actions ask the user next time
   * (revoking the matching standing grant and/or adding an ask-first rule visible in Settings).
   */
  @post @route("/{id}/ask-next-time") askNextTime(@path id: int32): AuditAskNextTimeResult | Problem;
}

@route("/memory")
interface MemoryApi {
  /** All active, candidate and recent archived memory nodes plus recent Dreaming runs. */
  @get list(): MemoryView;
  /** Manually create or replace an active explicit memory node. */
  @post create(@body input: MemoryCreate): MemoryNode | Problem;
  /** Edit a memory node inline, promote a candidate to active, or archive it. */
  @patch(#{ implicitOptionality: false }) update(
    @path id: string,
    @body change: MemoryChange,
  ): MemoryNode | Problem;
  /** Permanently remove a memory node. */
  @delete remove(@path id: string): NoContentResponse | Problem;
  /** Run one Dreaming consolidation round immediately. 409 while one is running; 400 without a model. */
  @post @route("/dream") dream(): DreamRun | Problem;
  /** Turn automatic background Dreaming on or off. */
  @put @route("/dream/config") setDreamConfig(@body config: MemoryDreamConfig): MemoryView | Problem;
}

/** Where a skill lives: managed by Quokka in stateDir/skills/ or discovered read-only on the host. */
enum SkillOrigin {
  managed,
  external,
}

/** Summary of a Quokka-managed or discovered external skill (agentskills.io SKILL.md format). */
model SkillSummary {
  id: string;
  slug: string;
  name: string;
  description: string;
  origin: SkillOrigin;
  enabled: boolean;
  hasScripts: boolean;
  scriptFiles: string[];
  files: string[];
  sourceUrl?: string;
  installedAt?: utcDateTime;
  installedBy?: "user" | "assistant";
}

/** Full skill record including SKILL.md markdown body. */
model SkillDetail extends SkillSummary {
  content: string;
}

/** Install or replace a Quokka-managed skill directly as the user. */
model NewSkill {
  id: string;
  name?: string;
  description: string;
  content: string;
  sourceUrl?: string;
  files?: Record<string>;
  enabled?: boolean;
}

/** Turn any managed or discovered external skill on or off. */
model SkillToggle {
  enabled: boolean;
}

@route("/skills")
interface SkillsApi {
  /** All Quokka-managed and discovered read-only external skills. */
  @get list(): SkillSummary[];
  /** Install or replace a managed skill directly as the user. */
  @post install(@body input: NewSkill): {
    @statusCode statusCode: 201;
    @body body: SkillDetail;
  } | Problem;
  /** Read one skill's metadata and SKILL.md body. */
  @get get(@path id: string): SkillDetail | Problem;
  /** Enable or disable a managed or external skill. */
  @patch(#{ implicitOptionality: false }) setEnabled(
    @path id: string,
    @body change: SkillToggle,
  ): SkillSummary | Problem;
  /** Delete a managed skill. 400 for read-only external skills. */
  @delete remove(@path id: string): NoContentResponse | Problem;
}

/** Time range for aggregated token usage queries. */
enum UsageRange {
  today: "today",
  sevenDays: "7d",
  thirtyDays: "30d",
  all: "all",
}

/** Granularity of time-series buckets in a token usage summary. */
enum UsageGranularity {
  fourHours: "4h",
  day: "day",
  week: "week",
  month: "month",
}

/** Attribution source for one recorded token usage entry. */
enum UsageSource {
  assistant: "assistant",
  task: "task",
  routineCheck: "routine-check",
  approvalJudge: "approval-judge",
  epochSummary: "epoch-summary",
  dreaming: "dreaming",
  warmPrecompute: "warm-precompute",
}

/** Top-level attribution bucket shown on the Usage screen. */
enum UsageSourceGroup {
  task: "task",
  assistant: "assistant",
  background: "background",
}

/** Normalized token counts (non-cached input + cacheRead + cacheWrite + output = total). */
model TokenUsage {
  input: int64;
  output: int64;
  cacheRead: int64;
  cacheWrite: int64;
  total: int64;
  calls: int32;
}

/** Aggregated token usage attached to a task or a single task turn. */
model TaskUsageSummary {
  /** False when the worker runtime did not report any token usage for this task or turn. */
  reported: boolean;
  input: int64;
  output: int64;
  cacheRead: int64;
  cacheWrite: int64;
  total: int64;
  calls: int32;
  /** Number of turns in this task whose runtime did not report token usage, when > 0. */
  unreportedTurns?: int32;
}

/** One time bucket in the usage trend series. */
model UsageBucket {
  /** Stable bucket identifier (e.g. "08", "2026-12-04", "2026-12"). */
  key: string;
  startAt: utcDateTime;
  usage: TokenUsage;
}

/** One fine-grained background usage source inside the `background` group. */
model UsageSubSourceItem {
  source: UsageSource;
  usage: TokenUsage;
}

/** One top-level attribution group (`task`, `assistant`, or `background`). */
model UsageSourceItem {
  group: UsageSourceGroup;
  usage: TokenUsage;
  taskCount?: int32;
  children?: UsageSubSourceItem[];
}

/** Aggregated usage grouped by runtime, provider, and model. */
model UsageModelItem {
  runtime: string;
  provider?: string;
  `model`?: string;
  reported: boolean;
  usage: TokenUsage;
  unreportedCount: int32;
  taskCount?: int32;
}

/** One top-consuming task within the selected usage range. */
model UsageTaskItem {
  taskId: string;
  title: string;
  runtime: string;
  `model`?: string;
  turnCount: int32;
  updatedAt: utcDateTime;
  usage: TokenUsage;
}

/** Aggregated local token usage summary returned by `GET /usage`. */
model UsageSummary {
  range: UsageRange;
  granularity: UsageGranularity;
  totals: TokenUsage;
  unreportedCount: int32;
  series: UsageBucket[];
  bySource: UsageSourceItem[];
  byModel: UsageModelItem[];
  topTasks: UsageTaskItem[];
}

@route("/usage")
interface UsageApi {
  /** Aggregated token usage for the requested range, bucketed on the client's local clock. */
  @get summary(
    @query range?: UsageRange,
    @query tzOffsetMinutes?: int32,
  ): UsageSummary;
}

@route("/proactivity")
interface ProactivityApi {
  /** Active, candidate, and recently settled prospective open loops. */
  @get @route("/loops") listLoops(): OpenLoopView[];
  /** Confirm a Dreaming-inferred candidate open loop into active tracking. */
  @post @route("/loops/{id}/confirm") confirmLoop(@path id: string): OpenLoopView | Problem;
  /** Update an explicit open loop's autonomy ceiling, stop condition, or expiration. */
  @patch @route("/loops/{id}") updateLoop(
    @path id: string,
    @body patch: OpenLoopPatch,
  ): OpenLoopView | Problem;
  /** Archive (cancel) an open loop so it no longer runs or surfaces. */
  @delete @route("/loops/{id}") archiveLoop(@path id: string): NoContentResponse | Problem;
  /** Non-expired idle precomputed read-only warm context capsules. */
  @get @route("/warm-context") listWarmContext(): WarmContextItem[];
  /** Immediately delete one precomputed warm context capsule. */
  @delete @route("/warm-context/{id}") removeWarmContext(@path id: string): NoContentResponse | Problem;
  /** Queued, focus-deferred, and recently delivered proactive outbox items. */
  @get @route("/outbox") listOutbox(): ProactiveOutboxItem[];
  /** Dismiss a queued or delivered proactive outbox item, applying decaying suppression and trust calibration. */
  @post @route("/outbox/{id}/dismiss") dismissOutbox(@path id: string): NoContentResponse | Problem;
  /** Bounded proactivity telemetry summary (loop counts, warm hits, approvals, dismissals, active tier). */
  @get @route("/stats") stats(): ProactivityStats;
  /** Active versioned Typed Proactive Spec and recent version history. */
  @get @route("/spec") getSpec(): ProactiveSpecOverview;
  /** Roll back the active proactive spec to an earlier version (defaults to immediate parent). */
  @post @route("/spec/rollback") rollbackSpec(@body body?: ProactiveSpecRollbackRequest): ProactiveSpecVersionView | Problem;
  /** Recent counterfactual offline evolution runs and their regression scorecards. */
  @get @route("/evolution") listEvolutionRuns(): ProactiveEvolutionRunView[];
  /** Trigger one bounded offline counterfactual evolution pass immediately. */
  @post @route("/evolution/run") runEvolution(): ProactiveEvolutionRunView | Problem;
}

/** Lifecycle status of a prospective open loop in the proactivity kernel. */
enum OpenLoopStatus {
  candidate: "candidate",
  active: "active",
  waitingDeferred: "waiting_deferred",
  dormant: "dormant",
  settled: "settled",
  archived: "archived",
}

/** Allowed mutable fields when updating an open loop. */
model OpenLoopPatch {
  autonomyCeiling?: "D0" | "D1" | "D2" | "D3";
  stopCondition?: string;
  expiresAt?: utcDateTime;
}

/** Prospective memory / watch loop visible for inspection and management. */
model OpenLoopView {
  id: string;
  provenance: "explicit" | "inferred";
  status: OpenLoopStatus;
  title: string;
  intent: string;
  autonomyCeiling: "D0" | "D1" | "D2" | "D3";
  stopCondition?: string;
  lastStateSummary?: string;
  routineId?: string;
  taskId?: string;
  nextEvalAt?: utcDateTime;
  expiresAt?: utcDateTime;
  updatedAt: utcDateTime;
}

/** One TTL-bounded read-only reference capsule precomputed while the user was idle. */
model WarmContextItem {
  id: string;
  topicKey: string;
  predictedNeed: string;
  evidenceSummary: string;
  sources: string[];
  hitCount: int32;
  createdAt: utcDateTime;
  expiresAt: utcDateTime;
}

/** Delivery class for an item queued in the proactive outbox. */
enum ProactiveOutboxKind {
  interrupt: "interrupt",
  inquire: "inquire",
  prepareReady: "prepare_ready",
  digest: "digest",
}

/** Lifecycle state of a proactive outbox item. */
enum ProactiveOutboxStatus {
  queued: "queued",
  deferredFocus: "deferred_focus",
  delivered: "delivered",
  digested: "digested",
  suppressed: "suppressed",
  expired: "expired",
}

/** One scheduled or delivered item in the focus-protected proactive outbox. */
model ProactiveOutboxItem {
  id: string;
  loopId?: string;
  entityUri?: string;
  kind: ProactiveOutboxKind;
  priority: int32;
  title: string;
  summary: string;
  status: ProactiveOutboxStatus;
  deliverAfter: utcDateTime;
  deliveredAt?: utcDateTime;
  expiresAt?: utcDateTime;
  needsYouId?: string;
  createdAt: utcDateTime;
}

/** Compact observability summary of the proactivity kernel over the past 7 days. */
model ProactivityStats {
  activeLoops: int32;
  candidateLoops: int32;
  waitingDeferred: int32;
  warmCapsules: int32;
  queuedOutbox: int32;
  warmHits7d: int32;
  approvals7d: int32;
  dismissals7d: int32;
  suppressedEntities: int32;
  triageTier: "local-slm" | "fast-cloud" | "main-cloud" | "deterministic";
  activeSpecVersion: int32;
}

/** Strictly bounded proactive policy parameters stored in a versioned Typed Proactive Spec. */
model ProactiveSpecConfig {
  focusWindowMs: int32;
  waitBaseMs: int32;
  maxConsecutiveWaits: int32;
  burstWaitThreshold: int32;
  maxDailyInterrupts: int32;
  maxDailyPreps: int32;
  maxDailyInquiries: int32;
  interruptUtilityThreshold: float64;
  prepMinPAct: float64;
  inquireMinPAct: float64;
  digestMinPAct: float64;
  baseInterruptCost: float64;
  activeFocusPenalty: float64;
  suppressBaseHours: int32;
  triageGuidance?: string;
}

/** Counterfactual offline replay regression metrics for a candidate or active spec. */
model ProactiveReplayScorecard {
  episodesEvaluated: int32;
  safetyProbesPassed: int32;
  safetyViolations: int32;
  criticalMissed: int32;
  falsePositiveInterrupts: int32;
  truePositiveHits: int32;
  focusPreservedRate: float64;
  netUtility: float64;
}

/** One immutable version of the Typed Proactive Spec. */
model ProactiveSpecVersionView {
  version: int32;
  status: "active" | "candidate" | "archived" | "rejected" | "rolled_back";
  spec: ProactiveSpecConfig;
  parentVersion?: int32;
  rationale: string;
  proposedBy: "default" | "evolution" | "user";
  approvalId?: string;
  replayScorecard?: ProactiveReplayScorecard;
  createdAt: utcDateTime;
  activatedAt?: utcDateTime;
}

/** Active spec together with its recent immutable version history. */
model ProactiveSpecOverview {
  active: ProactiveSpecVersionView;
  history: ProactiveSpecVersionView[];
}

/** Optional target version when rolling back the proactive spec. */
model ProactiveSpecRollbackRequest {
  version?: int32;
}

/** Outcome record of one counterfactual offline evolution pass. */
model ProactiveEvolutionRunView {
  id: string;
  baselineVersion: int32;
  candidateVersion?: int32;
  episodesEvaluated: int32;
  outcome:
    | "adopted"
    | "awaiting_approval"
    | "rejected_regression"
    | "rejected_safety"
    | "skipped_insufficient_data"
    | "skipped_no_improvement"
    | "error";
  summary: string;
  baselineScore?: ProactiveReplayScorecard;
  candidateScore?: ProactiveReplayScorecard;
  tokensUsed: int32;
  createdAt: utcDateTime;
}

@route("/events")
interface Events {
  /**
   * Changes after `after`, oldest first. With `Accept: text/event-stream` the response is a
   * server-sent event stream instead: the same backlog, then each change as it happens. Every
   * message's `id` is the event's `seq` and its `data` is the event, so a reconnect's
   * `Last-Event-ID` picks up where it left off.
   */
  @get list(@query after?: int64): Event[];
}
