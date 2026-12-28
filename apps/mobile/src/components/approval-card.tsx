// The approval card on mobile (DESIGN 3, Today redesign §4.4, §5.3): What, EffectMarks right under
// title, Where and Why in one line, worker summary when known, git-stat or exact preview, Who,
// answers guarded by useSettle, "More ways" in a native BottomSheet, and inline "Ask a question".
// Also exports shared helpers + global decision settle timestamp so returning from the dedicated
// phone Decision page protects the Today composer's Send button for 500ms.
import {
  approvalAnswerLabel,
  approvalDisplayPreview,
  approvalPreviewMeta,
  approvalReplyToView,
  approvalRuntimeLabel,
  approvalSubmitContent,
  beginApprovalEdit,
  cancelApprovalEdit,
  canAskAssistant,
  cardQuestionThread,
  duration,
  finishApprovalEdit,
  INITIAL_APPROVAL_EDIT,
  isApprovalEdited,
  relativeTime,
  type ApprovalEditState,
  type ConversationState,
  parsePushPreview,
  parsePushRepos,
  updateApprovalEdit,
} from '@quokka/client-core';
import type { Approval, ApprovalAnswer } from '@quokka/protocol';
import { t } from '@quokka/strings';
import * as Haptics from 'expo-haptics';
import { useRouter } from 'expo-router';
import {
  ArrowUUpLeft,
  CaretDown,
  ChatCircle,
  Check,
  Clock,
  LockSimple,
  Prohibit,
  Warning,
  X,
  XCircle,
} from 'phosphor-react-native';
import { useEffect, useMemo, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import Animated, {
  Easing,
  runOnJS,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withTiming,
} from 'react-native-reanimated';
import { shouldDismissCardSwipe } from '../lib/gestures.ts';
import { removeSettledCard, useAssistantDraft, useNow, useQuokka } from '../state/quokka.tsx';
import { monoStyle, textStyle, useTheme } from '../theme/index.tsx';
import { Markdown } from './markdown.tsx';
import {
  Alert,
  BottomSheet,
  Button,
  Card,
  CollapsibleText,
  SETTLE_MS,
  SheetItem,
  StreamingCaret,
  useSettle,
  WorkingRing,
  type SettleGuard,
} from './ui.tsx';

// Shared cross-screen settle timestamp so a tap on Approve/Deny on the phone Decision page
// also protects Today's bottom composer Send button for 500ms right after navigating back (§4.4.2).
let lastMobileDecisionMovedAt = -Infinity;

export function markMobileDecisionSettled(now: number = Date.now()): void {
  lastMobileDecisionMovedAt = now;
}

export function isMobileDecisionSettling(
  now: number = Date.now(),
  windowMs: number = SETTLE_MS,
): boolean {
  return now - lastMobileDecisionMovedAt < windowMs;
}

export function floorKind(approval: Approval): string {
  if (approval.effect === 'sends-as-user') return t('approval.floor.sendsAsUser');
  if (approval.effect === 'public') return t('approval.floor.public');
  if (approval.effect === 'money') return t('approval.floor.money');
  return t('approval.floor.other');
}

export function approvalAgeLabel(createdAt: string, now: number): string {
  const ms = Math.max(0, now - Date.parse(createdAt));
  return Number.isFinite(ms) ? duration(ms) : '';
}

/** Compact-by-default preview container on mobile with one-tap expand to full exact text (DESIGN 3). */
export function ApprovalPreviewContent({
  text,
  tone,
  accessibilityLabel,
  maxLines,
  maxChars,
  resetKey,
}: {
  text: string;
  tone: 'prose' | 'code' | 'bubble-accent' | 'bubble-sunken';
  accessibilityLabel?: string | undefined;
  maxLines?: number | undefined;
  maxChars?: number | undefined;
  resetKey?: string | undefined;
}) {
  const theme = useTheme();
  const [expanded, setExpanded] = useState(false);
  useEffect(() => {
    setExpanded(false);
  }, [resetKey, text]);

  const meta = approvalPreviewMeta(text, {
    ...(maxLines === undefined ? {} : { maxLines }),
    ...(maxChars === undefined ? {} : { maxChars }),
  });
  const shown = meta.collapsible && !expanded ? meta.compact : meta.text;
  const expandLabel =
    meta.lineCount > (maxLines ?? 5)
      ? t('approval.previewExpandLines', { lines: meta.lineCount })
      : t('approval.previewExpand');

  const isBubble = tone === 'bubble-accent' || tone === 'bubble-sunken';
  const boxStyle = {
    backgroundColor:
      tone === 'bubble-accent' ? theme.color['accent.soft'] : theme.color['surface.sunken'],
    borderRadius: isBubble ? theme.radius.sheet : theme.radius.row,
    paddingHorizontal: isBubble ? theme.space['4'] : theme.space['3'],
    paddingVertical: theme.space['3'],
  };
  const labelStyle =
    tone === 'code' ? monoStyle(theme, 'secondary') : textStyle(theme, 'body', 'regular');

  return (
    <View style={{ gap: theme.space['1'] }}>
      <View style={boxStyle}>
        <Text
          selectable
          accessibilityLabel={accessibilityLabel}
          style={[labelStyle, { color: theme.color['text.primary'] }]}
        >
          {shown}
        </Text>
      </View>
      {meta.collapsible && (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded }}
          onPress={() => setExpanded((v) => !v)}
          style={[
            styles.actionRow,
            {
              alignSelf: 'flex-start',
              minHeight: theme.size.touch,
              paddingHorizontal: theme.space['2'],
              gap: theme.space['1'],
            },
          ]}
        >
          <Text
            style={[
              textStyle(theme, 'secondary', 'medium'),
              { color: theme.color['text.secondary'] },
            ]}
          >
            {expanded ? t('approval.previewCollapse') : expandLabel}
          </Text>
          <View style={expanded ? { transform: [{ rotate: '180deg' }] } : undefined}>
            <CaretDown size={16} color={theme.color['text.secondary']} />
          </View>
        </Pressable>
      )}
    </View>
  );
}

