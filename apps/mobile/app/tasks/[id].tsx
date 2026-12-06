// Task detail screen (DESIGN 2, 4, 8, 13; Today redesign §5.6): surface.grouped with borderless
// surface.card cards, unified 3-slot chronological layout across all 6 states, watchdog alert,
// shared selectVisibleTaskSteps, preserved research sources & origin links, task metadata/audit,
// and task-scoped bottom composer.
import {
  approvalModeText,
  approvalReasonText,
  cacheHitPercent,
  canAskAssistant,
  classifyTaskFilePreview,
  cleanStepTitle,
  clockTime,
  composerPlaceholder,
  fetchTaskAutoAllowedCounts,
  compactStepTitle,
  dayAndTime,
  dayKey,
  duration,
  ended,
  filterToolSteps,
  findTaskStartupAudit,
  formatTokens,
  isGithubRepo,
  isPendingNextTask,
  mergeTaskSteps,
  parseDiffFiles,
  plainGoalPreview,
  previewableSourceFilePath,
  proposalOutcomeText,
  runtimeLimitNote,
  safeSourceExternalUrl,
  selectTaskPlanWindow,
  selectTaskSourcesWindow,
  selectTaskWatchdogAlert,
  selectVisibleTaskSteps,
  selectWorkspaceFilesWindow,
  shouldShowWorkspaceRow,
  taskAutoAllowedText,
  taskBoundaryMessage,
  taskElapsedMs,
  taskMandateLabel,
  taskOriginMessage,
  taskTurnView,
  type TaskAutoAllowedCounts,
} from '@quokka/client-core';
import type {
  Approval,
  AuditEntry,
  NeedsYouItem,
  Task,
  TaskDiff,
  TaskFile,
  TaskFileContent,
  TaskResearch,
  TaskResearchPlanStep,
  TaskResearchSource,
  TaskResearchSourceKind,
  TaskStep,
  TaskTurn,
  TaskUsageSummary,
} from '@quokka/protocol';
import { t } from '@quokka/strings';
import * as Haptics from 'expo-haptics';
import { Stack, useLocalSearchParams, useRouter } from 'expo-router';
import {
  ArrowSquareOut,
  ArrowUUpLeft,
  CaretDown,
  CaretLeft,
  CaretRight,
  Check,
  Copy,
  FileText,
  ImageSquare,
  Info,
  LockSimple,
  MagnifyingGlassMinus,
  PaperPlaneTilt,
  Trash,
  Warning,
  X,
} from 'phosphor-react-native';
import { useCallback, useEffect, useMemo, useRef, useState, type ComponentRef } from 'react';
import {
  Keyboard,
  Linking,
  Platform,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { SettledCard } from '../../src/components/approval-card.tsx';
import {
  ComposerAttachmentFeedback,
  ComposerAttachmentModals,
  ComposerAttachmentStrip,
  useMobileImageDraft,
} from '../../src/components/composer-attachments.tsx';
import { DiffView, parseDiffStatFiles } from '../../src/components/diff-view.tsx';
import { TaskReposBlock } from '../../src/components/task-repos-card.tsx';
import { ImagePreviewModal } from '../../src/components/image-preview-modal.tsx';
import { Markdown } from '../../src/components/markdown.tsx';
import { MobileTaskNextCard } from '../../src/components/task-next-card.tsx';
import { NavOrb, PullUpBar } from '../../src/components/thumb-nav.tsx';
import {
  Alert,
  bottomBarPadding,
  Button,
  Card,
  CollapsibleText,
  EmptyState,
  FullscreenModal,
  KEYBOARD_DISMISS_MODE,
  KeyboardContainer,
  OfflineBanner,
  RowLink,
  ScrollToBottomButton,
  shouldAnimateScroll,
  SkeletonRows,
  StatusMark,
  useKeyboardVisible,
  usePrefersReducedMotion,
  useSettle,
  WorkingRing,
  type SettleGuard,
} from '../../src/components/ui.tsx';
import { createChatScrollController, type ScrollDirective } from '../../src/lib/chat-scroll.ts';
import { copyToClipboard } from '../../src/lib/clipboard.ts';
import { remoteAttachmentSource, type MobileImageSource } from '../../src/lib/images.ts';
import { cycleThreadTarget } from '../../src/lib/mobile-events.ts';
import { useMobileNav } from '../../src/state/mobile-nav.tsx';
import { useNow, useQuokka, useSettledCards } from '../../src/state/quokka.tsx';
import { monoStyle, textStyle, useTheme } from '../../src/theme/index.tsx';

const THINKING_LABELS = {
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

const formatThinking = (level: string) => {
  const key = THINKING_LABELS[level as keyof typeof THINKING_LABELS];
  return key ? t(key) : level;
};

function formatClock(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatHeaderTime(task: Task, steps: readonly TaskStep[] | undefined, now: number): string {
  const over = ended(task);
  const sameDay = dayKey(task.updatedAt) === dayKey(new Date(now).toISOString());
  const when = sameDay ? clockTime(task.updatedAt) : dayAndTime(task.updatedAt, now);

  if (!over) {
    const elapsed = taskElapsedMs(task, now);
    if (elapsed < 60_000 && (task.turnCount ?? 1) <= 1 && (steps?.length ?? 0) <= 2) {
      return t('task.p4.justStarted');
    }
    const multi = (task.turnCount ?? 1) > 1;
    return t(multi ? 'task.elapsedTurn' : 'task.elapsed', { time: duration(elapsed) });
  }
  if (task.status === 'done' && task.durationMs !== undefined && task.durationMs >= 1000) {
    return t('task.p4.doneTimeWithDuration', { when, time: duration(task.durationMs) });
  }
  if (task.status === 'failed') {
    const toolSteps = filterToolSteps([...(steps ?? [])]);
    const failedIdx = toolSteps.findIndex((s) => s.status === 'failed');
    if (failedIdx >= 0) return t('task.p4.failedAtStep', { when, step: failedIdx + 1 });
  }
  return when;
}

const RESEARCH_SOURCE_KIND_KEYS = {
  doc: 'task.p4.sourceKind.doc',
  readme: 'task.p4.sourceKind.readme',
  web: 'task.p4.sourceKind.web',
  file: 'task.p4.sourceKind.file',
} as const satisfies Record<TaskResearchSourceKind, string>;

function formatResearchSourceMeta(source: TaskResearchSource): string {
  const parts: string[] = [t(RESEARCH_SOURCE_KIND_KEYS[source.kind])];
  const note = source.note?.trim();
  if (note) parts.push(note);
  const partialLabel = t('task.p4.sourceStatusPartial');
  if (source.status === 'partial' && (!note || !note.includes(partialLabel))) {
    parts.push(partialLabel);
  }
  return parts.join(' · ');
}

function extractResearchData(task: Task): TaskResearch | undefined {
  const research = task.research;
  if (!research) return undefined;
  const hasPlan = Array.isArray(research.plan) && research.plan.length > 0;
  const hasFindings = Array.isArray(research.findings) && research.findings.length > 0;
  const hasSources = Array.isArray(research.sources) && research.sources.length > 0;
  if (!hasPlan && !hasFindings && !hasSources) return undefined;
  return research;
}

/** A quiet word mark for a step that named a path outside the workspace (#205; DESIGN 5). */
function OutsideWorkspaceTag() {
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

function SectionLabel({ text }: { text: string }) {
  const theme = useTheme();
  return (
    <Text
      style={[
        textStyle(theme, 'secondary', 'medium'),
        { color: theme.color['text.muted'], paddingHorizontal: theme.space['1'] },
      ]}
    >
      {text}
    </Text>
  );
}

function CopyIconButton({
  text,
  label,
  copiedLabel,
}: {
  text: string;
  label: string;
  copiedLabel: string;
}) {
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
      accessibilityLabel={copied ? copiedLabel : label}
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

function WatchdogBanner({ alert }: { alert: NeedsYouItem }) {
  const theme = useTheme();
  return (
    <View
      style={{
        flexDirection: 'row',
        alignItems: 'flex-start',
        gap: theme.space['3'],
        borderRadius: theme.radius.card,
        backgroundColor: theme.color['status.needsYou.soft'],
        padding: theme.space['4'],
      }}
    >
      <Warning size={20} color={theme.color['status.needsYou']} style={{ marginTop: 2 }} />
      <View style={[styles.flex1, { gap: theme.space['1'] }]}>
        <Text
          style={[
            textStyle(theme, 'secondary', 'semibold'),
            { color: theme.color['text.primary'] },
          ]}
        >
          {alert.title}
        </Text>
        <Text
          style={[
            textStyle(theme, 'secondary', 'regular'),
            { color: theme.color['text.secondary'] },
          ]}
        >
          {alert.why}
        </Text>
      </View>
    </View>
  );
}

function CardFoldToggle({
  expanded,
  label,
  edge,
  onToggle,
}: {
  expanded: boolean;
  label: string;
  edge: 'top' | 'bottom';
  onToggle: () => void;
}) {
  const theme = useTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ expanded }}
      onPress={onToggle}
      style={({ pressed }) => [
        styles.inlineRow,
        {
          minHeight: theme.size.touch,
          paddingHorizontal: theme.space['4'],
          gap: theme.space['2'],
          borderTopWidth: edge === 'bottom' ? StyleSheet.hairlineWidth : 0,
          borderBottomWidth: edge === 'top' ? StyleSheet.hairlineWidth : 0,
          borderColor: theme.color.line,
          backgroundColor: pressed ? theme.color['surface.sunken'] : 'transparent',
        },
      ]}
    >
      <View style={expanded ? styles.rotated : undefined}>
        <CaretDown size={16} color={theme.color['text.muted']} />
      </View>
      <Text
        style={[textStyle(theme, 'secondary', 'medium'), { color: theme.color['text.secondary'] }]}
      >
        {label}
      </Text>
    </Pressable>
  );
}

function ResearchPlanCard({
  heading,
  plan,
  resetKey,
}: {
  heading: string;
  plan: readonly TaskResearchPlanStep[];
  resetKey?: string | undefined;
}) {
  const theme = useTheme();
  const [showAll, setShowAll] = useState(false);
  useEffect(() => {
    setShowAll(false);
  }, [resetKey]);

  const planWindow = useMemo(() => selectTaskPlanWindow(plan), [plan]);
  if (plan.length === 0) return null;

  const visiblePlan =
    planWindow.foldable && !showAll ? plan.slice(planWindow.start, planWindow.end) : plan;
  const startIdx = planWindow.foldable && !showAll ? planWindow.start : 0;

  return (
    <View style={{ gap: theme.space['2'] }}>
      <SectionLabel text={heading} />
      <Card style={{ borderWidth: 0, overflow: 'hidden' }}>
        {planWindow.foldable && showAll && (
          <CardFoldToggle
            edge="top"
            expanded
            label={t('task.p4.sectionCollapse')}
            onToggle={() => setShowAll(false)}
          />
        )}
        <View style={{ padding: theme.space['4'], gap: theme.space['2'] }}>
          {visiblePlan.map((step, idx) => (
            <View key={startIdx + idx} style={[styles.stepRow, { gap: theme.space['3'] }]}>
              <View style={styles.stepIcon}>
                {step.status === 'done' ? (
                  <Check size={16} color={theme.color['status.done']} />
                ) : step.status === 'current' ? (
                  <WorkingRing size={12} borderWidth={2} color={theme.color.accent} />
                ) : (
                  <View
                    style={{
                      width: 8,
                      height: 8,
                      borderRadius: theme.radius.full,
                      backgroundColor: theme.color.line,
                    }}
                  />
                )}
              </View>
              <View style={styles.flex1}>
                <Text
                  style={[
                    textStyle(theme, 'body', 'regular'),
                    {
                      color:
                        step.status === 'planned'
                          ? theme.color['text.muted']
                          : theme.color['text.primary'],
                    },
                  ]}
                >
                  {step.text}
                </Text>
                {step.detail ? (
                  <Text
                    style={[
                      textStyle(theme, 'secondary', 'regular'),
                      {
                        color:
                          step.status === 'planned'
                            ? theme.color['text.muted']
                            : theme.color['text.secondary'],
                      },
                    ]}
                  >
                    {step.detail}
                  </Text>
                ) : null}
              </View>
            </View>
          ))}
        </View>
        {planWindow.foldable && (
          <CardFoldToggle
            edge="bottom"
            expanded={showAll}
            label={
              showAll
                ? t('task.p4.sectionCollapse')
                : t('task.p4.progressExpandAll', { count: plan.length })
            }
            onToggle={() => setShowAll((v) => !v)}
          />
        )}
      </Card>
    </View>
  );
}

function ResearchFindingsBlock({ data }: { data: TaskResearch }) {
  const theme = useTheme();
  const findings = data.findings ?? [];
  if (findings.length === 0) return null;

  return (
    <View style={{ gap: theme.space['2'] }}>
      <SectionLabel text={t('task.p4.findingsTitle')} />
      <Card style={{ borderWidth: 0, padding: theme.space['4'], gap: theme.space['2'] }}>
        {findings.map((finding, idx) => (
          <Text
            key={idx}
            style={[textStyle(theme, 'body', 'regular'), { color: theme.color['text.primary'] }]}
          >
            {`• ${finding}`}
          </Text>
        ))}
        {data.caveat ? (
          <Text
            style={[
              textStyle(theme, 'secondary', 'regular'),
              { color: theme.color['text.secondary'] },
            ]}
          >
            {data.caveat}
          </Text>
        ) : null}
      </Card>
    </View>
  );
}

function ResearchSourcesBlock({
  taskId,
  data,
  canPreviewWorkspace,
  hasRepository,
  workspaceFiles,
  collapsedByDefault = false,
  resetKey,
}: {
  taskId: string;
  data: TaskResearch;
  canPreviewWorkspace: boolean;
  hasRepository: boolean;
  workspaceFiles?: TaskFile[] | undefined;
  collapsedByDefault?: boolean;
  resetKey?: string | undefined;
}) {
  const theme = useTheme();
  const { client } = useQuokka();
  const [sectionOpen, setSectionOpen] = useState(!collapsedByDefault);
  const [sourcesExpanded, setSourcesExpanded] = useState(false);
  const [preview, setPreview] = useState<TaskFileContent | undefined>();
  const [loadingPath, setLoadingPath] = useState<string | undefined>();
  const [error, setError] = useState<string | undefined>();

  useEffect(() => {
    setSectionOpen(!collapsedByDefault);
    setSourcesExpanded(false);
    setPreview(undefined);
    setLoadingPath(undefined);
    setError(undefined);
  }, [resetKey, collapsedByDefault]);

  const sources = data.sources ?? [];
  const sourcesWindow = useMemo(() => selectTaskSourcesWindow(sources.length), [sources.length]);
  if (sources.length === 0) return null;

  const visibleSources =
    sourcesWindow.foldable && !sourcesExpanded
      ? sources.slice(0, sourcesWindow.visibleCount)
      : sources;

  const openFile = async (path: string) => {
    if (!client) return;
    setLoadingPath(path);
    setError(undefined);
    const res = await client.taskFile(taskId, path);
    setLoadingPath(undefined);
    if (res.ok) setPreview(res.value);
    else setError(res.message ?? t('task.filesNotFound'));
  };

  return (
    <>
      <View style={{ gap: theme.space['2'] }}>
        <SectionLabel text={t('task.p4.sourcesTitle', { count: sources.length })} />
        <Alert message={error} />
        {collapsedByDefault && !sectionOpen ? (
          <Card style={{ borderWidth: 0, overflow: 'hidden' }}>
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ expanded: false }}
              onPress={() => setSectionOpen(true)}
              style={({ pressed }) => [
                styles.inlineRow,
                styles.spaceBetween,
                {
                  minHeight: theme.size.touch,
                  paddingHorizontal: theme.space['4'],
                  backgroundColor: pressed ? theme.color['surface.sunken'] : 'transparent',
                },
              ]}
            >
              <Text
                style={[
                  textStyle(theme, 'secondary', 'medium'),
                  { color: theme.color['text.secondary'] },
                ]}
              >
                {t('task.p4.sourcesCollapsedHint', { count: sources.length })}
              </Text>
              <CaretDown size={16} color={theme.color['text.muted']} />
            </Pressable>
          </Card>
        ) : (
          <Card style={{ borderWidth: 0, overflow: 'hidden' }}>
            {sourcesWindow.foldable && sourcesExpanded && (
              <CardFoldToggle
                edge="top"
                expanded
                label={t('task.p4.sectionCollapse')}
                onToggle={() => setSourcesExpanded(false)}
              />
            )}
            <View>
              {visibleSources.map((src, idx) => {
                const borderStyle = {
                  borderTopWidth: idx > 0 ? StyleSheet.hairlineWidth : 0,
                  borderTopColor: theme.color.line,
                };
                const externalUrl = safeSourceExternalUrl(src.url);
                if (externalUrl) {
                  return (
                    <Pressable
                      key={idx}
                      accessibilityRole="link"
                      accessibilityLabel={t('task.p4.sourceOpenExternal', { ref: src.ref })}
                      onPress={() => void Linking.openURL(externalUrl).catch(() => {})}
                      style={({ pressed }) => [
                        styles.inlineRow,
                        borderStyle,
                        {
                          minHeight: theme.size.touch,
                          paddingHorizontal: theme.space['4'],
                          paddingVertical: theme.space['2'],
                          gap: theme.space['2'],
                          backgroundColor: pressed ? theme.color['surface.sunken'] : 'transparent',
                        },
                      ]}
                    >
                      <View style={[styles.flex1, { gap: theme.space['1'] }]}>
                        <Text
                          numberOfLines={2}
                          ellipsizeMode="middle"
                          style={[
                            monoStyle(theme, 'secondary'),
                            { color: theme.color['text.primary'] },
                          ]}
                        >
                          {src.ref}
                        </Text>
                        <Text
                          numberOfLines={2}
                          style={[
                            textStyle(theme, 'caption', 'regular'),
                            { color: theme.color['text.secondary'] },
                          ]}
                        >
                          {formatResearchSourceMeta(src)}
                        </Text>
                      </View>
                      <ArrowSquareOut size={16} color={theme.color['text.muted']} />
                    </Pressable>
                  );
                }

                const previewPath = previewableSourceFilePath(src, {
                  canPreviewWorkspace,
                  workspaceFiles,
                  hasRepository,
                });
                if (previewPath) {
                  const busy = loadingPath === previewPath;
                  return (
                    <Pressable
                      key={idx}
                      accessibilityRole="button"
                      accessibilityLabel={t('task.p4.sourcePreviewFile', { ref: src.ref })}
                      disabled={busy}
                      onPress={() => void openFile(previewPath)}
                      style={({ pressed }) => [
                        styles.inlineRow,
                        borderStyle,
                        {
                          minHeight: theme.size.touch,
                          paddingHorizontal: theme.space['4'],
                          paddingVertical: theme.space['2'],
                          gap: theme.space['2'],
                          backgroundColor: pressed ? theme.color['surface.sunken'] : 'transparent',
                          opacity: busy ? 0.6 : 1,
                        },
                      ]}
                    >
                      <View style={[styles.flex1, { gap: theme.space['1'] }]}>
                        <Text
                          numberOfLines={2}
                          ellipsizeMode="middle"
                          style={[
                            monoStyle(theme, 'secondary'),
                            { color: theme.color['text.primary'] },
                          ]}
                        >
                          {src.ref}
                        </Text>
                        <Text
                          numberOfLines={2}
                          style={[
                            textStyle(theme, 'caption', 'regular'),
                            { color: theme.color['text.secondary'] },
                          ]}
                        >
                          {busy ? t('common.loading') : formatResearchSourceMeta(src)}
                        </Text>
                      </View>
                      {busy ? (
                        <WorkingRing size={14} borderWidth={2} color={theme.color.accent} />
                      ) : (
                        <FileText size={16} color={theme.color['text.muted']} />
                      )}
                    </Pressable>
                  );
                }

                return (
                  <View
                    key={idx}
                    style={[
                      borderStyle,
                      {
                        minHeight: theme.size.touch,
                        paddingHorizontal: theme.space['4'],
                        paddingVertical: theme.space['2'],
                        gap: theme.space['1'],
                        justifyContent: 'center',
                      },
                    ]}
                  >
                    <Text
                      numberOfLines={2}
                      ellipsizeMode="middle"
                      style={[
                        monoStyle(theme, 'secondary'),
                        { color: theme.color['text.primary'] },
                      ]}
                    >
                      {src.ref}
                    </Text>
                    <Text
                      numberOfLines={2}
                      style={[
                        textStyle(theme, 'caption', 'regular'),
                        { color: theme.color['text.secondary'] },
                      ]}
                    >
                      {formatResearchSourceMeta(src)}
                    </Text>
                  </View>
                );
              })}
            </View>
            {sourcesWindow.foldable && (
              <CardFoldToggle
                edge="bottom"
                expanded={sourcesExpanded}
                label={
                  sourcesExpanded
                    ? t('task.p4.sectionCollapse')
                    : t('task.p4.sourcesExpandMore', { count: sourcesWindow.hiddenCount })
                }
                onToggle={() => setSourcesExpanded((v) => !v)}
              />
            )}
          </Card>
        )}
      </View>

      <TaskFilePreviewModal preview={preview} onClose={() => setPreview(undefined)} />
    </>
  );
}

