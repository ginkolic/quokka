// Native mobile single-session task timeline blocks and cockpit picker (DESIGN 4, 8, 9, 11, 14):
// Unified Turn 1/Turn 2+ user bubbles, collapsible thoughts, smooth streaming prose, signal-filtered
// exploratory tool groups, individual edit/command/failed tool rows, and BottomSheet model picker.
import {
  cleanStepTitle,
  compactStepTitle,
  taskMandateLabel,
  type QuokkaClient,
  type TaskSessionBlock,
} from '@quokka/client-core';
import type {
  Task,
  TaskStep,
  TaskStepCategory,
  TaskTurn,
  WorkerModelCatalog,
} from '@quokka/protocol';
import { t } from '@quokka/strings';
import * as Haptics from 'expo-haptics';
import {
  Brain,
  CaretDown,
  CaretRight,
  Check,
  Copy,
  FileText,
  Globe,
  LockSimple,
  MagnifyingGlass,
  PencilSimple,
  Plug,
  SlidersHorizontal,
  Terminal,
  WarningCircle,
} from 'phosphor-react-native';
import { useEffect, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { copyToClipboard } from '../lib/clipboard.ts';
import { useMobileSmoothStream } from '../lib/use-smooth-stream.ts';
import { monoStyle, textStyle, useTheme } from '../theme/index.tsx';
import { Markdown } from './markdown.tsx';
import { BottomSheet, Card, CollapsibleText, WorkingRing } from './ui.tsx';

const THINKING_LABEL_KEYS = {
  none: 'thinking.none',
  off: 'thinking.off',
  minimal: 'thinking.minimal',
  low: 'thinking.low',
  medium: 'thinking.medium',
  high: 'thinking.high',
  xhigh: 'thinking.xhigh',
  max: 'thinking.max',
  ultra: 'thinking.ultra',
} as const;

export function formatMobileThinking(level: string): string {
  const key = THINKING_LABEL_KEYS[level as keyof typeof THINKING_LABEL_KEYS];
  return key ? t(key) : level;
}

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
  task: Pick<Task, 'origin' | 'mandate' | 'repository'>;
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
    const origin = originShortLabel(task);
    if (origin) captionParts.push(origin);
    captionParts.push(taskMandateLabel(task));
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
        {isFirst && <LockSimple size={12} color={theme.color['text.muted']} />}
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
    return <WarningCircle size={16} color={theme.color['status.failed']} />;
  }
  switch (category) {
    case 'edit':
      return <PencilSimple size={15} color={theme.color.accent} />;
    case 'command':
      return <Terminal size={15} color={theme.color['text.secondary']} />;
    case 'search':
      return <MagnifyingGlass size={15} color={theme.color['text.muted']} />;
    case 'web':
      return <Globe size={15} color={theme.color['text.muted']} />;
    case 'mcp':
      return <Plug size={15} color={theme.color['text.secondary']} />;
    case 'read':
      return <FileText size={15} color={theme.color['text.muted']} />;
    default:
      return <Check size={15} color={theme.color['status.done']} />;
  }
}

