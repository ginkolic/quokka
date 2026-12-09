// The conversation with the main assistant (DESIGN 2, 4, 8, 13; Today redesign §5.4, §4.4.4):
// centered 720px reading column with a vertically centered right-edge dot message navigator on
// desktop (>=1024) and a scrim-backed drawer/bottom sheet below 1024. User messages sit in
// accent.soft bubbles with hover-revealed timestamps; assistant replies have no bubble and use
// 17px reading text. Only the user's actions move the page; streaming and queued messages never
// scroll the reader's place.
import { Popover } from '@base-ui/react/popover';
import { Tooltip } from '@base-ui/react/tooltip';
import {
  attachmentUrl,
  buildTaskCardSummary,
  chatAboutRef,
  cleanStepTitle,
  clockTime,
  dayAndTime,
  dayHeading,
  dayKey,
  detectComposerTrigger,
  EMPTY_DRAFT,
  ended,
  entryAt,
  extractMarkdownImageTargets,
  filterProjectCandidates,
  filterSkillCandidates,
  formatTaskStartedAt,
  groupConversation,
  hasChatRefs,
  instructTask,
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
  sendMessage,
  skillsList,
  stopReply,
  stripComposerTrigger,
  taskLineSaysStatus,
  taskResultKey,
  toNewChatMessageRefs,
  uploadAttachment,
  type ComposerTriggerMatch,
  type ConversationEntry,
  type ConversationState,
  type DraftSnapshot,
  type DraftStore,
  type NeedsYouState,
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
  Project,
  Routine,
  SkillSummary,
  Task,
  TaskProposal,
} from '@quokka/protocol';
import { t } from '@quokka/strings';
import {
  ArrowBendUpLeft,
  ArrowBendUpRight,
  BookOpenText,
  CalendarDots,
  CaretDown,
  CaretRight,
  ChatCircle,
  Check,
  FileText,
  Folder,
  GitBranch,
  Info,
  LinkSimple,
  ListBullets,
  MagnifyingGlass,
  ArrowUp,
  Paperclip,
  Plus,
  Stop,
  X,
  XCircle,
} from '@phosphor-icons/react';
import {
  Fragment,
  memo,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { ApprovalCard } from '../components/approval-card.tsx';
import { ChatActivityGroup, ConversationLiveIndicator } from '../components/chat-activity.tsx';
import { MarkdownMediaProvider } from '../components/markdown-context.tsx';
import { EmptyState, LinkButton, SignedOut, SkeletonRows, Welcome } from '../components/parts.tsx';
import { RichText } from '../components/rich-text.tsx';
import { TaskHandoffList } from '../components/task-handoff-card.tsx';
import { StatusMark, TaskTime } from '../components/task-parts.tsx';
import { TaskResultCard } from '../components/task-result-card.tsx';
import {
  Alert,
  AttachmentGallery,
  Button,
  cardClass,
  CollapsibleText,
  CopyButton,
  ImagePreviewDialog,
  MetaLine,
  OfflineBanner,
  popoverPopupMotionClass,
  ScrollToBottomButton,
  useDelayedBusy,
  useSettle,
  WorkingRing,
  type SettleGuard,
} from '../components/ui.tsx';
import {
  appendLiveDraftToOutline,
  buildChatOutline,
  CHAT_DEFER_TAIL_COUNT,
  CHAT_WINDOW_STEP,
  computeDesktopOutlineWindow,
  computeInitialRenderStart,
  computeSelectionToolbarPos,
  computeSmoothScrollStep,
  computeStableRenderStart,
  createWebChatScrollController,
  DESKTOP_OUTLINE_MAX_HEIGHT_PX,
  extractMarkdownSections,
  filterPendingOutgoing,
  holdQueueOnStop,
  INITIAL_CHAT_WINDOW,
  resolveOutlineEntryIndex,
  stableConversationEntryKey,
  syncQueueConnection,
  type OutlineGroup,
  type OutlinePart,
  type QueuedItemState,
  type QueuedMessage,
} from '../lib/chat-helpers.ts';
import {
  collectOrphanProposals,
  collectProposalsForMessageIds,
  filterVisibleProposals,
} from '../lib/task-handoff.ts';
import {
  ACCEPTED_CHAT_ATTACHMENTS,
  ACCEPTED_FILE_ACCEPT,
  isImageChatAttachment,
  MAX_ATTACHMENTS,
  normalizeImageMime,
  prepareAttachmentForUpload,
} from '../lib/image.ts';
import { formatPoliteAnnouncement } from '../lib/live-announce.ts';
import { onLinkClick, PATHS, taskPath } from '../lib/router.ts';
import { removeSettledCard, useSettledCards } from '../lib/settled-cards.ts';
import { useShell } from '../lib/shell-context.ts';
import { markChatSeen } from '../lib/since-left-seen.ts';
import { useNow } from '../lib/use-now.ts';
import { useSmoothStream } from '../lib/use-smooth-stream.ts';

/** A draft handed to the composer from elsewhere, and what it is about. */
interface Prefill {
  text: string;
  about?: ChatAbout;
}

let prefill: Prefill | undefined;

/**
 * Hand a draft to the Conversation composer, such as from a Today item. `about` travels with it:
 * the composer shows its title, and the assistant is told which item it is, so the draft never
 * carries internal ids.
 */
export function setAssistantPrefill(text: string, about?: ChatAbout): void {
  prefill = about ? { text, about } : { text };
}

function takeAssistantPrefill(): Prefill | undefined {
  const value = prefill;
  prefill = undefined;
  return value;
}

/** An image or file added to the composer while uploading or ready to send. */
interface PendingAttachment {
  key: number;
  kind: 'image' | 'file';
  filename: string;
  previewUrl?: string;
  status: 'uploading' | 'ready' | 'error';
  attachment?: ChatAttachment;
  error?: string;
}

interface OutgoingAttachment {
  kind: 'image' | 'file';
  previewUrl?: string;
  filename?: string;
}

/** A message the person sent that the daemon has not confirmed in the message list yet. */
interface Outgoing {
  key: number;
  confirmedId?: number;
  text: string;
  at: string;
  about?: ChatAbout;
  refs?: ChatRefs;
  attachments?: OutgoingAttachment[];
}

export {
  buildChatOutline,
  computeSelectionToolbarPos,
  holdQueueOnStop,
  syncQueueConnection,
  type OutlineGroup,
  type OutlinePart,
  type QueuedItemState,
  type QueuedMessage,
};

interface SelectionToolbarState {
  messageId: number;
  text: string;
  blockEl: HTMLElement | null;
  top: number;
  left: number;
  press: boolean;
}

type ScrollAnchor = { kind: 'end' } | { kind: 'element'; id: string; back: number };

const COMPOSER_MIN_HEIGHT = 44;
const COMPOSER_MAX_HEIGHT = 164; // 6 lines at 17px × 1.5 + vertical padding
const LONG_PRESS_MS = 450;
const LONG_PRESS_MOVE_PX = 10;
const EMPTY_TASKS: Task[] = [];
const EMPTY_PROPOSALS: readonly TaskProposal[] = [];
const EMPTY_PROJECTS: readonly Project[] = [];
const EMPTY_CACHED_REPOS: readonly string[] = [];
const EMPTY_SKILLS: readonly SkillSummary[] = [];

/** Binary search the last element whose top (relative to scroller content) is <= cutoff. */
function findLastSectionAtOrBefore(
  sections: NodeListOf<HTMLElement>,
  boxTop: number,
  scrollTop: number,
  cutoff: number,
): HTMLElement | undefined {
  let lo = 0;
  let hi = sections.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const el = sections[mid]!;
    const top = el.getBoundingClientRect().top - boxTop + scrollTop;
    if (top <= cutoff) {
      found = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return found >= 0 ? sections[found] : undefined;
}

/** Binary search the first child whose bottom is below `boxTop + 4` (first visible row). */
function findFirstVisibleChild(children: HTMLCollection, boxTop: number): HTMLElement | undefined {
  let lo = 0;
  let hi = children.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const el = children[mid] as HTMLElement;
    if (el.getBoundingClientRect().bottom > boxTop + 4) {
      found = mid;
      hi = mid - 1;
    } else {
      lo = mid + 1;
    }
  }
  return found >= 0 ? (children[found] as HTMLElement) : undefined;
}

function isCoarsePointer(): boolean {
  return typeof window !== 'undefined' && Boolean(window.matchMedia?.('(pointer: coarse)').matches);
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches)
  );
}

function topInside(el: HTMLElement, ancestor: HTMLElement): number {
  return el.getBoundingClientRect().top - ancestor.getBoundingClientRect().top + ancestor.scrollTop;
}

function leftInside(el: HTMLElement, ancestor: HTMLElement): number {
  return (
    el.getBoundingClientRect().left - ancestor.getBoundingClientRect().left + ancestor.scrollLeft
  );
}

function blockPlainText(el: HTMLElement): string {
  const copy = el.cloneNode(true) as HTMLElement;
  for (const list of copy.querySelectorAll('ul, ol')) list.remove();
  return (copy.textContent ?? '').replace(/\s+/g, ' ').trim();
}

/** Explicit project/repository and skill references attached to a sent user message. */
function RefsLine({ refs }: { refs: ChatRefs }) {
  const hasProject = Boolean(refs.project);
  const skills = refs.skills ?? [];
  if (!hasProject && skills.length === 0) return null;
  return (
    <div className="flex max-w-full flex-wrap items-center justify-end gap-x-3 gap-y-1 px-1 text-caption text-text-muted">
      {refs.project && (
        <span className="inline-flex max-w-full items-center gap-1">
          {refs.project.kind === 'project' ? (
            <Folder aria-hidden size={14} className="shrink-0" />
          ) : (
            <GitBranch aria-hidden size={14} className="shrink-0" />
          )}
          <span className="truncate">
            {refs.project.kind === 'project'
              ? t('chat.refs.projectLine', { name: refs.project.name })
              : t('chat.refs.repoLine', { name: refs.project.name })}
          </span>
        </span>
      )}
      {skills.map((skill) => (
        <span key={skill.id} className="inline-flex max-w-full items-center gap-1">
          <BookOpenText aria-hidden size={14} className="shrink-0" />
          <span className="truncate">{t('chat.refs.skillLine', { name: skill.name })}</span>
        </span>
      ))}
    </div>
  );
}

/** The card, item, task, or quoted passage a user message refers to, clickable in context. */
function AboutLine({
  about,
  canJump,
  onJumpToMessage,
}: {
  about: ChatAbout;
  canJump?: boolean;
  onJumpToMessage?: (messageId: number) => void;
}) {
  const { openTaskPanel } = useShell();
  if (about.kind === 'message') {
    const targetId = Number(about.id);
    if (canJump && onJumpToMessage && Number.isSafeInteger(targetId) && targetId > 0) {
      return (
        <button
          type="button"
          onClick={() => onJumpToMessage(targetId)}
          aria-label={t('chat.reply.jumpToQuote')}
          className="flex min-h-11 max-w-full cursor-pointer items-center gap-2 rounded-mark px-1 text-left text-secondary text-text-secondary transition-colors hover:text-text-primary"
        >
          <ArrowBendUpLeft aria-hidden size={16} className="shrink-0" />
          <span className="min-w-0 truncate">{about.title}</span>
        </button>
      );
    }
    return (
      <span className="flex max-w-full items-center gap-2 px-1 text-secondary text-text-muted">
        <ArrowBendUpLeft aria-hidden size={16} className="shrink-0" />
        <span className="min-w-0 truncate">{about.title}</span>
      </span>
    );
  }
  if (about.kind === 'task') {
    return (
      <a
        href={taskPath(about.id)}
        aria-label={t('assistant.openAbout', { title: about.title })}
        onClick={(event) => {
          if (
            event.button !== 0 ||
            event.metaKey ||
            event.ctrlKey ||
            event.shiftKey ||
            event.altKey
          )
            return;
          event.preventDefault();
          openTaskPanel(about.id, 'chat');
        }}
        className="flex max-w-full items-center gap-1 text-caption text-text-muted transition-colors hover:text-text-primary"
      >
        <LinkSimple aria-hidden size={16} className="shrink-0" />
        <span className="truncate">{t('assistant.about', { title: about.title })}</span>
      </a>
    );
  }
  return (
    <a
      href={PATHS.today}
      aria-label={t('assistant.openAbout', { title: about.title })}
      onClick={onLinkClick('today', 'chat')}
      className="flex max-w-full items-center gap-1 text-caption text-text-muted transition-colors hover:text-text-primary"
    >
      <LinkSimple aria-hidden size={16} className="shrink-0" />
      <span className="truncate">{t('assistant.about', { title: about.title })}</span>
    </a>
  );
}

function DayDivider({ label }: { label: string }) {
  return (
    <li
      role="separator"
      aria-label={label}
      className="-my-4 flex items-center gap-3 text-caption text-text-muted"
    >
      <span aria-hidden className="h-px flex-1 bg-line" />
      <span>{label}</span>
      <span aria-hidden className="h-px flex-1 bg-line" />
    </li>
  );
}

function MessageActions({
  text,
  onReply,
  tightTop = false,
}: {
  text?: string;
  onReply?: () => void;
  tightTop?: boolean;
}) {
  if (!text && !onReply) return null;

  return (
    <div className={'qk-message-actions -ml-2 flex items-center' + (tightTop ? ' -mt-3' : '')}>
      {text && (
        <CopyButton
          text={text}
          label={t('assistant.copyFull')}
          copiedLabel={t('assistant.copied')}
          iconSize={16}
          iconOnly
          className="qk-message-action size-8"
        />
      )}
      {onReply && (
        <button
          type="button"
          onClick={onReply}
          aria-label={t('assistant.reply')}
          title={t('assistant.reply')}
          className="qk-message-action inline-flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-row text-text-muted transition-[color,background-color,scale,transform] active:scale-[0.97] hover:bg-surface-sunken hover:text-text-primary motion-reduce:transition-colors motion-reduce:active:scale-100"
        >
          <ArrowBendUpLeft aria-hidden size={16} className="shrink-0" />
        </button>
      )}
    </div>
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
  const message = reason.trim()
    ? t('chat.failed.withReason', { reason: reason.trim() })
    : t('chat.failed.prefix');
  return (
    <div className="flex flex-wrap items-start gap-2 text-body text-status-failed">
      <XCircle aria-hidden size={20} className="mt-0.5 shrink-0" />
      <div className="min-w-0 flex-1">
        <CollapsibleText
          text={message}
          maxChars={200}
          maxLines={4}
          clampClass="line-clamp-4"
          textClassName="text-body text-status-failed"
        />
      </div>
      <Button variant="secondary" disabled={disabled} onClick={onRetry}>
        {t('chat.failed.retry')}
      </Button>
    </div>
  );
}

/** Calm outcome row replacing an approval card once decided in conversation (Today redesign §5.4). */
function ConversationSettledRow({ approval }: { approval: Approval }) {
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
    <li className="qk-enter rounded-card bg-surface-sunken px-4 py-3">
      <article
        aria-label={t('approval.card', { what: approval.what })}
        className="flex items-start gap-2"
      >
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <span
            role="status"
            className={
              'flex items-center gap-2 text-secondary font-medium ' +
              (approved ? 'text-status-done' : 'text-text-secondary')
            }
          >
            {approved && <Check aria-hidden size={16} className="shrink-0" />}
            <span className="min-w-0 [overflow-wrap:anywhere]">{headline}</span>
          </span>
          {approval.preview && (
            <p className="line-clamp-3 text-secondary [overflow-wrap:anywhere] text-text-secondary">
              {approval.preview}
            </p>
          )}
        </div>
        {!approved && !denied && (
          <button
            type="button"
            onClick={() => removeSettledCard(approval.id)}
            aria-label={t('approval.settled.remove')}
            title={t('approval.settled.remove')}
            className="flex size-11 shrink-0 cursor-pointer items-center justify-center rounded-button text-text-muted transition-colors hover:bg-surface-card hover:text-text-primary"
          >
            <X aria-hidden size={20} />
          </button>
        )}
      </article>
    </li>
  );
}

function TaskLink({ task, now }: { task: Task; now: number }) {
  const { openTaskPanel } = useShell();
  const active = !ended(task);
  const stepText = active
    ? task.currentStep
      ? cleanStepTitle(task.currentStep)
      : t('handoff.startedPreparing')
    : undefined;
  const startedAt = task.createdAt || task.startedAt;
  const startedLabel = formatTaskStartedAt(startedAt);
  return (
    <a
      href={taskPath(task.id)}
      aria-label={t('task.card.openAria', { title: task.title })}
      onClick={(event) => {
        if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
          return;
        event.preventDefault();
        openTaskPanel(task.id, 'chat');
      }}
      onKeyDown={(event) => {
        if (event.key !== ' ') return;
        event.preventDefault();
        openTaskPanel(task.id, 'chat');
      }}
      className="flex min-h-11 items-start gap-3 px-4 py-3 transition-[background-color,opacity] hover:bg-surface-sunken active:opacity-90 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent"
    >
      <span className="mt-1 flex size-4 shrink-0 items-center justify-center">
        <StatusMark status={task.status} />
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-1">
        <span className="flex min-w-0 items-center justify-between gap-2">
          <span className="min-w-0 truncate font-semibold text-text-primary">{task.title}</span>
          <CaretRight aria-hidden size={16} className="shrink-0 text-text-muted" />
        </span>
        {stepText && (
          <span className="truncate text-secondary text-text-secondary" title={stepText}>
            {stepText}
          </span>
        )}
        {taskLineSaysStatus(task) && (
          <span className="sr-only">{t(`task.status.${task.status}`)}</span>
        )}
        <MetaLine
          items={[
            task.runtime,
            startedLabel && (
              <time key="started" dateTime={startedAt} className="tabular-nums">
                {startedLabel}
              </time>
            ),
            !taskLineSaysStatus(task) && t(`task.status.${task.status}`),
            (task.turnCount ?? 1) > 1 && t('task.turnDivider', { num: task.turnCount ?? 1 }),
            buildTaskCardSummary(task).prLabel,
            <TaskTime key="time" task={task} now={now} />,
          ]}
        />
      </span>
    </a>
  );
}

function Tasks({
  ids,
  tasks,
  now,
  offline = false,
  onContinueTask,
}: {
  ids: string[] | undefined;
  tasks: Task[];
  now: number;
  offline?: boolean | undefined;
  onContinueTask?: ((task: Task) => void) | undefined;
}) {
  const found = (ids ?? []).flatMap((id) => tasks.filter((task) => task.id === id));
  if (found.length === 0) return null;
  if (found.every((task) => !ended(task) && !isPendingNextTask(task))) {
    return (
      <ul className={`${cardClass} divide-y divide-line overflow-hidden`}>
        {found.map((task) => (
          <li key={task.id}>
            <TaskLink task={task} now={now} />
          </li>
        ))}
      </ul>
    );
  }
  return (
    <div className="flex min-w-0 flex-col gap-2">
      {found.map((task) =>
        ended(task) || isPendingNextTask(task) ? (
          <TaskResultCard
            key={task.id}
            task={task}
            resultKey={taskResultKey(task.id, `turn:${Math.max(1, task.turnCount ?? 1)}`)}
            now={now}
            offline={offline}
            {...(onContinueTask ? { onContinueTask } : {})}
          />
        ) : (
          <div key={task.id} className={`${cardClass} overflow-hidden`}>
            <TaskLink task={task} now={now} />
          </div>
        ),
      )}
    </div>
  );
}

const highlightBg = 'rounded-card bg-accent-soft transition-colors';

