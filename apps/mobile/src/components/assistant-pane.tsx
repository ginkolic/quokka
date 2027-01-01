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
  dayAndTime,
  dayHeading,
  dayKey,
  duration,
  ended,
  entryAt,
  extractMarkdownImageTargets,
  formatTaskStartedAt,
  groupConversation,
  hasChatRefs,
  isPendingNextTask,
  latestCompletedAssistantReplyMs,
  messageQuoteTitle,
  requestStopReply,
  resolveConversationActivities,
  resolveConversationTaskCards,
  resolveLiveReplyPhase,
  routineMessageKind,
  routinePreview,
  selectVisibleAssistantSegments,
  taskElapsedMs,
  taskLineSaysStatus,
  taskRounds,
  isNoticeItem,
  onChatJump,
  parseReportRef,
  takeChatJump,
  toNewChatMessageRefs,
  type ConversationEntry,
  type ResolvedTaskResult,
} from '@quokka/client-core';
import type {
  Approval,
  ChatAbout,
  ChatActivity,
  ChatMessage,
  ChatRefs,
  Routine,
  Task,
  TaskProposal,
} from '@quokka/protocol';
import { t } from '@quokka/strings';
import * as Haptics from 'expo-haptics';
import { useIsFocused, useRouter } from 'expo-router';
import {
  ArrowBendUpLeft,
  BookOpenText,
  CalendarDots,
  CaretDown,
  CaretRight,
  ChatCircle,
  Check,
  Copy,
  Folder,
  GitBranch,
  Info,
  LinkSimple,
  ListBullets,
  Stop,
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
import { Keyboard, Platform, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { createChatScrollController, type ScrollDirective } from '../lib/chat-scroll.ts';
import type { QueuedMessage } from '../lib/queue-codec.ts';
import { loadQueue, saveQueue } from '../state/queue-store.ts';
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
  type MobileImageSource,
} from '../lib/images.ts';
import { extractH2Titles, formatOutlineTitle } from '../lib/markdown-ast.ts';
import {
  collectOrphanProposals,
  filterVisibleProposals,
  isConversationApproval,
  selectOutsideConversationNeedsYouItem,
} from '../lib/task-handoff.ts';
import { useMobileSmoothStream } from '../lib/use-smooth-stream.ts';
import { useAssistantDraft, useNow, useQuokka, useSettledCards } from '../state/quokka.tsx';
import { markMobileChatSeen } from '../state/since-left-seen.ts';
import { monoStyle, textStyle, useTheme } from '../theme/index.tsx';
import { ApprovalCard, isMobileDecisionSettling } from './approval-card.tsx';
import {
  AssistantComposer,
  type MobileComposerInstructPayload,
  type MobileComposerPrefillValue,
  type MobileComposerSendPayload,
} from './assistant-composer.tsx';
import { ChatActivityGroup, ConversationLiveIndicator } from './chat-activity.tsx';
import { MobileAttachmentGallery, MobileFileAttachmentPills } from './composer-attachments.tsx';
import { ImagePreviewModal } from './image-preview-modal.tsx';
import { Markdown } from './markdown.tsx';
import { MobileMarkdownMediaProvider } from './markdown-context.tsx';
import { PhoneReportModal } from './report-modal.tsx';
import { TaskHandoffList } from './task-handoff-card.tsx';
import { TaskLineup } from './task-lineup.tsx';
import { MobileTaskFinishedLine } from './task-finished-line.tsx';
import { MobileTaskResultCard } from './task-result-card.tsx';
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

interface MobileOutlineBaseGroup {
  entryId: number;
  title: string;
  isUserMessage?: boolean;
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
  continuing = false,
  offline,
  visibleLiveTaskIds,
  tasks,
  tasksById,
  now,
}: {
  livePrefixActivity: readonly ChatActivity[];
  replyStartedAt: number | undefined;
  replying: boolean;
  /** True when directly continuing a trailing committed assistant entry. */
  continuing?: boolean;
  offline: boolean;
  visibleLiveTaskIds: string[];
  tasks: Task[];
  tasksById: ReadonlyMap<string, Task>;
  now: number;
}) {
  const theme = useTheme();
  const router = useRouter();
  const liveDraft = useAssistantDraft();
  const rawLiveActivities = useMemo(
    () => [...livePrefixActivity, ...(liveDraft.activity ?? [])],
    [livePrefixActivity, liveDraft.activity],
  );
  const livePhase = useMemo(() => resolveLiveReplyPhase(rawLiveActivities), [rawLiveActivities]);
  const smoothDraft = useMobileSmoothStream(liveDraft.text, replying && !offline);

  return (
    <View style={[{ gap: theme.space['4'] }, continuing && { marginTop: -theme.space['4'] }]}>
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
        isUserMessage: true,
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
  for (let i = 0; i < baseGroups.length; i++) {
    const base = baseGroups[i]!;
    const dk = dayKey(base.at);
    const dayLabel = dk !== lastDay ? dayHeading(base.at, now) : undefined;
    lastDay = dk;
    const sections: string[] = [];
    for (const text of base.assistantTexts) {
      sections.push(...extractH2Titles(text));
    }
    if (liveDraft && i === baseGroups.length - 1) {
      sections.push(...extractH2Titles(liveDraft));
    }
    const title = base.isUserMessage
      ? formatOutlineTitle(base.title, sections, base.title)
      : base.title;
    groups.push({
      entryId: base.entryId,
      title,
      ...(dayLabel ? { day: dayLabel } : {}),
      sections,
    });
  }
  return groups;
}

const DayDivider = memo(function DayDivider({ label }: { label: string }) {
  const theme = useTheme();
  const router = useRouter();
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
  const router = useRouter();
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
  const router = useRouter();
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
  const router = useRouter();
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
  const router = useRouter();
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
  const { state } = useQuokka();
  const now = useNow(30_000);
  const [reading, setReading] = useState(false);
  const report = about.kind === 'report' ? parseReportRef(about.id) : undefined;
  const routine = report && state.routines?.find((r) => r.id === report.routineId);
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
    if (report) {
      setReading(true);
      return;
    }
    if (about.kind === 'task') {
      router.push({ pathname: '/tasks/[id]', params: { id: about.id, from: 'chat' } });
      return;
    }
    if (about.kind === 'approval') {
      router.push({ pathname: '/decision/[id]', params: { id: about.id } });
      return;
    }
    router.push('/needs-you');
  };
  const line = (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={t('assistant.openAbout', { title: about.title })}
      hitSlop={8}
      // A deleted routine took its reports along; the line only says what was meant.
      disabled={Boolean(report && !routine)}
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
  if (!reading || !report || !routine) return line;
  return (
    <>
      {line}
      <PhoneReportModal
        routine={routine}
        runId={report.runId}
        now={now}
        onClose={() => setReading(false)}
      />
    </>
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
    const turnCount = taskRounds(task);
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
              <TaskLineup key="lineup" task={task} />,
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
  const router = useRouter();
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
  finishedTask,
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
  /** The task this notice says has finished, when its card is further up. */
  finishedTask?: Task | undefined;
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
  const router = useRouter();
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
              linkify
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
            <Pressable
              accessibilityRole="button"
              onPress={() => router.push('/routines')}
              style={[styles.inlineRow, { gap: 2 }]}
            >
              <Text
                style={[
                  textStyle(theme, 'caption', 'medium'),
                  { color: theme.color['text.muted'] },
                ]}
              >
                {t('shell.hub.manageRoutine')}
              </Text>
              <CaretRight size={12} color={theme.color['text.muted']} />
            </Pressable>
          </View>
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
    if (finishedTask) return <MobileTaskFinishedLine task={finishedTask} at={message.at} />;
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
    const noticeAtts = message.attachments ?? [];
    const noticeImages = noticeAtts
      .filter((att) => isImageAttachmentMeta(att))
      .map((att) => attachmentSource(att.id));
    const noticeFiles = noticeAtts.filter((att) => !isImageAttachmentMeta(att));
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
        {noticeImages.length > 0 && (
          <MobileAttachmentGallery sources={noticeImages} onPreview={onPreview} align="start" />
        )}
        {noticeFiles.length > 0 && <MobileFileAttachmentPills files={noticeFiles} align="start" />}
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
  streaming = false,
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
  /** True when this trailing assistant entry is still streaming more turns in the live draft. */
  streaming?: boolean;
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
  const router = useRouter();
  const handleLongPressBlock = useCallback(
    (txt: string) => onLongPressPassage?.(entry.id, txt),
    [onLongPressPassage, entry.id],
  );
  const visibleSegments = useMemo(
    () => selectVisibleAssistantSegments(entry.segments, { settled: !streaming }),
    [entry.segments, streaming],
  );
  const displayText = useMemo(() => {
    const joined = visibleSegments
      .map((seg) => seg.text)
      .filter((part) => part.trim().length > 0)
      .join('\n\n');
    return joined || entry.text;
  }, [visibleSegments, entry.text]);
  const handleReply = useCallback(() => {
    onReplyTarget?.({
      id: entry.id,
      role: 'assistant',
      ...(displayText ? { text: displayText } : {}),
    });
  }, [onReplyTarget, entry.id, displayText]);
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
  const embeddedIds = extractMarkdownImageTargets(displayText).attachmentIds;
  const visibleAtts = (entry.attachments ?? []).filter((att) => !embeddedIds.has(att.id));
  const assistantImageSources = visibleAtts
    .filter((att) => isImageAttachmentMeta(att))
    .map((att) => attachmentSource(att.id));
  const assistantFileAtts = visibleAtts.filter((att) => !isImageAttachmentMeta(att));
  if (
    leadingActivity.length === 0 &&
    !displayText &&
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
      {Boolean(displayText) && (
        <Markdown
          reading
          {...(onLongPressPassage ? { onLongPressBlock: handleLongPressBlock } : {})}
        >
          {displayText}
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
      {!streaming && Boolean(displayText.trim()) && (
        <MessageActions
          tightTop
          {...(displayText ? { text: displayText } : {})}
          {...(onReply ? { onReply } : {})}
        />
      )}
    </View>
  );
});

export function AssistantPane({
  standalone = false,
  onOutlineAvailableChange,
  openOutlineSignal = 0,
}: {
  standalone?: boolean;
  onOutlineAvailableChange?: (available: boolean) => void;
  openOutlineSignal?: number;
} = {}) {
  const theme = useTheme();
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const keyboardVisible = useKeyboardVisible();
  const now = useNow(30_000);
  const settle = useSettle();
  const isFocused = useIsFocused();
  const prevFocusedRef = useRef(isFocused);
  const {
    client,
    session,
    state,
    draftStore,
    prefill,
    consumeAssistantPrefill,
    reconnect,
    loadOlderMessages,
    lastSyncedAt,
  } = useQuokka();
  const [loadingOlderPage, setLoadingOlderPage] = useState(false);
  const [loadOlderFailed, setLoadOlderFailed] = useState(false);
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

  const [about, setAbout] = useState<ChatAbout | undefined>();
  const [instructTarget, setInstructTarget] = useState<Task | undefined>();
  const [composerPrefill, setComposerPrefill] = useState<MobileComposerPrefillValue | undefined>();
  const composerPrefillSeqRef = useRef(0);
  const [focusSignal, setFocusSignal] = useState(0);
  const [hasComposerDraft, setHasComposerDraft] = useState(false);
  const [previewSrc, setPreviewSrc] = useState<MobileImageSource | undefined>();
  const [outlineOpen, setOutlineOpen] = useState(false);
  const [windowSize, setWindowSize] = useState(INITIAL_VISIBLE_ENTRIES);
  const [outgoing, setOutgoing] = useState<Outgoing[]>([]);
  const [queue, setQueue] = useState<QueuedMessage[]>([]);
  const [error, setError] = useState<string | undefined>();
  const [stopRequested, setStopRequested] = useState(false);
  const [stoppedAtId, setStoppedAtId] = useState<number | undefined>();
  const [showScrollBtn, setShowScrollBtn] = useState(false);
  const [highlightedId, setHighlightedId] = useState<number | undefined>();
  const [activeEntryId, setActiveEntryId] = useState<number | undefined>();
  const [passagePick, setPassagePick] = useState<PassagePick | null>(null);
  const [approvalOutOfView, setApprovalOutOfView] = useState(false);
  const [keepSpace, setKeepSpace] = useState(0);

  const counterRef = useRef(0);
  const queueIdRef = useRef(0);
  const scrollRef = useRef<ComponentRef<typeof ScrollView>>(null);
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
  const cardBelowRef = useRef(false);
  const anchorSendKeyRef = useRef<number | undefined>(undefined);
  const prevReplyingRef = useRef(conversation?.replying ?? false);
  const userStoppedRef = useRef(false);
  const pendingImmediateRef = useRef<QueuedMessage | null>(null);
  const scrollRafRef = useRef<number | undefined>(undefined);
  const scrollTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const prevFontSizeRef = useRef(theme.fontSize);

  const cards = useMemo(
    () => Object.values(state.approvals).filter((a) => isConversationApproval(a) && !a.proposal),
    [state.approvals],
  );
  const settled = useSettledCards(state, (a) => isConversationApproval(a) && !a.proposal);
  cardBelowRef.current = cards.length > 0 || settled.length > 0;
  const markdownMedia = useMemo(() => ({ onPreviewImage: setPreviewSrc }), []);

  const attachmentSource = useCallback(
    (id: string): MobileImageSource =>
      remoteAttachmentSource(
        client ? client.attachmentUrl(id) : `/api/assistant/attachments/${encodeURIComponent(id)}`,
        session?.token,
      ),
    [client, session?.token],
  );

  // Unsent messages survive the app being closed; nothing is written before they are read back.
  const [queueLoaded, setQueueLoaded] = useState(false);
  useEffect(() => {
    let active = true;
    void loadQueue().then((saved) => {
      if (!active) return;
      if (saved.length > 0) {
        queueIdRef.current = Math.max(queueIdRef.current, ...saved.map((item) => item.id));
        setQueue((prev) => [...saved, ...prev]);
      }
      setQueueLoaded(true);
    });
    return () => {
      active = false;
    };
  }, []);
  useEffect(() => {
    if (queueLoaded) void saveQueue(queue);
  }, [queue, queueLoaded]);

  useEffect(() => {
    if (!isFocused || !prefill) return;
    const taken = consumeAssistantPrefill();
    if (!taken) return;
    setInstructTarget(undefined);
    setAbout(taken.about);
    composerPrefillSeqRef.current += 1;
    setComposerPrefill({
      seq: composerPrefillSeqRef.current,
      text: taken.text,
      refs: taken.refs ?? {},
      ...(taken.images && taken.images.length > 0 ? { images: taken.images } : {}),
      focus: true,
    });
  }, [isFocused, prefill, consumeAssistantPrefill]);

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

  const hasOutline = outlineBaseGroups.length > 0;
  useEffect(() => {
    onOutlineAvailableChange?.(hasOutline);
  }, [hasOutline, onOutlineAvailableChange]);

  useEffect(() => {
    if (openOutlineSignal > 0 && hasOutline) {
      setOutlineOpen(true);
    }
  }, [openOutlineSignal, hasOutline]);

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

  const handleLoadOlderPage = useCallback(async () => {
    if (loadingOlderPage || offline || !conversation?.hasMore || pendingPrependRef.current) return;
    const { y, contentHeight } = lastScrollMetricsRef.current;
    if (contentHeight > 0) {
      pendingPrependRef.current = { prevContentHeight: contentHeight, prevScrollY: y };
    }
    setLoadingOlderPage(true);
    setLoadOlderFailed(false);
    const res = await loadOlderMessages();
    setLoadingOlderPage(false);
    if (!res.ok) {
      pendingPrependRef.current = null;
      setLoadOlderFailed(true);
    } else if (res.loaded === 0) {
      pendingPrependRef.current = null;
    } else {
      setWindowSize((prev) => prev + res.loaded);
    }
  }, [conversation?.hasMore, loadOlderMessages, loadingOlderPage, offline]);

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
        // A pending card sits below the conversation: landing at the very end would hide both the
        // message just sent and its reply behind that card, so the message leads instead.
        if (cardBelowRef.current) anchorSendKeyRef.current = key;
        else applyScrollDirective(scrollCtrlRef.current.onSend(Date.now()), true);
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

  // A waiting message that fails to send goes back to the queue as not sent, never away.
  const sendQueued = useCallback(
    async (item: QueuedMessage, byPerson: boolean) => {
      const sent = await dispatchMessage(
        item.text,
        item.about,
        item.attachments ?? [],
        byPerson,
        item.refs,
      );
      if (!sent) setQueue((prev) => [{ ...item, state: 'held' }, ...prev]);
    },
    [dispatchMessage],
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
        void sendQueued(next, true);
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
        void sendQueued(next, false);
      }
    }
  }, [conversation?.replying, offline, queue, grouped.entries, sendQueued, settle]);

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

  const handleComposerSend = useCallback(
    async ({
      text: value,
      about: sentAbout,
      refs: sentRefs,
      sentImages,
    }: MobileComposerSendPayload): Promise<boolean> => {
      if (!client) return false;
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
        return true;
      }
      return dispatchMessage(value, sentAbout, sentImages, true, sentRefs);
    },
    [client, offline, conversation?.replying, applyScrollDirective, dispatchMessage],
  );

  const handleComposerInstruct = useCallback(
    async (
      target: Task,
      { text: value, attachmentIds }: MobileComposerInstructPayload,
    ): Promise<boolean> => {
      if (!client) return false;
      const res = await client.instructTask(
        target.id,
        value || undefined,
        attachmentIds.length > 0 ? { attachmentIds } : undefined,
      );
      if (res.ok) {
        setInstructTarget(undefined);
        return true;
      }
      setError(
        res.status === 0
          ? t('assistant.sendFailed')
          : t('assistant.taskCard.instructFailed', {
              detail: res.message ?? t('assistant.sendFailed'),
            }),
      );
      return false;
    },
    [client],
  );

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
    void sendQueued(item, true);
  };

  const handleWithdrawQueued = (id: number) => {
    settle.moved();
    setQueue((prev) => prev.filter((item) => item.id !== id));
  };

  const handleContinueTask = useCallback((target: Task) => {
    setInstructTarget(target);
    setAbout(undefined);
    setFocusSignal((n) => n + 1);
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

  // A search result in the Left Desk shows its message here once the desk has slid away.
  const jumpToMessageRef = useRef(jumpToMessage);
  jumpToMessageRef.current = jumpToMessage;
  useEffect(() => {
    const follow = () => {
      requestAnimationFrame(() => {
        const messageId = takeChatJump();
        if (messageId !== undefined) jumpToMessageRef.current(messageId);
      });
    };
    follow();
    return onChatJump(follow);
  }, []);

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
      setFocusSignal((n) => n + 1);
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
            gap: theme.space['4'],
          },
        ]}
      >
        {offline && (
          <View style={[styles.inlineRow, { gap: theme.space['3'] }]}>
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
                {t('chat.offline.nothingYet')}
              </Text>
            </View>
            <Button variant="ghost" onPress={reconnect}>
              {t('chat.offline.reconnect')}
            </Button>
          </View>
        )}
        <SkeletonRows />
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
            <Button
              variant="primary"
              onPress={() =>
                router.push({ pathname: '/settings/assistant', params: { from: 'chat' } })
              }
            >
              <Text
                style={[
                  textStyle(theme, 'secondary', 'medium'),
                  { color: theme.color['accent.on'] },
                ]}
              >
                {t('assistant.openSettings')}
              </Text>
            </Button>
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
      </View>
    );
  }

  const lastUser = conversation.messages.findLast((m) => m.role === 'user');
  const lastVisibleEntry = visibleEntries.at(-1);
  const continuingAssistant = (() => {
    if (
      !conversation.replying ||
      visibleOutgoing.length > 0 ||
      lastVisibleEntry?.kind !== 'assistant'
    ) {
      return false;
    }
    if (
      Boolean(lastVisibleEntry.text.trim()) ||
      Boolean(lastVisibleEntry.error) ||
      (lastVisibleEntry.attachments?.length ?? 0) > 0 ||
      (taskCards.taskLinkIdsByEntryId.get(lastVisibleEntry.id)?.length ?? 0) > 0
    ) {
      return true;
    }
    const lastProposals: TaskProposal[] = [];
    const seenIds = new Set<string>();
    for (const mid of lastVisibleEntry.messageIds) {
      for (const p of proposalsByMessageId.get(mid) ?? EMPTY_PROPOSALS) {
        if (seenIds.has(p.approvalId)) continue;
        seenIds.add(p.approvalId);
        lastProposals.push(p);
      }
    }
    return (
      filterVisibleProposals(lastProposals, {
        approvals: state.approvals,
        settled: state.settled,
        resultCardTaskIds: taskCards.resultCardTaskIds,
      }).length > 0
    );
  })();
  const activeGroup =
    outlineBaseGroups.find((g) => g.entryId === activeEntryId) ??
    outlineBaseGroups[outlineBaseGroups.length - 1];
  const latestApproval = cards[0] ?? settled[settled.length - 1];
  const syncedMs = lastSyncedAt();
  const syncedIso = syncedMs === undefined ? undefined : new Date(syncedMs).toISOString();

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
          {!standalone && outlineBaseGroups.length > 0 && (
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
                  {syncedIso === undefined
                    ? t('chat.offline.lastSyncBare')
                    : t('chat.offline.lastSync', {
                        time:
                          dayKey(syncedIso) === dayKey(new Date(now).toISOString())
                            ? clockTime(syncedIso)
                            : dayAndTime(syncedIso, now),
                      })}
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
              paddingTop: standalone ? theme.space['4'] : theme.space['6'],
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
                    composerPrefillSeqRef.current += 1;
                    setComposerPrefill({
                      seq: composerPrefillSeqRef.current,
                      text: t('assistant.emptyExample'),
                      fillIfEmpty: true,
                      focus: true,
                    });
                  }}
                >
                  {t('assistant.emptyExample')}
                </Button>
              </Welcome>
            ) : (
              <View style={{ gap: theme.space['8'] }}>
                {visibleWindow.hiddenCount === 0 && conversation.hasMore && (
                  <View style={{ alignItems: 'center' }}>
                    <Button
                      variant="ghost"
                      disabled={loadingOlderPage || offline}
                      onPress={() => void handleLoadOlderPage()}
                    >
                      {loadingOlderPage
                        ? t('chat.loadingOlder')
                        : loadOlderFailed
                          ? t('chat.loadOlderFailed')
                          : t('chat.loadOlder')}
                    </Button>
                  </View>
                )}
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
                    (entry.attachments?.length ?? 0) === 0 &&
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
                    (entry.message.attachments?.length ?? 0) === 0 &&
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
                            streaming={
                              continuingAssistant && absoluteIdx === visibleEntries.length - 1
                            }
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
                            finishedTask={taskCards.finishedLinesByMessageId.get(entry.message.id)}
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
                  <View
                    key={`out-${o.key}`}
                    onLayout={(ev) => {
                      if (anchorSendKeyRef.current !== o.key) return;
                      anchorSendKeyRef.current = undefined;
                      applyScrollDirective(
                        scrollCtrlRef.current.onSend(Date.now(), ev.nativeEvent.layout.y),
                      );
                    }}
                    style={[styles.userWrap, { gap: theme.space['1'] }]}
                  >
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
                          linkify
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
                continuing={continuingAssistant}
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
                anchoredTaskIds={taskCards.cardAnchoredTaskIds}
                now={now}
                replying={conversation.replying}
                offline={offline}
                settle={settle}
                onContinueTask={(target) => {
                  setInstructTarget(target);
                  setAbout(undefined);
                  setFocusSignal((n) => n + 1);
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
                    setFocusSignal((n) => n + 1);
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
          <ScrollToBottomButton
            visible={showScrollBtn && !passagePick}
            onPress={() =>
              applyScrollDirective(
                scrollCtrlRef.current.onJumpToBottom(Date.now(), conversation.replying),
              )
            }
          />
        </View>

        {/* Bottom dock: Needs-you dock, back-to-card bar, queued bubbles + composer */}
        <View
          style={{
            paddingHorizontal: theme.space['3'],
            paddingTop: theme.space['2'],
            paddingBottom: keyboardVisible ? theme.space['2'] : bottomBarPadding(insets.bottom),
            gap: theme.space['1'],
            backgroundColor: theme.color['surface.page'],
            borderTopWidth: StyleSheet.hairlineWidth,
            borderTopColor: showScrollBtn ? theme.color.line : 'transparent',
          }}
        >
          <AssistantComposer
            client={client}
            state={state}
            offline={offline}
            active={isFocused}
            allowOfflineQueue
            replying={isReplying}
            stopRequested={stopRequested}
            vision={conversation.vision}
            surface="card"
            about={about}
            onAboutChange={setAbout}
            instructTarget={instructTarget}
            onClearInstruct={() => setInstructTarget(undefined)}
            prefillValue={composerPrefill}
            focusSignal={focusSignal}
            externalError={error}
            onExternalErrorChange={setError}
            onHasDraftChange={setHasComposerDraft}
            onPreviewImage={setPreviewSrc}
            onSend={handleComposerSend}
            onStop={handleStop}
            onInstruct={handleComposerInstruct}
            settle={settle}
            isSettlingExtra={isMobileDecisionSettling}
            topContent={
              <>
                {conversation.runtime === undefined && conversation.messages.length > 0 && (
                  <Pressable
                    accessibilityRole="link"
                    onPress={() =>
                      router.push({ pathname: '/settings/assistant', params: { from: 'chat' } })
                    }
                    style={[
                      styles.inlineRow,
                      {
                        minHeight: theme.size.touch,
                        borderRadius: theme.radius.row,
                        paddingHorizontal: theme.space['3'],
                        gap: theme.space['2'],
                        backgroundColor: theme.color['surface.sunken'],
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
                      {t('today.noModelCompact')}
                    </Text>
                    <CaretRight size={16} color={theme.color['text.muted']} />
                  </Pressable>
                )}

                {/* One-handed Needs-you strip above composer when items wait outside view. */}
                {!approvalOutOfView &&
                  cards.length === 0 &&
                  (() => {
                    const topItem = selectOutsideConversationNeedsYouItem(
                      state.items,
                      state.approvals,
                    );
                    if (!topItem) return null;
                    const topApproval = topItem.approvalId
                      ? state.approvals[topItem.approvalId]
                      : undefined;
                    const topTitle = topApproval?.what ?? topItem.title;
                    return (
                      <Pressable
                        accessibilityRole="button"
                        onPress={() => {
                          if (topApproval) {
                            router.push({
                              pathname: '/decision/[id]',
                              params: { id: topApproval.id },
                            });
                          } else if (topItem.taskId && topItem.taskId !== 'assistant') {
                            router.push({
                              pathname: '/tasks/[id]',
                              params: { id: topItem.taskId, from: 'chat' },
                            });
                          } else {
                            router.push('/needs-you');
                          }
                        }}
                        style={({ pressed }) => [
                          styles.inlineRow,
                          {
                            minHeight: theme.size.touch,
                            borderRadius: theme.radius.row,
                            paddingHorizontal: theme.space['3'],
                            gap: theme.space['2'],
                            backgroundColor: pressed
                              ? theme.color['surface.sunken']
                              : theme.color['status.needsYou.soft'],
                          },
                        ]}
                      >
                        <View
                          style={{
                            width: 8,
                            height: 8,
                            borderRadius: theme.radius.full,
                            backgroundColor: theme.color['status.needsYou'],
                          }}
                        />
                        <Text
                          numberOfLines={1}
                          style={[
                            textStyle(theme, 'secondary', 'medium'),
                            styles.flex1,
                            { color: theme.color['text.primary'] },
                          ]}
                        >
                          {t('shell.hub.needsYouDock', { title: topTitle })}
                        </Text>
                        <View style={[styles.inlineRow, { gap: 2 }]}>
                          <Text
                            style={[
                              textStyle(theme, 'caption', 'medium'),
                              { color: theme.color['status.needsYou'] },
                            ]}
                          >
                            {t(isNoticeItem(topItem) ? 'shell.hub.viewNow' : 'shell.hub.decideNow')}
                          </Text>
                          <CaretRight size={12} color={theme.color['status.needsYou']} />
                        </View>
                      </Pressable>
                    );
                  })()}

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
              </>
            }
          />
        </View>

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

        <ImagePreviewModal source={previewSrc} onClose={() => setPreviewSrc(undefined)} />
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
