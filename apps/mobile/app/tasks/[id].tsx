// Task detail screen (DESIGN 2, 4, 8, 13; Today redesign §5.6): surface.grouped with borderless
// surface.card cards, unified 3-slot chronological layout across all 6 states, watchdog alert,
// shared selectVisibleTaskSteps, preserved research sources & origin links, task metadata/audit,
// and task-scoped bottom composer.
import {
  agentTurnHeadings,
  approvalModeText,
  approvalReasonText,
  assignmentGroups,
  buildTaskSessionStream,
  cacheHitPercent,
  canAskAssistant,
  classifyTaskFilePreview,
  clockTime,
  composerPlaceholder,
  dayAndTime,
  dayKey,
  deriveLiveTurnActivity,
  duration,
  ended,
  filterProcessSteps,
  filterToolSteps,
  findTaskStartupAudit,
  formatTokens,
  isAssignmentPrompt,
  isGithubRepo,
  repositoryLabel,
  taskOutputFiles,
  isPendingNextTask,
  mergeTaskSteps,
  otherRuntime,
  parseDiffFiles,
  pendingHandover,
  previewableSourceFilePath,
  taskLine,
  resolveTaskLivePhase,
  resultCardsTurn,
  runtimeLimitNote,
  safeSourceExternalUrl,
  selectMainStreamBlocks,
  selectTaskSourcesWindow,
  selectTaskWatchdogAlert,
  shouldShowWorkspaceRow,
  taskElapsedMs,
  taskLineup,
  taskRounds,
  worksTogether,
  taskOriginMessage,
} from '@quokka/client-core';
import type {
  Approval,
  AuditEntry,
  ChatAttachment,
  NeedsYouItem,
  Task,
  TaskDiff,
  TaskFile,
  TaskFileContent,
  TaskResearch,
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
  ArrowUp,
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
  Trash,
  Warning,
  X,
} from 'phosphor-react-native';
import {
  Fragment,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentRef,
} from 'react';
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
import { ConversationLiveIndicator } from '../../src/components/chat-activity.tsx';
import {
  ComposerAttachmentFeedback,
  ComposerAttachmentModals,
  ComposerAttachmentStrip,
  MobileAttachmentGallery,
  MobileFileAttachmentPills,
  useMobileImageDraft,
} from '../../src/components/composer-attachments.tsx';
import { DiffView, parseDiffStatFiles } from '../../src/components/diff-view.tsx';
import { ImagePreviewModal } from '../../src/components/image-preview-modal.tsx';
import { TaskReposBlock } from '../../src/components/task-repos-card.tsx';
import { Markdown } from '../../src/components/markdown.tsx';
import { MobileMarkdownMediaProvider } from '../../src/components/markdown-context.tsx';
import {
  isImageAttachmentMeta,
  remoteAttachmentSource,
  type MobileImageSource,
} from '../../src/lib/images.ts';
import {
  MobileAssignmentSection,
  MobileHandoverRow,
  TaskLineup,
} from '../../src/components/task-lineup.tsx';
import { MobileTaskNextCard } from '../../src/components/task-next-card.tsx';
import {
  MobileTaskLiveActivityStrip,
  MobileTaskSessionBlockItem,
  MobileTaskStepsInfoRow,
  MobileTaskTurnUserBubble,
} from '../../src/components/task-session-blocks.tsx';
import { PullUpBar } from '../../src/components/thumb-nav.tsx';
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
import { cycleThreadTarget } from '../../src/lib/mobile-events.ts';
import { useMobileNav } from '../../src/state/mobile-nav.tsx';
import { useNow, useQuokka, useSettledCards, useTaskDrafts } from '../../src/state/quokka.tsx';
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
    if (elapsed < 60_000 && taskRounds(task) <= 1 && (steps?.length ?? 0) <= 2) {
      return t('task.p4.justStarted');
    }
    const multi = taskRounds(task) > 1;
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