/** Consecutive read / search / web exploratory steps grouped into one calm collapsible row. */
export function MobileTaskToolGroupBlock({
  steps,
  running,
}: {
  steps: readonly TaskStep[];
  running: boolean;
}) {
  const theme = useTheme();
  const [open, setOpen] = useState(false);
  const [openStepIds, setOpenStepIds] = useState<Record<number, boolean>>({});

  const latestRunning = steps.findLast((s) => s.status === 'running');
  const summaryText = running
    ? latestRunning
      ? steps.length > 1
        ? t('task.session.readGroupCurrent', {
            current: compactStepTitle(latestRunning.title),
            count: steps.length,
          })
        : compactStepTitle(latestRunning.title)
      : t('task.session.readGroupRunning', { count: steps.length })
    : steps.length === 1
      ? compactStepTitle(steps[0]!.title)
      : t('task.session.readGroupDone', { count: steps.length });

  return (
    <View style={{ gap: theme.space['1'] }}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        onPress={() => setOpen((v) => !v)}
        style={({ pressed }) => [
          styles.inlineRow,
          {
            minHeight: theme.size.touch,
            paddingHorizontal: theme.space['3'],
            paddingVertical: theme.space['2'],
            borderRadius: theme.radius.row,
            gap: theme.space['2'],
            backgroundColor: pressed ? theme.color['surface.sunken'] : theme.color['surface.card'],
          },
        ]}
      >
        <View style={styles.stepIcon}>
          {running ? (
            <WorkingRing size={12} borderWidth={1.5} color={theme.color.accent} />
          ) : (
            <MagnifyingGlass size={15} color={theme.color['text.muted']} />
          )}
        </View>
        <Text
          numberOfLines={1}
          style={[
            textStyle(theme, 'secondary', 'regular'),
            styles.flex1,
            { color: theme.color['text.secondary'] },
          ]}
        >
          {summaryText}
        </Text>
        <View style={open ? styles.rotated90 : undefined}>
          <CaretRight size={14} color={theme.color['text.muted']} />
        </View>
      </Pressable>

      {open && (
        <View
          style={{
            marginLeft: theme.space['3'],
            borderLeftWidth: StyleSheet.hairlineWidth,
            borderLeftColor: theme.color.line,
            paddingLeft: theme.space['3'],
            gap: theme.space['1'],
          }}
        >
          {steps.map((step) => {
            const label = compactStepTitle(step.title);
            const hasDetail = Boolean(step.detail?.trim());
            const detailOpen = Boolean(openStepIds[step.id]);
            return (
              <View key={step.id} style={{ gap: theme.space['1'] }}>
                {hasDetail ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityState={{ expanded: detailOpen }}
                    onPress={() =>
                      setOpenStepIds((prev) => ({ ...prev, [step.id]: !prev[step.id] }))
                    }
                    style={[styles.inlineRow, { minHeight: 36, gap: theme.space['2'] }]}
                  >
                    <View style={styles.stepIcon}>
                      {step.status === 'running' ? (
                        <WorkingRing size={11} borderWidth={1.5} color={theme.color.accent} />
                      ) : (
                        <Check size={12} color={theme.color['text.muted']} />
                      )}
                    </View>
                    <Text
                      numberOfLines={2}
                      style={[
                        textStyle(theme, 'caption', 'regular'),
                        styles.flex1,
                        { color: theme.color['text.secondary'] },
                      ]}
                    >
                      {label}
                    </Text>
                  </Pressable>
                ) : (
                  <View style={[styles.inlineRow, { minHeight: 32, gap: theme.space['2'] }]}>
                    <View style={styles.stepIcon}>
                      {step.status === 'running' ? (
                        <WorkingRing size={11} borderWidth={1.5} color={theme.color.accent} />
                      ) : (
                        <Check size={12} color={theme.color['text.muted']} />
                      )}
                    </View>
                    <Text
                      numberOfLines={2}
                      style={[
                        textStyle(theme, 'caption', 'regular'),
                        styles.flex1,
                        { color: theme.color['text.secondary'] },
                      ]}
                    >
                      {label}
                    </Text>
                  </View>
                )}
                {hasDetail && detailOpen && (
                  <ScrollView
                    nestedScrollEnabled
                    style={{
                      maxHeight: 160,
                      borderRadius: theme.radius.mark,
                      backgroundColor: theme.color['surface.sunken'],
                    }}
                    contentContainerStyle={{ padding: theme.space['2'] }}
                  >
                    <Text
                      selectable
                      style={[
                        monoStyle(theme, 'caption'),
                        { color: theme.color['text.secondary'] },
                      ]}
                    >
                      {step.detail}
                    </Text>
                  </ScrollView>
                )}
              </View>
            );
          })}
        </View>
      )}
    </View>
  );
}

