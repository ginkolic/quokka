// Conversation pane for mobile (PRODUCT 6, DESIGN 2, 4, 8, 13; Today redesign §5.4, §4.4.4):
// top outline strip opening a day-grouped bottom sheet, offline top banner, accent.soft user
// bubbles, bubble-free 17px assistant replies with long-press paragraph quoting,
// Stop bar above the composer, queued message bubbles with 立即发送/撤回 guarded by useSettle,
// incomplete-reply retry, approval card outcome rows + back-to-card bar, and 6-line composer.
import {
  buildTaskCardSummary,
  chatAboutRef,
  cleanStepTitle,
  clockTime,
  dayHeading,
  dayKey,
  detectComposerTrigger,
  duration,
  ended,
  entryAt,
  extractMarkdownImageTargets,
  filterProjectCandidates,
  filterSkillCandidates,
  formatTaskStartedAt,
  groupConversation,
  hasChatRefs,
  isPendingNextTask,
  latestCompletedAssistantReplyMs,
  MAX_COMPOSER_SKILLS,
  messageQuoteTitle,
  requestStopReply,
  resolveComposerAction,
  resolveConversationActivities,
  resolveConversationTaskCards,
  resolveLiveReplyPhase,
  routineMessageKind,
  routinePreview,
  stripComposerTrigger,
  taskElapsedMs,
  taskLineSaysStatus,
  toNewChatMessageRefs,
  type ComposerTriggerMatch,
  type ConversationEntry,
  type ProjectRefCandidate,
  type ResolvedTaskResult,
} from '@quokka/client-core';
import type {
  Approval,
  ChatAbout,
  ChatActivity,
  ChatAttachment,
  ChatMessage,
  ChatRefs,
  Routine,
  SkillSummary,
  Task,
  TaskProposal,
} from '@quokka/protocol';
import { t } from '@quokka/strings';
import * as Haptics from 'expo-haptics';
import { useIsFocused, useRouter } from 'expo-router';
import {
  ArrowBendUpLeft,
  ArrowBendUpRight,
  BookOpenText,
  CalendarDots,
  CaretDown,
  CaretRight,
  ChatCircle,
  Check,
  Copy,
  Folder,
  GitBranch,
  ImageSquare,
  Info,
  LinkSimple,
  ListBullets,
  PaperPlaneTilt,
  Plus,
  Stop,
  X,
  XCircle,
} from 'phosphor-react-native';
import {
  Fragment,
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentRef,
} from 'react';
import {
  Keyboard,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { createChatScrollController, type ScrollDirective } from '../lib/chat-scroll.ts';
import {
  computeVisibleWindow,
  expandWindowByStep,
  expandWindowForIndex,
  INITIAL_VISIBLE_ENTRIES,
  shouldAutoFillShortWindow,
  shouldLoadOlderOnScroll,
} from '../lib/chat-window.ts';
import { copyToClipboard } from '../lib/clipboard.ts';
import {
  isImageAttachmentMeta,
  remoteAttachmentSource,
  type DraftImageAttachment,
  type MobileImageSource,
} from '../lib/images.ts';
import { extractH2Titles } from '../lib/markdown-ast.ts';
import { collectOrphanProposals, filterVisibleProposals } from '../lib/task-handoff.ts';
import { useMobileSmoothStream } from '../lib/use-smooth-stream.ts';
import { useAssistantDraft, useNow, useQuokka, useSettledCards } from '../state/quokka.tsx';
import { markMobileChatSeen } from '../state/since-left-seen.ts';
import { monoStyle, textStyle, useTheme } from '../theme/index.tsx';
import { ApprovalCard } from './approval-card.tsx';
import { ChatActivityGroup, ConversationLiveIndicator } from './chat-activity.tsx';
import {
  ComposerAttachmentFeedback,
  ComposerAttachmentModals,
  ComposerAttachmentStrip,
  MobileAttachmentGallery,
  MobileFileAttachmentPills,
  useMobileImageDraft,
} from './composer-attachments.tsx';
import { Markdown } from './markdown.tsx';
import { MobileMarkdownMediaProvider } from './markdown-context.tsx';
import { TaskHandoffList } from './task-handoff-card.tsx';
import { MobileTaskResultCard } from './task-result-card.tsx';
import { NavOrb, PullUpBar } from './thumb-nav.tsx';
import {
  bottomBarPadding,
  BottomSheet,
  Button,
  Card,
  CollapsibleText,
  EmptyState,
  KEYBOARD_DISMISS_MODE,
  KeyboardContainer,
  MetaLine,
  OfflineBanner,
  ScrollToBottomButton,
  SkeletonRows,
  shouldAnimateScroll,
  WorkingRing,
  StatusMark,
  useKeyboardVisible,
  usePrefersReducedMotion,
  useSettle,
  Welcome,
  type SettleGuard,
} from './ui.tsx';

interface Outgoing {
  key: number;
  confirmedId?: number;
  text: string;
  at: string;
  about?: ChatAbout;
  refs?: ChatRefs;
  previews?: MobileImageSource[];
}

type QueuedState = 'queued' | 'held' | 'offline';

interface QueuedMessage {
  id: number;
  text: string;
  about?: ChatAbout;
  refs?: ChatRefs;
  attachments?: { id: string; uri: string }[];
  state: QueuedState;
}

interface MobileOutlineBaseGroup {
  entryId: number;
  title: string;
  at: string;
  assistantTexts: string[];
}

interface MobileOutlineGroup {
  entryId: number;
  title: string;
  day?: string;
  sections: string[];
}

interface PassagePick {
  messageId: number;
  text: string;
}

const EMPTY_TASKS: Task[] = [];
const EMPTY_PROPOSALS: readonly TaskProposal[] = [];

/**
 * Isolated live streaming reply on mobile: subscribes directly to the DraftStore and smooths text
 * at ~30fps so token bursts never re-render historical rows, Today, or navigation chrome.
 */
const MobileLiveReply = memo(function MobileLiveReply({
  livePrefixActivity,
  replyStartedAt,
  replying,
  offline,
  visibleLiveTaskIds,
  tasks,
  tasksById,
  now,
}: {
  livePrefixActivity: readonly ChatActivity[];
  replyStartedAt: number | undefined;
  replying: boolean;
  offline: boolean;
  visibleLiveTaskIds: string[];
  tasks: Task[];
  tasksById: ReadonlyMap<string, Task>;
  now: number;
}) {
  const theme = useTheme();
  const liveDraft = useAssistantDraft();
  const rawLiveActivities = useMemo(
    () => [...livePrefixActivity, ...(liveDraft.activity ?? [])],
    [livePrefixActivity, liveDraft.activity],
  );
  const livePhase = useMemo(() => resolveLiveReplyPhase(rawLiveActivities), [rawLiveActivities]);
  const smoothDraft = useMobileSmoothStream(liveDraft.text, replying && !offline);

  return (
    <View style={{ gap: theme.space['4'] }}>
      {Boolean(smoothDraft) ? (
        <View style={{ gap: theme.space['2'] }}>
          <Markdown reading streaming showCaret={!offline && !livePhase.hasRunningTool}>
            {smoothDraft}
          </Markdown>
          {!offline && livePhase.hasRunningTool && (
            <ConversationLiveIndicator phase={livePhase} since={replyStartedAt} />
          )}
        </View>
      ) : (
        !offline && <ConversationLiveIndicator phase={livePhase} since={replyStartedAt} />
      )}
      {offline && Boolean(liveDraft.text) && (
        <Text
          style={[textStyle(theme, 'secondary', 'regular'), { color: theme.color['text.muted'] }]}
        >
          {t('chat.live.offlineCut')}
        </Text>
      )}
      {visibleLiveTaskIds.length > 0 && (
        <TaskLinks ids={visibleLiveTaskIds} tasks={tasks} tasksById={tasksById} now={now} />
      )}
    </View>
  );
});

/** Build lightweight outline entries on mount without lexing Markdown or computing day labels. */
function buildMobileOutlineBase(
  entries: readonly ConversationEntry[],
  cardsByMessageId: ReadonlyMap<number, ResolvedTaskResult>,
): MobileOutlineBaseGroup[] {
  const groups: MobileOutlineBaseGroup[] = [];
  for (const entry of entries) {
    const at = entryAt(entry);
    if (entry.kind === 'message' && entry.message.role === 'user') {
      const title =
        entry.message.text.replace(/\s+/g, ' ').trim() ||
        (entry.message.attachments?.length
          ? t('assistant.imageCount', { count: entry.message.attachments.length })
          : t('assistant.messageRole.user'));
      groups.push({
        entryId: entry.message.id,
        title,
        at,
        assistantTexts: [],
      });
    } else if (entry.kind === 'assistant' && entry.text) {
      const current = groups.at(-1);
      if (current) current.assistantTexts.push(entry.text);
    } else if (
      entry.kind === 'message' &&
      entry.message.role === 'assistant' &&
      entry.message.text
    ) {
      const current = groups.at(-1);
      if (current) current.assistantTexts.push(entry.message.text);
    } else if (
      entry.kind === 'message' &&
      entry.message.role === 'notice' &&
      entry.message.routineId
    ) {
      groups.push({
        entryId: entry.message.id,
        title: entry.message.routineTitle || t('source.routine'),
        at,
        assistantTexts: [],
      });
    } else if (entry.kind === 'message') {
      const resolved = cardsByMessageId.get(entry.message.id);
      if (resolved) {
        groups.push({
          entryId: entry.message.id,
          title: resolved.task.title || t('assistant.taskCard.label'),
          at,
          assistantTexts: [],
        });
      }
    }
  }
  return groups;
}

/** Lazily materialize day headings and H2 sections only when the outline sheet is open. */
function materializeMobileOutline(
  baseGroups: readonly MobileOutlineBaseGroup[],
  now: number,
  liveDraft?: string,
): MobileOutlineGroup[] {
  const groups: MobileOutlineGroup[] = [];
  let lastDay = '';
  for (const base of baseGroups) {
    const dk = dayKey(base.at);
    const dayLabel = dk !== lastDay ? dayHeading(base.at, now) : undefined;
    lastDay = dk;
    const sections: string[] = [];
    for (const text of base.assistantTexts) {
      sections.push(...extractH2Titles(text));
    }
    groups.push({
      entryId: base.entryId,
      title: base.title,
      ...(dayLabel ? { day: dayLabel } : {}),
      sections,
    });
  }
  if (liveDraft) {
    const current = groups.at(-1);
    if (current) current.sections.push(...extractH2Titles(liveDraft));
  }
  return groups;
}

const DayDivider = memo(function DayDivider({ label }: { label: string }) {
  const theme = useTheme();
  return (
    <View style={[styles.dayDivider, { gap: theme.space['3'], paddingVertical: theme.space['1'] }]}>
      <View style={[styles.dayLine, { backgroundColor: theme.color.line }]} />
      <Text style={[textStyle(theme, 'caption', 'regular'), { color: theme.color['text.muted'] }]}>
        {label}
      </Text>
      <View style={[styles.dayLine, { backgroundColor: theme.color.line }]} />
    </View>
  );
});

function MessageActions({
  text,
  onReply,
  tightTop = false,
}: {
  text?: string;
  onReply?: () => void;
  tightTop?: boolean;
}) {
  const theme = useTheme();
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  const handleCopy = useCallback(() => {
    if (!text) return;
    void copyToClipboard(text).then((direct) => {
      if (!direct) return;
      setCopied(true);
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => setCopied(false), 1800);
    });
  }, [text]);

  if (!text && !onReply) return null;

  return (
    <View
      style={[
        styles.inlineRow,
        {
          gap: theme.space['3'],
          marginLeft: -theme.space['2'],
          ...(tightTop ? { marginTop: -theme.space['3'] } : {}),
        },
      ]}
    >
      {Boolean(text) && (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={copied ? t('assistant.copied') : t('assistant.copyFull')}
          hitSlop={6}
          onPress={handleCopy}
          style={({ pressed }) => ({
            width: 32,
            height: 32,
            borderRadius: theme.radius.row,
            alignItems: 'center',
            justifyContent: 'center',
            opacity: pressed ? 0.65 : 1,
          })}
        >
          {copied ? (
            <Check size={16} color={theme.color['status.done']} />
          ) : (
            <Copy size={16} color={theme.color['text.muted']} />
          )}
        </Pressable>
      )}
      {onReply && (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t('assistant.reply')}
          hitSlop={6}
          onPress={onReply}
          style={({ pressed }) => ({
            width: 32,
            height: 32,
            borderRadius: theme.radius.row,
            alignItems: 'center',
            justifyContent: 'center',
            opacity: pressed ? 0.65 : 1,
          })}
        >
          <ArrowBendUpLeft size={16} color={theme.color['text.muted']} />
        </Pressable>
      )}
    </View>
  );
}

function IncompleteReplyRow({
  reason,
  disabled,
  onRetry,
}: {
  reason: string;
  disabled: boolean;
  onRetry: () => void;
}) {
  const theme = useTheme();
  const label = reason.trim()
    ? t('chat.failed.withReason', { reason: reason.trim() })
    : t('chat.failed.prefix');
  return (
    <View style={[styles.inlineRow, { gap: theme.space['2'], flexWrap: 'wrap' }]}>
      <XCircle size={20} color={theme.color['status.failed']} />
      <View style={styles.flex1}>
        <CollapsibleText
          text={label}
          maxLines={3}
          maxChars={180}
          style={[textStyle(theme, 'body', 'regular'), { color: theme.color['status.failed'] }]}
        />
      </View>
      <Button variant="secondary" disabled={disabled} onPress={onRetry}>
        {t('chat.failed.retry')}
      </Button>
    </View>
  );
}

function ConversationSettledRow({ approval }: { approval: Approval }) {
  const theme = useTheme();
  const approved = approval.state === 'approved';
  const denied = approval.state === 'denied';
  const time = approval.decidedAt ? clockTime(approval.decidedAt) : '';
  const headline = approved
    ? time
      ? t('chat.approval.settledApproved', { what: approval.what, time })
      : approval.what
    : denied
      ? t('chat.approval.settledDenied')
      : approval.state === 'expired'
        ? t('approval.settled.expired')
        : approval.decidedBy === 'cancelled'
          ? t('approval.settled.cancelled')
          : approval.decidedBy === 'restart'
            ? t('approval.settled.restart')
            : t('approval.settled.stale');

  return (
    <View
      style={{
        backgroundColor: theme.color['surface.sunken'],
        borderRadius: theme.radius.card,
        paddingHorizontal: theme.space['4'],
        paddingVertical: theme.space['3'],
        gap: theme.space['1'],
      }}
    >
      <View style={[styles.inlineRow, { gap: theme.space['2'] }]}>
        {approved && <Check size={16} color={theme.color['status.done']} />}
        <Text
          numberOfLines={2}
          style={[
            textStyle(theme, 'secondary', 'medium'),
            styles.flex1,
            { color: approved ? theme.color['status.done'] : theme.color['text.secondary'] },
          ]}
        >
          {headline}
        </Text>
      </View>
      {Boolean(approval.preview) && (
        <Text
          numberOfLines={3}
          style={[
            textStyle(theme, 'secondary', 'regular'),
            { color: theme.color['text.secondary'] },
          ]}
        >
          {approval.preview}
        </Text>
      )}
    </View>
  );
}