function ResearchFindingsBlock({ data }: { data: TaskResearch }) {
  const theme = useTheme();
  const findings = data.findings ?? [];
  if (findings.length === 0) return null;

  return (
    <View style={{ gap: theme.space['2'] }}>
      <SectionLabel text={t('task.p4.findingsTitle')} />
      <Card style={{ padding: theme.space['4'], gap: theme.space['2'] }}>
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
          <Card style={{ overflow: 'hidden' }}>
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
          <Card style={{ overflow: 'hidden' }}>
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

/** What the task produced, opened in place: images full screen, text and Markdown in the reader. */
function TaskOutputFilesBlock({
  taskId,
  files,
  imageSource,
  onPreviewImage,
}: {
  taskId: string;
  files: readonly TaskFile[];
  imageSource: (path: string) => MobileImageSource | undefined;
  onPreviewImage: (source: MobileImageSource) => void;
}) {
  const theme = useTheme();
  const { client } = useQuokka();
  const [preview, setPreview] = useState<TaskFileContent | undefined>();
  const [loadingPath, setLoadingPath] = useState<string | undefined>();
  const [error, setError] = useState<string | undefined>();
  if (files.length === 0) return null;

  const openFile = async (path: string) => {
    setError(undefined);
    if (classifyTaskFilePreview(path) === 'image') {
      const source = imageSource(path);
      if (source) onPreviewImage(source);
      return;
    }
    if (!client) return;
    setLoadingPath(path);
    const res = await client.taskFile(taskId, path);
    setLoadingPath(undefined);
    if (res.ok) setPreview(res.value);
    else setError(res.message ?? t('task.filesNotFound'));
  };

  return (
    <>
      <View style={{ gap: theme.space['2'] }}>
        <SectionLabel text={t('task.artifact.filesTitle', { count: files.length })} />
        <Alert message={error} />
        <Card style={{ overflow: 'hidden' }}>
          {files.map((file, idx) => {
            // The phone app has no reader for these and no way to save them.
            const openable = classifyTaskFilePreview(file.path) !== 'binary';
            return (
              <Pressable
                key={file.path}
                accessibilityRole="button"
                disabled={!openable || loadingPath !== undefined}
                onPress={() => void openFile(file.path)}
                style={({ pressed }) => [
                  styles.inlineRow,
                  {
                    minHeight: theme.size.touch,
                    paddingHorizontal: theme.space['4'],
                    paddingVertical: theme.space['2'],
                    gap: theme.space['2'],
                    borderTopWidth: idx > 0 ? StyleSheet.hairlineWidth : 0,
                    borderTopColor: theme.color.line,
                    backgroundColor: pressed
                      ? theme.color['surface.sunken']
                      : theme.color['surface.card'],
                  },
                ]}
              >
                <FileText size={16} color={theme.color['text.muted']} />
                <Text
                  numberOfLines={1}
                  ellipsizeMode="middle"
                  style={[
                    monoStyle(theme, 'secondary'),
                    styles.flex1,
                    { color: theme.color['text.primary'] },
                  ]}
                >
                  {file.path}
                </Text>
                <Text
                  style={[
                    textStyle(theme, 'caption', 'regular'),
                    { color: theme.color['text.muted'] },
                  ]}
                >
                  {openable ? formatBytes(file.size) : t('task.artifact.filesOnComputer')}
                </Text>
                {openable && <CaretRight size={14} color={theme.color['text.muted']} />}
              </Pressable>
            );
          })}
        </Card>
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
  settle,
  onCycleThread,
  onSent,
}: {
  task: Task;
  settle: SettleGuard;
  onCycleThread: (delta: 1 | -1) => void;
  onSent?: (sent: { text: string; startedTurn: boolean; attachments?: ChatAttachment[] }) => void;
}) {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const keyboardVisible = useKeyboardVisible();
  const { client, state } = useQuokka();
  const [text, setText] = useState('');
  const [sending, setSending] = useState<'send' | 'handover' | undefined>();
  const [error, setError] = useState<string | undefined>();

  const over = ended(task);
  // Waiting between two agents: Send answers the one that just finished, the row passes it on.
  const handover = pendingHandover(task);
  const blocked = over && task.canRunAgain === false;
  const offline = state.connection !== 'live';
  const imageDraft = useMobileImageDraft({
    client,
    offline,
    disabled: sending !== undefined || blocked,
  });
  const hasDraft = text.trim().length > 0 || imageDraft.images.length > 0;
  const canAddMore = !sending && !offline && !blocked && imageDraft.canAddMore;

  const send = async (mode: 'queue' | 'interrupt' | 'handover') => {
    const value = text.trim();
    const currentImages = imageDraft.images;
    if (
      sending ||
      imageDraft.uploading ||
      !client ||
      (!value && currentImages.length === 0 && mode !== 'handover') ||
      blocked ||
      offline
    ) {
      return;
    }
    setSending(mode === 'handover' ? 'handover' : 'send');
    setError(undefined);
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
    try {
      let attachmentIds: string[] = [];
      let uploadedAttachments: ChatAttachment[] = [];
      if (currentImages.length > 0) {
        const uploaded = await imageDraft.prepareAndUploadAll();
        if (!uploaded.ok) return;
        uploadedAttachments = uploaded.items
          .map((item) => item.attachment)
          .filter((att): att is ChatAttachment => att !== undefined);
        attachmentIds = uploadedAttachments.map((att) => att.id);
      }
      const result = await client.instructTask(task.id, value || undefined, {
        ...(mode === 'handover' ? { handover: true } : { mode }),
        ...(attachmentIds.length > 0 ? { attachmentIds } : {}),
      });
      if (result.ok) {
        setText('');
        imageDraft.clearImages();
        // The next agent's turn comes from the daemon, with its part and time.
        if (mode === 'handover') return;
        const fallbackText =
          value || `[${t('assistant.imageCount', { count: attachmentIds.length })}]`;
        onSent?.({
          text: fallbackText,
          startedTurn: over || handover !== undefined,
          ...(uploadedAttachments.length > 0 ? { attachments: uploadedAttachments } : {}),
        });
      } else {
        setError(result.status === 0 ? t('task.instruct.offline') : result.message);
      }
    } finally {
      setSending(undefined);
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
            backgroundColor: theme.color['surface.page'],
            borderTopWidth: StyleSheet.hairlineWidth,
            borderTopColor: theme.color.line,
            flexDirection: 'row',
            alignItems: 'center',
            gap: theme.space['2'],
          }}
        >
          <View
            style={[
              styles.flex1,
              {
                backgroundColor: theme.color['surface.card'],
                borderRadius: theme.radius.sheet,
                borderWidth: StyleSheet.hairlineWidth,
                borderColor: theme.color.line,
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

  const sendDisabled = sending !== undefined || imageDraft.uploading || offline || !hasDraft;
  const sendBackLabel = handover
    ? t('task.handover.sendBack', { runtime: handover.from.runtime })
    : undefined;
  const composerFeedback = error ?? imageDraft.error;

  return (
    <>
      <PullUpBar swipeEnabled={!keyboardVisible && !hasDraft} onHorizontalSwipe={onCycleThread}>
        <View
          style={{
            paddingHorizontal: theme.space['4'],
            paddingTop: theme.space['2'],
            paddingBottom: keyboardVisible ? theme.space['2'] : bottomBarPadding(insets.bottom),
            gap: theme.space['2'],
            backgroundColor: theme.color['surface.page'],
            borderTopWidth: StyleSheet.hairlineWidth,
            borderTopColor: theme.color.line,
          }}
        >
          <ComposerAttachmentFeedback
            error={composerFeedback}
            permissionDenied={imageDraft.permissionDenied}
            hasFailedImages={imageDraft.hasFailedImages}
            disabled={sending !== undefined || imageDraft.uploading}
            onOpenSettings={imageDraft.openSystemSettings}
            onRetryAll={() => void imageDraft.prepareAndUploadAll()}
          />
          {handover && (
            <MobileHandoverRow
              headline={task.closure!.headline}
              runtime={handover.toRuntimes}
              withNote={hasDraft}
              busy={sending === 'handover'}
              disabled={offline || imageDraft.uploading || sending !== undefined}
              onHandOver={settle.guard(() => void send('handover'), { moves: true })}
            />
          )}
          <View style={[styles.composerRow, { gap: theme.space['2'] }]}>
            <View
              style={[
                styles.flex1,
                {
                  minHeight: 52,
                  backgroundColor: theme.color['surface.card'],
                  borderRadius: theme.radius.sheet,
                  borderWidth: StyleSheet.hairlineWidth,
                  borderColor: theme.color.line,
                  padding: theme.space['1'],
                },
              ]}
            >
              <ComposerAttachmentStrip
                images={imageDraft.images}
                disabled={sending !== undefined || imageDraft.uploading}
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
                {handover && hasDraft && (
                  <Text
                    style={[
                      textStyle(theme, 'caption', 'regular'),
                      {
                        color: theme.color['text.muted'],
                        alignSelf: 'center',
                        paddingHorizontal: theme.space['1'],
                      },
                    ]}
                  >
                    {sendBackLabel}
                  </Text>
                )}
                {/* Cutting in would end what every agent is doing, so with several only Send is left. */}
                {!over && hasDraft && !handover && !worksTogether(task) && (
                  <Pressable
                    accessibilityRole="button"
                    disabled={sending !== undefined || imageDraft.uploading || offline}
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
                      : (sendBackLabel ?? t('task.composerSend'))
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
                        : theme.color[handover ? 'text.primary' : 'accent'],
                    },
                  ]}
                >
                  {sending || imageDraft.uploading ? (
                    <WorkingRing size={14} borderWidth={2} color={theme.color.accent} />
                  ) : (
                    <ArrowUp
                      size={20}
                      color={
                        theme.color[
                          sendDisabled ? 'text.muted' : handover ? 'surface.card' : 'accent.on'
                        ]
                      }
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
  const { client, session, state, reconnect, setAssistantPrefill } = useQuokka();
  const { setActiveTaskId, requestHomePage } = useMobileNav();
  const task = state.tasks.find((item) => item.id === id);
  const [previewSrc, setPreviewSrc] = useState<MobileImageSource | undefined>();
  const markdownMedia = useMemo(
    () => ({ taskId: id || undefined, onPreviewImage: setPreviewSrc }),
    [id],
  );
  const attachmentSource = useCallback(
    (attId: string): MobileImageSource =>
      remoteAttachmentSource(
        client
          ? client.attachmentUrl(attId)
          : `/api/assistant/attachments/${encodeURIComponent(attId)}`,
        session?.token,
      ),
    [client, session?.token],
  );
  const taskOutputImageSource = useCallback(
    (taskId: string, relPath: string): MobileImageSource =>
      remoteAttachmentSource(
        client
          ? client.taskImageUrl(taskId, relPath)
          : `/api/tasks/${encodeURIComponent(taskId)}/image?path=${encodeURIComponent(relPath)}`,
        session?.token,
      ),
    [client, session?.token],
  );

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
  const [startupAudit, setStartupAudit] = useState<AuditEntry | undefined>();
  const [confirmStop, setConfirmStop] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [confirmClean, setConfirmClean] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [limitOpen, setLimitOpen] = useState(false);
  const [rawLogOpen, setRawLogOpen] = useState(false);
  const [actionBusy, setActionBusy] = useState<string | undefined>();
  const [actionError, setActionError] = useState<string | undefined>();
  const scrollRef = useRef<ComponentRef<typeof ScrollView>>(null);
  const scrollCtrlRef = useRef(createChatScrollController({ initialPinned: false }));
  const [showScrollBtn, setShowScrollBtn] = useState(false);
  const [scrolledPastTitle, setScrolledPastTitle] = useState(false);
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
  const scrollToTop = useCallback(() => {
    scrollRef.current?.scrollTo({
      y: 0,
      animated: shouldAnimateScroll(true, reducedMotion),
    });
  }, [reducedMotion]);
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

  // A task that is over opens at its answer, not at the question (same as on the web).
  const answerRef = useRef<ComponentRef<typeof View>>(null);
  const openedRef = useRef(false);
  const taskOver = task !== undefined && (ended(task) || task.status === 'waiting');
  const openAtAnswer = () => {
    if (openedRef.current) return;
    openedRef.current = true;
    if (!taskOver) return;
    requestAnimationFrame(() => {
      const list = scrollRef.current as unknown as ComponentRef<typeof View> | null;
      const answer = answerRef.current;
      if (!list?.measureInWindow || !answer) return;
      list.measureInWindow((_x, listY, _w, listHeight) => {
        answer.measureInWindow((_ax, answerY) => {
          const offset = answerY - listY;
          // A short question with its answer right under it already reads well from the top.
          if (offset <= listHeight / 2 || scrollCtrlRef.current.isDragging()) return;
          applyScrollDirective(
            scrollCtrlRef.current.onJumpToOffset(offset - theme.space['3'], Date.now()),
          );
        });
      });
    });
  };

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
  }, [client, id, hasRepo, taskWs]);

  useEffect(() => {
    loadDetails();
  }, [loadDetails, taskStatus, taskTurnCount, taskSummary]);

  useEffect(() => {
    detailsSeqRef.current += 1;
    setFetchedSteps(undefined);
    setTurns(undefined);
    setDiff(undefined);
    setFiles(undefined);
    setStartupAudit(undefined);
    setConfirmStop(false);
    setConfirmClean(false);
    setDetailsOpen(false);
    setLimitOpen(false);
    setRawLogOpen(false);
    setActionError(undefined);
    cancelPendingScroll();
    scrollCtrlRef.current = createChatScrollController({ initialPinned: false });
    openedRef.current = false;
    setShowScrollBtn(false);
    setScrolledPastTitle(false);
  }, [id, cancelPendingScroll]);

  const liveSteps = state.liveSteps?.[id];
  // Live steps go away after a resync and once a task has long ended; read the record again then.
  const hasLiveSteps = liveSteps !== undefined;
  const hadLiveStepsRef = useRef(hasLiveSteps);
  useEffect(() => {
    if (hadLiveStepsRef.current && !hasLiveSteps) loadDetails();
    hadLiveStepsRef.current = hasLiveSteps;
  }, [hasLiveSteps, loadDetails]);
  const steps = useMemo(() => mergeTaskSteps(fetchedSteps, liveSteps), [fetchedSteps, liveSteps]);
  const taskDrafts = useTaskDrafts(id);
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
              : t('nav.chat');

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
      router.replace('/');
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
    requestHomePage(from === 'today' ? 'today' : 'chat');
    router.replace('/');
  };

  const cycleThread = useCallback(
    (delta: 1 | -1) => {
      if (!task) return;
      const nextId = cycleThreadTarget(task.id, state.tasks, delta);
      if (nextId === null) {
        router.navigate('/');
      } else if (nextId !== task.id) {
        router.replace({
          pathname: '/tasks/[id]',
          params: { id: nextId, from: from ?? 'chat' },
        });
      }
    },
    [task, state.tasks, router, from],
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
    return otherRuntime(
      task,
      (state.settings?.workers.runtimes ?? []).filter((w) => !w.unavailable).map((w) => w.name),
    );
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

  const sessionStream = useMemo(
    () => (task ? buildTaskSessionStream({ task, turns, steps, drafts: taskDrafts }) : undefined),
    [task, turns, steps, taskDrafts],
  );
  const processSteps = useMemo(
    () => filterProcessSteps(steps ?? [], sessionStream),
    [steps, sessionStream],
  );
  const liveStepOutputs = useMemo(() => {
    const map: Record<number, string> = {};
    for (const entry of sessionStream?.turns ?? []) {
      for (const block of entry.blocks) {
        if (block.kind === 'tool-group' && block.liveOutputs) {
          Object.assign(map, block.liveOutputs);
        }
      }
    }
    return map;
  }, [sessionStream]);
  const canCleanWorkspace =
    Boolean(task) &&
    over &&
    (task!.workspaceState === 'active' ||
      task!.workspaceState === 'kept-unpushed' ||
      task!.workspaceState === 'kept-dirty');
  const isStandaloneDirty = Boolean(
    task &&
    task.status !== 'done' &&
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
  const hasStreamProse = Boolean(
    sessionStream?.turns.some((entry) => selectMainStreamBlocks(entry).blocks.length > 0),
  );
  const showStoppedResearchFindings = Boolean(
    task && researchData?.findings?.length && task.status === 'stopped' && !hasStreamProse,
  );
  // The last result stays with the turn it came from until a newer one is there.
  const openAfterCards = task ? resultCardsTurn(task, sessionStream?.turns ?? []) : undefined;
  const cardsTurn = openAfterCards ?? sessionStream?.turns.at(-1)?.turn.num;
  // Always in the stream under one key, so moving to a newer turn never closes a diff being read.
  const resultCards = task && (
    <Fragment key="result-cards">
      {showStoppedResearchFindings && researchData && <ResearchFindingsBlock data={researchData} />}
      {task.repositories?.length ? (
        <TaskReposBlock task={task} files={parsedDiff?.files ?? (diff ? [] : undefined)} />
      ) : null}
      {effectiveDiff && parsedDiff && (
        <DiffView
          taskId={task.id}
          diff={effectiveDiff}
          parsed={parsedDiff}
          borderless
          surface="page"
        />
      )}
      {!effectiveDiff && (
        <TaskOutputFilesBlock
          taskId={task.id}
          files={taskOutputFiles(task, files)}
          imageSource={(path) => taskOutputImageSource(task.id, path)}
          onPreviewImage={setPreviewSrc}
        />
      )}
      {researchData && (
        <ResearchSourcesBlock
          taskId={task.id}
          data={researchData}
          canPreviewWorkspace={task.workspaceState !== 'cleaned' && task.canRunAgain !== false}
          hasRepository={Boolean(task.repository)}
          workspaceFiles={files}
          collapsedByDefault={
            openAfterCards !== undefined ||
            task.status === 'done' ||
            task.status === 'waiting' ||
            task.status === 'failed'
          }
          resetKey={task.id}
        />
      )}
    </Fragment>
  );
  const workspaceNoticeText =
    task && showWorkspaceRow
      ? over && task.workspaceState === 'cleaned' && task.canRunAgain !== false
        ? t('task.workspaceCleaned')
        : task.status !== 'stopped' && task.workspaceState === 'kept-unpushed'
          ? t('task.workspaceKeptUnpushed')
          : task.status !== 'stopped' && task.workspaceState === 'kept-dirty'
            ? t('task.workspaceKeptDirty')
            : undefined
      : undefined;

  return (
    <MobileMarkdownMediaProvider value={markdownMedia}>
      <Stack.Screen
        options={{
          headerShown: true,
          title: '',
          headerStyle: { backgroundColor: theme.color['surface.page'] },
          headerShadowVisible: false,
          ...(scrolledPastTitle && task
            ? {
                headerTitle: () => (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={t('task.p4.scrollToTop')}
                    onPress={scrollToTop}
                    style={[
                      styles.inlineRow,
                      {
                        minHeight: theme.size.touch,
                        gap: theme.space['2'],
                        maxWidth: 220,
                        paddingHorizontal: theme.space['2'],
                      },
                    ]}
                  >
                    <StatusMark status={task.status} />
                    <Text
                      numberOfLines={1}
                      style={[
                        textStyle(theme, 'secondary', 'semibold'),
                        { color: theme.color['text.primary'], flexShrink: 1 },
                      ]}
                    >
                      {task.title}
                    </Text>
                  </Pressable>
                ),
              }
            : {}),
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
                (!isPendingNextTask(task) || pendingHandover(task)) &&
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

      <KeyboardContainer style={{ backgroundColor: theme.color['surface.page'] }}>
        {scrolledPastTitle && (
          <View style={{ height: StyleSheet.hairlineWidth, backgroundColor: theme.color.line }} />
        )}
        <View style={styles.flex1}>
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
              const nextScrolled = contentOffset.y > 48;
              setScrolledPastTitle((prev) => (prev === nextScrolled ? prev : nextScrolled));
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
                <Card>
                  <EmptyState icon={MagnifyingGlassMinus} title={t('task.missing')} />
                </Card>
              )
            ) : (
              <>
                {/* 1. Title + compact DESIGN §4 header metadata line + collapsible details disclosure */}
                <View style={{ gap: theme.space['2'] }}>
                  <Text
                    style={[
                      textStyle(theme, 'display', 'semibold'),
                      { color: theme.color['text.primary'] },
                    ]}
                  >
                    {task.title}
                  </Text>

                  <View style={[styles.chipWrap, { columnGap: theme.space['3'], rowGap: 0 }]}>
                    <View
                      style={[
                        styles.inlineRow,
                        { minHeight: theme.size.touch, gap: theme.space['2'] },
                      ]}
                    >
                      <StatusMark status={task.status} />
                      <Text
                        style={[textStyle(theme, 'secondary', 'medium'), { color: statusColor }]}
                      >
                        {statusLabel}
                      </Text>
                    </View>
                    <Text
                      style={[
                        textStyle(theme, 'secondary', 'regular'),
                        { color: theme.color['text.secondary'] },
                      ]}
                    >
                      {taskLineup(task) ? <TaskLineup task={task} /> : runtimeLabel}
                    </Text>
                    <Text
                      style={[
                        textStyle(theme, 'secondary', 'regular'),
                        { color: theme.color['text.secondary'], fontVariant: ['tabular-nums'] },
                      ]}
                    >
                      {formatHeaderTime(task, steps, now)}
                    </Text>
                    {processSteps.length > 0 && (
                      <MobileTaskStepsInfoRow
                        variant="inline"
                        taskFailed={task.status === 'failed'}
                        steps={processSteps}
                        liveOutputs={liveStepOutputs}
                        headings={agentTurnHeadings(task, turns ?? [], now)}
                      />
                    )}
                    <Pressable
                      accessibilityRole="button"
                      accessibilityState={{ expanded: detailsOpen }}
                      hitSlop={8}
                      onPress={() => setDetailsOpen((open) => !open)}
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
                          { color: theme.color['text.secondary'] },
                        ]}
                      >
                        {t('task.p4.details')}
                      </Text>
                      <View style={detailsOpen ? styles.rotated : undefined}>
                        <CaretDown size={12} color={theme.color['text.muted']} />
                      </View>
                    </Pressable>
                  </View>

                  {workspaceNoticeText && (
                    <Text
                      style={[
                        textStyle(theme, 'caption', 'regular'),
                        { color: theme.color['text.muted'] },
                      ]}
                    >
                      {workspaceNoticeText}
                    </Text>
                  )}

                  {detailsOpen && (
                    <Card style={{ overflow: 'hidden' }}>
                      {/* Target workspace / repository */}
                      <View
                        style={[
                          styles.inlineRow,
                          styles.spaceBetween,
                          {
                            minHeight: theme.size.touch,
                            paddingHorizontal: theme.space['4'],
                            paddingVertical: theme.space['2'],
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
                          {t('task.p4.workspaceLabel')}
                        </Text>
                        {githubRepo ? (
                          <Pressable
                            accessibilityRole="link"
                            onPress={() => void Linking.openURL(`https://github.com/${githubRepo}`)}
                            style={[
                              styles.inlineRow,
                              { gap: theme.space['1'], flexShrink: 1, minHeight: theme.size.touch },
                            ]}
                          >
                            <Text
                              numberOfLines={1}
                              ellipsizeMode="middle"
                              style={[
                                monoStyle(theme, 'secondary'),
                                { color: theme.color.accent, flexShrink: 1 },
                              ]}
                            >
                              {githubRepo}
                            </Text>
                            <ArrowSquareOut size={14} color={theme.color.accent} />
                          </Pressable>
                        ) : task.repository ? (
                          <Text
                            numberOfLines={1}
                            ellipsizeMode="middle"
                            style={[
                              monoStyle(theme, 'secondary'),
                              { color: theme.color['text.primary'], flexShrink: 1 },
                            ]}
                          >
                            {repositoryLabel(task.repository)}
                          </Text>
                        ) : task.repositories?.length ? (
                          <Text
                            numberOfLines={1}
                            style={[
                              textStyle(theme, 'secondary', 'regular'),
                              { color: theme.color['text.primary'], flexShrink: 1 },
                            ]}
                          >
                            {task.project
                              ? t('task.repos.whereProject', {
                                  project: task.project,
                                  count: task.repositories.length,
                                })
                              : t('task.repos.where', { count: task.repositories.length })}
                          </Text>
                        ) : (
                          <Text
                            style={[
                              textStyle(theme, 'secondary', 'regular'),
                              { color: theme.color['text.secondary'] },
                            ]}
                          >
                            {t('task.standaloneWorkspace')}
                          </Text>
                        )}
                      </View>

                      {/* Worker & sandbox note */}
                      {limitNote && (
                        <View
                          style={{
                            borderTopWidth: StyleSheet.hairlineWidth,
                            borderTopColor: theme.color.line,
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
                              {t('task.workerLabel')}
                            </Text>
                            <Pressable
                              accessibilityRole="button"
                              accessibilityState={{ expanded: limitOpen }}
                              accessibilityLabel={t('task.p4.mandateNoteToggle')}
                              onPress={() => setLimitOpen((v) => !v)}
                              style={[
                                styles.inlineRow,
                                {
                                  minHeight: theme.size.touch,
                                  gap: theme.space['1'],
                                  flexShrink: 1,
                                },
                              ]}
                            >
                              <Text
                                numberOfLines={1}
                                style={[
                                  textStyle(theme, 'secondary', 'regular'),
                                  { color: theme.color['text.primary'], flexShrink: 1 },
                                ]}
                              >
                                {taskLineup(task) ? <TaskLineup task={task} /> : runtimeLabel}
                              </Text>
                              <Info size={16} color={theme.color['text.muted']} />
                            </Pressable>
                          </View>
                          {limitOpen && (
                            <Text
                              style={[
                                textStyle(theme, 'caption', 'regular'),
                                {
                                  color: theme.color['text.secondary'],
                                  paddingBottom: theme.space['1'],
                                },
                              ]}
                            >
                              {limitNote}
                            </Text>
                          )}
                        </View>
                      )}

                      {/* Branch with copy */}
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

                      {/* Multi-turn count only (a single turn with context kept is ordinary, DESIGN 1.1) */}
                      {taskRounds(task) > 1 && (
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
                            {task.sessionKept
                              ? `${t('task.p4.turnsCount', { count: taskRounds(task) })} · ${t('task.p4.sessionKeptValue')}`
                              : t('task.p4.turnsCount', { count: taskRounds(task) })}
                          </Text>
                        </View>
                      )}

                      {task.usage && <MobileTaskUsageRow usage={task.usage} />}

                      {startupAudit && <MobileTaskStartupAuditRow entry={startupAudit} />}

                      {task.origin?.kind === 'assistant' &&
                        from !== 'chat' &&
                        from !== 'assistant' && (
                          <Pressable
                            accessibilityRole="link"
                            onPress={() => router.navigate('/')}
                            style={[
                              styles.inlineRow,
                              styles.spaceBetween,
                              {
                                minHeight: theme.size.touch,
                                paddingHorizontal: theme.space['4'],
                                borderTopWidth: StyleSheet.hairlineWidth,
                                borderTopColor: theme.color.line,
                                gap: theme.space['2'],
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
                            styles.spaceBetween,
                            {
                              minHeight: theme.size.touch,
                              paddingHorizontal: theme.space['4'],
                              borderTopWidth: StyleSheet.hairlineWidth,
                              borderTopColor: theme.color.line,
                              gap: theme.space['2'],
                            },
                          ]}
                        >
                          <Text
                            numberOfLines={1}
                            style={[
                              textStyle(theme, 'secondary', 'medium'),
                              styles.flex1,
                              { color: theme.color.accent },
                            ]}
                          >
                            {task.origin.label}
                          </Text>
                          <ArrowSquareOut size={16} color={theme.color.accent} />
                        </Pressable>
                      )}
                    </Card>
                  )}
                </View>

                {/* 2. Top Watchdog Alert */}
                {watchdogAlert && <WatchdogBanner alert={watchdogAlert} />}

                {/* 3. Unified Single-Session Chronological Stream (Turn 1 = Turn 2+, Conversation-aligned) */}
                <View style={{ gap: theme.space['4'] }}>
                  {assignmentGroups(task, sessionStream?.turns ?? [], now).map(
                    (group, groupIdx) => {
                      // Under a finished part rather than in it, so they stay in view when it folds.
                      const cardsFollowPart =
                        group.finished !== undefined && group.turns.at(-1)?.turn.num === cardsTurn;
                      return (
                        // Which parts are over is known once the turns are read, so a page opens with
                        // them folded.
                        <Fragment key={`${turns ? 'read' : 'reading'}-${group.key}`}>
                          {/* What the person asked for stays in view when the part below it folds. */}
                          {group.part && group.turns[0]?.isFirst && (
                            <MobileTaskTurnUserBubble
                              task={task}
                              turn={group.turns[0].turn}
                              isFirst
                              attachmentSource={attachmentSource}
                              onPreviewImage={setPreviewSrc}
                            />
                          )}
                          <MobileAssignmentSection group={group} divided={groupIdx > 0}>
                            {group.turns.flatMap((entry, position) => {
                              const startsPart = group.part !== undefined && position === 0;
                              const { turn, isFirst, isInFlight } = entry;
                              const { blocks: visibleBlocks, conclusionId } =
                                selectMainStreamBlocks(entry);
                              const hasStreamingText = visibleBlocks.some(
                                (b) => b.kind === 'text' && b.streaming,
                              );
                              const livePhase = isInFlight
                                ? resolveTaskLivePhase({
                                    task,
                                    steps,
                                    drafts: taskDrafts,
                                    turn: turn.num,
                                  })
                                : undefined;
                              const liveActivity = isInFlight
                                ? deriveLiveTurnActivity(entry)
                                : undefined;
                              const showLiveIndicator = Boolean(
                                isInFlight &&
                                livePhase &&
                                (!hasStreamingText || livePhase.hasRunningTool),
                              );
                              const turnStartedAt = task.startedAt ?? turn.at ?? task.createdAt;
                              const startedMs = Date.parse(turnStartedAt);
                              const liveDelayMs = Number.isFinite(startedMs)
                                ? Math.max(0, 2500 - Math.max(0, now - startedMs))
                                : 2500;

                              const shown = (
                                <View
                                  key={turn.num}
                                  style={[
                                    { gap: theme.space['3'] },
                                    !isFirst && !startsPart
                                      ? {
                                          borderTopWidth: StyleSheet.hairlineWidth,
                                          borderTopColor: theme.color.line,
                                          paddingTop: theme.space['4'],
                                        }
                                      : undefined,
                                  ]}
                                >
                                  {!(startsPart && isFirst) && !isAssignmentPrompt(task, turn) && (
                                    <MobileTaskTurnUserBubble
                                      task={task}
                                      turn={turn}
                                      isFirst={isFirst}
                                      attachmentSource={attachmentSource}
                                      onPreviewImage={setPreviewSrc}
                                    />
                                  )}

                                  {turn.stopped && (
                                    <Text
                                      style={[
                                        textStyle(theme, 'caption', 'regular'),
                                        { color: theme.color['text.muted'] },
                                      ]}
                                    >
                                      {task.status === 'done'
                                        ? t('task.turn.stoppedPriorKept')
                                        : t('task.turn.stoppedBadge')}
                                    </Text>
                                  )}

                                  {turn.sessionFresh && !startsPart && (
                                    <Text
                                      style={[
                                        textStyle(theme, 'caption', 'regular'),
                                        { color: theme.color['text.muted'] },
                                      ]}
                                    >
                                      {t('task.turnSessionFreshNotice')}
                                    </Text>
                                  )}

                                  {visibleBlocks.map((block) => {
                                    const isConclusion =
                                      block.kind === 'text' &&
                                      !block.streaming &&
                                      block.id === conclusionId;
                                    const turnTokens =
                                      !isInFlight && turn.usage?.reported && turn.usage.total > 0
                                        ? t('task.usage.turnTokens', {
                                            tokens: formatTokens(turn.usage.total),
                                          })
                                        : undefined;
                                    const item = (
                                      <MobileTaskSessionBlockItem
                                        key={block.id}
                                        block={block}
                                        isTurnConclusion={isConclusion}
                                        footerMeta={isConclusion ? turnTokens : undefined}
                                      />
                                    );
                                    return isConclusion &&
                                      turns &&
                                      turn.num === turns.at(-1)?.num ? (
                                      <View key={block.id} ref={answerRef} onLayout={openAtAnswer}>
                                        {item}
                                      </View>
                                    ) : (
                                      item
                                    );
                                  })}

                                  {turn.outputImages && turn.outputImages.length > 0 && (
                                    <MobileAttachmentGallery
                                      align="start"
                                      sources={turn.outputImages.map((img) =>
                                        taskOutputImageSource(task.id, img.path),
                                      )}
                                      onPreview={setPreviewSrc}
                                    />
                                  )}

                                  {showLiveIndicator && livePhase && (
                                    <ConversationLiveIndicator
                                      phase={livePhase}
                                      step={taskLine(task)}
                                      since={turnStartedAt}
                                      delayMs={liveDelayMs}
                                    />
                                  )}

                                  {liveActivity && (
                                    <MobileTaskLiveActivityStrip
                                      activity={liveActivity}
                                      onOpenAllSteps={
                                        processSteps.length > 0
                                          ? () => setDetailsOpen(true)
                                          : undefined
                                      }
                                    />
                                  )}

                                  {!isInFlight &&
                                    !conclusionId &&
                                    turn.usage?.reported &&
                                    turn.usage.total > 0 && (
                                      <Text
                                        style={[
                                          textStyle(theme, 'caption', 'regular'),
                                          { color: theme.color['text.muted'] },
                                        ]}
                                      >
                                        {t('task.usage.turnTokens', {
                                          tokens: formatTokens(turn.usage.total),
                                        })}
                                      </Text>
                                    )}
                                </View>
                              );
                              return !cardsFollowPart && turn.num === cardsTurn
                                ? [shown, resultCards]
                                : [shown];
                            })}
                          </MobileAssignmentSection>
                          {cardsFollowPart && resultCards}
                        </Fragment>
                      );
                    },
                  )}
                </View>

                {/* Queued follow-up bubbles */}
                {task.queued && task.queued.length > 0 && client && (
                  <View style={{ gap: theme.space['3'] }}>
                    {task.queued.map((item) => {
                      const qAtts = item.attachments ?? [];
                      const qImages = qAtts
                        .filter((att) => isImageAttachmentMeta(att))
                        .map((att) => attachmentSource(att.id));
                      const qFiles = qAtts.filter((att) => !isImageAttachmentMeta(att));
                      return (
                        <View key={item.id} style={[styles.userWrap, { gap: theme.space['1'] }]}>
                          {qImages.length > 0 && (
                            <MobileAttachmentGallery
                              sources={qImages}
                              onPreview={setPreviewSrc}
                              align="end"
                            />
                          )}
                          {qFiles.length > 0 && (
                            <MobileFileAttachmentPills files={qFiles} align="end" />
                          )}
                          {Boolean(item.text.trim()) && (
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
                          )}
                          <View style={[styles.inlineRow, { gap: theme.space['2'] }]}>
                            <Text
                              style={[
                                textStyle(theme, 'caption', 'regular'),
                                { color: theme.color['text.muted'] },
                              ]}
                            >
                              {t('task.queuedLabel')}
                            </Text>
                            {!worksTogether(task) && (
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
                            )}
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
                      );
                    })}
                  </View>
                )}

                {/* 4. Bottom-Anchored Action & Closure Zone (directly below the live stream, DESIGN 4) */}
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

                <MobileTaskNextCard task={task} offline={offline} />

                {task.status === 'failed' && (
                  <View style={{ gap: theme.space['2'] }}>
                    <SectionLabel text={t('task.p4.failedTitle')} />
                    <Card style={{ padding: theme.space['4'], gap: theme.space['3'] }}>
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
                        (((Boolean(task.canResume) || task.canRunAgain !== false) &&
                          Boolean(client)) ||
                          Boolean(otherWorker && showAsk && task.workspaceState === 'cleaned') ||
                          Boolean(failedStep?.detail)) && (
                          <View style={[styles.chipWrap, { gap: theme.space['2'] }]}>
                            {Boolean(task.canResume) && client ? (
                              <Button
                                variant="primary"
                                disabled={actionBusy !== undefined}
                                onPress={actionSettle.guard(
                                  () => void runAction('resume', () => client.resumeTask(task.id)),
                                  { moves: true },
                                )}
                              >
                                {t('task.p4.resumeTask')}
                              </Button>
                            ) : (
                              task.canRunAgain !== false &&
                              client && (
                                <Button
                                  variant="primary"
                                  disabled={actionBusy !== undefined}
                                  onPress={actionSettle.guard(
                                    () =>
                                      void runAction('retry', () =>
                                        client.instructTask(
                                          task.id,
                                          undefined,
                                          task.sessionResumeFailed
                                            ? { freshSession: true }
                                            : undefined,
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
                              )
                            )}
                            {Boolean(task.canResume) && task.canRunAgain !== false && client && (
                              <Button
                                variant="secondary"
                                disabled={actionBusy !== undefined}
                                onPress={actionSettle.guard(
                                  () =>
                                    void runAction('retry', () =>
                                      client.instructTask(task.id, undefined, undefined),
                                    ),
                                  { moves: true },
                                )}
                              >
                                {t('task.p4.retry')}
                              </Button>
                            )}
                            {otherWorker &&
                              (task.canRunAgain !== false ||
                                (showAsk && task.workspaceState === 'cleaned')) && (
                                <Button
                                  variant="secondary"
                                  disabled={actionBusy !== undefined}
                                  loading={actionBusy === 'other'}
                                  onPress={actionSettle.guard(() => {
                                    if (task.canRunAgain !== false) {
                                      if (client)
                                        void runAction('other', () =>
                                          client.instructTask(task.id, undefined, {
                                            runtime: otherWorker,
                                          }),
                                        );
                                      return;
                                    }
                                    setAssistantPrefill(
                                      t('task.p4.tryOtherWorkerPrompt', {
                                        title: task.title,
                                        from: task.runtime,
                                        to: otherWorker,
                                        goal: task.goal,
                                      }),
                                      { kind: 'task', id: task.id, title: task.title },
                                    );
                                    router.navigate('/');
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
                    <Card style={{ padding: theme.space['4'], gap: theme.space['3'] }}>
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
              </>
            )}
          </ScrollView>

          {task && (
            <ScrollToBottomButton
              visible={showScrollBtn}
              onPress={() =>
                applyScrollDirective(scrollCtrlRef.current.onJumpToBottom(Date.now(), !over), true)
              }
            />
          )}
        </View>

        {task && (
          <View>
            <TaskComposer
              task={task}
              settle={actionSettle}
              onCycleThread={cycleThread}
              onSent={({ text: sentText, startedTurn, attachments: sentAttachments }) => {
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
                      {
                        num: lastNum + 1,
                        at: new Date().toISOString(),
                        prompt: sentText,
                        ...(sentAttachments ? { attachments: sentAttachments } : {}),
                      },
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
      <ImagePreviewModal source={previewSrc} onClose={() => setPreviewSrc(undefined)} />
    </MobileMarkdownMediaProvider>
  );
}

function MobileTaskStartupAuditRow({ entry }: { entry: AuditEntry }) {
  const theme = useTheme();
  const [open, setOpen] = useState(false);
  const reason = approvalReasonText(entry.reasonCode);
  const mode = approvalModeText(entry.approvalMode);
  const summary = mode ?? reason?.short;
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
      {reason ? (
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
      ) : (
        <View style={[styles.inlineRow, styles.spaceBetween, { minHeight: theme.size.touch }]}>
          <Text
            style={[textStyle(theme, 'secondary', 'regular'), { color: theme.color['text.muted'] }]}
          >
            {t('task.p4.proposalAuditLabel')}
          </Text>
          <Text
            numberOfLines={1}
            style={[
              textStyle(theme, 'secondary', 'medium'),
              { color: theme.color['text.primary'], flexShrink: 1 },
            ]}
          >
            {summary}
          </Text>
        </View>
      )}
      {open && reason && (
        <View
          style={{
            backgroundColor: theme.color['surface.sunken'],
            borderRadius: theme.radius.button,
            paddingHorizontal: theme.space['3'],
            paddingVertical: theme.space['2'],
            gap: theme.space['1'],
          }}
        >
          {mode && (
            <Text
              style={[
                textStyle(theme, 'caption', 'medium'),
                { color: theme.color['text.primary'] },
              ]}
            >
              {reason.short}
            </Text>
          )}
          <Text
            style={[
              textStyle(theme, 'caption', 'regular'),
              { color: theme.color['text.secondary'] },
            ]}
          >
            {reason.detail}
          </Text>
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
