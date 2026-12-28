// Inline task handoff card in the conversation (#114; DESIGN 3, 5, 6, 7, 8, 9, 10, 12, 14;
// Today redesign §5.4, §4.4.2). The assistant proposes a task without starting it; nothing runs
// until the user presses 开始. Collapsing swaps the card for a calm result row or status line and
// engages the 500ms pointer-settle guard so accidental double clicks hit nothing.
import {
  buildTaskCardSummary,
  cleanStepTitle,
  ended,
  formatTaskStartedAt,
  initialRepoEdits,
  isPendingNextTask,
  repoChoices,
  taskLineSaysStatus,
  taskResultKey,
  taskRounds,
  repositoryLabel,
} from '@quokka/client-core';
import type { Approval, Task, TaskProposal } from '@quokka/protocol';
import { t } from '@quokka/strings';
import { ArrowBendUpLeft, CaretDown, CaretRight, ListChecks, Warning } from '@phosphor-icons/react';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { taskPath } from '../lib/router.ts';
import { useShell } from '../lib/shell-context.ts';
import {
  filterVisibleProposals,
  formatHandoffContext,
  formatHandoffSettledText,
  formatHandoffWhyAsk,
  formatHandoffWillAsk,
  formatHandoffWorker,
  startedLineup,
  HANDOFF_FEEDBACK_MAX,
  HANDOFF_GOAL_MAX,
  hasDistinctProposalGoal,
  hasProposalContextPreview,
  resolveLiveProposal,
  submitProposalDecision,
  type HandoffDecisionPayload,
} from '../lib/task-handoff.ts';
import { RichText } from './rich-text.tsx';
import { HandoffRepos } from './task-handoff-repos.tsx';
import { TaskLineup } from './task-lineup.tsx';
import { StatusMark, TaskTime } from './task-parts.tsx';
import { TaskResultCard } from './task-result-card.tsx';
import {
  Alert,
  Button,
  cardClass,
  CollapsibleText,
  fieldClass,
  MetaLine,
  SegmentedControl,
  useSettle,
  type SettleGuard,
} from './ui.tsx';

export interface TaskHandoffCardProps {
  proposal: TaskProposal;
  approvals?: Readonly<Record<string, Approval>> | undefined;
  settled?: Readonly<Record<string, Approval>> | undefined;
  tasks: readonly Task[];
  resultCardTaskIds?: ReadonlySet<string> | undefined;
  anchoredTaskIds?: ReadonlySet<string> | undefined;
  /** Ready worker runtime names offered for 1-click inline switching before starting. */
  availableRuntimes?: readonly string[] | undefined;
  now?: number | undefined;
  replying: boolean;
  offline: boolean;
  settle?: SettleGuard | undefined;
  onContinueTask?: ((task: Task) => void) | undefined;
}

