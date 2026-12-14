// Pure scroll-position state machine for mobile conversation and task threads (DESIGN 4, 10;
// Today redesign §4.4.4, §5.4):
// - Only the person's own message moves the page; streaming output and queued messages never
//   auto-scroll unless the reader explicitly tapped "回到底部" while streaming is active.
// - Opening from Today lands at the latest question (`onOpenAtQuestion`); opening from the menu
//   lands at the latest message (`initialPinned: true`).
// - Preserves the reader's reading position through viewport resizes (window/keyboard/composer),
//   font-size changes, and approval card collapses until the reader drags.
// - Hands control back immediately on user drag so programmatic scrolling never fights the reader.

export interface ScrollMetrics {
  y: number;
  contentHeight: number;
  viewportHeight: number;
}

export interface ScrollDirective {
  scrollTo?: { y: number; animated: boolean; toEnd?: boolean };
  showScrollBtn: boolean;
}

export type ContentGrowthKind = 'initial' | 'streaming' | 'queued' | 'message';

export interface ChatScrollOptions {
  /** Whether the view starts pinned to the latest content at the bottom. Default: true. */
  initialPinned?: boolean;
  /** Keep pinned to bottom as streaming output grows until the user manually scrolls up. Default: false. */
  followPinnedStreaming?: boolean;
  /** Distance from bottom (px) still considered "at the end". Default: 80. */
  atEndThreshold?: number;
  /** Distance from bottom (px) before showing the jump-to-bottom button. Default: 80. */
  showButtonThreshold?: number;
  /** Grace period (ms) after programmatic scrolls so mid-layout scroll events don't unpin. */
  programmaticGraceMs?: number;
}

export interface ChatScrollController {
  isPinned(): boolean;
  isDragging(): boolean;
  isFollowingStreaming(): boolean;
  showScrollBtn(): boolean;
  getAnchorY(): number | undefined;
  onScrollBeginDrag(): void;
  onScroll(metrics: ScrollMetrics, now: number): ScrollDirective;
  onScrollSettle(metrics: ScrollMetrics): ScrollDirective;
  onViewportLayout(nextHeight: number, now: number): ScrollDirective;
  onContentSizeChange(
    nextContentHeight: number,
    now: number,
    kind?: ContentGrowthKind,
  ): ScrollDirective;
  onContentPrepend(nextContentHeight: number, nextScrollY: number, now: number): ScrollDirective;
  onOpenAtQuestion(questionY: number, now: number): ScrollDirective;
  onResetToBottom(now: number): ScrollDirective;
  onFontSizeChange(nextAnchorY: number, now: number): ScrollDirective;
  onCardCollapse(lostHeight: number, now: number): ScrollDirective;
  onQueuedMessage(): ScrollDirective;
  onKeyboardShow(now: number): ScrollDirective;
  onSend(now: number, targetY?: number): ScrollDirective;
  onJumpToBottom(now: number, streamingActive?: boolean): ScrollDirective;
  onJumpToOffset(y: number, now: number): ScrollDirective;
}

export function distanceFromBottom(
  contentHeight: number,
  scrollY: number,
  viewportHeight: number,
): number {
  if (contentHeight <= 0 || viewportHeight <= 0) return 0;
  return Math.max(0, contentHeight - (scrollY + viewportHeight));
}

export function maxScrollOffset(contentHeight: number, viewportHeight: number): number {
  if (contentHeight <= 0 || viewportHeight <= 0) return 0;
  return Math.max(0, contentHeight - viewportHeight);
}