function RefsLine({ refs }: { refs: ChatRefs }) {
  const theme = useTheme();
  const skills = refs.skills ?? [];
  if (!refs.project && skills.length === 0) return null;
  return (
    <View
      style={{
        flexDirection: 'row',
        flexWrap: 'wrap',
        justifyContent: 'flex-end',
        gap: theme.space['2'],
        maxWidth: '85%',
      }}
    >
      {refs.project && (
        <View style={[styles.inlineRow, { gap: theme.space['1'] }]}>
          {refs.project.kind === 'project' ? (
            <Folder size={14} color={theme.color['text.muted']} />
          ) : (
            <GitBranch size={14} color={theme.color['text.muted']} />
          )}
          <Text
            numberOfLines={1}
            style={[textStyle(theme, 'caption', 'regular'), { color: theme.color['text.muted'] }]}
          >
            {refs.project.kind === 'project'
              ? t('chat.refs.projectLine', { name: refs.project.name })
              : t('chat.refs.repoLine', { name: refs.project.name })}
          </Text>
        </View>
      )}
      {skills.map((skill) => (
        <View key={skill.id} style={[styles.inlineRow, { gap: theme.space['1'] }]}>
          <BookOpenText size={14} color={theme.color['text.muted']} />
          <Text
            numberOfLines={1}
            style={[textStyle(theme, 'caption', 'regular'), { color: theme.color['text.muted'] }]}
          >
            {t('chat.refs.skillLine', { name: skill.name })}
          </Text>
        </View>
      ))}
    </View>
  );
}

function AboutLine({
  about,
  canJump,
  onJumpToMessage,
}: {
  about: ChatAbout;
  canJump?: boolean;
  onJumpToMessage?: (messageId: number) => void;
}) {
  const theme = useTheme();
  const router = useRouter();
  if (about.kind === 'message') {
    const targetId = Number(about.id);
    if (canJump && onJumpToMessage && Number.isSafeInteger(targetId) && targetId > 0) {
      return (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t('chat.reply.jumpToQuote')}
          hitSlop={8}
          onPress={() => onJumpToMessage(targetId)}
          style={({ pressed }) => [
            styles.inlineRow,
            {
              gap: theme.space['2'],
              maxWidth: '85%',
              minHeight: theme.size.touch,
              opacity: pressed ? 0.65 : 1,
            },
          ]}
        >
          <ArrowBendUpLeft size={16} color={theme.color['text.secondary']} />
          <Text
            numberOfLines={1}
            style={[
              textStyle(theme, 'secondary', 'regular'),
              { flexShrink: 1, color: theme.color['text.secondary'] },
            ]}
          >
            {about.title}
          </Text>
        </Pressable>
      );
    }
    return (
      <View style={[styles.inlineRow, { gap: theme.space['2'], maxWidth: '85%' }]}>
        <ArrowBendUpLeft size={16} color={theme.color['text.muted']} />
        <Text
          numberOfLines={1}
          style={[
            textStyle(theme, 'secondary', 'regular'),
            { flexShrink: 1, color: theme.color['text.muted'] },
          ]}
        >
          {about.title}
        </Text>
      </View>
    );
  }
  const onPress = () => {
    if (about.kind === 'task') {
      router.push({ pathname: '/tasks/[id]', params: { id: about.id, from: 'chat' } });
      return;
    }
    router.push({
      pathname: '/needs-you',
      ...(about.kind === 'approval' ? { params: { approval: about.id } } : {}),
    });
  };
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={t('assistant.openAbout', { title: about.title })}
      hitSlop={8}
      onPress={onPress}
      style={[styles.inlineRow, { gap: theme.space['1'], maxWidth: '85%' }]}
    >
      <LinkSimple size={16} color={theme.color['text.muted']} />
      <Text
        numberOfLines={1}
        style={[
          textStyle(theme, 'caption', 'regular'),
          { flexShrink: 1, color: theme.color['text.muted'] },
        ]}
      >
        {t('assistant.about', { title: about.title })}
      </Text>
    </Pressable>
  );
}

function TaskLinks({
  ids,
  tasks,
  tasksById,
  now,
  offline = false,
  onContinueTask,
}: {
  ids: string[] | undefined;
  tasks: readonly Task[];
  tasksById?: ReadonlyMap<string, Task> | undefined;
  now: number;
  offline?: boolean | undefined;
  onContinueTask?: ((task: Task) => void) | undefined;
}) {
  const theme = useTheme();
  const router = useRouter();
  const found = (ids ?? []).flatMap((id) => {
    if (tasksById) {
      const hit = tasksById.get(id);
      return hit ? [hit] : [];
    }
    return tasks.filter((tk) => tk.id === id);
  });
  if (found.length === 0) return null;

  const renderLiveRow = (task: Task, idx: number) => {
    const statusLabel = t(`task.status.${task.status}`);
    const showStatus = !taskLineSaysStatus(task);
    const stepText = task.currentStep
      ? cleanStepTitle(task.currentStep)
      : t('handoff.startedPreparing');
    const startedLabel = formatTaskStartedAt(task.createdAt || task.startedAt);
    const turnCount = task.turnCount ?? 1;
    const prLabel = buildTaskCardSummary(task).prLabel;
    const timeText = t(turnCount > 1 ? 'task.elapsedTurn' : 'task.elapsed', {
      time: duration(taskElapsedMs(task, now)),
    });
    return (
      <Pressable
        key={task.id}
        accessibilityRole="link"
        accessibilityLabel={t('task.card.openAria', { title: task.title })}
        {...(showStatus ? {} : { accessibilityValue: { text: statusLabel } })}
        onPress={() =>
          router.push({ pathname: '/tasks/[id]', params: { id: task.id, from: 'chat' } })
        }
        style={({ pressed }) => ({
          flexDirection: 'row',
          alignItems: 'flex-start',
          minHeight: theme.size.touch,
          gap: theme.space['3'],
          paddingHorizontal: theme.space['4'],
          paddingVertical: theme.space['3'],
          borderTopWidth: idx > 0 ? StyleSheet.hairlineWidth : 0,
          borderTopColor: theme.color.line,
          opacity: pressed ? 0.78 : 1,
        })}
      >
        <View style={{ marginTop: 4 }}>
          <StatusMark status={task.status} />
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
              {task.title}
            </Text>
            <CaretRight size={16} color={theme.color['text.muted']} />
          </View>
          {stepText && (
            <Text
              numberOfLines={1}
              style={[
                textStyle(theme, 'secondary', 'regular'),
                { color: theme.color['text.secondary'] },
              ]}
            >
              {stepText}
            </Text>
          )}
          <MetaLine
            items={[
              task.runtime,
              startedLabel,
              showStatus && statusLabel,
              turnCount > 1 && t('task.turnDivider', { num: turnCount }),
              prLabel,
              timeText,
            ]}
          />
        </View>
      </Pressable>
    );
  };

  if (found.every((task) => !ended(task) && !isPendingNextTask(task))) {
    return <Card style={styles.clip}>{found.map((task, idx) => renderLiveRow(task, idx))}</Card>;
  }
  return (
    <View style={{ gap: theme.space['2'] }}>
      {found.map((task) =>
        ended(task) || isPendingNextTask(task) ? (
          <MobileTaskResultCard
            key={task.id}
            task={task}
            now={now}
            offline={offline}
            {...(onContinueTask ? { onContinueTask } : {})}
          />
        ) : (
          <Card key={task.id} style={styles.clip}>
            {renderLiveRow(task, 0)}
          </Card>
        ),
      )}
    </View>
  );
}

function RoutineCheckNotice({ message, onReply }: { message: ChatMessage; onReply?: () => void }) {
  const theme = useTheme();
  const [open, setOpen] = useState(false);
  const hasInstruction = message.text.trim().length > 0;
  const title = message.routineTitle || t('routine.kind.check');

  const header = (
    <View
      style={[
        styles.inlineRow,
        styles.spaceBetween,
        {
          gap: theme.space['2'],
          paddingHorizontal: theme.space['3'],
          minHeight: theme.size.touch,
        },
      ]}
    >
      <View style={[styles.inlineRow, styles.flex1, { gap: theme.space['2'] }]}>
        <CalendarDots size={16} color={theme.color['text.muted']} />
        <Text
          numberOfLines={1}
          style={[
            textStyle(theme, 'secondary', 'medium'),
            styles.flex1,
            { color: theme.color['text.primary'] },
          ]}
        >
          {title}
        </Text>
      </View>
      <View style={[styles.inlineRow, { gap: theme.space['2'] }]}>
        <Text
          style={[
            textStyle(theme, 'caption', 'regular'),
            styles.tabular,
            { color: theme.color['text.muted'] },
          ]}
        >
          {clockTime(message.at)}
        </Text>
        {hasInstruction && (
          <View style={open ? styles.rotated : undefined}>
            <CaretDown size={16} color={theme.color['text.muted']} />
          </View>
        )}
      </View>
    </View>
  );

  return (
    <View
      style={{
        backgroundColor: theme.color['surface.sunken'],
        borderRadius: theme.radius.button,
      }}
    >
      {hasInstruction ? (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: open }}
          accessibilityLabel={t(
            open ? 'assistant.routine.hideInstruction' : 'assistant.routine.showInstruction',
          )}
          onPress={() => setOpen((v) => !v)}
        >
          {header}
        </Pressable>
      ) : (
        header
      )}
      {hasInstruction && open && (
        <View
          style={{
            borderTopWidth: StyleSheet.hairlineWidth,
            borderTopColor: theme.color.line,
            paddingHorizontal: theme.space['3'],
            paddingTop: theme.space['2'],
            paddingBottom: theme.space['3'],
            gap: theme.space['1'],
          }}
        >
          <Text
            style={[textStyle(theme, 'caption', 'medium'), { color: theme.color['text.muted'] }]}
          >
            {t('routines.instructionLabel')}
          </Text>
          <Text
            selectable
            style={[
              textStyle(theme, 'secondary', 'regular'),
              { color: theme.color['text.secondary'] },
            ]}
          >
            {message.text}
          </Text>
          {onReply && <MessageActions text={message.text} onReply={onReply} />}
        </View>
      )}
    </View>
  );
}

type ReplyTarget = {
  id: number;
  role: ChatMessage['role'];
  text?: string;
  routineTitle?: string;
};

const MessageRow = memo(function MessageRow({
  message,
  entryIndex,
  tasks,
  tasksById,
  taskLinkIds,
  resolvedTaskResult,
  routines,
  now,
  attachmentSource,
  canJump,
  onJumpToMessage,
  onReplyTarget,
  onContinueTask,
  onLongPressPassage,
  onRetryEntry,
  retryDisabled = false,
  onPreview,
  approvals,
  settledApprovals,
  resultCardTaskIds,
  replying = false,
  offline = false,
  settle,
}: {
  message: ChatMessage;
  entryIndex: number;
  tasks: readonly Task[];
  tasksById?: ReadonlyMap<string, Task> | undefined;
  taskLinkIds?: string[] | undefined;
  resolvedTaskResult?: ResolvedTaskResult | undefined;
  routines: Routine[] | undefined;
  now: number;
  attachmentSource: (id: string) => MobileImageSource;
  canJump?: (messageId: number) => boolean;
  onJumpToMessage?: (messageId: number) => void;
  onReplyTarget?: (target: ReplyTarget) => void;
  onContinueTask?: (task: Task) => void;
  onLongPressPassage?: (messageId: number, text: string) => void;
  onRetryEntry?: (entryIndex: number) => void;
  retryDisabled?: boolean;
  onPreview: (src: MobileImageSource) => void;
  approvals?: Readonly<Record<string, Approval>> | undefined;
  settledApprovals?: Readonly<Record<string, Approval>> | undefined;
  resultCardTaskIds?: ReadonlySet<string> | undefined;
  replying?: boolean;
  offline?: boolean;
  settle?: SettleGuard | undefined;
}) {
  const theme = useTheme();
  const handleLongPressBlock = useCallback(
    (txt: string) => onLongPressPassage?.(message.id, txt),
    [onLongPressPassage, message.id],
  );
  const handleReply = useCallback(() => {
    if (!onReplyTarget) return;
    if (message.role === 'notice' && message.routineId) {
      onReplyTarget({
        id: message.id,
        role: message.role,
        text: message.text,
        ...(message.routineTitle ? { routineTitle: message.routineTitle } : {}),
      });
    } else if (message.role === 'assistant') {
      onReplyTarget({
        id: message.id,
        role: 'assistant',
        ...(message.text ? { text: message.text } : {}),
      });
    }
  }, [
    onReplyTarget,
    message.id,
    message.role,
    message.routineId,
    message.routineTitle,
    message.text,
  ]);
  const handleRetry = useCallback(() => {
    onRetryEntry?.(entryIndex);
  }, [onRetryEntry, entryIndex]);
  const onReply =
    onReplyTarget &&
    ((message.role === 'notice' && message.routineId) || message.role === 'assistant')
      ? handleReply
      : undefined;
  const onRetry = onRetryEntry ? handleRetry : undefined;

  if (message.role === 'user') {
    const allAtts = message.attachments ?? [];
    const imageSources = allAtts
      .filter((att) => isImageAttachmentMeta(att))
      .map((att) => attachmentSource(att.id));
    const fileAtts = allAtts.filter((att) => !isImageAttachmentMeta(att));
    return (
      <View style={[styles.userWrap, { gap: theme.space['1'] }]}>
        {message.about && (
          <AboutLine
            about={message.about}
            canJump={
              message.about.kind === 'message'
                ? (canJump?.(Number(message.about.id)) ?? false)
                : false
            }
            {...(onJumpToMessage ? { onJumpToMessage } : {})}
          />
        )}
        {message.refs && hasChatRefs(message.refs) && <RefsLine refs={message.refs} />}
        {imageSources.length > 0 && (
          <MobileAttachmentGallery sources={imageSources} onPreview={onPreview} align="end" />
        )}
        {fileAtts.length > 0 && <MobileFileAttachmentPills files={fileAtts} align="end" />}
        {Boolean(message.text) && (
          <View
            style={{
              maxWidth: '85%',
              backgroundColor: theme.color['accent.soft'],
              borderRadius: theme.radius.sheet,
              paddingHorizontal: theme.space['4'],
              paddingVertical: theme.space['3'],
            }}
          >
            <CollapsibleText
              text={message.text}
              maxLines={8}
              maxChars={500}
              selectable
              style={[
                textStyle(theme, 'reading', 'regular'),
                { color: theme.color['text.primary'] },
              ]}
            />
          </View>
        )}
      </View>
    );
  }
  if (message.role === 'notice' && message.routineId) {
    if (routineMessageKind(message, routines) === 'check') {
      return <RoutineCheckNotice message={message} {...(onReply ? { onReply } : {})} />;
    }
    return (
      <View style={{ gap: theme.space['4'] }}>
        <View style={[styles.inlineRow, styles.spaceBetween, { gap: theme.space['2'] }]}>
          <View style={[styles.inlineRow, styles.flex1, { gap: theme.space['2'] }]}>
            <CalendarDots size={16} color={theme.color['text.muted']} />
            <Text
              numberOfLines={1}
              style={[
                textStyle(theme, 'caption', 'regular'),
                styles.flex1,
                { color: theme.color['text.muted'] },
              ]}
            >
              {message.routineTitle}
            </Text>
          </View>
          <Text
            style={[
              textStyle(theme, 'caption', 'regular'),
              styles.tabular,
              { color: theme.color['text.muted'] },
            ]}
          >
            {clockTime(message.at)}
          </Text>
        </View>
        <Markdown
          reading
          {...(onLongPressPassage ? { onLongPressBlock: handleLongPressBlock } : {})}
        >
          {message.text}
        </Markdown>
        {(Boolean(message.text) || onReply) && (
          <MessageActions
            tightTop
            {...(message.text ? { text: message.text } : {})}
            {...(onReply ? { onReply } : {})}
          />
        )}
      </View>
    );
  }
  if (message.role === 'notice') {
    if (resolvedTaskResult) {
      return ended(resolvedTaskResult.task) || isPendingNextTask(resolvedTaskResult.task) ? (
        <MobileTaskResultCard
          task={resolvedTaskResult.task}
          now={now}
          offline={offline}
          {...(onContinueTask ? { onContinueTask } : {})}
        />
      ) : (
        <TaskLinks
          ids={[resolvedTaskResult.task.id]}
          tasks={tasks}
          tasksById={tasksById}
          now={now}
        />
      );
    }
    return (
      <View style={{ gap: theme.space['2'] }}>
        <View style={[styles.noticeRow, { gap: theme.space['2'] }]}>
          <Info size={16} color={theme.color['text.muted']} style={{ marginTop: 3 }} />
          <View style={styles.flex1}>
            <CollapsibleText
              text={message.text}
              maxLines={6}
              maxChars={360}
              style={[
                textStyle(theme, 'secondary', 'regular'),
                { color: theme.color['text.secondary'] },
              ]}
            />
          </View>
          <Text
            style={[
              textStyle(theme, 'caption', 'regular'),
              styles.tabular,
              { color: theme.color['text.muted'], marginTop: 2 },
            ]}
          >
            {clockTime(message.at)}
          </Text>
        </View>
        <TaskLinks ids={taskLinkIds} tasks={tasks} tasksById={tasksById} now={now} />
      </View>
    );
  }
  const visibleActivity = resolveConversationActivities(message.activity ?? [], {
    proposals: message.proposals,
    taskIds: message.taskIds,
    approvals,
  });
  const visibleProposals = filterVisibleProposals(message.proposals ?? [], {
    approvals,
    settled: settledApprovals,
    resultCardTaskIds,
  });
  const embeddedIds = extractMarkdownImageTargets(message.text).attachmentIds;
  const visibleAtts = (message.attachments ?? []).filter((att) => !embeddedIds.has(att.id));
  const assistantImageSources = visibleAtts
    .filter((att) => isImageAttachmentMeta(att))
    .map((att) => attachmentSource(att.id));
  const assistantFileAtts = visibleAtts.filter((att) => !isImageAttachmentMeta(att));
  if (
    !message.text &&
    visibleAtts.length === 0 &&
    visibleActivity.length === 0 &&
    !message.error &&
    visibleProposals.length === 0 &&
    (taskLinkIds?.length ?? 0) === 0
  ) {
    return null;
  }
  return (
    <View style={{ gap: theme.space['4'] }}>
      {Boolean(message.text) && (
        <Markdown
          reading
          {...(onLongPressPassage ? { onLongPressBlock: handleLongPressBlock } : {})}
        >
          {message.text}
        </Markdown>
      )}
      {assistantImageSources.length > 0 && (
        <MobileAttachmentGallery
          sources={assistantImageSources}
          onPreview={onPreview}
          align="start"
        />
      )}
      {assistantFileAtts.length > 0 && (
        <MobileFileAttachmentPills files={assistantFileAtts} align="start" />
      )}
      {visibleActivity.length > 0 && <ChatActivityGroup activities={visibleActivity} />}
      {message.error && onRetry && (
        <IncompleteReplyRow reason={message.error} disabled={retryDisabled} onRetry={onRetry} />
      )}
      {visibleProposals.length > 0 && (
        <TaskHandoffList
          proposals={visibleProposals}
          approvals={approvals}
          settled={settledApprovals}
          tasks={tasks}
          resultCardTaskIds={resultCardTaskIds}
          now={now}
          replying={replying}
          offline={offline}
          settle={settle}
          onContinueTask={onContinueTask}
        />
      )}
      <TaskLinks
        ids={taskLinkIds}
        tasks={tasks}
        tasksById={tasksById}
        now={now}
        offline={offline}
        {...(onContinueTask ? { onContinueTask } : {})}
      />
      {Boolean(message.text.trim()) && (
        <MessageActions
          tightTop
          {...(message.text ? { text: message.text } : {})}
          {...(onReply ? { onReply } : {})}
        />
      )}
    </View>
  );
});