function EffectMarks({ approval }: { approval: Approval }) {
  const theme = useTheme();
  return (
    <View style={[styles.wrapRow, { gap: theme.space['2'] }]}>
      {approval.confirmFloor && (
        <View
          style={[
            styles.badge,
            {
              borderColor: theme.color['status.needsYou'],
              borderWidth: 1,
              borderRadius: theme.radius.mark,
              paddingHorizontal: theme.space['2'],
              paddingVertical: 2,
              gap: theme.space['1'],
            },
          ]}
        >
          <LockSimple size={16} color={theme.color['status.needsYou']} />
          <Text
            style={[
              textStyle(theme, 'caption', 'medium'),
              { color: theme.color['status.needsYou'] },
            ]}
          >
            {t('approval.floorMark', { kind: floorKind(approval) })}
          </Text>
        </View>
      )}
      {approval.reversible ? (
        <View style={[styles.badge, { gap: theme.space['1'] }]}>
          <ArrowUUpLeft size={16} color={theme.color['text.secondary']} />
          <Text
            style={[
              textStyle(theme, 'secondary', 'regular'),
              { color: theme.color['text.secondary'] },
            ]}
          >
            {t('approval.reversible')}
          </Text>
        </View>
      ) : (
        <View
          style={[
            styles.badge,
            {
              backgroundColor: theme.color['status.needsYou.soft'],
              borderRadius: theme.radius.mark,
              paddingHorizontal: theme.space['2'],
              paddingVertical: 2,
              gap: theme.space['1'],
            },
          ]}
        >
          <Warning size={16} color={theme.color['status.needsYou']} />
          <Text
            style={[
              textStyle(theme, 'caption', 'medium'),
              { color: theme.color['status.needsYou'] },
            ]}
          >
            {t('approval.irreversible')}
          </Text>
        </View>
      )}
    </View>
  );
}

function settledWords(approval: Approval): string {
  if (approval.state === 'approved')
    return approval.answer === 'task'
      ? t('approval.settled.task')
      : approval.answer === 'always'
        ? t('approval.settled.always')
        : t('approval.settled.once');
  if (approval.state === 'denied') return t('approval.settled.denied');
  if (approval.state === 'expired') return t('approval.settled.expired');
  if (approval.decidedBy === 'cancelled') return t('approval.settled.cancelled');
  if (approval.decidedBy === 'restart') return t('approval.settled.restart');
  return t('approval.settled.stale');
}

function SettledMark({ approval }: { approval: Approval }) {
  const theme = useTheme();
  if (approval.state === 'approved') return <Check size={20} color={theme.color['status.done']} />;
  if (approval.state === 'denied') return <XCircle size={20} color={theme.color['text.muted']} />;
  if (approval.state === 'expired') return <Clock size={20} color={theme.color['text.muted']} />;
  return <Prohibit size={20} color={theme.color['text.muted']} />;
}

function triggerSettledDismissHaptic() {
  void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
}