/** Soft-amber short approval card on mobile task detail (PhoneTask -> /decision/[id]). */
function PhoneApprovalSummaryCard({
  approval,
  onOpenDecision,
}: {
  approval: Approval;
  onOpenDecision: (approvalId: string) => void;
}) {
  const theme = useTheme();
  const irreversible = approval.confirmFloor || !approval.reversible;
  const effectText = t(irreversible ? 'approval.irreversible' : 'approval.reversible');
  const meta = approval.why
    ? t('task.p4.approvalMeta', { effect: effectText, why: approval.why })
    : effectText;

  return (
    <View
      style={{
        borderRadius: theme.radius.card,
        backgroundColor: theme.color['status.needsYou.soft'],
        padding: theme.space['4'],
        gap: theme.space['3'],
      }}
    >
      <View style={{ gap: theme.space['1'] }}>
        <Text
          numberOfLines={2}
          style={[textStyle(theme, 'heading', 'semibold'), { color: theme.color['text.primary'] }]}
        >
          {approval.what}
        </Text>
        <View style={[styles.inlineRow, { gap: theme.space['2'] }]}>
          {irreversible ? (
            <LockSimple size={16} color={theme.color['text.secondary']} />
          ) : (
            <ArrowUUpLeft size={16} color={theme.color['text.secondary']} />
          )}
          <Text
            numberOfLines={2}
            style={[
              textStyle(theme, 'secondary', 'regular'),
              styles.flex1,
              { color: theme.color['text.secondary'] },
            ]}
          >
            {meta}
          </Text>
        </View>
      </View>
      <Pressable
        accessibilityRole="button"
        onPress={() => onOpenDecision(approval.id)}
        style={({ pressed }) => ({
          minHeight: 48,
          borderRadius: theme.radius.full,
          backgroundColor: theme.color.accent,
          alignItems: 'center',
          justifyContent: 'center',
          opacity: pressed ? 0.85 : 1,
        })}
      >
        <Text style={[textStyle(theme, 'body', 'semibold'), { color: theme.color['accent.on'] }]}>
          {t('task.p4.reviewAndDecide')}
        </Text>
      </Pressable>
    </View>
  );
}

function InitialGoalCard({
  task,
  expandedByDefault = false,
  resetKey,
}: {
  task: Pick<Task, 'goal' | 'mandate' | 'repository'>;
  expandedByDefault?: boolean;
  resetKey?: string | undefined;
}) {
  const theme = useTheme();
  const [open, setOpen] = useState(expandedByDefault);
  useEffect(() => {
    setOpen(expandedByDefault);
  }, [resetKey, expandedByDefault]);

  const boundaryNote = taskBoundaryMessage(task);
  const previewGoal = plainGoalPreview(task.goal);

  if (expandedByDefault) {
    return (
      <View style={{ gap: theme.space['2'] }}>
        <SectionLabel text={t('task.p4.askedTitle')} />
        <Card style={{ borderWidth: 0, padding: theme.space['4'], gap: theme.space['3'] }}>
          <Markdown>{task.goal}</Markdown>
          <View style={[styles.stepRow, { gap: theme.space['2'] }]}>
            <LockSimple size={16} color={theme.color['text.secondary']} style={{ marginTop: 2 }} />
            <Text
              style={[
                textStyle(theme, 'secondary', 'regular'),
                styles.flex1,
                { color: theme.color['text.secondary'] },
              ]}
            >
              {boundaryNote}
            </Text>
          </View>
        </Card>
      </View>
    );
  }

  return (
    <Card style={{ borderWidth: 0, overflow: 'hidden' }}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        onPress={() => setOpen((v) => !v)}
        style={({ pressed }) => [
          styles.inlineRow,
          styles.spaceBetween,
          {
            minHeight: theme.size.touch,
            paddingHorizontal: theme.space['4'],
            gap: theme.space['2'],
            backgroundColor: pressed ? theme.color['surface.sunken'] : 'transparent',
          },
        ]}
      >
        <View style={[styles.inlineRow, styles.flex1, { gap: theme.space['2'] }]}>
          <Text
            style={[textStyle(theme, 'caption', 'medium'), { color: theme.color['text.muted'] }]}
          >
            {t('task.goalLabel')}
          </Text>
          {!open && previewGoal ? (
            <Text
              numberOfLines={1}
              style={[
                textStyle(theme, 'secondary', 'regular'),
                styles.flex1,
                { color: theme.color['text.secondary'] },
              ]}
            >
              {previewGoal}
            </Text>
          ) : null}
        </View>
        <View style={open ? styles.rotated : undefined}>
          <CaretDown size={16} color={theme.color['text.muted']} />
        </View>
      </Pressable>
      {open && (
        <View
          style={{
            borderTopWidth: StyleSheet.hairlineWidth,
            borderTopColor: theme.color.line,
            padding: theme.space['4'],
            gap: theme.space['2'],
          }}
        >
          <Markdown compact>{task.goal}</Markdown>
          <View style={[styles.stepRow, { gap: theme.space['2'] }]}>
            <LockSimple size={16} color={theme.color['text.muted']} style={{ marginTop: 2 }} />
            <Text
              style={[
                textStyle(theme, 'caption', 'regular'),
                styles.flex1,
                { color: theme.color['text.muted'] },
              ]}
            >
              {boundaryNote}
            </Text>
          </View>
        </View>
      )}
    </Card>
  );
}

