// Native mobile single-session task timeline blocks (DESIGN 4, 8, 9, 11, 14, 15):
// Unified Turn 1/Turn 2+ user bubbles, smooth streaming prose, conversation-aligned failed-only
// inline tool notices (matching mobile ChatActivityGroup), and a secondary Execution Steps modal
// row inside Task Info.
import {
  cleanStepTitle,
  compactStepTitle,
  inferTaskStepCategory,
  type TaskSessionBlock,
} from '@quokka/client-core';
import type { Task, TaskStep, TaskStepCategory, TaskTurn } from '@quokka/protocol';
import { t } from '@quokka/strings';
import * as Haptics from 'expo-haptics';
import {
  CaretDown,
  CaretRight,
  CaretUp,
  Check,
  Copy,
  FileText,
  Globe,
  MagnifyingGlass,
  PencilSimple,
  Plug,
  Terminal,
  X,
  XCircle,
} from 'phosphor-react-native';
import { useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { copyToClipboard } from '../lib/clipboard.ts';
import { isImageAttachmentMeta, type MobileImageSource } from '../lib/images.ts';
import { useMobileSmoothStream } from '../lib/use-smooth-stream.ts';
import { monoStyle, textStyle, useTheme } from '../theme/index.tsx';
import { MobileAttachmentGallery, MobileFileAttachmentPills } from './composer-attachments.tsx';
import { Markdown } from './markdown.tsx';
import { Card, CollapsibleText, FullscreenModal, WorkingRing } from './ui.tsx';

function formatClock(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
}

function originShortLabel(task: Pick<Task, 'origin'>): string | undefined {
  switch (task.origin?.kind) {
    case 'manual':
      return t('task.session.originManual');
    case 'assistant':
      return t('task.session.originFromAssistant');
    case 'needs-you':
      return t('task.session.originFromNeedsYou');
    case 'routine':
      return t('task.session.originFromRoutine');
    default:
      return undefined;
  }
}

function OutsideWorkspacePill() {
  const theme = useTheme();
  return (
    <Text
      accessibilityLabel={t('task.outsideWorkspaceLabel')}
      style={[
        textStyle(theme, 'caption', 'regular'),
        {
          color: theme.color['text.muted'],
          backgroundColor: theme.color['surface.sunken'],
          borderRadius: theme.radius.mark,
          paddingHorizontal: theme.space['2'],
          paddingVertical: 2,
          overflow: 'hidden',
        },
      ]}
    >
      {t('task.outsideWorkspace')}
    </Text>
  );
}

/** Unified right-aligned user bubble for every turn (Turn 1 = Turn 2+, DESIGN 4). */
export function MobileTaskTurnUserBubble({
  task,
  turn,
  isFirst,
  attachmentSource,
  onPreviewImage,
}: {
  task: Pick<Task, 'origin' | 'repository'>;
  turn: TaskTurn;
  isFirst: boolean;
  attachmentSource?: ((id: string) => MobileImageSource) | undefined;
  onPreviewImage?: ((src: MobileImageSource) => void) | undefined;
}) {
  const theme = useTheme();

  if (!isFirst && (turn.resumed || turn.prompt === t('task.step.resumed'))) {
    return (
      <View
        style={[styles.dividerRow, { gap: theme.space['2'], paddingVertical: theme.space['1'] }]}
      >
        <View style={[styles.dividerLine, { backgroundColor: theme.color.line }]} />
        <Text
          style={[textStyle(theme, 'caption', 'regular'), { color: theme.color['text.muted'] }]}
        >
          {`${t('task.step.resumed')} · ${formatClock(turn.at)}${turn.sessionFresh ? ` · ${t('task.turnSessionFresh')}` : ''}`}
        </Text>
        <View style={[styles.dividerLine, { backgroundColor: theme.color.line }]} />
      </View>
    );
  }

  const captionParts: string[] = [];
  if (isFirst) {
    captionParts.push(originShortLabel(task) ?? t('task.turnYou'));
  } else {
    captionParts.push(t('task.turnYou'));
  }
  const time = formatClock(turn.at);
  if (time) captionParts.push(time);
  if (turn.interruptedPrev) captionParts.push(t('task.turnInterrupted'));
  if (turn.sessionFresh) captionParts.push(t('task.turnSessionFresh'));

  const allAtts = turn.attachments ?? [];
  const imageSources =
    attachmentSource && allAtts.length > 0
      ? allAtts.filter((att) => isImageAttachmentMeta(att)).map((att) => attachmentSource(att.id))
      : [];
  const fileAtts = allAtts.filter((att) => !isImageAttachmentMeta(att));

  return (
    <View style={[styles.userWrap, { gap: theme.space['1'] }]}>
      <View style={[styles.inlineRow, { gap: theme.space['1'] }]}>
        <Text
          style={[textStyle(theme, 'caption', 'regular'), { color: theme.color['text.muted'] }]}
        >
          {captionParts.join(' · ')}
        </Text>
      </View>
      {imageSources.length > 0 && onPreviewImage && (
        <MobileAttachmentGallery sources={imageSources} onPreview={onPreviewImage} align="end" />
      )}
      {fileAtts.length > 0 && <MobileFileAttachmentPills files={fileAtts} align="end" />}
      {Boolean(turn.prompt.trim()) && (
        <View
          style={{
            maxWidth: '88%',
            backgroundColor: theme.color['accent.soft'],
            borderRadius: theme.radius.sheet,
            paddingHorizontal: theme.space['4'],
            paddingVertical: theme.space['2'] + 2,
          }}
        >
          <CollapsibleText
            text={turn.prompt}
            maxLines={8}
            maxChars={400}
            selectable
            style={[textStyle(theme, 'body', 'regular'), { color: theme.color['text.primary'] }]}
          />
        </View>
      )}
    </View>
  );
}

function QuietCopyButton({ text }: { text: string }) {
  const theme = useTheme();
  const [copied, setCopied] = useState(false);

  const handleCopy = () => {
    void copyToClipboard(text).then((direct) => {
      if (!direct) return;
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    });
  };

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={copied ? t('task.p4.copiedConclusion') : t('task.p4.copyConclusion')}
      onPress={handleCopy}
      style={({ pressed }) => [
        styles.iconBtn,
        {
          width: theme.size.touch,
          height: theme.size.touch,
          borderRadius: theme.radius.button,
          backgroundColor: pressed ? theme.color['surface.sunken'] : 'transparent',
        },
      ]}
    >
      {copied ? (
        <Check size={16} color={theme.color['status.done']} />
      ) : (
        <Copy size={16} color={theme.color['text.muted']} />
      )}
    </Pressable>
  );
}

