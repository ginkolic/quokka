// Native mobile single-session task timeline blocks (DESIGN 4, 8, 9, 11, 14):
// Unified Turn 1/Turn 2+ user bubbles, collapsible thoughts, smooth streaming prose, and quiet
// borderless conversation-style collapsed tool groups (matching mobile ChatActivityGroup).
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
  Brain,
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
  XCircle,
} from 'phosphor-react-native';
import { useEffect, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { copyToClipboard } from '../lib/clipboard.ts';
import { useMobileSmoothStream } from '../lib/use-smooth-stream.ts';
import { monoStyle, textStyle, useTheme } from '../theme/index.tsx';
import { Markdown } from './markdown.tsx';
import { Card, CollapsibleText, WorkingRing } from './ui.tsx';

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
}: {
  task: Pick<Task, 'origin' | 'repository'>;
  turn: TaskTurn;
  isFirst: boolean;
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

  return (
    <View style={[styles.userWrap, { gap: theme.space['1'] }]}>
      <View style={[styles.inlineRow, { gap: theme.space['1'] }]}>
        <Text
          style={[textStyle(theme, 'caption', 'regular'), { color: theme.color['text.muted'] }]}
        >
          {captionParts.join(' · ')}
        </Text>
      </View>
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
    </View>
  );
}

