// Pure, framework-free helpers for the Conversation page (Today redesign §5.4, §4.4.4):
// outline grouping, markdown heading extraction, >12-line code folding threshold, queue state
// transitions on Stop/offline, and floating selection-toolbar positioning.
import {
  dayHeading,
  dayKey,
  entryAt,
  resolveTaskResultCards,
  type ConversationEntry,
  type ResolvedTaskResult,
} from '@quokka/client-core';
import type { ChatAbout, ChatMessage, ChatRefs, Task } from '@quokka/protocol';
import { t } from '@quokka/strings';

export const CODE_FOLD_LINES = 12;

/** Number of trailing conversation entries mounted on first open to keep tab switches instant. */
export const INITIAL_CHAT_WINDOW = 24;

/** Number of older entries prepended per scroll-up batch. */
export const CHAT_WINDOW_STEP = 24;

/** Trailing entries left eager (no content-visibility: auto) so the initial viewport paints immediately. */
export const CHAT_DEFER_TAIL_COUNT = 8;

/** Maximum number of message dots visible at once in the desktop navigator viewport. */
export const DESKTOP_OUTLINE_VISIBLE_DOTS = 8;

/** Maximum number of message dots held in the scrollable desktop navigator rail. */
export const DESKTOP_OUTLINE_MAX_DOTS = 32;

/** Height of one desktop dot button (20px = h-5) and rail vertical padding (4px × 2 = p-1). */
export const DESKTOP_OUTLINE_DOT_HEIGHT_PX = 20;
export const DESKTOP_OUTLINE_PADDING_Y_PX = 8;
export const DESKTOP_OUTLINE_MAX_HEIGHT_PX =
  DESKTOP_OUTLINE_VISIBLE_DOTS * DESKTOP_OUTLINE_DOT_HEIGHT_PX + DESKTOP_OUTLINE_PADDING_Y_PX;

/** Compute the initial render start index so recent history mounts immediately without parsing all older turns. */
export function computeInitialRenderStart(
  totalEntries: number,
  targetIndex?: number,
  windowSize = INITIAL_CHAT_WINDOW,
): number {
  if (totalEntries <= windowSize) return 0;
  const defaultStart = totalEntries - windowSize;
  if (targetIndex !== undefined && targetIndex >= 0 && targetIndex < totalEntries) {
    return Math.min(defaultStart, Math.max(0, targetIndex - 4));
  }
  return defaultStart;
}

/**
 * Resolve the render start index for a live conversation without shifting the top window boundary
 * when new messages are appended at the bottom (prevents unmounting top rows during send/stream).
 */
export function computeStableRenderStart(
  totalEntries: number,
  latchedFloor: number | null,
  windowSize = INITIAL_CHAT_WINDOW,
): number {
  if (latchedFloor !== null) {
    return Math.max(0, Math.min(latchedFloor, totalEntries));
  }
  return computeInitialRenderStart(totalEntries, undefined, windowSize);
}

/**
 * Stable React key for a grouped conversation entry.
 * Uses the first message id in a grouped assistant turn so multi-segment merges never remount
 * earlier paragraphs or disturb scroll anchoring.
 */
export function stableConversationEntryKey(
  entry: ConversationEntry,
  resolvedTaskResult?: ResolvedTaskResult,
): string {
  if (entry.kind === 'assistant') {
    return `a-${entry.messageIds[0] ?? entry.id}`;
  }
  if (resolvedTaskResult) {
    return `task-card-${resolvedTaskResult.task.id}`;
  }
  return String(entry.message.id);
}

/** Filter out optimistic outgoing items once their confirmed server message id is present in `messages`. */
export function filterPendingOutgoing<T extends { confirmedId?: number }>(
  outgoing: readonly T[],
  messages: readonly Pick<ChatMessage, 'id'>[],
): T[] {
  if (outgoing.length === 0) return [];
  const confirmed = new Set<number>();
  for (const item of outgoing) {
    if (item.confirmedId !== undefined) confirmed.add(item.confirmedId);
  }
  if (confirmed.size === 0) return [...outgoing];
  const present = new Set<number>();
  for (const msg of messages) {
    if (confirmed.has(msg.id)) present.add(msg.id);
  }
  if (present.size === 0) return [...outgoing];
  return outgoing.filter(
    (item) => item.confirmedId === undefined || !present.has(item.confirmedId),
  );
}

