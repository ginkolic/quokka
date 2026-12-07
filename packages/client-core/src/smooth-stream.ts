// Adaptive client-side text smoothing for streaming assistant replies: decouples uneven SSE chunk
// arrival from visual cadence (60/120Hz on web, 30Hz on mobile) without ever lagging far behind
// fast models or splitting surrogate pairs and short Markdown delimiters.

export interface SmoothStreamState {
  /** Currently revealed prefix of `target`. */
  displayed: string;
  /** Full text received from the server so far. */
  target: string;
  /** Fractional character budget carried across high-refresh frames. */
  carry: number;
}

export interface SmoothStreamOptions {
  /** True while the assistant is still actively streaming; false accelerates settle-out. */
  streaming: boolean;
  /** When true, jump immediately to `target` without buffering (DESIGN 11). */
  reducedMotion?: boolean;
  /** Base characters revealed per 16.67ms frame while streaming (default ~80 chars/s). */
  baseCharsPerFrame?: number;
  /** Fraction of remaining backlog drained per 16.67ms frame while streaming. */
  catchupRatio?: number;
  /** Fraction of remaining backlog drained per 16.67ms frame while settling after stream ends. */
  settleRatio?: number;
}

const FRAME_MS = 1000 / 60;
const MIN_DT_MS = 4;
const MAX_DT_MS = 50;
const DEFAULT_BASE_CHARS = 1.35;
const DEFAULT_CATCHUP_RATIO = 0.14;
const DEFAULT_SETTLE_RATIO = 0.45;
const DEFAULT_SETTLE_MIN_CHARS = 8;

const MARKDOWN_DELIMS = new Set(['*', '_', '~', '`', '#']);

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function isAsciiWordChar(code: number): boolean {
  return (
    (code >= 0x30 && code <= 0x39) ||
    (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x61 && code <= 0x7a)
  );
}

/** Longest common prefix length between two strings, never splitting a UTF-16 surrogate pair. */
function commonPrefixLength(a: string, b: string): number {
  const limit = Math.min(a.length, b.length);
  let i = 0;
  while (i < limit && a.charCodeAt(i) === b.charCodeAt(i)) i++;
  if (i > 0 && i < limit && isHighSurrogate(a.charCodeAt(i - 1))) {
    i--;
  }
  return i;
}

/**
 * Snap a proposed reveal index to a safe visual boundary:
 * - Never split a UTF-16 surrogate pair (emoji / astral symbols).
 * - Never leave half of a short Markdown delimiter run (`**`, `~~`, ```` ``` ````) exposed.
 * - Finish very short ASCII word tails (<= 3 chars) cleanly so English words don't flicker.
 */
export function snapStreamBoundary(text: string, proposedEnd: number): number {
  const len = text.length;
  let end = Math.max(0, Math.min(proposedEnd, len));
  if (end === 0 || end >= len) return end;

  // 1. Keep UTF-16 surrogate pairs intact.
  if (isHighSurrogate(text.charCodeAt(end - 1)) && isLowSurrogate(text.charCodeAt(end))) {
    end++;
    if (end >= len) return len;
  }

  // 2. Keep short runs of repeated Markdown syntax markers together (e.g. **, __, ~~, ```, ###).
  const prevChar = text[end - 1]!;
  if (MARKDOWN_DELIMS.has(prevChar) && text[end] === prevChar) {
    let extra = 0;
    while (end < len && text[end] === prevChar && extra < 3) {
      end++;
      extra++;
    }
    if (end >= len) return len;
  }

  // 3. Keep `](` together so inline link delimiters stay paired for remend.
  if (text[end - 1] === ']' && text[end] === '(') {
    end++;
    if (end >= len) return len;
  }

  // 4. Finish short remaining ASCII word tails (<= 3 chars) so Latin words land cleanly.
  if (isAsciiWordChar(text.charCodeAt(end - 1)) && isAsciiWordChar(text.charCodeAt(end))) {
    let scan = end;
    while (scan < len && scan - end <= 3 && isAsciiWordChar(text.charCodeAt(scan))) {
      scan++;
    }
    if (scan - end <= 3 && (scan >= len || !isAsciiWordChar(text.charCodeAt(scan)))) {
      end = scan;
    }
  }

  return end;
}

/** Create an initial smooth stream state. */
export function createSmoothStreamState(initialTarget = '', revealed = false): SmoothStreamState {
  return {
    displayed: revealed ? initialTarget : '',
    target: initialTarget,
    carry: 0,
  };
}

/**
 * Update the target text without discarding already-revealed prefix content.
 * Under reduced motion or when cleared, snaps immediately to `nextTarget`.
 */
export function syncSmoothStreamTarget(
  state: SmoothStreamState,
  nextTarget: string,
  reducedMotion = false,
): SmoothStreamState {
  if (reducedMotion || !nextTarget) {
    if (state.displayed === nextTarget && state.target === nextTarget && state.carry === 0) {
      return state;
    }
    return { displayed: nextTarget, target: nextTarget, carry: 0 };
  }
  if (nextTarget === state.target) return state;
  if (nextTarget.startsWith(state.displayed)) {
    return { displayed: state.displayed, target: nextTarget, carry: state.carry };
  }
  const keep = commonPrefixLength(state.displayed, nextTarget);
  return {
    displayed: keep > 0 ? nextTarget.slice(0, keep) : '',
    target: nextTarget,
    carry: 0,
  };
}

/** Advance revealed text by one animation frame according to elapsed time and current backlog. */
export function stepSmoothStream(
  state: SmoothStreamState,
  dtMs: number,
  options: SmoothStreamOptions,
): SmoothStreamState {
  if (state.displayed === state.target) {
    return state.carry === 0
      ? state
      : { displayed: state.displayed, target: state.target, carry: 0 };
  }
  if (options.reducedMotion) {
    return { displayed: state.target, target: state.target, carry: 0 };
  }

  const backlog = state.target.length - state.displayed.length;
  if (backlog <= 0) {
    return { displayed: state.target, target: state.target, carry: 0 };
  }

  const clampedDt = Math.min(MAX_DT_MS, Math.max(MIN_DT_MS, dtMs));
  const frameScale = clampedDt / FRAME_MS;
  const budget = options.streaming
    ? Math.max(
        options.baseCharsPerFrame ?? DEFAULT_BASE_CHARS,
        backlog * (options.catchupRatio ?? DEFAULT_CATCHUP_RATIO),
      ) *
        frameScale +
      state.carry
    : Math.max(DEFAULT_SETTLE_MIN_CHARS, backlog * (options.settleRatio ?? DEFAULT_SETTLE_RATIO)) *
        frameScale +
      state.carry;

  if (budget < 1) {
    return { displayed: state.displayed, target: state.target, carry: budget };
  }

  const whole = Math.floor(budget);
  const nextCarry = budget - whole;
  const proposed = Math.min(state.target.length, state.displayed.length + whole);
  const nextEnd = snapStreamBoundary(state.target, proposed);
  if (nextEnd >= state.target.length) {
    return { displayed: state.target, target: state.target, carry: 0 };
  }
  return {
    displayed: state.target.slice(0, nextEnd),
    target: state.target,
    carry: nextCarry,
  };
}

/** True when more buffered text remains to be revealed. */
export function hasPendingSmoothText(state: SmoothStreamState): boolean {
  return state.displayed.length < state.target.length;
}