/** Collapsible reasoning block (DESIGN 4). */
export function MobileTaskThoughtBlock({
  text,
  streaming = false,
}: {
  text: string;
  streaming?: boolean;
}) {
  const theme = useTheme();
  const [open, setOpen] = useState(streaming);
  useEffect(() => {
    if (!streaming) setOpen(false);
  }, [streaming]);

  return (
    <View style={{ gap: theme.space['1'] }}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        onPress={() => setOpen((v) => !v)}
        style={({ pressed }) => [
          styles.inlineRow,
          styles.selfStart,
          {
            minHeight: 36,
            paddingHorizontal: theme.space['2'],
            borderRadius: theme.radius.button,
            gap: theme.space['2'],
            backgroundColor: pressed ? theme.color['surface.sunken'] : 'transparent',
          },
        ]}
      >
        {streaming ? (
          <WorkingRing size={12} borderWidth={1.5} color={theme.color['text.muted']} />
        ) : (
          <Brain size={14} color={theme.color['text.muted']} />
        )}
        <Text style={[textStyle(theme, 'caption', 'medium'), { color: theme.color['text.muted'] }]}>
          {t(streaming ? 'task.session.thinkingLive' : 'task.session.thoughtTitle')}
        </Text>
        <View style={open ? styles.rotated90 : undefined}>
          <CaretRight size={12} color={theme.color['text.muted']} />
        </View>
      </Pressable>
      {open && (
        <View
          style={{
            marginLeft: theme.space['3'],
            borderLeftWidth: 2,
            borderLeftColor: theme.color.line,
            paddingLeft: theme.space['3'],
            paddingVertical: theme.space['1'],
          }}
        >
          <Text
            selectable
            style={[
              textStyle(theme, 'secondary', 'regular'),
              { color: theme.color['text.secondary'] },
            ]}
          >
            {text}
          </Text>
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
 * Quiet, borderless collapsible disclosure for a contiguous run of tool steps, matching
 * mobile Conversation's ChatActivityGroup visual grammar (DESIGN 1, 4, 8, 15).
 */
export function MobileTaskToolGroupBlock({
  steps,
  running,
  failedCount,
  liveOutputs,
}: {
  steps: readonly TaskStep[];
  running: boolean;
  failedCount: number;
  liveOutputs?: Readonly<Record<number, string>> | undefined;
}) {
  const theme = useTheme();
  const isSingle = steps.length === 1;
  const singleStep = isSingle ? steps[0]! : undefined;
  const singleOutput = singleStep ? (liveOutputs?.[singleStep.id] ?? singleStep.detail) : undefined;
  const singleFailed = Boolean(singleStep && singleStep.status === 'failed');

  const [isOpen, setIsOpen] = useState(() => Boolean(singleFailed && singleOutput?.trim()));
  const [openStepIds, setOpenStepIds] = useState<Record<number, boolean>>({});

  const labelOf = (step: TaskStep) => compactStepTitle(step.title) || cleanStepTitle(step.title);

  if (singleStep) {
    const label = labelOf(singleStep);
    const hasOutput = Boolean(singleOutput?.trim());
    const category = inferTaskStepCategory(singleStep);
    const headline = singleFailed ? t('assistant.activity.failedSingle', { label }) : label;
    const icon = <StepCategoryIcon category={category} status={singleStep.status} />;

    return (
      <View style={{ gap: theme.space['1'] }}>
        {hasOutput ? (
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded: isOpen }}
            onPress={() => setIsOpen((v) => !v)}
            style={[styles.inlineRow, { minHeight: theme.size.touch, gap: theme.space['2'] }]}
          >
            <View style={styles.stepIcon}>{icon}</View>
            <Text
              numberOfLines={isOpen ? undefined : 1}
              style={[
                textStyle(theme, 'secondary', 'regular'),
                styles.flex1,
                {
                  color: singleFailed
                    ? theme.color['status.failed']
                    : theme.color['text.secondary'],
                },
              ]}
            >
              {headline}
            </Text>
            {singleStep.outsideWorkspace && <OutsideWorkspacePill />}
            {isOpen ? (
              <CaretUp size={16} color={theme.color['text.muted']} />
            ) : (
              <CaretDown size={16} color={theme.color['text.muted']} />
            )}
          </Pressable>
        ) : (
          <View style={[styles.inlineRow, { minHeight: 36, gap: theme.space['2'] }]}>
            <View style={styles.stepIcon}>{icon}</View>
            <Text
              numberOfLines={1}
              style={[
                textStyle(theme, 'secondary', 'regular'),
                styles.flex1,
                {
                  color: singleFailed
                    ? theme.color['status.failed']
                    : theme.color['text.secondary'],
                },
              ]}
            >
              {headline}
            </Text>
            {singleStep.outsideWorkspace && <OutsideWorkspacePill />}
          </View>
        )}
        {hasOutput && isOpen && (
          <MobileStepOutputBox output={singleOutput!} failed={singleFailed} />
        )}
      </View>
    );
  }

  const hasFailed = !running && failedCount > 0;
  const latestRunning = steps.findLast((s) => s.status === 'running');
  const latestFailed = steps.findLast((s) => s.status === 'failed');
  const latestStep = steps.at(-1)!;

  const summaryText = running
    ? latestRunning
      ? t('task.session.toolGroupCurrent', {
          current: labelOf(latestRunning),
          count: steps.length,
        })
      : t('task.session.toolGroupRunning', { count: steps.length })
    : hasFailed
      ? t('assistant.activity.failedSummary', {
          total: steps.length,
          failed: failedCount,
          label: labelOf(latestFailed ?? latestStep),
        })
      : t('task.session.toolGroupDone', {
          count: steps.length,
          latest: labelOf(latestStep),
        });

  const groupIcon = running ? (
    <WorkingRing size={13} borderWidth={2} color={theme.color.accent} />
  ) : hasFailed ? (
    <XCircle size={16} color={theme.color['status.failed']} />
  ) : (
    <Check size={16} color={theme.color['status.done']} />
  );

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
        <View style={styles.stepIcon}>{groupIcon}</View>
        <Text
          numberOfLines={1}
          style={[
            textStyle(theme, 'secondary', 'regular'),
            styles.flex1,
            { color: hasFailed ? theme.color['status.failed'] : theme.color['text.secondary'] },
          ]}
        >
          {summaryText}
        </Text>
        {isOpen ? (
          <CaretUp size={16} color={theme.color['text.muted']} />
        ) : (
          <CaretDown size={16} color={theme.color['text.muted']} />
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
          {steps.map((step) => {
            const label = labelOf(step);
            const output = liveOutputs?.[step.id] ?? step.detail;
            const hasOutput = Boolean(output?.trim());
            const isFailed = step.status === 'failed';
            const category = inferTaskStepCategory(step);
            const detailOpen = openStepIds[step.id] ?? (isFailed && hasOutput);
            const icon = <StepCategoryIcon category={category} status={step.status} />;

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
                    <View style={styles.stepIcon}>{icon}</View>
                    <Text
                      numberOfLines={detailOpen ? undefined : 2}
                      style={[
                        textStyle(theme, 'secondary', 'regular'),
                        styles.flex1,
                        {
                          color: isFailed
                            ? theme.color['status.failed']
                            : theme.color['text.secondary'],
                        },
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
                    <View style={styles.stepIcon}>{icon}</View>
                    <Text
                      numberOfLines={2}
                      style={[
                        textStyle(theme, 'secondary', 'regular'),
                        styles.flex1,
                        {
                          color: isFailed
                            ? theme.color['status.failed']
                            : theme.color['text.secondary'],
                        },
                      ]}
                    >
                      {label}
                    </Text>
                    {step.outsideWorkspace && <OutsideWorkspacePill />}
                  </View>
                )}
                {hasOutput && detailOpen && (
                  <MobileStepOutputBox output={output!} failed={isFailed} />
                )}
              </View>
            );
          })}
        </View>
      )}
    </View>
  );
}

/** Render one block from `buildTaskSessionStream`. */
export function MobileTaskSessionBlockItem({
  block,
  isTurnConclusion,
}: {
  block: TaskSessionBlock;
  isTurnConclusion: boolean;
}) {
  switch (block.kind) {
    case 'thought':
      return <MobileTaskThoughtBlock text={block.text} streaming={Boolean(block.streaming)} />;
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
  selfStart: {
    alignSelf: 'flex-start',
  },
  inlineRow: {
    flexDirection: 'row',
    alignItems: 'center',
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
  rotated90: {
    transform: [{ rotate: '90deg' }],
  },
});