export function createChatScrollController(options: ChatScrollOptions = {}): ChatScrollController {
  const followPinnedStreaming = options.followPinnedStreaming ?? false;
  const atEndThreshold = options.atEndThreshold ?? 80;
  const showButtonThreshold = options.showButtonThreshold ?? 80;
  const programmaticGraceMs = options.programmaticGraceMs ?? 350;

  let pinnedToBottom = options.initialPinned ?? true;
  let initialLandingPending = options.initialPinned ?? true;
  let followStreaming = false;
  let anchorY: number | undefined;
  let scrollY = 0;
  let contentHeight = 0;
  let viewportHeight = 0;
  let layoutHeight = 0;
  let userDragging = false;
  let programmaticUntil = 0;
  let showBtn = false;

  const computeShowBtn = (y: number, ch: number, vh: number): boolean => {
    return distanceFromBottom(ch, y, vh) > showButtonThreshold;
  };

  return {
    isPinned: () => pinnedToBottom,
    isDragging: () => userDragging,
    isFollowingStreaming: () => followStreaming,
    showScrollBtn: () => showBtn,
    getAnchorY: () => anchorY,

    onScrollBeginDrag() {
      userDragging = true;
      anchorY = undefined;
      initialLandingPending = false;
      followStreaming = false;
      programmaticUntil = 0;
    },

    onScroll(metrics, now) {
      const prevY = scrollY;
      const prevViewportHeight = viewportHeight;
      const { y, contentHeight: ch, viewportHeight: vh } = metrics;
      const clampedY = Math.max(0, y);

      if (clampedY < prevY - 1 && (userDragging || now >= programmaticUntil)) {
        followStreaming = false;
        pinnedToBottom = false;
      }

      const shrunkWhilePinned =
        pinnedToBottom &&
        !userDragging &&
        anchorY === undefined &&
        prevViewportHeight > 0 &&
        vh < prevViewportHeight - 1;

      scrollY = clampedY;
      if (ch > 0) contentHeight = ch;
      if (vh > 0) viewportHeight = vh;

      if (shrunkWhilePinned) {
        const target = maxScrollOffset(contentHeight, viewportHeight);
        scrollY = target;
        programmaticUntil = now + programmaticGraceMs;
        showBtn = false;
        return {
          scrollTo: { y: target, animated: false, toEnd: true },
          showScrollBtn: false,
        };
      }

      if (!userDragging && now < programmaticUntil) {
        showBtn = computeShowBtn(scrollY, contentHeight, viewportHeight);
        return { showScrollBtn: showBtn };
      }

      const dist = distanceFromBottom(contentHeight, scrollY, viewportHeight);
      pinnedToBottom = dist <= atEndThreshold;
      showBtn = computeShowBtn(scrollY, contentHeight, viewportHeight);
      return { showScrollBtn: showBtn };
    },

    onScrollSettle(metrics) {
      userDragging = false;
      const { y, contentHeight: ch, viewportHeight: vh } = metrics;
      scrollY = Math.max(0, y);
      if (ch > 0) contentHeight = ch;
      if (vh > 0) viewportHeight = vh;
      const dist = distanceFromBottom(contentHeight, scrollY, viewportHeight);
      pinnedToBottom = dist <= atEndThreshold;
      showBtn = computeShowBtn(scrollY, contentHeight, viewportHeight);
      return { showScrollBtn: showBtn };
    },

    onOpenAtQuestion(questionY, now) {
      initialLandingPending = false;
      followStreaming = false;
      pinnedToBottom = false;
      userDragging = false;
      const target = Math.max(0, questionY - 24);
      anchorY = target;
      scrollY = target;
      programmaticUntil = now + programmaticGraceMs;
      showBtn = computeShowBtn(target, contentHeight, viewportHeight);
      return {
        scrollTo: { y: target, animated: false },
        showScrollBtn: showBtn,
      };
    },

    onResetToBottom(now) {
      initialLandingPending = true;
      anchorY = undefined;
      followStreaming = false;
      pinnedToBottom = true;
      userDragging = false;
      programmaticUntil = now + programmaticGraceMs;
      showBtn = false;
      const target = maxScrollOffset(contentHeight, viewportHeight);
      scrollY = target;
      if (contentHeight <= 0 || viewportHeight <= 0) {
        return { showScrollBtn: false };
      }
      return {
        scrollTo: { y: target, animated: false, toEnd: true },
        showScrollBtn: false,
      };
    },

    onFontSizeChange(nextAnchorY, now) {
      const clamped = Math.min(
        maxScrollOffset(contentHeight, viewportHeight) || nextAnchorY,
        Math.max(0, nextAnchorY),
      );
      if (anchorY !== undefined) anchorY = clamped;
      scrollY = clamped;
      programmaticUntil = now + programmaticGraceMs;
      const dist = distanceFromBottom(contentHeight, clamped, viewportHeight);
      pinnedToBottom = dist <= atEndThreshold;
      showBtn = computeShowBtn(clamped, contentHeight, viewportHeight);
      return {
        scrollTo: { y: clamped, animated: false },
        showScrollBtn: showBtn,
      };
    },

    onCardCollapse(lostHeight, now) {
      if (lostHeight <= 0) {
        showBtn = computeShowBtn(scrollY, contentHeight, viewportHeight);
        return { showScrollBtn: showBtn };
      }
      // Keep the reader's top position unchanged; caller pads bottom by lostHeight so content
      // near the end never jumps downward.
      programmaticUntil = now + programmaticGraceMs;
      showBtn = computeShowBtn(scrollY, contentHeight, viewportHeight);
      return {
        scrollTo: { y: scrollY, animated: false },
        showScrollBtn: showBtn,
      };
    },

    onQueuedMessage() {
      // Queued messages never move the conversation (Today redesign §4.4.4).
      showBtn = computeShowBtn(scrollY, contentHeight, viewportHeight);
      return { showScrollBtn: showBtn };
    },

    onViewportLayout(nextHeight, now) {
      if (!Number.isFinite(nextHeight) || nextHeight <= 0) {
        return { showScrollBtn: showBtn };
      }
      const prevHeight = layoutHeight;
      layoutHeight = nextHeight;
      viewportHeight = nextHeight;

      // Until the reader drags, an explicit question/send anchor stays put through viewport shifts.
      if (anchorY !== undefined) {
        const target = Math.max(0, anchorY);
        scrollY = target;
        programmaticUntil = now + programmaticGraceMs;
        showBtn = computeShowBtn(target, contentHeight, nextHeight);
        return {
          scrollTo: { y: target, animated: false },
          showScrollBtn: showBtn,
        };
      }

      if (prevHeight <= 0) {
        if (initialLandingPending && pinnedToBottom && contentHeight > nextHeight) {
          const target = maxScrollOffset(contentHeight, nextHeight);
          scrollY = target;
          programmaticUntil = now + programmaticGraceMs;
          showBtn = false;
          return {
            scrollTo: { y: target, animated: false, toEnd: true },
            showScrollBtn: false,
          };
        }
        showBtn = computeShowBtn(scrollY, contentHeight, nextHeight);
        return { showScrollBtn: showBtn };
      }

      const delta = prevHeight - nextHeight;
      if (Math.abs(delta) < 1) {
        showBtn = computeShowBtn(scrollY, contentHeight, nextHeight);
        return { showScrollBtn: showBtn };
      }

      if (pinnedToBottom && (initialLandingPending || followStreaming || followPinnedStreaming)) {
        const target = maxScrollOffset(contentHeight, nextHeight);
        scrollY = target;
        programmaticUntil = now + programmaticGraceMs;
        showBtn = false;
        return {
          scrollTo: { y: target, animated: false, toEnd: true },
          showScrollBtn: false,
        };
      }

      // Preserve the reader's visual place when viewport height changes (e.g. soft keyboard opens
      // or closes, or composer grows to multiple lines).
      const maxY = maxScrollOffset(contentHeight, nextHeight);
      const nextY = Math.min(maxY, Math.max(0, scrollY + delta));
      scrollY = nextY;
      const dist = distanceFromBottom(contentHeight, nextY, nextHeight);
      pinnedToBottom = dist <= atEndThreshold;
      showBtn = computeShowBtn(nextY, contentHeight, nextHeight);
      programmaticUntil = now + programmaticGraceMs;
      return {
        scrollTo: { y: nextY, animated: false },
        showScrollBtn: showBtn,
      };
    },

    onContentSizeChange(nextContentHeight, now, kind: ContentGrowthKind = 'streaming') {
      if (!Number.isFinite(nextContentHeight) || nextContentHeight < 0) {
        return { showScrollBtn: showBtn };
      }
      contentHeight = nextContentHeight;

      // An anchored message may not have had enough below it to reach the top yet: finish the move
      // as its reply grows, then stay put.
      if (anchorY !== undefined && !userDragging) {
        const target = Math.min(anchorY, maxScrollOffset(contentHeight, viewportHeight));
        if (target > scrollY + 1) {
          scrollY = target;
          programmaticUntil = now + programmaticGraceMs;
          showBtn = computeShowBtn(target, contentHeight, viewportHeight);
          return { scrollTo: { y: target, animated: false }, showScrollBtn: showBtn };
        }
      }

      if (kind === 'queued') {
        const dist = distanceFromBottom(contentHeight, scrollY, viewportHeight);
        pinnedToBottom = dist <= atEndThreshold;
        showBtn = computeShowBtn(scrollY, contentHeight, viewportHeight);
        return { showScrollBtn: showBtn };
      }

      if (kind === 'streaming') {
        const shouldFollow =
          (followStreaming || (followPinnedStreaming && pinnedToBottom)) &&
          !userDragging &&
          anchorY === undefined;
        if (shouldFollow) {
          const dist = distanceFromBottom(contentHeight, scrollY, viewportHeight);
          if (dist <= 1) {
            showBtn = false;
            return { showScrollBtn: false };
          }
          const target = maxScrollOffset(contentHeight, viewportHeight);
          scrollY = target;
          programmaticUntil = now + programmaticGraceMs;
          showBtn = false;
          return {
            scrollTo: { y: target, animated: false, toEnd: true },
            showScrollBtn: false,
          };
        }
        const dist = distanceFromBottom(contentHeight, scrollY, viewportHeight);
        pinnedToBottom = dist <= atEndThreshold;
        showBtn = computeShowBtn(scrollY, contentHeight, viewportHeight);
        return { showScrollBtn: showBtn };
      }

      if (pinnedToBottom && !userDragging && anchorY === undefined) {
        const wasInitial = initialLandingPending;
        initialLandingPending = false;
        const dist = distanceFromBottom(contentHeight, scrollY, viewportHeight);
        if (!wasInitial && dist <= 1) {
          showBtn = false;
          return { showScrollBtn: false };
        }
        const target = maxScrollOffset(contentHeight, viewportHeight);
        scrollY = target;
        programmaticUntil = now + programmaticGraceMs;
        showBtn = false;
        return {
          scrollTo: { y: target, animated: false, toEnd: true },
          showScrollBtn: false,
        };
      }

      showBtn = computeShowBtn(scrollY, contentHeight, viewportHeight);
      return { showScrollBtn: showBtn };
    },

    onContentPrepend(nextContentHeight, nextScrollY, now) {
      if (!Number.isFinite(nextContentHeight) || nextContentHeight < 0) {
        return { showScrollBtn: showBtn };
      }
      contentHeight = nextContentHeight;
      const maxY = maxScrollOffset(contentHeight, viewportHeight);
      const target = Math.min(maxY, Math.max(0, nextScrollY));
      scrollY = target;
      const dist = distanceFromBottom(contentHeight, target, viewportHeight);
      pinnedToBottom = dist <= atEndThreshold;
      programmaticUntil = now + programmaticGraceMs;
      showBtn = computeShowBtn(target, contentHeight, viewportHeight);
      return {
        scrollTo: { y: target, animated: false },
        showScrollBtn: showBtn,
      };
    },

    onKeyboardShow(now) {
      if (userDragging) {
        return { showScrollBtn: showBtn };
      }
      if (anchorY !== undefined) {
        programmaticUntil = now + programmaticGraceMs;
        showBtn = computeShowBtn(anchorY, contentHeight, viewportHeight);
        return {
          scrollTo: { y: anchorY, animated: false },
          showScrollBtn: showBtn,
        };
      }
      if (!pinnedToBottom) {
        return { showScrollBtn: showBtn };
      }
      const target = maxScrollOffset(contentHeight, viewportHeight);
      scrollY = target;
      programmaticUntil = now + programmaticGraceMs;
      showBtn = false;
      return {
        scrollTo: { y: target, animated: false, toEnd: true },
        showScrollBtn: false,
      };
    },

    onSend(now, targetY) {
      initialLandingPending = false;
      userDragging = false;
      followStreaming = false;
      programmaticUntil = now + programmaticGraceMs;
      if (targetY !== undefined) {
        const target = Math.max(0, targetY - 24);
        anchorY = target;
        scrollY = Math.min(target, maxScrollOffset(contentHeight, viewportHeight));
        pinnedToBottom =
          distanceFromBottom(contentHeight, target, viewportHeight) <= atEndThreshold;
        showBtn = computeShowBtn(target, contentHeight, viewportHeight);
        return {
          scrollTo: { y: target, animated: false },
          showScrollBtn: showBtn,
        };
      }
      anchorY = undefined;
      pinnedToBottom = true;
      showBtn = false;
      const target = maxScrollOffset(contentHeight, viewportHeight);
      scrollY = target;
      return {
        scrollTo: { y: target, animated: false, toEnd: true },
        showScrollBtn: false,
      };
    },

    onJumpToBottom(now, streamingActive = false) {
      initialLandingPending = false;
      anchorY = undefined;
      pinnedToBottom = true;
      followStreaming = streamingActive;
      userDragging = false;
      programmaticUntil = now + programmaticGraceMs;
      showBtn = false;
      const target = maxScrollOffset(contentHeight, viewportHeight);
      scrollY = target;
      return {
        scrollTo: { y: target, animated: true, toEnd: true },
        showScrollBtn: false,
      };
    },

    onJumpToOffset(y, now) {
      initialLandingPending = false;
      anchorY = undefined;
      followStreaming = false;
      userDragging = false;
      const maxY = maxScrollOffset(contentHeight, viewportHeight);
      const target = Math.min(maxY, Math.max(0, y));
      scrollY = target;
      const dist = distanceFromBottom(contentHeight, target, viewportHeight);
      pinnedToBottom = dist <= atEndThreshold;
      programmaticUntil = now + programmaticGraceMs;
      showBtn = computeShowBtn(target, contentHeight, viewportHeight);
      return {
        scrollTo: { y: target, animated: true },
        showScrollBtn: showBtn,
      };
    },
  };
}