function RoutineCheckNotice({
  message,
  highlighted,
  itemRef,
  onReply,
}: {
  message: ChatMessage;
  highlighted?: boolean;
  itemRef?: (el: HTMLLIElement | null) => void;
  onReply?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const hasInstruction = message.text.trim().length > 0;
  const title = message.routineTitle || t('routine.kind.check');
  const panelId = `routine-instruction-${message.id}`;

  return (
    <li
      ref={itemRef}
      data-id={`q-${message.id}`}
      tabIndex={-1}
      className={
        'min-w-0 rounded-button bg-surface-sunken outline-none transition-colors ' +
        (highlighted ? 'outline-2 outline-offset-2 outline-accent' : '')
      }
    >
      {hasInstruction ? (
        <button
          type="button"
          aria-expanded={open}
          aria-controls={panelId}
          aria-label={t(
            open ? 'assistant.routine.hideInstruction' : 'assistant.routine.showInstruction',
          )}
          onClick={() => setOpen((v) => !v)}
          className="flex min-h-11 w-full cursor-pointer items-center justify-between gap-2 rounded-button px-3 text-left transition-colors hover:text-text-primary"
        >
          <span className="flex min-w-0 flex-1 items-center gap-2">
            <CalendarDots aria-hidden size={16} className="shrink-0 text-text-muted" />
            <span className="truncate text-secondary font-medium text-text-primary">{title}</span>
          </span>
          <span className="flex shrink-0 items-center gap-2 text-caption text-text-muted">
            <time dateTime={message.at} className="tabular-nums">
              {clockTime(message.at)}
            </time>
            <CaretDown
              aria-hidden
              size={16}
              className={
                'shrink-0 transition-transform motion-reduce:transition-none ' +
                (open ? 'rotate-180' : '')
              }
            />
          </span>
        </button>
      ) : (
        <div className="flex min-h-11 items-center justify-between gap-2 px-3">
          <span className="flex min-w-0 flex-1 items-center gap-2">
            <CalendarDots aria-hidden size={16} className="shrink-0 text-text-muted" />
            <span className="truncate text-secondary font-medium text-text-primary">{title}</span>
          </span>
          <time
            dateTime={message.at}
            className="shrink-0 text-caption text-text-muted tabular-nums"
          >
            {clockTime(message.at)}
          </time>
        </div>
      )}
      {hasInstruction && open && (
        <div id={panelId} className="flex flex-col gap-1 border-t border-line px-3 pt-2 pb-3">
          <span className="text-caption font-medium text-text-muted">
            {t('routines.instructionLabel')}
          </span>
          <p className="max-h-64 overflow-y-auto text-secondary whitespace-pre-wrap [overflow-wrap:anywhere] text-text-secondary">
            {message.text}
          </p>
          {onReply && <MessageActions text={message.text} onReply={onReply} />}
        </div>
      )}
    </li>
  );
}

type ReplyTarget = {
  id: number;
  role: ChatMessage['role'];
  text?: string;
  routineTitle?: string;
};

const Message = memo(function Message({
  message,
  entryIndex,
  tasks,
  taskLinkIds,
  resolvedTaskResult,
  routines,
  now,
  highlighted,
  onRegisterEl,
  latest = false,
  deferBody = false,
  canJump,
  onJumpToMessage,
  onReplyMessage,
  onContinueTask,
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
  tasks: Task[];
  taskLinkIds?: string[] | undefined;
  resolvedTaskResult?: ResolvedTaskResult | undefined;
  routines: Routine[] | undefined;
  now: number;
  highlighted?: boolean;
  /** The newest message with actions, which keeps them in view. */
  latest?: boolean;
  /** True for older entries above the initial viewport so off-screen markdown can defer layout/paint. */
  deferBody?: boolean;
  onRegisterEl?: ((id: number, el: HTMLLIElement | null) => void) | undefined;
  canJump?: ((messageId: number) => boolean) | undefined;
  onJumpToMessage?: ((messageId: number) => void) | undefined;
  onReplyMessage?: ((target: ReplyTarget) => void) | undefined;
  onContinueTask?: ((task: Task) => void) | undefined;
  onRetryEntry?: ((index: number) => void) | undefined;
  retryDisabled?: boolean;
  onPreview: (src: string) => void;
  approvals?: Readonly<Record<string, Approval>> | undefined;
  settledApprovals?: Readonly<Record<string, Approval>> | undefined;
  resultCardTaskIds?: ReadonlySet<string> | undefined;
  replying?: boolean;
  offline?: boolean;
  settle?: SettleGuard | undefined;
}) {
  const itemRef = useCallback(
    (el: HTMLLIElement | null) => {
      onRegisterEl?.(message.id, el);
    },
    [message.id, onRegisterEl],
  );
  const onReply = useMemo(() => {
    if (!onReplyMessage) return undefined;
    if (message.role === 'notice' && message.routineId) {
      return () =>
        onReplyMessage({
          id: message.id,
          role: message.role,
          text: message.text,
          ...(message.routineTitle ? { routineTitle: message.routineTitle } : {}),
        });
    }
    if (message.role === 'assistant') {
      return () =>
        onReplyMessage({
          id: message.id,
          role: 'assistant',
          ...(message.text ? { text: message.text } : {}),
        });
    }
    return undefined;
  }, [
    message.id,
    message.role,
    message.routineId,
    message.routineTitle,
    message.text,
    onReplyMessage,
  ]);
  const onRetry = useMemo(
    () => (onRetryEntry && message.error ? () => onRetryEntry(entryIndex) : undefined),
    [entryIndex, message.error, onRetryEntry],
  );
  if (message.role === 'user')
    return (
      <li
        ref={itemRef}
        data-id={`q-${message.id}`}
        tabIndex={-1}
        className={
          'qk-user-message self-end max-w-[85%] flex flex-col items-end gap-1 outline-none ' +
          (highlighted ? highlightBg : '')
        }
      >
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
        <div className="relative flex min-w-0 max-w-full flex-col items-end gap-1">
          <time
            dateTime={message.at}
            className="qk-user-time pointer-events-none absolute right-full bottom-1 mr-2 select-none whitespace-nowrap text-caption text-text-muted tabular-nums"
          >
            {clockTime(message.at)}
          </time>
          {message.attachments && message.attachments.length > 0 && (
            <AttachmentGallery
              attachments={message.attachments.map((att) => ({
                id: att.id,
                kind: isImageChatAttachment(att) ? 'image' : 'file',
                url: attachmentUrl(att.id),
                ...(att.filename ? { filename: att.filename } : {}),
                bytes: att.bytes,
              }))}
              onPreview={onPreview}
            />
          )}
          {message.text && (
            <div className="min-w-0 max-w-full rounded-sheet bg-accent-soft px-4 py-3">
              <CollapsibleText
                text={message.text}
                maxChars={600}
                maxLines={12}
                clampClass="line-clamp-12"
                textClassName="text-reading whitespace-pre-wrap"
                buttonClassName="-ml-3 -mb-1 px-3"
              />
            </div>
          )}
        </div>
      </li>
    );
  if (message.role === 'notice' && message.routineId) {
    if (routineMessageKind(message, routines) === 'check') {
      return (
        <RoutineCheckNotice
          message={message}
          {...(highlighted ? { highlighted } : {})}
          itemRef={itemRef}
          {...(onReply ? { onReply } : {})}
        />
      );
    }
    return (
      <li
        ref={itemRef}
        data-id={`q-${message.id}`}
        data-answer={`a-${message.id}`}
        data-message-id={message.id}
        data-latest={latest || undefined}
        tabIndex={-1}
        className={
          'qk-message flex min-w-0 flex-col gap-4 outline-none ' + (highlighted ? highlightBg : '')
        }
      >
        <div className="flex items-center justify-between gap-2 text-caption text-text-muted">
          <p className="flex min-w-0 items-center gap-2">
            <CalendarDots aria-hidden size={16} className="shrink-0" />
            <span className="truncate">{message.routineTitle}</span>
          </p>
          <time dateTime={message.at} className="shrink-0 tabular-nums">
            {clockTime(message.at)}
          </time>
        </div>
        <div className={deferBody ? 'qk-chat-body-deferred min-w-0' : 'min-w-0'}>
          <RichText reading sectionPrefix={`a-${message.id}`}>
            {message.text}
          </RichText>
        </div>
        {(message.text || onReply) && (
          <MessageActions
            tightTop
            {...(message.text ? { text: message.text } : {})}
            {...(onReply ? { onReply } : {})}
          />
        )}
      </li>
    );
  }
  if (message.role === 'notice') {
    if (resolvedTaskResult) {
      return (
        <li
          ref={itemRef}
          data-id={`q-${message.id}`}
          tabIndex={-1}
          className={'flex min-w-0 flex-col gap-3 outline-none ' + (highlighted ? highlightBg : '')}
        >
          {ended(resolvedTaskResult.task) || isPendingNextTask(resolvedTaskResult.task) ? (
            <TaskResultCard
              task={resolvedTaskResult.task}
              resultKey={resolvedTaskResult.resultKey}
              now={now}
              offline={offline}
              {...(onContinueTask ? { onContinueTask } : {})}
            />
          ) : (
            <Tasks ids={[resolvedTaskResult.task.id]} tasks={tasks} now={now} />
          )}
        </li>
      );
    }
    return (
      <li
        ref={itemRef}
        className={'flex min-w-0 flex-col gap-2 ' + (highlighted ? highlightBg : '')}
      >
        <div className="flex items-start gap-2 text-secondary text-text-secondary">
          <Info aria-hidden size={16} className="mt-1 shrink-0 text-text-muted" />
          <p className="min-w-0 flex-1 [overflow-wrap:anywhere]">
            <span className="sr-only">{t('assistant.noticeLabel')}</span>
            {message.text}
          </p>
          <time
            dateTime={message.at}
            className="shrink-0 pt-0.5 text-caption text-text-muted tabular-nums"
          >
            {clockTime(message.at)}
          </time>
        </div>
        <Tasks ids={taskLinkIds} tasks={tasks} now={now} />
      </li>
    );
  }
  const visibleActivity = useMemo(
    () =>
      resolveConversationActivities(message.activity ?? [], {
        proposals: message.proposals,
        taskIds: message.taskIds,
        approvals,
      }),
    [message.activity, message.proposals, message.taskIds, approvals],
  );
  const visibleProposals = useMemo(
    () =>
      filterVisibleProposals(message.proposals ?? EMPTY_PROPOSALS, {
        approvals,
        settled: settledApprovals,
        resultCardTaskIds,
      }),
    [message.proposals, approvals, settledApprovals, resultCardTaskIds],
  );
  if (
    !message.text &&
    visibleActivity.length === 0 &&
    !message.error &&
    visibleProposals.length === 0 &&
    (taskLinkIds?.length ?? 0) === 0
  ) {
    return null;
  }
  const visibleAttachments = useMemo(() => {
    const all = message.attachments ?? [];
    if (all.length === 0) return all;
    const embeddedIds = extractMarkdownImageTargets(message.text).attachmentIds;
    return all.filter((att) => !embeddedIds.has(att.id));
  }, [message.attachments, message.text]);
  return (
    <li
      ref={itemRef}
      data-id={`a-${message.id}`}
      data-answer={`a-${message.id}`}
      data-message-id={message.id}
      data-latest={latest || undefined}
      className={'qk-message flex min-w-0 flex-col gap-4 ' + (highlighted ? highlightBg : '')}
    >
      {message.text && (
        <div className={deferBody ? 'qk-chat-body-deferred min-w-0' : 'min-w-0'}>
          <RichText reading sectionPrefix={`a-${message.id}`}>
            {message.text}
          </RichText>
        </div>
      )}
      {visibleAttachments.length > 0 && (
        <AttachmentGallery
          align="start"
          attachments={visibleAttachments.map((att) => ({
            id: att.id,
            kind: isImageChatAttachment(att) ? 'image' : 'file',
            url: attachmentUrl(att.id),
            ...(att.filename ? { filename: att.filename } : {}),
            bytes: att.bytes,
            width: att.width,
            height: att.height,
          }))}
          onPreview={onPreview}
        />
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
      <Tasks
        ids={taskLinkIds}
        tasks={tasks}
        now={now}
        offline={offline}
        {...(onContinueTask ? { onContinueTask } : {})}
      />
      {message.text.trim() && (
        <MessageActions tightTop text={message.text} {...(onReply ? { onReply } : {})} />
      )}
    </li>
  );
});

const GroupedAssistantEntry = memo(function GroupedAssistantEntry({
  entry,
  entryIndex,
  proposals = EMPTY_PROPOSALS,
  approvals,
  settledApprovals,
  resultCardTaskIds,
  tasks,
  taskLinkIds,
  now,
  replying = false,
  streaming = false,
  offline = false,
  settle,
  highlighted,
  latest = false,
  deferBody = false,
  onRegisterEl,
  onReplyMessage,
  onContinueTask,
  onRetryEntry,
  retryDisabled = false,
  onPreview,
}: {
  entry: Extract<ConversationEntry, { kind: 'assistant' }>;
  entryIndex: number;
  proposals?: readonly TaskProposal[];
  approvals?: Readonly<Record<string, Approval>> | undefined;
  settledApprovals?: Readonly<Record<string, Approval>> | undefined;
  resultCardTaskIds?: ReadonlySet<string> | undefined;
  tasks: Task[];
  taskLinkIds?: string[] | undefined;
  now: number;
  replying?: boolean;
  /** True when this trailing assistant entry is still streaming more turns in the live draft. */
  streaming?: boolean;
  offline?: boolean;
  settle?: SettleGuard | undefined;
  highlighted?: boolean;
  /** The newest message with actions, which keeps them in view. */
  latest?: boolean;
  /** True for older entries above the initial viewport so off-screen markdown can defer layout/paint. */
  deferBody?: boolean;
  onRegisterEl?: ((id: number, el: HTMLLIElement | null) => void) | undefined;
  onReplyMessage?: ((target: ReplyTarget) => void) | undefined;
  onContinueTask?: ((task: Task) => void) | undefined;
  onRetryEntry?: ((index: number) => void) | undefined;
  retryDisabled?: boolean;
  onPreview: (src: string) => void;
}) {
  const itemRef = useCallback(
    (el: HTMLLIElement | null) => {
      onRegisterEl?.(entry.id, el);
    },
    [entry.id, onRegisterEl],
  );
  const onReply = useMemo(
    () =>
      onReplyMessage
        ? () =>
            onReplyMessage({
              id: entry.id,
              role: 'assistant',
              ...(entry.text ? { text: entry.text } : {}),
            })
        : undefined,
    [entry.id, entry.text, onReplyMessage],
  );
  const onRetry = useMemo(
    () => (onRetryEntry && entry.error ? () => onRetryEntry(entryIndex) : undefined),
    [entry.error, entryIndex, onRetryEntry],
  );
  const segments = entry.segments;
  const hasText = Boolean(entry.text.trim());
  const segmentOffsets = useMemo(() => {
    if (segments.length <= 1) return [0];
    const offsets: number[] = [];
    let running = 0;
    for (const seg of segments) {
      offsets.push(running);
      if (seg.text) running += extractMarkdownSections(seg.text).length;
    }
    return offsets;
  }, [segments]);

  const leadingActivity = useMemo(
    () =>
      resolveConversationActivities(entry.leadingActivity, {
        proposals,
        taskIds: entry.taskIds,
        approvals,
      }),
    [entry.leadingActivity, proposals, entry.taskIds, approvals],
  );
  const trailingActivity = useMemo(
    () =>
      resolveConversationActivities(entry.trailingActivity, {
        proposals,
        taskIds: entry.taskIds,
        approvals,
      }),
    [entry.trailingActivity, proposals, entry.taskIds, approvals],
  );
  const visibleProposals = useMemo(
    () =>
      filterVisibleProposals(proposals, {
        approvals,
        settled: settledApprovals,
        resultCardTaskIds,
      }),
    [proposals, approvals, settledApprovals, resultCardTaskIds],
  );
  const resolvedSegments = useMemo(
    () =>
      segments.map((segment) => ({
        segment,
        activity: resolveConversationActivities(segment.activity, {
          proposals,
          taskIds: entry.taskIds,
          approvals,
        }),
      })),
    [segments, proposals, entry.taskIds, approvals],
  );
  const hasVisibleSegments = resolvedSegments.some(
    ({ segment, activity }) => Boolean(segment.text) || activity.length > 0,
  );
  const visibleAttachments = useMemo(() => {
    const all = entry.attachments ?? [];
    if (all.length === 0) return all;
    const embeddedIds = extractMarkdownImageTargets(entry.text).attachmentIds;
    return all.filter((att) => !embeddedIds.has(att.id));
  }, [entry.attachments, entry.text]);
  if (
    leadingActivity.length === 0 &&
    !hasVisibleSegments &&
    !entry.text &&
    visibleAttachments.length === 0 &&
    trailingActivity.length === 0 &&
    !entry.error &&
    visibleProposals.length === 0 &&
    (taskLinkIds?.length ?? 0) === 0
  ) {
    return null;
  }

  return (
    <li
      ref={itemRef}
      data-id={`a-${entry.id}`}
      data-answer={`a-${entry.id}`}
      data-message-id={entry.id}
      data-latest={latest || undefined}
      className={'qk-message flex min-w-0 flex-col gap-4 ' + (highlighted ? highlightBg : '')}
    >
      {leadingActivity.length > 0 && <ChatActivityGroup activities={leadingActivity} />}
      {resolvedSegments.length > 0 ? (
        resolvedSegments.map(({ segment, activity: segmentActivity }, segIdx) => (
          <Fragment key={segment.id}>
            {segment.text && (
              <div className={deferBody ? 'qk-chat-body-deferred min-w-0' : 'min-w-0'}>
                <RichText
                  reading
                  sectionPrefix={`a-${entry.id}`}
                  sectionOffset={segmentOffsets[segIdx] ?? 0}
                >
                  {segment.text}
                </RichText>
              </div>
            )}
            {segmentActivity.length > 0 && <ChatActivityGroup activities={segmentActivity} />}
          </Fragment>
        ))
      ) : (
        <>
          {entry.text && (
            <div className={deferBody ? 'qk-chat-body-deferred min-w-0' : 'min-w-0'}>
              <RichText reading sectionPrefix={`a-${entry.id}`}>
                {entry.text}
              </RichText>
            </div>
          )}
          {trailingActivity.length > 0 && <ChatActivityGroup activities={trailingActivity} />}
        </>
      )}
      {entry.error && onRetry && (
        <IncompleteReplyRow reason={entry.error} disabled={retryDisabled} onRetry={onRetry} />
      )}
      {visibleAttachments.length > 0 && (
        <AttachmentGallery
          align="start"
          attachments={visibleAttachments.map((att) => ({
            id: att.id,
            kind: isImageChatAttachment(att) ? 'image' : 'file',
            url: attachmentUrl(att.id),
            ...(att.filename ? { filename: att.filename } : {}),
            bytes: att.bytes,
            width: att.width,
            height: att.height,
          }))}
          onPreview={onPreview}
        />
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
      <Tasks
        ids={taskLinkIds}
        tasks={tasks}
        now={now}
        offline={offline}
        {...(onContinueTask ? { onContinueTask } : {})}
      />
      {!streaming && hasText && (
        <MessageActions tightTop text={entry.text} {...(onReply ? { onReply } : {})} />
      )}
    </li>
  );
});

interface OutlineDotPayload {
  group: OutlineGroup;
  index: number;
  total: number;
  timeLabel: string;
}

/**
 * Quiet desktop message navigator (DESIGN 1, 5, 7, 8, 11, 14): a slim vertically centered dot rail
 * on the right edge of the conversation (up to 8 visible dots, scrollable up to 32 turns without
 * scrollbars) that reveals a floating preview card on hover or keyboard focus and jumps to the
 * turn on press.
 */
const DesktopOutlineRail = memo(function DesktopOutlineRail({
  groups,
  startIndex = 0,
  totalCount,
  activeGroupId,
  dayAnchorMs,
  onSelect,
}: {
  groups: readonly OutlineGroup[];
  startIndex?: number;
  totalCount?: number;
  activeGroupId: string | undefined;
  dayAnchorMs: number;
  onSelect: (id: string) => void;
}) {
  const tooltipHandle = useMemo(() => Tooltip.createHandle<OutlineDotPayload>(), []);
  const todayKey = useMemo(() => dayKey(new Date(dayAnchorMs).toISOString()), [dayAnchorMs]);
  const total = totalCount ?? groups.length;

  return (
    <Tooltip.Provider delay={120} closeDelay={80} timeout={400}>
      {groups.map((group, localIndex) => {
        const index = startIndex + localIndex;
        const isCurrentGroup = group.id === activeGroupId;
        const timeLabel = group.at
          ? dayKey(group.at) === todayKey
            ? clockTime(group.at)
            : dayAndTime(group.at, dayAnchorMs)
          : '';
        return (
          <Tooltip.Trigger
            key={group.id}
            type="button"
            handle={tooltipHandle}
            payload={{ group, index, total, timeLabel }}
            data-outline-dot=""
            aria-current={isCurrentGroup ? 'location' : undefined}
            aria-label={t('chat.outline.itemAria', {
              index: index + 1,
              total,
              title: group.title,
            })}
            onClick={() => onSelect(group.id)}
            onKeyDown={(event) => {
              if (
                event.key !== 'ArrowDown' &&
                event.key !== 'ArrowUp' &&
                event.key !== 'Home' &&
                event.key !== 'End'
              ) {
                return;
              }
              const nav = event.currentTarget.closest<HTMLElement>('[data-desktop-outline]');
              const buttons = nav
                ? Array.from(nav.querySelectorAll<HTMLButtonElement>('[data-outline-dot]'))
                : [];
              if (buttons.length === 0) return;
              event.preventDefault();
              const currentIdx = buttons.indexOf(event.currentTarget as HTMLButtonElement);
              let nextIdx = currentIdx;
              if (event.key === 'ArrowDown') nextIdx = Math.min(buttons.length - 1, currentIdx + 1);
              else if (event.key === 'ArrowUp') nextIdx = Math.max(0, currentIdx - 1);
              else if (event.key === 'Home') nextIdx = 0;
              else if (event.key === 'End') nextIdx = buttons.length - 1;
              buttons[nextIdx]?.focus();
            }}
            className="group relative flex h-5 w-8 shrink-0 cursor-pointer items-center justify-center rounded-row outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
          >
            <span
              aria-hidden
              className={
                'size-1.5 rounded-full bg-text-primary transition-[transform,opacity] motion-reduce:transition-none ' +
                (isCurrentGroup
                  ? 'scale-125 opacity-100'
                  : 'opacity-25 group-hover:scale-125 group-hover:opacity-60 group-focus-visible:scale-125 group-focus-visible:opacity-60 group-data-[popup-open]:scale-125 group-data-[popup-open]:opacity-100')
              }
            />
          </Tooltip.Trigger>
        );
      })}
      <Tooltip.Root handle={tooltipHandle}>
        {({ payload }) => (
          <Tooltip.Portal>
            <Tooltip.Positioner
              side="left"
              align="center"
              sideOffset={10}
              collisionPadding={{ top: 68, right: 16, bottom: 88, left: 16 }}
              className="z-40"
            >
              <Tooltip.Popup
                data-outline-preview=""
                className={`w-72 max-w-[calc(100vw-96px)] rounded-card border border-line bg-surface-card p-3.5 text-left text-text-primary shadow-overlay outline-none ${popoverPopupMotionClass}`}
              >
                {payload && (
                  <div className="flex flex-col gap-2">
                    <div className="flex items-start gap-2">
                      {payload.group.taskStatus && (
                        <span className="mt-0.5 flex size-4 shrink-0 items-center justify-center">
                          <StatusMark status={payload.group.taskStatus} />
                        </span>
                      )}
                      <p className="line-clamp-2 min-w-0 flex-1 text-body font-semibold text-text-primary">
                        {payload.group.title}
                      </p>
                    </div>
                    {payload.group.preview && (
                      <p className="line-clamp-3 text-caption text-text-secondary">
                        {payload.group.preview}
                      </p>
                    )}
                    <div className="flex items-center justify-between gap-3 pt-0.5 text-caption text-text-muted tabular-nums">
                      <span>
                        {t('chat.outline.position', {
                          index: payload.index + 1,
                          total: payload.total,
                        })}
                      </span>
                      {payload.timeLabel && <span>{payload.timeLabel}</span>}
                    </div>
                  </div>
                )}
              </Tooltip.Popup>
            </Tooltip.Positioner>
          </Tooltip.Portal>
        )}
      </Tooltip.Root>
    </Tooltip.Provider>
  );
});

const OutlineList = memo(function OutlineList({
  groups,
  activeId,
  activeGroupId,
  compact,
  onSelect,
}: {
  groups: readonly OutlineGroup[];
  activeId: string;
  activeGroupId: string | undefined;
  compact: boolean;
  onSelect: (id: string) => void;
}) {
  return (
    <>
      {groups.map((group, i) => {
        const isCurrentGroup = group.id === activeGroupId;
        const isCurrentQuestion = group.id === activeId;
        return (
          <Fragment key={group.id}>
            {group.day && (
              <span
                className={
                  'px-3 text-text-muted ' +
                  (compact
                    ? 'pb-1 text-secondary ' + (i === 0 ? 'pt-0' : 'pt-4')
                    : 'pb-2 text-caption ' + (i === 0 ? 'pt-0' : 'pt-4'))
                }
              >
                {group.day}
              </span>
            )}
            <button
              type="button"
              onClick={() => onSelect(group.id)}
              aria-current={isCurrentQuestion ? 'location' : undefined}
              title={group.title}
              className={
                'flex w-full shrink-0 cursor-pointer items-center gap-2 text-left transition-colors ' +
                (compact
                  ? 'min-h-13 rounded-sheet px-3 py-3 text-body '
                  : 'min-h-11 rounded-row px-3 py-1 ') +
                (isCurrentQuestion
                  ? 'bg-surface-sunken font-semibold text-text-primary'
                  : 'font-medium text-text-primary hover:bg-surface-sunken')
              }
            >
              {group.taskStatus && (
                <span className="flex size-4 shrink-0 items-center justify-center">
                  <StatusMark status={group.taskStatus} />
                </span>
              )}
              <span className="min-w-0 truncate">{group.title}</span>
            </button>
            {isCurrentGroup &&
              group.parts.map((part) => {
                const isCurrentPart = part.id === activeId;
                return (
                  <button
                    key={part.id}
                    type="button"
                    onClick={() => onSelect(part.id)}
                    aria-current={isCurrentPart ? 'location' : undefined}
                    title={part.title}
                    className={
                      'w-full shrink-0 cursor-pointer truncate text-left transition-colors ' +
                      (compact
                        ? 'min-h-13 rounded-sheet py-3 pr-3 pl-8 text-body '
                        : 'min-h-11 rounded-row py-1 pr-3 pl-7 ') +
                      (isCurrentPart
                        ? 'bg-surface-sunken font-semibold text-text-primary'
                        : 'font-regular text-text-secondary hover:bg-surface-sunken hover:text-text-primary')
                    }
                  >
                    {part.title}
                  </button>
                );
              })}
          </Fragment>
        );
      })}
    </>
  );
});

export function Composer({
  offline,
  replying,
  stopRequested,
  vision,
  initialText,
  prefillValue,
  about,
  instructTarget,
  focusSignal,
  fill,
  projects = EMPTY_PROJECTS,
  cachedRepos = EMPTY_CACHED_REPOS,
  skills = EMPTY_SKILLS,
  onEnsureSkills,
  onAboutChange,
  onClearInstruct,
  onSend,
  onStop,
  onInstruct,
  onError,
  onPreview,
  settle,
}: {
  offline: boolean;
  replying: boolean;
  stopRequested: boolean;
  vision: boolean | undefined;
  initialText?: string;
  prefillValue?: { seq: number; text: string } | undefined;
  about: ChatAbout | undefined;
  instructTarget: Task | undefined;
  focusSignal: number;
  /** An example to put in an empty field each time `focusSignal` changes; never sent by itself. */
  fill: string | undefined;
  projects?: readonly Project[];
  cachedRepos?: readonly string[];
  skills?: readonly SkillSummary[];
  onEnsureSkills?: () => void;
  onAboutChange: (about: ChatAbout | undefined) => void;
  onClearInstruct: () => void;
  onSend: (
    text: string,
    about: ChatAbout | undefined,
    attachments: { id: string; kind: 'image' | 'file'; previewUrl?: string; filename?: string }[],
    refs?: ChatRefs | undefined,
  ) => Promise<boolean>;
  onStop: () => void;
  onInstruct: (task: Task, text: string, attachmentIds?: string[]) => Promise<boolean>;
  onError: (message: string | undefined) => void;
  onPreview: (src: string) => void;
  settle: ReturnType<typeof useSettle>;
}) {
  const inputId = useId();
  const [text, setText] = useState(initialText ?? '');
  const [refs, setRefs] = useState<ChatRefs>({});
  const [popoverMode, setPopoverMode] = useState<'menu' | 'project' | 'skill' | null>(null);
  const lastPopoverModeRef = useRef<'menu' | 'project' | 'skill'>('menu');
  if (popoverMode) lastPopoverModeRef.current = popoverMode;
  const renderedPopoverMode = popoverMode ?? lastPopoverModeRef.current;
  const [popoverQuery, setPopoverQuery] = useState('');
  const [popoverActive, setPopoverActive] = useState(0);
  const [typingTrigger, setTypingTrigger] = useState<ComposerTriggerMatch | undefined>();
  const [items, setItems] = useState<PendingAttachment[]>([]);
  const [instructing, setInstructing] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [fieldHeight, setFieldHeight] = useState(COMPOSER_MIN_HEIGHT);
  const [fieldOverflow, setFieldOverflow] = useState<'hidden' | 'auto'>('hidden');
  const formRef = useRef<HTMLFormElement>(null);
  const plusBtnRef = useRef<HTMLButtonElement>(null);
  const popoverSearchRef = useRef<HTMLInputElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const keyCounter = useRef(0);
  const lastCompositionEndRef = useRef<number | null>(null);
  const itemsRef = useRef<PendingAttachment[]>(items);
  itemsRef.current = items;

  const closePopover = useCallback(() => {
    setPopoverMode(null);
    setTypingTrigger(undefined);
    setPopoverQuery('');
    setPopoverActive(0);
  }, []);

  useEffect(() => {
    if (instructTarget) closePopover();
  }, [instructTarget, closePopover]);

  const projectGroups = useMemo(
    () =>
      popoverMode === 'project'
        ? filterProjectCandidates(projects, cachedRepos, popoverQuery)
        : { projects: [] as ProjectRefCandidate[], repositories: [] as ProjectRefCandidate[] },
    [popoverMode, projects, cachedRepos, popoverQuery],
  );
  const flatProjectItems = useMemo(
    () => [...projectGroups.projects, ...projectGroups.repositories],
    [projectGroups],
  );
  const skillItems = useMemo(
    () => (popoverMode === 'skill' ? filterSkillCandidates(skills, popoverQuery) : []),
    [popoverMode, skills, popoverQuery],
  );

  const openPicker = useCallback(
    (mode: 'menu' | 'project' | 'skill', trigger?: ComposerTriggerMatch) => {
      if (mode === 'skill') onEnsureSkills?.();
      setPopoverMode(mode);
      setPopoverActive(0);
      if (trigger) {
        setTypingTrigger(trigger);
        setPopoverQuery(trigger.query);
      } else {
        setTypingTrigger(undefined);
        setPopoverQuery('');
        if (mode !== 'menu') {
          requestAnimationFrame(() => popoverSearchRef.current?.focus());
        }
      }
    },
    [onEnsureSkills],
  );

  const applyTriggerStrip = useCallback(
    (trigger: ComposerTriggerMatch | undefined) => {
      if (!trigger) return;
      const stripped = stripComposerTrigger(text, trigger);
      setText(stripped.text);
      requestAnimationFrame(() => {
        const el = field.current;
        if (el) {
          el.focus({ preventScroll: true });
          el.setSelectionRange(stripped.caret, stripped.caret);
        }
      });
    },
    [text],
  );

  const pickProjectCandidate = useCallback(
    (candidate: ProjectRefCandidate) => {
      setRefs((prev) => ({
        ...prev,
        project: { kind: candidate.kind, id: candidate.id, name: candidate.name },
      }));
      applyTriggerStrip(typingTrigger);
      closePopover();
      field.current?.focus({ preventScroll: true });
    },
    [applyTriggerStrip, typingTrigger, closePopover],
  );

  const pickSkillCandidate = useCallback(
    (skill: SkillSummary) => {
      setRefs((prev) => {
        const current = prev.skills ?? [];
        if (current.some((s) => s.id === skill.id)) {
          const next = current.filter((s) => s.id !== skill.id);
          return next.length > 0
            ? { ...prev, skills: next }
            : { ...(prev.project ? { project: prev.project } : {}) };
        }
        if (current.length >= MAX_COMPOSER_SKILLS) {
          onError(t('chat.refs.tooManySkills', { max: MAX_COMPOSER_SKILLS }));
          return prev;
        }
        return { ...prev, skills: [...current, { id: skill.id, name: skill.name }] };
      });
      applyTriggerStrip(typingTrigger);
      closePopover();
      field.current?.focus({ preventScroll: true });
    },
    [applyTriggerStrip, typingTrigger, closePopover, onError],
  );

  const fitTextarea = useCallback((el: HTMLTextAreaElement | null) => {
    if (!el) return;
    const prev = el.style.height;
    el.style.height = 'auto';
    const full = el.scrollHeight;
    el.style.height = prev;
    const nextHeight = Math.max(COMPOSER_MIN_HEIGHT, Math.min(full, COMPOSER_MAX_HEIGHT));
    setFieldHeight(nextHeight);
    setFieldOverflow(full > COMPOSER_MAX_HEIGHT ? 'auto' : 'hidden');
  }, []);

  useEffect(() => {
    fitTextarea(field.current);
  }, [text, fitTextarea]);

  useEffect(() => {
    if (focusSignal === 0) return;
    if (fill !== undefined) setText((current) => (current.trim() ? current : fill));
    field.current?.focus({ preventScroll: true });
  }, [focusSignal, fill]);

  useEffect(() => {
    if (!prefillValue) return;
    setText(prefillValue.text);
    field.current?.focus({ preventScroll: true });
  }, [prefillValue]);

  useEffect(() => {
    return () => {
      for (const item of itemsRef.current) {
        if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
      }
    };
  }, []);

  const visionBlocked = vision === false && !instructTarget;
  const uploading = items.some((item) => item.status === 'uploading');
  const readyItems = items.filter(
    (item): item is PendingAttachment & { attachment: ChatAttachment } =>
      item.status === 'ready' && item.attachment !== undefined,
  );
  const canAddMore = !offline && items.length < MAX_ATTACHMENTS;
  const hasContent = instructTarget
    ? (text.trim().length > 0 || readyItems.length > 0) && !offline
    : text.trim().length > 0 || readyItems.length > 0;

  const addFiles = (list: FileList | File[]) => {
    if (offline) return;
    const picked = Array.from(list);
    if (picked.length === 0) return;
    const valid: File[] = [];
    for (const file of picked) {
      if (normalizeImageMime(file.type)) {
        if (visionBlocked) {
          onError(t('assistant.visionUnsupported'));
          continue;
        }
        valid.push(file);
      } else {
        valid.push(file);
      }
    }
    if (valid.length === 0) return;
    const slots = MAX_ATTACHMENTS - itemsRef.current.length;
    if (slots <= 0) {
      onError(t('assistant.tooManyAttachments', { max: MAX_ATTACHMENTS }));
      return;
    }
    if (valid.length > slots) onError(t('assistant.tooManyAttachments', { max: MAX_ATTACHMENTS }));
    else onError(undefined);
    for (const file of valid.slice(0, slots)) {
      const key = ++keyCounter.current;
      const isImg = normalizeImageMime(file.type) !== undefined;
      const previewUrl = isImg ? URL.createObjectURL(file) : undefined;
      const filename = file.name || (isImg ? 'image.png' : 'file.txt');
      setItems((prev) => [
        ...prev,
        {
          key,
          kind: isImg ? 'image' : 'file',
          filename,
          ...(previewUrl ? { previewUrl } : {}),
          status: 'uploading',
        },
      ]);
      void (async () => {
        try {
          const prepared = await prepareAttachmentForUpload(file);
          const uploaded = await uploadAttachment(prepared.blob, prepared.mimeType, {
            filename: prepared.filename,
          });
          if (!uploaded.ok) {
            const msg =
              uploaded.status === 0
                ? t('assistant.sendFailed')
                : (uploaded.message ?? t('assistant.imageUploadFailed'));
            setItems((prev) =>
              prev.map((item) =>
                item.key === key ? { ...item, status: 'error', error: msg } : item,
              ),
            );
            onError(msg);
            return;
          }
          setItems((prev) =>
            prev.map((item) =>
              item.key === key
                ? {
                    ...item,
                    kind: isImageChatAttachment(uploaded.value) ? 'image' : 'file',
                    filename: uploaded.value.filename ?? item.filename,
                    status: 'ready',
                    attachment: uploaded.value,
                  }
                : item,
            ),
          );
        } catch (err) {
          const code = err instanceof Error ? err.message : '';
          const msg =
            code === 'too_big'
              ? t('assistant.attachmentTooBig')
              : code === 'unsupported'
                ? t('assistant.badAttachment')
                : t('assistant.imageUploadFailed');
          setItems((prev) =>
            prev.map((item) =>
              item.key === key ? { ...item, status: 'error', error: msg } : item,
            ),
          );
          onError(msg);
        }
      })();
    }
  };

  const removeItem = (key: number) => {
    setItems((prev) => {
      const target = prev.find((item) => item.key === key);
      if (target?.previewUrl) URL.revokeObjectURL(target.previewUrl);
      return prev.filter((item) => item.key !== key);
    });
  };

  const action = resolveComposerAction({
    replying,
    stopRequested,
    hasContent,
    busy: uploading || instructing,
    offline,
    instructMode: Boolean(instructTarget),
  });

  const send = async () => {
    if (action.mode === 'stop' || settle.settling()) return;
    const value = text.trim();
    if (instructTarget) {
      if (uploading || (!value && readyItems.length === 0) || offline || instructing) return;
      const target = instructTarget;
      const sentItems = readyItems;
      const keptErrorItems = items.filter((item) => item.status === 'error');
      const attachmentIds = sentItems.map((item) => item.attachment.id);
      settle.moved();
      setInstructing(true);
      setText('');
      setFieldHeight(COMPOSER_MIN_HEIGHT);
      setFieldOverflow('hidden');
      setItems(keptErrorItems);
      const ok = await onInstruct(target, value, attachmentIds);
      setInstructing(false);
      if (ok) {
        for (const item of sentItems) {
          if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
        }
      } else {
        setText(value);
        setItems((prev) => [...sentItems, ...prev]);
      }
      field.current?.focus({ preventScroll: true });
      return;
    }
    if (uploading || (!value && readyItems.length === 0)) return;
    const sentAbout = about;
    const sentRefs = hasChatRefs(refs) ? refs : undefined;
    const sentItems = readyItems;
    const keptErrorItems = items.filter((item) => item.status === 'error');
    settle.moved();
    setText('');
    setRefs({});
    closePopover();
    setFieldHeight(COMPOSER_MIN_HEIGHT);
    setFieldOverflow('hidden');
    onAboutChange(undefined);
    setItems(keptErrorItems);
    const ok = await onSend(
      value,
      sentAbout,
      sentItems.map((item) => ({
        id: item.attachment.id,
        kind: item.kind,
        ...(item.previewUrl ? { previewUrl: item.previewUrl } : {}),
        filename: item.filename,
      })),
      sentRefs,
    );
    if (ok) {
      if (!replying && !offline) {
        for (const item of sentItems) {
          if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
        }
      }
    } else {
      // On failure the text, refs and attachments come back, so nothing prepared is lost.
      setText(value);
      if (sentRefs) setRefs(sentRefs);
      onAboutChange(sentAbout);
      setItems((prev) => [...sentItems, ...prev]);
    }
    field.current?.focus({ preventScroll: true });
  };

  const placeholder = instructTarget
    ? t('assistant.taskCard.instructPlaceholder')
    : offline
      ? t('chat.composer.placeholderOffline')
      : action.mode === 'stop'
        ? t('chat.composer.placeholderReplying')
        : t('assistant.placeholder');

  const coarse = isCoarsePointer();

  return (
    <form
      ref={formRef}
      onSubmit={(event) => {
        event.preventDefault();
        if (action.mode === 'stop') return;
        void send();
      }}
      onDragOver={(event) => {
        if (offline || !event.dataTransfer.types.includes('Files')) return;
        event.preventDefault();
        if (!dragging) setDragging(true);
      }}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false);
      }}
      onDrop={(event) => {
        event.preventDefault();
        setDragging(false);
        if (event.dataTransfer.files.length > 0) addFiles(event.dataTransfer.files);
      }}
      className={
        'relative flex min-w-0 flex-1 flex-col rounded-sheet border bg-surface-card p-1 transition-colors focus-within:outline-2 focus-within:-outline-offset-2 focus-within:outline-accent ' +
        (dragging ? 'border-accent' : 'border-line')
      }
    >
      {/* Portaled above the bottom dock so .qk-gutter-match (overflow: hidden) never clips the menu or @ / pickers. */}
      <Popover.Root
        open={Boolean(popoverMode && !instructTarget)}
        modal={false}
        onOpenChange={(nextOpen, details) => {
          if (nextOpen) return;
          if (details.reason === 'outside-press') {
            const target = details.event?.target as Node | null;
            if (
              target &&
              (plusBtnRef.current?.contains(target) ||
                (popoverMode !== 'menu' && formRef.current?.contains(target)))
            ) {
              details.cancel();
              return;
            }
          }
          if (details.reason === 'focus-out') {
            const related = (details.event as FocusEvent | undefined)?.relatedTarget as Node | null;
            if (related && formRef.current?.contains(related)) {
              details.cancel();
              return;
            }
          }
          closePopover();
        }}
      >
        <Popover.Portal>
          <Popover.Positioner
            anchor={formRef}
            side="top"
            align="start"
            sideOffset={8}
            collisionPadding={12}
            className="z-50"
          >
            <Popover.Popup
              data-composer-popover=""
              initialFocus={false}
              finalFocus={false}
              aria-label={t('chat.composer.plusMenuLabel')}
              className={`flex max-h-80 w-[min(380px,var(--anchor-width),calc(100vw-24px))] flex-col overflow-hidden rounded-card border border-line bg-surface-card text-text-primary shadow-overlay outline-none ${popoverPopupMotionClass}`}
            >
              {renderedPopoverMode !== 'menu' && !typingTrigger && (
                <div className="flex items-center gap-2 border-b border-line px-3 py-2">
                  <MagnifyingGlass aria-hidden size={16} className="shrink-0 text-text-muted" />
                  <input
                    ref={popoverSearchRef}
                    type="text"
                    value={popoverQuery}
                    placeholder={
                      renderedPopoverMode === 'project'
                        ? t('chat.refs.searchProject')
                        : t('chat.refs.searchSkill')
                    }
                    aria-label={
                      renderedPopoverMode === 'project'
                        ? t('chat.refs.searchProject')
                        : t('chat.refs.searchSkill')
                    }
                    onChange={(event) => {
                      setPopoverQuery(event.target.value);
                      setPopoverActive(0);
                    }}
                    onKeyDown={(event) => {
                      if (event.key === 'Escape') {
                        event.preventDefault();
                        closePopover();
                        field.current?.focus({ preventScroll: true });
                        return;
                      }
                      const len =
                        renderedPopoverMode === 'project'
                          ? flatProjectItems.length
                          : skillItems.length;
                      if (event.key === 'ArrowDown' && len > 0) {
                        event.preventDefault();
                        setPopoverActive((i) => (i + 1) % len);
                      } else if (event.key === 'ArrowUp' && len > 0) {
                        event.preventDefault();
                        setPopoverActive((i) => (i - 1 + len) % len);
                      } else if (event.key === 'Enter' && len > 0) {
                        event.preventDefault();
                        const idx = Math.min(popoverActive, len - 1);
                        if (renderedPopoverMode === 'project') {
                          pickProjectCandidate(flatProjectItems[idx]!);
                        } else {
                          pickSkillCandidate(skillItems[idx]!);
                        }
                      }
                    }}
                    className="min-w-0 flex-1 bg-transparent text-secondary text-text-primary placeholder:text-text-muted focus:outline-none"
                  />
                </div>
              )}

              <div className="flex flex-col gap-0.5 overflow-y-auto p-1.5">
                {renderedPopoverMode === 'menu' ? (
                  <>
                    <button
                      type="button"
                      disabled={!canAddMore}
                      onClick={() => {
                        closePopover();
                        fileInput.current?.click();
                      }}
                      className="flex min-h-11 w-full cursor-pointer items-center gap-2.5 rounded-row px-2.5 py-2 text-left transition-colors hover:bg-surface-sunken disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      <Paperclip aria-hidden size={16} className="shrink-0 text-text-secondary" />
                      <span className="flex min-w-0 flex-1 flex-col">
                        <span className="truncate text-body font-medium text-text-primary">
                          {t('chat.composer.menuAttach')}
                        </span>
                        <span className="truncate text-caption text-text-muted">
                          {visionBlocked
                            ? t('chat.composer.menuAttachFileOnlyDesc')
                            : t('chat.composer.menuAttachDesc')}
                        </span>
                      </span>
                    </button>
                    <button
                      type="button"
                      onClick={() => openPicker('project')}
                      className="flex min-h-11 w-full cursor-pointer items-center gap-2.5 rounded-row px-2.5 py-2 text-left transition-colors hover:bg-surface-sunken"
                    >
                      <Folder aria-hidden size={16} className="shrink-0 text-text-secondary" />
                      <span className="flex min-w-0 flex-1 flex-col">
                        <span className="truncate text-body font-medium text-text-primary">
                          {t('chat.composer.menuProject')}
                        </span>
                        <span className="truncate text-caption text-text-muted">
                          {t('chat.composer.menuProjectDesc')}
                        </span>
                      </span>
                      <span className="shrink-0 font-mono text-caption text-text-muted">@</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => openPicker('skill')}
                      className="flex min-h-11 w-full cursor-pointer items-center gap-2.5 rounded-row px-2.5 py-2 text-left transition-colors hover:bg-surface-sunken"
                    >
                      <BookOpenText
                        aria-hidden
                        size={16}
                        className="shrink-0 text-text-secondary"
                      />
                      <span className="flex min-w-0 flex-1 flex-col">
                        <span className="truncate text-body font-medium text-text-primary">
                          {t('chat.composer.menuSkill')}
                        </span>
                        <span className="truncate text-caption text-text-muted">
                          {t('chat.composer.menuSkillDesc')}
                        </span>
                      </span>
                      <span className="shrink-0 font-mono text-caption text-text-muted">/</span>
                    </button>
                  </>
                ) : renderedPopoverMode === 'project' ? (
                  flatProjectItems.length === 0 ? (
                    <p className="px-3 py-3 text-secondary text-text-muted">
                      {popoverQuery.trim() ? t('chat.refs.noMatch') : t('chat.refs.emptyProjects')}
                    </p>
                  ) : (
                    <>
                      {projectGroups.projects.length > 0 && (
                        <span className="px-2.5 pt-1.5 pb-0.5 text-caption font-medium text-text-muted">
                          {t('chat.refs.groupProjects')}
                        </span>
                      )}
                      {projectGroups.projects.map((item, idx) => {
                        const selected =
                          refs.project?.kind === item.kind && refs.project.id === item.id;
                        const active = idx === Math.min(popoverActive, flatProjectItems.length - 1);
                        return (
                          <button
                            key={`${item.kind}:${item.id}`}
                            type="button"
                            onMouseDown={(event) => event.preventDefault()}
                            onMouseEnter={() => setPopoverActive(idx)}
                            onClick={() => pickProjectCandidate(item)}
                            className={
                              'flex min-h-11 w-full cursor-pointer items-center gap-2.5 rounded-row px-2.5 py-2 text-left transition-colors ' +
                              (active ? 'bg-surface-sunken' : 'hover:bg-surface-sunken')
                            }
                          >
                            <Folder
                              aria-hidden
                              size={16}
                              className="shrink-0 text-text-secondary"
                            />
                            <span className="flex min-w-0 flex-1 flex-col">
                              <span className="truncate text-body font-medium text-text-primary">
                                {item.name}
                              </span>
                              <span className="truncate text-caption text-text-muted">
                                {item.description}
                              </span>
                            </span>
                            {selected && (
                              <Check aria-hidden size={16} className="shrink-0 text-accent" />
                            )}
                          </button>
                        );
                      })}
                      {projectGroups.repositories.length > 0 && (
                        <span className="px-2.5 pt-2 pb-0.5 text-caption font-medium text-text-muted">
                          {t('chat.refs.groupCachedRepos')}
                        </span>
                      )}
                      {projectGroups.repositories.map((item, rIdx) => {
                        const idx = projectGroups.projects.length + rIdx;
                        const selected =
                          refs.project?.kind === item.kind && refs.project.id === item.id;
                        const active = idx === Math.min(popoverActive, flatProjectItems.length - 1);
                        return (
                          <button
                            key={`${item.kind}:${item.id}`}
                            type="button"
                            onMouseDown={(event) => event.preventDefault()}
                            onMouseEnter={() => setPopoverActive(idx)}
                            onClick={() => pickProjectCandidate(item)}
                            className={
                              'flex min-h-11 w-full cursor-pointer items-center gap-2.5 rounded-row px-2.5 py-2 text-left transition-colors ' +
                              (active ? 'bg-surface-sunken' : 'hover:bg-surface-sunken')
                            }
                          >
                            <GitBranch
                              aria-hidden
                              size={16}
                              className="shrink-0 text-text-secondary"
                            />
                            <span className="flex min-w-0 flex-1 flex-col">
                              <span className="truncate font-mono text-body font-medium text-text-primary">
                                {item.name}
                              </span>
                              <span className="truncate text-caption text-text-muted">
                                {item.description}
                              </span>
                            </span>
                            {selected && (
                              <Check aria-hidden size={16} className="shrink-0 text-accent" />
                            )}
                          </button>
                        );
                      })}
                    </>
                  )
                ) : skillItems.length === 0 ? (
                  <p className="px-3 py-3 text-secondary text-text-muted">
                    {popoverQuery.trim() ? t('chat.refs.noMatch') : t('chat.refs.emptySkills')}
                  </p>
                ) : (
                  <>
                    <span className="px-2.5 pt-1.5 pb-0.5 text-caption font-medium text-text-muted">
                      {t('chat.refs.groupSkills')}
                    </span>
                    {skillItems.map((skill, idx) => {
                      const selected = Boolean(refs.skills?.some((s) => s.id === skill.id));
                      const active = idx === Math.min(popoverActive, skillItems.length - 1);
                      return (
                        <button
                          key={skill.id}
                          type="button"
                          onMouseDown={(event) => event.preventDefault()}
                          onMouseEnter={() => setPopoverActive(idx)}
                          onClick={() => pickSkillCandidate(skill)}
                          className={
                            'flex min-h-11 w-full cursor-pointer items-center gap-2.5 rounded-row px-2.5 py-2 text-left transition-colors ' +
                            (active ? 'bg-surface-sunken' : 'hover:bg-surface-sunken')
                          }
                        >
                          <BookOpenText
                            aria-hidden
                            size={16}
                            className="shrink-0 text-text-secondary"
                          />
                          <span className="flex min-w-0 flex-1 flex-col">
                            <span className="truncate font-mono text-body font-medium text-text-primary">
                              {skill.name}
                            </span>
                            <span className="truncate text-caption text-text-muted">
                              {skill.description}
                            </span>
                          </span>
                          {skill.hasScripts && (
                            <span className="shrink-0 rounded-mark bg-surface-sunken px-1.5 py-0.5 text-caption text-text-secondary">
                              {t('chat.refs.skillScriptTag')}
                            </span>
                          )}
                          {selected && (
                            <Check aria-hidden size={16} className="shrink-0 text-accent" />
                          )}
                        </button>
                      );
                    })}
                  </>
                )}
              </div>
            </Popover.Popup>
          </Popover.Positioner>
        </Popover.Portal>
      </Popover.Root>
      {dragging && (
        <p className="px-3 pt-1 text-caption text-accent">{t('assistant.dropImages')}</p>
      )}
      {instructTarget && (
        <div className="flex min-h-11 min-w-0 items-center gap-2 pl-3 text-secondary text-text-secondary">
          <ArrowBendUpRight aria-hidden size={16} className="shrink-0 text-accent" />
          <span className="min-w-0 flex-1 truncate">
            {t('assistant.taskCard.instructMode', { title: instructTarget.title })}
          </span>
          <button
            type="button"
            onClick={settle.guard(() => {
              settle.moved();
              onClearInstruct();
            })}
            aria-label={t('assistant.taskCard.clearInstruct')}
            title={t('assistant.taskCard.clearInstruct')}
            className="flex size-11 shrink-0 cursor-pointer items-center justify-center rounded-button text-text-secondary transition-colors hover:bg-surface-card hover:text-text-primary"
          >
            <X aria-hidden size={16} />
          </button>
        </div>
      )}
      {!instructTarget && about && (
        <div className="flex min-h-11 min-w-0 items-center gap-2 pl-3 text-secondary text-text-secondary">
          {about.kind === 'message' ? (
            <ArrowBendUpLeft aria-hidden size={16} className="shrink-0" />
          ) : (
            <LinkSimple aria-hidden size={16} className="shrink-0" />
          )}
          <span className="min-w-0 flex-1 truncate">
            {about.kind === 'message' ? about.title : t('assistant.about', { title: about.title })}
          </span>
          <button
            type="button"
            onClick={settle.guard(() => {
              settle.moved();
              onAboutChange(undefined);
            })}
            aria-label={
              about.kind === 'message' ? t('assistant.replyRemove') : t('assistant.aboutRemove')
            }
            title={
              about.kind === 'message' ? t('assistant.replyRemove') : t('assistant.aboutRemove')
            }
            className="flex size-11 shrink-0 cursor-pointer items-center justify-center rounded-button text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary"
          >
            <X aria-hidden size={16} />
          </button>
        </div>
      )}
      {!instructTarget && hasChatRefs(refs) && (
        <div
          aria-label={t('chat.refs.label')}
          className="flex flex-wrap items-center gap-1.5 px-2 pt-1.5 pb-1"
        >
          {refs.project && (
            <span className="inline-flex min-h-8 max-w-full items-center gap-1.5 rounded-full border border-line bg-surface-sunken pr-1 pl-2.5 text-secondary text-text-primary">
              {refs.project.kind === 'project' ? (
                <Folder aria-hidden size={14} className="shrink-0 text-text-secondary" />
              ) : (
                <GitBranch aria-hidden size={14} className="shrink-0 text-text-secondary" />
              )}
              <span className="shrink-0 text-caption text-text-muted">
                {refs.project.kind === 'project'
                  ? t('chat.refs.projectKind')
                  : t('chat.refs.repoKind')}
              </span>
              <span className="min-w-0 truncate">{refs.project.name}</span>
              <button
                type="button"
                onClick={() =>
                  setRefs((prev) => (prev.skills?.length ? { skills: prev.skills } : {}))
                }
                aria-label={t('chat.refs.removeProject')}
                title={t('chat.refs.removeProject')}
                className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-full text-text-muted transition-colors hover:bg-line hover:text-text-primary"
              >
                <X aria-hidden size={14} />
              </button>
            </span>
          )}
          {(refs.skills ?? []).map((skill) => (
            <span
              key={skill.id}
              className="inline-flex min-h-8 max-w-full items-center gap-1.5 rounded-full border border-line bg-surface-sunken pr-1 pl-2.5 text-secondary text-text-primary"
            >
              <BookOpenText aria-hidden size={14} className="shrink-0 text-text-secondary" />
              <span className="shrink-0 text-caption text-text-muted">
                {t('chat.refs.skillKind')}
              </span>
              <span className="min-w-0 truncate font-mono text-caption">{skill.name}</span>
              <button
                type="button"
                onClick={() =>
                  setRefs((prev) => {
                    const next = (prev.skills ?? []).filter((s) => s.id !== skill.id);
                    return {
                      ...(prev.project ? { project: prev.project } : {}),
                      ...(next.length > 0 ? { skills: next } : {}),
                    };
                  })
                }
                aria-label={t('chat.refs.removeSkill', { name: skill.name })}
                title={t('chat.refs.removeSkill', { name: skill.name })}
                className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-full text-text-muted transition-colors hover:bg-line hover:text-text-primary"
              >
                <X aria-hidden size={14} />
              </button>
            </span>
          ))}
        </div>
      )}
      {items.length > 0 && (
        <ul className="flex flex-wrap gap-2 px-2 pt-1">
          {items.map((item) => (
            <li
              key={item.key}
              className={
                'flex items-center gap-1 rounded-row border bg-surface-card p-1 ' +
                (item.status === 'error' ? 'border-status-failed' : 'border-line')
              }
            >
              {item.kind === 'image' && item.previewUrl ? (
                <button
                  type="button"
                  onClick={() => onPreview(item.previewUrl!)}
                  aria-label={
                    item.status === 'uploading'
                      ? t('assistant.imageUploading')
                      : t('assistant.imagePreview')
                  }
                  className="relative flex size-11 shrink-0 cursor-pointer items-center justify-center overflow-hidden rounded-mark bg-surface-sunken"
                >
                  <img
                    src={item.previewUrl}
                    alt={t('assistant.imageAlt')}
                    className={
                      'size-full object-cover ' + (item.status === 'uploading' ? 'opacity-50' : '')
                    }
                  />
                  {item.status === 'uploading' && (
                    <span
                      aria-hidden
                      className="qk-working-ring absolute size-4 rounded-full border-2 border-accent"
                    />
                  )}
                </button>
              ) : (
                <span
                  aria-label={
                    item.status === 'uploading' ? t('assistant.fileUploading') : undefined
                  }
                  className="flex min-h-11 items-center gap-2 pl-2 text-secondary text-text-primary"
                >
                  {item.status === 'uploading' ? (
                    <WorkingRing size="md" tone="accent" />
                  ) : (
                    <FileText aria-hidden size={16} className="shrink-0 text-text-secondary" />
                  )}
                  <span className="max-w-40 truncate font-mono text-caption">{item.filename}</span>
                </span>
              )}
              <button
                type="button"
                onClick={() => removeItem(item.key)}
                aria-label={t('assistant.removeImage')}
                title={t('assistant.removeImage')}
                className="flex size-11 shrink-0 cursor-pointer items-center justify-center rounded-button text-text-muted transition-colors hover:bg-surface-sunken hover:text-text-primary"
              >
                <X aria-hidden size={16} />
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="flex items-end">
        <input
          ref={fileInput}
          type="file"
          accept={visionBlocked ? ACCEPTED_FILE_ACCEPT : ACCEPTED_CHAT_ATTACHMENTS}
          multiple
          hidden
          onChange={(event) => {
            if (event.target.files) addFiles(event.target.files);
            event.target.value = '';
          }}
        />
        {instructTarget ? (
          <button
            type="button"
            disabled={!canAddMore}
            onClick={() => fileInput.current?.click()}
            aria-label={visionBlocked ? t('assistant.attachFileOnly') : t('assistant.attachFile')}
            title={
              visionBlocked ? t('assistant.attachFileOnlyHint') : t('assistant.attachFileHint')
            }
            className="flex size-11 shrink-0 cursor-pointer items-center justify-center rounded-full text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary disabled:cursor-not-allowed disabled:opacity-40"
          >
            <Paperclip aria-hidden size={20} />
          </button>
        ) : (
          <button
            ref={plusBtnRef}
            type="button"
            aria-expanded={popoverMode !== null}
            aria-label={t('chat.composer.plusAria')}
            title={t('chat.composer.plusAria')}
            onClick={() => {
              if (popoverMode) closePopover();
              else openPicker('menu');
            }}
            className={
              'flex size-11 shrink-0 cursor-pointer items-center justify-center rounded-full transition-colors ' +
              (popoverMode
                ? 'bg-surface-sunken text-text-primary'
                : 'text-text-secondary hover:bg-surface-sunken hover:text-text-primary')
            }
          >
            <Plus aria-hidden size={20} />
          </button>
        )}
        <label htmlFor={inputId} className="sr-only">
          {placeholder}
        </label>
        <textarea
          id={inputId}
          ref={field}
          value={text}
          rows={1}
          maxLength={8000}
          enterKeyHint={coarse ? 'enter' : 'send'}
          placeholder={placeholder}
          style={{ height: `${fieldHeight}px`, overflowY: fieldOverflow }}
          onChange={(event) => {
            const nextVal = event.target.value;
            setText(nextVal);
            fitTextarea(event.target);
            if (!instructTarget) {
              const pos = event.target.selectionStart ?? nextVal.length;
              const trigger = detectComposerTrigger(nextVal, pos);
              if (trigger) {
                openPicker(trigger.kind, trigger);
              } else if (typingTrigger) {
                closePopover();
              }
            }
          }}
          onCompositionEnd={(event) => {
            lastCompositionEndRef.current = event.timeStamp;
          }}
          onPaste={(event) => {
            const pasted = Array.from(event.clipboardData.items)
              .filter((item) => item.kind === 'file')
              .map((item) => item.getAsFile())
              .filter((file): file is File => file !== null);
            if (pasted.length > 0) {
              event.preventDefault();
              addFiles(pasted);
            }
          }}
          onKeyDown={(event) => {
            if (popoverMode && popoverMode !== 'menu' && !event.nativeEvent.isComposing) {
              const len = popoverMode === 'project' ? flatProjectItems.length : skillItems.length;
              if (event.key === 'Escape') {
                event.preventDefault();
                closePopover();
                return;
              }
              if (event.key === 'ArrowDown' && len > 0) {
                event.preventDefault();
                setPopoverActive((i) => (i + 1) % len);
                return;
              }
              if (event.key === 'ArrowUp' && len > 0) {
                event.preventDefault();
                setPopoverActive((i) => (i - 1 + len) % len);
                return;
              }
              if ((event.key === 'Enter' || event.key === 'Tab') && len > 0) {
                event.preventDefault();
                const idx = Math.min(popoverActive, len - 1);
                if (popoverMode === 'project') pickProjectCandidate(flatProjectItems[idx]!);
                else pickSkillCandidate(skillItems[idx]!);
                return;
              }
            }
            if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
              if (popoverMode) {
                event.preventDefault();
                closePopover();
                return;
              }
              if (instructTarget) {
                event.preventDefault();
                onClearInstruct();
                return;
              }
              if (about) {
                event.preventDefault();
                onAboutChange(undefined);
                return;
              }
            }
            if (event.key !== 'Enter' || event.shiftKey) return;
            // While generating, keep Enter for draft newlines so the single button stays unambiguous Stop.
            if (action.mode === 'stop') return;
            // On touch/phone keyboards, Enter inserts a newline (Today redesign §5.4).
            if (isCoarsePointer()) return;
            // IME-safe Enter-to-submit across Chrome, Firefox and Safari.
            if (
              event.nativeEvent.isComposing ||
              event.keyCode === 229 ||
              (lastCompositionEndRef.current !== null &&
                Math.abs(event.timeStamp - lastCompositionEndRef.current) < 50)
            ) {
              return;
            }
            event.preventDefault();
            void send();
          }}
          className="min-h-11 max-h-41 min-w-0 flex-1 resize-none rounded-card bg-transparent px-3 pt-2.5 pb-2 text-heading leading-normal text-text-primary [field-sizing:content] placeholder:text-text-muted focus:outline-none"
        />
        <button
          type={action.mode === 'stop' ? 'button' : 'submit'}
          disabled={action.disabled}
          onClick={action.mode === 'stop' ? onStop : undefined}
          data-composer-action={action.mode}
          data-composer-icon={action.icon}
          aria-busy={instructing || undefined}
          aria-label={action.label}
          title={action.label}
          className={
            'flex size-11 shrink-0 cursor-pointer items-center justify-center rounded-full transition-colors disabled:cursor-default ' +
            (action.mode === 'stop'
              ? 'bg-text-primary text-surface-card hover:opacity-90'
              : !action.disabled
                ? 'bg-accent text-accent-on hover:opacity-90'
                : 'bg-transparent text-text-muted')
          }
        >
          {instructing ? (
            <WorkingRing size="sm" tone="accent" />
          ) : action.icon === 'square' ? (
            <Stop weight="fill" aria-hidden size={16} />
          ) : (
            <ArrowUp aria-hidden size={20} />
          )}
        </button>
      </div>
    </form>
  );
}

function OutgoingStatus() {
  const slow = useDelayedBusy(true, 400);
  return (
    <span className="inline-flex items-center gap-1.5 text-caption text-text-muted">
      {slow && <WorkingRing size="xs" tone="muted" />}
      {t('assistant.sending')}
    </span>
  );
}

const NOOP_SUBSCRIBE = () => () => {};
const GET_EMPTY_DRAFT = (): DraftSnapshot => EMPTY_DRAFT;

/** Subscribe to an isolated DraftStore with SSR/test fallback to state.assistant.draft. */
function useLiveDraft(
  draftStore: DraftStore | undefined,
  fallbackText: string,
  fallbackActivity: readonly ChatActivity[] | undefined,
): { text: string; activity: readonly ChatActivity[] | undefined } {
  const snapshot = useSyncExternalStore(
    draftStore ? draftStore.subscribe : NOOP_SUBSCRIBE,
    draftStore ? draftStore.getSnapshot : GET_EMPTY_DRAFT,
    GET_EMPTY_DRAFT,
  );
  const hasStoreContent = Boolean(snapshot.text || snapshot.status || snapshot.activity?.length);
  if (draftStore && hasStoreContent) {
    return { text: snapshot.text, activity: snapshot.activity };
  }
  return { text: fallbackText, activity: fallbackActivity };
}

/**
 * Extract only the `## ` heading lines from a live draft so the conversation outline updates when
 * a new section heading appears without re-rendering the entire Conversation on every token.
 */
function useLiveDraftHeadingSource(
  draftStore: DraftStore | undefined,
  fallbackDraft: string,
  replying: boolean,
): string | undefined {
  const compute = useCallback((text: string): string => {
    if (!text || !text.includes('##')) return '';
    const sections = extractMarkdownSections(text);
    return sections.length > 0 ? sections.map((s) => `## ${s.title}`).join('\n') : '';
  }, []);

  const [headingSource, setHeadingSource] = useState(() =>
    replying ? compute(draftStore?.getSnapshot().text || fallbackDraft) : '',
  );

  useEffect(() => {
    if (!replying) {
      setHeadingSource((prev) => (prev === '' ? prev : ''));
      return;
    }
    const sync = () => {
      const text = draftStore?.getSnapshot().text || fallbackDraft;
      const next = compute(text);
      setHeadingSource((prev) => (prev === next ? prev : next));
    };
    sync();
    if (!draftStore) return;
    return draftStore.subscribe(sync);
  }, [draftStore, fallbackDraft, replying, compute]);

  return replying && headingSource ? headingSource : undefined;
}

/**
 * Isolated live streaming reply component: subscribes directly to `draftStore` and runs the 60/120Hz
 * adaptive smooth-stream buffer so token bursts never re-render historical messages or app chrome.
 */
const LiveReplySection = memo(function LiveReplySection({
  draftStore,
  fallbackDraft,
  fallbackActivity,
  livePrefixActivity,
  replyStartedAt,
  replying,
  offline,
  visibleLiveTaskIds,
  tasks,
  now,
  liveReplyRef,
  onLiveGrowth,
}: {
  draftStore: DraftStore | undefined;
  fallbackDraft: string;
  fallbackActivity: readonly ChatActivity[] | undefined;
  livePrefixActivity: readonly ChatActivity[];
  replyStartedAt: number | undefined;
  replying: boolean;
  offline: boolean;
  visibleLiveTaskIds: string[];
  tasks: Task[];
  now: number;
  liveReplyRef: React.RefObject<HTMLDivElement | null>;
  onLiveGrowth: () => void;
}) {
  const liveDraft = useLiveDraft(draftStore, fallbackDraft, fallbackActivity);
  const rawLiveActivities = useMemo(
    () => [...livePrefixActivity, ...(liveDraft.activity ?? [])],
    [livePrefixActivity, liveDraft.activity],
  );
  const livePhase = useMemo(() => resolveLiveReplyPhase(rawLiveActivities), [rawLiveActivities]);
  const smoothDraft = useSmoothStream(liveDraft.text, replying && !offline, {
    onAdvance: onLiveGrowth,
  });

  useEffect(() => {
    onLiveGrowth();
  }, [livePhase.kind, livePhase.hasRunningTool, visibleLiveTaskIds.length, onLiveGrowth]);

  const hasVisibleText = Boolean(smoothDraft);

  return (
    <div ref={liveReplyRef} data-answer="live" className="flex min-w-0 flex-col gap-4">
      {hasVisibleText ? (
        <>
          <div aria-hidden className="flex min-w-0 flex-col gap-2">
            <RichText
              streaming
              reading
              showCaret={!offline && !livePhase.hasRunningTool}
              sectionPrefix="live"
            >
              {smoothDraft}
            </RichText>
          </div>
          {!offline && livePhase.hasRunningTool && (
            <ConversationLiveIndicator phase={livePhase} since={replyStartedAt} />
          )}
        </>
      ) : (
        !offline && <ConversationLiveIndicator phase={livePhase} since={replyStartedAt} />
      )}
      {offline && Boolean(liveDraft.text) && (
        <span className="text-secondary text-text-muted">{t('chat.live.offlineCut')}</span>
      )}
      {visibleLiveTaskIds.length > 0 && <Tasks ids={visibleLiveTaskIds} tasks={tasks} now={now} />}
    </div>
  );
});

/** Quiet live status above composer when scrolled away, isolated from global Conversation renders. */
const LiveComposerStatus = memo(function LiveComposerStatus({
  draftStore,
  fallbackDraft,
  fallbackActivity,
  livePrefixActivity,
  offline,
  liveInView,
}: {
  draftStore: DraftStore | undefined;
  fallbackDraft: string;
  fallbackActivity: readonly ChatActivity[] | undefined;
  livePrefixActivity: readonly ChatActivity[];
  offline: boolean;
  liveInView: boolean;
}) {
  const liveDraft = useLiveDraft(draftStore, fallbackDraft, fallbackActivity);
  const rawLiveActivities = useMemo(
    () => [...livePrefixActivity, ...(liveDraft.activity ?? [])],
    [livePrefixActivity, liveDraft.activity],
  );
  const livePhase = useMemo(() => resolveLiveReplyPhase(rawLiveActivities), [rawLiveActivities]);
  if (!(!liveInView || (offline && !liveDraft.text))) return null;
  return (
    <div className="flex min-h-8 items-center gap-2 pl-1 text-secondary text-text-secondary">
      {!offline && (
        <span aria-hidden className="flex size-4 shrink-0 items-center justify-center">
          <span className="qk-working-ring size-2.5 rounded-full border-2 border-accent" />
        </span>
      )}
      <span className="min-w-0 truncate">{livePhase.label}</span>
    </div>
  );
});

const Conversation = memo(
  function Conversation({
    conversation,
    state,
    draftStore,
    active = true,
  }: {
    conversation: ConversationState;
    state: NeedsYouState;
    draftStore?: DraftStore;
    active?: boolean;
  }) {
    const { scrollRef, taskPanelOpen } = useShell();
    const now = useNow(30_000, active);
    const settle = useSettle();
    const [initialPrefill] = useState(takeAssistantPrefill);
    const [prefillValue, setPrefillValue] = useState<{ seq: number; text: string } | undefined>();
    const prefillSeqRef = useRef(0);
    const [about, setAbout] = useState<ChatAbout | undefined>(initialPrefill?.about);
    const [instructTarget, setInstructTarget] = useState<Task | undefined>();
    const [focusSignal, setFocusSignal] = useState(initialPrefill ? 1 : 0);
    const [fill, setFill] = useState<string | undefined>();
    const [highlightedId, setHighlightedId] = useState<number | undefined>();
    const [outgoing, setOutgoing] = useState<Outgoing[]>([]);
    const [queue, setQueue] = useState<QueuedMessage[]>([]);
    const [error, setError] = useState<string | undefined>();
    const [stopRequested, setStopRequested] = useState(false);
    const [stoppedAtId, setStoppedAtId] = useState<number | undefined>();
    const [previewSrc, setPreviewSrc] = useState<string | undefined>();
    const markdownMedia = useMemo(() => ({ onPreviewImage: setPreviewSrc }), []);
    const [outlineOpen, setOutlineOpen] = useState(false);
    const [activeOutlineId, setActiveOutlineId] = useState('');
    const [desktopOutlineStart, setDesktopOutlineStart] = useState<number | undefined>(undefined);
    const [away, setAway] = useState(false);
    const [viewportHeight, setViewportHeight] = useState(0);
    const [sendScrollSeq, setSendScrollSeq] = useState(0);
    const [keepSpace, setKeepSpace] = useState(0);
    const [approvalInView, setApprovalInView] = useState(true);
    const [liveInView, setLiveInView] = useState(true);
    const [toolbar, setToolbar] = useState<SelectionToolbarState | null>(null);
    const [toolbarCopyLabel, setToolbarCopyLabel] = useState('');
    const [reconnectingClick, setReconnectingClick] = useState(false);
    const [lastLiveTime, setLastLiveTime] = useState<string>(() =>
      clockTime(new Date().toISOString()),
    );
    const [spoken, setSpokenState] = useState('');
    const [windowFloor, setWindowFloor] = useState<number | null>(null);
    const [skills, setSkills] = useState<SkillSummary[]>([]);
    const skillsLoadedRef = useRef(false);
    const spokenSeqRef = useRef(0);
    const setSpoken = useCallback((message: string) => {
      spokenSeqRef.current += 1;
      setSpokenState(formatPoliteAnnouncement(message, spokenSeqRef.current));
    }, []);

    const counter = useRef(0);
    const queueIdRef = useRef(0);
    const scrollerRef = useRef<HTMLDivElement>(null);
    const contentColRef = useRef<HTMLDivElement>(null);
    const listRef = useRef<HTMLOListElement>(null);
    const liveReplyRef = useRef<HTMLDivElement>(null);
    const desktopOutlineRef = useRef<HTMLElement>(null);
    const approvalSectionRef = useRef<HTMLDivElement>(null);
    const offlineBannerRef = useRef<HTMLDivElement>(null);
    const outlineOpenerRef = useRef<HTMLButtonElement>(null);
    const outlineCloseRef = useRef<HTMLButtonElement>(null);
    const entryEls = useRef(new Map<number, HTMLLIElement>());
    const quotedBlockEls = useRef(new Map<number, HTMLElement>());
    const pendingQuoteBlockRef = useRef<HTMLElement | null>(null);
    const highlightTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
    const copyTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
    const pressTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
    const pressOrigin = useRef<{ x: number; y: number } | null>(null);
    const scrollRafRef = useRef<number | null>(null);
    const growthScrollRafRef = useRef<number | null>(null);
    const smoothScrollRafRef = useRef<number | null>(null);
    const smoothScrollLastTsRef = useRef<number | null>(null);
    const prependAnchorRef = useRef<{ prevScrollHeight: number; prevScrollTop: number } | null>(
      null,
    );
    const pendingJumpRef = useRef<
      { kind: 'id'; id: string } | { kind: 'message'; messageId: number } | null
    >(null);
    const prevBoxSizeRef = useRef<{ width: number; height: number }>({ width: 0, height: 0 });
    const prevActiveRef = useRef(active);

    // Bottom-pin scroll controller (Issue #176): send & switch conversation land at bottom,
    // streaming stays pinned only while at bottom (rAF-coalesced, never fighting user scroll-up).
    const scrollCtrlRef = useRef(createWebChatScrollController());
    const anchorRef = useRef<ScrollAnchor | null>(null);
    const pickedOutlineRef = useRef('');
    const initializedRef = useRef(false);
    const [pendingImmediate, setPendingImmediate] = useState<QueuedMessage | null>(null);
    const [replyStartedAt, setReplyStartedAt] = useState<number | undefined>(() =>
      conversation.replying ? Date.now() : undefined,
    );
    const prevReplyingRef = useRef(conversation.replying);
    const userStoppedRef = useRef(false);
    const pendingImmediateRef = useRef<QueuedMessage | null>(null);
    const prevCardsLenRef = useRef(0);
    const prevScrollMetricsRef = useRef<{ top: number; height: number } | null>(null);
    const prevOfflineRef = useRef(state.connection === 'reconnecting');
    const prevBannerHeightRef = useRef(0);
    const readingBookmarkRef = useRef<{ el: HTMLElement; offset: number } | null>(null);

    const offline = state.connection === 'reconnecting';
    const ensureSkills = useCallback(() => {
      if (offline) return;
      void skillsList().then((res) => {
        if (res.ok) {
          skillsLoadedRef.current = true;
          setSkills(res.value);
        }
      });
    }, [offline]);
    useEffect(() => {
      if (!active || offline || skillsLoadedRef.current) return;
      ensureSkills();
    }, [active, offline, ensureSkills]);
    const { messages, draft, draftActivity, replying, vision } = conversation;
    const grouped = useMemo(() => groupConversation(messages, replying), [messages, replying]);
    const taskCards = useMemo(
      () =>
        resolveConversationTaskCards({
          entries: grouped.entries,
          messages,
          tasks: state.tasks,
          approvals: state.approvals,
          settled: state.settled,
        }),
      [grouped.entries, messages, state.tasks, state.approvals, state.settled],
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

    const proposalsByEntryId = useMemo(() => {
      const map = new Map<number, readonly TaskProposal[]>();
      for (const entry of visibleEntries) {
        if (entry.kind === 'assistant') {
          const found = collectProposalsForMessageIds(entry.messageIds, messages);
          if (found.length > 0) map.set(entry.id, found);
        }
      }
      return map;
    }, [visibleEntries, messages]);

    const dayStamp = new Date(now).toDateString();
    const dayAnchorMs = useMemo(() => now, [dayStamp]);

    const baseOutlineGroups = useMemo(
      () => buildChatOutline(visibleEntries, dayAnchorMs, undefined, state.tasks, taskCards),
      [visibleEntries, dayAnchorMs, state.tasks, taskCards],
    );

    const liveDraftHeadingSource = useLiveDraftHeadingSource(draftStore, draft, replying);
    const outlineGroups = useMemo(
      () => appendLiveDraftToOutline(baseOutlineGroups, liveDraftHeadingSource),
      [baseOutlineGroups, liveDraftHeadingSource],
    );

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

    const entryIndexByEntryId = useMemo(() => {
      const map = new Map<number, number>();
      for (let i = 0; i < visibleEntries.length; i++) {
        const entry = visibleEntries[i]!;
        map.set(entry.kind === 'assistant' ? entry.id : entry.message.id, i);
      }
      return map;
    }, [visibleEntries]);

    const visibleOutgoing = useMemo(
      () => filterPendingOutgoing(outgoing, messages),
      [outgoing, messages],
    );

    useEffect(() => {
      if (outgoing.length === 0) return;
      if (visibleOutgoing.length !== outgoing.length) {
        setOutgoing(visibleOutgoing);
      }
    }, [outgoing, visibleOutgoing]);

    // Latch the window floor once a long conversation opens so appending new messages at the bottom
    // never unmounts top rows and shifts scroll position.
    useEffect(() => {
      if (windowFloor === null && visibleEntries.length > INITIAL_CHAT_WINDOW) {
        setWindowFloor(
          computeInitialRenderStart(visibleEntries.length, undefined, INITIAL_CHAT_WINDOW),
        );
      }
    }, [windowFloor, visibleEntries.length]);

    const renderStart = computeStableRenderStart(
      visibleEntries.length,
      windowFloor,
      INITIAL_CHAT_WINDOW,
    );
    const renderedEntries = useMemo(
      () => (renderStart > 0 ? visibleEntries.slice(renderStart) : visibleEntries),
      [visibleEntries, renderStart],
    );

    const renderStartRef = useRef(renderStart);
    renderStartRef.current = renderStart;
    const visibleEntriesRef = useRef(visibleEntries);
    visibleEntriesRef.current = visibleEntries;
    const offlineRef = useRef(offline);
    offlineRef.current = offline;
    const replyingRef = useRef(replying);
    replyingRef.current = replying;
    const activeRef = useRef(active);
    activeRef.current = active;

    const latestIndex = useMemo(() => {
      if (replying || visibleOutgoing.length > 0) return -1;
      const last = visibleEntries.at(-1);
      if (last?.kind === 'message' && last.message.role === 'user') return -1;
      return visibleEntries.findLastIndex((entry) => {
        if (entry.kind === 'assistant') return Boolean(entry.text.trim());
        return (
          (entry.message.role === 'assistant' && Boolean(entry.message.text.trim())) ||
          (entry.message.role === 'notice' && entry.message.routineId !== undefined)
        );
      });
    }, [visibleEntries, replying, visibleOutgoing.length]);

    const orphanProposals = useMemo(
      () => collectOrphanProposals(messages, state.approvals, state.settled, entryIdByMessageId),
      [messages, state.approvals, state.settled, entryIdByMessageId],
    );
    const cards = useMemo(
      () => Object.values(state.approvals).filter((a) => a.taskId === 'assistant' && !a.proposal),
      [state.approvals],
    );
    const settled = useSettledCards(state, (a) => a.taskId === 'assistant' && !a.proposal);

    // Share the scroll container with ShellContext when active.
    const bindScroller = useCallback(
      (el: HTMLDivElement | null) => {
        scrollerRef.current = el;
        if (activeRef.current) {
          (scrollRef as { current: HTMLDivElement | null }).current = el;
        }
      },
      [scrollRef],
    );

    const latestReplyMs = useMemo(() => latestCompletedAssistantReplyMs(messages), [messages]);
    const latestReplyMsRef = useRef<number | undefined>(latestReplyMs);
    latestReplyMsRef.current = latestReplyMs;

    useEffect(() => {
      if (!active || typeof document === 'undefined' || document.visibilityState === 'hidden') {
        return;
      }
      markChatSeen(latestReplyMs);
    }, [active, latestReplyMs]);

    useEffect(() => {
      if (!active) return;
      const syncSeen = () => {
        if (document.visibilityState !== 'hidden') markChatSeen(latestReplyMsRef.current);
      };
      document.addEventListener('visibilitychange', syncSeen);
      return () => {
        document.removeEventListener('visibilitychange', syncSeen);
        if (document.visibilityState !== 'hidden') markChatSeen(latestReplyMsRef.current);
      };
    }, [active]);

    useEffect(() => {
      if (state.connection === 'live') {
        const latestAt = messages.at(-1)?.at;
        setLastLiveTime(latestAt ? clockTime(latestAt) : clockTime(new Date().toISOString()));
        setReconnectingClick(false);
      }
    }, [state.connection, messages]);

    useEffect(() => {
      return () => {
        if (highlightTimer.current) clearTimeout(highlightTimer.current);
        if (copyTimer.current) clearTimeout(copyTimer.current);
        if (pressTimer.current) clearTimeout(pressTimer.current);
        if (scrollRafRef.current !== null) cancelAnimationFrame(scrollRafRef.current);
        if (growthScrollRafRef.current !== null) cancelAnimationFrame(growthScrollRafRef.current);
        if (smoothScrollRafRef.current !== null) cancelAnimationFrame(smoothScrollRafRef.current);
      };
    }, []);

    const cancelSmoothFollow = useCallback(() => {
      if (smoothScrollRafRef.current !== null) {
        cancelAnimationFrame(smoothScrollRafRef.current);
        smoothScrollRafRef.current = null;
      }
      smoothScrollLastTsRef.current = null;
    }, []);

    const setEntryEl = useCallback((id: number, el: HTMLLIElement | null) => {
      if (el) entryEls.current.set(id, el);
      else entryEls.current.delete(id);
    }, []);

    const canJumpToMessage = useCallback(
      (id: number) => entryIdByMessageId.has(id),
      [entryIdByMessageId],
    );

    const captureReadingBookmark = useCallback((boxTopArg?: number) => {
      const box = scrollerRef.current;
      const list = listRef.current;
      if (!box || !list || list.children.length === 0) return;
      const boxTop = boxTopArg ?? box.getBoundingClientRect().top;
      const firstRow = findFirstVisibleChild(list.children, boxTop);
      if (!firstRow) return;
      const innerNodes = firstRow.querySelectorAll<HTMLElement>('p, h2');
      for (const node of innerNodes) {
        const rect = node.getBoundingClientRect();
        if (rect.bottom > boxTop + 4) {
          readingBookmarkRef.current = { el: node, offset: rect.top - boxTop };
          return;
        }
      }
      readingBookmarkRef.current = {
        el: firstRow,
        offset: firstRow.getBoundingClientRect().top - boxTop,
      };
    }, []);

    const readMetrics = useCallback(
      (box: HTMLElement) => ({
        scrollTop: box.scrollTop,
        clientHeight: box.clientHeight,
        scrollHeight: box.scrollHeight,
      }),
      [],
    );

    const scheduleSmoothFollow = useCallback(() => {
      if (!activeRef.current) return;
      if (smoothScrollRafRef.current !== null) return;
      const step = (ts: number) => {
        smoothScrollRafRef.current = null;
        const box = scrollerRef.current;
        if (!box || !activeRef.current) {
          smoothScrollLastTsRef.current = null;
          return;
        }
        const metrics = readMetrics(box);
        const decision = scrollCtrlRef.current.onContentGrowth(metrics, 'streaming');
        setAway((prev) => (prev === decision.away ? prev : decision.away));
        if (!decision.shouldScrollToBottom) {
          smoothScrollLastTsRef.current = null;
          return;
        }
        if (prefersReducedMotion()) {
          box.scrollTop = decision.targetTop;
          smoothScrollLastTsRef.current = null;
          return;
        }
        const dt =
          smoothScrollLastTsRef.current === null ? 16.67 : ts - smoothScrollLastTsRef.current;
        smoothScrollLastTsRef.current = ts;
        const nextTop = computeSmoothScrollStep(metrics.scrollTop, decision.targetTop, dt);
        scrollCtrlRef.current.onSmoothScrollStep(nextTop, decision.targetTop);
        box.scrollTop = nextTop;
        if (decision.targetTop - nextTop > 0.5) {
          smoothScrollRafRef.current = requestAnimationFrame(step);
        } else {
          smoothScrollLastTsRef.current = null;
        }
      };
      smoothScrollRafRef.current = requestAnimationFrame(step);
    }, [readMetrics]);

    const trackScroll = useCallback(() => {
      const box = scrollerRef.current;
      if (!box || !activeRef.current) return;
      const metrics = readMetrics(box);
      const { scrollTop, scrollHeight, clientHeight } = metrics;
      const scrollState = scrollCtrlRef.current.onScroll(metrics);
      if (!scrollState.pinnedToBottom) {
        cancelSmoothFollow();
        if (anchorRef.current?.kind === 'end') {
          anchorRef.current = null;
        }
      }
      prevScrollMetricsRef.current = { top: scrollTop, height: scrollHeight };

      // Seamlessly prepend the next batch of older history when the reader scrolls near the top.
      if (
        scrollTop < 600 &&
        renderStartRef.current > 0 &&
        !anchorRef.current &&
        !prependAnchorRef.current &&
        !pendingJumpRef.current
      ) {
        prependAnchorRef.current = { prevScrollHeight: scrollHeight, prevScrollTop: scrollTop };
        const nextStart = Math.max(0, renderStartRef.current - CHAT_WINDOW_STEP);
        setWindowFloor(nextStart);
        return;
      }

      const boxTop = box.getBoundingClientRect().top;
      const left = Math.max(0, scrollHeight - scrollTop - clientHeight);
      setAway((prev) => (prev === scrollState.away ? prev : scrollState.away));

      let here = '';
      const sections = box.querySelectorAll<HTMLElement>('[data-section], [data-id^="q-"]');
      if (pickedOutlineRef.current) {
        here = pickedOutlineRef.current;
      } else if (sections.length > 0) {
        if (left < 4) {
          const atBottom = findLastSectionAtOrBefore(
            sections,
            boxTop,
            scrollTop,
            scrollTop + clientHeight - 48,
          );
          here = atBottom?.getAttribute('data-id') ?? '';
        }
        if (!here) {
          const activeSec =
            findLastSectionAtOrBefore(sections, boxTop, scrollTop, scrollTop + 96) ?? sections[0];
          here = activeSec?.getAttribute('data-id') ?? '';
        }
      }
      if (here) {
        setActiveOutlineId((prev) => (prev === here ? prev : here));
      }
      captureReadingBookmark(boxTop);
    }, [captureReadingBookmark, readMetrics]);

    const handleScrollEvent = useCallback(() => {
      if (scrollRafRef.current !== null) return;
      scrollRafRef.current = requestAnimationFrame(() => {
        scrollRafRef.current = null;
        trackScroll();
      });
    }, [trackScroll]);

    const releaseAnchor = useCallback(() => {
      cancelSmoothFollow();
      anchorRef.current = null;
      pickedOutlineRef.current = '';
      scrollCtrlRef.current.onUserInteract();
      setToolbar((prev) => (prev && prev.press ? null : prev));
    }, [cancelSmoothFollow]);

    const handleWheel = useCallback(
      (event: React.WheelEvent<HTMLDivElement>) => {
        releaseAnchor();
        if (event.deltaY < 0) {
          scrollCtrlRef.current.onUserScrollUp();
        }
      },
      [releaseAnchor],
    );

    const handleKeyDown = useCallback(
      (event: React.KeyboardEvent<HTMLDivElement>) => {
        releaseAnchor();
        if (event.key === 'ArrowUp' || event.key === 'PageUp' || event.key === 'Home') {
          scrollCtrlRef.current.onUserScrollUp();
        }
      },
      [releaseAnchor],
    );

    const applyAnchor = useCallback(() => {
      const box = scrollerRef.current;
      if (!box || !activeRef.current) return;
      const anchor = anchorRef.current;
      if (anchor?.kind === 'end' || scrollCtrlRef.current.isPinned()) {
        const decision = scrollCtrlRef.current.onViewportResize(readMetrics(box));
        if (decision.shouldScrollToBottom) {
          box.scrollTop = decision.targetTop;
        }
        setAway((prev) => (prev === decision.away ? prev : decision.away));
      } else if (anchor?.kind === 'element') {
        const el = box.querySelector<HTMLElement>(`[data-id="${CSS.escape(anchor.id)}"]`);
        if (el) box.scrollTop = Math.max(0, topInside(el, box) - anchor.back);
      } else if (readingBookmarkRef.current && readingBookmarkRef.current.el.isConnected) {
        const { el, offset } = readingBookmarkRef.current;
        const boxTop = box.getBoundingClientRect().top;
        const delta = el.getBoundingClientRect().top - boxTop - offset;
        if (Math.abs(delta) > 1) {
          box.scrollTop = Math.max(0, box.scrollTop + delta);
        }
      }
      trackScroll();
    }, [readMetrics, trackScroll]);

    // Preserve scroll position when prepending older history batches.
    useLayoutEffect(() => {
      const pending = prependAnchorRef.current;
      if (!pending) return;
      prependAnchorRef.current = null;
      const box = scrollerRef.current;
      if (!box) return;
      const delta = box.scrollHeight - pending.prevScrollHeight;
      if (delta > 0) {
        box.scrollTop = pending.prevScrollTop + delta;
      }
      trackScroll();
    }, [renderStart, trackScroll]);

    // Initial landing and keep-alive re-entry: always restore to the bottom of the conversation.
    useLayoutEffect(() => {
      const wasActive = prevActiveRef.current;
      prevActiveRef.current = active;

      if (!active) {
        if (wasActive) {
          setToolbar(null);
          setOutlineOpen(false);
          if (pressTimer.current) clearTimeout(pressTimer.current);
          if (scrollRafRef.current !== null) {
            cancelAnimationFrame(scrollRafRef.current);
            scrollRafRef.current = null;
          }
          if (growthScrollRafRef.current !== null) {
            cancelAnimationFrame(growthScrollRafRef.current);
            growthScrollRafRef.current = null;
          }
          cancelSmoothFollow();
        }
        return;
      }

      const box = scrollerRef.current;
      if (box) {
        (scrollRef as { current: HTMLDivElement | null }).current = box;
        const h = box.clientHeight;
        const w = box.clientWidth;
        prevBoxSizeRef.current = { width: w, height: h };
        if (h > 0) setViewportHeight((prev) => (prev === h ? prev : h));
      }

      if (!wasActive) {
        const nextPrefill = takeAssistantPrefill();
        if (nextPrefill) {
          setAbout(nextPrefill.about);
          setInstructTarget(undefined);
          setFill(undefined);
          prefillSeqRef.current += 1;
          setPrefillValue({ seq: prefillSeqRef.current, text: nextPrefill.text });
          setFocusSignal((n) => n + 1);
        }
        // Reset window floor on tab switch so returning to Conversation always restores to the tail.
        setWindowFloor(null);
      }

      const needsLanding = !initializedRef.current || !wasActive;
      if (!box || !needsLanding) return;
      initializedRef.current = true;
      cancelSmoothFollow();
      pickedOutlineRef.current = '';
      anchorRef.current = { kind: 'end' };
      const decision = scrollCtrlRef.current.onEnterConversation(readMetrics(box));
      if (decision.shouldScrollToBottom) {
        box.scrollTop = decision.targetTop;
      }
      setAway(false);
      trackScroll();
      // Re-confirm bottom pin on the next frame in case keep-alive layout height settles after paint.
      const raf = requestAnimationFrame(() => {
        const el = scrollerRef.current;
        if (!el || !activeRef.current || !scrollCtrlRef.current.isPinned()) return;
        const settled = scrollCtrlRef.current.onContentGrowth(readMetrics(el), 'message');
        if (settled.shouldScrollToBottom) {
          el.scrollTop = settled.targetTop;
        }
        setAway((prev) => (prev === settled.away ? prev : settled.away));
      });
      return () => cancelAnimationFrame(raf);
    }, [active, readMetrics, scrollRef, trackScroll]);

    // Immediately pin to bottom after the person sends a message once the outgoing item is in DOM.
    useLayoutEffect(() => {
      if (!active || sendScrollSeq === 0) return;
      const box = scrollerRef.current;
      if (!box) return;
      cancelSmoothFollow();
      pickedOutlineRef.current = '';
      anchorRef.current = { kind: 'end' };
      const decision = scrollCtrlRef.current.onSend(readMetrics(box));
      if (decision.shouldScrollToBottom) {
        box.scrollTop = decision.targetTop;
      }
      setAway(false);
      trackScroll();
    }, [active, sendScrollSeq, readMetrics, trackScroll]);

    // Preserve reading place through window resize, dock resize, font-size changes and font loads.
    useEffect(() => {
      if (!active) return;
      const box = scrollerRef.current;
      if (!box) return;
      const measure = () => {
        const w = box.clientWidth;
        const h = box.clientHeight;
        if (w === prevBoxSizeRef.current.width && h === prevBoxSizeRef.current.height) return;
        prevBoxSizeRef.current = { width: w, height: h };
        if (h > 0) setViewportHeight((prev) => (prev === h ? prev : h));
        applyAnchor();
      };
      window.addEventListener('resize', measure);
      let ro: ResizeObserver | undefined;
      if (typeof ResizeObserver !== 'undefined') {
        ro = new ResizeObserver(measure);
        ro.observe(box);
      }
      let mo: MutationObserver | undefined;
      if (typeof MutationObserver !== 'undefined') {
        mo = new MutationObserver(() => {
          requestAnimationFrame(applyAnchor);
        });
        mo.observe(document.documentElement, {
          attributes: true,
          attributeFilter: ['data-font-size', 'data-reading-width'],
        });
      }
      let cancelled = false;
      void document.fonts?.ready.then(() => {
        if (!cancelled && activeRef.current && scrollerRef.current && anchorRef.current) {
          applyAnchor();
        }
      });
      return () => {
        cancelled = true;
        window.removeEventListener('resize', measure);
        ro?.disconnect();
        mo?.disconnect();
      };
    }, [active, applyAnchor]);

    // Coalesced bottom-pin follow for new messages and streaming updates:
    // - Never pulls the user back once they manually scroll up; only reveals "回到底部".
    // - Uses damped rAF follow while streaming so line wraps glide instead of snapping, and
    //   direct pinning for discrete new messages or reduced motion.
    useEffect(() => {
      if (!active) return;
      if (replying) {
        scheduleSmoothFollow();
        return;
      }
      if (growthScrollRafRef.current !== null) return;
      growthScrollRafRef.current = requestAnimationFrame(() => {
        growthScrollRafRef.current = null;
        const box = scrollerRef.current;
        if (!box || !activeRef.current) return;
        const decision = scrollCtrlRef.current.onContentGrowth(readMetrics(box), 'message');
        if (decision.shouldScrollToBottom) {
          box.scrollTop = decision.targetTop;
        }
        setAway((prev) => (prev === decision.away ? prev : decision.away));
      });
    }, [
      active,
      messages.length,
      visibleOutgoing.length,
      replying,
      readMetrics,
      scheduleSmoothFollow,
    ]);

    // Keep the page from jumping when an approval card near the bottom collapses into an outcome row.
    useLayoutEffect(() => {
      const prevCount = prevCardsLenRef.current;
      prevCardsLenRef.current = cards.length;
      if (cards.length < prevCount) {
        settle.moved();
        const box = scrollerRef.current;
        const before = prevScrollMetricsRef.current;
        if (active && box && before) {
          const lost = before.height - box.scrollHeight;
          if (lost > 0) {
            anchorRef.current = null;
            setKeepSpace((prev) => prev + lost);
            box.scrollTop = before.top;
            trackScroll();
          }
        }
      }
    }, [active, cards.length, settle, trackScroll]);

    // Re-apply scroll position after keepSpace renders.
    useLayoutEffect(() => {
      if (!active || keepSpace <= 0) return;
      const box = scrollerRef.current;
      const before = prevScrollMetricsRef.current;
      if (box && before) {
        box.scrollTop = before.top;
      }
    }, [active, keepSpace]);

    // Track offline banner height so removing it on reconnect does not shift the text being read.
    useLayoutEffect(() => {
      if (offline && offlineBannerRef.current) {
        prevBannerHeightRef.current = offlineBannerRef.current.offsetHeight;
      }
      if (prevOfflineRef.current && !offline) {
        const gone = prevBannerHeightRef.current;
        prevBannerHeightRef.current = 0;
        const box = scrollerRef.current;
        if (active && gone > 0 && box && !anchorRef.current) {
          box.scrollTop = Math.max(0, box.scrollTop - gone);
        }
        setSpoken(t('chat.offline.reconnected'));
      }
      prevOfflineRef.current = offline;
    }, [active, offline, setSpoken]);

    // Observe live reply visibility so the Stop bar only repeats status when scrolled away.
    useEffect(() => {
      const target = liveReplyRef.current;
      const root = scrollerRef.current;
      if (!active || !replying || !target || !root) {
        setLiveInView(true);
        return;
      }
      if (typeof IntersectionObserver === 'undefined') return;
      const io = new IntersectionObserver(
        (entries) => {
          const entry = entries[0];
          if (entry) setLiveInView(entry.isIntersecting);
        },
        { root, threshold: 0.05 },
      );
      io.observe(target);
      return () => io.disconnect();
    }, [active, replying]);

    // Observe approval card visibility to surface "回到那张卡" when scrolled out of view.
    useEffect(() => {
      const target = approvalSectionRef.current;
      const root = scrollerRef.current;
      if (!active || !target || !root || (cards.length === 0 && settled.length === 0)) {
        setApprovalInView(true);
        return;
      }
      if (typeof IntersectionObserver === 'undefined') return;
      const io = new IntersectionObserver(
        (entries) => {
          const entry = entries[0];
          if (entry) setApprovalInView(entry.isIntersecting);
        },
        { root, threshold: 0.1 },
      );
      io.observe(target);
      return () => io.disconnect();
    }, [active, cards.length, settled.length]);

    // Desktop text selection inside assistant replies shows the floating "追问这段 / 复制" toolbar.
    useEffect(() => {
      if (!active) return;
      const handleSelection = () => {
        const box = scrollerRef.current;
        const sel = window.getSelection();
        if (!box || !sel || sel.isCollapsed || sel.rangeCount === 0) {
          setToolbar((prev) => (prev && !prev.press ? null : prev));
          return;
        }
        if (!box.contains(sel.anchorNode) || !box.contains(sel.focusNode)) {
          setToolbar((prev) => (prev && !prev.press ? null : prev));
          return;
        }
        const anchorEl =
          sel.anchorNode instanceof Element ? sel.anchorNode : sel.anchorNode?.parentElement;
        const answerEl = anchorEl?.closest<HTMLElement>('[data-answer]');
        const selectedText = sel.toString().replace(/\s+/g, ' ').trim();
        if (!answerEl || !selectedText) {
          setToolbar((prev) => (prev && !prev.press ? null : prev));
          return;
        }
        const messageId = Number(answerEl.getAttribute('data-message-id'));
        if (!Number.isSafeInteger(messageId) || messageId <= 0) return;

        const rangeRect = sel.getRangeAt(0).getBoundingClientRect();
        const boxRect = box.getBoundingClientRect();
        const blockEl =
          anchorEl?.closest<HTMLElement>('p, li, blockquote, h2, h3, pre, table') ?? null;
        const pos = computeSelectionToolbarPos({
          top: rangeRect.top - boxRect.top + box.scrollTop,
          bottom: rangeRect.bottom - boxRect.top + box.scrollTop,
          left: rangeRect.left - boxRect.left,
          width: rangeRect.width,
          barWidth: 168,
          containerWidth: box.clientWidth,
          scrollTop: box.scrollTop,
        });
        setToolbarCopyLabel('');
        setToolbar({
          messageId,
          text: selectedText,
          blockEl,
          top: pos.top,
          left: pos.left,
          press: false,
        });
      };
      document.addEventListener('selectionchange', handleSelection);
      return () => document.removeEventListener('selectionchange', handleSelection);
    }, [active]);

    const flashElement = useCallback((el: HTMLElement | null, entryId?: number) => {
      if (entryId !== undefined) {
        setHighlightedId(entryId);
        if (highlightTimer.current) clearTimeout(highlightTimer.current);
        highlightTimer.current = setTimeout(() => setHighlightedId(undefined), 1600);
      } else if (el) {
        el.classList.add('bg-accent-soft', 'rounded-row');
        if (highlightTimer.current) clearTimeout(highlightTimer.current);
        highlightTimer.current = setTimeout(() => {
          el.classList.remove('bg-accent-soft', 'rounded-row');
        }, 1600);
      }
    }, []);

    const jumpToId = useCallback(
      (id: string, instant = false) => {
        const box = scrollerRef.current;
        if (!box) return;
        const el = box.querySelector<HTMLElement>(`[data-id="${CSS.escape(id)}"]`);
        if (!el) {
          const targetIdx = resolveOutlineEntryIndex(visibleEntriesRef.current, id);
          if (targetIdx >= 0 && targetIdx < renderStartRef.current) {
            pendingJumpRef.current = { kind: 'id', id };
            setWindowFloor(Math.max(0, targetIdx - 4));
          }
          return;
        }
        releaseAnchor();
        scrollCtrlRef.current.onUserScrollUp();
        const targetTop = Math.max(0, topInside(el, box) - 24);
        if (instant || prefersReducedMotion()) {
          box.scrollTop = targetTop;
        } else {
          box.scrollTo({ top: targetTop, behavior: 'smooth' });
        }
        el.focus({ preventScroll: true });
        if (el.matches('[data-section], [data-id^="q-"]')) {
          pickedOutlineRef.current = id;
          setActiveOutlineId(id);
        }
        trackScroll();
      },
      [releaseAnchor, trackScroll],
    );

    const jumpToMessage = useCallback(
      (messageId: number, instant = false) => {
        const blockEl = quotedBlockEls.current.get(messageId);
        const box = scrollerRef.current;
        if (blockEl && blockEl.isConnected && box) {
          releaseAnchor();
          scrollCtrlRef.current.onUserScrollUp();
          const targetTop = Math.max(0, topInside(blockEl, box) - 24);
          if (instant || prefersReducedMotion()) {
            box.scrollTop = targetTop;
          } else {
            box.scrollTo({ top: targetTop, behavior: 'smooth' });
          }
          flashElement(blockEl);
          return;
        }
        const targetEntryId = entryIdByMessageId.get(messageId);
        if (targetEntryId === undefined) return;
        const el = entryEls.current.get(targetEntryId);
        if (!el) {
          const targetIdx = entryIndexByEntryId.get(targetEntryId);
          if (targetIdx !== undefined && targetIdx < renderStartRef.current) {
            pendingJumpRef.current = { kind: 'message', messageId };
            setWindowFloor(Math.max(0, targetIdx - 4));
          }
          return;
        }
        releaseAnchor();
        scrollCtrlRef.current.onUserScrollUp();
        el.scrollIntoView({
          behavior: instant || prefersReducedMotion() ? 'auto' : 'smooth',
          block: 'center',
        });
        flashElement(el, targetEntryId);
      },
      [entryIdByMessageId, entryIndexByEntryId, releaseAnchor, flashElement],
    );

    // Execute a deferred outline or quoted-message jump once its older window slice mounts.
    useLayoutEffect(() => {
      const pending = pendingJumpRef.current;
      if (!pending) return;
      pendingJumpRef.current = null;
      if (pending.kind === 'id') {
        jumpToId(pending.id, true);
      } else {
        jumpToMessage(pending.messageId, true);
      }
    }, [renderStart, jumpToId, jumpToMessage]);

    const jumpToApprovalCard = useCallback(() => {
      const target = approvalSectionRef.current;
      const box = scrollerRef.current;
      if (!target || !box) return;
      releaseAnchor();
      scrollCtrlRef.current.onUserScrollUp();
      box.scrollTo({
        top: Math.max(0, topInside(target, box) - 24),
        behavior: prefersReducedMotion() ? 'auto' : 'smooth',
      });
    }, [releaseAnchor]);

    const scrollToBottom = useCallback(() => {
      const box = scrollerRef.current;
      if (!box) return;
      cancelSmoothFollow();
      pickedOutlineRef.current = '';
      anchorRef.current = { kind: 'end' };
      const decision = scrollCtrlRef.current.onJumpToBottom(readMetrics(box));
      setAway(false);
      box.scrollTo({
        top: decision.targetTop,
        behavior: prefersReducedMotion() ? 'auto' : 'smooth',
      });
    }, [readMetrics]);

    const replyToMessage = useCallback(
      (target: { id: number; role: ChatMessage['role']; text?: string; routineTitle?: string }) => {
        const title = messageQuoteTitle(
          {
            ...(target.text ? { text: target.text } : {}),
            ...(target.routineTitle ? { routineTitle: target.routineTitle } : {}),
          },
          t(`assistant.messageRole.${target.role}`),
        );
        pendingQuoteBlockRef.current = null;
        setAbout({ kind: 'message', id: String(target.id), title });
        setFill(undefined);
        setFocusSignal((n) => n + 1);
      },
      [],
    );

    // Dispatch a message to the daemon. `byPerson=true` pins immediately to bottom so the new
    // message sits cleanly above the composer; `byPerson=false` (auto-dispatched from queue) leaves
    // a scrolled-up reader's position untouched.
    const dispatchMessage = useCallback(
      async (
        text: string,
        sentAbout: ChatAbout | undefined,
        attachments: {
          id: string;
          kind: 'image' | 'file';
          previewUrl?: string;
          filename?: string;
        }[],
        byPerson: boolean,
        sentRefs?: ChatRefs | undefined,
      ): Promise<boolean> => {
        const key = ++counter.current;
        const nowIso = new Date().toISOString();
        setError(undefined);
        setStoppedAtId(undefined);
        setKeepSpace(0);

        if (sentAbout?.kind === 'message' && pendingQuoteBlockRef.current) {
          const targetId = Number(sentAbout.id);
          if (Number.isSafeInteger(targetId) && targetId > 0) {
            quotedBlockEls.current.set(targetId, pendingQuoteBlockRef.current);
          }
          pendingQuoteBlockRef.current = null;
        }

        const outgoingAtts: OutgoingAttachment[] = attachments.map((a) => ({
          kind: a.kind,
          ...(a.previewUrl ? { previewUrl: a.previewUrl } : {}),
          ...(a.filename ? { filename: a.filename } : {}),
        }));
        setOutgoing((list) => [
          ...list,
          {
            key,
            text,
            at: nowIso,
            ...(sentAbout ? { about: sentAbout } : {}),
            ...(sentRefs && hasChatRefs(sentRefs) ? { refs: sentRefs } : {}),
            ...(outgoingAtts.length > 0 ? { attachments: outgoingAtts } : {}),
          },
        ]);

        if (byPerson) {
          setSendScrollSeq((seq) => seq + 1);
        }

        const reqRefs = toNewChatMessageRefs(sentRefs);
        const result = await sendMessage(text, {
          ...(sentAbout ? { about: chatAboutRef(sentAbout) } : {}),
          ...(attachments.length > 0 ? { attachmentIds: attachments.map((a) => a.id) } : {}),
          ...(reqRefs ? { refs: reqRefs } : {}),
        });
        if (result.ok) {
          setOutgoing((list) =>
            list.map((o) => (o.key === key ? { ...o, confirmedId: result.value.id } : o)),
          );
          setSpoken(t('assistant.replying'));
          return true;
        }
        setOutgoing((list) => list.filter((o) => o.key !== key));
        setError(
          result.status === 0
            ? t('assistant.sendFailed')
            : (result.message ?? t('assistant.sendFailed')),
        );
        return false;
      },
      [setSpoken],
    );

    // Sync queue states on connection change.
    useEffect(() => {
      setQueue((prev) => syncQueueConnection(prev, offline));
    }, [offline]);

    // React to assistant finishing / stopping / reconnecting to drain or hold the queue.
    useEffect(() => {
      const wasReplying = prevReplyingRef.current;
      prevReplyingRef.current = replying;

      if (!wasReplying && replying) {
        setReplyStartedAt(Date.now());
        setStopRequested(false);
      }
      if (wasReplying && !replying) {
        setReplyStartedAt(undefined);
        setStopRequested(false);
        settle.moved();
        if (pendingImmediateRef.current) {
          const next = pendingImmediateRef.current;
          pendingImmediateRef.current = null;
          setPendingImmediate(null);
          userStoppedRef.current = false;
          void dispatchMessage(next.text, next.about, next.attachments ?? [], true, next.refs);
          return;
        }
        if (userStoppedRef.current) {
          userStoppedRef.current = false;
          setQueue((prev) => holdQueueOnStop(prev));
          const lastEntry = visibleEntries.at(-1);
          if (lastEntry) {
            setStoppedAtId(lastEntry.kind === 'assistant' ? lastEntry.id : lastEntry.message.id);
          }
          setSpoken(t('chat.live.stopped'));
          return;
        }
        const lastEntry = visibleEntries.at(-1);
        const lastHadError =
          lastEntry &&
          ((lastEntry.kind === 'assistant' && Boolean(lastEntry.error)) ||
            (lastEntry.kind === 'message' && Boolean(lastEntry.message.error)));
        if (lastHadError) {
          setQueue((prev) => holdQueueOnStop(prev));
          return;
        }
        setSpoken(t('chat.live.done'));
      }

      if (!replying && !offline) {
        const next = queue.find((item) => item.state === 'queued');
        if (next) {
          setQueue((prev) => prev.filter((item) => item.id !== next.id));
          void dispatchMessage(next.text, next.about, next.attachments ?? [], false, next.refs);
        }
      }
    }, [replying, offline, queue, visibleEntries, dispatchMessage, settle]);

    const handleComposerSend = async (
      text: string,
      sentAbout: ChatAbout | undefined,
      attachments: { id: string; kind: 'image' | 'file'; previewUrl?: string; filename?: string }[],
      sentRefs?: ChatRefs | undefined,
    ): Promise<boolean> => {
      if (offline || replying) {
        const nextItem: QueuedMessage = {
          id: ++queueIdRef.current,
          text,
          ...(sentAbout ? { about: sentAbout } : {}),
          ...(sentRefs && hasChatRefs(sentRefs) ? { refs: sentRefs } : {}),
          ...(attachments.length > 0 ? { attachments } : {}),
          state: offline ? 'offline' : 'queued',
        };
        setQueue((prev) => [...prev, nextItem]);
        setSpoken(offline ? t('chat.queue.announcedOffline') : t('chat.queue.announced'));
        return true;
      }
      return dispatchMessage(text, sentAbout, attachments, true, sentRefs);
    };

    const handleContinueTask = useCallback((target: Task) => {
      setInstructTarget(target);
      setAbout(undefined);
      setFill(undefined);
      setFocusSignal((n) => n + 1);
    }, []);

    const handleComposerInstruct = useCallback(
      async (target: Task, text: string, attachmentIds?: string[]): Promise<boolean> => {
        setError(undefined);
        const res = await instructTask(
          target.id,
          text || undefined,
          attachmentIds && attachmentIds.length > 0 ? { attachmentIds } : undefined,
        );
        if (res.ok) {
          setInstructTarget(undefined);
          setSpoken(t('assistant.taskCard.instructSent', { title: target.title }));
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
      [setSpoken],
    );

    const handleStop = () => {
      settle.moved();
      setStopRequested(true);
      setError(undefined);
      userStoppedRef.current = true;
      setQueue((prev) => holdQueueOnStop(prev));
      setSpoken(t('assistant.stopping'));
      void requestStopReply((opts) => stopReply(opts)).then((outcome) => {
        if (!outcome.ok) {
          setError(outcome.message);
          setSpoken(outcome.message);
          if (replyingRef.current) setStopRequested(false);
        }
      });
    };

    const handleSendQueuedNow = (item: QueuedMessage) => {
      if (offline) return;
      settle.moved();
      setQueue((prev) => prev.filter((other) => other.id !== item.id));
      if (replying) {
        pendingImmediateRef.current = item;
        setPendingImmediate(item);
        userStoppedRef.current = false;
        setStopRequested(true);
        void requestStopReply((opts) => stopReply(opts)).then((outcome) => {
          if (!outcome.ok) {
            setError(outcome.message);
            setSpoken(outcome.message);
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

    const handleRetryEntry = useCallback(
      (entryIndex: number) => {
        if (offlineRef.current || replyingRef.current) return;
        const entries = visibleEntriesRef.current;
        // Find the user message that prompted this incomplete reply.
        for (let i = entryIndex - 1; i >= 0; i--) {
          const candidate = entries[i];
          if (candidate?.kind === 'message' && candidate.message.role === 'user') {
            const text = candidate.message.text.trim();
            if (!text) return;
            settle.moved();
            void dispatchMessage(text, candidate.message.about, [], true, candidate.message.refs);
            return;
          }
        }
      },
      [dispatchMessage, settle],
    );

    const handleReconnect = () => {
      settle.moved();
      setReconnectingClick(true);
      setSpoken(t('chat.offline.reconnecting'));
      window.dispatchEvent(new Event('online'));
      setTimeout(() => setReconnectingClick(false), 1500);
    };

    // Touch long-press on an assistant paragraph selects the whole block and opens the floating pill.
    const handlePointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
      releaseAnchor();
      const target = event.target as HTMLElement | null;
      const onBar = Boolean(target?.closest('[data-selection-toolbar]'));
      if (!onBar && toolbar?.press) setToolbar(null);
      if (
        !isCoarsePointer() ||
        onBar ||
        target?.closest('button, a, pre, table, [data-wide], [data-code]')
      ) {
        return;
      }
      const block = target?.closest<HTMLElement>(
        '[data-answer] p, [data-answer] li, [data-answer] blockquote',
      );
      if (!block) return;
      const answerEl = block.closest<HTMLElement>('[data-answer]');
      const messageId = Number(answerEl?.getAttribute('data-message-id'));
      if (!Number.isSafeInteger(messageId) || messageId <= 0) return;

      if (pressTimer.current) clearTimeout(pressTimer.current);
      pressOrigin.current = { x: event.clientX, y: event.clientY };
      pressTimer.current = setTimeout(() => {
        pressOrigin.current = null;
        const box = scrollerRef.current;
        if (!box) return;
        window.getSelection()?.removeAllRanges();
        const top = topInside(block, box);
        const pos = computeSelectionToolbarPos({
          top,
          bottom: top + block.offsetHeight,
          left: leftInside(block, box),
          width: block.offsetWidth,
          barWidth: 244,
          containerWidth: box.clientWidth,
          scrollTop: box.scrollTop,
        });
        setToolbarCopyLabel('');
        setToolbar({
          messageId,
          text: blockPlainText(block),
          blockEl: block,
          top: pos.top,
          left: pos.left,
          press: true,
        });
        setSpoken(t('chat.selection.picked'));
      }, LONG_PRESS_MS);
    };

    const handlePointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
      if (!pressOrigin.current) return;
      if (
        Math.hypot(event.clientX - pressOrigin.current.x, event.clientY - pressOrigin.current.y) >
        LONG_PRESS_MOVE_PX
      ) {
        if (pressTimer.current) clearTimeout(pressTimer.current);
        pressOrigin.current = null;
      }
    };

    const handlePointerEnd = () => {
      if (pressTimer.current) clearTimeout(pressTimer.current);
      pressOrigin.current = null;
    };

    const handleAskSelection = () => {
      if (!toolbar) return;
      pendingQuoteBlockRef.current = toolbar.blockEl;
      setAbout({ kind: 'message', id: String(toolbar.messageId), title: toolbar.text });
      setFill(undefined);
      setToolbar(null);
      window.getSelection()?.removeAllRanges();
      setFocusSignal((n) => n + 1);
    };

    const handleCopySelection = () => {
      if (!toolbar) return;
      const textToCopy = toolbar.text;
      const show = (label: string) => {
        if (copyTimer.current) clearTimeout(copyTimer.current);
        setToolbarCopyLabel(label);
        setSpoken(label);
        copyTimer.current = setTimeout(() => setToolbarCopyLabel(''), 1800);
      };
      void Promise.resolve()
        .then(() => navigator.clipboard.writeText(textToCopy))
        .then(
          () => show(t('assistant.copied')),
          () => show(t('chat.selection.copyFailed')),
        );
    };

    const handlePickText = () => {
      if (!toolbar?.blockEl) return;
      const el = toolbar.blockEl;
      setToolbar(null);
      const range = document.createRange();
      range.selectNodeContents(el);
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
    };

    // Resolve current outline group and compact header title/progress.
    const activeGroup = useMemo(() => {
      if (outlineGroups.length === 0) return undefined;
      return (
        outlineGroups.find(
          (g) => g.id === activeOutlineId || g.parts.some((p) => p.id === activeOutlineId),
        ) ?? outlineGroups[outlineGroups.length - 1]
      );
    }, [outlineGroups, activeOutlineId]);

    const activePartIndex = activeGroup
      ? activeGroup.parts.findIndex((p) => p.id === activeOutlineId)
      : -1;
    const nowTitle = activeGroup
      ? activePartIndex >= 0
        ? activeGroup.parts[activePartIndex]!.title
        : activeGroup.title
      : t('nav.chat');
    const nowCount =
      activeGroup && activePartIndex >= 0
        ? `${activePartIndex + 1}/${activeGroup.parts.length}`
        : '';

    const closeOutline = useCallback(() => {
      setOutlineOpen(false);
      requestAnimationFrame(() => outlineOpenerRef.current?.focus());
    }, []);

    useEffect(() => {
      if (outlineOpen) {
        requestAnimationFrame(() => outlineCloseRef.current?.focus());
      }
    }, [outlineOpen]);

    // Close the overlay outline drawer if the task side panel closes and restores the inline column.
    useEffect(() => {
      if (!taskPanelOpen) setOutlineOpen(false);
    }, [taskPanelOpen]);

    const resolvedOutlineId = activeOutlineId || activeGroup?.id || '';

    const desktopOutlineWindow = useMemo(
      () => computeDesktopOutlineWindow(outlineGroups, activeGroup?.id, desktopOutlineStart),
      [outlineGroups, activeGroup?.id, desktopOutlineStart],
    );

    useEffect(() => {
      if (desktopOutlineStart !== desktopOutlineWindow.start) {
        setDesktopOutlineStart(desktopOutlineWindow.start);
      }
    }, [desktopOutlineStart, desktopOutlineWindow.start]);

    // Keep the highlighted dot visible inside the 8-dot desktop navigator viewport.
    useEffect(() => {
      if (!active || taskPanelOpen) return;
      const nav = desktopOutlineRef.current;
      if (!nav || !resolvedOutlineId) return;
      const current = nav.querySelector<HTMLElement>('[aria-current="location"]');
      if (!current) return;
      const navRect = nav.getBoundingClientRect();
      const itemRect = current.getBoundingClientRect();
      const pad = 4;
      if (itemRect.top < navRect.top + pad) {
        nav.scrollTop = Math.max(0, nav.scrollTop - (navRect.top + pad - itemRect.top));
      } else if (itemRect.bottom > navRect.bottom - pad) {
        nav.scrollTop += itemRect.bottom - (navRect.bottom - pad);
      }
    }, [
      active,
      taskPanelOpen,
      resolvedOutlineId,
      desktopOutlineWindow.start,
      desktopOutlineWindow.items.length,
      viewportHeight,
    ]);

    const lastUser = messages.findLast((m) => m.role === 'user');
    const latestApproval = cards[0] ?? settled[settled.length - 1];
    const showBackToCard = Boolean(latestApproval && !approvalInView);
    const hasConversationContent = messages.length > 0 || visibleOutgoing.length > 0;

    return (
      <main className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        {/* Compact outline bar: below 1024px, or on desktop when the right task panel is open
            so the user can jump topics in a drawer without closing the task panel or squeezing
            chat into a 3-column layout. */}
        {outlineGroups.length > 0 && (
          <div
            data-outline-bar=""
            className={
              'flex min-h-11 shrink-0 items-center border-b border-line bg-surface-page px-4 tablet:px-6' +
              (taskPanelOpen ? '' : ' desktop:hidden')
            }
          >
            <button
              ref={outlineOpenerRef}
              type="button"
              onClick={() => {
                setToolbar(null);
                setOutlineOpen(true);
              }}
              aria-expanded={outlineOpen}
              aria-label={t('chat.outline.current', { title: nowTitle })}
              className="flex min-h-11 min-w-0 flex-1 cursor-pointer items-center gap-2 text-left text-body"
            >
              <span className="min-w-0 truncate font-semibold text-text-primary">{nowTitle}</span>
              {nowCount && (
                <span className="shrink-0 text-secondary text-text-muted tabular-nums">
                  {nowCount}
                </span>
              )}
              <span className="flex-1" />
              <ListBullets aria-hidden size={20} className="shrink-0 text-text-secondary" />
            </button>
          </div>
        )}

        {/* Offline top banner (keeps last known conversation readable, Today redesign §5.4). */}
        {offline && (
          <div
            ref={offlineBannerRef}
            role="status"
            className="flex shrink-0 items-center gap-3 bg-surface-sunken px-4 py-2 text-secondary tablet:px-6"
          >
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="font-medium text-text-primary">
                {reconnectingClick ? t('chat.offline.reconnecting') : t('chat.offline.title')}
              </span>
              <span className="text-text-secondary">
                {lastLiveTime
                  ? t('chat.offline.lastSync', { time: lastLiveTime })
                  : t('chat.offline.lastSyncBare')}
              </span>
            </span>
            <Button
              variant="ghost"
              loading={reconnectingClick}
              loadingLabel={t('chat.offline.reconnecting')}
              onClick={settle.guard(handleReconnect)}
            >
              {t('chat.offline.reconnect')}
            </Button>
          </div>
        )}

        {/* Scrollable conversation + vertically centered right-edge desktop dot navigator. */}
        <MarkdownMediaProvider value={markdownMedia}>
          <div className="relative min-h-0 flex-1">
            <div
              ref={bindScroller}
              data-chat-scroller=""
              onScroll={handleScrollEvent}
              onWheel={handleWheel}
              onTouchMove={releaseAnchor}
              onPointerDown={handlePointerDown}
              onPointerMove={handlePointerMove}
              onPointerUp={handlePointerEnd}
              onPointerCancel={handlePointerEnd}
              onKeyDown={handleKeyDown}
              className="qk-gutter absolute inset-0 overflow-x-hidden overflow-y-auto"
            >
              <div
                className={
                  'relative mx-auto flex min-h-full w-full items-start justify-center px-4 pt-6 pb-8 tablet:px-6 ' +
                  (taskPanelOpen
                    ? 'max-w-[calc(var(--qk-reading-width)+48px)]'
                    : 'max-w-[calc(var(--qk-reading-width)+48px)] desktop:max-w-[calc(var(--qk-reading-width)+160px)] desktop:px-20')
                }
              >
                <div
                  ref={contentColRef}
                  className={
                    'flex min-w-0 max-w-(--qk-reading-width) flex-1 flex-col gap-12 ' +
                    (hasConversationContent ? 'self-stretch justify-end' : '')
                  }
                >
                  {!hasConversationContent ? (
                    <Welcome title={t('assistant.emptyTitle')}>
                      <Button
                        onClick={() => {
                          setFill(t('assistant.emptyExample'));
                          setFocusSignal((n) => n + 1);
                        }}
                      >
                        {t('assistant.emptyExample')}
                      </Button>
                    </Welcome>
                  ) : (
                    <ol
                      ref={listRef}
                      aria-label={t('assistant.list')}
                      role="log"
                      aria-live="polite"
                      className="flex min-w-0 flex-col gap-8"
                    >
                      {renderedEntries.map((entry, localIdx) => {
                        const idx = renderStart + localIdx;
                        const at = entryAt(entry);
                        const prev = idx > 0 ? visibleEntries[idx - 1] : undefined;
                        const showDay = !prev || dayKey(entryAt(prev)) !== dayKey(at);
                        const entryId = entry.kind === 'assistant' ? entry.id : entry.message.id;
                        const resolvedTaskResult =
                          entry.kind === 'message'
                            ? taskCards.cardsByMessageId.get(entry.message.id)
                            : undefined;
                        const key = stableConversationEntryKey(entry, resolvedTaskResult);
                        const isStoppedNote = stoppedAtId === entryId && !replying;
                        const deferBody = idx < visibleEntries.length - CHAT_DEFER_TAIL_COUNT;

                        if (entry.kind === 'assistant') {
                          const entryProposals =
                            proposalsByEntryId.get(entry.id) ?? EMPTY_PROPOSALS;
                          const entryTaskLinkIds = taskCards.taskLinkIdsByEntryId.get(entry.id);
                          const needsTasks =
                            entryProposals.length > 0 || (entryTaskLinkIds?.length ?? 0) > 0;
                          const needsApprovals = entryProposals.length > 0;
                          const needsLiveFlags =
                            needsApprovals ||
                            Boolean(entry.error) ||
                            idx === visibleEntries.length - 1;
                          return (
                            <Fragment key={key}>
                              {showDay && <DayDivider label={dayHeading(at, dayAnchorMs)} />}
                              <GroupedAssistantEntry
                                entry={entry}
                                entryIndex={idx}
                                proposals={entryProposals}
                                approvals={needsApprovals ? state.approvals : undefined}
                                settledApprovals={needsApprovals ? state.settled : undefined}
                                resultCardTaskIds={
                                  needsApprovals ? taskCards.resultCardTaskIds : undefined
                                }
                                tasks={needsTasks ? state.tasks : EMPTY_TASKS}
                                taskLinkIds={entryTaskLinkIds}
                                now={needsTasks ? now : 0}
                                replying={needsLiveFlags ? replying : false}
                                streaming={replying && idx === visibleEntries.length - 1}
                                offline={needsLiveFlags ? offline : false}
                                settle={needsApprovals ? settle : undefined}
                                highlighted={highlightedId === entryId}
                                latest={idx === latestIndex}
                                deferBody={deferBody}
                                onRegisterEl={setEntryEl}
                                onReplyMessage={replyToMessage}
                                onContinueTask={needsApprovals ? handleContinueTask : undefined}
                                onRetryEntry={entry.error ? handleRetryEntry : undefined}
                                retryDisabled={entry.error ? offline || replying : false}
                                onPreview={setPreviewSrc}
                              />
                              {isStoppedNote && (
                                <li className="-mt-6 text-secondary text-text-muted">
                                  {t('chat.live.stopped')}
                                </li>
                              )}
                            </Fragment>
                          );
                        }

                        const entryTaskLinkIds = taskCards.taskLinkIdsByEntryId.get(
                          entry.message.id,
                        );
                        const hasProposals = (entry.message.proposals?.length ?? 0) > 0;
                        const needsTasks =
                          Boolean(resolvedTaskResult) ||
                          hasProposals ||
                          (entryTaskLinkIds?.length ?? 0) > 0;
                        const needsLiveFlags =
                          hasProposals ||
                          Boolean(entry.message.error) ||
                          Boolean(resolvedTaskResult);
                        return (
                          <Fragment key={key}>
                            {showDay && <DayDivider label={dayHeading(at, dayAnchorMs)} />}
                            <Message
                              message={entry.message}
                              entryIndex={idx}
                              tasks={needsTasks ? state.tasks : EMPTY_TASKS}
                              taskLinkIds={entryTaskLinkIds}
                              resolvedTaskResult={resolvedTaskResult}
                              routines={
                                entry.message.role === 'notice' && entry.message.routineId
                                  ? state.routines
                                  : undefined
                              }
                              now={needsTasks ? now : 0}
                              approvals={hasProposals ? state.approvals : undefined}
                              settledApprovals={hasProposals ? state.settled : undefined}
                              resultCardTaskIds={
                                hasProposals ? taskCards.resultCardTaskIds : undefined
                              }
                              replying={needsLiveFlags ? replying : false}
                              offline={needsLiveFlags ? offline : false}
                              settle={hasProposals ? settle : undefined}
                              highlighted={highlightedId === entryId}
                              latest={idx === latestIndex}
                              deferBody={deferBody}
                              onRegisterEl={setEntryEl}
                              canJump={
                                entry.message.about?.kind === 'message'
                                  ? canJumpToMessage
                                  : undefined
                              }
                              onJumpToMessage={
                                entry.message.about?.kind === 'message' ? jumpToMessage : undefined
                              }
                              onContinueTask={
                                resolvedTaskResult || hasProposals ? handleContinueTask : undefined
                              }
                              onRetryEntry={entry.message.error ? handleRetryEntry : undefined}
                              retryDisabled={entry.message.error ? offline || replying : false}
                              onReplyMessage={replyToMessage}
                              onPreview={setPreviewSrc}
                            />
                            {isStoppedNote && (
                              <li className="-mt-6 text-secondary text-text-muted">
                                {t('chat.live.stopped')}
                              </li>
                            )}
                          </Fragment>
                        );
                      })}

                      {visibleOutgoing.map((o) => (
                        <li
                          key={`out-${o.key}`}
                          data-id={`q-out-${o.key}`}
                          tabIndex={-1}
                          className="qk-user-message self-end max-w-[85%] flex flex-col items-end gap-1 outline-none"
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
                          <div className="relative flex min-w-0 max-w-full flex-col items-end gap-1">
                            <time
                              dateTime={o.at}
                              className="qk-user-time pointer-events-none absolute right-full bottom-1 mr-2 select-none whitespace-nowrap text-caption text-text-muted tabular-nums"
                            >
                              {clockTime(o.at)}
                            </time>
                            {o.attachments && o.attachments.length > 0 && (
                              <AttachmentGallery
                                attachments={o.attachments.map((att) => ({
                                  kind: att.kind,
                                  ...(att.previewUrl ? { url: att.previewUrl } : {}),
                                  ...(att.filename ? { filename: att.filename } : {}),
                                }))}
                                onPreview={setPreviewSrc}
                              />
                            )}
                            {o.text && (
                              <div className="min-w-0 max-w-full rounded-sheet bg-accent-soft px-4 py-3">
                                <CollapsibleText
                                  text={o.text}
                                  maxChars={600}
                                  maxLines={12}
                                  clampClass="line-clamp-12"
                                  textClassName="text-reading whitespace-pre-wrap"
                                  buttonClassName="-ml-3 -mb-1 px-3"
                                />
                              </div>
                            )}
                          </div>
                          <OutgoingStatus />
                        </li>
                      ))}
                    </ol>
                  )}

                  {lastUser &&
                    visibleOutgoing.length === 0 &&
                    messages.at(-1)?.id === lastUser.id &&
                    !replying && (
                      <p className="-mt-10 text-right text-caption text-text-muted">
                        {t('assistant.delivered')}
                      </p>
                    )}

                  {/* Live streaming reply (Stop sits above the composer, never here or on Send). */}
                  {replying && (
                    <LiveReplySection
                      draftStore={draftStore}
                      fallbackDraft={draft}
                      fallbackActivity={draftActivity}
                      livePrefixActivity={grouped.livePrefixActivity}
                      replyStartedAt={replyStartedAt}
                      replying={replying}
                      offline={offline}
                      visibleLiveTaskIds={visibleLiveTaskIds}
                      tasks={state.tasks}
                      now={now}
                      liveReplyRef={liveReplyRef}
                      onLiveGrowth={scheduleSmoothFollow}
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
                      replying={replying}
                      offline={offline}
                      settle={settle}
                      onContinueTask={handleContinueTask}
                    />
                  )}

                  {/* Approvals in conversation (Phase 2 ApprovalCard + calm settled outcome rows). */}
                  {(cards.length > 0 || settled.length > 0) && (
                    <div ref={approvalSectionRef} className="flex flex-col gap-3">
                      <ul className="flex flex-col gap-3">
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
                      </ul>
                      {cards.length > 0 && (
                        <p className="text-secondary text-text-secondary">
                          {t('chat.approval.hint')}
                        </p>
                      )}
                    </div>
                  )}

                  {/* Compensates lost height when an approval card shrinks near the bottom. */}
                  {keepSpace > 0 && (
                    <span
                      aria-hidden
                      data-keep-space=""
                      style={{ display: 'block', height: `${keepSpace}px` }}
                    />
                  )}
                </div>
              </div>

              {/* Floating selection ask/copy toolbar centered above the selected passage. */}
              {toolbar && (
                <div
                  data-selection-toolbar=""
                  role="group"
                  aria-label={t('chat.selection.label')}
                  style={{ top: `${toolbar.top}px`, left: `${toolbar.left}px` }}
                  className="absolute z-30 flex overflow-hidden rounded-full bg-text-primary text-surface-page shadow-overlay"
                >
                  <button
                    type="button"
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={handleAskSelection}
                    className="min-h-11 cursor-pointer pr-3 pl-5 text-body font-semibold text-surface-page transition-opacity hover:opacity-85"
                  >
                    {t('chat.selection.ask')}
                  </button>
                  <button
                    type="button"
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={handleCopySelection}
                    className={
                      'min-h-11 cursor-pointer pl-3 text-body font-medium text-surface-page transition-opacity hover:opacity-85 ' +
                      (toolbar.press ? 'pr-3' : 'pr-5')
                    }
                  >
                    {toolbarCopyLabel || t('chat.selection.copy')}
                  </button>
                  {toolbar.press && (
                    <button
                      type="button"
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={handlePickText}
                      className="min-h-11 cursor-pointer pr-5 pl-3 text-body font-medium text-surface-page transition-opacity hover:opacity-85"
                    >
                      {t('chat.selection.pickText')}
                    </button>
                  )}
                </div>
              )}
            </div>

            {/* Vertically centered right-edge dot navigator on desktop (>=1024px) when the task detail panel is closed. */}
            {desktopOutlineWindow.items.length > 0 && !taskPanelOpen && (
              <nav
                ref={desktopOutlineRef}
                data-desktop-outline=""
                tabIndex={0}
                aria-label={t('chat.outline.label')}
                style={{
                  maxHeight: `min(${DESKTOP_OUTLINE_MAX_HEIGHT_PX}px, calc(100% - 16px))`,
                }}
                className="pa-no-scrollbar absolute top-1/2 right-6 z-20 hidden w-10 -translate-y-1/2 flex-col items-center overflow-x-hidden overflow-y-auto overscroll-contain rounded-row p-1 desktop:flex"
              >
                <DesktopOutlineRail
                  groups={desktopOutlineWindow.items}
                  startIndex={desktopOutlineWindow.start}
                  totalCount={desktopOutlineWindow.total}
                  activeGroupId={activeGroup?.id}
                  dayAnchorMs={dayAnchorMs}
                  onSelect={jumpToId}
                />
              </nav>
            )}
          </div>

          {/* Bottom dock: back-to-card bar, queued message bubbles, Stop bar, and Composer. */}
          <div className="relative shrink-0 bg-surface-page">
            {/* Placed outside .qk-gutter-match (overflow: hidden) so the floating button is never clipped. */}
            {away && (
              <div className="pointer-events-none absolute inset-x-0 bottom-[calc(100%+12px)] z-20">
                <div
                  className={
                    'mx-auto flex w-full justify-center pr-3 pl-16 tablet:px-6 ' +
                    (taskPanelOpen
                      ? 'max-w-[calc(var(--qk-reading-width)+48px)]'
                      : 'max-w-[calc(var(--qk-reading-width)+48px)] desktop:max-w-[calc(var(--qk-reading-width)+160px)] desktop:px-20')
                  }
                >
                  <div className="flex min-w-0 max-w-(--qk-reading-width) flex-1 justify-center">
                    <ScrollToBottomButton visible onClick={scrollToBottom} floating={false} />
                  </div>
                </div>
              </div>
            )}
            <div className="qk-gutter-match">
              <div
                className={
                  'mx-auto flex w-full items-end justify-center pt-1 pr-3 pb-[calc(env(safe-area-inset-bottom)+12px)] pl-16 tablet:px-6 tablet:pb-6 ' +
                  (taskPanelOpen
                    ? 'max-w-[calc(var(--qk-reading-width)+48px)]'
                    : 'max-w-[calc(var(--qk-reading-width)+48px)] desktop:max-w-[calc(var(--qk-reading-width)+160px)] desktop:px-20')
                }
              >
                <div
                  className={
                    'relative flex min-w-0 max-w-(--qk-reading-width) flex-1 flex-col gap-1 transition-opacity ' +
                    (taskPanelOpen && !instructTarget ? 'opacity-50 focus-within:opacity-100' : '')
                  }
                >
                  <div role="status" aria-live="polite" aria-atomic="true" className="sr-only">
                    {spoken}
                  </div>

                  <Alert message={error} />

                  {/* Back-to-card notice when an approval card is scrolled out of view. */}
                  {showBackToCard && latestApproval && (
                    <div
                      role="status"
                      className="flex min-h-11 items-center gap-2 pl-1 text-secondary text-text-secondary"
                    >
                      {latestApproval.state === 'waiting' ? (
                        <span
                          aria-hidden
                          className="size-2 shrink-0 rounded-full bg-status-needs-you"
                        />
                      ) : latestApproval.state === 'approved' ? (
                        <Check aria-hidden size={16} className="shrink-0 text-status-done" />
                      ) : null}
                      <span className="min-w-0 flex-1 truncate">
                        {latestApproval.state === 'waiting'
                          ? t('chat.approval.waitingBanner', { what: latestApproval.what })
                          : latestApproval.state === 'approved'
                            ? t('chat.approval.settledNoticeApproved', {
                                time: latestApproval.decidedAt
                                  ? clockTime(latestApproval.decidedAt)
                                  : '',
                                what: latestApproval.what,
                              })
                            : t('chat.approval.settledNoticeDenied', {
                                time: latestApproval.decidedAt
                                  ? clockTime(latestApproval.decidedAt)
                                  : '',
                              })}
                      </span>
                      <Button variant="link" onClick={jumpToApprovalCard}>
                        {t('chat.approval.backToCard')}
                      </Button>
                    </div>
                  )}

                  {pendingImmediate && (
                    <div
                      role="status"
                      className="flex min-h-11 shrink-0 items-center gap-2 rounded-sheet bg-surface-sunken px-4 text-secondary"
                    >
                      <WorkingRing size="xs" tone="accent" />
                      <span className="shrink-0 text-text-muted">
                        {t('assistant.interruptingAndSending')}
                      </span>
                      <span className="min-w-0 flex-1 truncate text-text-primary">
                        {pendingImmediate.text}
                      </span>
                    </div>
                  )}

                  {/* Queued messages: muted bubbles with send-now and withdraw actions, guarded by useSettle. */}
                  {queue.length > 0 && (
                    <div className="flex max-h-40 flex-col gap-2 overflow-y-auto">
                      {queue.map((item) => {
                        const stateLabel =
                          item.state === 'offline'
                            ? t('chat.queue.waitingOnline')
                            : item.state === 'held'
                              ? t('chat.queue.held')
                              : t('chat.queue.queued');
                        return (
                          <div
                            key={item.id}
                            className="flex min-h-11 shrink-0 items-center gap-2 rounded-sheet bg-surface-sunken pr-1 pl-4 text-secondary"
                          >
                            <span className="shrink-0 text-text-muted">{stateLabel}</span>
                            <span className="min-w-0 flex-1 truncate text-text-primary">
                              {item.text}
                            </span>
                            {!offline && (
                              <Button
                                variant="ghost"
                                onClick={settle.guard(() => handleSendQueuedNow(item))}
                                className="shrink-0 px-3"
                              >
                                {t('chat.queue.sendNow')}
                              </Button>
                            )}
                            <Button
                              variant="ghost"
                              aria-label={t('chat.queue.withdrawAria', { text: item.text })}
                              onClick={settle.guard(() => handleWithdrawQueued(item.id))}
                              className="shrink-0 px-3"
                            >
                              {t('chat.queue.withdraw')}
                            </Button>
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {/* Quiet live status above composer only when scrolled away (Stop lives in the single composer button). */}
                  {replying && !stopRequested && (
                    <LiveComposerStatus
                      draftStore={draftStore}
                      fallbackDraft={draft}
                      fallbackActivity={draftActivity}
                      livePrefixActivity={grouped.livePrefixActivity}
                      offline={offline}
                      liveInView={liveInView}
                    />
                  )}

                  <div className="mt-1 flex items-end gap-2">
                    <Composer
                      offline={offline}
                      replying={replying}
                      stopRequested={stopRequested}
                      vision={vision}
                      {...(initialPrefill?.text ? { initialText: initialPrefill.text } : {})}
                      prefillValue={prefillValue}
                      about={about}
                      instructTarget={instructTarget}
                      focusSignal={focusSignal}
                      fill={fill}
                      projects={state.settings?.projects ?? EMPTY_PROJECTS}
                      cachedRepos={state.settings?.cachedRepos ?? EMPTY_CACHED_REPOS}
                      skills={skills}
                      onEnsureSkills={ensureSkills}
                      onAboutChange={setAbout}
                      onClearInstruct={() => setInstructTarget(undefined)}
                      onSend={handleComposerSend}
                      onStop={handleStop}
                      onInstruct={handleComposerInstruct}
                      onError={setError}
                      onPreview={setPreviewSrc}
                      settle={settle}
                    />
                  </div>
                </div>
              </div>
            </div>
          </div>

          {/* Outline drawer (<1024 tablet, or desktop when task panel is open) / bottom sheet (phone) over scrim. */}
          {outlineOpen && (
            <div
              className={
                'fixed inset-0 z-40 flex flex-col justify-end tablet:flex-row tablet:justify-end' +
                (taskPanelOpen ? '' : ' desktop:hidden')
              }
              onKeyDown={(event) => {
                if (event.key === 'Escape') closeOutline();
              }}
            >
              <button
                type="button"
                aria-label={t('chat.outline.close')}
                tabIndex={-1}
                onClick={closeOutline}
                className="absolute inset-0 cursor-pointer bg-overlay-scrim"
              />
              <div
                role="dialog"
                aria-modal="true"
                aria-label={t('chat.outline.title')}
                className="relative z-10 flex max-h-[72%] w-full flex-col rounded-t-sheet bg-surface-card p-3 pb-7 shadow-overlay tablet:h-full tablet:max-h-none tablet:w-80 tablet:rounded-none tablet:border-l tablet:border-line"
              >
                <div className="flex shrink-0 items-center pl-3">
                  <h2 className="flex-1 text-heading font-semibold text-text-primary">
                    {t('chat.outline.title')}
                  </h2>
                  <button
                    ref={outlineCloseRef}
                    type="button"
                    onClick={closeOutline}
                    aria-label={t('chat.outline.close')}
                    title={t('chat.outline.close')}
                    className="flex size-11 cursor-pointer items-center justify-center rounded-full text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary"
                  >
                    <X aria-hidden size={20} />
                  </button>
                </div>
                <div className="flex min-h-0 flex-1 flex-col overflow-y-auto pt-1">
                  <OutlineList
                    groups={outlineGroups}
                    activeId={activeOutlineId || activeGroup?.id || ''}
                    activeGroupId={activeGroup?.id}
                    compact
                    onSelect={(id) => {
                      setOutlineOpen(false);
                      requestAnimationFrame(() => jumpToId(id));
                    }}
                  />
                </div>
              </div>
            </div>
          )}

          <ImagePreviewDialog
            src={previewSrc}
            alt={t('assistant.imageAlt')}
            onClose={() => setPreviewSrc(undefined)}
          />
        </MarkdownMediaProvider>
      </main>
    );
  },
  (prev, next) =>
    (!prev.active && !next.active) ||
    (prev.active === next.active &&
      prev.conversation === next.conversation &&
      prev.state === next.state &&
      prev.draftStore === next.draftStore),
);

export function ChatPage({
  state,
  draftStore,
  active = true,
}: {
  state: NeedsYouState;
  draftStore?: DraftStore;
  active?: boolean;
}) {
  const { assistant: conversation, connection } = state;

  if (connection === 'signedOut') {
    return (
      <div className="qk-gutter relative flex min-h-0 flex-1 flex-col overflow-y-auto">
        <main className="mx-auto flex min-w-0 w-full max-w-(--qk-reading-width) flex-1 flex-col gap-4 px-4 pt-4 pb-[calc(env(safe-area-inset-bottom)+96px)] tablet:px-8 tablet:pt-6 tablet:pb-8">
          <SignedOut />
        </main>
      </div>
    );
  }
  if (!conversation) {
    return (
      <div className="qk-gutter relative flex min-h-0 flex-1 flex-col overflow-y-auto">
        <main className="mx-auto flex min-w-0 w-full max-w-(--qk-reading-width) flex-1 flex-col gap-4 px-4 pt-4 pb-[calc(env(safe-area-inset-bottom)+96px)] tablet:px-8 tablet:pt-6 tablet:pb-8">
          <div aria-busy className={`${cardClass} overflow-hidden`}>
            <SkeletonRows />
          </div>
        </main>
      </div>
    );
  }

  if (conversation.runtime === undefined && conversation.messages.length === 0) {
    return (
      <div className="qk-gutter relative flex min-h-0 flex-1 flex-col overflow-y-auto">
        <main className="mx-auto flex min-w-0 w-full max-w-(--qk-reading-width) flex-1 flex-col gap-4 px-4 pt-4 pb-[calc(env(safe-area-inset-bottom)+96px)] tablet:px-8 tablet:pt-6 tablet:pb-8">
          {connection === 'reconnecting' && <OfflineBanner message={t('assistant.offline')} />}
          <EmptyState icon={ChatCircle} title={t('assistant.notSetTitle')}>
            <p className="max-w-110 text-secondary text-text-secondary">
              {t('assistant.notSetBody')}
            </p>
            <LinkButton href={PATHS.settings} onClick={onLinkClick('settings', 'chat')} primary>
              {t('assistant.openSettings')}
            </LinkButton>
            <div className="mt-4 flex max-w-full flex-col items-center gap-2">
              <p className="text-caption text-text-muted">{t('assistant.notSetCliHint')}</p>
              <code className="max-w-full rounded-mark bg-surface-sunken px-3 py-2 text-left font-mono text-caption break-words">
                {t('assistant.notSetCommand')}
              </code>
            </div>
          </EmptyState>
        </main>
      </div>
    );
  }

  return (
    <Conversation
      conversation={conversation}
      state={state}
      {...(draftStore ? { draftStore } : {})}
      active={active}
    />
  );
}

export { ChatPage as AssistantPage };