/** Live or committed assistant prose block in the mobile single-session stream (DESIGN 4, 8). */
export function MobileTaskStreamTextBlock({
  text,
  streaming = false,
  isTurnConclusion = false,
}: {
  text: string;
  streaming?: boolean;
  isTurnConclusion?: boolean;
}) {
  const theme = useTheme();
  const displayed = useMobileSmoothStream(text, streaming);

  if (streaming) {
    return (
      <Card style={{ borderWidth: 0, padding: theme.space['4'] }}>
        <Markdown reading streaming showCaret>
          {displayed}
        </Markdown>
      </Card>
    );
  }

  return (
    <View style={{ gap: theme.space['1'] }}>
      <Card style={{ borderWidth: 0, padding: theme.space['4'] }}>
        <Markdown reading>{text}</Markdown>
      </Card>
      {isTurnConclusion && (
        <View style={styles.endRow}>
          <QuietCopyButton text={text} />
        </View>
      )}
    </View>
  );
}

function StepCategoryIcon({
  category,
  status,
}: {
  category: TaskStepCategory | undefined;
  status: TaskStep['status'];
}) {
  const theme = useTheme();
  if (status === 'running') {
    return <WorkingRing size={13} borderWidth={2} color={theme.color.accent} />;
  }
  if (status === 'failed') {
    return <XCircle size={16} color={theme.color['status.failed']} />;
  }
  switch (category) {
    case 'edit':
      return <PencilSimple size={15} color={theme.color['text.muted']} />;
    case 'command':
      return <Terminal size={15} color={theme.color['text.muted']} />;
    case 'search':
      return <MagnifyingGlass size={15} color={theme.color['text.muted']} />;
    case 'web':
      return <Globe size={15} color={theme.color['text.muted']} />;
    case 'mcp':
      return <Plug size={15} color={theme.color['text.muted']} />;
    case 'read':
      return <FileText size={15} color={theme.color['text.muted']} />;
    default:
      return <Check size={15} color={theme.color['status.done']} />;
  }
}

