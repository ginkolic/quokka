// Pure view-model, API helper, and settle-guarded interaction logic for the conversation task
// handoff card (#114, Today redesign §5.4, §4.4.2). Kept JSX-free so both components and
// node --test suites exercise the exact same state transitions and 500ms settle guard.
import type {
  Approval,
  ChatMessage,
  NeedsYouItem,
  TaskProposal,
  TaskRepositoryChoice,
} from '@quokka/protocol';
import { t } from '@quokka/strings';
import { approvalModeText, approvalReasonText } from './audit.ts';
import { decideApproval, type CallOptions, type DecideResult } from './needs-you.ts';
import type { SettleGuard } from './settle.ts';
import { clockTime } from './time.ts';

/** Matches the daemon approval gate's revision feedback character limit. */
export const HANDOFF_FEEDBACK_MAX = 2000;
/** Matches the daemon task proposal editable goal character limit. */
export const HANDOFF_GOAL_MAX = 4000;

export type HandoffDecisionPayload =
  | { answer: 'once'; content?: string; repositories?: TaskRepositoryChoice[]; runtime?: string }
  | { answer: 'deny' }
  | { answer: 'revise'; feedback: string };

/**
 * Merge a persisted `ChatMessage.proposals` entry with live SSE waiting/settled approvals and
 * immediate HTTP response state. Prefers a settled `started` proposal with `taskId`, then any
 * settled state, then live waiting state, falling back to the persisted snapshot.
 */
export function resolveLiveProposal(
  persisted: TaskProposal,
  sources: {
    waiting?: Approval | undefined;
    settled?: Approval | undefined;
    local?: TaskProposal | undefined;
  },
): TaskProposal {
  const candidates = [
    sources.settled?.proposal,
    sources.local,
    sources.waiting?.proposal,
    persisted,
  ].filter((item): item is TaskProposal => item !== undefined);

  const startedWithTask = candidates.find(
    (item) => item.state === 'started' && Boolean(item.taskId),
  );
  if (startedWithTask) return startedWithTask;

  const nonWaiting = candidates.find((item) => item.state !== 'waiting');
  if (nonWaiting) return nonWaiting;

  return candidates[0] ?? persisted;
}

/** Collect deduplicated task proposals attached to the messages of one grouped assistant entry. */
export function collectProposalsForMessageIds(
  messageIds: readonly number[],
  messages: readonly ChatMessage[],
): TaskProposal[] {
  if (messageIds.length === 0) return [];
  const wanted = new Set(messageIds);
  const seen = new Set<string>();
  const result: TaskProposal[] = [];
  for (const msg of messages) {
    if (!wanted.has(msg.id) || !msg.proposals || msg.proposals.length === 0) continue;
    for (const proposal of msg.proposals) {
      if (seen.has(proposal.approvalId)) continue;
      seen.add(proposal.approvalId);
      result.push(proposal);
    }
  }
  return result;
}

/**
 * True when an approval belongs to the visible main conversation (a watched assistant turn),
 * rather than to a worker task or an unwatched background routine run whose messages are internal
 * and never enter the main conversation (PRODUCT 3.3).
 */
export function isConversationApproval(approval: Approval): boolean {
  if (approval.taskId !== 'assistant') return false;
  if (approval.routineId !== undefined) return false;
  if (approval.expiresAt !== undefined) return false;
  if (
    approval.reasonCode === 'proposal_unwatched' ||
    approval.proposal?.reasonCode === 'proposal_unwatched'
  ) {
    return false;
  }
  return true;
}

/** Human-readable origin label for an assistant-scoped approval (main conversation vs routine). */
export function approvalSourceLabel(approval: Approval): string {
  if (approval.routineTitle?.trim()) {
    return t('approval.fromRoutine', { title: approval.routineTitle.trim() });
  }
  if (!isConversationApproval(approval)) {
    return t('approval.fromRoutineBare');
  }
  return t('assistant.cardFrom');
}

/**
 * Pick the first Needs you item waiting outside Conversation (worker approval, routine approval,
 * review, reminder, or event source), skipping approvals already rendered inline in Conversation
 * (both non-proposal approval cards and `start_task` handoff proposal cards).
 */