export interface WebScrollMetrics {
  scrollTop: number;
  clientHeight: number;
  scrollHeight: number;
}

export interface WebScrollDecision {
  shouldScrollToBottom: boolean;
  targetTop: number;
  pinnedToBottom: boolean;
  away: boolean;
}

export interface WebChatScrollController {
  isPinned(): boolean;
  isAway(): boolean;
  onEnterConversation(metrics: WebScrollMetrics): WebScrollDecision;
  onSend(metrics: WebScrollMetrics): WebScrollDecision;
  onUserScrollUp(): void;
  onUserInteract(): void;
  onScroll(metrics: WebScrollMetrics): { pinnedToBottom: boolean; away: boolean };
  onContentGrowth(
    metrics: WebScrollMetrics,
    kind: 'message' | 'streaming' | 'queued',
  ): WebScrollDecision;
  /** Record an intermediate damped programmatic scroll position so onScroll won't misread it as upward user scroll. */
  onSmoothScrollStep(nextTop: number, targetTop: number): void;
  onViewportResize(metrics: WebScrollMetrics): WebScrollDecision;
  onJumpToBottom(metrics: WebScrollMetrics): WebScrollDecision;
}

/**
 * Compute one frame-rate-independent damped scroll step toward `targetTop`.
 * Settles within ~4-6 frames at 60Hz while snapping cleanly once within 1.2px.
 */
export function computeSmoothScrollStep(
  currentTop: number,
  targetTop: number,
  dtMs = 16.67,
): number {
  const diff = targetTop - currentTop;
  if (diff <= 1.2) return targetTop;
  const clampedDt = Math.min(50, Math.max(4, dtMs));
  const alpha = 1 - Math.exp(-clampedDt / 48);
  const step = Math.max(1.2, diff * alpha);
  return Math.min(targetTop, currentTop + step);
}

/**
 * Pure bottom-pin scroll state machine for Web / Desktop conversation views:
 * - Entering/switching to a conversation or sending a message pins immediately to the true bottom.
 * - Streaming updates only advance scroll when pinned AND content height actually exceeds the bottom
 *   edge, preventing redundant scroll thrashing on same-line token updates.
 * - Manual upward scroll immediately unpins and never pulls the reader back down; only shows the
 *   "回到底部" button until the user scrolls back to bottom or clicks it.
 */
