// Native mobile single-session task timeline blocks (DESIGN 4, 8, 9, 11, 14, 15):
// Unified Turn 1/Turn 2+ user bubbles, smooth streaming prose, calm streams that keep all tool
// calls (routine and failed) out of the main timeline, and a secondary Execution Steps modal row
// inside Task Info.
import {
  cleanStepTitle,
  inferTaskStepCategory,
  processStepPreview,
  type LiveTurnActivity,
  type TaskSessionBlock,
} from '@quokka/client-core';
import type { Task, TaskStep, TaskStepCategory, TaskTurn } from '@quokka/protocol';
import { t } from '@quokka/strings';
import * as Haptics from 'expo-haptics';
import {
  Brain,
  CaretDown,
  CaretRight,
  CaretUp,
  ChatText,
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
import { CollapsibleText, FullscreenModal, WorkingRing } from './ui.tsx';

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
      hitSlop={6}
      onPress={handleCopy}
      style={({ pressed }) => [
        styles.iconBtn,
        {
          width: 32,
          height: 32,
          borderRadius: theme.radius.row,
          opacity: pressed ? 0.65 : 1,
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

/** Live or committed bubble-free assistant prose block in the mobile single-session stream (DESIGN 4, 8). */
export function MobileTaskStreamTextBlock({
  text,
  streaming = false,
  isTurnConclusion = false,
  footerMeta,
}: {
  text: string;
  streaming?: boolean;
  isTurnConclusion?: boolean;
  footerMeta?: string | undefined;
}) {
  const theme = useTheme();
  const displayed = useMobileSmoothStream(text, streaming);

  if (streaming) {
    return (
      <Markdown reading streaming showCaret>
        {displayed}
      </Markdown>
    );
  }

  return (
    <View style={{ gap: theme.space['2'] }}>
      <Markdown reading>{text}</Markdown>
      {(isTurnConclusion || footerMeta) && (
        <View
          style={[
            styles.inlineRow,
            {
              gap: theme.space['2'],
              marginLeft: isTurnConclusion ? -theme.space['2'] : 0,
              marginTop: -theme.space['1'],
            },
          ]}
        >
          {isTurnConclusion && <QuietCopyButton text={text} />}
          {footerMeta ? (
            <Text
              style={[
                textStyle(theme, 'caption', 'regular'),
                { color: theme.color['text.muted'], fontVariant: ['tabular-nums'] },
              ]}
            >
              {footerMeta}
            </Text>
          ) : null}
        </View>
      )}
    </View>
  );
}

function StepCategoryIcon({
  kind,
  category,
  status,
}: {
  kind: TaskStep['kind'];
  category: TaskStepCategory | undefined;
  status: TaskStep['status'];
}) {
  const theme = useTheme();
  if (kind === 'thought') {
    return <Brain size={15} color={theme.color['text.muted']} />;
  }
  if (kind === 'text') {
    return <ChatText size={15} color={theme.color['text.muted']} />;
  }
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

function MobileStepOutputBox({
  output,
  failed,
  prose = false,
}: {
  output: string;
  failed: boolean;
  prose?: boolean;
}) {
  const theme = useTheme();
  return (
    <ScrollView
      nestedScrollEnabled
      style={{
        marginLeft: 24,
        maxHeight: prose ? 240 : 200,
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
          prose ? textStyle(theme, 'secondary', 'regular') : monoStyle(theme, 'caption'),
          { color: failed ? theme.color['status.failed'] : theme.color['text.secondary'] },
        ]}
      >
        {output}
      </Text>
    </ScrollView>
  );
}

/**
 * Quiet secondary metadata row inside Mobile Task Info (`执行步骤 · N 步 ›`) opening a fullscreen
 * modal with the full per-turn execution step record (DESIGN 1.1, 4, 15).
 */
export function MobileTaskStepsInfoRow({
  taskFailed,
  steps,
  liveOutputs,
  headings,
  variant = 'row',
}: {
  /** A step that failed on the way to a finished task is a detail, not its outcome. */
  taskFailed: boolean;
  steps: readonly TaskStep[];
  liveOutputs?: Readonly<Record<number, string>> | undefined;
  /** Whose turn each one is, when several agents work on the task. */
  headings?: ReadonlyMap<number, string> | undefined;
  /** `'inline'` renders a compact header-line trigger (DESIGN 4); `'row'` renders a card row. */
  variant?: 'row' | 'inline';
}) {
  const theme = useTheme();
  const [modalOpen, setModalOpen] = useState(false);
  const [openStepIds, setOpenStepIds] = useState<Record<number, boolean>>({});

  if (steps.length === 0) return null;

  const toolSteps = steps.filter((s) => s.kind !== 'thought' && s.kind !== 'text');
  const toolCount = toolSteps.length;
  const failedCount = toolSteps.filter((s) => s.status === 'failed').length;
  const valueLabel =
    toolCount > 0
      ? failedCount > 0
        ? t('task.session.stepsCountFailed', { count: toolCount, failed: failedCount })
        : t('task.session.stepsCount', { count: toolCount })
      : t('task.session.stepsProcessOnly');
  const openAria =
    toolCount > 0
      ? t('task.session.stepsOpenAria', { count: toolCount })
      : t('task.session.stepsProcessOpenAria');

  const turnNumbers = [...new Set(steps.map((s) => s.turn ?? 1))].sort((a, b) => a - b);
  const multiTurn = turnNumbers.length > 1;

  const renderSteps = (list: readonly TaskStep[]) =>
    list.map((step, idx) => {
      const isNote = step.kind === 'thought' || step.kind === 'text';
      const output = liveOutputs?.[step.id] ?? step.detail;
      const hasOutput = Boolean(output?.trim());
      const isFailed = !isNote && step.status === 'failed';
      const category = isNote ? undefined : inferTaskStepCategory(step);
      const detailOpen = openStepIds[step.id] ?? (!isNote && isFailed && hasOutput);
      const notePreview = isNote ? processStepPreview(step) : '';
      const noteHeading =
        step.kind === 'thought' ? t('task.session.thoughtTitle') : t('task.session.narrationTitle');
      const label = isNote
        ? detailOpen
          ? noteHeading
          : step.kind === 'thought' && notePreview !== noteHeading
            ? `${noteHeading} · ${notePreview}`
            : notePreview
        : cleanStepTitle(step.title);
      const time = formatClock(step.at);
      const icon = <StepCategoryIcon kind={step.kind} category={category} status={step.status} />;
      const labelColor = isFailed
        ? theme.color['status.failed']
        : isNote
          ? theme.color['text.secondary']
          : theme.color['text.primary'];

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
                  { color: labelColor },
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
                  { color: labelColor },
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
          {hasOutput && detailOpen && (
            <MobileStepOutputBox output={output!} failed={isFailed} prose={isNote} />
          )}
        </View>
      );
    });

  return (
    <>
      {variant === 'inline' ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={openAria}
          hitSlop={8}
          onPress={() => setModalOpen(true)}
          style={({ pressed }) => [
            styles.inlineRow,
            {
              minHeight: theme.size.touch,
              gap: theme.space['1'],
              opacity: pressed ? 0.65 : 1,
            },
          ]}
        >
          <Text
            style={[
              textStyle(theme, 'secondary', 'regular'),
              {
                color:
                  failedCount > 0 && taskFailed
                    ? theme.color['status.failed']
                    : theme.color['text.secondary'],
                fontVariant: ['tabular-nums'],
              },
            ]}
          >
            {toolCount > 0 ? `${t('task.session.stepsLabel')} · ${valueLabel}` : valueLabel}
          </Text>
          <CaretRight
            size={12}
            color={
              failedCount > 0 && taskFailed
                ? theme.color['status.failed']
                : theme.color['text.muted']
            }
          />
        </Pressable>
      ) : (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={openAria}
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
                  color:
                    failedCount > 0 && taskFailed
                      ? theme.color['status.failed']
                      : theme.color['text.primary'],
                  fontVariant: ['tabular-nums'],
                },
              ]}
            >
              {valueLabel}
            </Text>
            <CaretRight size={14} color={theme.color['text.muted']} />
          </View>
        </Pressable>
      )}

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
                    {headings?.get(num) ?? t('task.session.stepsTurnHeading', { num })}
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
  footerMeta,
}: {
  block: TaskSessionBlock;
  isTurnConclusion: boolean;
  footerMeta?: string | undefined;
}) {
  switch (block.kind) {
    case 'thought':
    case 'tool-group':
      // Thoughts and all tool calls (routine and failed) stay out of the main timeline (DESIGN 4);
      // full per-turn step history and error outputs live in MobileTaskStepsInfoRow.
      return null;
    case 'text':
      return (
        <MobileTaskStreamTextBlock
          text={block.text}
          streaming={Boolean(block.streaming)}
          isTurnConclusion={isTurnConclusion}
          footerMeta={isTurnConclusion ? footerMeta : undefined}
        />
      );
  }
}