export function selectOutsideConversationNeedsYouItem(
  items: readonly NeedsYouItem[] | undefined,
  approvals: Readonly<Record<string, Approval>>,
): NeedsYouItem | undefined {
  if (!items || items.length === 0) return undefined;
  return items.find((item) => {
    if (!item.approvalId) return true;
    const approval = approvals[item.approvalId];
    return !approval || !isConversationApproval(approval);
  });
}

/**
 * Find waiting or recently settled main-conversation assistant task proposals not yet linked onto
 * any persisted visible `ChatMessage.proposals` (for example while the assistant turn is still
 * streaming). Excludes unwatched/routine proposals (whose originating messages are internal) and
 * settled proposals older than the current visible message window (e.g. pruned by `recent(200)`
 * across an SSE reconnect) so historical proposals never resurrect at the conversation tail.
 */
export function collectOrphanProposals(
  messages: readonly ChatMessage[],
  approvals: Readonly<Record<string, Approval>>,
  settled: Readonly<Record<string, Approval>>,
  renderedMessageIds?: { has(id: number): boolean },
): TaskProposal[] {
  const attached = new Set<string>();
  let oldestMessageMs = Number.POSITIVE_INFINITY;
  for (const msg of messages) {
    const ms = Date.parse(msg.at);
    if (Number.isFinite(ms) && ms < oldestMessageMs) oldestMessageMs = ms;
    if (renderedMessageIds && !renderedMessageIds.has(msg.id)) continue;
    for (const proposal of msg.proposals ?? []) {
      attached.add(proposal.approvalId);
    }
  }

  const seen = new Set<string>();
  const result: TaskProposal[] = [];
  const add = (approval: Approval, isSettled: boolean) => {
    if (!isConversationApproval(approval) || !approval.proposal) return;
    if (isSettled && Number.isFinite(oldestMessageMs)) {
      const createdMs = Date.parse(approval.createdAt);
      if (Number.isFinite(createdMs) && createdMs < oldestMessageMs) return;
    }
    const id = approval.proposal.approvalId;
    if (attached.has(id) || seen.has(id)) return;
    seen.add(id);
    result.push(approval.proposal);
  };

  for (const approval of Object.values(settled)) add(approval, true);
  for (const approval of Object.values(approvals)) add(approval, false);
  return result;
}

/** Worker line ("交给"): runtime name, plus optional model and thinking level. */
export function formatHandoffWorker(proposal: TaskProposal): string {
  if (proposal.assignments && proposal.assignments.length > 1) {
    return proposal.assignments
      .map((part, idx) => {
        const before =
          idx === 0 ? '' : t(part.together ? 'task.lineup.together' : 'task.lineup.next');
        const pause = part.pauseAfter ? `（${t('handoff.assignment.pause')}）` : '';
        return `${before}${part.runtime} ${part.title}${pause}`;
      })
      .join('');
  }
  return [proposal.runtime, proposal.model, proposal.thinking].filter(Boolean).join(' · ');
}

/** Expected approval list ("会先问你") joined with Chinese enumeration comma. */
export function formatHandoffWillAsk(proposal: TaskProposal): string {
  return proposal.willAsk.length > 0
    ? proposal.willAsk.join(t('handoff.listSeparator'))
    : t('handoff.willAskNone');
}

/** Attached context disclosure list ("带入"), or undefined when nothing extra is attached. */
export function formatHandoffContext(proposal: TaskProposal): string | undefined {
  return proposal.contextItems && proposal.contextItems.length > 0
    ? proposal.contextItems.join(t('handoff.listSeparator'))
    : undefined;
}

/** True when the handoff proposal carries read-only reference context text for on-demand preview. */
export function hasProposalContextPreview(proposal: TaskProposal): boolean {
  return Boolean(proposal.context?.trim());
}

/** True when the full worker goal carries more detail than the one-line summary. */
export function hasDistinctProposalGoal(proposal: TaskProposal): boolean {
  const summary = proposal.summary.trim();
  const goal = proposal.goal.trim();
  return Boolean(summary && goal && summary !== goal);
}