export function createWebChatScrollController(options?: {
  awayThreshold?: number;
  repinThreshold?: number;
}): WebChatScrollController {
  const awayThreshold = options?.awayThreshold ?? 80;
  const repinThreshold = options?.repinThreshold ?? 24;

  let pinnedToBottom = true;
  let away = false;
  let lastScrollTop = 0;
  let programmaticTarget: number | null = null;

  const maxScrollOf = (m: WebScrollMetrics) => Math.max(0, m.scrollHeight - m.clientHeight);
  const distOf = (m: WebScrollMetrics) => Math.max(0, maxScrollOf(m) - m.scrollTop);

  const pinDecision = (m: WebScrollMetrics, force: boolean): WebScrollDecision => {
    const maxScroll = maxScrollOf(m);
    const needsScroll = force || maxScroll - m.scrollTop > 1;
    pinnedToBottom = true;
    away = false;
    if (needsScroll) {
      programmaticTarget = maxScroll;
      lastScrollTop = maxScroll;
    }
    return {
      shouldScrollToBottom: needsScroll,
      targetTop: maxScroll,
      pinnedToBottom: true,
      away: false,
    };
  };

  return {
    isPinned: () => pinnedToBottom,
    isAway: () => away,

    onEnterConversation(metrics) {
      return pinDecision(metrics, true);
    },

    onSend(metrics) {
      return pinDecision(metrics, true);
    },

    onUserScrollUp() {
      programmaticTarget = null;
      pinnedToBottom = false;
    },

    onUserInteract() {
      programmaticTarget = null;
    },

    onScroll(metrics) {
      const scrollTop = Math.max(0, metrics.scrollTop);
      const maxScroll = maxScrollOf(metrics);
      const dist = Math.max(0, maxScroll - scrollTop);

      if (programmaticTarget !== null) {
        if (Math.abs(scrollTop - programmaticTarget) <= 4 || dist <= 4) {
          programmaticTarget = null;
          lastScrollTop = scrollTop;
          away = dist > awayThreshold;
          return { pinnedToBottom, away };
        }
        if (scrollTop < lastScrollTop - 2) {
          // User scrolled upward while programmatic scroll was settling -> unpin immediately.
          programmaticTarget = null;
          pinnedToBottom = false;
          lastScrollTop = scrollTop;
          away = dist > awayThreshold;
          return { pinnedToBottom, away };
        }
        lastScrollTop = scrollTop;
        away = dist > awayThreshold;
        return { pinnedToBottom, away };
      }

      if (scrollTop < lastScrollTop - 2 && dist > 8) {
        pinnedToBottom = false;
      } else if (dist <= repinThreshold) {
        pinnedToBottom = true;
      } else if (dist > awayThreshold) {
        pinnedToBottom = false;
      }

      lastScrollTop = scrollTop;
      away = dist > awayThreshold;
      return { pinnedToBottom, away };
    },

    onContentGrowth(metrics, kind) {
      const dist = distOf(metrics);
      if (kind === 'queued' || !pinnedToBottom) {
        away = dist > awayThreshold;
        return {
          shouldScrollToBottom: false,
          targetTop: metrics.scrollTop,
          pinnedToBottom,
          away,
        };
      }
      if (dist <= 1) {
        away = false;
        return {
          shouldScrollToBottom: false,
          targetTop: metrics.scrollTop,
          pinnedToBottom: true,
          away: false,
        };
      }
      return pinDecision(metrics, false);
    },

    onSmoothScrollStep(nextTop, targetTop) {
      if (!pinnedToBottom) return;
      programmaticTarget = targetTop;
      lastScrollTop = Math.max(0, nextTop);
    },

    onViewportResize(metrics) {
      if (!pinnedToBottom) {
        const dist = distOf(metrics);
        away = dist > awayThreshold;
        return {
          shouldScrollToBottom: false,
          targetTop: metrics.scrollTop,
          pinnedToBottom: false,
          away,
        };
      }
      return pinDecision(metrics, false);
    },

    onJumpToBottom(metrics) {
      return pinDecision(metrics, true);
    },
  };
}

/** Resolve an outline anchor id (`q-<id>`, `a-<id>`, `a-<id>-h-<n>`) back to its entry index. */
export function resolveOutlineEntryIndex(
  entries: readonly ConversationEntry[],
  targetId: string,
): number {
  const match = /^(?:q|a)-(\d+)/.exec(targetId);
  if (!match?.[1]) return -1;
  const numericId = Number(match[1]);
  if (!Number.isSafeInteger(numericId)) return -1;
  return entries.findIndex((entry) =>
    entry.kind === 'assistant'
      ? entry.id === numericId || entry.messageIds.includes(numericId)
      : entry.message.id === numericId,
  );
}

/** Append live streaming `##` headings onto an already-computed history outline in O(1). */
export function appendLiveDraftToOutline(
  baseGroups: readonly OutlineGroup[],
  liveDraft: string | undefined,
): readonly OutlineGroup[] {
  if (!liveDraft || baseGroups.length === 0) return baseGroups;
  const liveSections = extractMarkdownSections(liveDraft).map((sec) => ({
    id: `live-h-${sec.index}`,
    title: sec.title,
  }));
  if (liveSections.length === 0) return baseGroups;
  const last = baseGroups[baseGroups.length - 1]!;
  return [...baseGroups.slice(0, -1), { ...last, parts: [...last.parts, ...liveSections] }];
}

export type QueuedItemState = 'queued' | 'held' | 'offline';

export interface QueuedMessage {
  id: number;
  text: string;
  about?: ChatAbout;
  refs?: ChatRefs;
  attachments?: {
    id: string;
    kind: 'image' | 'file';
    previewUrl?: string;
    filename?: string;
  }[];
  state: QueuedItemState;
}

export interface OutlinePart {
  id: string;
  title: string;
}

export interface OutlineGroup {
  id: string;
  title: string;
  /** Plain-text preview snippet (e.g. assistant reply or task conclusion) for hover preview cards. */
  preview?: string;
  /** ISO timestamp of the message that starts this outline group. */
  at?: string;
  day?: string;
  taskStatus?: Task['status'];
  parts: OutlinePart[];
}