/**
 * Calm, collapsed-by-default 1-line live activity strip for an in-flight mobile task turn
 * (DESIGN 4, 11, 15). Expands in-place to show live thought excerpt, recent tool steps, and
 * trimmed command output tail without hiding the conversation stream; disappears when settled.
 */
export function MobileTaskLiveActivityStrip({
  activity,
  onOpenAllSteps,
}: {
  activity: LiveTurnActivity;
  onOpenAllSteps?: (() => void) | undefined;
}) {
  const theme = useTheme();
  const [expanded, setExpanded] = useState(false);

  const summaryLabel =
    expanded && activity.runningStep
      ? t('task.liveActivity.running', {
          step: activity.runningStep.title,
          count: activity.totalSteps,
        })
      : activity.totalSteps > 0
        ? t('task.liveActivity.summary', { count: activity.totalSteps })
        : t('task.liveActivity.thinking');

  const activeOutputTail =
    activity.runningStep?.outputTail ??
    activity.recentSteps.findLast((step) => Boolean(step.outputTail))?.outputTail;

  return (
    <View
      style={{
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: theme.color.line,
        borderRadius: theme.radius.row,
        backgroundColor: theme.color['surface.card'],
        paddingHorizontal: theme.space['3'],
        paddingVertical: theme.space['1'],
      }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t('task.liveActivity.aria')}
        accessibilityState={{ expanded }}
        onPress={() => setExpanded((open) => !open)}
        style={({ pressed }) => [
          styles.inlineRow,
          {
            minHeight: 36,
            gap: theme.space['2'],
            opacity: pressed ? 0.7 : 1,
          },
        ]}
      >
        <View style={styles.stepIcon}>
          {activity.runningStep ? (
            <WorkingRing size={13} borderWidth={2} color={theme.color.accent} />
          ) : (
            <Brain size={14} color={theme.color['text.muted']} />
          )}
        </View>
        <Text
          numberOfLines={1}
          style={[
            textStyle(theme, 'caption', 'regular'),
            styles.flex1,
            { color: theme.color['text.secondary'] },
          ]}
        >
          {summaryLabel}
        </Text>
        {expanded ? (
          <CaretDown size={13} color={theme.color['text.muted']} />
        ) : (
          <CaretRight size={13} color={theme.color['text.muted']} />
        )}
      </Pressable>

      {expanded ? (
        <View
          style={{
            borderTopWidth: StyleSheet.hairlineWidth,
            borderTopColor: theme.color.line,
            marginTop: theme.space['1'],
            paddingTop: theme.space['2'],
            paddingBottom: theme.space['1'],
            gap: theme.space['2'],
          }}
        >
          {activity.thought ? (
            <View style={{ flexDirection: 'row', alignItems: 'flex-start', gap: theme.space['2'] }}>
              <Brain size={14} color={theme.color['text.muted']} style={{ marginTop: 2 }} />
              <Text
                style={[
                  textStyle(theme, 'caption', 'regular'),
                  styles.flex1,
                  { color: theme.color['text.secondary'] },
                ]}
              >
                {activity.thought}
              </Text>
            </View>
          ) : null}

          {activity.recentSteps.length > 0 ? (
            <View style={{ gap: theme.space['1'] }}>
              {activity.recentSteps.map((step) => {
                const isFailed = step.status === 'failed';
                const isRunning = step.status === 'running';
                return (
                  <View
                    key={step.id}
                    style={[styles.inlineRow, { gap: theme.space['2'], paddingVertical: 2 }]}
                  >
                    <View style={styles.stepIcon}>
                      <StepCategoryIcon kind="tool" category={step.category} status={step.status} />
                    </View>
                    <Text
                      numberOfLines={1}
                      style={[
                        textStyle(theme, 'caption', isRunning ? 'medium' : 'regular'),
                        styles.flex1,
                        {
                          color: isFailed
                            ? theme.color['status.failed']
                            : isRunning
                              ? theme.color['text.primary']
                              : theme.color['text.secondary'],
                        },
                      ]}
                    >
                      {step.title}
                    </Text>
                    {step.outsideWorkspace ? <OutsideWorkspacePill /> : null}
                  </View>
                );
              })}
            </View>
          ) : null}

          {activeOutputTail ? (
            <View
              style={{
                borderRadius: theme.radius.mark,
                backgroundColor: theme.color['surface.sunken'],
                paddingHorizontal: theme.space['2'],
                paddingVertical: theme.space['2'],
              }}
            >
              <Text
                selectable
                style={[monoStyle(theme, 'caption'), { color: theme.color['text.secondary'] }]}
              >
                {activeOutputTail}
              </Text>
            </View>
          ) : null}

          {onOpenAllSteps && activity.totalSteps > 0 ? (
            <View style={{ alignItems: 'flex-end' }}>
              <Pressable
                accessibilityRole="button"
                onPress={onOpenAllSteps}
                style={({ pressed }) => [
                  styles.inlineRow,
                  {
                    minHeight: 36,
                    paddingHorizontal: theme.space['2'],
                    gap: theme.space['1'],
                    opacity: pressed ? 0.65 : 1,
                  },
                ]}
              >
                <Text
                  style={[textStyle(theme, 'caption', 'medium'), { color: theme.color.accent }]}
                >
                  {t('task.liveActivity.openAllSteps')}
                </Text>
                <CaretRight size={12} color={theme.color.accent} />
              </Pressable>
            </View>
          ) : null}
        </View>
      ) : null}
    </View>
  );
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