/**
 * Filter out started proposals whose task is already represented by a notice-anchored conversation
 * card (ended `TaskResultCard` or active follow-up card in `cardsByMessageId`), preventing
 * duplicate cards or stale tail anchors while preserving waiting proposals and non-started outcomes.
 */
export function filterVisibleProposals(
  proposals: readonly TaskProposal[],
  sources: {
    approvals?: Readonly<Record<string, Approval>> | undefined;
    settled?: Readonly<Record<string, Approval>> | undefined;
    resultCardTaskIds?: ReadonlySet<string> | undefined;
    anchoredTaskIds?: ReadonlySet<string> | undefined;
  },
): TaskProposal[] {
  const hasResultIds = Boolean(sources.resultCardTaskIds && sources.resultCardTaskIds.size > 0);
  const hasAnchoredIds = Boolean(sources.anchoredTaskIds && sources.anchoredTaskIds.size > 0);
  if (!hasResultIds && !hasAnchoredIds) {
    return [...proposals];
  }
  return proposals.filter((persisted) => {
    const live = resolveLiveProposal(persisted, {
      waiting: sources.approvals?.[persisted.approvalId],
      settled: sources.settled?.[persisted.approvalId],
    });
    return !(
      live.state === 'started' &&
      live.taskId &&
      (sources.resultCardTaskIds?.has(live.taskId) || sources.anchoredTaskIds?.has(live.taskId))
    );
  });
}

/** Calm status text for non-started settled proposal states (`skipped`, `revised`, etc.). */
export function formatHandoffSettledText(proposal: TaskProposal): string {
  switch (proposal.state) {
    case 'skipped':
      return t('handoff.skipped');
    case 'revised': {
      const time = proposal.settledAt ? clockTime(proposal.settledAt) : '';
      return time ? t('handoff.revisedAt', { time }) : t('handoff.revised');
    }
    case 'expired':
      return t('handoff.expired');
    case 'void':
    default:
      return t('handoff.void');
  }
}

/**
 * Submit a task proposal decision (`once`, `deny`, or `revise` with `feedback`) via client-core's
 * `decideApproval`.
 */
export function submitProposalDecision(
  approvalId: string,
  decision: HandoffDecisionPayload,
  options: CallOptions = {},
): Promise<DecideResult> {
  if (decision.answer === 'revise')
    return decideApproval(approvalId, 'revise', { ...options, feedback: decision.feedback });
  if (decision.answer === 'deny') return decideApproval(approvalId, 'deny', options);
  return decideApproval(approvalId, 'once', {
    ...options,
    ...(decision.content !== undefined && { content: decision.content }),
    ...(decision.repositories && { repositories: decision.repositories }),
    ...(decision.runtime !== undefined && { runtime: decision.runtime }),
  });
}

export interface HandoffActionSnapshot {
  sending: 'once' | 'deny' | 'revise' | undefined;
  revising: boolean;
  error: string | undefined;
  proposal: TaskProposal;
}

/**
 * Pure interaction controller used in unit tests and mirrored by the web/mobile cards to guarantee
 * identical three-outcome handling, replying-period revise protection, and 500ms settle guarding.
 */
