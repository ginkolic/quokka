// Inline task handoff card in the mobile conversation (#114; DESIGN 3, 5, 6, 7, 8, 9, 10, 12, 14;
// Today redesign §5.4, §4.4.2). The assistant proposes a task without starting it; nothing runs
// until the user presses 开始. Collapsing swaps the card for a calm result row or status line and
// engages the 500ms pointer-settle guard so accidental double taps hit nothing.
import {
  buildTaskCardSummary,
  cleanStepTitle,
  duration,
  ended,
  formatTaskStartedAt,
  initialRepoEdits,
  isPendingNextTask,
  repoChoices,
  taskElapsedMs,
  taskLineSaysStatus,
  taskRounds,
  repositoryLabel,
} from '@quokka/client-core';
import type { Approval, Task, TaskProposal } from '@quokka/protocol';
import { t } from '@quokka/strings';
import * as Haptics from 'expo-haptics';
import { useRouter } from 'expo-router';
import { ArrowBendUpLeft, CaretDown, CaretRight, ListChecks, Warning } from 'phosphor-react-native';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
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
import { useQuokka } from '../state/quokka.tsx';
import { monoStyle, textStyle, useTheme } from '../theme/index.tsx';
import { Markdown } from './markdown.tsx';
import { HandoffRepos } from './task-handoff-repos.tsx';
import { TaskLineup } from './task-lineup.tsx';
import { MobileTaskResultCard } from './task-result-card.tsx';
import {
  Alert,
  Button,
  Card,
  CollapsibleText,
  MetaLine,
  StatusMark,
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
  const theme = useTheme();
  const router = useRouter();
  const { session, state } = useQuokka();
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
  const [error, setError] = useState<string | undefined>();
  const [repoEdits, setRepoEdits] = useState(() => initialRepoEdits(persisted.repositories ?? []));
  const [selectedRuntime, setSelectedRuntime] = useState(persisted.runtime);

  const proposal = resolveLiveProposal(persisted, {
    waiting: approvals?.[persisted.approvalId],
    settled: settled?.[persisted.approvalId],
    local: localProposal,
  });

  const runtimeChoices = useMemo(() => {
    if (proposal.assignments && proposal.assignments.length > 0) return [];
    const source =
      availableRuntimes ??
      (state.settings?.workers.runtimes ?? []).filter((r) => !r.unavailable).map((r) => r.name);
    const seen = new Set<string>();
    const list: string[] = [];
    for (const name of source) {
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
  }, [availableRuntimes, state.settings?.workers.runtimes, proposal.assignments, proposal.runtime]);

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

  const busy = sending !== undefined;
  const reviseDisabled = busy || offline || replying;

  const runDecision = async (decision: HandoffDecisionPayload) => {
    if (!session || settle.settling() || busy || offline || proposal.state !== 'waiting') return;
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
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
    const result = await submitProposalDecision(proposal.approvalId, decision, {
      base: `${session.origin}/api`,
      token: session.token,
    });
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

    // If this task is already anchored in-place on a notice card (ended or active follow-up),
    // yield silently so the task never renders a second card at the conversation tail.
    if (task && anchoredTaskIds?.has(task.id)) return null;

    // Once the task has ended, yield silently when the conversation's MobileTaskResultCard
    // already represents it, or swap in-place to MobileTaskResultCard when no separate result
    // card exists yet (avoiding both duplicate status lines and any empty gap).
    if (task && (ended(task) || isPendingNextTask(task))) {
      if (resultCardTaskIds?.has(task.id)) return null;
      return (
        <MobileTaskResultCard
          task={task}
          now={effectiveNow}
          offline={offline}
          {...(onContinueTask ? { onContinueTask } : {})}
        />
      );
    }

    // Active task: unified Quiet Ink live task card matching `TaskLinks` (DESIGN 4, 8).
    const stepText = task?.currentStep
      ? cleanStepTitle(task.currentStep)
      : t('handoff.startedPreparing');
    const status = task?.status ?? 'queued';
    const statusLabel = t(`task.status.${status}`);
    const showStatus = task ? !taskLineSaysStatus(task) : true;
    const startedLabel = formatTaskStartedAt(task?.createdAt || proposal.settledAt);
    const turnCount = task ? taskRounds(task) : 1;
    const prLabel = task ? buildTaskCardSummary(task).prLabel : undefined;
    const timeText = task
      ? t(turnCount > 1 ? 'task.elapsedTurn' : 'task.elapsed', {
          time: duration(taskElapsedMs(task, effectiveNow)),
        })
      : undefined;

    const liveBody = (
      <View
        style={{
          flexDirection: 'row',
          alignItems: 'flex-start',
          minHeight: theme.size.touch,
          gap: theme.space['3'],
          paddingHorizontal: theme.space['4'],
          paddingVertical: theme.space['3'],
        }}
      >
        <View style={{ marginTop: 4 }}>
          <StatusMark status={status} />
        </View>
        <View style={[styles.flex1, { gap: theme.space['1'] }]}>
          <View style={[styles.inlineRow, { gap: theme.space['2'] }]}>
            <Text
              numberOfLines={1}
              style={[
                textStyle(theme, 'body', 'semibold'),
                styles.flex1,
                { color: theme.color['text.primary'] },
              ]}
            >
              {title}
            </Text>
            {proposal.taskId ? <CaretRight size={16} color={theme.color['text.muted']} /> : null}
          </View>
          <Text
            numberOfLines={1}
            style={[
              textStyle(theme, 'secondary', 'regular'),
              { color: theme.color['text.secondary'] },
            ]}
          >
            {stepText}
          </Text>
          <MetaLine
            items={[
              <TaskLineup key="lineup" task={task ?? startedLineup(proposal)} />,
              startedLabel,
              showStatus && statusLabel,
              turnCount > 1 && t('task.turnDivider', { num: turnCount }),
              prLabel,
              timeText,
            ]}
          />
        </View>
      </View>
    );

    if (proposal.taskId) {
      const targetId = proposal.taskId;
      return (
        <Card style={styles.clip}>
          <Pressable
            accessibilityRole="link"
            accessibilityLabel={t('task.card.openAria', { title })}
            {...(showStatus ? {} : { accessibilityValue: { text: statusLabel } })}
            onPress={settle.guard(() => {
              router.push({ pathname: '/tasks/[id]', params: { id: targetId, from: 'chat' } });
            })}
            style={({ pressed }) => ({ opacity: pressed ? 0.78 : 1 })}
          >
            {liveBody}
          </Pressable>
        </Card>
      );
    }

    return <Card style={styles.clip}>{liveBody}</Card>;
  }

  if (proposal.state !== 'waiting') {
    return (
      <Text
        accessibilityLiveRegion="polite"
        style={[textStyle(theme, 'secondary', 'regular'), { color: theme.color['text.secondary'] }]}
      >
        {formatHandoffSettledText(proposal)}
      </Text>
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
  const sidePad = theme.space['4'] + theme.space['1'];

  const repositories = repoChoices(repoEdits, proposal.repositories ?? []);
  const handleStart = () => {
    if (editingGoal) {
      if (!trimmedDraft) {
        setError(t('handoff.editGoalEmpty'));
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
    <Card style={styles.clip}>
      <View
        accessibilityLabel={t('handoff.cardAria', { title: proposal.title })}
        accessibilityState={{ busy }}
      >
        <View
          style={[
            styles.inlineRow,
            {
              minHeight: theme.size.touch,
              paddingHorizontal: sidePad,
              paddingVertical: theme.space['2'],
              gap: theme.space['2'],
              borderBottomWidth: StyleSheet.hairlineWidth,
              borderBottomColor: theme.color.line,
            },
          ]}
        >
          <ListChecks size={16} color={theme.color['text.secondary']} />
          <Text
            style={[
              textStyle(theme, 'secondary', 'medium'),
              styles.flex1,
              { color: theme.color['text.secondary'] },
            ]}
          >
            {t('handoff.header')}
          </Text>
        </View>

        <View
          style={{
            paddingHorizontal: sidePad,
            paddingTop: theme.space['4'],
            paddingBottom: sidePad,
            gap: theme.space['3'],
          }}
        >
          <Text
            numberOfLines={3}
            style={[
              textStyle(theme, 'heading', 'semibold'),
              { color: theme.color['text.primary'] },
            ]}
          >
            {proposal.title}
          </Text>

          <View style={{ gap: theme.space['2'] }}>
            <View style={[styles.detailRow, { columnGap: theme.space['3'] }]}>
              <Text
                style={[
                  styles.fieldLabel,
                  textStyle(theme, 'secondary', 'regular'),
                  {
                    color: theme.color['text.muted'],
                    paddingTop: runtimeChoices.length > 1 ? theme.space['1'] : 0,
                  },
                ]}
              >
                {t('handoff.field.worker')}
              </Text>
              {runtimeChoices.length > 1 ? (
                <View style={[styles.fieldValue, { gap: theme.space['1'] }]}>
                  <View
                    accessibilityLabel={t('handoff.runtimePickerAria')}
                    style={[styles.wrapRow, { gap: theme.space['1'] }]}
                  >
                    {runtimeChoices.map((name) => {
                      const active = selectedRuntime === name;
                      return (
                        <Pressable
                          key={name}
                          accessibilityRole="button"
                          accessibilityState={{ selected: active, disabled: busy || offline }}
                          disabled={busy || offline}
                          onPress={() => {
                            void Haptics.selectionAsync().catch(() => {});
                            setSelectedRuntime(name);
                          }}
                          style={({ pressed }) => ({
                            minHeight: 34,
                            paddingHorizontal: theme.space['3'],
                            paddingVertical: theme.space['1'],
                            borderRadius: theme.radius.button,
                            borderWidth: StyleSheet.hairlineWidth,
                            borderColor: active ? theme.color.accent : theme.color.line,
                            backgroundColor: active
                              ? theme.color['accent.soft']
                              : theme.color['surface.sunken'],
                            justifyContent: 'center',
                            opacity: pressed ? 0.75 : 1,
                          })}
                        >
                          <Text
                            style={[
                              textStyle(theme, 'caption', active ? 'semibold' : 'medium'),
                              {
                                color: active ? theme.color.accent : theme.color['text.secondary'],
                              },
                            ]}
                          >
                            {name}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>
                  {selectedRuntime === proposal.runtime && (proposal.model || proposal.thinking) ? (
                    <Text
                      style={[
                        textStyle(theme, 'caption', 'regular'),
                        { color: theme.color['text.muted'] },
                      ]}
                    >
                      {[proposal.model, proposal.thinking].filter(Boolean).join(' · ')}
                    </Text>
                  ) : null}
                </View>
              ) : (
                <Text
                  style={[
                    styles.fieldValue,
                    textStyle(theme, 'secondary', 'regular'),
                    { color: theme.color['text.primary'] },
                  ]}
                >
                  {workerText}
                </Text>
              )}
            </View>

            <View style={[styles.detailRow, { columnGap: theme.space['3'] }]}>
              <Text
                style={[
                  styles.fieldLabel,
                  textStyle(theme, 'secondary', 'regular'),
                  { color: theme.color['text.muted'] },
                ]}
              >
                {t('handoff.field.where')}
              </Text>
              {proposal.repositories?.length ? (
                <View style={[styles.fieldValue, { gap: theme.space['2'] }]}>
                  <HandoffRepos
                    proposal={proposal}
                    edits={repoEdits}
                    onChange={setRepoEdits}
                    disabled={busy || offline}
                  />
                  {proposal.inPlaceWrite ? (
                    <View style={[styles.inlineRow, { gap: theme.space['1'] }]}>
                      <Warning size={16} color={theme.color['status.needsYou']} />
                      <Text
                        style={[
                          textStyle(theme, 'caption', 'medium'),
                          { color: theme.color['status.needsYou'], flexShrink: 1 },
                        ]}
                      >
                        {t('handoff.inPlaceWrite')}
                      </Text>
                    </View>
                  ) : null}
                </View>
              ) : proposal.repository ? (
                <Text
                  style={[
                    styles.fieldValue,
                    textStyle(theme, 'secondary', 'regular'),
                    { color: theme.color['text.primary'] },
                  ]}
                >
                  <Text
                    style={[monoStyle(theme, 'secondary'), { color: theme.color['text.primary'] }]}
                  >
                    {repositoryLabel(proposal.repository)}
                  </Text>
                  {' · '}
                  {proposal.branch ? (
                    <>
                      {`${t('handoff.newBranch')} `}
                      <Text
                        style={[
                          monoStyle(theme, 'secondary'),
                          { color: theme.color['text.primary'] },
                        ]}
                      >
                        {proposal.branch}
                      </Text>
                    </>
                  ) : (
                    <Text style={{ color: theme.color['text.secondary'] }}>
                      {t('handoff.detachedCopy')}
                    </Text>
                  )}
                </Text>
              ) : (
                <View style={[styles.fieldValue, { gap: theme.space['1'] }]}>
                  <Text
                    style={[
                      textStyle(theme, 'secondary', 'regular'),
                      { color: theme.color['text.primary'] },
                    ]}
                  >
                    {proposal.where}
                    {proposal.branch ? (
                      <>
                        {` · ${t('handoff.newBranch')} `}
                        <Text
                          style={[
                            monoStyle(theme, 'secondary'),
                            { color: theme.color['text.primary'] },
                          ]}
                        >
                          {proposal.branch}
                        </Text>
                      </>
                    ) : null}
                  </Text>
                  {proposal.inPlaceWrite ? (
                    <View style={[styles.inlineRow, { gap: theme.space['1'] }]}>
                      <Warning size={16} color={theme.color['status.needsYou']} />
                      <Text
                        style={[
                          textStyle(theme, 'caption', 'medium'),
                          { color: theme.color['status.needsYou'], flexShrink: 1 },
                        ]}
                      >
                        {t('handoff.inPlaceWrite')}
                      </Text>
                    </View>
                  ) : null}
                </View>
              )}
            </View>

            <View style={[styles.detailRow, { columnGap: theme.space['3'] }]}>
              <Text
                style={[
                  styles.fieldLabel,
                  textStyle(theme, 'secondary', 'regular'),
                  { color: theme.color['text.muted'] },
                ]}
              >
                {t('handoff.field.what')}
              </Text>
              <View style={styles.fieldValue}>
                {editingGoal ? (
                  <View style={{ gap: theme.space['2'] }}>
                    <TextInput
                      value={goalDraft}
                      onChangeText={(value) => {
                        setGoalDraft(value);
                        if (error) setError(undefined);
                      }}
                      multiline
                      editable={!busy && !offline}
                      maxLength={HANDOFF_GOAL_MAX}
                      accessibilityLabel={t('handoff.editGoalLabel')}
                      style={[
                        textStyle(theme, 'secondary', 'regular'),
                        {
                          minHeight: 88,
                          maxHeight: 200,
                          color: theme.color['text.primary'],
                          backgroundColor: theme.color['surface.card'],
                          borderColor: theme.color.line,
                          borderWidth: StyleSheet.hairlineWidth,
                          borderRadius: theme.radius.button,
                          paddingHorizontal: theme.space['3'],
                          paddingVertical: theme.space['2'],
                          textAlignVertical: 'top',
                        },
                      ]}
                    />
                    <View style={[styles.wrapRow, { gap: theme.space['2'] }]}>
                      <Button
                        variant="ghost"
                        disabled={busy}
                        onPress={settle.guard(() => {
                          settle.moved();
                          setEditingGoal(false);
                          setGoalDraft(proposal.goal);
                          setError(undefined);
                        })}
                      >
                        {t('common.cancel')}
                      </Button>
                    </View>
                  </View>
                ) : (
                  <View style={{ gap: theme.space['1'] }}>
                    {hasDistinctGoal && showGoal ? (
                      <View
                        style={{
                          backgroundColor: theme.color['surface.sunken'],
                          borderRadius: theme.radius.button,
                          paddingHorizontal: theme.space['3'],
                          paddingVertical: theme.space['2'],
                        }}
                      >
                        <Markdown compact surface="sunken">
                          {proposal.goal}
                        </Markdown>
                      </View>
                    ) : (
                      <CollapsibleText
                        text={whatText}
                        maxLines={4}
                        maxChars={220}
                        style={[
                          textStyle(theme, 'secondary', 'regular'),
                          { color: theme.color['text.primary'] },
                        ]}
                      />
                    )}
                    <View style={[styles.wrapRow, { gap: theme.space['3'] }]}>
                      {hasDistinctGoal ? (
                        <Pressable
                          accessibilityRole="button"
                          accessibilityState={{ expanded: showGoal }}
                          disabled={busy}
                          onPress={() => setShowGoal((open) => !open)}
                          style={({ pressed }) => [
                            styles.inlineRow,
                            { minHeight: theme.size.touch, opacity: pressed ? 0.7 : 1 },
                          ]}
                        >
                          <Text
                            style={[
                              textStyle(theme, 'caption', 'medium'),
                              { color: theme.color['text.secondary'] },
                            ]}
                          >
                            {t(showGoal ? 'handoff.hideGoal' : 'handoff.showGoal')}
                          </Text>
                        </Pressable>
                      ) : null}
                      <Pressable
                        accessibilityRole="button"
                        accessibilityState={{ expanded: editingGoal }}
                        disabled={busy || offline}
                        onPress={settle.guard(() => {
                          settle.moved();
                          setRevising(false);
                          setGoalDraft(proposal.goal);
                          setError(undefined);
                          setEditingGoal(true);
                        })}
                        style={({ pressed }) => [
                          styles.inlineRow,
                          { minHeight: theme.size.touch, opacity: pressed ? 0.7 : 1 },
                        ]}
                      >
                        <Text
                          style={[
                            textStyle(theme, 'caption', 'medium'),
                            { color: theme.color['text.secondary'] },
                          ]}
                        >
                          {t('handoff.editGoal')}
                        </Text>
                      </Pressable>
                    </View>
                  </View>
                )}
              </View>
            </View>

            {contextText || hasContextPreview ? (
              <View style={[styles.detailRow, { columnGap: theme.space['3'] }]}>
                <Text
                  style={[
                    styles.fieldLabel,
                    textStyle(theme, 'secondary', 'regular'),
                    { color: theme.color['text.muted'] },
                  ]}
                >
                  {t('handoff.field.context')}
                </Text>
                <View style={[styles.fieldValue, { gap: theme.space['1'] }]}>
                  {contextText ? (
                    <Text
                      style={[
                        textStyle(theme, 'secondary', 'regular'),
                        { color: theme.color['text.secondary'] },
                      ]}
                    >
                      {contextText}
                    </Text>
                  ) : null}
                  {hasContextPreview ? (
                    <>
                      <Pressable
                        accessibilityRole="button"
                        accessibilityState={{ expanded: showContext }}
                        disabled={busy}
                        onPress={() => setShowContext((open) => !open)}
                        style={({ pressed }) => [
                          styles.inlineRow,
                          {
                            minHeight: theme.size.touch,
                            gap: theme.space['1'],
                            opacity: pressed ? 0.7 : 1,
                          },
                        ]}
                      >
                        <Text
                          style={[
                            textStyle(theme, 'caption', 'medium'),
                            { color: theme.color['text.secondary'] },
                          ]}
                        >
                          {t(showContext ? 'handoff.hideContext' : 'handoff.showContext')}
                        </Text>
                        <CaretDown
                          size={14}
                          color={theme.color['text.muted']}
                          style={showContext ? { transform: [{ rotate: '180deg' }] } : undefined}
                        />
                      </Pressable>
                      {showContext ? (
                        <View
                          style={{
                            backgroundColor: theme.color['surface.sunken'],
                            borderRadius: theme.radius.button,
                            paddingHorizontal: theme.space['3'],
                            paddingVertical: theme.space['2'],
                            gap: theme.space['1'],
                          }}
                        >
                          <Text
                            style={[
                              textStyle(theme, 'caption', 'regular'),
                              { color: theme.color['text.muted'] },
                            ]}
                          >
                            {t('handoff.contextNote')}
                          </Text>
                          <Text
                            style={[
                              textStyle(theme, 'secondary', 'regular'),
                              { color: theme.color['text.primary'] },
                            ]}
                          >
                            {proposal.context}
                          </Text>
                        </View>
                      ) : null}
                    </>
                  ) : null}
                </View>
              </View>
            ) : null}

            <View style={[styles.detailRow, { columnGap: theme.space['3'] }]}>
              <Text
                style={[
                  styles.fieldLabel,
                  textStyle(theme, 'secondary', 'regular'),
                  { color: theme.color['text.muted'] },
                ]}
              >
                {t('handoff.field.willAsk')}
              </Text>
              <Text
                style={[
                  styles.fieldValue,
                  textStyle(theme, 'secondary', 'regular'),
                  { color: theme.color['text.primary'] },
                ]}
              >
                {willAskText}
              </Text>
            </View>

            {whyAsk ? (
              <View style={[styles.detailRow, { columnGap: theme.space['3'] }]}>
                <Text
                  style={[
                    styles.fieldLabel,
                    textStyle(theme, 'secondary', 'regular'),
                    { color: theme.color['text.muted'], paddingTop: theme.space['2'] },
                  ]}
                >
                  {t('handoff.field.whyAsk')}
                </Text>
                <View style={styles.fieldValue}>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityState={{ expanded: showWhy }}
                    accessibilityLabel={t('handoff.whyAskToggleAria')}
                    onPress={() => setShowWhy((open) => !open)}
                    style={({ pressed }) => [
                      styles.inlineRow,
                      {
                        minHeight: theme.size.touch,
                        gap: theme.space['1'],
                        opacity: pressed ? 0.7 : 1,
                      },
                    ]}
                  >
                    <Text
                      style={[
                        textStyle(theme, 'secondary', 'regular'),
                        { color: theme.color['text.secondary'], flexShrink: 1 },
                      ]}
                    >
                      {whyAsk.short}
                    </Text>
                    <CaretDown
                      size={14}
                      color={theme.color['text.muted']}
                      style={showWhy ? { transform: [{ rotate: '180deg' }] } : undefined}
                    />
                  </Pressable>
                  {showWhy ? (
                    <View
                      style={{
                        backgroundColor: theme.color['surface.sunken'],
                        borderRadius: theme.radius.button,
                        paddingHorizontal: theme.space['3'],
                        paddingVertical: theme.space['2'],
                        gap: theme.space['1'],
                      }}
                    >
                      <Text
                        style={[
                          textStyle(theme, 'secondary', 'regular'),
                          { color: theme.color['text.primary'] },
                        ]}
                      >
                        {whyAsk.detail}
                      </Text>
                      {whyAsk.note ? (
                        <Text
                          style={[
                            textStyle(theme, 'caption', 'regular'),
                            { color: theme.color['text.secondary'] },
                          ]}
                        >
                          {t('handoff.whyAskDetailNote', { note: whyAsk.note })}
                        </Text>
                      ) : null}
                      {whyAsk.modeLabel ? (
                        <Text
                          style={[
                            textStyle(theme, 'caption', 'regular'),
                            { color: theme.color['text.muted'] },
                          ]}
                        >
                          {t('handoff.whyAskMode', { mode: whyAsk.modeLabel })}
                        </Text>
                      ) : null}
                    </View>
                  ) : null}
                </View>
              </View>
            ) : null}
          </View>

          <View style={[styles.wrapRow, { gap: theme.space['2'] }]}>
            <Button
              variant="primary"
              loading={sending === 'once'}
              loadingLabel={t('handoff.starting')}
              disabled={busy || offline}
              onPress={handleStart}
            >
              {t(isCardModified ? 'handoff.startEdited' : 'handoff.start')}
            </Button>
            <Button
              variant="secondary"
              disabled={reviseDisabled}
              onPress={settle.guard(() => {
                if (reviseDisabled) return;
                settle.moved();
                setEditingGoal(false);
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
              onPress={() => void runDecision({ answer: 'deny' })}
            >
              {t('handoff.skip')}
            </Button>
          </View>

          {replying && (
            <Text
              style={[textStyle(theme, 'caption', 'regular'), { color: theme.color['text.muted'] }]}
            >
              {t('handoff.reviseDisabledReplying')}
            </Text>
          )}

          {revising && (
            <View
              style={{
                backgroundColor: theme.color['surface.sunken'],
                borderRadius: theme.radius.card,
                padding: theme.space['3'],
                gap: theme.space['2'],
              }}
            >
              <View style={[styles.inlineRow, { gap: theme.space['2'] }]}>
                <ArrowBendUpLeft size={16} color={theme.color['text.secondary']} />
                <Text
                  numberOfLines={1}
                  style={[
                    textStyle(theme, 'secondary', 'regular'),
                    styles.flex1,
                    { color: theme.color['text.secondary'] },
                  ]}
                >
                  {t('handoff.reviseQuote', { title: proposal.title })}
                </Text>
              </View>
              <TextInput
                value={feedback}
                onChangeText={setFeedback}
                multiline
                editable={!busy && !offline}
                maxLength={HANDOFF_FEEDBACK_MAX}
                accessibilityLabel={t('handoff.reviseQuote', { title: proposal.title })}
                placeholder={t('handoff.revisePlaceholder')}
                placeholderTextColor={theme.color['text.muted']}
                style={[
                  textStyle(theme, 'body', 'regular'),
                  {
                    minHeight: 72,
                    maxHeight: 160,
                    color: theme.color['text.primary'],
                    backgroundColor: theme.color['surface.card'],
                    borderColor: theme.color.line,
                    borderWidth: StyleSheet.hairlineWidth,
                    borderRadius: theme.radius.button,
                    paddingHorizontal: theme.space['3'],
                    paddingVertical: theme.space['2'],
                    textAlignVertical: 'top',
                  },
                ]}
              />
              <View style={[styles.wrapRow, { gap: theme.space['2'] }]}>
                <Button
                  variant="secondary"
                  loading={sending === 'revise'}
                  loadingLabel={t('handoff.revising')}
                  disabled={busy || offline || replying || !feedback.trim()}
                  onPress={() => void runDecision({ answer: 'revise', feedback: feedback.trim() })}
                >
                  {t('handoff.reviseSend')}
                </Button>
                <Button
                  variant="ghost"
                  disabled={busy}
                  onPress={settle.guard(() => {
                    settle.moved();
                    setRevising(false);
                    setError(undefined);
                  })}
                >
                  {t('common.cancel')}
                </Button>
              </View>
            </View>
          )}

          <Alert message={error} />
        </View>
      </View>
    </Card>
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
  const theme = useTheme();
  const visible = filterVisibleProposals(proposals, {
    approvals,
    settled,
    resultCardTaskIds,
    anchoredTaskIds,
  });
  if (visible.length === 0) return null;
  return (
    <View style={{ gap: theme.space['3'] }}>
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
    </View>
  );
}

const styles = StyleSheet.create({
  clip: {
    overflow: 'hidden',
  },
  inlineRow: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  wrapRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
  },
  detailRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'flex-start',
  },
  fieldLabel: {
    width: 72,
  },
  fieldValue: {
    flex: 1,
    minWidth: 180,
  },
  flex1: {
    flex: 1,
  },
});