/** Shared step timeline card powered by `@quokka/client-core`'s `selectVisibleTaskSteps`. */
function ProgressStepsCard({
  heading,
  summaryLabel,
  steps,
  currentStep,
  running,
  defaultCollapsed = false,
  waitingStep,
  resetKey,
}: {
  heading?: string | undefined;
  summaryLabel?: string | undefined;
  steps: readonly TaskStep[];
  currentStep?: string | undefined;
  running: boolean;
  defaultCollapsed?: boolean;
  waitingStep?: { title: string; subtitle: string } | undefined;
  resetKey?: string | undefined;
}) {
  const theme = useTheme();
  const [expanded, setExpanded] = useState<Record<number, boolean>>({});
  const [expandedAll, setExpandedAll] = useState(false);

  useEffect(() => {
    setExpanded({});
    setExpandedAll(false);
  }, [resetKey]);

  useEffect(() => {
    if (defaultCollapsed) setExpandedAll(false);
  }, [defaultCollapsed]);

  const toolSteps = useMemo(() => filterToolSteps([...steps]), [steps]);
  const cleanCurrent = currentStep ? compactStepTitle(currentStep) : undefined;
  const view = useMemo(
    () =>
      selectVisibleTaskSteps({
        toolSteps,
        currentStep,
        running,
        defaultCollapsed,
        expandedAll,
      }),
    [toolSteps, currentStep, running, defaultCollapsed, expandedAll],
  );

  if (view.totalCount === 0 && !waitingStep) return null;

  const showList =
    view.visibleSteps.length > 0 || view.showSyntheticCurrent || Boolean(waitingStep);
  const summaryText =
    summaryLabel ??
    (view.totalCount > 0 ? t('task.p4.stepsExecuted', { count: view.totalCount }) : undefined);
  const toggleLabel = defaultCollapsed
    ? t(expandedAll ? 'task.p4.stepsHideProcess' : 'task.p4.stepsShowProcess')
    : t(expandedAll ? 'task.p4.stepsCollapse' : 'task.p4.stepsExpandAll', {
        count: view.totalCount,
      });

  return (
    <View style={{ gap: theme.space['2'] }}>
      {heading && <SectionLabel text={heading} />}
      <Card style={{ borderWidth: 0, overflow: 'hidden' }}>
        {summaryText && (
          <View
            style={[
              styles.inlineRow,
              styles.spaceBetween,
              {
                minHeight: theme.size.touch,
                paddingHorizontal: theme.space['4'],
                borderBottomWidth: showList ? StyleSheet.hairlineWidth : 0,
                borderBottomColor: theme.color.line,
                gap: theme.space['2'],
              },
            ]}
          >
            {defaultCollapsed && view.canToggle ? (
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ expanded: expandedAll }}
                onPress={() => setExpandedAll((v) => !v)}
                style={[
                  styles.inlineRow,
                  styles.spaceBetween,
                  styles.flex1,
                  { minHeight: theme.size.touch, gap: theme.space['2'] },
                ]}
              >
                <Text
                  numberOfLines={1}
                  style={[
                    textStyle(theme, 'secondary', 'medium'),
                    styles.flex1,
                    { color: theme.color['text.primary'] },
                  ]}
                >
                  {summaryText}
                </Text>
                <View style={[styles.inlineRow, { gap: theme.space['1'] }]}>
                  <Text
                    style={[
                      textStyle(theme, 'secondary', 'regular'),
                      { color: theme.color['text.secondary'] },
                    ]}
                  >
                    {toggleLabel}
                  </Text>
                  <View style={expandedAll ? styles.rotated : undefined}>
                    <CaretDown size={16} color={theme.color['text.muted']} />
                  </View>
                </View>
              </Pressable>
            ) : (
              <>
                <View
                  style={[
                    styles.inlineRow,
                    styles.flex1,
                    { gap: theme.space['1'], flexWrap: 'wrap' },
                  ]}
                >
                  <Text
                    style={[
                      textStyle(theme, 'secondary', 'medium'),
                      { color: theme.color['text.secondary'] },
                    ]}
                  >
                    {summaryText}
                  </Text>
                  {view.hiddenCount > 0 && (
                    <Text
                      style={[
                        textStyle(theme, 'caption', 'regular'),
                        { color: theme.color['text.muted'] },
                      ]}
                    >
                      {`· ${t('task.p4.stepsHiddenHint', { count: view.hiddenCount })}`}
                    </Text>
                  )}
                </View>
                {view.canToggle && (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityState={{ expanded: expandedAll }}
                    onPress={() => setExpandedAll((v) => !v)}
                    style={[
                      styles.inlineRow,
                      { minHeight: theme.size.touch, gap: theme.space['1'] },
                    ]}
                  >
                    <Text
                      style={[
                        textStyle(theme, 'secondary', 'regular'),
                        { color: theme.color['text.secondary'] },
                      ]}
                    >
                      {toggleLabel}
                    </Text>
                    <View style={expandedAll ? styles.rotated : undefined}>
                      <CaretDown size={16} color={theme.color['text.muted']} />
                    </View>
                  </Pressable>
                )}
              </>
            )}
          </View>
        )}

        {showList && (
          <View
            style={{
              paddingHorizontal: theme.space['4'],
              paddingVertical: theme.space['3'],
              gap: theme.space['1'],
            }}
          >
            {view.visibleSteps.map((step) => {
              const title = compactStepTitle(step.title);
              const failed = step.status === 'failed';
              const isOpen = expanded[step.id] ?? false;
              const clock = formatClock(step.at);
              const icon =
                step.status === 'done' ? (
                  <Check size={16} color={theme.color['status.done']} />
                ) : failed ? (
                  <X size={16} color={theme.color['status.failed']} />
                ) : (
                  <WorkingRing size={12} borderWidth={2} color={theme.color.accent} />
                );

              return (
                <View key={step.id}>
                  {step.detail ? (
                    <>
                      <Pressable
                        accessibilityRole="button"
                        accessibilityState={{ expanded: isOpen }}
                        onPress={() => setExpanded((prev) => ({ ...prev, [step.id]: !isOpen }))}
                        style={[
                          styles.inlineRow,
                          { gap: theme.space['3'], minHeight: theme.size.touch },
                        ]}
                      >
                        <View style={styles.stepIcon}>{icon}</View>
                        <Text
                          numberOfLines={isOpen ? undefined : 2}
                          style={[
                            textStyle(theme, 'body', 'regular'),
                            styles.flex1,
                            {
                              color: failed
                                ? theme.color['status.failed']
                                : theme.color['text.primary'],
                            },
                          ]}
                        >
                          {title}
                        </Text>
                        {step.outsideWorkspace ? <OutsideWorkspaceTag /> : null}
                        {clock ? (
                          <Text
                            style={[
                              textStyle(theme, 'caption', 'regular'),
                              { color: theme.color['text.muted'] },
                            ]}
                          >
                            {clock}
                          </Text>
                        ) : null}
                        <View style={isOpen ? styles.rotated : undefined}>
                          <CaretDown size={16} color={theme.color['text.muted']} />
                        </View>
                      </Pressable>
                      {isOpen && (
                        <ScrollView
                          nestedScrollEnabled
                          style={{
                            maxHeight: 200,
                            marginTop: theme.space['1'],
                            marginLeft: theme.space['8'],
                            backgroundColor: theme.color['surface.sunken'],
                            borderRadius: theme.radius.mark,
                          }}
                        >
                          <ScrollView
                            horizontal
                            nestedScrollEnabled
                            showsHorizontalScrollIndicator
                            contentContainerStyle={{ padding: theme.space['2'] }}
                          >
                            <Text
                              selectable
                              style={[
                                monoStyle(theme, 'caption'),
                                {
                                  color: failed
                                    ? theme.color['status.failed']
                                    : theme.color['text.secondary'],
                                },
                              ]}
                            >
                              {step.detail}
                            </Text>
                          </ScrollView>
                        </ScrollView>
                      )}
                    </>
                  ) : (
                    <View
                      style={[
                        styles.stepRow,
                        { gap: theme.space['3'], paddingVertical: theme.space['2'] },
                      ]}
                    >
                      <View style={styles.stepIcon}>{icon}</View>
                      <View style={[styles.inlineRow, styles.flex1, { gap: theme.space['2'] }]}>
                        <Text
                          numberOfLines={2}
                          style={[
                            textStyle(theme, 'body', 'regular'),
                            styles.flex1,
                            { color: theme.color['text.primary'] },
                          ]}
                        >
                          {title}
                        </Text>
                        {step.outsideWorkspace ? <OutsideWorkspaceTag /> : null}
                        {clock ? (
                          <Text
                            style={[
                              textStyle(theme, 'caption', 'regular'),
                              { color: theme.color['text.muted'] },
                            ]}
                          >
                            {clock}
                          </Text>
                        ) : null}
                      </View>
                    </View>
                  )}
                </View>
              );
            })}
            {view.showSyntheticCurrent && cleanCurrent && (
              <View style={[styles.stepRow, { gap: theme.space['3'] }]}>
                <View style={styles.stepIcon}>
                  <WorkingRing size={12} borderWidth={2} color={theme.color.accent} />
                </View>
                <Text
                  style={[
                    textStyle(theme, 'body', 'regular'),
                    styles.flex1,
                    { color: theme.color['text.primary'] },
                  ]}
                >
                  {cleanCurrent}
                </Text>
              </View>
            )}
            {waitingStep && (
              <View style={[styles.stepRow, { gap: theme.space['3'] }]}>
                <View style={styles.stepIcon}>
                  <View
                    style={{
                      width: 8,
                      height: 8,
                      borderRadius: theme.radius.full,
                      backgroundColor: theme.color['status.needsYou'],
                    }}
                  />
                </View>
                <View style={styles.flex1}>
                  <Text
                    style={[
                      textStyle(theme, 'body', 'regular'),
                      { color: theme.color['text.primary'] },
                    ]}
                  >
                    {waitingStep.title}
                  </Text>
                  <Text
                    style={[
                      textStyle(theme, 'secondary', 'regular'),
                      { color: theme.color['status.needsYou'] },
                    ]}
                  >
                    {waitingStep.subtitle}
                  </Text>
                </View>
              </View>
            )}
          </View>
        )}
      </Card>
    </View>
  );
}