function MobileStepOutputBox({ output, failed }: { output: string; failed: boolean }) {
  const theme = useTheme();
  return (
    <ScrollView
      nestedScrollEnabled
      style={{
        marginLeft: 24,
        maxHeight: 200,
        borderRadius: theme.radius.mark,
        backgroundColor: theme.color['surface.sunken'],
      }}
      contentContainerStyle={{
        paddingHorizontal: theme.space['3'],
        paddingVertical: theme.space['2'],
      }}
    >
      <Text
        selectable
        style={[
          monoStyle(theme, 'caption'),
          { color: failed ? theme.color['status.failed'] : theme.color['text.secondary'] },
        ]}
      >
        {output}
      </Text>
    </ScrollView>
  );
}

/**
 * Quiet, borderless failure notice for tool steps in the mobile main stream, matching mobile
 * Conversation's `ChatActivityGroup` (DESIGN 1, 4, 8, 15). Routine running/completed tool steps
 * stay out of the stream and remain inspectable via the Task Info Execution Steps modal.
 */
export function MobileTaskToolGroupBlock({
  steps,
  liveOutputs,
}: {
  steps: readonly TaskStep[];
  running?: boolean;
  failedCount?: number;
  liveOutputs?: Readonly<Record<number, string>> | undefined;
}) {
  const theme = useTheme();
  const failedSteps = steps.filter((step) => step.status === 'failed');
  const isSingle = failedSteps.length === 1;
  const singleStep = isSingle ? failedSteps[0]! : undefined;
  const singleOutput = singleStep ? (liveOutputs?.[singleStep.id] ?? singleStep.detail) : undefined;

  const [isOpen, setIsOpen] = useState(() => Boolean(singleStep && singleOutput?.trim()));
  const [openStepIds, setOpenStepIds] = useState<Record<number, boolean>>({});

  if (failedSteps.length === 0) return null;

  const labelOf = (step: TaskStep) => compactStepTitle(step.title) || cleanStepTitle(step.title);

  if (singleStep) {
    const label = labelOf(singleStep);
    const hasOutput = Boolean(singleOutput?.trim());
    const headline = t('assistant.activity.failedSingle', { label });

    return (
      <View style={{ gap: theme.space['1'] }}>
        {hasOutput ? (
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded: isOpen }}
            accessibilityLabel={
              isOpen ? t('assistant.activity.hideSteps') : t('assistant.activity.showSteps')
            }
            onPress={() => setIsOpen((v) => !v)}
            style={[styles.inlineRow, { minHeight: theme.size.touch, gap: theme.space['2'] }]}
          >
            <View style={styles.stepIcon}>
              <XCircle size={16} color={theme.color['status.failed']} />
            </View>
            <Text
              numberOfLines={isOpen ? undefined : 1}
              style={[
                textStyle(theme, 'secondary', 'regular'),
                styles.flex1,
                { color: theme.color['status.failed'] },
              ]}
            >
              {headline}
            </Text>
            {singleStep.outsideWorkspace && <OutsideWorkspacePill />}
            {isOpen ? (
              <CaretUp size={16} color={theme.color['status.failed']} />
            ) : (
              <CaretDown size={16} color={theme.color['status.failed']} />
            )}
          </Pressable>
        ) : (
          <View style={[styles.inlineRow, { minHeight: theme.size.touch, gap: theme.space['2'] }]}>
            <View style={styles.stepIcon}>
              <XCircle size={16} color={theme.color['status.failed']} />
            </View>
            <Text
              numberOfLines={1}
              style={[
                textStyle(theme, 'secondary', 'regular'),
                styles.flex1,
                { color: theme.color['status.failed'] },
              ]}
            >
              {headline}
            </Text>
            {singleStep.outsideWorkspace && <OutsideWorkspacePill />}
          </View>
        )}
        {hasOutput && isOpen && <MobileStepOutputBox output={singleOutput!} failed />}
      </View>
    );
  }

  const latestFailed = failedSteps.at(-1)!;
  const summaryText = t('assistant.activity.failedSummary', {
    total: failedSteps.length,
    failed: failedSteps.length,
    label: labelOf(latestFailed),
  });

  return (
    <View style={{ gap: theme.space['1'] }}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: isOpen }}
        accessibilityLabel={
          isOpen ? t('assistant.activity.hideSteps') : t('assistant.activity.showSteps')
        }
        onPress={() => setIsOpen((v) => !v)}
        style={[styles.inlineRow, { minHeight: theme.size.touch, gap: theme.space['2'] }]}
      >
        <View style={styles.stepIcon}>
          <XCircle size={16} color={theme.color['status.failed']} />
        </View>
        <Text
          numberOfLines={1}
          style={[
            textStyle(theme, 'secondary', 'regular'),
            styles.flex1,
            { color: theme.color['status.failed'] },
          ]}
        >
          {summaryText}
        </Text>
        {isOpen ? (
          <CaretUp size={16} color={theme.color['status.failed']} />
        ) : (
          <CaretDown size={16} color={theme.color['status.failed']} />
        )}
      </Pressable>

      {isOpen && (
        <View
          style={{
            marginLeft: 8,
            borderLeftWidth: StyleSheet.hairlineWidth,
            borderLeftColor: theme.color.line,
            paddingLeft: theme.space['4'],
            gap: theme.space['1'],
          }}
        >
          {failedSteps.map((step) => {
            const label = labelOf(step);
            const output = liveOutputs?.[step.id] ?? step.detail;
            const hasOutput = Boolean(output?.trim());
            const detailOpen = openStepIds[step.id] ?? hasOutput;

            return (
              <View key={step.id} style={{ gap: theme.space['1'] }}>
                {hasOutput ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityState={{ expanded: detailOpen }}
                    onPress={() => setOpenStepIds((prev) => ({ ...prev, [step.id]: !detailOpen }))}
                    style={[
                      styles.inlineRow,
                      { minHeight: theme.size.touch, gap: theme.space['2'] },
                    ]}
                  >
                    <View style={styles.stepIcon}>
                      <XCircle size={16} color={theme.color['status.failed']} />
                    </View>
                    <Text
                      numberOfLines={detailOpen ? undefined : 2}
                      style={[
                        textStyle(theme, 'secondary', 'regular'),
                        styles.flex1,
                        { color: theme.color['status.failed'] },
                      ]}
                    >
                      {label}
                    </Text>
                    {step.outsideWorkspace && <OutsideWorkspacePill />}
                    {detailOpen ? (
                      <CaretUp size={14} color={theme.color['text.muted']} />
                    ) : (
                      <CaretDown size={14} color={theme.color['text.muted']} />
                    )}
                  </Pressable>
                ) : (
                  <View style={[styles.inlineRow, { minHeight: 32, gap: theme.space['2'] }]}>
                    <View style={styles.stepIcon}>
                      <XCircle size={16} color={theme.color['status.failed']} />
                    </View>
                    <Text
                      numberOfLines={2}
                      style={[
                        textStyle(theme, 'secondary', 'regular'),
                        styles.flex1,
                        { color: theme.color['status.failed'] },
                      ]}
                    >
                      {label}
                    </Text>
                    {step.outsideWorkspace && <OutsideWorkspacePill />}
                  </View>
                )}
                {hasOutput && detailOpen && <MobileStepOutputBox output={output!} failed />}
              </View>
            );
          })}
        </View>
      )}
    </View>
  );
}