export interface DesktopOutlineWindow {
  /** Zero-based index of `items[0]` inside the full `groups` array. */
  start: number;
  /** Total number of groups in the full conversation outline. */
  total: number;
  /** Up to `maxDots` (default 32) groups rendered in the scrollable desktop dot rail. */
  items: readonly OutlineGroup[];
}

/**
 * Bound the desktop dot rail to at most `maxDots` (32) scrollable turns.
 * Conversations with <= 32 turns render all turns; longer conversations default to the latest 32
 * turns and slide smoothly only if the active turn leaves the current 32-turn window.
 */
export function computeDesktopOutlineWindow(
  groups: readonly OutlineGroup[],
  activeGroupId: string | undefined,
  prevStart?: number,
  maxDots = DESKTOP_OUTLINE_MAX_DOTS,
): DesktopOutlineWindow {
  const total = groups.length;
  if (maxDots <= 0) {
    return { start: 0, total, items: [] };
  }
  if (total <= maxDots) {
    return { start: 0, total, items: groups };
  }

  const maxStart = total - maxDots;
  const foundIdx = activeGroupId ? groups.findIndex((g) => g.id === activeGroupId) : -1;
  const activeIdx = foundIdx >= 0 ? foundIdx : total - 1;

  let start: number;
  if (prevStart !== undefined) {
    const clampedPrev = Math.max(0, Math.min(maxStart, prevStart));
    if (activeIdx >= clampedPrev && activeIdx < clampedPrev + maxDots) {
      start = clampedPrev;
    } else if (activeIdx < clampedPrev) {
      start = Math.max(0, activeIdx - 4);
    } else {
      start = Math.min(maxStart, activeIdx - maxDots + 1 + 4);
    }
  } else if (activeIdx >= maxStart) {
    start = maxStart;
  } else {
    start = Math.max(0, Math.min(maxStart, activeIdx - Math.floor(maxDots / 2)));
  }

  return {
    start,
    total,
    items: groups.slice(start, start + maxDots),
  };
}

export interface MarkdownSection {
  index: number;
  title: string;
}

/** Count lines in a code block, ignoring a single trailing newline. */
export function countCodeLines(text: string): number {
  if (!text) return 0;
  const trimmed = text.endsWith('\n') ? text.slice(0, -1) : text;
  if (!trimmed) return 0;
  return trimmed.split('\n').length;
}