/** Standalone scannable tool step card for edit / command / mcp / failed / outside-workspace. */
export function MobileTaskToolStepBlock({
  step,
  category,
  liveOutput,
}: {
  step: TaskStep;
  category: TaskStepCategory | undefined;
  liveOutput?: string | undefined;
}) {
  const theme = useTheme();
  const output = liveOutput ?? step.detail;
  const hasOutput = Boolean(output?.trim());
  const [isOpen, setIsOpen] = useState(
    () => Boolean(liveOutput) || (step.status === 'failed' && Boolean(step.detail)),
  );
  useEffect(() => {
    if (liveOutput) setIsOpen(true);
  }, [liveOutput]);

  const displayTitle = compactStepTitle(step.title) || cleanStepTitle(step.title);
  const isFailed = step.status === 'failed';
  const icon = <StepCategoryIcon category={category} status={step.status} />;

  return (
    <Card
      style={{
        borderWidth: isFailed ? StyleSheet.hairlineWidth : 0,
        borderColor: isFailed ? theme.color['status.failed'] : 'transparent',
        backgroundColor: theme.color['surface.card'],
        overflow: 'hidden',
      }}
    >
      {hasOutput ? (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: isOpen }}
          onPress={() => setIsOpen((v) => !v)}
          style={({ pressed }) => [
            styles.inlineRow,
            {
              minHeight: theme.size.touch,
              paddingHorizontal: theme.space['3'],
              paddingVertical: theme.space['2'],
              gap: theme.space['2'],
              backgroundColor: pressed ? theme.color['surface.sunken'] : 'transparent',
            },
          ]}
        >
          <View style={styles.stepIcon}>{icon}</View>
          <Text
            numberOfLines={isOpen ? undefined : 2}
            style={[
              monoStyle(theme, 'caption'),
              styles.flex1,
              { color: isFailed ? theme.color['status.failed'] : theme.color['text.primary'] },
            ]}
          >
            {displayTitle}
          </Text>
          {step.outsideWorkspace && <OutsideWorkspacePill />}
          <View style={isOpen ? styles.rotated180 : undefined}>
            <CaretDown size={14} color={theme.color['text.muted']} />
          </View>
        </Pressable>
      ) : (
        <View
          style={[
            styles.inlineRow,
            {
              minHeight: theme.size.touch,
              paddingHorizontal: theme.space['3'],
              paddingVertical: theme.space['2'],
              gap: theme.space['2'],
            },
          ]}
        >
          <View style={styles.stepIcon}>{icon}</View>
          <Text
            numberOfLines={2}
            style={[
              monoStyle(theme, 'caption'),
              styles.flex1,
              { color: isFailed ? theme.color['status.failed'] : theme.color['text.primary'] },
            ]}
          >
            {displayTitle}
          </Text>
          {step.outsideWorkspace && <OutsideWorkspacePill />}
        </View>
      )}
      {hasOutput && isOpen && (
        <ScrollView
          nestedScrollEnabled
          style={{
            maxHeight: 200,
            borderTopWidth: StyleSheet.hairlineWidth,
            borderTopColor: theme.color.line,
            backgroundColor: theme.color['surface.sunken'],
          }}
          contentContainerStyle={{ padding: theme.space['3'] }}
        >
          <Text
            selectable
            style={[
              monoStyle(theme, 'caption'),
              { color: isFailed ? theme.color['status.failed'] : theme.color['text.secondary'] },
            ]}
          >
            {output}
          </Text>
        </ScrollView>
      )}
    </Card>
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
      return <MobileTaskToolGroupBlock steps={block.steps} running={block.running} />;
    case 'tool-step':
      return (
        <MobileTaskToolStepBlock
          step={block.step}
          category={block.category}
          liveOutput={block.liveOutput}
        />
      );
  }
}