/**
 * Quiet secondary metadata row inside Mobile Task Info (`执行步骤 · N 步 ›`) opening a fullscreen
 * modal with the full per-turn execution step record (DESIGN 1.1, 4, 15).
 */
export function MobileTaskStepsInfoRow({
  steps,
  liveOutputs,
}: {
  steps: readonly TaskStep[];
  liveOutputs?: Readonly<Record<number, string>> | undefined;
}) {
  const theme = useTheme();
  const [modalOpen, setModalOpen] = useState(false);
  const [openStepIds, setOpenStepIds] = useState<Record<number, boolean>>({});

  if (steps.length === 0) return null;

  const failedCount = steps.filter((s) => s.status === 'failed').length;
  const valueLabel =
    failedCount > 0
      ? t('task.session.stepsCountFailed', { count: steps.length, failed: failedCount })
      : t('task.session.stepsCount', { count: steps.length });

  const turnNumbers = [...new Set(steps.map((s) => s.turn ?? 1))].sort((a, b) => a - b);
  const multiTurn = turnNumbers.length > 1;

  const renderSteps = (list: readonly TaskStep[]) =>
    list.map((step, idx) => {
      const label = cleanStepTitle(step.title);
      const output = liveOutputs?.[step.id] ?? step.detail;
      const hasOutput = Boolean(output?.trim());
      const isFailed = step.status === 'failed';
      const category = inferTaskStepCategory(step);
      const detailOpen = openStepIds[step.id] ?? (isFailed && hasOutput);
      const time = formatClock(step.at);
      const icon = <StepCategoryIcon category={category} status={step.status} />;

      return (
        <View
          key={step.id}
          style={{
            borderTopWidth: idx === 0 ? 0 : StyleSheet.hairlineWidth,
            borderTopColor: theme.color.line,
            paddingVertical: theme.space['1'],
            gap: theme.space['1'],
          }}
        >
          {hasOutput ? (
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ expanded: detailOpen }}
              onPress={() => setOpenStepIds((prev) => ({ ...prev, [step.id]: !detailOpen }))}
              style={[styles.inlineRow, { minHeight: theme.size.touch, gap: theme.space['2'] }]}
            >
              <View style={styles.stepIcon}>{icon}</View>
              <Text
                numberOfLines={detailOpen ? undefined : 2}
                style={[
                  textStyle(theme, 'secondary', 'regular'),
                  styles.flex1,
                  {
                    color: isFailed ? theme.color['status.failed'] : theme.color['text.primary'],
                  },
                ]}
              >
                {label}
              </Text>
              {step.outsideWorkspace && <OutsideWorkspacePill />}
              {time ? (
                <Text
                  style={[
                    textStyle(theme, 'caption', 'regular'),
                    { color: theme.color['text.muted'], fontVariant: ['tabular-nums'] },
                  ]}
                >
                  {time}
                </Text>
              ) : null}
              {detailOpen ? (
                <CaretUp size={14} color={theme.color['text.muted']} />
              ) : (
                <CaretDown size={14} color={theme.color['text.muted']} />
              )}
            </Pressable>
          ) : (
            <View style={[styles.inlineRow, { minHeight: 36, gap: theme.space['2'] }]}>
              <View style={styles.stepIcon}>{icon}</View>
              <Text
                style={[
                  textStyle(theme, 'secondary', 'regular'),
                  styles.flex1,
                  {
                    color: isFailed ? theme.color['status.failed'] : theme.color['text.primary'],
                  },
                ]}
              >
                {label}
              </Text>
              {step.outsideWorkspace && <OutsideWorkspacePill />}
              {time ? (
                <Text
                  style={[
                    textStyle(theme, 'caption', 'regular'),
                    { color: theme.color['text.muted'], fontVariant: ['tabular-nums'] },
                  ]}
                >
                  {time}
                </Text>
              ) : null}
            </View>
          )}
          {hasOutput && detailOpen && <MobileStepOutputBox output={output!} failed={isFailed} />}
        </View>
      );
    });

  return (
    <>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t('task.session.stepsOpenAria', { count: steps.length })}
        onPress={() => setModalOpen(true)}
        style={({ pressed }) => [
          styles.inlineRow,
          styles.spaceBetween,
          {
            minHeight: theme.size.touch,
            paddingHorizontal: theme.space['4'],
            paddingVertical: theme.space['2'],
            borderTopWidth: StyleSheet.hairlineWidth,
            borderTopColor: theme.color.line,
            gap: theme.space['3'],
            backgroundColor: pressed ? theme.color['surface.sunken'] : 'transparent',
          },
        ]}
      >
        <Text
          style={[textStyle(theme, 'secondary', 'regular'), { color: theme.color['text.muted'] }]}
        >
          {t('task.session.stepsLabel')}
        </Text>
        <View style={[styles.inlineRow, { gap: theme.space['1'] }]}>
          <Text
            style={[
              textStyle(theme, 'secondary', 'medium'),
              {
                color: failedCount > 0 ? theme.color['status.failed'] : theme.color['text.primary'],
                fontVariant: ['tabular-nums'],
              },
            ]}
          >
            {valueLabel}
          </Text>
          <CaretRight size={14} color={theme.color['text.muted']} />
        </View>
      </Pressable>

      <FullscreenModal
        visible={modalOpen}
        onClose={() => setModalOpen(false)}
        header={
          <View
            style={[
              styles.inlineRow,
              styles.spaceBetween,
              {
                minHeight: 56,
                paddingHorizontal: theme.space['4'],
                borderBottomWidth: StyleSheet.hairlineWidth,
                borderBottomColor: theme.color.line,
                gap: theme.space['3'],
              },
            ]}
          >
            <View style={styles.flex1}>
              <Text
                numberOfLines={1}
                style={[
                  textStyle(theme, 'heading', 'semibold'),
                  { color: theme.color['text.primary'] },
                ]}
              >
                {t('task.session.stepsDialogTitle')}
              </Text>
              <Text
                style={[
                  textStyle(theme, 'caption', 'regular'),
                  { color: theme.color['text.muted'], fontVariant: ['tabular-nums'] },
                ]}
              >
                {valueLabel}
              </Text>
            </View>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t('detail.close')}
              onPress={() => setModalOpen(false)}
              style={({ pressed }) => [
                styles.iconBtn,
                {
                  width: theme.size.touch,
                  height: theme.size.touch,
                  borderRadius: theme.radius.button,
                  backgroundColor: pressed ? theme.color['surface.sunken'] : 'transparent',
                },
              ]}
            >
              <X size={20} color={theme.color['text.secondary']} />
            </Pressable>
          </View>
        }
      >
        <ScrollView
          contentContainerStyle={{
            paddingHorizontal: theme.space['4'],
            paddingVertical: theme.space['3'],
            gap: theme.space['4'],
          }}
        >
          {multiTurn
            ? turnNumbers.map((num) => (
                <View key={num} style={{ gap: theme.space['2'] }}>
                  <Text
                    style={[
                      textStyle(theme, 'caption', 'semibold'),
                      { color: theme.color['text.muted'] },
                    ]}
                  >
                    {t('task.session.stepsTurnHeading', { num })}
                  </Text>
                  <View>{renderSteps(steps.filter((s) => (s.turn ?? 1) === num))}</View>
                </View>
              ))
            : renderSteps(steps)}
        </ScrollView>
      </FullscreenModal>
    </>
  );
}

