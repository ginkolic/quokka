// Dedicated phone Decision screen (DESIGN 2, 3; Today redesign §3.3, §4.4, §5.3;
// PhonePush.jpg / PhoneReply.jpg / PhoneReplyDark.jpg):
// - Complete approval anatomy on its own screen on surface.grouped.
// - Fixed 17px (heading) answers at the bottom.
// - Nothing auto-opens after deciding: returns to Today / previous screen and activates the shared
//   500ms settle guard protecting both these buttons and Today's bottom composer Send button.
import {
  approvalAnswerLabel,
  approvalDisplayPreview,
  approvalReplyToView,
  approvalRuntimeLabel,
  approvalSourceLabel,
  approvalSubmitContent,
  beginApprovalEdit,
  cancelApprovalEdit,
  canAskAssistant,
  finishApprovalEdit,
  INITIAL_APPROVAL_EDIT,
  isApprovalEdited,
  isConversationApproval,
  parsePushPreview,
  taskLine,
  type ApprovalEditState,
  updateApprovalEdit,
} from '@quokka/client-core';
import type { ApprovalAnswer } from '@quokka/protocol';
import { t } from '@quokka/strings';
import * as Haptics from 'expo-haptics';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { ArrowUUpLeft, CaretLeft, LockSimple, Warning } from 'phosphor-react-native';
import { useEffect, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  approvalAgeLabel,
  ApprovalPreviewContent,
  CardQuestionBlock,
  floorKind,
  markMobileDecisionSettled,
} from '../../src/components/approval-card.tsx';
import {
  Alert,
  bottomBarPadding,
  BottomSheet,
  Button,
  CollapsibleText,
  EmptyState,
  KEYBOARD_DISMISS_MODE,
  KeyboardContainer,
  SheetItem,
  SkeletonRows,
  useSettle,
  WorkingRing,
} from '../../src/components/ui.tsx';
import { useNow, useQuokka } from '../../src/state/quokka.tsx';
import { monoStyle, textStyle, useTheme } from '../../src/theme/index.tsx';

