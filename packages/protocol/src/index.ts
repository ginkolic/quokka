// Named types for the spec's schemas, generated from main.tsp (see api.ts).
import type { components, paths } from './api.ts';

type Schemas = components['schemas'];

export type { components, paths };
export type EffectKind = Schemas['EffectKind'];
export type Task = Schemas['Task'];
export type TaskOrigin = Schemas['TaskOrigin'];
export type QueuedInstruction = Schemas['QueuedInstruction'];
export type TaskResearchPlanStatus = Schemas['TaskResearchPlanStatus'];
export type TaskResearchPlanStep = Schemas['TaskResearchPlanStep'];
export type TaskResearchSourceKind = Schemas['TaskResearchSourceKind'];
export type TaskResearchSourceStatus = Schemas['TaskResearchSourceStatus'];
export type TaskResearchSource = Schemas['TaskResearchSource'];
export type TaskResearch = Schemas['TaskResearch'];
export type TaskResultSummary = Schemas['TaskResultSummary'];
export type TaskClosureStage = Schemas['TaskClosureStage'];
export type NextActionExecutor = Schemas['NextActionExecutor'];
export type DynamicNextAction = Schemas['DynamicNextAction'];
export type TaskWatch = Schemas['TaskWatch'];
export type TaskClosure = Schemas['TaskClosure'];
export type TaskNextWatchInput = Schemas['TaskNextWatchInput'];
export type TaskNextRequest = Schemas['TaskNextRequest'];
export type TaskStatus = Schemas['TaskStatus'];
export type TaskStep = Schemas['TaskStep'];
export type TaskStepCategory = Schemas['TaskStepCategory'];
export type TaskDraftKind = Schemas['TaskDraftKind'];
export type TaskDraft = Schemas['TaskDraft'];
export type TaskTurn = Schemas['TaskTurn'];
export type TaskOutputImage = Schemas['TaskOutputImage'];
export type TaskDiff = Schemas['TaskDiff'];
export type TaskFile = Schemas['TaskFile'];
export type TaskFileContent = Schemas['TaskFileContent'];
export type TaskPrRequest = Schemas['TaskPrRequest'];
export type NewTask = Schemas['NewTask'];
export type TaskInstruction = Schemas['TaskInstruction'];
export type NeedsYouItem = Schemas['NeedsYouItem'];
export type NeedsYouKind = Schemas['NeedsYouKind'];
export type NeedsYouAction = Schemas['NeedsYouAction'];
export type NeedsYouBatchAction = Schemas['NeedsYouBatchAction'];
export type NeedsYouBatchRequest = Schemas['NeedsYouBatchRequest'];
export type NeedsYouBatchResult = Schemas['NeedsYouBatchResult'];
export type Approval = Schemas['Approval'];
export type ApprovalReasonCode = Schemas['ApprovalReasonCode'];
export type ApprovalReplyTo = Schemas['ApprovalReplyTo'];
export type ApprovalAnswer = Schemas['ApprovalAnswer'];
export type ApprovalState = Schemas['ApprovalState'];
export type ApprovalDecision = Schemas['ApprovalDecision'];
export type TaskProposal = Schemas['TaskProposal'];
export type TaskProposalState = Schemas['TaskProposalState'];
export type TaskProposalOutcome = Schemas['TaskProposalOutcome'];
export type ChatRole = Schemas['ChatRole'];
export type ChatActivity = Schemas['ChatActivity'];
export type ChatActivityStatus = Schemas['ChatActivityStatus'];
export type ChatActivityTarget = Schemas['ChatActivityTarget'];
export type ChatAttachment = Schemas['ChatAttachment'];
export type ImageMimeType = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';
export type ChatMessage = Schemas['ChatMessage'];
export type ChatAbout = Schemas['ChatAbout'];
export type ChatRefProject = Schemas['ChatRefProject'];
export type ChatRefSkill = Schemas['ChatRefSkill'];
export type ChatRefs = Schemas['ChatRefs'];
export type ChatDraft = Schemas['ChatDraft'];
export type AssistantState = Schemas['AssistantState'];
export type NewChatMessage = Schemas['NewChatMessage'];
export type Routine = Schemas['Routine'];
export type RoutineKind = Schemas['RoutineKind'];
export type RoutineSchedule = Schemas['RoutineSchedule'];
export type RoutineChange = Schemas['RoutineChange'];
export type RoutineReport = Schemas['RoutineReport'];
export type RoutineRunStatus = Schemas['RoutineRunStatus'];
export type RoutineRunSummary = Schemas['RoutineRunSummary'];
export type RoutineRun = Schemas['RoutineRun'];
export type RoutineRunPage = Schemas['RoutineRunPage'];
export type GatewayPreset = Schemas['GatewayPreset'];
export type AssistantSetup = Schemas['AssistantSetup'];
export type SavedModel = Schemas['SavedModel'];
export type AssistantSignIn = Schemas['AssistantSignIn'];
export type ApprovalMode = Schemas['ApprovalMode'];
export type ApprovalSetup = Schemas['ApprovalSetup'];
export type Grant = Schemas['Grant'];
export type GrantMemoryNote = Schemas['GrantMemoryNote'];
export type AskRule = Schemas['AskRule'];
export type CleanupSetup = Schemas['CleanupSetup'];
export type LocalMountMode = Schemas['LocalMountMode'];
export type LocalMount = Schemas['LocalMount'];
export type NewLocalMount = Schemas['NewLocalMount'];
export type UpdateLocalMount = Schemas['UpdateLocalMount'];
export type DirectoryEntry = Schemas['DirectoryEntry'];
export type DirectoryBrowseResult = Schemas['DirectoryBrowseResult'];
export type RepositorySource = Schemas['RepositorySource'];
export type TaskRepository = Schemas['TaskRepository'];
export type TaskAssignment = Schemas['TaskAssignment'];
export type TaskAssignmentState = Schemas['TaskAssignmentState'];
export type TaskRepositoryChoice = Schemas['TaskRepositoryChoice'];
export type ProjectRepository = Schemas['ProjectRepository'];
export type Project = Schemas['Project'];
export type ProjectChange = Schemas['ProjectChange'];
export type ProjectRepositoryChange = Schemas['ProjectRepositoryChange'];
export type WorkerApprovalModeChoice = Schemas['WorkerApprovalModeChoice'];
export type WorkerChoice = Schemas['WorkerChoice'];
export type WorkerUpdateResult = Schemas['WorkerUpdateResult'];
export type WorkerModelChoice = Schemas['WorkerModelChoice'];
export type WorkerModelCatalog = Schemas['WorkerModelCatalog'];
export type WorkerConfigChange = Schemas['WorkerConfigChange'];
export type DetectedAgent = Schemas['DetectedAgent'];
export type WorkerSetup = Schemas['WorkerSetup'];
export type Settings = Schemas['Settings'];
export type AssistantChange = Schemas['AssistantChange'];
export type FastModelChange = Schemas['FastModelChange'];
export type ModelProbeRequest = Schemas['ModelProbeRequest'];
export type ModelChoice = Schemas['ModelChoice'];
export type ThinkingLevel = Schemas['ThinkingLevel'];
export type AuditDecision = Schemas['AuditDecision'];
export type AuditAllowReason = Schemas['AuditAllowReason'];
export type AuditFilter = Schemas['AuditFilter'];
export type AuditEntry = Schemas['AuditEntry'];
export type AuditTaskGroup = Schemas['AuditTaskGroup'];
export type AuditPage = Schemas['AuditPage'];
export type AuditEffectCounts = Schemas['AuditEffectCounts'];
export type AuditUndoResult = Schemas['AuditUndoResult'];
export type AuditAskNextTimeResult = Schemas['AuditAskNextTimeResult'];
export type UsageRange = Schemas['UsageRange'];
export type UsageGranularity = Schemas['UsageGranularity'];
export type UsageSource = Schemas['UsageSource'];
export type UsageSourceGroup = Schemas['UsageSourceGroup'];
export type TokenUsage = Schemas['TokenUsage'];
export type TaskUsageSummary = Schemas['TaskUsageSummary'];
export type UsageBucket = Schemas['UsageBucket'];
export type UsageSubSourceItem = Schemas['UsageSubSourceItem'];
export type UsageSourceItem = Schemas['UsageSourceItem'];
export type UsageModelItem = Schemas['UsageModelItem'];
export type UsageTaskItem = Schemas['UsageTaskItem'];
export type UsageSummary = Schemas['UsageSummary'];
export type MemoryScope = Schemas['MemoryScope'];
export type MemoryStatus = Schemas['MemoryStatus'];
export type MemoryOrigin = Schemas['MemoryOrigin'];
export type MemorySourceRef = Schemas['MemorySourceRef'];
export type MemoryNode = Schemas['MemoryNode'];
export type MemoryCreate = Schemas['MemoryCreate'];
export type MemoryChange = Schemas['MemoryChange'];
export type DreamRun = Schemas['DreamRun'];
export type MemoryDreamConfig = Schemas['MemoryDreamConfig'];
export type MemoryView = Schemas['MemoryView'];
export type SkillOrigin = Schemas['SkillOrigin'];
export type SkillSummary = Schemas['SkillSummary'];
export type SkillDetail = Schemas['SkillDetail'];
export type NewSkill = Schemas['NewSkill'];
export type SkillToggle = Schemas['SkillToggle'];
export type DeviceKind = Schemas['DeviceKind'];
export type Device = Schemas['Device'];
export type Pairing = Schemas['Pairing'];
export type OpenedPairing = Schemas['OpenedPairing'];
export type ConnectorStatus = Schemas['ConnectorStatus'];
export type Connector = Schemas['Connector'];
export type ConnectorName = Connector['name'];
export type DevicesSetup = Schemas['DevicesSetup'];
export type SourceStatus = Schemas['SourceStatus'];
export type PluginState = Schemas['PluginState'];
export type PluginChange = Schemas['PluginChange'];
export type PluginField = Schemas['PluginField'];
export type PluginBinding = Schemas['PluginBinding'];
export type PluginConfigChange = Schemas['PluginConfigChange'];
export type PluginSetup = Schemas['PluginSetup'];
export type NewCustomMcpPlugin = Schemas['NewCustomMcpPlugin'];
export type PairResult = Schemas['PairResult'];
export type OpenLoopStatus = Schemas['OpenLoopStatus'];
export type OpenLoopPatch = Schemas['OpenLoopPatch'];
export type OpenLoopView = Schemas['OpenLoopView'];
export type WarmContextItem = Schemas['WarmContextItem'];
export type ProactiveOutboxKind = Schemas['ProactiveOutboxKind'];
export type ProactiveOutboxStatus = Schemas['ProactiveOutboxStatus'];
export type ProactiveOutboxItem = Schemas['ProactiveOutboxItem'];
export type ProactivityStats = Schemas['ProactivityStats'];
export type ProactiveSpecConfig = Schemas['ProactiveSpecConfig'];
export type ProactiveReplayScorecard = Schemas['ProactiveReplayScorecard'];
export type ProactiveSpecVersionView = Schemas['ProactiveSpecVersionView'];
export type ProactiveSpecOverview = Schemas['ProactiveSpecOverview'];
export type ProactiveSpecRollbackRequest = Schemas['ProactiveSpecRollbackRequest'];
export type ProactiveEvolutionRunView = Schemas['ProactiveEvolutionRunView'];
export type Event = Schemas['Event'];
export type EventData = Schemas['EventData'];