/** Render one block from `buildTaskSessionStream` in the calm mobile stream. */
export function MobileTaskSessionBlockItem({
  block,
  isTurnConclusion,
}: {
  block: TaskSessionBlock;
  isTurnConclusion: boolean;
}) {
  switch (block.kind) {
    case 'thought':
      return null;
    case 'text':
      return (
        <MobileTaskStreamTextBlock
          text={block.text}
          streaming={Boolean(block.streaming)}
          isTurnConclusion={isTurnConclusion}
        />
      );
    case 'tool-group':
      return (
        <MobileTaskToolGroupBlock
          steps={block.steps}
          running={block.running}
          failedCount={block.failedCount}
          liveOutputs={block.liveOutputs}
        />
      );
  }
}

const styles = StyleSheet.create({
  flex1: {
    flex: 1,
  },
  inlineRow: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  spaceBetween: {
    justifyContent: 'space-between',
  },
  endRow: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
  },
  userWrap: {
    alignItems: 'flex-end',
  },
  dividerRow: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  dividerLine: {
    flex: 1,
    height: StyleSheet.hairlineWidth,
  },
  stepIcon: {
    width: 18,
    alignItems: 'center',
    justifyContent: 'center',
  },
  iconBtn: {
    alignItems: 'center',
    justifyContent: 'center',
  },
});