export function SettledCard({ approval }: { approval: Approval }) {
  const theme = useTheme();
  const now = useNow(30_000);
  const reducedMotion = useReducedMotion();
  const words = settledWords(approval);
  const translateX = useSharedValue(0);
  const opacity = useSharedValue(1);

  const dismiss = () => removeSettledCard(approval.id);

  const pan = useMemo(
    () =>
      Gesture.Pan()
        .activeOffsetX([-16, 16])
        .failOffsetY([-10, 10])
        .onUpdate((event) => {
          translateX.value = event.translationX;
          opacity.value = Math.max(0.25, 1 - Math.abs(event.translationX) / 240);
        })
        .onEnd((event) => {
          if (shouldDismissCardSwipe(event.translationX, event.velocityX)) {
            runOnJS(triggerSettledDismissHaptic)();
            const targetX = event.translationX < 0 ? -360 : 360;
            if (reducedMotion) {
              runOnJS(removeSettledCard)(approval.id);
            } else {
              opacity.value = withTiming(0, { duration: theme.motion.small });
              translateX.value = withTiming(
                targetX,
                { duration: theme.motion.small, easing: Easing.in(Easing.cubic) },
                (finished) => {
                  if (finished) runOnJS(removeSettledCard)(approval.id);
                },
              );
            }
          } else {
            translateX.value = withTiming(0, {
              duration: reducedMotion ? 0 : theme.motion.small,
              easing: Easing.out(Easing.cubic),
            });
            opacity.value = withTiming(1, { duration: reducedMotion ? 0 : theme.motion.small });
          }
        }),
    [approval.id, opacity, reducedMotion, theme.motion.small, translateX],
  );

  const animatedStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: translateX.value }],
    opacity: opacity.value,
  }));

  return (
    <GestureDetector gesture={pan}>
      <Animated.View
        style={animatedStyle}
        accessibilityActions={[{ name: 'dismiss', label: t('approval.settled.remove') }]}
        onAccessibilityAction={(event) => {
          if (event.nativeEvent.actionName === 'dismiss') dismiss();
        }}
      >
        <View
          style={{
            backgroundColor: theme.color['surface.card'],
            borderRadius: theme.radius.card,
          }}
        >
          <View
            style={[
              styles.settledRow,
              {
                paddingLeft: theme.space['4'],
                paddingRight: theme.space['2'],
                paddingVertical: theme.space['2'],
                gap: theme.space['3'],
              },
            ]}
          >
            <View style={styles.settledIcon}>
              <SettledMark approval={approval} />
            </View>
            <View
              style={[styles.flex1, { paddingVertical: theme.space['2'], gap: theme.space['1'] }]}
            >
              <Text
                numberOfLines={1}
                style={[textStyle(theme, 'body', 'medium'), { color: theme.color['text.primary'] }]}
              >
                {approval.what}
              </Text>
              <Text
                style={[
                  textStyle(theme, 'secondary', 'regular'),
                  { color: theme.color['text.secondary'] },
                ]}
              >
                {approval.decidedAt
                  ? t('approval.settled.when', {
                      what: words,
                      when: relativeTime(approval.decidedAt, now),
                    })
                  : words}
              </Text>
            </View>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t('approval.settled.remove')}
              onPress={dismiss}
              style={[styles.iconButton, { width: theme.size.touch, height: theme.size.touch }]}
            >
              <X size={20} color={theme.color['text.muted']} />
            </Pressable>
          </View>
        </View>
      </Animated.View>
    </GestureDetector>
  );
}

function LiveMobileCardQuestionAnswer({
  conversation,
}: {
  conversation: ConversationState | undefined;
}) {
  const theme = useTheme();
  const draft = useAssistantDraft();
  const streamed = draft.text || conversation?.draft;
  if (streamed) {
    return (
      <View style={{ gap: theme.space['1'] }}>
        <Markdown streaming>{streamed}</Markdown>
        <StreamingCaret />
      </View>
    );
  }
  return (
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: theme.space['2'] }}>
      <WorkingRing size={12} borderWidth={2} color={theme.color.accent} />
      <Text
        style={[textStyle(theme, 'secondary', 'regular'), { color: theme.color['text.muted'] }]}
      >
        {draft.status ?? conversation?.draftStatus ?? t('approval.answering')}
      </Text>
    </View>
  );
}