function stripInlineMarkdown(text: string): string {
  return text
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/_([^_]+)_/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Extract a short plain-text preview snippet from Markdown for desktop outline hover cards. */
export function extractOutlinePreview(source: string, maxLen = 180): string {
  if (!source) return '';
  const lines: string[] = [];
  let fence: string | undefined;
  for (const rawLine of source.split('\n')) {
    const line = rawLine.trim();
    const fenceMatch = /^(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      if (!fence) fence = marker[0]!.repeat(marker.length);
      else if (marker[0] === fence[0] && marker.length >= fence.length) fence = undefined;
      continue;
    }
    if (fence || !line) continue;
    if (/^[-*_]{3,}$/.test(line) || /^\|?[\s:|-]+\|?$/.test(line)) continue;
    const normalizedLine =
      line.startsWith('|') && line.endsWith('|')
        ? line
            .slice(1, -1)
            .split('|')
            .map((cell) => cell.trim())
            .filter(Boolean)
            .join(' · ')
        : line;
    const cleaned = stripInlineMarkdown(
      normalizedLine
        .replace(/^#{1,6}\s+/, '')
        .replace(/^>\s*/, '')
        .replace(/^(?:[-*+]|\d+\.)\s+/, ''),
    );
    if (cleaned) lines.push(cleaned);
    if (lines.join(' ').length > maxLen) break;
  }
  const joined = lines.join(' ').replace(/\s+/g, ' ').trim();
  if (!joined) return '';
  return joined.length > maxLen ? `${joined.slice(0, maxLen).trimEnd()}…` : joined;
}

/** Extract level-2 headings (`## ...`) outside fenced code blocks for the conversation outline. */
export function extractMarkdownSections(source: string): MarkdownSection[] {
  if (!source) return [];
  const sections: MarkdownSection[] = [];
  let fence: string | undefined;
  for (const rawLine of source.split('\n')) {
    const line = rawLine.trimEnd();
    const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      if (!fence) fence = marker[0]!.repeat(marker.length);
      else if (marker[0] === fence[0] && marker.length >= fence.length) fence = undefined;
      continue;
    }
    if (fence) continue;
    const h2 = /^##\s+(.+?)\s*#*\s*$/.exec(line);
    if (h2?.[1]) {
      const title = stripInlineMarkdown(h2[1]);
      if (title) {
        sections.push({ index: sections.length, title });
      }
    }
  }
  return sections;
}

/** Transition queued messages to held when the user stops the assistant (Today redesign §5.4). */
export function holdQueueOnStop(queue: readonly QueuedMessage[]): QueuedMessage[] {
  return queue.map((item) => (item.state === 'queued' ? { ...item, state: 'held' } : item));
}

/** Mark queued messages as waiting for reconnection while offline, and release once live. */
export function syncQueueConnection(
  queue: readonly QueuedMessage[],
  offline: boolean,
): QueuedMessage[] {
  if (offline) {
    return queue.map((item) => (item.state === 'queued' ? { ...item, state: 'offline' } : item));
  }
  return queue.map((item) => (item.state === 'offline' ? { ...item, state: 'queued' } : item));
}

/** Compute centered floating toolbar coordinates above (or below) a selected passage. */
export function computeSelectionToolbarPos(params: {
  top: number;
  bottom: number;
  left: number;
  width: number;
  barWidth: number;
  containerWidth: number;
  scrollTop: number;
}): { top: number; left: number } {
  const { top, bottom, left, width, barWidth, containerWidth, scrollTop } = params;
  const above = top - 44 - 8;
  const resolvedTop = above >= scrollTop + 8 ? above : bottom + 8;
  const resolvedLeft = Math.round(
    Math.max(12, Math.min(left + (width - barWidth) / 2, containerWidth - barWidth - 12)),
  );
  return { top: resolvedTop, left: resolvedLeft };
}

/**
 * Decide whether the viewport is scrolled away from the real end of conversation content,
 * ignoring artificial minHeight turn padding or keepSpace spacers below the last real block.
 */
export function isScrolledAwayFromContent(params: {
  scrollTop: number;
  clientHeight: number;
  scrollHeight: number;
  contentBottom?: number;
  threshold?: number;
}): boolean {
  const { scrollTop, clientHeight, scrollHeight, contentBottom, threshold = 80 } = params;
  const effectiveHeight =
    contentBottom !== undefined ? Math.min(scrollHeight, contentBottom) : scrollHeight;
  return effectiveHeight - scrollTop - clientHeight > threshold;
}

/**
 * Build the day-grouped conversation outline from grouped entries and optional live streaming
 * draft. Each user question is a top-level entry; `##` headings inside its answer become nested
 * section entries that expand while that question is active.
 */
export function buildChatOutline(
  entries: readonly ConversationEntry[],
  now: number,
  liveDraft?: string,
  tasks?: readonly Task[],
  precomputedTaskResults?: {
    cardsByMessageId: ReturnType<typeof resolveTaskResultCards>['cardsByMessageId'];
    duplicateMessageIds?: ReadonlySet<number>;
    omittedMessageIds?: ReadonlySet<number>;
  },
): OutlineGroup[] {
  const groups: OutlineGroup[] = [];
  const taskResults =
    precomputedTaskResults ?? (tasks ? resolveTaskResultCards(entries, tasks) : undefined);
  const skippedIds = taskResults
    ? (('duplicateMessageIds' in taskResults ? taskResults.duplicateMessageIds : undefined) ??
      ('omittedMessageIds' in taskResults ? taskResults.omittedMessageIds : undefined))
    : undefined;
  let lastDayKey = '';

  for (const entry of entries) {
    if (entry.kind === 'message' && skippedIds?.has(entry.message.id)) {
      continue;
    }
    const at = entryAt(entry);
    const dk = dayKey(at);
    const dayLabel = dk !== lastDayKey ? dayHeading(at, now) : undefined;

    if (entry.kind === 'message' && entry.message.role === 'user') {
      lastDayKey = dk;
      const rawText = entry.message.text.replace(/\s+/g, ' ').trim();
      const aboutTitle =
        entry.message.about && entry.message.about.kind !== 'message'
          ? entry.message.about.title.replace(/\s+/g, ' ').trim()
          : '';
      let title =
        rawText ||
        (entry.message.attachments?.length
          ? entry.message.attachments.length === 1 && entry.message.attachments[0]?.filename
            ? entry.message.attachments[0].filename
            : t(
                entry.message.attachments.every((a) => a.kind !== 'file')
                  ? 'assistant.imageCount'
                  : 'assistant.attachmentCount',
                { count: entry.message.attachments.length },
              )
          : t('assistant.messageRole.user'));
      if (aboutTitle) {
        if (!rawText) {
          title = aboutTitle;
        } else if (!rawText.toLowerCase().includes(aboutTitle.toLowerCase())) {
          title = t('chat.outline.aboutTitle', { about: aboutTitle, text: rawText });
        }
      }
      groups.push({
        id: `q-${entry.message.id}`,
        title,
        ...(entry.message.at ? { at: entry.message.at } : {}),
        ...(dayLabel ? { day: dayLabel } : {}),
        parts: [],
      });
      continue;
    }

    if (entry.kind === 'assistant' && entry.text) {
      const sections = extractMarkdownSections(entry.text).map((sec) => ({
        id: `a-${entry.id}-h-${sec.index}`,
        title: sec.title,
      }));
      const preview = extractOutlinePreview(entry.text);
      const current = groups.at(-1);
      if (current) {
        if (!current.preview && preview) current.preview = preview;
        current.parts.push(...sections);
      } else if (sections.length > 0) {
        lastDayKey = dk;
        groups.push({
          id: `a-${entry.id}`,
          title: sections[0]!.title,
          ...(preview ? { preview } : {}),
          ...(entry.at ? { at: entry.at } : {}),
          ...(dayLabel ? { day: dayLabel } : {}),
          parts: sections,
        });
      }
      continue;
    }

    if (entry.kind === 'message' && entry.message.role === 'assistant' && entry.message.text) {
      const sections = extractMarkdownSections(entry.message.text).map((sec) => ({
        id: `a-${entry.message.id}-h-${sec.index}`,
        title: sec.title,
      }));
      const preview = extractOutlinePreview(entry.message.text);
      const current = groups.at(-1);
      if (current) {
        if (!current.preview && preview) current.preview = preview;
        current.parts.push(...sections);
      }
      continue;
    }

    if (entry.kind === 'message' && entry.message.role === 'notice' && entry.message.routineId) {
      lastDayKey = dk;
      const title = entry.message.routineTitle || t('source.routine');
      const preview = extractOutlinePreview(entry.message.text);
      groups.push({
        id: `q-${entry.message.id}`,
        title,
        ...(preview ? { preview } : {}),
        ...(entry.message.at ? { at: entry.message.at } : {}),
        ...(dayLabel ? { day: dayLabel } : {}),
        parts: [],
      });
      continue;
    }

    if (entry.kind === 'message' && taskResults) {
      const resolved = taskResults.cardsByMessageId.get(entry.message.id);
      if (resolved) {
        const title = resolved.task.title || t('assistant.taskCard.label');
        const preview = extractOutlinePreview(
          resolved.task.resultSummary?.conclusion || resolved.task.goal || entry.message.text,
        );
        const prev = groups.at(-1);
        if (prev && lastDayKey === dk && prev.title === title) {
          if (prev.taskStatus !== undefined) {
            prev.id = `q-${entry.message.id}`;
            prev.taskStatus = resolved.task.status;
            if (preview) prev.preview = preview;
            if (entry.message.at) prev.at = entry.message.at;
          }
          continue;
        }
        lastDayKey = dk;
        groups.push({
          id: `q-${entry.message.id}`,
          title,
          ...(preview ? { preview } : {}),
          ...(entry.message.at ? { at: entry.message.at } : {}),
          ...(dayLabel ? { day: dayLabel } : {}),
          taskStatus: resolved.task.status,
          parts: [],
        });
      }
    }
  }

  if (liveDraft) {
    const liveSections = extractMarkdownSections(liveDraft).map((sec) => ({
      id: `live-h-${sec.index}`,
      title: sec.title,
    }));
    const current = groups.at(-1);
    if (current && liveSections.length > 0) {
      current.parts.push(...liveSections);
    }
  }

  return groups;
}