export function TaskHandoffCard({
  proposal: persisted,
  approvals,
  settled,
  tasks,
  resultCardTaskIds,
  anchoredTaskIds,
  availableRuntimes,
  now,
  replying,
  offline,
  settle: sharedSettle,
  onContinueTask,
}: TaskHandoffCardProps) {
  const { openTaskPanel } = useShell();
  const localSettle = useSettle();
  const settle = sharedSettle ?? localSettle;

  const [localProposal, setLocalProposal] = useState<TaskProposal | undefined>();
  const [sending, setSending] = useState<'once' | 'deny' | 'revise' | undefined>();
  const [revising, setRevising] = useState(false);
  const [feedback, setFeedback] = useState('');
  const [showGoal, setShowGoal] = useState(false);
  const [showContext, setShowContext] = useState(false);
  const [showWhy, setShowWhy] = useState(false);
  const [editingGoal, setEditingGoal] = useState(false);
  const [goalDraft, setGoalDraft] = useState(persisted.goal);
  const [goalInvalid, setGoalInvalid] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [repoEdits, setRepoEdits] = useState(() => initialRepoEdits(persisted.repositories ?? []));
  const [selectedRuntime, setSelectedRuntime] = useState(persisted.runtime);

  const reviseInputId = useId();
  const reviseHintId = useId();
  const goalInputId = useId();
  const contextDetailId = useId();
  const whyDetailId = useId();
  const reviseFieldRef = useRef<HTMLTextAreaElement>(null);
  const goalFieldRef = useRef<HTMLTextAreaElement>(null);
  const lastCompositionEndRef = useRef<number | null>(null);

  const proposal = resolveLiveProposal(persisted, {
    waiting: approvals?.[persisted.approvalId],
    settled: settled?.[persisted.approvalId],
    local: localProposal,
  });

  const runtimeChoices = useMemo(() => {
    if (proposal.assignments && proposal.assignments.length > 0) return [];
    const seen = new Set<string>();
    const list: string[] = [];
    for (const name of availableRuntimes ?? []) {
      const trimmed = name.trim();
      if (trimmed && !seen.has(trimmed)) {
        seen.add(trimmed);
        list.push(trimmed);
      }
    }
    if (proposal.runtime && !seen.has(proposal.runtime)) {
      list.unshift(proposal.runtime);
    }
    return list;
  }, [availableRuntimes, proposal.assignments, proposal.runtime]);

  useEffect(() => {
    setSelectedRuntime(proposal.runtime);
  }, [proposal.approvalId, proposal.runtime]);

  // Engage the 500ms settle guard whenever the card collapses out of the waiting state, including
  // when settled from another device over SSE.
  const prevStateRef = useRef(proposal.state);
  useEffect(() => {
    if (prevStateRef.current === 'waiting' && proposal.state !== 'waiting') {
      settle.moved();
      setRevising(false);
      setEditingGoal(false);
    }
    prevStateRef.current = proposal.state;
  }, [proposal.state, settle]);

  useEffect(() => {
    if (revising) {
      reviseFieldRef.current?.focus({ preventScroll: true });
    }
  }, [revising]);

  useEffect(() => {
    if (editingGoal) {
      goalFieldRef.current?.focus({ preventScroll: true });
    }
  }, [editingGoal]);

  const busy = sending !== undefined;
  const reviseDisabled = busy || offline || replying;

  const runDecision = async (decision: HandoffDecisionPayload) => {
    if (settle.settling() || busy || offline || proposal.state !== 'waiting') return;
    if (decision.answer === 'revise') {
      if (replying) {
        setError(t('handoff.reviseDisabledReplying'));
        return;
      }
      if (!decision.feedback.trim()) return;
    }
    settle.moved();
    setSending(decision.answer);
    setError(undefined);
    const result = await submitProposalDecision(proposal.approvalId, decision);
    setSending(undefined);
    if (!result.ok) {
      setError(
        result.status === 0 ? t('handoff.offline') : (result.message ?? t('handoff.actionFailed')),
      );
      return;
    }
    settle.moved();
    setRevising(false);
    setEditingGoal(false);
    setGoalInvalid(false);
    setFeedback('');
    if (result.approval.proposal) {
      setLocalProposal(result.approval.proposal);
    } else if (decision.answer === 'once') {
      setLocalProposal({ ...proposal, state: 'started', settledAt: new Date().toISOString() });
    } else if (decision.answer === 'deny') {
      setLocalProposal({ ...proposal, state: 'skipped', settledAt: new Date().toISOString() });
    } else {
      setLocalProposal({
        ...proposal,
        state: 'revised',
        feedback: decision.feedback,
        settledAt: new Date().toISOString(),
      });
    }
  };

  if (proposal.state === 'started') {
    const task = proposal.taskId ? tasks.find((item) => item.id === proposal.taskId) : undefined;
    const title = task?.title ?? proposal.title;
    const effectiveNow = now ?? Date.now();

    const handleOpen = (targetId: string) => (event: React.MouseEvent<HTMLAnchorElement>) => {
      if (settle.settling()) {
        event.preventDefault();
        return;
      }
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
        return;
      }
      event.preventDefault();
      openTaskPanel(targetId, 'chat');
    };

    const handleOpenKeyDown =
      (targetId: string) => (event: React.KeyboardEvent<HTMLAnchorElement>) => {
        if (event.key !== ' ') return;
        event.preventDefault();
        if (settle.settling()) return;
        openTaskPanel(targetId, 'chat');
      };

    // If this task is already anchored in-place on a notice card (ended or active follow-up),
    // yield silently so the task never renders a second card at the conversation tail.
    if (task && anchoredTaskIds?.has(task.id)) return null;

    // Once the task has ended, yield silently when a separate notice-anchored TaskResultCard
    // already represents it, or swap in-place to TaskResultCard so the task stays at one stable
    // position across its entire lifecycle (active -> ended -> follow-up -> ended).
    if (task && (ended(task) || isPendingNextTask(task))) {
      if (resultCardTaskIds?.has(task.id)) return null;
      return (
        <TaskResultCard
          task={task}
          resultKey={taskResultKey(task.id, `turn:${Math.max(1, task.turnCount ?? 1)}`)}
          now={effectiveNow}
          offline={offline}
          {...(onContinueTask ? { onContinueTask } : {})}
        />
      );
    }

    // Active task: unified Quiet Ink live task card matching `Tasks` / `TaskLink` (DESIGN 4, 8).
    const stepText = task?.currentStep
      ? cleanStepTitle(task.currentStep)
      : t('handoff.startedPreparing');
    const showStatus = task ? !taskLineSaysStatus(task) : true;
    const statusLabel = t(`task.status.${task?.status ?? 'queued'}`);
    const startedAt = task?.createdAt || proposal.settledAt;
    const startedLabel = formatTaskStartedAt(startedAt);
    const turnCount = task ? taskRounds(task) : 1;
    const prLabel = task ? buildTaskCardSummary(task).prLabel : undefined;
    const liveBody = (
      <>
        <span className="mt-1 flex size-4 shrink-0 items-center justify-center">
          <StatusMark status={task?.status ?? 'queued'} />
        </span>
        <span className="flex min-w-0 flex-1 flex-col gap-1">
          <span className="flex min-w-0 items-center justify-between gap-2">
            <span className="min-w-0 truncate font-semibold text-text-primary">{title}</span>
            {proposal.taskId && (
              <CaretRight aria-hidden size={16} className="shrink-0 text-text-muted" />
            )}
          </span>
          <span className="truncate text-secondary text-text-secondary" title={stepText}>
            {stepText}
          </span>
          {(!showStatus || task?.status === 'running') && (
            <span className="sr-only">{statusLabel}</span>
          )}
          <MetaLine
            items={[
              <TaskLineup key="lineup" task={task ?? startedLineup(proposal)} />,
              startedLabel && (
                <time key="started" dateTime={startedAt} className="tabular-nums">
                  {startedLabel}
                </time>
              ),
              // The running time beside it already says it is at work.
              showStatus && task?.status !== 'running' && statusLabel,
              turnCount > 1 && t('task.turnDivider', { num: turnCount }),
              prLabel,
              task && <TaskTime key="time" task={task} now={effectiveNow} />,
            ]}
          />
        </span>
      </>
    );

    if (proposal.taskId) {
      const targetId = proposal.taskId;
      return (
        <a
          href={taskPath(targetId)}
          aria-label={t('task.card.openAria', { title })}
          onClick={handleOpen(targetId)}
          onKeyDown={handleOpenKeyDown(targetId)}
          className={`${cardClass} flex min-h-11 items-start gap-3 px-4 py-3 text-text-primary transition-[background-color,opacity] hover:bg-surface-sunken active:opacity-90 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent`}
        >
          {liveBody}
        </a>
      );
    }

    return (
      <div
        role="status"
        className={`${cardClass} flex min-h-11 items-start gap-3 px-4 py-3 text-text-primary`}
      >
        {liveBody}
      </div>
    );
  }

  if (proposal.state !== 'waiting') {
    return (
      <p role="status" className="qk-enter text-secondary text-text-secondary">
        {formatHandoffSettledText(proposal)}
      </p>
    );
  }

  const workerText = formatHandoffWorker(proposal);
  const contextText = formatHandoffContext(proposal);
  const hasContextPreview = hasProposalContextPreview(proposal);
  const willAskText = formatHandoffWillAsk(proposal);
  const whyAsk = formatHandoffWhyAsk(proposal);
  const whatText = proposal.summary || proposal.goal;
  const hasDistinctGoal = hasDistinctProposalGoal(proposal);
  const trimmedDraft = goalDraft.trim();
  const isGoalModified =
    editingGoal && trimmedDraft.length > 0 && trimmedDraft !== proposal.goal.trim();
  const runtimeOverride = selectedRuntime !== proposal.runtime ? selectedRuntime : undefined;
  const isCardModified = isGoalModified || Boolean(runtimeOverride);

  const repositories = repoChoices(repoEdits, proposal.repositories ?? []);
  const handleStart = () => {
    if (editingGoal) {
      if (!trimmedDraft) {
        setGoalInvalid(true);
        setError(t('handoff.editGoalEmpty'));
        goalFieldRef.current?.focus({ preventScroll: true });
        return;
      }
      void runDecision({
        answer: 'once',
        ...(trimmedDraft !== proposal.goal.trim() && { content: trimmedDraft }),
        ...(repositories && { repositories }),
        ...(runtimeOverride && { runtime: runtimeOverride }),
      });
      return;
    }
    void runDecision({
      answer: 'once',
      ...(repositories && { repositories }),
      ...(runtimeOverride && { runtime: runtimeOverride }),
    });
  };

  return (
    <article
      data-card="task"
      aria-label={t('handoff.cardAria', { title: proposal.title })}
      aria-busy={busy}
      className="overflow-hidden rounded-card border border-line bg-surface-card"
    >
      <div className="flex min-h-11 items-center gap-2 border-b border-line px-5 py-2 text-secondary font-medium text-text-secondary">
        <ListChecks aria-hidden size={16} className="shrink-0" />
        <span>{t('handoff.header')}</span>
      </div>

      <div className="flex flex-col gap-3 px-5 pt-4 pb-5">
        <h3 className="text-heading font-semibold break-words text-text-primary">
          {proposal.title}
        </h3>

        <dl className="flex flex-col gap-2 text-secondary">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <dt className="w-18 shrink-0 text-text-muted">{t('handoff.field.worker')}</dt>
            <dd className="min-w-0 flex-1 basis-50 [overflow-wrap:anywhere] text-text-primary">
              {runtimeChoices.length > 1 ? (
                <div className="flex flex-wrap items-center gap-2" data-runtime-picker="">
                  <SegmentedControl
                    aria-label={t('handoff.runtimePickerAria')}
                    value={selectedRuntime}
                    disabled={busy || offline}
                    onChange={setSelectedRuntime}
                    options={runtimeChoices.map((name) => ({ value: name, label: name }))}
                  />
                  {selectedRuntime === proposal.runtime &&
                    (proposal.model || proposal.thinking) && (
                      <span className="text-caption text-text-muted">
                        {[proposal.model, proposal.thinking].filter(Boolean).join(' · ')}
                      </span>
                    )}
                </div>
              ) : (
                workerText
              )}
            </dd>
          </div>
          <div className="flex flex-wrap gap-x-3">
            <dt className="w-18 shrink-0 text-text-muted">{t('handoff.field.where')}</dt>
            <dd className="min-w-0 flex-1 basis-50 [overflow-wrap:anywhere] text-text-primary">
              {proposal.repositories?.length ? (
                <div className="flex flex-col gap-1.5">
                  <HandoffRepos
                    proposal={proposal}
                    edits={repoEdits}
                    onChange={setRepoEdits}
                    disabled={busy || offline}
                  />
                  {proposal.inPlaceWrite && (
                    <span className="inline-flex items-center gap-1.5 text-caption font-medium text-status-needs-you">
                      <Warning aria-hidden size={16} className="shrink-0" />
                      <span>{t('handoff.inPlaceWrite')}</span>
                    </span>
                  )}
                </div>
              ) : proposal.repository ? (
                <>
                  <span className="font-mono">{repositoryLabel(proposal.repository)}</span>
                  {' · '}
                  {proposal.branch ? (
                    <>
                      {t('handoff.newBranch')} <span className="font-mono">{proposal.branch}</span>
                    </>
                  ) : (
                    <span className="text-text-secondary">{t('handoff.detachedCopy')}</span>
                  )}
                </>
              ) : (
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <span>
                    {proposal.where}
                    {proposal.branch && (
                      <>
                        {' · '}
                        {t('handoff.newBranch')}{' '}
                        <span className="font-mono">{proposal.branch}</span>
                      </>
                    )}
                  </span>
                  {proposal.inPlaceWrite && (
                    <span className="inline-flex items-center gap-1 text-caption font-medium text-status-needs-you">
                      <Warning aria-hidden size={16} className="shrink-0" />
                      <span>{t('handoff.inPlaceWrite')}</span>
                    </span>
                  )}
                </div>
              )}
            </dd>
          </div>
          <div className="flex flex-wrap gap-x-3">
            <dt className="w-18 shrink-0 text-text-muted">{t('handoff.field.what')}</dt>
            <dd className="min-w-0 flex-1 basis-50 text-text-primary">
              {editingGoal ? (
                <div className="flex flex-col gap-2">
                  <label htmlFor={goalInputId} className="sr-only">
                    {t('handoff.editGoalLabel')}
                  </label>
                  <textarea
                    id={goalInputId}
                    name="goal"
                    ref={goalFieldRef}
                    value={goalDraft}
                    rows={3}
                    maxLength={HANDOFF_GOAL_MAX}
                    disabled={busy || offline}
                    aria-invalid={goalInvalid || undefined}
                    onChange={(event) => {
                      setGoalDraft(event.target.value);
                      if (goalInvalid) {
                        setGoalInvalid(false);
                        setError(undefined);
                      }
                    }}
                    onKeyDown={(event) => {
                      if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
                        event.preventDefault();
                        settle.moved();
                        setEditingGoal(false);
                        setGoalDraft(proposal.goal);
                        setGoalInvalid(false);
                        setError(undefined);
                      }
                    }}
                    className={`${fieldClass} w-full min-h-24 max-h-60 resize-y overflow-y-auto py-2 text-secondary [field-sizing:content]`}
                  />
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      type="button"
                      variant="ghost"
                      disabled={busy}
                      onClick={settle.guard(() => {
                        settle.moved();
                        setEditingGoal(false);
                        setGoalDraft(proposal.goal);
                        setGoalInvalid(false);
                        setError(undefined);
                      })}
                    >
                      {t('common.cancel')}
                    </Button>
                  </div>
                </div>
              ) : (
                <div className="flex flex-col items-start gap-1">
                  {hasDistinctGoal && showGoal ? (
                    <div className="w-full rounded-row bg-surface-sunken px-3 py-2 text-text-primary">
                      <RichText nested compact surface="sunken">
                        {proposal.goal}
                      </RichText>
                    </div>
                  ) : (
                    <CollapsibleText
                      text={whatText}
                      maxChars={220}
                      maxLines={4}
                      clampClass="line-clamp-4"
                      textClassName="whitespace-pre-wrap text-text-primary"
                    />
                  )}
                  <div className="flex flex-wrap items-center gap-x-1">
                    {hasDistinctGoal && (
                      <Button
                        type="button"
                        variant="ghost"
                        aria-expanded={showGoal}
                        disabled={busy}
                        onClick={() => setShowGoal((open) => !open)}
                        className="h-auto min-h-11 px-1 py-1 text-caption text-text-secondary"
                      >
                        {t(showGoal ? 'handoff.hideGoal' : 'handoff.showGoal')}
                      </Button>
                    )}
                    <Button
                      type="button"
                      variant="ghost"
                      aria-expanded={editingGoal}
                      disabled={busy || offline}
                      onClick={settle.guard(() => {
                        settle.moved();
                        setRevising(false);
                        setGoalDraft(proposal.goal);
                        setGoalInvalid(false);
                        setError(undefined);
                        setEditingGoal(true);
                      })}
                      className="h-auto min-h-11 px-1 py-1 text-caption text-text-secondary"
                    >
                      {t('handoff.editGoal')}
                    </Button>
                  </div>
                </div>
              )}
            </dd>
          </div>
          {(contextText || hasContextPreview) && (
            <div className="flex flex-wrap items-start gap-x-3">
              <dt className="w-18 shrink-0 text-text-muted">{t('handoff.field.context')}</dt>
              <dd className="min-w-0 flex-1 basis-50 [overflow-wrap:anywhere] text-text-secondary">
                <div className="flex flex-col items-start gap-1">
                  {contextText && <span>{contextText}</span>}
                  {hasContextPreview && (
                    <>
                      <button
                        type="button"
                        aria-expanded={showContext}
                        aria-controls={contextDetailId}
                        disabled={busy}
                        onClick={() => setShowContext((open) => !open)}
                        className="inline-flex min-h-11 max-w-full cursor-pointer items-center gap-1.5 rounded-row py-1 text-left text-caption text-text-secondary transition-colors hover:text-text-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
                      >
                        <span>
                          {t(showContext ? 'handoff.hideContext' : 'handoff.showContext')}
                        </span>
                        <CaretDown
                          aria-hidden
                          size={14}
                          className={
                            'shrink-0 text-text-muted transition-transform motion-reduce:transition-none ' +
                            (showContext ? 'rotate-180' : '')
                          }
                        />
                      </button>
                      {showContext && (
                        <div
                          id={contextDetailId}
                          className="flex w-full flex-col gap-1.5 rounded-row bg-surface-sunken px-3 py-2 text-secondary text-text-secondary"
                        >
                          <p className="text-caption text-text-muted">{t('handoff.contextNote')}</p>
                          <p className="max-h-60 overflow-y-auto whitespace-pre-wrap [overflow-wrap:anywhere] text-text-primary">
                            {proposal.context}
                          </p>
                        </div>
                      )}
                    </>
                  )}
                </div>
              </dd>
            </div>
          )}
          <div className="flex flex-wrap gap-x-3">
            <dt className="w-18 shrink-0 text-text-muted">{t('handoff.field.willAsk')}</dt>
            <dd className="min-w-0 flex-1 basis-50 [overflow-wrap:anywhere] text-text-primary">
              <span>{willAskText}</span>
              {proposal.reportBack === 'synthesize' && (
                <span className="mt-1 block text-caption text-text-secondary">
                  {t('task.reportBack.synthesizeTag')}
                </span>
              )}
            </dd>
          </div>
          {whyAsk && (
            <div className="flex flex-wrap items-start gap-x-3">
              <dt className="w-18 shrink-0 pt-2.5 text-text-muted">{t('handoff.field.whyAsk')}</dt>
              <dd className="min-w-0 flex-1 basis-50 text-text-secondary">
                <button
                  type="button"
                  aria-expanded={showWhy}
                  aria-controls={whyDetailId}
                  aria-label={t('handoff.whyAskToggleAria')}
                  onClick={() => setShowWhy((open) => !open)}
                  className="inline-flex min-h-11 max-w-full cursor-pointer items-center gap-1.5 rounded-row py-1 text-left text-secondary text-text-secondary transition-colors hover:text-text-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
                >
                  <span className="min-w-0 [overflow-wrap:anywhere]">{whyAsk.short}</span>
                  <CaretDown
                    aria-hidden
                    size={14}
                    className={
                      'shrink-0 text-text-muted transition-transform motion-reduce:transition-none ' +
                      (showWhy ? 'rotate-180' : '')
                    }
                  />
                </button>
                {showWhy && (
                  <div
                    id={whyDetailId}
                    className="mt-1 flex flex-col gap-1 rounded-row bg-surface-sunken px-3 py-2 text-secondary text-text-secondary"
                  >
                    <p className="[overflow-wrap:anywhere] text-text-primary">{whyAsk.detail}</p>
                    {whyAsk.note && (
                      <p className="text-caption [overflow-wrap:anywhere] text-text-secondary">
                        {t('handoff.whyAskDetailNote', { note: whyAsk.note })}
                      </p>
                    )}
                    {whyAsk.modeLabel && (
                      <p className="text-caption text-text-muted">
                        {t('handoff.whyAskMode', { mode: whyAsk.modeLabel })}
                      </p>
                    )}
                  </div>
                )}
              </dd>
            </div>
          )}
        </dl>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="primary"
            loading={sending === 'once'}
            loadingLabel={t('handoff.starting')}
            disabled={busy || offline}
            onClick={handleStart}
          >
            {t(isCardModified ? 'handoff.startEdited' : 'handoff.start')}
          </Button>
          <Button
            variant="secondary"
            disabled={reviseDisabled}
            aria-expanded={revising}
            aria-describedby={replying ? reviseHintId : undefined}
            onClick={settle.guard(() => {
              if (reviseDisabled) return;
              settle.moved();
              setEditingGoal(false);
              setGoalInvalid(false);
              setError(undefined);
              setRevising((open) => !open);
            })}
          >
            {t('handoff.revise')}
          </Button>
          <Button
            variant="secondary"
            loading={sending === 'deny'}
            loadingLabel={t('handoff.skipping')}
            disabled={busy || offline}
            onClick={() => void runDecision({ answer: 'deny' })}
          >
            {t('handoff.skip')}
          </Button>
        </div>

        {replying && (
          <p id={reviseHintId} className="text-caption text-text-muted">
            {t('handoff.reviseDisabledReplying')}
          </p>
        )}

        {revising && (
          <form
            onSubmit={(event) => {
              event.preventDefault();
              void runDecision({ answer: 'revise', feedback: feedback.trim() });
            }}
            className="qk-enter flex flex-col gap-2 rounded-card bg-surface-sunken p-3"
          >
            <div className="flex min-w-0 items-center gap-2 text-secondary text-text-secondary">
              <ArrowBendUpLeft aria-hidden size={16} className="shrink-0" />
              <label htmlFor={reviseInputId} className="min-w-0 truncate">
                {t('handoff.reviseQuote', { title: proposal.title })}
              </label>
            </div>
            <textarea
              id={reviseInputId}
              ref={reviseFieldRef}
              value={feedback}
              rows={2}
              maxLength={HANDOFF_FEEDBACK_MAX}
              disabled={busy || offline}
              placeholder={t('handoff.revisePlaceholder')}
              onChange={(event) => setFeedback(event.target.value)}
              onCompositionEnd={(event) => {
                lastCompositionEndRef.current = event.timeStamp;
              }}
              onKeyDown={(event) => {
                if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  settle.moved();
                  setRevising(false);
                  return;
                }
                if (event.key !== 'Enter' || event.shiftKey) return;
                if (
                  event.nativeEvent.isComposing ||
                  event.keyCode === 229 ||
                  (lastCompositionEndRef.current !== null &&
                    Math.abs(event.timeStamp - lastCompositionEndRef.current) < 50)
                ) {
                  return;
                }
                event.preventDefault();
                if (!replying && !busy && !offline && feedback.trim()) {
                  void runDecision({ answer: 'revise', feedback: feedback.trim() });
                }
              }}
              className={`${fieldClass} min-h-20 max-h-48 resize-none overflow-y-auto py-2 text-body [field-sizing:content]`}
            />
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="submit"
                variant="secondary"
                loading={sending === 'revise'}
                loadingLabel={t('handoff.revising')}
                disabled={busy || offline || replying || !feedback.trim()}
              >
                {t('handoff.reviseSend')}
              </Button>
              <Button
                type="button"
                variant="ghost"
                disabled={busy}
                onClick={settle.guard(() => {
                  settle.moved();
                  setRevising(false);
                  setError(undefined);
                })}
              >
                {t('common.cancel')}
              </Button>
            </div>
          </form>
        )}

        <Alert message={error} />
      </div>
    </article>
  );
}