export function CardQuestionBlock({
  approval,
  conversation,
  open,
  onClose,
}: {
  approval: Approval;
  conversation: ConversationState | undefined;
  open: boolean;
  onClose: () => void;
}) {
  const theme = useTheme();
  const router = useRouter();
  const { client } = useQuokka();
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const found = cardQuestionThread(conversation, approval.id);
  const answering = Boolean(found?.latest && conversation?.replying);

  const send = async () => {
    const value = text.trim();
    if (!value || sending || !client) return;
    setSending(true);
    setError(undefined);
    const result = await client.sendMessage(value, { about: { approvalId: approval.id } });
    setSending(false);
    if (!result.ok) {
      setError(result.status === 0 ? t('approval.offline') : result.message);
      return;
    }
    setText('');
    onClose();
  };

  if (!open && !found) return null;

  return (
    <View style={{ gap: theme.space['3'] }}>
      {open && (
        <View style={{ gap: theme.space['2'] }}>
          <TextInput
            value={text}
            onChangeText={setText}
            multiline
            maxLength={8000}
            placeholder={t('approval.askPlaceholder')}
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
                borderRadius: theme.radius.card,
                paddingHorizontal: theme.space['3'],
                paddingVertical: theme.space['2'],
                textAlignVertical: 'top',
              },
            ]}
          />
          <View style={[styles.actionRow, { gap: theme.space['2'] }]}>
            <Button
              variant="secondary"
              loading={sending}
              loadingLabel={t('assistant.sending')}
              disabled={!text.trim()}
              onPress={() => void send()}
            >
              {t('approval.askSend')}
            </Button>
            <Button variant="ghost" disabled={sending} onPress={onClose}>
              {t('common.cancel')}
            </Button>
          </View>
          <Alert message={error} />
        </View>
      )}
      {found && (
        <View
          style={{
            backgroundColor: theme.color['surface.sunken'],
            borderRadius: theme.radius.card,
            padding: theme.space['3'],
            gap: theme.space['3'],
          }}
        >
          <ScrollView
            nestedScrollEnabled
            style={{ maxHeight: 240 }}
            contentContainerStyle={{ gap: theme.space['3'] }}
          >
            <View style={{ gap: theme.space['1'] }}>
              <Text
                style={[
                  textStyle(theme, 'caption', 'regular'),
                  { color: theme.color['text.muted'] },
                ]}
              >
                {t('approval.asked')}
              </Text>
              <Text
                style={[
                  textStyle(theme, 'secondary', 'regular'),
                  { color: theme.color['text.primary'] },
                ]}
              >
                {found.question.text}
              </Text>
            </View>
            <View style={{ gap: theme.space['1'] }}>
              <Text
                style={[
                  textStyle(theme, 'caption', 'regular'),
                  { color: theme.color['text.muted'] },
                ]}
              >
                {t('approval.answered')}
              </Text>
              {found.answer && !answering ? (
                <Markdown>{found.answer}</Markdown>
              ) : answering ? (
                <LiveMobileCardQuestionAnswer conversation={conversation} />
              ) : (
                <Text
                  style={[
                    textStyle(theme, 'secondary', 'regular'),
                    { color: theme.color['text.muted'] },
                  ]}
                >
                  {t('approval.answerFailed')}
                </Text>
              )}
            </View>
          </ScrollView>
          <Pressable
            accessibilityRole="link"
            onPress={() => {
              router.navigate('/');
            }}
            style={{
              minHeight: theme.size.touch,
              justifyContent: 'center',
              alignSelf: 'flex-start',
            }}
          >
            <Text style={[textStyle(theme, 'secondary', 'medium'), { color: theme.color.accent }]}>
              {t('approval.continueInAssistant')}
            </Text>
          </Pressable>
        </View>
      )}
    </View>
  );
}