const GroupedAssistantRow = memo(function GroupedAssistantRow({
  entry,
  entryIndex,
  proposals = EMPTY_PROPOSALS,
  approvals,
  settledApprovals,
  resultCardTaskIds,
  tasks,
  tasksById,
  taskLinkIds,
  now,
  replying = false,
  offline = false,
  settle,
  onReplyTarget,
  onContinueTask,
  onLongPressPassage,
  onRetryEntry,
  retryDisabled = false,
  attachmentSource,
  onPreview,
}: {
  entry: Extract<ConversationEntry, { kind: 'assistant' }>;
  entryIndex: number;
  proposals?: readonly TaskProposal[];
  approvals?: Readonly<Record<string, Approval>> | undefined;
  settledApprovals?: Readonly<Record<string, Approval>> | undefined;
  resultCardTaskIds?: ReadonlySet<string> | undefined;
  tasks: readonly Task[];
  tasksById?: ReadonlyMap<string, Task> | undefined;
  taskLinkIds?: string[] | undefined;
  now: number;
  replying?: boolean;
  offline?: boolean;
  settle?: SettleGuard | undefined;
  onReplyTarget?: (target: ReplyTarget) => void;
  onContinueTask?: (task: Task) => void;
  onLongPressPassage?: (messageId: number, text: string) => void;
  onRetryEntry?: (entryIndex: number) => void;
  retryDisabled?: boolean;
  attachmentSource: (id: string) => MobileImageSource;
  onPreview: (src: MobileImageSource) => void;
}) {
  const theme = useTheme();
  const handleLongPressBlock = useCallback(
    (txt: string) => onLongPressPassage?.(entry.id, txt),
    [onLongPressPassage, entry.id],
  );
  const handleReply = useCallback(() => {
    onReplyTarget?.({
      id: entry.id,
      role: 'assistant',
      ...(entry.text ? { text: entry.text } : {}),
    });
  }, [onReplyTarget, entry.id, entry.text]);
  const handleRetry = useCallback(() => {
    onRetryEntry?.(entryIndex);
  }, [onRetryEntry, entryIndex]);
  const onReply = onReplyTarget ? handleReply : undefined;
  const onRetry = onRetryEntry ? handleRetry : undefined;
  const leadingActivity = resolveConversationActivities(entry.leadingActivity, {
    proposals,
    taskIds: entry.taskIds,
    approvals,
  });
  const trailingActivity = resolveConversationActivities(entry.trailingActivity, {
    proposals,
    taskIds: entry.taskIds,
    approvals,
  });
  const visibleProposals = filterVisibleProposals(proposals, {
    approvals,
    settled: settledApprovals,
    resultCardTaskIds,
  });
  const embeddedIds = extractMarkdownImageTargets(entry.text).attachmentIds;
  const visibleAtts = (entry.attachments ?? []).filter((att) => !embeddedIds.has(att.id));
  const assistantImageSources = visibleAtts
    .filter((att) => isImageAttachmentMeta(att))
    .map((att) => attachmentSource(att.id));
  const assistantFileAtts = visibleAtts.filter((att) => !isImageAttachmentMeta(att));
  if (
    leadingActivity.length === 0 &&
    !entry.text &&
    visibleAtts.length === 0 &&
    trailingActivity.length === 0 &&
    !entry.error &&
    visibleProposals.length === 0 &&
    (taskLinkIds?.length ?? 0) === 0
  ) {
    return null;
  }
  return (
    <View style={{ gap: theme.space['4'] }}>
      {leadingActivity.length > 0 && <ChatActivityGroup activities={leadingActivity} />}
      {Boolean(entry.text) && (
        <Markdown
          reading
          {...(onLongPressPassage ? { onLongPressBlock: handleLongPressBlock } : {})}
        >
          {entry.text}
        </Markdown>
      )}
      {assistantImageSources.length > 0 && (
        <MobileAttachmentGallery
          sources={assistantImageSources}
          onPreview={onPreview}
          align="start"
        />
      )}
      {assistantFileAtts.length > 0 && (
        <MobileFileAttachmentPills files={assistantFileAtts} align="start" />
      )}
      {trailingActivity.length > 0 && <ChatActivityGroup activities={trailingActivity} />}
      {entry.error && onRetry && (
        <IncompleteReplyRow reason={entry.error} disabled={retryDisabled} onRetry={onRetry} />
      )}
      {visibleProposals.length > 0 && (
        <TaskHandoffList
          proposals={visibleProposals}
          approvals={approvals}
          settled={settledApprovals}
          tasks={tasks}
          resultCardTaskIds={resultCardTaskIds}
          now={now}
          replying={replying}
          offline={offline}
          settle={settle}
          onContinueTask={onContinueTask}
        />
      )}
      <TaskLinks
        ids={taskLinkIds}
        tasks={tasks}
        tasksById={tasksById}
        now={now}
        offline={offline}
        {...(onContinueTask ? { onContinueTask } : {})}
      />
      {Boolean(entry.text.trim()) && (
        <MessageActions
          tightTop
          {...(entry.text ? { text: entry.text } : {})}
          {...(onReply ? { onReply } : {})}
        />
      )}
    </View>
  );
});