export default function DecisionScreen() {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const now = useNow(30_000);
  const settle = useSettle();
  const { client, state } = useQuokka();
  const params = useLocalSearchParams<{ id?: string }>();
  const approvalId = typeof params.id === 'string' ? params.id : undefined;
  const approval = approvalId ? state.approvals[approvalId] : undefined;

  const [sending, setSending] = useState<ApprovalAnswer | undefined>();
  const [error, setError] = useState<string | undefined>();
  const [moreOpen, setMoreOpen] = useState(false);
  const [asking, setAsking] = useState(false);
  const [editState, setEditState] = useState<ApprovalEditState>(INITIAL_APPROVAL_EDIT);
  const [draftEmpty, setDraftEmpty] = useState(false);

  // Arm the 500ms settle guard on arrival so the fixed bottom confirm button cannot be misclicked.
  useEffect(() => {
    setEditState(INITIAL_APPROVAL_EDIT);
    setDraftEmpty(false);
    if (approvalId) settle.moved();
  }, [approvalId, settle]);

  const goBack = () => {
    markMobileDecisionSettled();
    if (router.canGoBack()) router.back();
    else router.replace('/');
  };

  if (!approval) {
    return (
      <View style={[styles.flex1, { backgroundColor: theme.color['surface.grouped'] }]}>
        <View
          style={[
            styles.header,
            {
              paddingTop: Math.max(insets.top, theme.space['2']) + theme.space['2'],
              paddingHorizontal: theme.space['3'],
            },
          ]}
        >
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t('today.backToToday')}
            onPress={goBack}
            style={[styles.backBtn, { width: theme.size.touch, height: theme.size.touch }]}
          >
            <CaretLeft size={24} color={theme.color['text.primary']} />
          </Pressable>
        </View>
        <View style={[styles.flex1, styles.centered, { padding: theme.space['4'] }]}>
          {state.items === undefined ? (
            <View style={{ width: '100%' }}>
              <SkeletonRows count={2} />
            </View>
          ) : (
            <EmptyState icon={LockSimple} title={t('today.decisionMissing')}>
              <Button variant="primary" onPress={goBack}>
                {t('today.decisionBack')}
              </Button>
            </EmptyState>
          )}
        </View>
      </View>
    );
  }

  const offline = state.connection === 'reconnecting';
  const task =
    approval.taskId === 'assistant'
      ? undefined
      : state.tasks.find((item) => item.id === approval.taskId);
  const runtimeLabel = approvalRuntimeLabel(approval);
  const age = approvalAgeLabel(approval.createdAt, now);
  const rawSummary = !approval.confirmFloor ? task?.summary?.trim() : undefined;
  const workerSummary = rawSummary && rawSummary !== approval.what ? rawSummary : undefined;
  const offers = (choice: ApprovalAnswer) => approval.answers.includes(choice);
  const hasMoreWays = offers('task') || offers('always');
  const canEdit = approval.editable && approval.confirmFloor;
  const displayPreview = approvalDisplayPreview(editState, approval.preview);
  const edited = isApprovalEdited(editState, approval.preview);
  const busy = sending !== undefined;
  const push = !approval.editable ? parsePushPreview(approval.preview) : undefined;
  const replyTo = approvalReplyToView(approval);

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
    const res = await client.decideApproval(approval.id, choice, payload);
    if (!res.ok) {
      setSending(undefined);
      setError(res.status === 0 ? t('approval.offline') : res.message);
      return;
    }
    // §4.4.1: Nothing opens by itself after a decision; return to Today.
    goBack();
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

  return (
    <KeyboardContainer style={{ backgroundColor: theme.color['surface.grouped'] }}>
      <View
        style={[
          styles.header,
          {
            paddingTop: Math.max(insets.top, theme.space['2']) + theme.space['2'],
            paddingHorizontal: theme.space['3'],
            backgroundColor: theme.color['surface.grouped'],
          },
        ]}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t('today.backToToday')}
          onPress={settle.guard(goBack, { moves: true })}
          style={[styles.backBtn, { width: theme.size.touch, height: theme.size.touch }]}
        >
          <CaretLeft size={24} color={theme.color['text.primary']} />
        </Pressable>
        <View style={styles.flex1} />
        {canAskAssistant(state.assistant) && (
          <Button
            variant="ghost"
            onPress={() => setAsking((v) => !v)}
            style={{ paddingHorizontal: theme.space['3'] }}
          >
            {t('approval.askQuestion')}
          </Button>
        )}
        {hasMoreWays && !offline && (
          <Button
            variant="ghost"
            accessibilityLabel={t('approval.moreWays')}
            onPress={() => setMoreOpen(true)}
            style={{ paddingHorizontal: theme.space['3'] }}
          >
            {t('today.moreWaysShort')}
          </Button>
        )}
      </View>

      <ScrollView
        style={styles.flex1}
        keyboardDismissMode={KEYBOARD_DISMISS_MODE}
        contentContainerStyle={{
          paddingHorizontal: theme.space['4'],
          paddingTop: theme.space['3'],
          paddingBottom: theme.space['6'],
          gap: theme.space['4'],
        }}
      >
        <View
          style={{
            paddingHorizontal: theme.space['1'],
            paddingBottom: theme.space['2'],
            gap: theme.space['2'],
          }}
        >
          {approval.confirmFloor ? (
            <View style={[styles.inlineRow, { gap: theme.space['2'] }]}>
              <LockSimple size={16} color={theme.color['status.needsYou']} />
              <Text
                style={[
                  textStyle(theme, 'secondary', 'medium'),
                  { color: theme.color['status.needsYou'] },
                ]}
              >
                {t('approval.floorMark', { kind: floorKind(approval) })}
              </Text>
            </View>
          ) : (
            <Text
              style={[
                textStyle(theme, 'secondary', 'regular'),
                { color: theme.color['text.secondary'] },
              ]}
            >
              {task
                ? `${task.title} · ${runtimeLabel}`
                : approval.taskId === 'assistant' && !isConversationApproval(approval)
                  ? `${approvalSourceLabel(approval)} · ${runtimeLabel}`
                  : runtimeLabel}
            </Text>
          )}

          <Text
            accessibilityRole="header"
            style={[
              textStyle(theme, 'display', 'semibold'),
              { color: theme.color['text.primary'] },
            ]}
          >
            {approval.what}
          </Text>

          {approval.reversible ? (
            <View style={[styles.inlineRow, { gap: theme.space['2'] }]}>
              <ArrowUUpLeft size={20} color={theme.color['text.primary']} />
              <Text
                style={[textStyle(theme, 'body', 'medium'), { color: theme.color['text.primary'] }]}
              >
                {t('approval.reversible')}
              </Text>
            </View>
          ) : (
            <View style={[styles.inlineRow, { gap: theme.space['2'] }]}>
              <Warning size={20} color={theme.color['status.needsYou']} />
              <Text
                style={[
                  textStyle(theme, 'body', 'medium'),
                  { color: theme.color['status.needsYou'] },
                ]}
              >
                {t('approval.irreversible')}
              </Text>
            </View>
          )}

          <Text
            style={[textStyle(theme, 'body', 'regular'), { color: theme.color['text.secondary'] }]}
          >
            <Text style={[monoStyle(theme, 'secondary'), { color: theme.color['text.secondary'] }]}>
              {approval.where}
            </Text>
            {' · '}
            {approval.why}
          </Text>
        </View>

        {workerSummary && !approval.confirmFloor && (
          <View
            style={{
              padding: theme.space['4'] + theme.space['1'],
              borderRadius: theme.radius.card,
              backgroundColor: theme.color['surface.card'],
              gap: theme.space['1'],
            }}
          >
            <Text
              style={[
                textStyle(theme, 'secondary', 'medium'),
                { color: theme.color['text.secondary'] },
              ]}
            >
              {t('today.workerSaidHeading', { runtime: runtimeLabel })}
            </Text>
            <CollapsibleText
              text={workerSummary}
              maxLines={4}
              maxChars={240}
              style={[
                textStyle(theme, 'heading', 'regular'),
                { color: theme.color['text.primary'] },
              ]}
            />
          </View>
        )}

        {approval.confirmFloor ? (
          <>
            <View
              style={{
                paddingVertical: theme.space['4'] + theme.space['1'],
                paddingHorizontal: theme.space['4'],
                borderRadius: theme.radius.card,
                borderWidth: 2,
                borderColor: theme.color['status.needsYou'],
                backgroundColor: theme.color['surface.card'],
                gap: theme.space['4'],
              }}
            >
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
                <View style={{ gap: theme.space['1'] }}>
                  <View style={[styles.inlineRow, { justifyContent: 'space-between' }]}>
                    <Text
                      style={[
                        textStyle(theme, 'caption', 'regular'),
                        { paddingLeft: theme.space['1'], color: theme.color['text.secondary'] },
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
                      textStyle(theme, 'body', 'regular'),
                      {
                        minHeight: 120,
                        maxHeight: 280,
                        paddingHorizontal: theme.space['4'],
                        paddingVertical: theme.space['3'],
                        borderRadius: theme.radius.sheet,
                        borderWidth: 1,
                        borderColor: theme.color['text.muted'],
                        backgroundColor: theme.color['surface.card'],
                        color: theme.color['text.primary'],
                        textAlignVertical: 'top',
                      },
                    ]}
                  />
                </View>
              ) : (
                <View
                  style={{
                    alignSelf: 'flex-end',
                    maxWidth: '92%',
                    alignItems: 'flex-end',
                    gap: theme.space['1'],
                  }}
                >
                  <View style={[styles.inlineRow, { gap: theme.space['2'] }]}>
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
                    <Text
                      style={[
                        textStyle(theme, 'caption', 'regular'),
                        { paddingRight: theme.space['1'], color: theme.color['text.secondary'] },
                      ]}
                    >
                      {t('today.approvalPreviewTarget')}
                    </Text>
                  </View>
                  <ApprovalPreviewContent
                    text={displayPreview}
                    tone="bubble-accent"
                    accessibilityLabel={`${t('approval.previewLabel')} ${displayPreview}`}
                    resetKey={`${approval.id}:${displayPreview}`}
                  />
                </View>
              )}
              {draftEmpty && <Alert message={t('approval.editEmpty')} />}
            </View>
            <Text
              style={[
                textStyle(theme, 'secondary', 'regular'),
                { paddingHorizontal: theme.space['1'], color: theme.color['text.secondary'] },
              ]}
            >
              {age
                ? t('today.approvalCardFrom', { runtime: runtimeLabel, time: age })
                : t('today.approvalCardFromBare', { runtime: runtimeLabel })}
            </Text>
          </>
        ) : push ? (
          <View
            style={{
              padding: theme.space['4'] + theme.space['1'],
              borderRadius: theme.radius.card,
              backgroundColor: theme.color['surface.card'],
              gap: theme.space['4'],
            }}
          >
            <View style={[styles.inlineRow, { gap: theme.space['2'] }]}>
              <Text
                style={[
                  textStyle(theme, 'secondary', 'medium'),
                  styles.flex1,
                  { color: theme.color['text.secondary'] },
                ]}
              >
                {t('today.filesChanged', { count: push.files.length })}
              </Text>
              <Text style={monoStyle(theme, 'secondary')}>
                <Text style={{ color: theme.color['diff.added'] }}>+{push.totalAdded}</Text>{' '}
                <Text style={{ color: theme.color['diff.removed'] }}>−{push.totalRemoved}</Text>
              </Text>
            </View>
            {push.files.map((file) => (
              <View key={file.path} style={[styles.inlineRow, { gap: theme.space['3'] }]}>
                <View style={styles.flex1}>
                  <Text
                    style={[monoStyle(theme, 'secondary'), { color: theme.color['text.primary'] }]}
                  >
                    {file.name}
                  </Text>
                  {file.folder !== '' && (
                    <Text
                      style={[
                        monoStyle(theme, 'caption'),
                        { color: theme.color['text.secondary'] },
                      ]}
                    >
                      {file.folder}
                    </Text>
                  )}
                </View>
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
            <View
              style={{
                paddingHorizontal: theme.space['4'],
                paddingVertical: theme.space['3'],
                borderRadius: theme.radius.card,
                backgroundColor: theme.color['surface.sunken'],
              }}
            >
              <ScrollView horizontal nestedScrollEnabled>
                <Text
                  selectable
                  style={[monoStyle(theme, 'secondary'), { color: theme.color['text.primary'] }]}
                >
                  {push.command}
                </Text>
              </ScrollView>
            </View>
            {push.commits.length > 0 && (
              <View
                accessibilityLabel={t('approval.commitsLabel')}
                style={{ gap: theme.space['1'] }}
              >
                {push.commits.map((commit) => (
                  <Text
                    key={commit}
                    selectable
                    style={[
                      monoStyle(theme, 'secondary'),
                      { color: theme.color['text.secondary'] },
                    ]}
                  >
                    {commit}
                  </Text>
                ))}
              </View>
            )}
          </View>
        ) : (
          <>
            {replyTo && (
              <View
                accessibilityLabel={t('approval.replyToLabel')}
                style={{
                  padding: theme.space['4'] + theme.space['1'],
                  borderRadius: theme.radius.card,
                  backgroundColor: theme.color['surface.card'],
                }}
              >
                <View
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
              </View>
            )}
            <View
              style={{
                padding: theme.space['4'] + theme.space['1'],
                borderRadius: theme.radius.card,
                backgroundColor: theme.color['surface.card'],
              }}
            >
              <ApprovalPreviewContent
                text={approval.preview}
                tone="code"
                accessibilityLabel={`${t('approval.previewLabel')} ${approval.preview}`}
                resetKey={approval.id}
              />
            </View>
          </>
        )}

        <Alert message={error} />
        <CardQuestionBlock
          approval={approval}
          conversation={state.assistant}
          open={asking}
          onClose={() => setAsking(false)}
        />
      </ScrollView>

      {/* Fixed bottom answers (17px / text.heading, Today redesign §3.3 & §5.3). */}
      <View
        style={{
          paddingHorizontal: theme.space['4'],
          paddingTop: theme.space['3'],
          paddingBottom: bottomBarPadding(insets.bottom, theme.space['3'], theme.space['6']),
          backgroundColor: theme.color['surface.grouped'],
          gap: theme.space['2'],
        }}
      >
        {offline ? (
          <View
            style={[
              styles.decisionBtn,
              {
                minHeight: 56,
                borderRadius: theme.radius.full,
                backgroundColor: theme.color['surface.card'],
                gap: theme.space['2'],
              },
            ]}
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
        ) : canEdit ? (
          <>
            <Pressable
              accessibilityRole="button"
              accessibilityState={{
                disabled: busy || (editState.editing && !(editState.input ?? '').trim()),
                busy: sending === 'once',
              }}
              disabled={busy || (editState.editing && !(editState.input ?? '').trim())}
              onPress={triggerAnswer('once')}
              style={({ pressed }) => [
                styles.decisionBtn,
                styles.inlineRow,
                {
                  minHeight: 56,
                  gap: theme.space['2'],
                  borderRadius: theme.radius.full,
                  backgroundColor: theme.color.accent,
                  opacity:
                    busy || (editState.editing && !(editState.input ?? '').trim())
                      ? 0.55
                      : pressed
                        ? 0.85
                        : 1,
                },
              ]}
            >
              {sending === 'once' && (
                <WorkingRing size={14} borderWidth={2} color={theme.color['accent.on']} />
              )}
              <Text
                style={[
                  textStyle(theme, 'heading', 'semibold'),
                  { color: theme.color['accent.on'] },
                ]}
              >
                {sending === 'once' ? t('approval.submitting') : approvalAnswerLabel(approval)}
              </Text>
            </Pressable>
            <View style={[styles.inlineRow, { gap: theme.space['2'] }]}>
              <Pressable
                accessibilityRole="button"
                disabled={busy}
                onPress={toggleEdit}
                style={({ pressed }) => [
                  styles.decisionBtn,
                  styles.flex1,
                  {
                    minHeight: 52,
                    borderRadius: theme.radius.full,
                    backgroundColor: theme.color['surface.card'],
                    opacity: busy ? 0.45 : pressed ? 0.85 : 1,
                  },
                ]}
              >
                <Text
                  style={[
                    textStyle(theme, 'body', 'medium'),
                    { color: theme.color['text.primary'] },
                  ]}
                >
                  {editState.editing ? t('today.approvalEditDone') : t('approval.edit')}
                </Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ disabled: busy, busy: sending === 'deny' }}
                disabled={busy}
                onPress={triggerAnswer('deny')}
                style={({ pressed }) => [
                  styles.decisionBtn,
                  styles.inlineRow,
                  styles.flex1,
                  {
                    minHeight: 52,
                    gap: theme.space['2'],
                    borderRadius: theme.radius.full,
                    backgroundColor: theme.color['surface.card'],
                    opacity: busy ? 0.55 : pressed ? 0.85 : 1,
                  },
                ]}
              >
                {sending === 'deny' && (
                  <WorkingRing size={12} borderWidth={2} color={theme.color['text.primary']} />
                )}
                <Text
                  style={[
                    textStyle(theme, 'body', 'medium'),
                    { color: theme.color['text.primary'] },
                  ]}
                >
                  {sending === 'deny' ? t('approval.submitting') : t('approval.deny')}
                </Text>
              </Pressable>
            </View>
          </>
        ) : (
          <View style={[styles.inlineRow, { gap: theme.space['2'] }]}>
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ disabled: busy, busy: sending === 'deny' }}
              disabled={busy}
              onPress={triggerAnswer('deny')}
              style={({ pressed }) => [
                styles.decisionBtn,
                styles.inlineRow,
                styles.flex1,
                {
                  minHeight: 56,
                  gap: theme.space['2'],
                  borderRadius: theme.radius.full,
                  backgroundColor: theme.color['surface.card'],
                  opacity: busy ? 0.55 : pressed ? 0.85 : 1,
                },
              ]}
            >
              {sending === 'deny' && (
                <WorkingRing size={14} borderWidth={2} color={theme.color['text.primary']} />
              )}
              <Text
                style={[
                  textStyle(theme, 'heading', 'medium'),
                  { color: theme.color['text.primary'] },
                ]}
              >
                {sending === 'deny' ? t('approval.submitting') : t('approval.deny')}
              </Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ disabled: busy, busy: sending === 'once' }}
              disabled={busy}
              onPress={triggerAnswer('once')}
              style={({ pressed }) => [
                styles.decisionBtn,
                styles.inlineRow,
                styles.flex2,
                {
                  minHeight: 56,
                  gap: theme.space['2'],
                  borderRadius: theme.radius.full,
                  backgroundColor: theme.color.accent,
                  opacity: busy ? 0.55 : pressed ? 0.85 : 1,
                },
              ]}
            >
              {sending === 'once' && (
                <WorkingRing size={14} borderWidth={2} color={theme.color['accent.on']} />
              )}
              <Text
                style={[
                  textStyle(theme, 'heading', 'semibold'),
                  { color: theme.color['accent.on'] },
                ]}
              >
                {sending === 'once' ? t('approval.submitting') : approvalAnswerLabel(approval)}
              </Text>
            </Pressable>
          </View>
        )}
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
    </KeyboardContainer>
  );
}

const styles = StyleSheet.create({
  flex1: {
    flex: 1,
  },
  flex2: {
    flex: 2,
  },
  centered: {
    justifyContent: 'center',
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  backBtn: {
    alignItems: 'center',
    justifyContent: 'center',
  },
  inlineRow: {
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
  decisionBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 16,
  },
});