function InlineCleanupBlock({
  standaloneDirty,
  confirming,
  busy,
  disabled,
  settle,
  onAsk,
  onCancel,
  onConfirm,
}: {
  standaloneDirty: boolean;
  confirming: boolean;
  busy: boolean;
  disabled: boolean;
  settle: SettleGuard;
  onAsk: () => void;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const theme = useTheme();
  if (confirming) {
    return (
      <View
        style={{
          borderRadius: theme.radius.card,
          backgroundColor: theme.color['surface.sunken'],
          paddingHorizontal: theme.space['4'],
          paddingVertical: theme.space['3'],
          gap: theme.space['2'],
        }}
      >
        <Text style={[textStyle(theme, 'body', 'regular'), { color: theme.color['text.primary'] }]}>
          {t(standaloneDirty ? 'task.p4.deletePartialConfirm' : 'task.p4.cleanWorkspaceConfirm')}
        </Text>
        <View style={[styles.chipWrap, { gap: theme.space['2'] }]}>
          <Button
            variant="danger"
            disabled={busy || disabled}
            onPress={settle.guard(onConfirm, { moves: true })}
          >
            {t(
              standaloneDirty
                ? 'task.p4.deletePartialConfirmBtn'
                : 'task.p4.cleanWorkspaceConfirmBtn',
            )}
          </Button>
          <Button variant="ghost" disabled={busy} onPress={settle.guard(onCancel, { moves: true })}>
            {t('common.cancel')}
          </Button>
        </View>
      </View>
    );
  }
  return (
    <View style={styles.selfStart}>
      <Button
        variant="danger"
        disabled={busy || disabled}
        onPress={settle.guard(onAsk, { moves: true })}
      >
        <Trash size={16} color={theme.color['status.failed']} />
        <Text
          style={[textStyle(theme, 'secondary', 'medium'), { color: theme.color['status.failed'] }]}
        >
          {t(standaloneDirty ? 'task.p4.deletePartial' : 'task.workspaceCleanNow')}
        </Text>
      </Button>
    </View>
  );
}

function WorkspaceFilesCard({
  taskId,
  files,
  resetKey,
}: {
  taskId: string;
  files: TaskFile[];
  resetKey?: string | undefined;
}) {
  const theme = useTheme();
  const { client, session } = useQuokka();
  const [preview, setPreview] = useState<
    { kind: 'markdown' | 'text'; file: TaskFileContent } | undefined
  >();
  const [imagePreview, setImagePreview] = useState<MobileImageSource | undefined>();
  const [error, setError] = useState<string | undefined>();
  const [loadingPath, setLoadingPath] = useState<string | undefined>();
  const [expandedAll, setExpandedAll] = useState(false);

  useEffect(() => {
    setExpandedAll(false);
    setPreview(undefined);
    setImagePreview(undefined);
    setError(undefined);
  }, [resetKey]);

  if (files.length === 0) return null;

  const filesWindow = selectWorkspaceFilesWindow(files.length);
  const visibleFiles =
    filesWindow.foldable && !expandedAll ? files.slice(0, filesWindow.visibleCount) : files;

  const openFile = async (file: TaskFile) => {
    if (!client) return;
    const kind = classifyTaskFilePreview(file.path);
    const downloadUrl = client.taskFileDownloadUrl(taskId, file.path);
    if (kind === 'binary') {
      void Linking.openURL(downloadUrl).catch(() => {});
      return;
    }
    if (kind === 'image') {
      setError(undefined);
      setImagePreview(remoteAttachmentSource(downloadUrl, session?.token));
      return;
    }
    setLoadingPath(file.path);
    setError(undefined);
    const res = await client.taskFile(taskId, file.path);
    setLoadingPath(undefined);
    if (res.ok) {
      setPreview({ kind, file: res.value });
      return;
    }
    if (res.message === t('task.filesBinary')) {
      void Linking.openURL(downloadUrl).catch(() => {});
      return;
    }
    setError(res.message ?? t('task.filesNotFound'));
  };

  return (
    <>
      <View style={{ gap: theme.space['2'] }}>
        <SectionLabel text={t('task.p4.filesCount', { count: files.length })} />
        <Alert message={error} />
        <Card style={{ borderWidth: 0, overflow: 'hidden' }}>
          {visibleFiles.map((file, idx) => {
            const kind = classifyTaskFilePreview(file.path);
            const isBinary = kind === 'binary';
            const isImage = kind === 'image';
            return (
              <Pressable
                key={file.path}
                accessibilityRole="button"
                disabled={loadingPath === file.path}
                onPress={() => void openFile(file)}
                style={({ pressed }) => [
                  styles.inlineRow,
                  {
                    minHeight: theme.size.touch,
                    paddingHorizontal: theme.space['4'],
                    paddingVertical: theme.space['3'],
                    gap: theme.space['3'],
                    borderTopWidth: idx > 0 ? StyleSheet.hairlineWidth : 0,
                    borderTopColor: theme.color.line,
                    backgroundColor: pressed ? theme.color['surface.sunken'] : 'transparent',
                    opacity: loadingPath === file.path ? 0.6 : 1,
                  },
                ]}
              >
                {loadingPath === file.path ? (
                  <WorkingRing size={14} borderWidth={2} color={theme.color.accent} />
                ) : isImage ? (
                  <ImageSquare size={16} color={theme.color.accent} />
                ) : (
                  <FileText
                    size={16}
                    color={isBinary ? theme.color['text.secondary'] : theme.color.accent}
                  />
                )}
                <View style={styles.flex1}>
                  <Text
                    numberOfLines={1}
                    ellipsizeMode="middle"
                    style={[monoStyle(theme, 'secondary'), { color: theme.color['text.primary'] }]}
                  >
                    {file.path}
                  </Text>
                  <Text
                    style={[
                      textStyle(theme, 'caption', 'regular'),
                      { color: theme.color['text.muted'] },
                    ]}
                  >
                    {formatBytes(file.size)}
                  </Text>
                </View>
                <Text
                  style={[
                    textStyle(theme, 'secondary', 'regular'),
                    { color: isBinary ? theme.color['text.secondary'] : theme.color.accent },
                  ]}
                >
                  {t(
                    loadingPath === file.path
                      ? 'common.loading'
                      : isBinary
                        ? 'task.downloadFile'
                        : 'task.filesPreview',
                  )}
                </Text>
              </Pressable>
            );
          })}
          {filesWindow.foldable && (
            <CardFoldToggle
              edge="bottom"
              expanded={expandedAll}
              label={
                expandedAll
                  ? t('task.p4.sectionCollapse')
                  : t('task.p4.filesExpandMore', { count: filesWindow.hiddenCount })
              }
              onToggle={() => setExpandedAll((v) => !v)}
            />
          )}
        </Card>
      </View>

      <ImagePreviewModal source={imagePreview} onClose={() => setImagePreview(undefined)} />

      <TaskFilePreviewModal preview={preview?.file} onClose={() => setPreview(undefined)} />
    </>
  );
}

function TaskFilePreviewModal({
  preview,
  onClose,
}: {
  preview: TaskFileContent | undefined;
  onClose: () => void;
}) {
  const theme = useTheme();
  const isMarkdown = preview ? classifyTaskFilePreview(preview.path) === 'markdown' : false;
  return (
    <FullscreenModal
      visible={preview !== undefined}
      onClose={onClose}
      header={
        <View
          style={[
            styles.inlineRow,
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
              ellipsizeMode="middle"
              style={[monoStyle(theme, 'secondary'), { color: theme.color['text.primary'] }]}
            >
              {preview?.path}
            </Text>
            {preview && (
              <Text
                style={[
                  textStyle(theme, 'caption', 'regular'),
                  { color: theme.color['text.muted'] },
                ]}
              >
                {formatBytes(preview.size)}
              </Text>
            )}
          </View>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t('mobile.common.close')}
            onPress={onClose}
            style={[styles.iconBtn, { width: theme.size.touch, height: theme.size.touch }]}
          >
            <X size={20} color={theme.color['text.secondary']} />
          </Pressable>
        </View>
      }
    >
      <ScrollView style={styles.flex1} contentContainerStyle={{ padding: theme.space['4'] }}>
        {isMarkdown && preview ? (
          <Markdown>{preview.content}</Markdown>
        ) : (
          <ScrollView horizontal nestedScrollEnabled showsHorizontalScrollIndicator>
            <Text
              selectable
              style={[monoStyle(theme, 'caption'), { color: theme.color['text.primary'] }]}
            >
              {preview?.content ?? ''}
            </Text>
          </ScrollView>
        )}
        {preview?.truncated && (
          <Text
            style={[
              textStyle(theme, 'caption', 'regular'),
              { color: theme.color['text.muted'], marginTop: theme.space['3'] },
            ]}
          >
            {t('task.filesTruncated')}
          </Text>
        )}
      </ScrollView>
    </FullscreenModal>
  );
}

const COMPACT_BTN = 44;

function TaskComposer({
  task,
  onCycleThread,
  onSent,
}: {
  task: Task;
  onCycleThread: (delta: 1 | -1) => void;
  onSent?: (sent: { text: string; startedTurn: boolean }) => void;
}) {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const keyboardVisible = useKeyboardVisible();
  const { client, state } = useQuokka();
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | undefined>();

  const over = ended(task);
  const blocked = over && task.canRunAgain === false;
  const offline = state.connection !== 'live';
  const imageDraft = useMobileImageDraft({
    client,
    offline,
    disabled: sending || blocked,
  });
  const hasDraft = text.trim().length > 0 || imageDraft.images.length > 0;
  const canAddMore = !sending && !offline && !blocked && imageDraft.canAddMore;

  const send = async (mode: 'queue' | 'interrupt') => {
    const value = text.trim();
    const currentImages = imageDraft.images;
    if (
      sending ||
      imageDraft.uploading ||
      !client ||
      (!value && currentImages.length === 0) ||
      blocked ||
      offline
    ) {
      return;
    }
    setSending(true);
    setError(undefined);
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
    try {
      let attachmentIds: string[] = [];
      if (currentImages.length > 0) {
        const uploaded = await imageDraft.prepareAndUploadAll();
        if (!uploaded.ok) return;
        attachmentIds = uploaded.items
          .map((item) => item.attachment?.id)
          .filter((id): id is string => typeof id === 'string');
      }
      const result = await client.instructTask(task.id, value || undefined, {
        mode,
        ...(attachmentIds.length > 0 ? { attachmentIds } : {}),
      });
      if (result.ok) {
        setText('');
        imageDraft.clearImages();
        const fallbackText =
          value || `[${t('assistant.imageCount', { count: attachmentIds.length })}]`;
        onSent?.({ text: fallbackText, startedTurn: over });
      } else {
        setError(result.status === 0 ? t('task.instruct.offline') : result.message);
      }
    } finally {
      setSending(false);
    }
  };

  if (blocked) {
    return (
      <PullUpBar onHorizontalSwipe={onCycleThread}>
        <View
          style={{
            paddingHorizontal: theme.space['4'],
            paddingTop: theme.space['2'],
            paddingBottom: bottomBarPadding(insets.bottom),
            backgroundColor: theme.color['surface.grouped'],
            borderTopWidth: StyleSheet.hairlineWidth,
            borderTopColor: theme.color.line,
            flexDirection: 'row',
            alignItems: 'center',
            gap: theme.space['2'],
          }}
        >
          <NavOrb />
          <View
            style={[
              styles.flex1,
              {
                backgroundColor: theme.color['surface.card'],
                borderRadius: theme.radius.card,
                paddingHorizontal: theme.space['3'],
                paddingVertical: theme.space['3'],
              },
            ]}
          >
            <Text
              style={[
                textStyle(theme, 'secondary', 'regular'),
                { color: theme.color['text.muted'] },
              ]}
            >
              {t(
                task.workspaceState === 'cleaned'
                  ? 'task.cleanedCannotRunAgain'
                  : 'task.cannotRunAgain',
              )}
            </Text>
          </View>
        </View>
      </PullUpBar>
    );
  }

  const sendDisabled = sending || imageDraft.uploading || offline || !hasDraft;
  const composerFeedback = error ?? imageDraft.error;
  const hasImages = imageDraft.images.length > 0;

  return (
    <>
      <PullUpBar swipeEnabled={!keyboardVisible && !hasDraft} onHorizontalSwipe={onCycleThread}>
        <View
          style={{
            paddingHorizontal: theme.space['4'],
            paddingTop: theme.space['2'],
            paddingBottom: keyboardVisible ? theme.space['2'] : bottomBarPadding(insets.bottom),
            gap: theme.space['2'],
            backgroundColor: theme.color['surface.grouped'],
            borderTopWidth: StyleSheet.hairlineWidth,
            borderTopColor: theme.color.line,
          }}
        >
          <ComposerAttachmentFeedback
            error={composerFeedback}
            permissionDenied={imageDraft.permissionDenied}
            hasFailedImages={imageDraft.hasFailedImages}
            disabled={sending || imageDraft.uploading}
            onOpenSettings={imageDraft.openSystemSettings}
            onRetryAll={() => void imageDraft.prepareAndUploadAll()}
          />
          <View style={[styles.composerRow, { gap: theme.space['2'] }]}>
            <View
              style={[
                styles.flex1,
                {
                  minHeight: 52,
                  backgroundColor: theme.color['surface.card'],
                  borderRadius: hasImages ? theme.radius.sheet : theme.radius.full,
                  padding: theme.space['1'],
                },
              ]}
            >
              <ComposerAttachmentStrip
                images={imageDraft.images}
                disabled={sending || imageDraft.uploading}
                onPreview={imageDraft.setPreviewSrc}
                onRemove={imageDraft.removeImage}
                onRetry={(key) => void imageDraft.retryImage(key)}
              />
              <View style={[styles.composerRow, { gap: theme.space['1'] }]}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={t('assistant.addImage')}
                  disabled={!canAddMore}
                  onPress={imageDraft.openPicker}
                  style={[
                    styles.iconBtn,
                    {
                      width: COMPACT_BTN,
                      height: COMPACT_BTN,
                      borderRadius: theme.radius.full,
                      opacity: canAddMore ? 1 : 0.4,
                    },
                  ]}
                >
                  <ImageSquare size={20} color={theme.color['text.secondary']} />
                </Pressable>
                <TextInput
                  value={text}
                  onChangeText={setText}
                  editable={!sending && !offline}
                  multiline
                  maxLength={4000}
                  placeholder={composerPlaceholder(task, { phone: true })}
                  placeholderTextColor={theme.color['text.muted']}
                  style={[
                    textStyle(theme, 'body', 'regular'),
                    styles.flex1,
                    {
                      minHeight: COMPACT_BTN,
                      maxHeight: 140,
                      color: theme.color['text.primary'],
                      paddingHorizontal: theme.space['1'],
                      paddingVertical: theme.space['2'],
                    },
                  ]}
                />
                {!over && hasDraft && (
                  <Pressable
                    accessibilityRole="button"
                    disabled={sending || imageDraft.uploading || offline}
                    onPress={() => void send('interrupt')}
                    style={({ pressed }) => ({
                      minHeight: COMPACT_BTN,
                      paddingHorizontal: theme.space['2'],
                      borderRadius: theme.radius.full,
                      justifyContent: 'center',
                      backgroundColor: pressed
                        ? theme.color['status.needsYou.soft']
                        : 'transparent',
                      opacity: sending || imageDraft.uploading || offline ? 0.45 : 1,
                    })}
                  >
                    <Text
                      style={[
                        textStyle(theme, 'caption', 'medium'),
                        { color: theme.color['status.needsYou'] },
                      ]}
                    >
                      {t(
                        task.status === 'waiting'
                          ? 'task.composerWithdrawAndRun'
                          : 'task.composerInterrupt',
                      )}
                    </Text>
                  </Pressable>
                )}
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={
                    sending || imageDraft.uploading
                      ? t('mobile.image.sending')
                      : t('task.composerSend')
                  }
                  disabled={sendDisabled}
                  onPress={() => void send('queue')}
                  style={[
                    styles.iconBtn,
                    {
                      width: COMPACT_BTN,
                      height: COMPACT_BTN,
                      borderRadius: theme.radius.full,
                      backgroundColor: sendDisabled
                        ? theme.color['surface.sunken']
                        : theme.color.accent,
                    },
                  ]}
                >
                  {sending || imageDraft.uploading ? (
                    <WorkingRing size={14} borderWidth={2} color={theme.color.accent} />
                  ) : (
                    <PaperPlaneTilt
                      size={18}
                      weight="fill"
                      color={sendDisabled ? theme.color['text.muted'] : theme.color['accent.on']}
                    />
                  )}
                </Pressable>
              </View>
            </View>
          </View>
        </View>
      </PullUpBar>
      <ComposerAttachmentModals
        pickerOpen={imageDraft.pickerOpen}
        onClosePicker={() => imageDraft.setPickerOpen(false)}
        onPickLibrary={() => void imageDraft.pickFromLibrary()}
        onTakePhoto={() => void imageDraft.takePhoto()}
        previewSrc={imageDraft.previewSrc}
        onClosePreview={() => imageDraft.setPreviewSrc(undefined)}
      />
    </>
  );
}

export default function TaskDetailScreen() {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const params = useLocalSearchParams<{ id?: string; from?: string }>();
  const id = typeof params.id === 'string' ? params.id : '';
  const from = typeof params.from === 'string' ? params.from : undefined;

  const now = useNow(15_000);
  const { client, state, reconnect, setAssistantPrefill } = useQuokka();
  const { setActiveTaskId, requestHomePage } = useMobileNav();
  const task = state.tasks.find((item) => item.id === id);

  const stopSettle = useSettle();
  const cleanSettle = useSettle();
  const actionSettle = useSettle();

  useEffect(() => {
    setActiveTaskId(id || undefined);
    return () => setActiveTaskId(undefined);
  }, [id, setActiveTaskId]);
  const settled = useSettledCards(state, (a) => a.taskId === id);

  const [fetchedSteps, setFetchedSteps] = useState<TaskStep[] | undefined>();
  const [turns, setTurns] = useState<TaskTurn[] | undefined>();
  const [diff, setDiff] = useState<TaskDiff | undefined>();
  const [files, setFiles] = useState<TaskFile[] | undefined>();
  const [autoAuditCounts, setAutoAuditCounts] = useState<TaskAutoAllowedCounts | undefined>();
  const [startupAudit, setStartupAudit] = useState<AuditEntry | undefined>();
  const [confirmStop, setConfirmStop] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [confirmClean, setConfirmClean] = useState(false);
  const [limitOpen, setLimitOpen] = useState(false);
  const [rawLogOpen, setRawLogOpen] = useState(false);
  const [actionBusy, setActionBusy] = useState<string | undefined>();
  const [actionError, setActionError] = useState<string | undefined>();
  const scrollRef = useRef<ComponentRef<typeof ScrollView>>(null);
  const scrollCtrlRef = useRef(createChatScrollController({ initialPinned: false }));
  const [showScrollBtn, setShowScrollBtn] = useState(false);
  const scrollRafRef = useRef<number | undefined>(undefined);
  const scrollTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const cancelPendingScroll = useCallback(() => {
    if (scrollRafRef.current !== undefined) {
      cancelAnimationFrame(scrollRafRef.current);
      scrollRafRef.current = undefined;
    }
    if (scrollTimerRef.current !== undefined) {
      clearTimeout(scrollTimerRef.current);
      scrollTimerRef.current = undefined;
    }
  }, []);

  const reducedMotion = usePrefersReducedMotion();
  const applyScrollDirective = useCallback(
    (directive: ScrollDirective, settle = false) => {
      setShowScrollBtn(directive.showScrollBtn);
      const target = directive.scrollTo;
      if (!target) return;
      cancelPendingScroll();
      const animated = shouldAnimateScroll(target.animated, reducedMotion);
      const perform = () => {
        if (target.toEnd) scrollRef.current?.scrollToEnd({ animated });
        else scrollRef.current?.scrollTo({ y: target.y, animated });
      };
      perform();
      scrollRafRef.current = requestAnimationFrame(() => {
        scrollRafRef.current = undefined;
        if (!scrollCtrlRef.current.isDragging()) perform();
      });
      if (settle) {
        scrollTimerRef.current = setTimeout(() => {
          scrollTimerRef.current = undefined;
          if (!scrollCtrlRef.current.isDragging()) perform();
        }, 80);
      }
    },
    [cancelPendingScroll, reducedMotion],
  );

  useEffect(() => {
    const showEvent = Platform.OS === 'ios' ? 'keyboardWillShow' : 'keyboardDidShow';
    const sub = Keyboard.addListener(showEvent, () => {
      applyScrollDirective(scrollCtrlRef.current.onKeyboardShow(Date.now()), true);
    });
    return () => {
      sub.remove();
      cancelPendingScroll();
    };
  }, [applyScrollDirective, cancelPendingScroll]);

  const taskStatus = task?.status;
  const taskTurnCount = task?.turnCount ?? 0;
  const taskSummary = task?.summary;
  const taskUpdatedAt = task?.updatedAt;
  const taskWs = task?.workspaceState;
  const hasRepo = Boolean(task?.branch || task?.repository || task?.repositories?.length);
  const detailsSeqRef = useRef(0);

  const loadDetails = useCallback(() => {
    if (!client || !id) return;
    const seq = ++detailsSeqRef.current;
    void client.taskSteps(id).then((res) => {
      if (detailsSeqRef.current === seq && res.ok) setFetchedSteps(res.value);
    });
    void client.taskTurns(id).then((res) => {
      if (detailsSeqRef.current === seq && res.ok) setTurns(res.value);
    });
    if (hasRepo && taskWs !== 'cleaned') {
      void client.taskDiff(id).then((res) => {
        if (detailsSeqRef.current === seq && res.ok) setDiff(res.value);
      });
    } else {
      setDiff(undefined);
    }
    if (!hasRepo && taskWs !== 'cleaned') {
      void client.taskFiles(id).then((res) => {
        if (detailsSeqRef.current === seq && res.ok) setFiles(res.value);
      });
    } else {
      setFiles(undefined);
    }
    void client.auditPage({ taskId: id, limit: 30 }).then((res) => {
      if (detailsSeqRef.current === seq && res.ok) {
        setStartupAudit(findTaskStartupAudit(res.value.entries));
      }
    });
    if (taskStatus === 'done') {
      // Counted on the daemon over the task's whole record, split by where steps landed (#203).
      void fetchTaskAutoAllowedCounts((q) => client.auditPage(q), id).then((res) => {
        if (detailsSeqRef.current === seq && res.ok) setAutoAuditCounts(res.value);
      });
    } else {
      setAutoAuditCounts(undefined);
    }
  }, [client, id, hasRepo, taskWs, taskStatus]);

  useEffect(() => {
    loadDetails();
  }, [loadDetails, taskStatus, taskTurnCount, taskSummary, taskUpdatedAt]);

  useEffect(() => {
    detailsSeqRef.current += 1;
    setFetchedSteps(undefined);
    setTurns(undefined);
    setDiff(undefined);
    setFiles(undefined);
    setAutoAuditCounts(undefined);
    setStartupAudit(undefined);
    setConfirmStop(false);
    setConfirmClean(false);
    setLimitOpen(false);
    setRawLogOpen(false);
    setActionError(undefined);
    cancelPendingScroll();
    scrollCtrlRef.current = createChatScrollController({ initialPinned: false });
    setShowScrollBtn(false);
  }, [id, cancelPendingScroll]);

  const liveSteps = state.liveSteps?.[id];
  const steps = useMemo(() => mergeTaskSteps(fetchedSteps, liveSteps), [fetchedSteps, liveSteps]);
  const cards = useMemo(
    () => Object.values(state.approvals).filter((a) => a.taskId === id),
    [state.approvals, id],
  );
  const watchdogAlert = useMemo(
    () => selectTaskWatchdogAlert(task, state.items),
    [task, state.items],
  );
  const effectiveDiff = useMemo<TaskDiff | undefined>(() => {
    if (diff && (diff.patch.trim() || diff.stat.trim())) return diff;
    const statPreview = cards.find((a) => parseDiffStatFiles(a.preview).files.length > 0)?.preview;
    if (statPreview) {
      return { stat: statPreview, patch: '' };
    }
    return undefined;
  }, [diff, cards]);
  const parsedDiff = useMemo(() => {
    if (!effectiveDiff) return undefined;
    const fromPatch = parseDiffFiles(effectiveDiff);
    if (fromPatch.files.length > 0) return fromPatch;
    const fromStat = parseDiffStatFiles(effectiveDiff.stat);
    return fromStat.files.length > 0 ? fromStat : undefined;
  }, [effectiveDiff]);

  const toolDoneCount = useMemo(
    () => (steps ?? []).filter((s) => s.kind === 'tool' && s.status === 'done').length,
    [steps],
  );

  useEffect(() => {
    if (
      !client ||
      !id ||
      !hasRepo ||
      taskWs === 'cleaned' ||
      taskStatus !== 'running' ||
      toolDoneCount === 0
    ) {
      return;
    }
    let current = true;
    const timer = setTimeout(() => {
      void client.taskDiff(id).then((res) => {
        if (current && res.ok) setDiff(res.value);
      });
    }, 1200);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [client, id, hasRepo, taskWs, taskStatus, toolDoneCount]);

  const backLabel =
    from === 'today'
      ? t('nav.today')
      : from === 'needs-you'
        ? t('nav.needsYou')
        : from === 'chat' || from === 'assistant'
          ? t('nav.chat')
          : from === 'routines'
            ? t('nav.routines')
            : from === 'settings'
              ? t('nav.settings')
              : t('nav.tasks');

  const handleBack = () => {
    if (router.canGoBack()) {
      router.back();
      return;
    }
    if (from === 'needs-you') {
      router.replace('/needs-you');
      return;
    }
    if (from === 'chat' || from === 'assistant') {
      router.replace('/chat');
      return;
    }
    if (from === 'routines') {
      router.replace('/routines');
      return;
    }
    if (from === 'settings') {
      router.replace('/settings');
      return;
    }
    requestHomePage(from === 'today' ? 'today' : 'tasks');
    router.replace('/');
  };

  const cycleThread = useCallback(
    (delta: 1 | -1) => {
      if (!task) return;
      const nextId = cycleThreadTarget(task.id, state.tasks, delta);
      if (nextId === null) {
        router.navigate('/chat');
      } else if (nextId !== task.id) {
        router.replace({ pathname: '/tasks/[id]', params: { id: nextId, from: 'tasks' } });
      }
    },
    [task, state.tasks, router],
  );

  const showAsk = canAskAssistant(state.assistant);
  const offline = state.connection !== 'live';
  const over = task ? ended(task) : false;
  const openDecision = useCallback(
    (approvalId: string) => {
      router.push({ pathname: '/decision/[id]', params: { id: approvalId } });
    },
    [router],
  );
  const githubRepo = task && isGithubRepo(task.repository) ? task.repository : undefined;
  const toolSteps = useMemo(() => filterToolSteps(steps ?? []), [steps]);
  const failedStep = steps?.findLast((s) => s.status === 'failed' && s.detail);
  const researchData = useMemo(() => (task ? extractResearchData(task) : undefined), [task]);
  const originChatMsg = useMemo(
    () => (task ? taskOriginMessage(task, state.assistant?.messages) : undefined),
    [state.assistant, task],
  );
  const otherWorker = useMemo(() => {
    if (!task) return undefined;
    return (state.settings?.workers.runtimes ?? []).find(
      (w) => !w.unavailable && w.name !== task.runtime,
    )?.name;
  }, [state.settings, task]);

  const runAction = async (
    key: string,
    call: () => Promise<
      { ok: true; value: unknown } | { ok: false; status: number; message?: string }
    >,
  ) => {
    setActionBusy(key);
    setActionError(undefined);
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
    const res = await call();
    setActionBusy(undefined);
    if (!res.ok) setActionError(res.status === 0 ? t('task.instruct.offline') : res.message);
    return res.ok;
  };

  const turnView = useMemo(
    () => (task ? taskTurnView(task, turns, steps) : undefined),
    [task, turns, steps],
  );
  const turnEntries = turnView?.turnEntries ?? [];
  const isMultiTurn = turnView?.isMultiTurn ?? false;
  const activeStepLabel = turnView?.activeStepLabel;
  const canCleanWorkspace =
    Boolean(task) &&
    over &&
    (task!.workspaceState === 'active' ||
      task!.workspaceState === 'kept-unpushed' ||
      task!.workspaceState === 'kept-dirty');
  const isStandaloneDirty = Boolean(
    task &&
    !task.branch &&
    !task.repository &&
    !task.repositories?.length &&
    task.workspaceState === 'kept-dirty',
  );
  const limitNote = task ? runtimeLimitNote(task) : undefined;
  const showWorkspaceRow = task
    ? shouldShowWorkspaceRow(task, {
        hasChanges: Boolean(parsedDiff && parsedDiff.files.length > 0),
        hasFiles: Boolean(files && files.length > 0),
      })
    : false;

  const statusLabel = task
    ? task.status === 'done'
      ? t('task.p4.statusDone')
      : task.status === 'failed'
        ? t('task.p4.statusFailed')
        : task.status === 'stopped'
          ? t('task.p4.statusStopped')
          : t(`task.status.${task.status}`)
    : '';
  const statusColor = !task
    ? theme.color['text.secondary']
    : task.status === 'waiting'
      ? theme.color['status.needsYou']
      : task.status === 'running'
        ? theme.color.accent
        : task.status === 'done'
          ? theme.color['status.done']
          : task.status === 'failed'
            ? theme.color['status.failed']
            : theme.color['text.secondary'];

  const handleStopConfirm = () => {
    if (!client || !task) return;
    setStopping(true);
    void client.stopTask(task.id).then((res) => {
      setStopping(false);
      setConfirmStop(false);
      if (!res.ok) setActionError(res.status === 0 ? t('task.instruct.offline') : res.message);
    });
  };

  const handleCleanConfirm = () => {
    if (!client || !task) return;
    void runAction('clean', () => client.cleanTaskWorkspace(task.id)).then((ok) => {
      if (ok) setConfirmClean(false);
    });
  };

  const runtimeLabel = task
    ? [task.runtime, task.model, task.thinking ? formatThinking(task.thinking) : undefined]
        .filter(Boolean)
        .join(' · ')
    : '';
  const showLiveResearchFindings = Boolean(
    task &&
    researchData?.findings?.length &&
    (task.status === 'running' || task.status === 'queued' || task.status === 'stopped'),
  );
  // On narrow phone screens, fold the initial goal quietly above Turn 1 (DESIGN 4) so live
  // progress is visible above the fold immediately.
  const expandInitialGoal = false;

  return (
    <>
      <Stack.Screen
        options={{
          headerShown: true,
          title: '',
          headerStyle: { backgroundColor: theme.color['surface.grouped'] },
          headerShadowVisible: false,
          headerLeft: () => (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t('nav.backTo', { place: backLabel })}
              onPress={handleBack}
              style={[styles.inlineRow, { minHeight: theme.size.touch, gap: theme.space['1'] }]}
            >
              <CaretLeft size={20} color={theme.color['text.primary']} />
              <Text
                style={[textStyle(theme, 'body', 'medium'), { color: theme.color['text.primary'] }]}
              >
                {backLabel}
              </Text>
            </Pressable>
          ),
          // Rule 4.4.3: Stop sits LEFT of Ask Assistant so Ask Assistant never shifts under pointer.
          headerRight: () => (
            <View style={[styles.inlineRow, { gap: theme.space['1'] }]}>
              {task &&
                !over &&
                !isPendingNextTask(task) &&
                (confirmStop ? (
                  <View style={[styles.inlineRow, { gap: theme.space['1'] }]}>
                    <Pressable
                      accessibilityRole="button"
                      disabled={stopping || offline}
                      onPress={stopSettle.guard(handleStopConfirm, { moves: true })}
                      style={{
                        minHeight: theme.size.touch,
                        paddingHorizontal: theme.space['3'],
                        justifyContent: 'center',
                        borderRadius: theme.radius.full,
                        borderWidth: StyleSheet.hairlineWidth,
                        borderColor: theme.color['status.failed'],
                        opacity: stopping || offline ? 0.5 : 1,
                      }}
                    >
                      <Text
                        style={[
                          textStyle(theme, 'caption', 'medium'),
                          { color: theme.color['status.failed'] },
                        ]}
                      >
                        {t(stopping ? 'task.stopping' : 'task.stopConfirm')}
                      </Text>
                    </Pressable>
                    <Pressable
                      accessibilityRole="button"
                      disabled={stopping}
                      onPress={stopSettle.guard(() => setConfirmStop(false), { moves: true })}
                      style={{
                        minHeight: theme.size.touch,
                        paddingHorizontal: theme.space['2'],
                        justifyContent: 'center',
                      }}
                    >
                      <Text
                        style={[
                          textStyle(theme, 'caption', 'regular'),
                          { color: theme.color['text.secondary'] },
                        ]}
                      >
                        {t('common.cancel')}
                      </Text>
                    </Pressable>
                  </View>
                ) : (
                  <Pressable
                    accessibilityRole="button"
                    disabled={offline}
                    onPress={stopSettle.guard(() => setConfirmStop(true), { moves: true })}
                    style={{
                      minHeight: theme.size.touch,
                      paddingHorizontal: theme.space['3'],
                      justifyContent: 'center',
                      opacity: offline ? 0.5 : 1,
                    }}
                  >
                    <Text
                      style={[
                        textStyle(theme, 'secondary', 'medium'),
                        { color: theme.color['text.secondary'] },
                      ]}
                    >
                      {t('task.stop')}
                    </Text>
                  </Pressable>
                ))}
            </View>
          ),
        }}
      />

      <KeyboardContainer style={{ backgroundColor: theme.color['surface.grouped'] }}>
        <ScrollView
          ref={scrollRef}
          style={styles.flex1}
          contentContainerStyle={{
            paddingHorizontal: theme.space['4'],
            paddingTop: theme.space['2'],
            paddingBottom: theme.space['6'] + (task ? 0 : insets.bottom),
            gap: theme.space['4'],
          }}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode={KEYBOARD_DISMISS_MODE}
          onContentSizeChange={(_w, h) => {
            applyScrollDirective(scrollCtrlRef.current.onContentSizeChange(h, Date.now()));
          }}
          onLayout={(ev) => {
            applyScrollDirective(
              scrollCtrlRef.current.onViewportLayout(ev.nativeEvent.layout.height, Date.now()),
            );
          }}
          onScrollBeginDrag={() => {
            cancelPendingScroll();
            scrollCtrlRef.current.onScrollBeginDrag();
          }}
          onScrollEndDrag={(ev) => {
            const { contentOffset, contentSize, layoutMeasurement } = ev.nativeEvent;
            const d = scrollCtrlRef.current.onScrollSettle({
              y: contentOffset.y,
              contentHeight: contentSize.height,
              viewportHeight: layoutMeasurement.height,
            });
            setShowScrollBtn(d.showScrollBtn);
          }}
          onMomentumScrollEnd={(ev) => {
            const { contentOffset, contentSize, layoutMeasurement } = ev.nativeEvent;
            const d = scrollCtrlRef.current.onScrollSettle({
              y: contentOffset.y,
              contentHeight: contentSize.height,
              viewportHeight: layoutMeasurement.height,
            });
            setShowScrollBtn(d.showScrollBtn);
          }}
          onScroll={(ev) => {
            const { contentOffset, contentSize, layoutMeasurement } = ev.nativeEvent;
            applyScrollDirective(
              scrollCtrlRef.current.onScroll(
                {
                  y: contentOffset.y,
                  contentHeight: contentSize.height,
                  viewportHeight: layoutMeasurement.height,
                },
                Date.now(),
              ),
            );
          }}
          scrollEventThrottle={16}
          refreshControl={
            <RefreshControl
              refreshing={state.connection === 'connecting' && Boolean(task)}
              onRefresh={() => {
                reconnect();
                loadDetails();
              }}
              tintColor={theme.color.accent}
            />
          }
        >
          {state.connection === 'reconnecting' && <OfflineBanner message={t('tasks.offline')} />}

          {!task ? (
            state.items === undefined ? (
              <SkeletonRows count={2} />
            ) : (
              <Card style={{ borderWidth: 0 }}>
                <EmptyState icon={MagnifyingGlassMinus} title={t('task.missing')} />
              </Card>
            )
          ) : (
            <>
              {/* 1. Title + decluttered primary/secondary meta + preserved origin links */}
              <View style={{ paddingHorizontal: theme.space['1'], gap: theme.space['1'] }}>
                <Text
                  style={[
                    textStyle(theme, 'display', 'semibold'),
                    { color: theme.color['text.primary'] },
                  ]}
                >
                  {task.title}
                </Text>
                <View
                  style={[styles.chipWrap, { gap: theme.space['2'], marginTop: theme.space['1'] }]}
                >
                  <View style={[styles.inlineRow, { gap: theme.space['2'] }]}>
                    <StatusMark status={task.status} />
                    <Text style={[textStyle(theme, 'secondary', 'medium'), { color: statusColor }]}>
                      {statusLabel}
                    </Text>
                  </View>
                  <Text
                    style={[
                      textStyle(theme, 'secondary', 'regular'),
                      { color: theme.color['text.secondary'] },
                    ]}
                  >
                    {`· ${formatHeaderTime(task, steps, now)}`}
                  </Text>
                  {githubRepo ? (
                    <Pressable
                      accessibilityRole="link"
                      onPress={() => void Linking.openURL(`https://github.com/${githubRepo}`)}
                    >
                      <Text style={[monoStyle(theme, 'secondary'), { color: theme.color.accent }]}>
                        {`· ${githubRepo}`}
                      </Text>
                    </Pressable>
                  ) : task.repository ? (
                    <Text
                      style={[
                        monoStyle(theme, 'secondary'),
                        { color: theme.color['text.secondary'] },
                      ]}
                    >
                      {`· ${task.repository}`}
                    </Text>
                  ) : task.repositories?.length ? (
                    <Text
                      style={[
                        textStyle(theme, 'secondary', 'regular'),
                        { color: theme.color['text.secondary'] },
                      ]}
                    >
                      {`· ${
                        task.project
                          ? t('task.repos.whereProject', {
                              project: task.project,
                              count: task.repositories.length,
                            })
                          : t('task.repos.where', { count: task.repositories.length })
                      }`}
                    </Text>
                  ) : (
                    <Text
                      style={[
                        textStyle(theme, 'secondary', 'regular'),
                        { color: theme.color['text.secondary'] },
                      ]}
                    >
                      {`· ${t('task.standaloneWorkspace')}`}
                    </Text>
                  )}
                </View>

                {task.origin?.kind === 'assistant' && (
                  <Pressable
                    accessibilityRole="link"
                    onPress={() => router.push('/chat')}
                    style={[
                      styles.inlineRow,
                      {
                        minHeight: theme.size.touch,
                        gap: theme.space['1'],
                        alignSelf: 'flex-start',
                      },
                    ]}
                  >
                    <Text
                      style={[
                        textStyle(theme, 'secondary', 'medium'),
                        { color: theme.color.accent },
                      ]}
                    >
                      {originChatMsg
                        ? t('task.p4.originFromChat', { time: clockTime(originChatMsg.at) })
                        : t('task.p4.originFromChatBare')}
                    </Text>
                    <CaretRight size={16} color={theme.color.accent} />
                  </Pressable>
                )}

                {task.origin && task.origin.kind !== 'assistant' && task.origin.url && (
                  <Pressable
                    accessibilityRole="link"
                    onPress={() => void Linking.openURL(task.origin!.url!)}
                    style={[
                      styles.inlineRow,
                      {
                        minHeight: theme.size.touch,
                        gap: theme.space['1'],
                        alignSelf: 'flex-start',
                      },
                    ]}
                  >
                    <Text
                      numberOfLines={1}
                      style={[
                        textStyle(theme, 'secondary', 'medium'),
                        { color: theme.color.accent },
                      ]}
                    >
                      {task.origin.label}
                    </Text>
                    <ArrowSquareOut size={16} color={theme.color.accent} />
                  </Pressable>
                )}
              </View>

              {/* 2. Top Action Zone: Watchdog -> Pending Approvals -> Settled -> Recovery */}
              {watchdogAlert && <WatchdogBanner alert={watchdogAlert} />}

              {cards.length > 0 && (
                <View style={{ gap: theme.space['3'] }}>
                  {cards.map((approval) => (
                    <PhoneApprovalSummaryCard
                      key={approval.id}
                      approval={approval}
                      onOpenDecision={openDecision}
                    />
                  ))}
                </View>
              )}

              {settled.length > 0 && (
                <View style={{ gap: theme.space['3'] }}>
                  {settled.map((approval) => (
                    <SettledCard key={approval.id} approval={approval} />
                  ))}
                </View>
              )}

              <MobileTaskNextCard
                task={task}
                offline={offline}
                onAssistantHandoff={() => router.push('/assistant')}
              />

              {task.status === 'failed' && (
                <View style={{ gap: theme.space['2'] }}>
                  <SectionLabel text={t('task.p4.failedTitle')} />
                  <Card
                    style={{ borderWidth: 0, padding: theme.space['4'], gap: theme.space['3'] }}
                  >
                    <CollapsibleText
                      text={task.error ?? t('task.failed')}
                      maxLines={6}
                      maxChars={320}
                      selectable
                      style={[
                        textStyle(theme, 'body', 'regular'),
                        { color: theme.color['text.primary'] },
                      ]}
                    />
                    {(!parsedDiff || parsedDiff.files.length === 0) &&
                      task.pushState !== 'pushed' && (
                        <Text
                          style={[
                            textStyle(theme, 'secondary', 'regular'),
                            { color: theme.color['text.secondary'] },
                          ]}
                        >
                          {t('task.p4.failedNoChanges')}
                        </Text>
                      )}
                    {!offline &&
                      ((task.canRunAgain !== false && Boolean(client)) ||
                        (Boolean(otherWorker && showAsk) &&
                          (task.canRunAgain !== false || task.workspaceState === 'cleaned')) ||
                        Boolean(failedStep?.detail)) && (
                        <View style={[styles.chipWrap, { gap: theme.space['2'] }]}>
                          {task.canRunAgain !== false && client && (
                            <Button
                              variant="primary"
                              disabled={actionBusy !== undefined}
                              onPress={actionSettle.guard(
                                () =>
                                  void runAction('retry', () =>
                                    client.instructTask(
                                      task.id,
                                      undefined,
                                      task.sessionResumeFailed ? { freshSession: true } : undefined,
                                    ),
                                  ),
                                { moves: true },
                              )}
                            >
                              {t(
                                task.sessionResumeFailed
                                  ? 'task.p4.continueFreshSession'
                                  : 'task.p4.retry',
                              )}
                            </Button>
                          )}
                          {otherWorker &&
                            showAsk &&
                            (task.canRunAgain !== false || task.workspaceState === 'cleaned') && (
                              <Button
                                variant="secondary"
                                disabled={actionBusy !== undefined}
                                onPress={actionSettle.guard(() => {
                                  setAssistantPrefill(
                                    t('task.p4.tryOtherWorkerPrompt', {
                                      title: task.title,
                                      from: task.runtime,
                                      to: otherWorker,
                                      goal: task.goal,
                                    }),
                                    { kind: 'task', id: task.id, title: task.title },
                                  );
                                  router.push('/chat');
                                })}
                              >
                                {t('task.p4.tryOtherWorker', { runtime: otherWorker })}
                              </Button>
                            )}
                          {failedStep?.detail && (
                            <Button variant="ghost" onPress={() => setRawLogOpen((v) => !v)}>
                              {t(rawLogOpen ? 'task.p4.hideRawLog' : 'task.p4.viewRawLog')}
                            </Button>
                          )}
                        </View>
                      )}
                    {rawLogOpen && failedStep?.detail && (
                      <ScrollView
                        nestedScrollEnabled
                        style={{
                          maxHeight: 240,
                          backgroundColor: theme.color['surface.sunken'],
                          borderRadius: theme.radius.mark,
                        }}
                      >
                        <ScrollView
                          horizontal
                          nestedScrollEnabled
                          showsHorizontalScrollIndicator
                          contentContainerStyle={{ padding: theme.space['3'] }}
                        >
                          <Text
                            selectable
                            style={[
                              monoStyle(theme, 'caption'),
                              { color: theme.color['text.secondary'] },
                            ]}
                          >
                            {failedStep.detail}
                          </Text>
                        </ScrollView>
                      </ScrollView>
                    )}
                  </Card>
                </View>
              )}

              {task.status === 'stopped' && (
                <View style={{ gap: theme.space['2'] }}>
                  <SectionLabel text={t('task.p4.stoppedTitle')} />
                  <Card
                    style={{ borderWidth: 0, padding: theme.space['4'], gap: theme.space['3'] }}
                  >
                    <CollapsibleText
                      text={
                        task.summary && task.summary !== t('task.stopped')
                          ? task.summary
                          : toolSteps.length > 0
                            ? t('task.p4.stoppedAfterSteps', { count: toolSteps.length })
                            : t('task.stopped')
                      }
                      maxLines={6}
                      maxChars={320}
                      selectable
                      style={[
                        textStyle(theme, 'body', 'regular'),
                        { color: theme.color['text.primary'] },
                      ]}
                    />
                    {(Boolean(task.canResume) || canCleanWorkspace) && (
                      <View style={{ gap: theme.space['2'] }}>
                        {Boolean(task.canResume) && !confirmClean && !offline && client && (
                          <View style={styles.selfStart}>
                            <Button
                              variant="secondary"
                              disabled={actionBusy !== undefined}
                              onPress={cleanSettle.guard(
                                () => void runAction('resume', () => client.resumeTask(task.id)),
                                { moves: true },
                              )}
                            >
                              {t('task.p4.resumeTask')}
                            </Button>
                          </View>
                        )}
                        {canCleanWorkspace && (
                          <InlineCleanupBlock
                            standaloneDirty={isStandaloneDirty}
                            confirming={confirmClean}
                            busy={actionBusy === 'clean'}
                            disabled={actionBusy !== undefined || offline}
                            settle={cleanSettle}
                            onAsk={() => setConfirmClean(true)}
                            onCancel={() => setConfirmClean(false)}
                            onConfirm={handleCleanConfirm}
                          />
                        )}
                      </View>
                    )}
                  </Card>
                </View>
              )}

              <Alert message={actionError} />

              {/* 3. Unified Chronological Timeline: Initial Goal -> Turns -> Queued */}
              <InitialGoalCard
                task={task}
                expandedByDefault={expandInitialGoal}
                resetKey={task.id}
              />

              <View style={{ gap: theme.space['4'] }}>
                {turnEntries.map((entry) => {
                  const { turn, toolSteps: turnToolSteps, isLatest, isInFlight, isWaiting } = entry;
                  const isFirstTurn = turn.num === 1;
                  const showTurnPlan =
                    isLatest &&
                    Boolean(researchData?.plan && researchData.plan.length > 0) &&
                    (isInFlight || task.status === 'stopped');
                  const waitingStep =
                    isWaiting && cards[0]
                      ? { title: cards[0].what, subtitle: t('task.p4.waitingPushStep') }
                      : undefined;
                  const turnStepsCollapsed =
                    !isInFlight && !(isWaiting && !turn.reply && Boolean(waitingStep));
                  const turnUsageSuffix =
                    turn.usage?.reported && turn.usage.total > 0
                      ? ` · ${t('task.usage.turnTokens', { tokens: formatTokens(turn.usage.total) })}`
                      : '';
                  const turnStepsSummary =
                    (task.status === 'done' || (isWaiting && Boolean(turn.reply)) || !isLatest) &&
                    turnToolSteps.length > 0
                      ? `${t('task.turnSteps', { count: turnToolSteps.length })}${turnUsageSuffix}`
                      : undefined;
                  const turnStepsHeading = isInFlight
                    ? t('task.p4.progressTitle')
                    : isLatest && (task.status === 'failed' || task.status === 'stopped')
                      ? t('task.p4.progressWhereTitle')
                      : undefined;

                  return (
                    <View key={turn.num} style={{ gap: theme.space['3'] }}>
                      {!isFirstTurn && (
                        <View style={[styles.userWrap, { gap: theme.space['1'] }]}>
                          <Text
                            style={[
                              textStyle(theme, 'caption', 'regular'),
                              { color: theme.color['text.muted'] },
                            ]}
                          >
                            {`${t('task.turnYou')} · ${formatClock(turn.at)}${turn.interruptedPrev ? ` · ${t('task.turnInterrupted')}` : ''}${turn.sessionFresh ? ` · ${t('task.turnSessionFresh')}` : ''}`}
                          </Text>
                          <View
                            style={{
                              maxWidth: '88%',
                              backgroundColor: theme.color['accent.soft'],
                              borderRadius: theme.radius.sheet,
                              paddingHorizontal: theme.space['4'],
                              paddingVertical: theme.space['2'],
                            }}
                          >
                            <CollapsibleText
                              text={turn.prompt}
                              maxLines={8}
                              maxChars={400}
                              selectable
                              style={[
                                textStyle(theme, 'body', 'regular'),
                                { color: theme.color['text.primary'] },
                              ]}
                            />
                          </View>
                        </View>
                      )}

                      {turn.sessionFresh && (
                        <Text
                          style={[
                            textStyle(theme, 'caption', 'regular'),
                            { color: theme.color['text.muted'] },
                          ]}
                        >
                          {t('task.turnSessionFreshNotice')}
                        </Text>
                      )}

                      {turn.reply && (
                        <View style={{ gap: theme.space['2'] }}>
                          <View style={[styles.inlineRow, styles.spaceBetween]}>
                            <SectionLabel
                              text={
                                isFirstTurn
                                  ? t('task.p4.conclusionTitle', { runtime: task.runtime })
                                  : t('task.p4.turnLabel', { num: turn.num })
                              }
                            />
                            <CopyIconButton
                              text={turn.reply}
                              label={t('task.p4.copyConclusion')}
                              copiedLabel={t('task.p4.copiedConclusion')}
                            />
                          </View>
                          <Card style={{ borderWidth: 0, padding: theme.space['4'] }}>
                            <Markdown>{turn.reply}</Markdown>
                          </Card>
                        </View>
                      )}

                      {showTurnPlan && researchData?.plan ? (
                        <ResearchPlanCard
                          heading={
                            isInFlight
                              ? t('task.p4.progressTitle')
                              : t('task.p4.progressWhereTitle')
                          }
                          plan={researchData.plan}
                          resetKey={`${task.id}:${turn.num}`}
                        />
                      ) : (
                        (turnToolSteps.length > 0 || isInFlight || Boolean(waitingStep)) && (
                          <ProgressStepsCard
                            heading={turnStepsHeading}
                            summaryLabel={turnStepsSummary}
                            steps={turnToolSteps}
                            currentStep={isInFlight ? activeStepLabel : undefined}
                            running={isInFlight && task.status === 'running'}
                            defaultCollapsed={turnStepsCollapsed}
                            waitingStep={!turn.reply ? waitingStep : undefined}
                            resetKey={`${task.id}:${turn.num}`}
                          />
                        )
                      )}
                    </View>
                  );
                })}
              </View>

              {showLiveResearchFindings && researchData && (
                <ResearchFindingsBlock data={researchData} />
              )}

              {/* Queued follow-up bubbles */}
              {task.queued && task.queued.length > 0 && client && (
                <View style={{ gap: theme.space['3'] }}>
                  {task.queued.map((item) => (
                    <View key={item.id} style={[styles.userWrap, { gap: theme.space['1'] }]}>
                      <View
                        style={{
                          maxWidth: '88%',
                          backgroundColor: theme.color['accent.soft'],
                          borderRadius: theme.radius.sheet,
                          paddingHorizontal: theme.space['4'],
                          paddingVertical: theme.space['2'],
                          opacity: 0.8,
                        }}
                      >
                        <CollapsibleText
                          text={item.text}
                          maxLines={4}
                          maxChars={220}
                          selectable
                          style={[
                            textStyle(theme, 'body', 'regular'),
                            { color: theme.color['text.primary'] },
                          ]}
                        />
                      </View>
                      <View style={[styles.inlineRow, { gap: theme.space['2'] }]}>
                        <Text
                          style={[
                            textStyle(theme, 'caption', 'regular'),
                            { color: theme.color['text.muted'] },
                          ]}
                        >
                          {t('task.queuedLabel')}
                        </Text>
                        <Pressable
                          accessibilityRole="button"
                          disabled={actionBusy !== undefined || offline}
                          onPress={actionSettle.guard(
                            () =>
                              void runAction(`promote:${item.id}`, () =>
                                client.promoteQueuedInstruction(task.id, item.id),
                              ),
                            { moves: true },
                          )}
                          style={{
                            minHeight: theme.size.touch,
                            justifyContent: 'center',
                            paddingHorizontal: theme.space['1'],
                            opacity: actionBusy !== undefined || offline ? 0.5 : 1,
                          }}
                        >
                          <Text
                            style={[
                              textStyle(theme, 'caption', 'medium'),
                              { color: theme.color['status.needsYou'] },
                            ]}
                          >
                            {t('task.queuedRunNow')}
                          </Text>
                        </Pressable>
                        <Pressable
                          accessibilityRole="button"
                          disabled={actionBusy !== undefined || offline}
                          onPress={actionSettle.guard(
                            () =>
                              void runAction(`cancel:${item.id}`, () =>
                                client.cancelQueuedInstruction(task.id, item.id),
                              ),
                            { moves: true },
                          )}
                          style={{
                            minHeight: theme.size.touch,
                            justifyContent: 'center',
                            paddingHorizontal: theme.space['1'],
                            opacity: actionBusy !== undefined || offline ? 0.5 : 1,
                          }}
                        >
                          <Text
                            style={[
                              textStyle(theme, 'caption', 'regular'),
                              { color: theme.color['text.secondary'] },
                            ]}
                          >
                            {t('task.queuedCancel')}
                          </Text>
                        </Pressable>
                      </View>
                    </View>
                  ))}
                </View>
              )}

              {/* 4. Artifacts, Read Sources & Task Metadata */}
              {task.repositories?.length ? (
                <TaskReposBlock task={task} files={parsedDiff?.files ?? []} />
              ) : null}
              {effectiveDiff && parsedDiff && (
                <DiffView taskId={task.id} diff={effectiveDiff} parsed={parsedDiff} borderless />
              )}

              {files && files.length > 0 && (
                <WorkspaceFilesCard taskId={task.id} files={files} resetKey={task.id} />
              )}

              {researchData && (
                <ResearchSourcesBlock
                  taskId={task.id}
                  data={researchData}
                  canPreviewWorkspace={
                    task.workspaceState !== 'cleaned' && task.canRunAgain !== false
                  }
                  hasRepository={Boolean(task.repository)}
                  workspaceFiles={files}
                  collapsedByDefault={
                    task.status === 'done' || task.status === 'waiting' || task.status === 'failed'
                  }
                  resetKey={task.id}
                />
              )}

              {/* Task metadata, mandate, audit link, and workspace cleanup */}
              <View style={{ gap: theme.space['2'] }}>
                <SectionLabel text={t('task.p4.infoTitle')} />
                <Card style={{ borderWidth: 0, overflow: 'hidden' }}>
                  <View
                    style={{
                      paddingHorizontal: theme.space['4'],
                      paddingVertical: theme.space['2'],
                      gap: theme.space['1'],
                    }}
                  >
                    <View
                      style={[
                        styles.inlineRow,
                        styles.spaceBetween,
                        { minHeight: theme.size.touch, gap: theme.space['3'] },
                      ]}
                    >
                      <Text
                        style={[
                          textStyle(theme, 'secondary', 'regular'),
                          { color: theme.color['text.muted'] },
                        ]}
                      >
                        {t('task.p4.mandateLabel')}
                      </Text>
                      {limitNote ? (
                        <Pressable
                          accessibilityRole="button"
                          accessibilityState={{ expanded: limitOpen }}
                          accessibilityLabel={t('task.p4.mandateNoteToggle')}
                          onPress={() => setLimitOpen((v) => !v)}
                          style={[
                            styles.inlineRow,
                            { minHeight: theme.size.touch, gap: theme.space['1'] },
                          ]}
                        >
                          <Text
                            style={[
                              textStyle(theme, 'secondary', 'regular'),
                              { color: theme.color['text.primary'] },
                            ]}
                          >
                            {taskMandateLabel(task)}
                          </Text>
                          <Info size={16} color={theme.color['text.muted']} />
                        </Pressable>
                      ) : (
                        <Text
                          style={[
                            textStyle(theme, 'secondary', 'regular'),
                            { color: theme.color['text.primary'] },
                          ]}
                        >
                          {taskMandateLabel(task)}
                        </Text>
                      )}
                    </View>
                    {limitNote && limitOpen && (
                      <Text
                        style={[
                          textStyle(theme, 'caption', 'regular'),
                          { color: theme.color['text.secondary'], paddingBottom: theme.space['1'] },
                        ]}
                      >
                        {limitNote}
                      </Text>
                    )}
                  </View>

                  {task.branch && (
                    <View
                      style={[
                        styles.inlineRow,
                        styles.spaceBetween,
                        {
                          minHeight: theme.size.touch,
                          paddingLeft: theme.space['4'],
                          paddingRight: theme.space['2'],
                          borderTopWidth: StyleSheet.hairlineWidth,
                          borderTopColor: theme.color.line,
                          gap: theme.space['2'],
                        },
                      ]}
                    >
                      <Text
                        style={[
                          textStyle(theme, 'secondary', 'regular'),
                          { color: theme.color['text.muted'] },
                        ]}
                      >
                        {t('task.branch')}
                      </Text>
                      <View
                        style={[styles.inlineRow, styles.flex1, { justifyContent: 'flex-end' }]}
                      >
                        <Text
                          numberOfLines={1}
                          ellipsizeMode="middle"
                          style={[
                            monoStyle(theme, 'secondary'),
                            { color: theme.color['text.primary'], flexShrink: 1 },
                          ]}
                        >
                          {task.branch}
                        </Text>
                        <CopyIconButton
                          text={task.branch}
                          label={t('task.p4.copyBranch')}
                          copiedLabel={t('task.p4.copiedBranch')}
                        />
                      </View>
                    </View>
                  )}

                  {((task.turnCount ?? 1) > 1 || task.sessionKept) && (
                    <View
                      style={[
                        styles.inlineRow,
                        styles.spaceBetween,
                        {
                          minHeight: theme.size.touch,
                          paddingHorizontal: theme.space['4'],
                          paddingVertical: theme.space['2'],
                          borderTopWidth: StyleSheet.hairlineWidth,
                          borderTopColor: theme.color.line,
                          gap: theme.space['3'],
                        },
                      ]}
                    >
                      <Text
                        style={[
                          textStyle(theme, 'secondary', 'regular'),
                          { color: theme.color['text.muted'] },
                        ]}
                      >
                        {t('task.p4.sessionKeptLabel')}
                      </Text>
                      <Text
                        style={[
                          textStyle(theme, 'secondary', 'regular'),
                          { color: theme.color['text.primary'] },
                        ]}
                      >
                        {(task.turnCount ?? 1) > 1 && task.sessionKept
                          ? `${t('task.p4.turnsCount', { count: task.turnCount ?? 1 })} · ${t('task.p4.sessionKeptValue')}`
                          : (task.turnCount ?? 1) > 1
                            ? t('task.p4.turnsCount', { count: task.turnCount ?? 1 })
                            : t('task.p4.sessionKeptValue')}
                      </Text>
                    </View>
                  )}

                  {task.usage && <MobileTaskUsageRow usage={task.usage} />}

                  {startupAudit && <MobileTaskStartupAuditRow entry={startupAudit} />}

                  {showWorkspaceRow && over && task.workspaceState === 'cleaned' && (
                    <View
                      style={{
                        borderTopWidth: StyleSheet.hairlineWidth,
                        borderTopColor: theme.color.line,
                        paddingHorizontal: theme.space['4'],
                        paddingVertical: theme.space['3'],
                      }}
                    >
                      <Text
                        style={[
                          textStyle(theme, 'caption', 'regular'),
                          { color: theme.color['text.muted'] },
                        ]}
                      >
                        {t('task.workspaceCleaned')}
                      </Text>
                    </View>
                  )}

                  {showWorkspaceRow && task.status !== 'stopped' && canCleanWorkspace && (
                    <View
                      style={{
                        borderTopWidth: StyleSheet.hairlineWidth,
                        borderTopColor: theme.color.line,
                        padding: theme.space['4'],
                        gap: theme.space['2'],
                      }}
                    >
                      <Text
                        style={[
                          textStyle(theme, 'caption', 'regular'),
                          { color: theme.color['text.muted'] },
                        ]}
                      >
                        {t(
                          task.workspaceState === 'kept-unpushed'
                            ? 'task.workspaceKeptUnpushed'
                            : task.workspaceState === 'kept-dirty'
                              ? 'task.workspaceKeptDirty'
                              : 'task.workspaceKept',
                        )}
                      </Text>
                      <InlineCleanupBlock
                        standaloneDirty={isStandaloneDirty}
                        confirming={confirmClean}
                        busy={actionBusy === 'clean'}
                        disabled={actionBusy !== undefined || offline}
                        settle={cleanSettle}
                        onAsk={() => setConfirmClean(true)}
                        onCancel={() => setConfirmClean(false)}
                        onConfirm={handleCleanConfirm}
                      />
                    </View>
                  )}
                </Card>

                {autoAuditCounts && autoAuditCounts.count > 0 && (
                  <Card style={{ borderWidth: 0, overflow: 'hidden' }}>
                    <RowLink
                      title={taskAutoAllowedText(autoAuditCounts)}
                      onPress={() =>
                        router.push({
                          pathname: '/settings/audit',
                          params: { filter: autoAuditCounts.outside > 0 ? 'outside' : 'auto' },
                        })
                      }
                    />
                  </Card>
                )}
              </View>
            </>
          )}
        </ScrollView>

        {task && (
          <View>
            <ScrollToBottomButton
              visible={showScrollBtn}
              onPress={() =>
                applyScrollDirective(scrollCtrlRef.current.onJumpToBottom(Date.now(), !over), true)
              }
            />
            <TaskComposer
              task={task}
              onCycleThread={cycleThread}
              onSent={({ text: sentText, startedTurn }) => {
                if (startedTurn) {
                  setTurns((prev) => {
                    const base: TaskTurn[] =
                      prev && prev.length > 0
                        ? prev
                        : [
                            {
                              num: 1,
                              at: task.createdAt,
                              prompt: task.goal,
                              ...(task.summary ? { reply: task.summary } : {}),
                              finishedAt: task.updatedAt,
                            },
                          ];
                    const lastNum = base.at(-1)?.num ?? 1;
                    return [
                      ...base,
                      { num: lastNum + 1, at: new Date().toISOString(), prompt: sentText },
                    ];
                  });
                }
                loadDetails();
                applyScrollDirective(scrollCtrlRef.current.onSend(Date.now()), true);
              }}
            />
          </View>
        )}
      </KeyboardContainer>
    </>
  );
}

function MobileTaskStartupAuditRow({ entry }: { entry: AuditEntry }) {
  const theme = useTheme();
  const [open, setOpen] = useState(false);
  const reason = approvalReasonText(entry.reasonCode);
  const mode = approvalModeText(entry.approvalMode);
  const outcome = proposalOutcomeText(entry.proposalOutcome);
  const summary =
    outcome && mode
      ? t('task.p4.proposalAuditSummary', { outcome, mode })
      : (outcome ?? reason?.short ?? mode);
  if (!summary) return null;

  return (
    <View
      style={{
        borderTopWidth: StyleSheet.hairlineWidth,
        borderTopColor: theme.color.line,
        paddingHorizontal: theme.space['4'],
        paddingVertical: theme.space['2'],
        gap: theme.space['2'],
      }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        accessibilityLabel={t('task.p4.proposalAuditToggleAria')}
        onPress={() => setOpen((prev) => !prev)}
        style={[styles.inlineRow, styles.spaceBetween, { minHeight: theme.size.touch }]}
      >
        <Text
          style={[textStyle(theme, 'secondary', 'regular'), { color: theme.color['text.muted'] }]}
        >
          {t('task.p4.proposalAuditLabel')}
        </Text>
        <View style={[styles.inlineRow, { gap: theme.space['1'], flexShrink: 1 }]}>
          <Text
            numberOfLines={1}
            style={[
              textStyle(theme, 'secondary', 'medium'),
              { color: theme.color['text.primary'], flexShrink: 1 },
            ]}
          >
            {summary}
          </Text>
          {open ? (
            <CaretDown size={14} color={theme.color['text.muted']} />
          ) : (
            <CaretRight size={14} color={theme.color['text.muted']} />
          )}
        </View>
      </Pressable>
      {open && (
        <View
          style={{
            backgroundColor: theme.color['surface.sunken'],
            borderRadius: theme.radius.button,
            paddingHorizontal: theme.space['3'],
            paddingVertical: theme.space['2'],
            gap: theme.space['1'],
          }}
        >
          {reason && (
            <Text
              style={[
                textStyle(theme, 'caption', 'medium'),
                { color: theme.color['text.primary'] },
              ]}
            >
              {reason.short}
            </Text>
          )}
          {reason && (
            <Text
              style={[
                textStyle(theme, 'caption', 'regular'),
                { color: theme.color['text.secondary'] },
              ]}
            >
              {reason.detail}
            </Text>
          )}
          {mode && (
            <Text
              style={[textStyle(theme, 'caption', 'regular'), { color: theme.color['text.muted'] }]}
            >
              {t('settings.audit.modeTag', { mode })}
            </Text>
          )}
        </View>
      )}
    </View>
  );
}

function MobileTaskUsageRow({ usage }: { usage: TaskUsageSummary }) {
  const theme = useTheme();
  const [open, setOpen] = useState(false);

  if (!usage.reported) {
    return (
      <View
        style={[
          styles.inlineRow,
          styles.spaceBetween,
          {
            minHeight: theme.size.touch,
            paddingHorizontal: theme.space['4'],
            paddingVertical: theme.space['2'],
            borderTopWidth: StyleSheet.hairlineWidth,
            borderTopColor: theme.color.line,
            gap: theme.space['3'],
          },
        ]}
      >
        <Text
          style={[textStyle(theme, 'secondary', 'regular'), { color: theme.color['text.muted'] }]}
        >
          {t('task.usage.label')}
        </Text>
        <Text
          style={[textStyle(theme, 'secondary', 'regular'), { color: theme.color['text.muted'] }]}
        >
          {t('task.usage.unreported')}
        </Text>
      </View>
    );
  }

  const hitRate = cacheHitPercent(usage);
  const detailLine =
    usage.cacheWrite > 0
      ? t('task.usage.detailLineWithWrite', {
          input: formatTokens(usage.input),
          cache: formatTokens(usage.cacheRead),
          write: formatTokens(usage.cacheWrite),
          output: formatTokens(usage.output),
        })
      : t('task.usage.detailLine', {
          input: formatTokens(usage.input),
          cache: formatTokens(usage.cacheRead),
          output: formatTokens(usage.output),
        });
  const callsLine =
    hitRate !== undefined
      ? t('task.usage.detailCallsWithRate', { calls: usage.calls, rate: hitRate })
      : t('task.usage.detailCalls', { calls: usage.calls });

  return (
    <View
      style={{
        borderTopWidth: StyleSheet.hairlineWidth,
        borderTopColor: theme.color.line,
        paddingHorizontal: theme.space['4'],
        paddingVertical: theme.space['2'],
        gap: theme.space['2'],
      }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        accessibilityLabel={t('task.usage.toggleAria')}
        onPress={() => setOpen((prev) => !prev)}
        style={[styles.inlineRow, styles.spaceBetween, { minHeight: theme.size.touch }]}
      >
        <Text
          style={[textStyle(theme, 'secondary', 'regular'), { color: theme.color['text.muted'] }]}
        >
          {t('task.usage.label')}
        </Text>
        <View style={[styles.inlineRow, { gap: theme.space['1'] }]}>
          <Text
            style={[
              monoStyle(theme, 'secondary'),
              { color: theme.color['text.primary'], fontVariant: ['tabular-nums'] },
            ]}
          >
            {formatTokens(usage.total)}
          </Text>
          {open ? (
            <CaretDown size={14} color={theme.color['text.muted']} />
          ) : (
            <CaretRight size={14} color={theme.color['text.muted']} />
          )}
        </View>
      </Pressable>
      {open && (
        <View
          style={{
            backgroundColor: theme.color['surface.sunken'],
            borderRadius: theme.radius.row,
            paddingHorizontal: theme.space['3'],
            paddingVertical: theme.space['2'],
            gap: theme.space['1'],
          }}
        >
          <Text
            style={[
              monoStyle(theme, 'caption'),
              { color: theme.color['text.secondary'], fontVariant: ['tabular-nums'] },
            ]}
          >
            {detailLine}
          </Text>
          <Text
            style={[
              monoStyle(theme, 'caption'),
              { color: theme.color['text.muted'], fontVariant: ['tabular-nums'] },
            ]}
          >
            {callsLine}
          </Text>
          {usage.unreportedTurns && usage.unreportedTurns > 0 ? (
            <Text
              style={[textStyle(theme, 'caption', 'regular'), { color: theme.color['text.muted'] }]}
            >
              {t('task.usage.partialUnreported', { count: usage.unreportedTurns })}
            </Text>
          ) : null}
        </View>
      )}
    </View>
  );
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
  stepRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
  },
  spaceBetween: {
    justifyContent: 'space-between',
  },
  chipWrap: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
  },
  userWrap: {
    alignItems: 'flex-end',
  },
  composerRow: {
    flexDirection: 'row',
    alignItems: 'flex-end',
  },
  iconBtn: {
    alignItems: 'center',
    justifyContent: 'center',
  },
  stepIcon: {
    width: 20,
    height: 24,
    alignItems: 'center',
    justifyContent: 'center',
  },
  rotated: {
    transform: [{ rotate: '180deg' }],
  },
});