/** Renders all task handoff cards attached to a message or orphan stream turn. */
export function TaskHandoffList({
  proposals,
  approvals,
  settled,
  tasks,
  resultCardTaskIds,
  anchoredTaskIds,
  availableRuntimes,
  now,
  replying,
  offline,
  settle,
  onContinueTask,
}: {
  proposals: readonly TaskProposal[];
  approvals?: Readonly<Record<string, Approval>> | undefined;
  settled?: Readonly<Record<string, Approval>> | undefined;
  tasks: readonly Task[];
  resultCardTaskIds?: ReadonlySet<string> | undefined;
  anchoredTaskIds?: ReadonlySet<string> | undefined;
  availableRuntimes?: readonly string[] | undefined;
  now?: number | undefined;
  replying: boolean;
  offline: boolean;
  settle?: SettleGuard | undefined;
  onContinueTask?: ((task: Task) => void) | undefined;
}) {
  const visible = filterVisibleProposals(proposals, {
    approvals,
    settled,
    resultCardTaskIds,
    anchoredTaskIds,
  });
  if (visible.length === 0) return null;
  return (
    <div className="flex flex-col gap-3">
      {visible.map((proposal) => (
        <TaskHandoffCard
          key={proposal.approvalId}
          proposal={proposal}
          approvals={approvals}
          settled={settled}
          tasks={tasks}
          resultCardTaskIds={resultCardTaskIds}
          anchoredTaskIds={anchoredTaskIds}
          availableRuntimes={availableRuntimes}
          now={now}
          replying={replying}
          offline={offline}
          settle={settle}
          onContinueTask={onContinueTask}
        />
      ))}
    </div>
  );
}