/** Quiet mobile cockpit trigger + BottomSheet picker for next-turn `model` and `thinking`. */
export function MobileTaskCockpitPicker({
  client,
  runtime,
  currentModel,
  currentThinking,
  selectedModel,
  selectedThinking,
  disabled,
  onChange,
}: {
  client: QuokkaClient | undefined;
  runtime: string;
  currentModel?: string | undefined;
  currentThinking?: string | undefined;
  selectedModel: string | undefined;
  selectedThinking: string | undefined;
  disabled?: boolean;
  onChange: (next: { model: string | undefined; thinking: string | undefined }) => void;
}) {
  const theme = useTheme();
  const [open, setOpen] = useState(false);
  const [catalog, setCatalog] = useState<WorkerModelCatalog | undefined>();
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    setCatalog(undefined);
  }, [runtime]);

  useEffect(() => {
    if (!open || !client || catalog || loading) return;
    let active = true;
    setLoading(true);
    void client.workerModels(runtime).then((res) => {
      if (!active) return;
      setLoading(false);
      if (res.ok) setCatalog(res.value);
    });
    return () => {
      active = false;
    };
  }, [open, client, catalog, loading, runtime]);

  const effectiveModel = selectedModel ?? currentModel;
  const effectiveThinking = selectedThinking ?? currentThinking;
  const label = [
    runtime,
    effectiveModel,
    effectiveThinking
      ? t('task.session.thinkingShort', { level: formatMobileThinking(effectiveThinking) })
      : undefined,
  ]
    .filter(Boolean)
    .join(' · ');

  const modelList = catalog?.models ?? [];
  const activeModelMeta =
    modelList.find((m) => m.id === effectiveModel) ?? modelList.find((m) => m.isDefault);
  const thinkingLevels: readonly string[] =
    activeModelMeta?.thinking && activeModelMeta.thinking.length > 0
      ? activeModelMeta.thinking
      : ['low', 'medium', 'high'];

  return (
    <>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t('task.session.modelPickerAria')}
        disabled={disabled}
        onPress={() => setOpen(true)}
        style={({ pressed }) => [
          styles.inlineRow,
          {
            minHeight: 34,
            maxWidth: '100%',
            paddingHorizontal: theme.space['2'],
            borderRadius: theme.radius.button,
            gap: theme.space['1'] + 2,
            backgroundColor: pressed ? theme.color['surface.sunken'] : 'transparent',
            opacity: disabled ? 0.5 : 1,
          },
        ]}
      >
        <SlidersHorizontal size={14} color={theme.color['text.muted']} />
        <Text
          numberOfLines={1}
          style={[
            monoStyle(theme, 'caption'),
            { color: theme.color['text.secondary'], flexShrink: 1 },
          ]}
        >
          {label}
        </Text>
        <CaretDown size={12} color={theme.color['text.muted']} />
      </Pressable>

      <BottomSheet
        open={open}
        onClose={() => setOpen(false)}
        title={t('task.session.modelPickerAria')}
      >
        <View style={{ gap: theme.space['4'] }}>
          <View style={{ gap: theme.space['2'] }}>
            <Text
              style={[
                textStyle(theme, 'secondary', 'semibold'),
                { color: theme.color['text.primary'] },
              ]}
            >
              {t('task.session.nextTurnModel')}
            </Text>
            {loading ? (
              <View
                style={[
                  styles.inlineRow,
                  { gap: theme.space['2'], paddingVertical: theme.space['2'] },
                ]}
              >
                <WorkingRing size={14} borderWidth={2} color={theme.color['text.muted']} />
                <Text
                  style={[
                    textStyle(theme, 'secondary', 'regular'),
                    { color: theme.color['text.muted'] },
                  ]}
                >
                  {t('common.loading')}
                </Text>
              </View>
            ) : (
              <ScrollView
                style={{ maxHeight: 220 }}
                contentContainerStyle={{ gap: theme.space['1'] }}
              >
                <Pressable
                  accessibilityRole="button"
                  onPress={() => onChange({ model: undefined, thinking: selectedThinking })}
                  style={[
                    styles.inlineRow,
                    styles.spaceBetween,
                    {
                      minHeight: theme.size.touch,
                      paddingHorizontal: theme.space['3'],
                      borderRadius: theme.radius.row,
                      backgroundColor:
                        selectedModel === undefined
                          ? theme.color['accent.soft']
                          : theme.color['surface.sunken'],
                    },
                  ]}
                >
                  <Text
                    style={[
                      textStyle(
                        theme,
                        'secondary',
                        selectedModel === undefined ? 'semibold' : 'regular',
                      ),
                      { color: theme.color['text.primary'] },
                    ]}
                  >
                    {t('task.session.followCliDefault')}
                  </Text>
                  {selectedModel === undefined && <Check size={16} color={theme.color.accent} />}
                </Pressable>
                {modelList.map((m) => {
                  const active = selectedModel === m.id;
                  return (
                    <Pressable
                      key={m.id}
                      accessibilityRole="button"
                      onPress={() => onChange({ model: m.id, thinking: selectedThinking })}
                      style={[
                        styles.inlineRow,
                        styles.spaceBetween,
                        {
                          minHeight: theme.size.touch,
                          paddingHorizontal: theme.space['3'],
                          borderRadius: theme.radius.row,
                          backgroundColor: active
                            ? theme.color['accent.soft']
                            : theme.color['surface.sunken'],
                        },
                      ]}
                    >
                      <Text
                        numberOfLines={1}
                        style={[
                          monoStyle(theme, 'secondary'),
                          styles.flex1,
                          { color: theme.color['text.primary'] },
                        ]}
                      >
                        {m.name || m.id}
                      </Text>
                      {active && <Check size={16} color={theme.color.accent} />}
                    </Pressable>
                  );
                })}
              </ScrollView>
            )}
          </View>

          <View style={{ gap: theme.space['2'] }}>
            <Text
              style={[
                textStyle(theme, 'secondary', 'semibold'),
                { color: theme.color['text.primary'] },
              ]}
            >
              {t('task.session.nextTurnThinking')}
            </Text>
            <View style={[styles.chipWrap, { gap: theme.space['2'] }]}>
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ selected: selectedThinking === undefined }}
                onPress={() => onChange({ model: selectedModel, thinking: undefined })}
                style={{
                  minHeight: 38,
                  paddingHorizontal: theme.space['3'],
                  borderRadius: theme.radius.full,
                  justifyContent: 'center',
                  backgroundColor:
                    selectedThinking === undefined
                      ? theme.color['accent.soft']
                      : theme.color['surface.sunken'],
                }}
              >
                <Text
                  style={[
                    textStyle(
                      theme,
                      'caption',
                      selectedThinking === undefined ? 'semibold' : 'regular',
                    ),
                    { color: theme.color['text.primary'] },
                  ]}
                >
                  {t('task.session.followCliDefault')}
                </Text>
              </Pressable>
              {thinkingLevels.map((level) => {
                const selected = selectedThinking === level;
                return (
                  <Pressable
                    key={level}
                    accessibilityRole="button"
                    accessibilityState={{ selected }}
                    onPress={() => onChange({ model: selectedModel, thinking: level })}
                    style={{
                      minHeight: 38,
                      paddingHorizontal: theme.space['3'],
                      borderRadius: theme.radius.full,
                      justifyContent: 'center',
                      backgroundColor: selected
                        ? theme.color['accent.soft']
                        : theme.color['surface.sunken'],
                    }}
                  >
                    <Text
                      style={[
                        textStyle(theme, 'caption', selected ? 'semibold' : 'regular'),
                        { color: theme.color['text.primary'] },
                      ]}
                    >
                      {formatMobileThinking(level)}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>
        </View>
      </BottomSheet>
    </>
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
  selfStart: {
    alignSelf: 'flex-start',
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
    width: 20,
    height: 20,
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
  rotated180: {
    transform: [{ rotate: '180deg' }],
  },
  chipWrap: {
    flexDirection: 'row',
    flexWrap: 'wrap',
  },
});