export function AssistantPane({ standalone = false }: { standalone?: boolean } = {}) {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const keyboardVisible = useKeyboardVisible();
  const now = useNow(30_000);
  const settle = useSettle();
  const isFocused = useIsFocused();
  const prevFocusedRef = useRef(isFocused);
  const { client, session, state, draftStore, prefill, consumeAssistantPrefill, reconnect } =
    useQuokka();
  const { assistant: conversation, connection } = state;
  const offline = connection === 'reconnecting';
  const latestReplyMs = useMemo(
    () => latestCompletedAssistantReplyMs(conversation?.messages),
    [conversation?.messages],
  );
  const latestReplyMsRef = useRef<number | undefined>(latestReplyMs);
  latestReplyMsRef.current = latestReplyMs;

  useEffect(() => {
    if (!isFocused || !conversation) return;
    markMobileChatSeen(latestReplyMs);
  }, [conversation, isFocused, latestReplyMs]);

  useEffect(() => {
    return () => {
      if (isFocused) markMobileChatSeen(latestReplyMsRef.current);
    };
  }, [isFocused]);

  const [text, setText] = useState('');
  const [about, setAbout] = useState<ChatAbout | undefined>();
  const [refs, setRefs] = useState<ChatRefs>({});
  const [skills, setSkills] = useState<SkillSummary[]>([]);
  const [refSheetMode, setRefSheetMode] = useState<'menu' | 'project' | 'skill' | null>(null);
  const [refSheetQuery, setRefSheetQuery] = useState('');
  const [typingTrigger, setTypingTrigger] = useState<ComposerTriggerMatch | undefined>();
  const [instructTarget, setInstructTarget] = useState<Task | undefined>();

  const ensureSkills = useCallback(() => {
    if (!client || offline) return;
    void client.skillsList().then((res) => {
      if (res.ok) setSkills(res.value);
    });
  }, [client, offline]);

  useEffect(() => {
    if (!isFocused || !client || offline) return;
    ensureSkills();
  }, [isFocused, client, offline, ensureSkills]);

  const projects = state.settings?.projects ?? [];
  const cachedRepos = state.settings?.cachedRepos ?? [];

  const triggerProjects = useMemo(
    () =>
      typingTrigger?.kind === 'project'
        ? filterProjectCandidates(projects, cachedRepos, typingTrigger.query)
        : { projects: [] as ProjectRefCandidate[], repositories: [] as ProjectRefCandidate[] },
    [typingTrigger, projects, cachedRepos],
  );
  const triggerSkills = useMemo(
    () =>
      typingTrigger?.kind === 'skill' ? filterSkillCandidates(skills, typingTrigger.query) : [],
    [typingTrigger, skills],
  );
  const sheetProjects = useMemo(
    () =>
      refSheetMode === 'project'
        ? filterProjectCandidates(projects, cachedRepos, refSheetQuery)
        : { projects: [] as ProjectRefCandidate[], repositories: [] as ProjectRefCandidate[] },
    [refSheetMode, projects, cachedRepos, refSheetQuery],
  );
  const sheetSkills = useMemo(
    () => (refSheetMode === 'skill' ? filterSkillCandidates(skills, refSheetQuery) : []),
    [refSheetMode, skills, refSheetQuery],
  );

  const pickProjectRef = useCallback(
    (candidate: ProjectRefCandidate, fromTrigger?: ComposerTriggerMatch) => {
      setRefs((prev) => ({
        ...prev,
        project: { kind: candidate.kind, id: candidate.id, name: candidate.name },
      }));
      if (fromTrigger) {
        const stripped = stripComposerTrigger(text, fromTrigger);
        setText(stripped.text);
        setTypingTrigger(undefined);
      }
      setRefSheetMode(null);
      setRefSheetQuery('');
      void Haptics.selectionAsync().catch(() => {});
    },
    [text],
  );

  const pickSkillRef = useCallback(
    (skill: SkillSummary, fromTrigger?: ComposerTriggerMatch) => {
      setRefs((prev) => {
        const current = prev.skills ?? [];
        if (current.some((s) => s.id === skill.id)) {
          const next = current.filter((s) => s.id !== skill.id);
          return next.length > 0
            ? { ...prev, skills: next }
            : { ...(prev.project ? { project: prev.project } : {}) };
        }
        if (current.length >= MAX_COMPOSER_SKILLS) {
          setError(t('chat.refs.tooManySkills', { max: MAX_COMPOSER_SKILLS }));
          return prev;
        }
        return { ...prev, skills: [...current, { id: skill.id, name: skill.name }] };
      });
      if (fromTrigger) {
        const stripped = stripComposerTrigger(text, fromTrigger);
        setText(stripped.text);
        setTypingTrigger(undefined);
      }
      setRefSheetMode(null);
      setRefSheetQuery('');
      void Haptics.selectionAsync().catch(() => {});
    },
    [text],
  );
  const [outlineOpen, setOutlineOpen] = useState(false);
  const [windowSize, setWindowSize] = useState(INITIAL_VISIBLE_ENTRIES);
  const [outgoing, setOutgoing] = useState<Outgoing[]>([]);
  const [queue, setQueue] = useState<QueuedMessage[]>([]);
  const [error, setError] = useState<string | undefined>();
  const [sending, setSending] = useState(false);
  const [stopRequested, setStopRequested] = useState(false);
  const [stoppedAtId, setStoppedAtId] = useState<number | undefined>();
  const [showScrollBtn, setShowScrollBtn] = useState(false);
  const [highlightedId, setHighlightedId] = useState<number | undefined>();
  const [activeEntryId, setActiveEntryId] = useState<number | undefined>();
  const [passagePick, setPassagePick] = useState<PassagePick | null>(null);
  const [approvalOutOfView, setApprovalOutOfView] = useState(false);
  const [keepSpace, setKeepSpace] = useState(0);
  const [lastLiveTime, setLastLiveTime] = useState(() => clockTime(new Date().toISOString()));

  const counterRef = useRef(0);
  const queueIdRef = useRef(0);
  const sendingRef = useRef(false);
  const scrollRef = useRef<ComponentRef<typeof ScrollView>>(null);
  const inputRef = useRef<ComponentRef<typeof TextInput>>(null);
  const entryYRef = useRef(new Map<number, number>());
  const approvalYRef = useRef<number | undefined>(undefined);
  const approvalHeightRef = useRef(0);
  const prevCardsLenRef = useRef(0);
  const lastScrollMetricsRef = useRef({ y: 0, viewportHeight: 0, contentHeight: 0 });
  const pendingPrependRef = useRef<{ prevContentHeight: number; prevScrollY: number } | null>(null);
  const pendingJumpEntryIdRef = useRef<number | undefined>(undefined);
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const scrollCtrlRef = useRef(
    createChatScrollController({ initialPinned: true, followPinnedStreaming: true }),
  );
  const initialAnchoredRef = useRef(false);
  const prevReplyingRef = useRef(conversation?.replying ?? false);
  const userStoppedRef = useRef(false);
  const pendingImmediateRef = useRef<QueuedMessage | null>(null);
  const scrollRafRef = useRef<number | undefined>(undefined);
  const scrollTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const prevFontSizeRef = useRef(theme.fontSize);

  const cards = useMemo(
    () => Object.values(state.approvals).filter((a) => a.taskId === 'assistant' && !a.proposal),
    [state.approvals],
  );
  const settled = useSettledCards(state, (a) => a.taskId === 'assistant' && !a.proposal);
  const visionBlocked = conversation?.vision === false;
  const imageDraft = useMobileImageDraft({
    client,
    offline,
    disabled: (!instructTarget && visionBlocked) || sending,
  });
  const setPreviewSrc = imageDraft.setPreviewSrc;
  const replaceDraftImages = imageDraft.replaceImages;
  const markdownMedia = useMemo(() => ({ onPreviewImage: setPreviewSrc }), [setPreviewSrc]);

  const attachmentSource = useCallback(
    (id: string): MobileImageSource =>
      remoteAttachmentSource(
        client ? client.attachmentUrl(id) : `/api/assistant/attachments/${encodeURIComponent(id)}`,
        session?.token,
      ),
    [client, session?.token],
  );

  useEffect(() => {
    if (connection === 'live') {
      const latestAt = conversation?.messages.at(-1)?.at;
      setLastLiveTime(latestAt ? clockTime(latestAt) : clockTime(new Date().toISOString()));
    }
  }, [connection, conversation?.messages]);

  useEffect(() => {
    if (!isFocused || !prefill) return;
    const taken = consumeAssistantPrefill();
    if (!taken) return;
    setInstructTarget(undefined);
    setText(taken.text);
    setAbout(taken.about);
    if (taken.images && taken.images.length > 0) {
      replaceDraftImages(taken.images);
    }
    requestAnimationFrame(() => inputRef.current?.focus());
  }, [isFocused, prefill, consumeAssistantPrefill, replaceDraftImages]);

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
    (directive: ScrollDirective, shouldSettle = false, coalesce = false) => {
      setShowScrollBtn((prev) =>
        prev === directive.showScrollBtn ? prev : directive.showScrollBtn,
      );
      const target = directive.scrollTo;
      if (!target) return;
      const animated = shouldAnimateScroll(target.animated, reducedMotion);
      const perform = () => {
        if (target.toEnd) scrollRef.current?.scrollToEnd({ animated });
        else scrollRef.current?.scrollTo({ y: target.y, animated });
      };
      if (coalesce) {
        if (scrollRafRef.current !== undefined) return;
        scrollRafRef.current = requestAnimationFrame(() => {
          scrollRafRef.current = undefined;
          if (!scrollCtrlRef.current.isDragging()) perform();
        });
        return;
      }
      cancelPendingScroll();
      perform();
      scrollRafRef.current = requestAnimationFrame(() => {
        scrollRafRef.current = undefined;
        if (!scrollCtrlRef.current.isDragging()) perform();
      });
      if (shouldSettle) {
        scrollTimerRef.current = setTimeout(() => {
          scrollTimerRef.current = undefined;
          if (!scrollCtrlRef.current.isDragging()) perform();
        }, 80);
      }
    },
    [cancelPendingScroll, reducedMotion],
  );

  // Switching back to Conversation restores scroll position to the bottom (Issue #176).
  useEffect(() => {
    const wasFocused = prevFocusedRef.current;
    prevFocusedRef.current = isFocused;
    if (!wasFocused && isFocused) {
      applyScrollDirective(scrollCtrlRef.current.onResetToBottom(Date.now()), true);
    }
  }, [isFocused, applyScrollDirective]);

  useEffect(() => {
    const showEvent = Platform.OS === 'ios' ? 'keyboardWillShow' : 'keyboardDidShow';
    const sub = Keyboard.addListener(showEvent, () => {
      applyScrollDirective(scrollCtrlRef.current.onKeyboardShow(Date.now()), true);
    });
    return () => {
      sub.remove();
      cancelPendingScroll();
      if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
    };
  }, [applyScrollDirective, cancelPendingScroll]);

  // Preserve reading place on appearance font-size change (Today redesign §4.4.4).
  useEffect(() => {
    if (prevFontSizeRef.current === theme.fontSize) return;
    prevFontSizeRef.current = theme.fontSize;
    const anchorEntry = activeEntryId;
    if (anchorEntry !== undefined) {
      requestAnimationFrame(() => {
        const y = entryYRef.current.get(anchorEntry);
        if (y !== undefined) {
          applyScrollDirective(
            scrollCtrlRef.current.onFontSizeChange(Math.max(0, y - 24), Date.now()),
          );
        }
      });
    }
  }, [theme.fontSize, activeEntryId, applyScrollDirective]);

  const grouped = useMemo(
    () => groupConversation(conversation?.messages ?? [], conversation?.replying ?? false),
    [conversation?.messages, conversation?.replying],
  );

  const taskCards = useMemo(
    () =>
      resolveConversationTaskCards({
        entries: grouped.entries,
        messages: conversation?.messages ?? [],
        tasks: state.tasks,
        approvals: state.approvals,
        settled: state.settled,
      }),
    [grouped.entries, conversation?.messages, state.tasks, state.approvals, state.settled],
  );

  const visibleEntries = useMemo(
    () =>
      grouped.entries.filter(
        (entry) => entry.kind !== 'message' || !taskCards.omittedMessageIds.has(entry.message.id),
      ),
    [grouped.entries, taskCards.omittedMessageIds],
  );

  const visibleLiveTaskIds = useMemo(
    () => taskCards.filterLiveTaskIds(grouped.livePrefixTaskIds),
    [taskCards, grouped.livePrefixTaskIds],
  );

  const tasksById = useMemo(() => {
    const map = new Map<string, Task>();
    for (const task of state.tasks) map.set(task.id, task);
    return map;
  }, [state.tasks]);

  const proposalsByMessageId = useMemo(() => {
    const map = new Map<number, readonly TaskProposal[]>();
    for (const msg of conversation?.messages ?? []) {
      if (msg.proposals && msg.proposals.length > 0) {
        map.set(msg.id, msg.proposals);
      }
    }
    return map;
  }, [conversation?.messages]);

  const visibleWindow = useMemo(
    () => computeVisibleWindow(visibleEntries.length, windowSize),
    [visibleEntries.length, windowSize],
  );

  const renderedEntries = useMemo(
    () => visibleEntries.slice(visibleWindow.startIndex),
    [visibleEntries, visibleWindow.startIndex],
  );

  const entryIndexById = useMemo(() => {
    const map = new Map<number, number>();
    for (let i = 0; i < visibleEntries.length; i++) {
      const entry = visibleEntries[i]!;
      map.set(entry.kind === 'assistant' ? entry.id : entry.message.id, i);
    }
    return map;
  }, [visibleEntries]);

  const outlineBaseGroups = useMemo(
    () => buildMobileOutlineBase(visibleEntries, taskCards.cardsByMessageId),
    [visibleEntries, taskCards.cardsByMessageId],
  );

  const outlineGroups = useMemo(
    () =>
      outlineOpen
        ? materializeMobileOutline(
            outlineBaseGroups,
            now,
            conversation?.replying
              ? draftStore.getSnapshot().text || conversation.draft
              : undefined,
          )
        : [],
    [outlineOpen, outlineBaseGroups, now, conversation?.replying, conversation?.draft, draftStore],
  );

  const loadOlder = useCallback(() => {
    if (visibleWindow.hiddenCount <= 0 || pendingPrependRef.current) return;
    const { y, contentHeight } = lastScrollMetricsRef.current;
    if (contentHeight > 0) {
      pendingPrependRef.current = { prevContentHeight: contentHeight, prevScrollY: y };
    }
    setWindowSize((prev) => expandWindowByStep(visibleEntries.length, prev));
  }, [visibleEntries.length, visibleWindow.hiddenCount]);

  const entryIdByMessageId = useMemo(() => {
    const map = new Map<number, number>();
    for (const entry of visibleEntries) {
      if (entry.kind === 'assistant') {
        for (const id of entry.messageIds) map.set(id, entry.id);
      } else {
        map.set(entry.message.id, entry.message.id);
      }
    }
    return map;
  }, [visibleEntries]);

  const orphanProposals = useMemo(
    () =>
      collectOrphanProposals(
        conversation?.messages ?? [],
        state.approvals,
        state.settled,
        entryIdByMessageId,
      ),
    [conversation?.messages, state.approvals, state.settled, entryIdByMessageId],
  );

  const visibleOutgoing = useMemo(() => {
    if (outgoing.length === 0) return outgoing;
    const msgs = conversation?.messages ?? [];
    const present = new Set<number>();
    for (const msg of msgs) present.add(msg.id);
    return outgoing.filter((o) => o.confirmedId === undefined || !present.has(o.confirmedId));
  }, [outgoing, conversation?.messages]);

  useEffect(() => {
    if (outgoing.length > 0 && visibleOutgoing.length !== outgoing.length) {
      setOutgoing(visibleOutgoing);
    }
  }, [outgoing, visibleOutgoing]);

  const dispatchMessage = useCallback(
    async (
      value: string,
      sentAbout: ChatAbout | undefined,
      sentImages: { id: string; uri: string }[],
      byPerson: boolean,
      sentRefs?: ChatRefs | undefined,
    ): Promise<boolean> => {
      if (!client) return false;
      const key = ++counterRef.current;
      const nowIso = new Date().toISOString();
      setError(undefined);
      setStoppedAtId(undefined);
      setKeepSpace(0);
      setOutgoing((list) => [
        ...list,
        {
          key,
          text: value,
          at: nowIso,
          ...(sentAbout ? { about: sentAbout } : {}),
          ...(sentRefs && hasChatRefs(sentRefs) ? { refs: sentRefs } : {}),
          ...(sentImages.length > 0
            ? { previews: sentImages.map((img) => ({ uri: img.uri })) }
            : {}),
        },
      ]);
      if (byPerson) {
        applyScrollDirective(scrollCtrlRef.current.onSend(Date.now()), true);
      }
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});

      const reqRefs = toNewChatMessageRefs(sentRefs);
      const result = await client.sendMessage(value, {
        ...(sentAbout ? { about: chatAboutRef(sentAbout) } : {}),
        ...(sentImages.length > 0 ? { attachmentIds: sentImages.map((img) => img.id) } : {}),
        ...(reqRefs ? { refs: reqRefs } : {}),
      });
      if (!result.ok) {
        setOutgoing((list) => list.filter((o) => o.key !== key));
        setError(result.status === 0 ? t('assistant.sendFailed') : result.message);
        return false;
      }
      setOutgoing((list) =>
        list.map((o) => (o.key === key ? { ...o, confirmedId: result.value.id } : o)),
      );
      return true;
    },
    [client, applyScrollDirective],
  );

  // Sync queued items with offline state.
  useEffect(() => {
    setQueue((prev) =>
      offline
        ? prev.map((item) => (item.state === 'queued' ? { ...item, state: 'offline' } : item))
        : prev.map((item) => (item.state === 'offline' ? { ...item, state: 'queued' } : item)),
    );
  }, [offline]);

  // Drain or hold queue when assistant reply finishes / stops / reconnects.
  useEffect(() => {
    const replying = conversation?.replying ?? false;
    const wasReplying = prevReplyingRef.current;
    prevReplyingRef.current = replying;

    if (wasReplying && !replying) {
      settle.moved();
      if (pendingImmediateRef.current) {
        const next = pendingImmediateRef.current;
        pendingImmediateRef.current = null;
        userStoppedRef.current = false;
        void dispatchMessage(next.text, next.about, next.attachments ?? [], true, next.refs);
        return;
      }
      if (userStoppedRef.current) {
        userStoppedRef.current = false;
        setQueue((prev) =>
          prev.map((item) => (item.state === 'queued' ? { ...item, state: 'held' } : item)),
        );
        const lastEntry = grouped.entries.at(-1);
        if (lastEntry) {
          setStoppedAtId(lastEntry.kind === 'assistant' ? lastEntry.id : lastEntry.message.id);
        }
        return;
      }
      const lastEntry = grouped.entries.at(-1);
      const lastHadError =
        lastEntry &&
        ((lastEntry.kind === 'assistant' && Boolean(lastEntry.error)) ||
          (lastEntry.kind === 'message' && Boolean(lastEntry.message.error)));
      if (lastHadError) {
        setQueue((prev) =>
          prev.map((item) => (item.state === 'queued' ? { ...item, state: 'held' } : item)),
        );
        return;
      }
    }

    if (!replying && !offline) {
      const next = queue.find((item) => item.state === 'queued');
      if (next) {
        setQueue((prev) => prev.filter((item) => item.id !== next.id));
        void dispatchMessage(next.text, next.about, next.attachments ?? [], false, next.refs);
      }
    }
  }, [conversation?.replying, offline, queue, grouped.entries, dispatchMessage, settle]);

  // Keep scroll position stable when approval card collapses near the bottom.
  useEffect(() => {
    const prevCount = prevCardsLenRef.current;
    prevCardsLenRef.current = cards.length;
    if (cards.length < prevCount) {
      settle.moved();
      const lost = Math.max(0, approvalHeightRef.current - 84);
      if (lost > 0) {
        setKeepSpace((prev) => prev + lost);
        applyScrollDirective(scrollCtrlRef.current.onCardCollapse(lost, Date.now()));
      }
    }
  }, [cards.length, settle, applyScrollDirective]);

  const send = async () => {
    if (sendingRef.current) return;
    const value = text.trim();
    if (!client) return;
    if (instructTarget) {
      const currentImages = imageDraft.images;
      if ((!value && currentImages.length === 0) || offline || imageDraft.uploading) return;
      const target = instructTarget;
      sendingRef.current = true;
      setSending(true);
      try {
        settle.moved();
        setError(undefined);
        let attachmentIds: string[] = [];
        if (currentImages.length > 0) {
          const uploaded = await imageDraft.prepareAndUploadAll();
          if (!uploaded.ok) return;
          attachmentIds = uploaded.items
            .map((item) => item.attachment?.id)
            .filter((id): id is string => typeof id === 'string');
        }
        setText('');
        const res = await client.instructTask(
          target.id,
          value || undefined,
          attachmentIds.length > 0 ? { attachmentIds } : undefined,
        );
        if (res.ok) {
          imageDraft.clearImages();
          setInstructTarget(undefined);
        } else {
          setText(value);
          setError(
            res.status === 0
              ? t('assistant.sendFailed')
              : t('assistant.taskCard.instructFailed', {
                  detail: res.message ?? t('assistant.sendFailed'),
                }),
          );
        }
      } finally {
        sendingRef.current = false;
        setSending(false);
      }
      return;
    }

    const currentImages = imageDraft.images;
    if ((!value && currentImages.length === 0) || imageDraft.uploading) return;

    // While offline, keep un-uploaded draft attachments intact in the composer so nothing is lost.
    if (offline && imageDraft.hasUnuploadedImages) {
      imageDraft.setError(t('mobile.image.offlineDraftKept'));
      return;
    }

    sendingRef.current = true;
    setSending(true);
    setError(undefined);
    try {
      let readyDrafts: DraftImageAttachment[] = currentImages;
      if (!offline && currentImages.length > 0) {
        const uploaded = await imageDraft.prepareAndUploadAll();
        if (!uploaded.ok) return;
        readyDrafts = uploaded.items;
      }

      const sentAbout = about;
      const sentRefs = hasChatRefs(refs) ? refs : undefined;
      const sentImages = readyDrafts
        .filter(
          (img): img is DraftImageAttachment & { attachment: ChatAttachment } =>
            img.status === 'ready' && img.attachment !== undefined,
        )
        .map((img) => ({ id: img.attachment.id, uri: img.uri }));

      settle.moved();
      setText('');
      setAbout(undefined);
      setRefs({});
      setTypingTrigger(undefined);
      imageDraft.clearImages();

      if (offline || conversation?.replying) {
        setQueue((prev) => [
          ...prev,
          {
            id: ++queueIdRef.current,
            text: value,
            ...(sentAbout ? { about: sentAbout } : {}),
            ...(sentRefs ? { refs: sentRefs } : {}),
            ...(sentImages.length > 0 ? { attachments: sentImages } : {}),
            state: offline ? 'offline' : 'queued',
          },
        ]);
        applyScrollDirective(scrollCtrlRef.current.onQueuedMessage());
        return;
      }

      const ok = await dispatchMessage(value, sentAbout, sentImages, true, sentRefs);
      if (!ok) {
        setText(value);
        setAbout(sentAbout);
        if (sentRefs) setRefs(sentRefs);
        if (readyDrafts.length > 0) imageDraft.replaceImages(readyDrafts);
      }
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  };

  const handleStop = () => {
    if (!client) return;
    settle.moved();
    setStopRequested(true);
    setError(undefined);
    userStoppedRef.current = true;
    setQueue((prev) =>
      prev.map((item) => (item.state === 'queued' ? { ...item, state: 'held' } : item)),
    );
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
    void requestStopReply((opts) => client.stopReply(opts)).then((outcome) => {
      if (!outcome.ok) {
        setError(outcome.message);
        if (replyingRef.current) setStopRequested(false);
      }
    });
  };

  const handleSendQueuedNow = (item: QueuedMessage) => {
    if (offline || !client) return;
    settle.moved();
    setQueue((prev) => prev.filter((other) => other.id !== item.id));
    if (conversation?.replying) {
      pendingImmediateRef.current = item;
      userStoppedRef.current = false;
      setStopRequested(true);
      void requestStopReply((opts) => client.stopReply(opts)).then((outcome) => {
        if (!outcome.ok) {
          setError(outcome.message);
          if (replyingRef.current) setStopRequested(false);
        }
      });
      return;
    }
    void dispatchMessage(item.text, item.about, item.attachments ?? [], true, item.refs);
  };

  const handleWithdrawQueued = (id: number) => {
    settle.moved();
    setQueue((prev) => prev.filter((item) => item.id !== id));
  };

  const handleContinueTask = useCallback((target: Task) => {
    setInstructTarget(target);
    setAbout(undefined);
    inputRef.current?.focus();
  }, []);

  const canJump = useCallback(
    (messageId: number) => entryIdByMessageId.has(messageId),
    [entryIdByMessageId],
  );

  const handleRetryEntry = useCallback(
    (entryIndex: number) => {
      if (offline || conversation?.replying) return;
      for (let i = entryIndex - 1; i >= 0; i--) {
        const candidate = visibleEntries[i];
        if (candidate?.kind === 'message' && candidate.message.role === 'user') {
          const value = candidate.message.text.trim();
          if (!value) return;
          settle.moved();
          void dispatchMessage(value, candidate.message.about, [], true);
          return;
        }
      }
    },
    [offline, conversation?.replying, visibleEntries, settle, dispatchMessage],
  );

  const jumpToMessage = useCallback(
    (messageId: number) => {
      const targetEntryId = entryIdByMessageId.get(messageId) ?? messageId;
      const y = entryYRef.current.get(targetEntryId);
      if (y === undefined) {
        const targetIndex = entryIndexById.get(targetEntryId);
        if (targetIndex !== undefined && targetIndex < visibleWindow.startIndex) {
          pendingJumpEntryIdRef.current = targetEntryId;
          setWindowSize((prev) => expandWindowForIndex(visibleEntries.length, prev, targetIndex));
        }
        return;
      }
      pendingJumpEntryIdRef.current = undefined;
      applyScrollDirective(scrollCtrlRef.current.onJumpToOffset(Math.max(0, y - 24), Date.now()));
      void Haptics.selectionAsync().catch(() => {});
      setHighlightedId(targetEntryId);
      if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
      highlightTimerRef.current = setTimeout(() => setHighlightedId(undefined), 1600);
    },
    [
      entryIdByMessageId,
      entryIndexById,
      visibleWindow.startIndex,
      visibleEntries.length,
      applyScrollDirective,
    ],
  );

  const replyToMessage = useCallback(
    (target: { id: number; role: ChatMessage['role']; text?: string; routineTitle?: string }) => {
      const title = messageQuoteTitle(
        {
          ...(target.text ? { text: target.text } : {}),
          ...(target.routineTitle ? { routineTitle: target.routineTitle } : {}),
        },
        t(`assistant.messageRole.${target.role}`),
      );
      setAbout({ kind: 'message', id: String(target.id), title });
      void Haptics.selectionAsync().catch(() => {});
      inputRef.current?.focus();
    },
    [],
  );

  const handleLongPressPassage = useCallback((messageId: number, passage: string) => {
    if (!passage) return;
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => {});
    setPassagePick({ messageId, text: passage });
  }, []);

  const isReplying = Boolean(conversation?.replying);
  const replyingRef = useRef(isReplying);
  replyingRef.current = isReplying;
  const [replyStartedAt, setReplyStartedAt] = useState<number | undefined>(() =>
    isReplying ? Date.now() : undefined,
  );
  const replyStartedPrevRef = useRef(isReplying);
  useEffect(() => {
    if (isReplying && !replyStartedPrevRef.current) {
      setReplyStartedAt(Date.now());
      setStopRequested(false);
    } else if (!isReplying && replyStartedPrevRef.current) {
      setReplyStartedAt(undefined);
      setStopRequested(false);
    }
    replyStartedPrevRef.current = isReplying;
  }, [isReplying]);

  const updateScrollTracking = useCallback(
    (y: number, viewportHeight: number, contentHeight?: number) => {
      lastScrollMetricsRef.current = {
        y,
        viewportHeight,
        contentHeight: contentHeight ?? lastScrollMetricsRef.current.contentHeight,
      };
      let currentId: number | undefined;
      for (const group of outlineBaseGroups) {
        const ey = entryYRef.current.get(group.entryId);
        if (ey !== undefined && (currentId === undefined || ey <= y + 96)) {
          currentId = group.entryId;
        }
      }
      if (contentHeight !== undefined && contentHeight - y - viewportHeight < 4) {
        for (const group of outlineBaseGroups) {
          const ey = entryYRef.current.get(group.entryId);
          if (ey !== undefined && ey < y + viewportHeight - 48) {
            currentId = group.entryId;
          }
        }
      }
      if (currentId !== undefined) {
        setActiveEntryId((prev) => (prev === currentId ? prev : currentId));
      }
      const ay = approvalYRef.current;
      if (ay !== undefined && (cards.length > 0 || settled.length > 0)) {
        const inView = ay + approvalHeightRef.current > y && ay < y + viewportHeight;
        setApprovalOutOfView((prev) => (prev === !inView ? prev : !inView));
      } else {
        setApprovalOutOfView(false);
      }
      if (
        shouldLoadOlderOnScroll({
          y,
          hiddenCount: visibleWindow.hiddenCount,
          pendingPrepend: pendingPrependRef.current !== null,
          dragging: scrollCtrlRef.current.isDragging(),
        })
      ) {
        loadOlder();
      }
    },
    [outlineBaseGroups, cards.length, settled.length, visibleWindow.hiddenCount, loadOlder],
  );

  if (!conversation) {
    return (
      <View
        style={[
          styles.flex1,
          {
            backgroundColor: theme.color['surface.page'],
            paddingTop: (standalone ? 0 : insets.top) + theme.space['4'],
            paddingHorizontal: theme.space['4'],
            paddingBottom: bottomBarPadding(insets.bottom),
            justifyContent: 'space-between',
          },
        ]}
      >
        <SkeletonRows />
        <NavOrb />
      </View>
    );
  }

  if (conversation.runtime === undefined && conversation.messages.length === 0) {
    return (
      <View
        style={[
          styles.flex1,
          {
            backgroundColor: theme.color['surface.page'],
            paddingTop: (standalone ? 0 : insets.top) + theme.space['4'],
            paddingHorizontal: theme.space['4'],
            paddingBottom: bottomBarPadding(insets.bottom),
            justifyContent: 'space-between',
          },
        ]}
      >
        <View style={styles.flex1}>
          {offline && (
            <OfflineBanner
              message={t('assistant.offline')}
              style={{ marginBottom: theme.space['2'] }}
            />
          )}
          <EmptyState icon={ChatCircle} title={t('assistant.notSetTitle')}>
            <Text
              style={[
                textStyle(theme, 'secondary', 'regular'),
                styles.centerText,
                { color: theme.color['text.secondary'] },
              ]}
            >
              {t('assistant.notSetBody')}
            </Text>
            <Text
              style={[
                textStyle(theme, 'caption', 'regular'),
                styles.centerText,
                { color: theme.color['text.muted'] },
              ]}
            >
              {t('assistant.notSetCliHint')}
            </Text>
            <View
              style={{
                backgroundColor: theme.color['surface.sunken'],
                borderRadius: theme.radius.mark,
                paddingHorizontal: theme.space['3'],
                paddingVertical: theme.space['2'],
              }}
            >
              <Text
                selectable
                style={[monoStyle(theme, 'caption'), { color: theme.color['text.primary'] }]}
              >
                {t('assistant.notSetCommand')}
              </Text>
            </View>
          </EmptyState>
        </View>
        <PullUpBar>
          <View style={styles.inlineRow}>
            <NavOrb />
          </View>
        </PullUpBar>
      </View>
    );
  }

  const lastUser = conversation.messages.findLast((m) => m.role === 'user');
  const canAddMore =
    (Boolean(instructTarget) || !visionBlocked) && !sending && imageDraft.canAddMore;
  const hasContent = instructTarget
    ? (text.trim().length > 0 || imageDraft.images.length > 0) && !offline
    : text.trim().length > 0 || imageDraft.images.length > 0;
  const composerAction = resolveComposerAction({
    replying: isReplying,
    stopRequested,
    hasContent,
    busy: sending || imageDraft.uploading,
    offline,
    instructMode: Boolean(instructTarget),
  });
  const composerFeedback = error ?? imageDraft.error;
  const activeGroup =
    outlineBaseGroups.find((g) => g.entryId === activeEntryId) ??
    outlineBaseGroups[outlineBaseGroups.length - 1];
  const latestApproval = cards[0] ?? settled[settled.length - 1];
  const composerMaxHeight = Math.round(
    theme.text.heading.size * theme.text.heading.leading * 6 + theme.space['4'],
  );
  const composerPlaceholder = instructTarget
    ? t('assistant.taskCard.instructPlaceholder')
    : offline
      ? t('chat.composer.placeholderOffline')
      : composerAction.mode === 'stop'
        ? t('chat.composer.placeholderReplying')
        : t('assistant.placeholder');

  return (
    <MobileMarkdownMediaProvider value={markdownMedia}>
      <KeyboardContainer style={{ backgroundColor: theme.color['surface.page'] }}>
        {/* Top outline strip + offline banner */}
        <View
          style={{
            paddingTop: standalone ? 0 : insets.top,
            backgroundColor: theme.color['surface.page'],
          }}
        >
          {outlineBaseGroups.length > 0 && (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t('chat.outline.current', {
                title: activeGroup?.title ?? t('nav.chat'),
              })}
              onPress={() => setOutlineOpen(true)}
              style={[
                styles.inlineRow,
                {
                  minHeight: theme.size.touch,
                  paddingHorizontal: theme.space['4'],
                  gap: theme.space['2'],
                  borderBottomWidth: StyleSheet.hairlineWidth,
                  borderBottomColor: theme.color.line,
                },
              ]}
            >
              <Text
                numberOfLines={1}
                style={[
                  textStyle(theme, 'body', 'semibold'),
                  styles.flex1,
                  { color: theme.color['text.primary'] },
                ]}
              >
                {activeGroup?.title ?? t('nav.chat')}
              </Text>
              <ListBullets size={20} color={theme.color['text.secondary']} />
            </Pressable>
          )}

          {offline && (
            <View
              style={[
                styles.inlineRow,
                {
                  backgroundColor: theme.color['surface.sunken'],
                  paddingHorizontal: theme.space['4'],
                  paddingVertical: theme.space['2'],
                  gap: theme.space['3'],
                },
              ]}
            >
              <View style={styles.flex1}>
                <Text
                  style={[
                    textStyle(theme, 'secondary', 'medium'),
                    { color: theme.color['text.primary'] },
                  ]}
                >
                  {t('chat.offline.title')}
                </Text>
                <Text
                  style={[
                    textStyle(theme, 'secondary', 'regular'),
                    { color: theme.color['text.secondary'] },
                  ]}
                >
                  {t('chat.offline.lastSync', { time: lastLiveTime })}
                </Text>
              </View>
              <Button
                variant="ghost"
                onPress={settle.guard(() => {
                  settle.moved();
                  reconnect();
                })}
              >
                {t('chat.offline.reconnect')}
              </Button>
            </View>
          )}
        </View>

        <View style={styles.flex1}>
          <ScrollView
            ref={scrollRef}
            style={styles.flex1}
            nestedScrollEnabled
            keyboardDismissMode={KEYBOARD_DISMISS_MODE}
            contentContainerStyle={{
              paddingHorizontal: theme.space['4'],
              paddingTop: theme.space['6'],
              paddingBottom: theme.space['8'],
              gap: theme.space['8'],
              flexGrow: 1,
              justifyContent:
                conversation.messages.length > 0 || visibleOutgoing.length > 0
                  ? 'flex-end'
                  : undefined,
            }}
            keyboardShouldPersistTaps="handled"
            onContentSizeChange={(_w, h) => {
              lastScrollMetricsRef.current.contentHeight = h;
              const pendingPrepend = pendingPrependRef.current;
              if (pendingPrepend && h > pendingPrepend.prevContentHeight) {
                pendingPrependRef.current = null;
                const nextY = pendingPrepend.prevScrollY + (h - pendingPrepend.prevContentHeight);
                lastScrollMetricsRef.current.y = nextY;
                applyScrollDirective(scrollCtrlRef.current.onContentPrepend(h, nextY, Date.now()));
                return;
              }
              const hasContent = conversation.messages.length > 0 || visibleOutgoing.length > 0;
              const kind = conversation.replying
                ? 'streaming'
                : initialAnchoredRef.current
                  ? 'message'
                  : 'initial';
              if (kind === 'initial' && hasContent) initialAnchoredRef.current = true;
              applyScrollDirective(
                scrollCtrlRef.current.onContentSizeChange(h, Date.now(), kind),
                false,
                kind === 'streaming',
              );
              if (
                shouldAutoFillShortWindow({
                  contentHeight: h,
                  viewportHeight: lastScrollMetricsRef.current.viewportHeight,
                  hiddenCount: visibleWindow.hiddenCount,
                  pendingPrepend: pendingPrependRef.current !== null,
                })
              ) {
                loadOlder();
              }
            }}
            onLayout={(ev) => {
              const vh = ev.nativeEvent.layout.height;
              lastScrollMetricsRef.current.viewportHeight = vh;
              applyScrollDirective(scrollCtrlRef.current.onViewportLayout(vh, Date.now()));
            }}
            onScrollBeginDrag={() => {
              cancelPendingScroll();
              setPassagePick(null);
              scrollCtrlRef.current.onScrollBeginDrag();
            }}
            onScrollEndDrag={(ev) => {
              const { contentOffset, contentSize, layoutMeasurement } = ev.nativeEvent;
              updateScrollTracking(contentOffset.y, layoutMeasurement.height, contentSize.height);
              applyScrollDirective(
                scrollCtrlRef.current.onScrollSettle({
                  y: contentOffset.y,
                  contentHeight: contentSize.height,
                  viewportHeight: layoutMeasurement.height,
                }),
              );
            }}
            onMomentumScrollEnd={(ev) => {
              const { contentOffset, contentSize, layoutMeasurement } = ev.nativeEvent;
              updateScrollTracking(contentOffset.y, layoutMeasurement.height, contentSize.height);
              applyScrollDirective(
                scrollCtrlRef.current.onScrollSettle({
                  y: contentOffset.y,
                  contentHeight: contentSize.height,
                  viewportHeight: layoutMeasurement.height,
                }),
              );
            }}
            onScroll={(ev) => {
              const { contentOffset, contentSize, layoutMeasurement } = ev.nativeEvent;
              updateScrollTracking(contentOffset.y, layoutMeasurement.height, contentSize.height);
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
          >
            {conversation.messages.length === 0 && visibleOutgoing.length === 0 ? (
              <Welcome title={t('assistant.emptyTitle')}>
                <Button
                  onPress={() => {
                    setText((current) => (current.trim() ? current : t('assistant.emptyExample')));
                    inputRef.current?.focus();
                  }}
                >
                  {t('assistant.emptyExample')}
                </Button>
              </Welcome>
            ) : (
              <View style={{ gap: theme.space['8'] }}>
                {renderedEntries.map((entry, idx) => {
                  const absoluteIdx = visibleWindow.startIndex + idx;
                  const at = entryAt(entry);
                  const prev = absoluteIdx > 0 ? visibleEntries[absoluteIdx - 1] : undefined;
                  const showDay = !prev || dayKey(entryAt(prev)) !== dayKey(at);
                  const entryId = entry.kind === 'assistant' ? entry.id : entry.message.id;
                  const resolvedTaskResult =
                    entry.kind === 'message'
                      ? taskCards.cardsByMessageId.get(entry.message.id)
                      : undefined;
                  const key =
                    entry.kind === 'assistant'
                      ? `a-${entry.messageIds[0] ?? entry.id}`
                      : resolvedTaskResult
                        ? `task-card-${resolvedTaskResult.task.id}`
                        : String(entry.message.id);
                  const highlighted = highlightedId === entryId;
                  const isStoppedNote = stoppedAtId === entryId && !conversation.replying;
                  let entryProposals: readonly TaskProposal[] = EMPTY_PROPOSALS;
                  if (entry.kind === 'assistant') {
                    let collected: TaskProposal[] | undefined;
                    let seenIds: Set<string> | undefined;
                    for (const mid of entry.messageIds) {
                      const list = proposalsByMessageId.get(mid);
                      if (!list) continue;
                      if (!collected) {
                        collected = [];
                        seenIds = new Set();
                      }
                      for (const p of list) {
                        if (seenIds!.has(p.approvalId)) continue;
                        seenIds!.add(p.approvalId);
                        collected.push(p);
                      }
                    }
                    if (collected && collected.length > 0) entryProposals = collected;
                  } else if (entry.message.proposals && entry.message.proposals.length > 0) {
                    entryProposals = entry.message.proposals;
                  }
                  const visibleEntryProposals =
                    entryProposals.length > 0
                      ? filterVisibleProposals(entryProposals, {
                          approvals: state.approvals,
                          settled: state.settled,
                          resultCardTaskIds: taskCards.resultCardTaskIds,
                        })
                      : EMPTY_PROPOSALS;
                  const entryTaskLinkIds = taskCards.taskLinkIdsByEntryId.get(entryId);
                  if (
                    entry.kind === 'assistant' &&
                    !entry.text &&
                    !entry.error &&
                    visibleEntryProposals.length === 0 &&
                    (entryTaskLinkIds?.length ?? 0) === 0 &&
                    resolveConversationActivities(entry.leadingActivity, {
                      proposals: entryProposals,
                      taskIds: entry.taskIds,
                      approvals: state.approvals,
                    }).length === 0 &&
                    resolveConversationActivities(entry.trailingActivity, {
                      proposals: entryProposals,
                      taskIds: entry.taskIds,
                      approvals: state.approvals,
                    }).length === 0 &&
                    !isStoppedNote
                  ) {
                    return null;
                  }
                  if (
                    entry.kind === 'message' &&
                    entry.message.role === 'assistant' &&
                    !entry.message.text &&
                    !entry.message.error &&
                    visibleEntryProposals.length === 0 &&
                    (entryTaskLinkIds?.length ?? 0) === 0 &&
                    resolveConversationActivities(entry.message.activity ?? [], {
                      proposals: entry.message.proposals,
                      taskIds: entry.message.taskIds,
                      approvals: state.approvals,
                    }).length === 0 &&
                    !isStoppedNote
                  ) {
                    return null;
                  }
                  const hasDynamicCards =
                    visibleEntryProposals.length > 0 ||
                    (entryTaskLinkIds?.length ?? 0) > 0 ||
                    Boolean(resolvedTaskResult);
                  const hasRetry =
                    entry.kind === 'assistant'
                      ? Boolean(entry.error)
                      : Boolean(entry.message.error);
                  const rowNow = hasDynamicCards ? now : 0;
                  const rowTasks = hasDynamicCards ? state.tasks : EMPTY_TASKS;
                  const rowTasksById = hasDynamicCards ? tasksById : undefined;
                  const rowApprovals =
                    visibleEntryProposals.length > 0 ? state.approvals : undefined;
                  const rowSettled = visibleEntryProposals.length > 0 ? state.settled : undefined;
                  const rowResultIds =
                    visibleEntryProposals.length > 0 ? taskCards.resultCardTaskIds : undefined;
                  const rowReplying = hasDynamicCards || hasRetry ? conversation.replying : false;
                  const rowOffline = hasDynamicCards || hasRetry ? offline : false;
                  return (
                    <Fragment key={key}>
                      {showDay && <DayDivider label={dayHeading(at, now)} />}
                      <View
                        onLayout={(ev) => {
                          const y = ev.nativeEvent.layout.y;
                          entryYRef.current.set(entryId, y);
                          if (pendingJumpEntryIdRef.current === entryId) {
                            pendingJumpEntryIdRef.current = undefined;
                            requestAnimationFrame(() => jumpToMessage(entryId));
                          }
                        }}
                        style={
                          highlighted
                            ? {
                                backgroundColor: theme.color['accent.soft'],
                                borderRadius: theme.radius.card,
                              }
                            : undefined
                        }
                      >
                        {entry.kind === 'assistant' ? (
                          <GroupedAssistantRow
                            entry={entry}
                            entryIndex={absoluteIdx}
                            proposals={entryProposals}
                            approvals={rowApprovals}
                            settledApprovals={rowSettled}
                            resultCardTaskIds={rowResultIds}
                            tasks={rowTasks}
                            tasksById={rowTasksById}
                            taskLinkIds={entryTaskLinkIds}
                            now={rowNow}
                            replying={rowReplying}
                            offline={rowOffline}
                            settle={settle}
                            onContinueTask={handleContinueTask}
                            onLongPressPassage={handleLongPressPassage}
                            onRetryEntry={handleRetryEntry}
                            retryDisabled={rowOffline || rowReplying}
                            onReplyTarget={replyToMessage}
                            attachmentSource={attachmentSource}
                            onPreview={setPreviewSrc}
                          />
                        ) : (
                          <MessageRow
                            message={entry.message}
                            entryIndex={absoluteIdx}
                            tasks={rowTasks}
                            tasksById={rowTasksById}
                            taskLinkIds={entryTaskLinkIds}
                            resolvedTaskResult={resolvedTaskResult}
                            routines={
                              entry.message.role === 'notice' && entry.message.routineId
                                ? state.routines
                                : undefined
                            }
                            now={rowNow}
                            approvals={rowApprovals}
                            settledApprovals={rowSettled}
                            resultCardTaskIds={rowResultIds}
                            replying={rowReplying}
                            offline={rowOffline}
                            settle={settle}
                            attachmentSource={attachmentSource}
                            canJump={canJump}
                            onJumpToMessage={jumpToMessage}
                            onContinueTask={handleContinueTask}
                            onLongPressPassage={handleLongPressPassage}
                            onRetryEntry={handleRetryEntry}
                            retryDisabled={rowOffline || rowReplying}
                            onReplyTarget={replyToMessage}
                            onPreview={setPreviewSrc}
                          />
                        )}
                        {isStoppedNote && (
                          <Text
                            style={[
                              textStyle(theme, 'secondary', 'regular'),
                              { color: theme.color['text.muted'], marginTop: theme.space['2'] },
                            ]}
                          >
                            {t('chat.live.stopped')}
                          </Text>
                        )}
                      </View>
                    </Fragment>
                  );
                })}

                {visibleOutgoing.map((o) => (
                  <View key={`out-${o.key}`} style={[styles.userWrap, { gap: theme.space['1'] }]}>
                    {o.about && (
                      <AboutLine
                        about={o.about}
                        canJump={
                          o.about.kind === 'message'
                            ? entryIdByMessageId.has(Number(o.about.id))
                            : false
                        }
                        onJumpToMessage={jumpToMessage}
                      />
                    )}
                    {o.refs && hasChatRefs(o.refs) && <RefsLine refs={o.refs} />}
                    {o.previews && o.previews.length > 0 && (
                      <MobileAttachmentGallery
                        sources={o.previews}
                        onPreview={setPreviewSrc}
                        align="end"
                      />
                    )}
                    {Boolean(o.text) && (
                      <View
                        style={{
                          maxWidth: '85%',
                          backgroundColor: theme.color['accent.soft'],
                          borderRadius: theme.radius.sheet,
                          paddingHorizontal: theme.space['4'],
                          paddingVertical: theme.space['3'],
                        }}
                      >
                        <CollapsibleText
                          text={o.text}
                          maxLines={8}
                          maxChars={500}
                          style={[
                            textStyle(theme, 'reading', 'regular'),
                            { color: theme.color['text.primary'] },
                          ]}
                        />
                      </View>
                    )}
                    <Text
                      style={[
                        textStyle(theme, 'caption', 'regular'),
                        { color: theme.color['text.muted'] },
                      ]}
                    >
                      {t('assistant.sending')}
                    </Text>
                  </View>
                ))}
              </View>
            )}

            {lastUser &&
              visibleOutgoing.length === 0 &&
              !conversation.replying &&
              conversation.messages.at(-1)?.id === lastUser.id && (
                <Text
                  style={[
                    textStyle(theme, 'caption', 'regular'),
                    styles.delivered,
                    { color: theme.color['text.muted'] },
                  ]}
                >
                  {t('assistant.delivered')}
                </Text>
              )}

            {/* Live streaming draft (Stop sits above the composer, never here or on Send). */}
            {conversation.replying && (
              <MobileLiveReply
                livePrefixActivity={grouped.livePrefixActivity}
                replyStartedAt={replyStartedAt}
                replying={conversation.replying}
                offline={offline}
                visibleLiveTaskIds={visibleLiveTaskIds}
                tasks={state.tasks}
                tasksById={tasksById}
                now={now}
              />
            )}

            {orphanProposals.length > 0 && (
              <TaskHandoffList
                proposals={orphanProposals}
                approvals={state.approvals}
                settled={state.settled}
                tasks={state.tasks}
                resultCardTaskIds={taskCards.resultCardTaskIds}
                now={now}
                replying={conversation.replying}
                offline={offline}
                settle={settle}
                onContinueTask={(target) => {
                  setInstructTarget(target);
                  setAbout(undefined);
                  inputRef.current?.focus();
                }}
              />
            )}

            {/* Approvals in conversation */}
            {(settled.length > 0 || cards.length > 0) && (
              <View
                onLayout={(ev) => {
                  approvalYRef.current = ev.nativeEvent.layout.y;
                  approvalHeightRef.current = ev.nativeEvent.layout.height;
                }}
                style={{ gap: theme.space['3'] }}
              >
                {settled.map((approval) => (
                  <ConversationSettledRow key={approval.id} approval={approval} />
                ))}
                {cards.map((approval) => (
                  <ApprovalCard
                    key={approval.id}
                    approval={approval}
                    taskTitle={t('assistant.cardFrom')}
                    conversation={conversation}
                  />
                ))}
                {cards.length > 0 && (
                  <Text
                    style={[
                      textStyle(theme, 'secondary', 'regular'),
                      { color: theme.color['text.secondary'] },
                    ]}
                  >
                    {t('chat.approval.hint')}
                  </Text>
                )}
              </View>
            )}

            {keepSpace > 0 && <View style={{ height: keepSpace }} />}
          </ScrollView>

          {/* Floating long-press passage toolbar (ask / copy). */}
          {passagePick && (
            <View
              style={[
                styles.floatingBarWrap,
                { bottom: theme.space['3'], paddingHorizontal: theme.space['4'] },
              ]}
            >
              <View
                style={[
                  styles.inlineRow,
                  theme.overlayShadow,
                  {
                    backgroundColor: theme.color['text.primary'],
                    borderRadius: theme.radius.full,
                    overflow: 'hidden',
                  },
                ]}
              >
                <Pressable
                  accessibilityRole="button"
                  onPress={() => {
                    setAbout({
                      kind: 'message',
                      id: String(passagePick.messageId),
                      title: passagePick.text,
                    });
                    setPassagePick(null);
                    inputRef.current?.focus();
                  }}
                  style={{
                    minHeight: theme.size.touch,
                    justifyContent: 'center',
                    paddingLeft: theme.space['4'] + theme.space['1'],
                    paddingRight: theme.space['3'],
                  }}
                >
                  <Text
                    style={[
                      textStyle(theme, 'body', 'semibold'),
                      { color: theme.color['surface.page'] },
                    ]}
                  >
                    {t('chat.selection.ask')}
                  </Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  onPress={() => {
                    void copyToClipboard(passagePick.text);
                    setPassagePick(null);
                  }}
                  style={{
                    minHeight: theme.size.touch,
                    justifyContent: 'center',
                    paddingLeft: theme.space['3'],
                    paddingRight: theme.space['4'] + theme.space['1'],
                  }}
                >
                  <Text
                    style={[
                      textStyle(theme, 'body', 'medium'),
                      { color: theme.color['surface.page'] },
                    ]}
                  >
                    {t('chat.selection.copy')}
                  </Text>
                </Pressable>
              </View>
            </View>
          )}
        </View>

        {/* Bottom dock: back-to-card bar, queued bubbles, Stop bar, floating scroll-to-bottom + composer */}
        <PullUpBar swipeEnabled={!keyboardVisible && text.length === 0}>
          <View
            style={{
              paddingHorizontal: theme.space['3'],
              paddingTop: theme.space['1'],
              paddingBottom: keyboardVisible ? theme.space['2'] : bottomBarPadding(insets.bottom),
              gap: theme.space['1'],
              backgroundColor: theme.color['surface.page'],
            }}
          >
            <ScrollToBottomButton
              visible={showScrollBtn}
              onPress={() =>
                applyScrollDirective(
                  scrollCtrlRef.current.onJumpToBottom(Date.now(), conversation.replying),
                )
              }
            />
            <ComposerAttachmentFeedback
              error={composerFeedback}
              permissionDenied={imageDraft.permissionDenied}
              hasFailedImages={imageDraft.hasFailedImages}
              disabled={sending || imageDraft.uploading}
              onOpenSettings={imageDraft.openSystemSettings}
              onRetryAll={() => void imageDraft.prepareAndUploadAll()}
            />

            {/* Back-to-card notice when approval card scrolls out of view. */}
            {approvalOutOfView && latestApproval && (
              <View
                style={[
                  styles.inlineRow,
                  {
                    minHeight: theme.size.touch,
                    gap: theme.space['2'],
                    paddingLeft: theme.space['1'],
                  },
                ]}
              >
                <Text
                  numberOfLines={1}
                  style={[
                    textStyle(theme, 'secondary', 'regular'),
                    styles.flex1,
                    { color: theme.color['text.secondary'] },
                  ]}
                >
                  {latestApproval.state === 'waiting'
                    ? t('chat.approval.waitingBanner', { what: latestApproval.what })
                    : latestApproval.what}
                </Text>
                <Button
                  variant="link"
                  onPress={() => {
                    const ay = approvalYRef.current;
                    if (ay !== undefined) {
                      applyScrollDirective(
                        scrollCtrlRef.current.onJumpToOffset(Math.max(0, ay - 24), Date.now()),
                      );
                    }
                  }}
                >
                  {t('chat.approval.backToCard')}
                </Button>
              </View>
            )}

            {/* Queued messages: muted bubbles with send-now and withdraw actions, guarded by useSettle. */}
            {queue.length > 0 &&
              (() => {
                const queueItems = queue.map((item) => {
                  const stateLabel =
                    item.state === 'offline'
                      ? t('chat.queue.waitingOnline')
                      : item.state === 'held'
                        ? t('chat.queue.held')
                        : t('chat.queue.queued');
                  return (
                    <View
                      key={item.id}
                      style={[
                        styles.inlineRow,
                        {
                          minHeight: theme.size.touch,
                          backgroundColor: theme.color['surface.sunken'],
                          borderRadius: theme.radius.sheet,
                          paddingLeft: theme.space['4'],
                          paddingRight: theme.space['1'],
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
                        {stateLabel}
                      </Text>
                      <Text
                        numberOfLines={1}
                        style={[
                          textStyle(theme, 'secondary', 'regular'),
                          styles.flex1,
                          { color: theme.color['text.primary'] },
                        ]}
                      >
                        {item.text}
                      </Text>
                      {!offline && (
                        <Button
                          variant="ghost"
                          onPress={settle.guard(() => handleSendQueuedNow(item))}
                        >
                          {t('chat.queue.sendNow')}
                        </Button>
                      )}
                      <Button
                        variant="ghost"
                        accessibilityLabel={t('chat.queue.withdrawAria', { text: item.text })}
                        onPress={settle.guard(() => handleWithdrawQueued(item.id))}
                      >
                        {t('chat.queue.withdraw')}
                      </Button>
                    </View>
                  );
                });
                return queue.length > 2 ? (
                  <ScrollView
                    nestedScrollEnabled
                    style={{ maxHeight: 160 }}
                    contentContainerStyle={{ gap: theme.space['2'] }}
                  >
                    {queueItems}
                  </ScrollView>
                ) : (
                  queueItems
                );
              })()}

            {!instructTarget && typingTrigger && (
              <View
                style={[
                  theme.overlayShadow,
                  {
                    backgroundColor: theme.color['surface.card'],
                    borderRadius: theme.radius.card,
                    borderWidth: StyleSheet.hairlineWidth,
                    borderColor: theme.color.line,
                    maxHeight: 200,
                    overflow: 'hidden',
                  },
                ]}
              >
                <ScrollView keyboardShouldPersistTaps="handled" nestedScrollEnabled>
                  {typingTrigger.kind === 'project' ? (
                    triggerProjects.projects.length === 0 &&
                    triggerProjects.repositories.length === 0 ? (
                      <Text
                        style={[
                          textStyle(theme, 'secondary', 'regular'),
                          { color: theme.color['text.muted'], padding: theme.space['3'] },
                        ]}
                      >
                        {typingTrigger.query.trim()
                          ? t('chat.refs.noMatch')
                          : t('chat.refs.emptyProjects')}
                      </Text>
                    ) : (
                      [...triggerProjects.projects, ...triggerProjects.repositories].map(
                        (item, idx) => (
                          <Pressable
                            key={`${item.kind}:${item.id}`}
                            accessibilityRole="button"
                            onPress={() => pickProjectRef(item, typingTrigger)}
                            style={{
                              minHeight: theme.size.touch,
                              flexDirection: 'row',
                              alignItems: 'center',
                              gap: theme.space['2'],
                              paddingHorizontal: theme.space['3'],
                              paddingVertical: theme.space['2'],
                              borderTopWidth: idx > 0 ? StyleSheet.hairlineWidth : 0,
                              borderTopColor: theme.color.line,
                            }}
                          >
                            {item.kind === 'project' ? (
                              <Folder size={16} color={theme.color['text.secondary']} />
                            ) : (
                              <GitBranch size={16} color={theme.color['text.secondary']} />
                            )}
                            <View style={styles.flex1}>
                              <Text
                                numberOfLines={1}
                                style={[
                                  textStyle(theme, 'body', 'medium'),
                                  { color: theme.color['text.primary'] },
                                ]}
                              >
                                {item.name}
                              </Text>
                              <Text
                                numberOfLines={1}
                                style={[
                                  textStyle(theme, 'caption', 'regular'),
                                  { color: theme.color['text.muted'] },
                                ]}
                              >
                                {item.description}
                              </Text>
                            </View>
                          </Pressable>
                        ),
                      )
                    )
                  ) : triggerSkills.length === 0 ? (
                    <Text
                      style={[
                        textStyle(theme, 'secondary', 'regular'),
                        { color: theme.color['text.muted'], padding: theme.space['3'] },
                      ]}
                    >
                      {typingTrigger.query.trim()
                        ? t('chat.refs.noMatch')
                        : t('chat.refs.emptySkills')}
                    </Text>
                  ) : (
                    triggerSkills.map((skill, idx) => (
                      <Pressable
                        key={skill.id}
                        accessibilityRole="button"
                        onPress={() => pickSkillRef(skill, typingTrigger)}
                        style={{
                          minHeight: theme.size.touch,
                          flexDirection: 'row',
                          alignItems: 'center',
                          gap: theme.space['2'],
                          paddingHorizontal: theme.space['3'],
                          paddingVertical: theme.space['2'],
                          borderTopWidth: idx > 0 ? StyleSheet.hairlineWidth : 0,
                          borderTopColor: theme.color.line,
                        }}
                      >
                        <BookOpenText size={16} color={theme.color['text.secondary']} />
                        <View style={styles.flex1}>
                          <Text
                            numberOfLines={1}
                            style={[
                              monoStyle(theme, 'body'),
                              { color: theme.color['text.primary'] },
                            ]}
                          >
                            {skill.name}
                          </Text>
                          <Text
                            numberOfLines={1}
                            style={[
                              textStyle(theme, 'caption', 'regular'),
                              { color: theme.color['text.muted'] },
                            ]}
                          >
                            {skill.description}
                          </Text>
                        </View>
                      </Pressable>
                    ))
                  )}
                </ScrollView>
              </View>
            )}

            <View style={[styles.thumbRow, { gap: theme.space['2'] }]}>
              {!keyboardVisible && <NavOrb />}
              <View
                style={[
                  styles.flex1,
                  {
                    backgroundColor: theme.color['surface.sunken'],
                    borderRadius: theme.radius.sheet,
                    padding: theme.space['1'],
                    gap: theme.space['1'],
                  },
                ]}
              >
                {instructTarget && (
                  <View
                    style={[
                      styles.inlineRow,
                      {
                        minHeight: theme.size.touch,
                        paddingLeft: theme.space['3'],
                        gap: theme.space['2'],
                      },
                    ]}
                  >
                    <ArrowBendUpRight size={16} color={theme.color.accent} />
                    <Text
                      numberOfLines={1}
                      style={[
                        textStyle(theme, 'secondary', 'regular'),
                        styles.flex1,
                        { color: theme.color['text.secondary'] },
                      ]}
                    >
                      {t('assistant.taskCard.instructMode', { title: instructTarget.title })}
                    </Text>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={t('assistant.taskCard.clearInstruct')}
                      onPress={settle.guard(() => {
                        settle.moved();
                        setInstructTarget(undefined);
                      })}
                      style={[
                        styles.sendBtn,
                        { width: theme.size.touch, height: theme.size.touch },
                      ]}
                    >
                      <X size={16} color={theme.color['text.secondary']} />
                    </Pressable>
                  </View>
                )}
                {!instructTarget && about && (
                  <View
                    style={[
                      styles.inlineRow,
                      {
                        minHeight: theme.size.touch,
                        paddingLeft: theme.space['3'],
                        gap: theme.space['2'],
                      },
                    ]}
                  >
                    {about.kind === 'message' ? (
                      <ArrowBendUpLeft size={16} color={theme.color['text.secondary']} />
                    ) : (
                      <LinkSimple size={16} color={theme.color['text.secondary']} />
                    )}
                    <Text
                      numberOfLines={1}
                      style={[
                        textStyle(theme, 'secondary', 'regular'),
                        styles.flex1,
                        { color: theme.color['text.secondary'] },
                      ]}
                    >
                      {about.kind === 'message'
                        ? about.title
                        : t('assistant.about', { title: about.title })}
                    </Text>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={
                        about.kind === 'message'
                          ? t('assistant.replyRemove')
                          : t('assistant.aboutRemove')
                      }
                      onPress={settle.guard(() => {
                        settle.moved();
                        setAbout(undefined);
                      })}
                      style={[
                        styles.sendBtn,
                        { width: theme.size.touch, height: theme.size.touch },
                      ]}
                    >
                      <X size={16} color={theme.color['text.secondary']} />
                    </Pressable>
                  </View>
                )}
                {!instructTarget && hasChatRefs(refs) && (
                  <ScrollView
                    horizontal
                    showsHorizontalScrollIndicator={false}
                    keyboardShouldPersistTaps="handled"
                    contentContainerStyle={{
                      flexDirection: 'row',
                      alignItems: 'center',
                      gap: theme.space['2'],
                      paddingHorizontal: theme.space['2'],
                      paddingTop: theme.space['1'],
                    }}
                  >
                    {refs.project && (
                      <View
                        style={[
                          styles.inlineRow,
                          {
                            minHeight: 32,
                            backgroundColor: theme.color['surface.card'],
                            borderRadius: theme.radius.full,
                            borderWidth: StyleSheet.hairlineWidth,
                            borderColor: theme.color.line,
                            paddingLeft: theme.space['3'],
                            paddingRight: theme.space['1'],
                            gap: theme.space['1'],
                          },
                        ]}
                      >
                        {refs.project.kind === 'project' ? (
                          <Folder size={14} color={theme.color['text.secondary']} />
                        ) : (
                          <GitBranch size={14} color={theme.color['text.secondary']} />
                        )}
                        <Text
                          numberOfLines={1}
                          style={[
                            textStyle(theme, 'caption', 'regular'),
                            { color: theme.color['text.muted'] },
                          ]}
                        >
                          {refs.project.kind === 'project'
                            ? t('chat.refs.projectKind')
                            : t('chat.refs.repoKind')}
                        </Text>
                        <Text
                          numberOfLines={1}
                          style={[
                            textStyle(theme, 'secondary', 'regular'),
                            { color: theme.color['text.primary'], maxWidth: 160 },
                          ]}
                        >
                          {refs.project.name}
                        </Text>
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={t('chat.refs.removeProject')}
                          hitSlop={6}
                          onPress={() =>
                            setRefs((prev) => (prev.skills?.length ? { skills: prev.skills } : {}))
                          }
                          style={[styles.sendBtn, { width: 28, height: 28 }]}
                        >
                          <X size={14} color={theme.color['text.muted']} />
                        </Pressable>
                      </View>
                    )}
                    {(refs.skills ?? []).map((skill) => (
                      <View
                        key={skill.id}
                        style={[
                          styles.inlineRow,
                          {
                            minHeight: 32,
                            backgroundColor: theme.color['surface.card'],
                            borderRadius: theme.radius.full,
                            borderWidth: StyleSheet.hairlineWidth,
                            borderColor: theme.color.line,
                            paddingLeft: theme.space['3'],
                            paddingRight: theme.space['1'],
                            gap: theme.space['1'],
                          },
                        ]}
                      >
                        <BookOpenText size={14} color={theme.color['text.secondary']} />
                        <Text
                          style={[
                            textStyle(theme, 'caption', 'regular'),
                            { color: theme.color['text.muted'] },
                          ]}
                        >
                          {t('chat.refs.skillKind')}
                        </Text>
                        <Text
                          numberOfLines={1}
                          style={[
                            monoStyle(theme, 'caption'),
                            { color: theme.color['text.primary'], maxWidth: 140 },
                          ]}
                        >
                          {skill.name}
                        </Text>
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={t('chat.refs.removeSkill', { name: skill.name })}
                          hitSlop={6}
                          onPress={() =>
                            setRefs((prev) => {
                              const next = (prev.skills ?? []).filter((s) => s.id !== skill.id);
                              return {
                                ...(prev.project ? { project: prev.project } : {}),
                                ...(next.length > 0 ? { skills: next } : {}),
                              };
                            })
                          }
                          style={[styles.sendBtn, { width: 28, height: 28 }]}
                        >
                          <X size={14} color={theme.color['text.muted']} />
                        </Pressable>
                      </View>
                    ))}
                  </ScrollView>
                )}
                <ComposerAttachmentStrip
                  images={imageDraft.images}
                  disabled={sending || imageDraft.uploading}
                  onPreview={imageDraft.setPreviewSrc}
                  onRemove={imageDraft.removeImage}
                  onRetry={(key) => void imageDraft.retryImage(key)}
                />
                <View style={[styles.composerRow, { gap: theme.space['1'] }]}>
                  {instructTarget ? (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={
                        visionBlocked ? t('assistant.visionHint') : t('assistant.addImage')
                      }
                      disabled={!canAddMore}
                      onPress={imageDraft.openPicker}
                      style={[
                        styles.sendBtn,
                        {
                          width: theme.size.touch,
                          height: theme.size.touch,
                          borderRadius: theme.radius.full,
                          opacity: canAddMore ? 1 : 0.4,
                        },
                      ]}
                    >
                      <ImageSquare size={20} color={theme.color['text.secondary']} />
                    </Pressable>
                  ) : (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={t('chat.composer.plusAria')}
                      disabled={sending}
                      onPress={() => {
                        Keyboard.dismiss();
                        setRefSheetQuery('');
                        setRefSheetMode('menu');
                      }}
                      style={[
                        styles.sendBtn,
                        {
                          width: theme.size.touch,
                          height: theme.size.touch,
                          borderRadius: theme.radius.full,
                          opacity: sending ? 0.4 : 1,
                        },
                      ]}
                    >
                      <Plus size={20} color={theme.color['text.secondary']} />
                    </Pressable>
                  )}
                  <TextInput
                    ref={inputRef}
                    value={text}
                    onChangeText={(nextVal) => {
                      setText(nextVal);
                      if (!instructTarget) {
                        const match = detectComposerTrigger(nextVal, nextVal.length);
                        if (match?.kind === 'skill') ensureSkills();
                        setTypingTrigger(match);
                      } else if (typingTrigger) {
                        setTypingTrigger(undefined);
                      }
                    }}
                    editable={!sending}
                    multiline
                    blurOnSubmit={false}
                    maxLength={8000}
                    placeholder={composerPlaceholder}
                    placeholderTextColor={theme.color['text.muted']}
                    style={[
                      textStyle(theme, 'heading', 'regular'),
                      styles.flex1,
                      {
                        minHeight: theme.size.touch,
                        maxHeight: composerMaxHeight,
                        color: theme.color['text.primary'],
                        paddingHorizontal: theme.space['2'],
                        paddingVertical: theme.space['2'],
                      },
                    ]}
                  />
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={
                      sending || imageDraft.uploading
                        ? t('mobile.image.sending')
                        : composerAction.label
                    }
                    accessibilityState={{
                      disabled: composerAction.disabled,
                      busy: sending || imageDraft.uploading,
                    }}
                    disabled={composerAction.disabled}
                    onPress={
                      composerAction.mode === 'stop' ? handleStop : settle.guard(() => void send())
                    }
                    style={[
                      styles.sendBtn,
                      {
                        width: theme.size.touch,
                        height: theme.size.touch,
                        borderRadius: theme.radius.full,
                        backgroundColor:
                          composerAction.mode === 'stop'
                            ? theme.color['text.primary']
                            : composerAction.disabled
                              ? theme.color['surface.sunken']
                              : theme.color.accent,
                      },
                    ]}
                  >
                    {sending || imageDraft.uploading ? (
                      <WorkingRing size={14} borderWidth={2} color={theme.color.accent} />
                    ) : composerAction.icon === 'square' ? (
                      <Stop size={16} weight="fill" color={theme.color['surface.card']} />
                    ) : (
                      <PaperPlaneTilt
                        size={18}
                        weight="fill"
                        color={
                          composerAction.disabled
                            ? theme.color['text.muted']
                            : theme.color['accent.on']
                        }
                      />
                    )}
                  </Pressable>
                </View>
              </View>
            </View>
          </View>
        </PullUpBar>

        {/* Outline bottom sheet grouped by day (Today redesign §5.4). */}
        <BottomSheet
          open={outlineOpen}
          onClose={() => setOutlineOpen(false)}
          title={t('chat.outline.title')}
        >
          <ScrollView style={{ maxHeight: 420 }}>
            {outlineGroups.map((group, idx) => {
              const isCurrent = group.entryId === activeGroup?.entryId;
              return (
                <Fragment key={group.entryId}>
                  {group.day && (
                    <Text
                      style={[
                        textStyle(theme, 'secondary', 'regular'),
                        {
                          color: theme.color['text.muted'],
                          paddingHorizontal: theme.space['3'],
                          paddingTop: idx === 0 ? 0 : theme.space['4'],
                          paddingBottom: theme.space['1'],
                        },
                      ]}
                    >
                      {group.day}
                    </Text>
                  )}
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => {
                      setOutlineOpen(false);
                      requestAnimationFrame(() => jumpToMessage(group.entryId));
                    }}
                    style={{
                      minHeight: 48,
                      justifyContent: 'center',
                      paddingHorizontal: theme.space['3'],
                      paddingVertical: theme.space['3'],
                      borderRadius: theme.radius.sheet,
                      backgroundColor: isCurrent ? theme.color['surface.sunken'] : 'transparent',
                    }}
                  >
                    <Text
                      numberOfLines={1}
                      style={[
                        textStyle(theme, 'body', isCurrent ? 'semibold' : 'medium'),
                        { color: theme.color['text.primary'] },
                      ]}
                    >
                      {group.title}
                    </Text>
                  </Pressable>
                  {isCurrent &&
                    group.sections.map((sectionTitle, sIdx) => (
                      <Pressable
                        key={`${group.entryId}-${sIdx}`}
                        accessibilityRole="button"
                        onPress={() => {
                          setOutlineOpen(false);
                          requestAnimationFrame(() => jumpToMessage(group.entryId));
                        }}
                        style={{
                          minHeight: theme.size.touch,
                          justifyContent: 'center',
                          paddingLeft: theme.space['8'],
                          paddingRight: theme.space['3'],
                          paddingVertical: theme.space['2'],
                        }}
                      >
                        <Text
                          numberOfLines={1}
                          style={[
                            textStyle(theme, 'body', 'regular'),
                            { color: theme.color['text.secondary'] },
                          ]}
                        >
                          {sectionTitle}
                        </Text>
                      </Pressable>
                    ))}
                </Fragment>
              );
            })}
          </ScrollView>
        </BottomSheet>

        <BottomSheet
          open={refSheetMode !== null}
          onClose={() => {
            setRefSheetMode(null);
            setRefSheetQuery('');
          }}
          title={
            refSheetMode === 'project'
              ? t('chat.refs.pickProjectTitle')
              : refSheetMode === 'skill'
                ? t('chat.refs.pickSkillTitle')
                : t('chat.composer.plusMenuLabel')
          }
          scrollable
        >
          {refSheetMode === 'menu' ? (
            <View style={{ gap: theme.space['2'] }}>
              <Pressable
                accessibilityRole="button"
                disabled={!canAddMore}
                onPress={() => {
                  setRefSheetMode(null);
                  imageDraft.openPicker();
                }}
                style={{
                  minHeight: 52,
                  flexDirection: 'row',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: theme.space['3'],
                  paddingHorizontal: theme.space['3'],
                  borderRadius: theme.radius.row,
                  borderWidth: StyleSheet.hairlineWidth,
                  borderColor: theme.color.line,
                  opacity: canAddMore ? 1 : 0.45,
                }}
              >
                <View style={[styles.inlineRow, styles.flex1, { gap: theme.space['3'] }]}>
                  <ImageSquare size={18} color={theme.color['text.secondary']} />
                  <Text
                    style={[
                      textStyle(theme, 'body', 'medium'),
                      { color: theme.color['text.primary'] },
                    ]}
                  >
                    {t('chat.composer.menuAttachPhoto')}
                  </Text>
                </View>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                onPress={() => {
                  setRefSheetQuery('');
                  setRefSheetMode('project');
                }}
                style={{
                  minHeight: 52,
                  flexDirection: 'row',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: theme.space['3'],
                  paddingHorizontal: theme.space['3'],
                  borderRadius: theme.radius.row,
                  borderWidth: StyleSheet.hairlineWidth,
                  borderColor: theme.color.line,
                }}
              >
                <View style={[styles.inlineRow, styles.flex1, { gap: theme.space['3'] }]}>
                  <Folder size={18} color={theme.color['text.secondary']} />
                  <Text
                    style={[
                      textStyle(theme, 'body', 'medium'),
                      { color: theme.color['text.primary'] },
                    ]}
                  >
                    {t('chat.composer.menuProject')}
                  </Text>
                </View>
                <Text
                  style={[
                    textStyle(theme, 'caption', 'regular'),
                    {
                      color: theme.color['text.secondary'],
                      backgroundColor: theme.color['surface.sunken'],
                      borderRadius: theme.radius.mark,
                      paddingHorizontal: theme.space['2'],
                      paddingVertical: theme.space['1'],
                    },
                  ]}
                >
                  {t('chat.refs.projectCountTag', { count: projects.length })}
                </Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                onPress={() => {
                  ensureSkills();
                  setRefSheetQuery('');
                  setRefSheetMode('skill');
                }}
                style={{
                  minHeight: 52,
                  flexDirection: 'row',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: theme.space['3'],
                  paddingHorizontal: theme.space['3'],
                  borderRadius: theme.radius.row,
                  borderWidth: StyleSheet.hairlineWidth,
                  borderColor: theme.color.line,
                }}
              >
                <View style={[styles.inlineRow, styles.flex1, { gap: theme.space['3'] }]}>
                  <BookOpenText size={18} color={theme.color['text.secondary']} />
                  <Text
                    style={[
                      textStyle(theme, 'body', 'medium'),
                      { color: theme.color['text.primary'] },
                    ]}
                  >
                    {t('chat.composer.menuSkill')}
                  </Text>
                </View>
                <Text
                  style={[
                    textStyle(theme, 'caption', 'regular'),
                    {
                      color: theme.color['text.secondary'],
                      backgroundColor: theme.color['surface.sunken'],
                      borderRadius: theme.radius.mark,
                      paddingHorizontal: theme.space['2'],
                      paddingVertical: theme.space['1'],
                    },
                  ]}
                >
                  {t('chat.refs.skillCountTag', {
                    count: skills.filter((s) => s.enabled).length,
                  })}
                </Text>
              </Pressable>
            </View>
          ) : (
            <View style={{ gap: theme.space['3'] }}>
              <TextInput
                value={refSheetQuery}
                onChangeText={setRefSheetQuery}
                placeholder={
                  refSheetMode === 'project'
                    ? t('chat.refs.searchProject')
                    : t('chat.refs.searchSkill')
                }
                placeholderTextColor={theme.color['text.muted']}
                style={[
                  textStyle(theme, 'body', 'regular'),
                  {
                    minHeight: theme.size.touch,
                    borderRadius: theme.radius.button,
                    borderWidth: StyleSheet.hairlineWidth,
                    borderColor: theme.color.line,
                    backgroundColor: theme.color['surface.sunken'],
                    color: theme.color['text.primary'],
                    paddingHorizontal: theme.space['3'],
                    paddingVertical: theme.space['2'],
                  },
                ]}
              />
              {refSheetMode === 'project' ? (
                sheetProjects.projects.length === 0 && sheetProjects.repositories.length === 0 ? (
                  <Text
                    style={[
                      textStyle(theme, 'secondary', 'regular'),
                      { color: theme.color['text.muted'] },
                    ]}
                  >
                    {refSheetQuery.trim() ? t('chat.refs.noMatch') : t('chat.refs.emptyProjects')}
                  </Text>
                ) : (
                  <View style={{ gap: theme.space['2'] }}>
                    {[...sheetProjects.projects, ...sheetProjects.repositories].map((item) => {
                      const selected =
                        refs.project?.kind === item.kind && refs.project.id === item.id;
                      return (
                        <Pressable
                          key={`${item.kind}:${item.id}`}
                          accessibilityRole="button"
                          onPress={() => pickProjectRef(item)}
                          style={{
                            minHeight: 52,
                            flexDirection: 'row',
                            alignItems: 'center',
                            gap: theme.space['3'],
                            paddingHorizontal: theme.space['3'],
                            paddingVertical: theme.space['2'],
                            borderRadius: theme.radius.row,
                            borderWidth: StyleSheet.hairlineWidth,
                            borderColor: theme.color.line,
                          }}
                        >
                          {item.kind === 'project' ? (
                            <Folder size={18} color={theme.color['text.secondary']} />
                          ) : (
                            <GitBranch size={18} color={theme.color['text.secondary']} />
                          )}
                          <View style={styles.flex1}>
                            <Text
                              numberOfLines={1}
                              style={[
                                textStyle(theme, 'body', 'medium'),
                                { color: theme.color['text.primary'] },
                              ]}
                            >
                              {item.name}
                            </Text>
                            <Text
                              numberOfLines={1}
                              style={[
                                textStyle(theme, 'caption', 'regular'),
                                { color: theme.color['text.muted'] },
                              ]}
                            >
                              {item.description}
                            </Text>
                          </View>
                          {selected && <Check size={16} color={theme.color.accent} />}
                        </Pressable>
                      );
                    })}
                  </View>
                )
              ) : sheetSkills.length === 0 ? (
                <Text
                  style={[
                    textStyle(theme, 'secondary', 'regular'),
                    { color: theme.color['text.muted'] },
                  ]}
                >
                  {refSheetQuery.trim() ? t('chat.refs.noMatch') : t('chat.refs.emptySkills')}
                </Text>
              ) : (
                <View style={{ gap: theme.space['2'] }}>
                  {sheetSkills.map((skill) => {
                    const selected = Boolean(refs.skills?.some((s) => s.id === skill.id));
                    return (
                      <Pressable
                        key={skill.id}
                        accessibilityRole="button"
                        onPress={() => pickSkillRef(skill)}
                        style={{
                          minHeight: 52,
                          flexDirection: 'row',
                          alignItems: 'center',
                          gap: theme.space['3'],
                          paddingHorizontal: theme.space['3'],
                          paddingVertical: theme.space['2'],
                          borderRadius: theme.radius.row,
                          borderWidth: StyleSheet.hairlineWidth,
                          borderColor: theme.color.line,
                        }}
                      >
                        <BookOpenText size={18} color={theme.color['text.secondary']} />
                        <View style={styles.flex1}>
                          <Text
                            numberOfLines={1}
                            style={[
                              monoStyle(theme, 'body'),
                              { color: theme.color['text.primary'] },
                            ]}
                          >
                            {skill.name}
                          </Text>
                          <Text
                            numberOfLines={1}
                            style={[
                              textStyle(theme, 'caption', 'regular'),
                              { color: theme.color['text.muted'] },
                            ]}
                          >
                            {skill.description}
                          </Text>
                        </View>
                        {selected && <Check size={16} color={theme.color.accent} />}
                      </Pressable>
                    );
                  })}
                </View>
              )}
            </View>
          )}
        </BottomSheet>

        <ComposerAttachmentModals
          pickerOpen={imageDraft.pickerOpen}
          onClosePicker={() => imageDraft.setPickerOpen(false)}
          onPickLibrary={() => void imageDraft.pickFromLibrary()}
          onTakePhoto={() => void imageDraft.takePhoto()}
          previewSrc={imageDraft.previewSrc}
          onClosePreview={() => imageDraft.setPreviewSrc(undefined)}
        />
      </KeyboardContainer>
    </MobileMarkdownMediaProvider>
  );
}

const styles = StyleSheet.create({
  flex1: {
    flex: 1,
  },
  centerText: {
    textAlign: 'center',
  },
  inlineRow: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  clip: {
    overflow: 'hidden',
  },
  spaceBetween: {
    justifyContent: 'space-between',
  },
  tabular: {
    fontVariant: ['tabular-nums'],
  },
  dayDivider: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  dayLine: {
    flex: 1,
    height: StyleSheet.hairlineWidth,
  },
  eventLine: {
    flex: 1,
    height: 1,
  },
  noticeRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
  },
  userWrap: {
    alignItems: 'flex-end',
  },
  delivered: {
    textAlign: 'right',
    marginTop: -24,
  },
  thumbRow: {
    flexDirection: 'row',
    alignItems: 'flex-end',
  },
  composerRow: {
    flexDirection: 'row',
    alignItems: 'flex-end',
  },
  sendBtn: {
    alignItems: 'center',
    justifyContent: 'center',
  },
  floatingBarWrap: {
    position: 'absolute',
    left: 0,
    right: 0,
    alignItems: 'center',
  },
  pendingRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
  },
  thumbImage: {
    width: '100%',
    height: '100%',
  },
  rotated: {
    transform: [{ rotate: '180deg' }],
  },
});
