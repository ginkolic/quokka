// Reusable on-demand scrollbar controller and React hook (DESIGN 1.1, 7, 8, 11, 14).
// Keeps scrollbars hidden at rest, reveals them on pointer enter or scroll via CSS class toggling
// (zero React re-renders per scroll frame), and fades them out after scrolling stops while staying
// visible as long as the pointer remains inside the container.
import { useCallback, useEffect, useRef, type RefObject } from 'react';

export const ON_DEMAND_SCROLLBAR_CLASS = 'qk-scrollbar-on-demand';
export const ON_DEMAND_SCROLLBAR_VISIBLE_CLASS = 'qk-scrollbar-visible';
export const ON_DEMAND_SCROLLBAR_HIDE_DELAY_MS = 1600;
export const ON_DEMAND_SCROLLBAR_THROTTLE_MS = 100;

export interface OnDemandScrollbarElement {
  classList: {
    add: (...tokens: string[]) => void;
    remove: (...tokens: string[]) => void;
  };
  addEventListener: (
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | AddEventListenerOptions,
  ) => void;
  removeEventListener: (
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | EventListenerOptions,
  ) => void;
}

export interface OnDemandScrollbarOptions {
  /** Delay after the last scroll event before hiding when not hovered (default 1600ms). */
  hideDelayMs?: number;
  /** Minimum interval between scroll-activity updates (default 100ms). */
  throttleMs?: number;
}

/**
 * Attach passive, throttled on-demand scrollbar visibility listeners to a scrollable element.
 * Toggles `.qk-scrollbar-visible` directly on the DOM node so scrolling never triggers React
 * re-renders.
 */
export function attachOnDemandScrollbar(
  element: OnDemandScrollbarElement,
  options: OnDemandScrollbarOptions = {},
): () => void {
  const hideDelayMs = options.hideDelayMs ?? ON_DEMAND_SCROLLBAR_HIDE_DELAY_MS;
  const throttleMs = options.throttleMs ?? ON_DEMAND_SCROLLBAR_THROTTLE_MS;

  element.classList.add(ON_DEMAND_SCROLLBAR_CLASS);

  let hovered = false;
  let visible = false;
  let scrollPending = false;
  let hideTimer: ReturnType<typeof setTimeout> | undefined;
  let throttleTimer: ReturnType<typeof setTimeout> | undefined;

  const show = () => {
    if (visible) return;
    visible = true;
    element.classList.add(ON_DEMAND_SCROLLBAR_VISIBLE_CLASS);
  };

  const hide = () => {
    if (!visible) return;
    visible = false;
    element.classList.remove(ON_DEMAND_SCROLLBAR_VISIBLE_CLASS);
  };

  const clearHideTimer = () => {
    if (hideTimer !== undefined) {
      clearTimeout(hideTimer);
      hideTimer = undefined;
    }
  };

  const scheduleHide = () => {
    clearHideTimer();
    hideTimer = setTimeout(() => {
      hideTimer = undefined;
      if (!hovered) hide();
    }, hideDelayMs);
  };

  const handleScrollActivity = () => {
    show();
    scheduleHide();
  };

  const onScroll = () => {
    if (throttleTimer !== undefined) {
      scrollPending = true;
      return;
    }
    handleScrollActivity();
    throttleTimer = setTimeout(() => {
      throttleTimer = undefined;
      if (scrollPending) {
        scrollPending = false;
        handleScrollActivity();
      }
    }, throttleMs);
  };

  const onMouseEnter = () => {
    hovered = true;
    clearHideTimer();
    show();
  };

  const onMouseLeave = () => {
    hovered = false;
    if (hideTimer === undefined) hide();
  };

  element.addEventListener('scroll', onScroll, { passive: true });
  element.addEventListener('mouseenter', onMouseEnter);
  element.addEventListener('mouseleave', onMouseLeave);

  return () => {
    element.removeEventListener('scroll', onScroll);
    element.removeEventListener('mouseenter', onMouseEnter);
    element.removeEventListener('mouseleave', onMouseLeave);
    clearHideTimer();
    if (throttleTimer !== undefined) {
      clearTimeout(throttleTimer);
      throttleTimer = undefined;
    }
    scrollPending = false;
    hovered = false;
    hide();
  };
}

/**
 * Returns a callback ref that attaches on-demand scrollbar behavior whenever the element mounts
 * (including conditional mount/unmount) and optionally keeps an external RefObject in sync.
 */
export function useOnDemandScrollbar<T extends OnDemandScrollbarElement>(
  externalRef?: RefObject<T | null>,
  options?: OnDemandScrollbarOptions,
): (node: T | null) => void {
  const cleanupRef = useRef<(() => void) | undefined>(undefined);
  const hideDelayMs = options?.hideDelayMs;
  const throttleMs = options?.throttleMs;

  useEffect(() => {
    return () => {
      cleanupRef.current?.();
      cleanupRef.current = undefined;
    };
  }, []);

  return useCallback(
    (node: T | null) => {
      if (externalRef) externalRef.current = node;
      cleanupRef.current?.();
      cleanupRef.current = undefined;
      if (node) {
        cleanupRef.current = attachOnDemandScrollbar(node, {
          ...(hideDelayMs !== undefined ? { hideDelayMs } : {}),
          ...(throttleMs !== undefined ? { throttleMs } : {}),
        });
      }
    },
    [externalRef, hideDelayMs, throttleMs],
  );
}