export function ApprovalCard({
  approval,
  taskTitle,
  workerSummary,
  conversation,
  highlighted = false,
  onTaskPage = false,
  offline = false,
  settle: externalSettle,
}: {
  approval: Approval;
  taskTitle?: string | undefined;
  workerSummary?: string | undefined;
  conversation?: ConversationState | undefined;
  highlighted?: boolean;
  /** Shown on the asking task's own page, where naming and linking that task says nothing new. */
  onTaskPage?: boolean;
  offline?: boolean;
  settle?: SettleGuard | undefined;
}) {
  const theme = useTheme();
  const router = useRouter();
  const { client } = useQuokka();
  const internalSettle = useSettle();
  const settle = externalSettle ?? internalSettle;
  const [sending, setSending] = useState<ApprovalAnswer | undefined>();
  const [error, setError] = useState<string | undefined>();
  const [moreOpen, setMoreOpen] = useState(false);
  const [asking, setAsking] = useState(false);
  const [editState, setEditState] = useState<ApprovalEditState>(INITIAL_APPROVAL_EDIT);
  const [draftEmpty, setDraftEmpty] = useState(false);

  useEffect(() => {
    setEditState(INITIAL_APPROVAL_EDIT);
    setDraftEmpty(false);
  }, [approval.id]);

  const answer = async (choice: ApprovalAnswer) => {
    if (!client) return;
    let payload: { content?: string } = {};
    if (choice === 'once') {
      const submitted = approvalSubmitContent(editState, approval.preview);
      if (submitted.empty) {
        setDraftEmpty(true);
        return;
      }
      if (submitted.content !== undefined) payload = { content: submitted.content };
    }
    setMoreOpen(false);
    setSending(choice);
    setError(undefined);
    markMobileDecisionSettled();
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
    const result = await client.decideApproval(approval.id, choice, payload);
    if (!result.ok) {
      setSending(undefined);
      setError(result.status === 0 ? t('approval.offline') : result.message);
    }
  };

  const triggerAnswer = (choice: ApprovalAnswer) =>
    settle.guard(
      () => {
        void answer(choice);
      },
      { moves: true },
    );

  const toggleEdit = () => {
    if (!editState.editing) {
      setEditState((prev) => beginApprovalEdit(prev, approval.preview));
      setDraftEmpty(false);
      return;
    }
    const done = finishApprovalEdit(editState, approval.preview);
    if (!done.ok) {
      setDraftEmpty(true);
      return;
    }
    setEditState(done.state);
    setDraftEmpty(false);
  };

  const cancelEdit = () => {
    setEditState((prev) => cancelApprovalEdit(prev));
    setDraftEmpty(false);
  };

  const offers = (choice: ApprovalAnswer) => approval.answers.includes(choice);
  const busy = sending !== undefined;
  const hasMoreWays = offers('task') || offers('always');
  const canEdit = approval.editable && approval.confirmFloor;
  const displayPreview = approvalDisplayPreview(editState, approval.preview);
  const edited = isApprovalEdited(editState, approval.preview);
  const runtimeLabel = approvalRuntimeLabel(approval);
  const push = !approval.editable ? parsePushPreview(approval.preview) : undefined;
  const pushRepos = approval.editable ? [] : parsePushRepos(approval.preview);
  const replyTo = approvalReplyToView(approval);
  // Editable content is text written for people, so it reads as text; the rest may be code.
  const previewStyle = approval.editable
    ? textStyle(theme, 'body', 'regular')
    : monoStyle(theme, 'secondary');
  const approve = (
    <Button
      variant="primary"
      loading={sending === 'once'}
      loadingLabel={t('approval.submitting')}
      disabled={busy || (editState.editing && !(editState.input ?? '').trim())}
      onPress={triggerAnswer('once')}
      style={canEdit ? undefined : styles.flex2}
    >
      {approvalAnswerLabel(approval)}
    </Button>
  );

  return (
    <Card accentBorder={approval.confirmFloor || highlighted}>
      <View style={{ padding: theme.space['4'], gap: theme.space['4'] }}>
        <View style={{ gap: theme.space['3'] }}>
          <View style={[styles.titleRow, { gap: theme.space['3'] }]}>
            <View
              style={{
                width: 8,
                height: 8,
                marginTop: 8,
                borderRadius: theme.radius.full,
                backgroundColor: theme.color['status.needsYou'],
              }}
            />
            <View style={[styles.flex1, { gap: theme.space['2'] }]}>
              <Text
                style={[
                  textStyle(theme, 'title', 'semibold'),
                  { color: theme.color['text.primary'] },
                ]}
              >
                {approval.what}
              </Text>
              <EffectMarks approval={approval} />
            </View>
          </View>

          {/* Where and why read as one line; the labels stay for screen readers (DESIGN 3). */}
          <Text
            selectable
            accessibilityLabel={[
              t('approval.whereLabel'),
              approval.where,
              t('approval.whyLabel'),
              approval.why,
            ].join(' ')}
            style={[
              textStyle(theme, 'secondary', 'regular'),
              { color: theme.color['text.secondary'] },
            ]}
          >
            <Text style={[monoStyle(theme, 'secondary'), { color: theme.color['text.primary'] }]}>
              {approval.where}
            </Text>
            {' · '}
            {approval.why}
          </Text>

          {workerSummary && (
            <Text
              style={[textStyle(theme, 'body', 'regular'), { color: theme.color['text.primary'] }]}
            >
              {t('today.workerSays', { runtime: runtimeLabel, summary: workerSummary })}
            </Text>
          )}

          <View style={{ gap: theme.space['3'] }}>
            {replyTo && (
              /* External original comment: plain text only, never Markdown or HTML (#124). */
              <View
                accessibilityLabel={t('approval.replyToLabel')}
                style={{
                  alignSelf: 'flex-start',
                  maxWidth: '85%',
                  alignItems: 'flex-start',
                  gap: theme.space['1'],
                }}
              >
                <Text
                  style={[
                    textStyle(theme, 'caption', 'regular'),
                    { paddingLeft: theme.space['1'], color: theme.color['text.secondary'] },
                  ]}
                >
                  {replyTo.author}
                </Text>
                <ApprovalPreviewContent
                  text={replyTo.text}
                  tone="bubble-sunken"
                  maxLines={4}
                  maxChars={200}
                  resetKey={approval.id}
                />
              </View>
            )}
            {editState.editing ? (
              <>
                <View style={[styles.actionRow, { justifyContent: 'space-between' }]}>
                  <Text
                    style={[
                      textStyle(theme, 'caption', 'regular'),
                      { color: theme.color['text.muted'] },
                    ]}
                  >
                    {t('approval.editLabel')}
                  </Text>
                  <Pressable
                    accessibilityRole="button"
                    disabled={busy}
                    onPress={cancelEdit}
                    style={{
                      minHeight: theme.size.touch,
                      justifyContent: 'center',
                      paddingHorizontal: theme.space['2'],
                    }}
                  >
                    <Text
                      style={[
                        textStyle(theme, 'secondary', 'medium'),
                        { color: theme.color['text.secondary'] },
                      ]}
                    >
                      {t('approval.cancelEdit')}
                    </Text>
                  </Pressable>
                </View>
                <TextInput
                  accessibilityLabel={t('approval.editLabel')}
                  value={editState.input ?? ''}
                  onChangeText={(next) => {
                    setEditState((prev) => updateApprovalEdit(prev, next));
                    setDraftEmpty(false);
                  }}
                  editable={!busy}
                  multiline
                  style={[
                    previewStyle,
                    {
                      minHeight: 140,
                      maxHeight: 220,
                      color: theme.color['text.primary'],
                      backgroundColor: theme.color['surface.page'],
                      borderColor: theme.color.accent,
                      borderWidth: 1,
                      borderRadius: theme.radius.row,
                      padding: theme.space['3'],
                      textAlignVertical: 'top',
                    },
                  ]}
                />
                {draftEmpty && <Alert message={t('approval.editEmpty')} />}
              </>
            ) : push ? (
              <View
                style={{
                  backgroundColor: theme.color['surface.sunken'],
                  borderRadius: theme.radius.row,
                  padding: theme.space['3'],
                  gap: theme.space['2'],
                }}
              >
                <View
                  style={[
                    styles.actionRow,
                    {
                      justifyContent: 'space-between',
                      paddingBottom: theme.space['2'],
                      borderBottomWidth: StyleSheet.hairlineWidth,
                      borderBottomColor: theme.color.line,
                    },
                  ]}
                >
                  <ScrollView
                    horizontal
                    nestedScrollEnabled
                    showsHorizontalScrollIndicator={false}
                    style={styles.flex1}
                  >
                    <Text
                      selectable
                      style={[
                        monoStyle(theme, 'secondary'),
                        { color: theme.color['text.primary'] },
                      ]}
                    >
                      {push.command}
                    </Text>
                  </ScrollView>
                  <Text style={[monoStyle(theme, 'secondary'), { flexShrink: 0 }]}>
                    <Text style={{ color: theme.color['diff.added'] }}>+{push.totalAdded}</Text>{' '}
                    <Text style={{ color: theme.color['diff.removed'] }}>−{push.totalRemoved}</Text>
                  </Text>
                </View>
                <ScrollView
                  nestedScrollEnabled
                  style={{ maxHeight: 200 }}
                  contentContainerStyle={{ gap: theme.space['2'] }}
                >
                  {push.files.map((file) => (
                    <View key={file.path} style={[styles.actionRow, { gap: theme.space['3'] }]}>
                      <Text
                        style={[
                          monoStyle(theme, 'caption'),
                          styles.flex1,
                          { color: theme.color['text.secondary'] },
                        ]}
                      >
                        {file.path}
                      </Text>
                      <View
                        accessibilityLabel={t('today.diffBarAria', {
                          added: file.added,
                          removed: file.removed,
                        })}
                        style={styles.diffBar}
                      >
                        {file.addPx > 0 && (
                          <View
                            style={{
                              width: file.addPx,
                              height: 8,
                              borderRadius: theme.radius.full,
                              backgroundColor: theme.color['diff.added'],
                            }}
                          />
                        )}
                        {file.removePx > 0 && (
                          <View
                            style={{
                              width: file.removePx,
                              height: 8,
                              borderRadius: theme.radius.full,
                              backgroundColor: theme.color['diff.removed'],
                            }}
                          />
                        )}
                      </View>
                    </View>
                  ))}
                </ScrollView>
              </View>
            ) : approval.confirmFloor && replyTo ? (
              <View
                style={{
                  alignSelf: 'flex-end',
                  maxWidth: '92%',
                  alignItems: 'flex-end',
                  gap: theme.space['1'],
                }}
              >
                <Text
                  style={[
                    textStyle(theme, 'caption', 'regular'),
                    { paddingRight: theme.space['1'], color: theme.color['text.secondary'] },
                  ]}
                >
                  {t('today.approvalPreviewTarget')}
                </Text>
                <ApprovalPreviewContent
                  text={approval.preview}
                  tone="bubble-accent"
                  accessibilityLabel={`${t('approval.previewLabel')} ${approval.preview}`}
                  resetKey={approval.id}
                />
              </View>
            ) : pushRepos.length > 0 ? (
              <View style={{ gap: theme.space['2'] }}>
                <View
                  accessibilityLabel={t('approval.pushReposLabel')}
                  style={{
                    backgroundColor: theme.color['surface.sunken'],
                    borderRadius: theme.radius.row,
                  }}
                >
                  {pushRepos.map((repo, index) => (
                    <View
                      key={repo.name}
                      style={{
                        gap: theme.space['1'],
                        paddingHorizontal: theme.space['4'],
                        paddingVertical: theme.space['2'],
                        borderTopWidth: index === 0 ? 0 : StyleSheet.hairlineWidth,
                        borderTopColor: theme.color.line,
                      }}
                    >
                      <Text
                        style={[
                          monoStyle(theme, 'secondary'),
                          { color: theme.color['text.primary'] },
                        ]}
                      >
                        {repo.name}
                      </Text>
                      <Text
                        style={[
                          monoStyle(theme, 'secondary'),
                          { color: theme.color['text.secondary'] },
                        ]}
                      >
                        {repo.command}
                      </Text>
                      {repo.summary ? (
                        <Text
                          style={[
                            textStyle(theme, 'caption', 'regular'),
                            { color: theme.color['text.muted'] },
                          ]}
                        >
                          {repo.summary}
                        </Text>
                      ) : null}
                    </View>
                  ))}
                </View>
                <Text
                  style={[
                    textStyle(theme, 'caption', 'regular'),
                    { color: theme.color['text.muted'] },
                  ]}
                >
                  {t('approval.pushReposEach')}
                </Text>
                <ApprovalPreviewContent
                  text={approval.preview}
                  tone="code"
                  accessibilityLabel={`${t('approval.previewLabel')} ${approval.preview}`}
                  resetKey={approval.id}
                />
              </View>
            ) : (
              <View style={{ gap: theme.space['1'] }}>
                {edited && (
                  <Text
                    style={[
                      textStyle(theme, 'caption', 'medium'),
                      { color: theme.color['status.needsYou'] },
                    ]}
                  >
                    {t('approval.editedMark')}
                  </Text>
                )}
                <ApprovalPreviewContent
                  text={displayPreview}
                  tone={approval.editable ? 'prose' : 'code'}
                  accessibilityLabel={`${t('approval.previewLabel')} ${displayPreview}`}
                  resetKey={`${approval.id}:${displayPreview}`}
                />
              </View>
            )}
          </View>

          {onTaskPage || approval.taskId === 'assistant' ? (
            <Text
              style={[textStyle(theme, 'caption', 'regular'), { color: theme.color['text.muted'] }]}
            >
              {`${t('approval.fromLabel')} `}
              {onTaskPage
                ? runtimeLabel
                : t('approval.from', {
                    runtime: runtimeLabel,
                    task: taskTitle ?? approval.taskId.slice(0, 8),
                  })}
            </Text>
          ) : (
            <Pressable
              accessibilityRole="link"
              onPress={() =>
                router.push({
                  pathname: '/tasks/[id]',
                  params: { id: approval.taskId, from: 'today' },
                })
              }
              style={{
                minHeight: theme.size.touch,
                justifyContent: 'center',
                alignSelf: 'flex-start',
                marginVertical: -theme.space['2'],
              }}
            >
              <Text style={[textStyle(theme, 'caption', 'regular'), { color: theme.color.accent }]}>
                <Text style={{ color: theme.color['text.muted'] }}>
                  {`${t('approval.fromLabel')} `}
                </Text>
                {t('approval.from', {
                  runtime: runtimeLabel,
                  task: taskTitle ?? approval.taskId.slice(0, 8),
                })}
              </Text>
            </Pressable>
          )}
        </View>

        <View style={{ gap: theme.space['2'] }}>
          {offline ? (
            <View
              style={[styles.actionRow, { minHeight: theme.size.touch, gap: theme.space['2'] }]}
            >
              <LockSimple size={16} color={theme.color['text.secondary']} />
              <Text
                style={[
                  textStyle(theme, 'secondary', 'regular'),
                  { color: theme.color['text.secondary'] },
                ]}
              >
                {t('today.offlineLockNote')}
              </Text>
            </View>
          ) : (
            <>
              {/* Three answers do not fit one phone row, so the primary one takes its own (DESIGN 3). */}
              {canEdit && approve}
              <View style={[styles.actionRow, { gap: theme.space['2'] }]}>
                {!canEdit && approve}
                {canEdit && (
                  <Button
                    variant="secondary"
                    disabled={busy}
                    onPress={toggleEdit}
                    style={styles.flex1}
                  >
                    {editState.editing ? t('today.approvalEditDone') : t('approval.edit')}
                  </Button>
                )}
                <Button
                  variant="secondary"
                  loading={sending === 'deny'}
                  loadingLabel={t('approval.submitting')}
                  disabled={busy}
                  onPress={triggerAnswer('deny')}
                  style={styles.flex1}
                >
                  {t('approval.deny')}
                </Button>
              </View>
            </>
          )}

          {!offline && (hasMoreWays || canAskAssistant(conversation)) && (
            <View style={[styles.wrapRow, { gap: theme.space['4'] }]}>
              {hasMoreWays && (
                <Pressable
                  accessibilityRole="button"
                  onPress={() => setMoreOpen(true)}
                  style={[styles.quietLink, { minHeight: theme.size.touch, gap: theme.space['1'] }]}
                >
                  <Text
                    style={[
                      textStyle(theme, 'secondary', 'regular'),
                      { color: theme.color['text.secondary'] },
                    ]}
                  >
                    {t('approval.moreWays')}
                  </Text>
                  <CaretDown size={16} color={theme.color['text.secondary']} />
                </Pressable>
              )}
              {canAskAssistant(conversation) && (
                <Pressable
                  accessibilityRole="button"
                  onPress={() => setAsking((v) => !v)}
                  style={[styles.quietLink, { minHeight: theme.size.touch, gap: theme.space['2'] }]}
                >
                  <ChatCircle size={16} color={theme.color['text.secondary']} />
                  <Text
                    style={[
                      textStyle(theme, 'secondary', 'regular'),
                      { color: theme.color['text.secondary'] },
                    ]}
                  >
                    {t('approval.askQuestion')}
                  </Text>
                </Pressable>
              )}
            </View>
          )}

          <Alert message={error} />
          <CardQuestionBlock
            approval={approval}
            conversation={conversation}
            open={asking}
            onClose={() => setAsking(false)}
          />
        </View>
      </View>

      <BottomSheet
        open={moreOpen}
        onClose={() => setMoreOpen(false)}
        title={t('approval.moreWays')}
      >
        {offers('task') && (
          <SheetItem label={t('approval.allowTask')} onPress={triggerAnswer('task')} />
        )}
        {offers('always') && (
          <SheetItem label={t('approval.allowAlways')} onPress={triggerAnswer('always')} />
        )}
      </BottomSheet>
    </Card>
  );
}

const styles = StyleSheet.create({
  titleRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
  },
  wrapRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
  },
  badge: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  actionRow: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  diffBar: {
    width: 72,
    height: 8,
    flexDirection: 'row',
    justifyContent: 'flex-end',
    gap: 4,
  },
  quietLink: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  settledRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
  },
  settledIcon: {
    height: 44,
    justifyContent: 'center',
  },
  iconButton: {
    alignItems: 'center',
    justifyContent: 'center',
  },
  flex1: {
    flex: 1,
  },
  flex2: {
    flex: 2,
  },
});