export {
  extractStructuredConclusion,
  sanitizeTaskConclusion,
  TASK_CONCLUSION_MAX_CHARS,
  TASK_CONCLUSION_MIN_CHARS,
  TASK_SUMMARY_MAX_OUTPUT_PATH,
  TASK_SUMMARY_MAX_OUTPUTS,
  validateTaskResultSummary,
  earlierRoundResults,
  TASK_SUMMARY_MAX_EARLIER,
} from './task-summary.ts';

/** Every effect kind, for code that checks values at run time. The test keeps it equal to the spec. */
export const EFFECT_KINDS = [
  'read-only',
  'local-write',
  'external-write',
  'sends-as-user',
  'irreversible',
  'money',
  'public',
] as const satisfies readonly EffectKind[];

// Fails to compile if the spec gains a kind this list lacks.
type Missing = Exclude<EffectKind, (typeof EFFECT_KINDS)[number]>;
const complete: [Missing] extends [never] ? true : Missing = true;
void complete;

/** Every approval reason code, for runtime validation and catalog coverage checks. */
export const APPROVAL_REASON_CODES = [
  'blocked_by_rule',
  'auto_allowed_workspace',
  'auto_allowed_read_only',
  'auto_allowed_grant',
  'auto_allowed_full_access',
  'auto_allowed_judge',
  'auto_allowed_user_request',
  'auto_allowed_worker_autonomous',
  'confirm_floor_push',
  'confirm_floor_public',
  'confirm_floor_sends_as_user',
  'confirm_floor_irreversible',
  'confirm_floor_money',
  'confirm_floor_external_write',
  'confirm_floor_rule',
  'proposal_unwatched',
  'proposal_revised',
  'ask_rule',
  'concurrent_repo_task',
  'auto_high_risk',
  'auto_intent_mismatch',
  'auto_no_intent',
  'auto_judge_failed',
  'ask_mode',
  'no_standing_grant',
  'worker_read_outside',
  'worker_write_outside',
  'worker_protected_write',
  'worker_shell_command',
  'worker_command_outside',
  'worker_network_access',
  'worker_extra_permissions',
  'worker_external_tool',
  'worker_switch_mode',
  'worker_workspace_write',
] as const satisfies readonly ApprovalReasonCode[];

type MissingReasonCode = Exclude<ApprovalReasonCode, (typeof APPROVAL_REASON_CODES)[number]>;
const completeReasonCodes: [MissingReasonCode] extends [never] ? true : MissingReasonCode = true;
void completeReasonCodes;