export function createHandoffController(params: {
  proposal: TaskProposal;
  settle: SettleGuard;
  isReplying: () => boolean;
  isOffline: () => boolean;
  submit: (decision: HandoffDecisionPayload) => Promise<DecideResult>;
  onOpenTask?: (taskId: string) => void;
}) {
  let current: TaskProposal = params.proposal;
  let sending: 'once' | 'deny' | 'revise' | undefined;
  let revising = false;
  let error: string | undefined;

  const snapshot = (): HandoffActionSnapshot => ({
    sending,
    revising,
    error,
    proposal: current,
  });

  const canRevise = () =>
    current.state === 'waiting' && !sending && !params.isOffline() && !params.isReplying();

  const start = async (editedGoal?: string): Promise<boolean> => {
    if (params.settle.settling() || sending || params.isOffline() || current.state !== 'waiting') {
      return false;
    }
    let content: string | undefined;
    if (editedGoal !== undefined) {
      const trimmed = editedGoal.trim();
      if (!trimmed) {
        error = t('handoff.editGoalEmpty');
        return false;
      }
      if (trimmed !== current.goal.trim()) content = trimmed;
    }
    params.settle.moved();
    sending = 'once';
    error = undefined;
    const result = await params.submit(
      content !== undefined ? { answer: 'once', content } : { answer: 'once' },
    );
    if (result.ok) {
      sending = undefined;
      revising = false;
      if (result.approval.proposal) current = result.approval.proposal;
      else current = { ...current, state: 'started', settledAt: new Date().toISOString() };
      params.settle.moved();
      return true;
    }
    sending = undefined;
    error =
      result.status === 0 ? t('handoff.offline') : (result.message ?? t('handoff.actionFailed'));
    return false;
  };

  const skip = async (): Promise<boolean> => {
    if (params.settle.settling() || sending || params.isOffline() || current.state !== 'waiting') {
      return false;
    }
    params.settle.moved();
    sending = 'deny';
    error = undefined;
    const result = await params.submit({ answer: 'deny' });
    if (result.ok) {
      sending = undefined;
      revising = false;
      if (result.approval.proposal) current = result.approval.proposal;
      else current = { ...current, state: 'skipped', settledAt: new Date().toISOString() };
      params.settle.moved();
      return true;
    }
    sending = undefined;
    error =
      result.status === 0 ? t('handoff.offline') : (result.message ?? t('handoff.actionFailed'));
    return false;
  };

  const openRevise = (): boolean => {
    if (params.settle.settling() || !canRevise()) return false;
    params.settle.moved();
    revising = true;
    error = undefined;
    return true;
  };

  const closeRevise = (): boolean => {
    if (params.settle.settling() || !revising) return false;
    params.settle.moved();
    revising = false;
    error = undefined;
    return true;
  };

  const submitRevise = async (rawFeedback: string): Promise<boolean> => {
    if (params.settle.settling() || sending || params.isOffline() || current.state !== 'waiting') {
      return false;
    }
    if (params.isReplying()) {
      error = t('handoff.reviseDisabledReplying');
      return false;
    }
    const feedback = rawFeedback.trim();
    if (!feedback) return false;
    params.settle.moved();
    sending = 'revise';
    error = undefined;
    const result = await params.submit({ answer: 'revise', feedback });
    if (result.ok) {
      sending = undefined;
      revising = false;
      if (result.approval.proposal) current = result.approval.proposal;
      else {
        current = {
          ...current,
          state: 'revised',
          feedback,
          settledAt: new Date().toISOString(),
        };
      }
      params.settle.moved();
      return true;
    }
    sending = undefined;
    error =
      result.status === 0 ? t('handoff.offline') : (result.message ?? t('handoff.actionFailed'));
    return false;
  };

  const openTask = (): boolean => {
    if (params.settle.settling()) return false;
    if (current.state !== 'started' || !current.taskId) return false;
    params.onOpenTask?.(current.taskId);
    return true;
  };

  return {
    snapshot,
    canRevise,
    start,
    skip,
    openRevise,
    closeRevise,
    submitRevise,
    openTask,
  };
}

export interface HandoffWhyAskView {
  short: string;
  detail: string;
  modeLabel?: string;
  note?: string;
}

/**
 * Localized explanation for the expandable "为什么问你" row on waiting proposal cards (#183).
 * Returns undefined for historical proposals without reason fields so no empty row renders.
 */
export function formatHandoffWhyAsk(proposal: TaskProposal): HandoffWhyAskView | undefined {
  const mapped = approvalReasonText(proposal.reasonCode);
  const rawNote = proposal.reason?.trim() || undefined;
  if (!mapped && !rawNote) return undefined;
  const modeLabel = approvalModeText(proposal.approvalMode);
  if (mapped) {
    const note =
      rawNote && rawNote !== mapped.short && rawNote !== mapped.detail ? rawNote : undefined;
    return {
      short: mapped.short,
      detail: mapped.detail,
      ...(modeLabel ? { modeLabel } : {}),
      ...(note ? { note } : {}),
    };
  }
  return {
    short: rawNote!,
    detail: rawNote!,
    ...(modeLabel ? { modeLabel } : {}),
  };
}
