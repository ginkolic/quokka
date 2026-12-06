// Pure Quiet Ink web UI primitives: button token classes, segmented-control keyboard navigation,
// switch classes, and the pointer-settle guard (DESIGN 4, 5, 7, 8, 10, 14).
// Kept JSX-free so both components and node --test suites import the exact same logic.

export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger' | 'link' | 'chip';

export type ControlSurface = 'page' | 'grouped';

/** Grows a text link's touch area to at least 44px without changing its look (DESIGN 7). */
export const touchAreaClass =
  "relative after:absolute after:-inset-x-1 after:-inset-y-3.5 after:content-['']";

const BASE_BUTTON_CORE =
  'inline-flex min-h-11 shrink-0 items-center justify-center gap-2 px-4 text-secondary font-medium transition-[color,background-color,border-color,opacity,scale,transform] active:scale-[0.98] disabled:opacity-60 disabled:active:scale-100 motion-reduce:transition-colors motion-reduce:active:scale-100';

const BASE_BUTTON = `${BASE_BUTTON_CORE} rounded-button`;

const BUTTON_VARIANTS: Record<ButtonVariant, string> = {
  primary: `${BASE_BUTTON} bg-accent text-accent-on hover:opacity-90`,
  secondary: `${BASE_BUTTON} border border-line bg-surface-card text-text-primary hover:bg-surface-sunken`,
  ghost: `${BASE_BUTTON} text-text-secondary hover:bg-surface-sunken hover:text-text-primary`,
  danger: `${BASE_BUTTON} border border-status-failed bg-surface-card text-status-failed hover:bg-surface-sunken`,
  link: `inline-flex shrink-0 items-center justify-center gap-1 rounded-button text-secondary font-medium text-accent transition-opacity hover:opacity-80 disabled:opacity-60 ${touchAreaClass}`,
  chip: `${BASE_BUTTON_CORE} py-2 rounded-full bg-surface-sunken text-text-primary hover:bg-line`,
};

export function buttonClass(variant: ButtonVariant = 'secondary', extra?: string): string {
  return extra ? `${BUTTON_VARIANTS[variant]} ${extra}` : BUTTON_VARIANTS[variant];
}

export function chipClass(surface: ControlSurface = 'page', extra?: string): string {
  const base =
    surface === 'grouped'
      ? `${BASE_BUTTON_CORE} py-2 rounded-full bg-surface-card text-text-primary hover:bg-surface-sunken`
      : BUTTON_VARIANTS.chip;
  return extra ? `${base} ${extra}` : base;
}

/** 44x26 track (padding 4) with a 44x44 touch hit area; accent when on, line when off (DESIGN 7, 10). */
export const switchTrackClass =
  "relative inline-flex h-[26px] w-11 shrink-0 cursor-pointer items-center rounded-full bg-line p-1 transition-colors data-checked:bg-accent data-disabled:cursor-not-allowed data-disabled:opacity-60 after:absolute after:-inset-y-[9px] after:inset-x-0 after:content-['']";

/** 20x20 thumb: text.muted when off, surface.card and shifted +18px when on. */
export const switchThumbClass =
  'pointer-events-none block size-5 rounded-full bg-text-muted transition-[transform,background-color] duration-[var(--qk-motion-small)] ease-standard data-checked:translate-x-[18px] data-checked:bg-surface-card motion-reduce:transition-none';

export function segmentedTrackClass(surface: ControlSurface = 'page', extra?: string): string {
  const trackBg = surface === 'grouped' ? 'bg-line' : 'bg-surface-sunken';
  const base = `inline-flex max-w-full self-start items-center gap-1 overflow-x-auto pa-no-scrollbar rounded-button p-1 ${trackBg}`;
  return extra ? `${base} ${extra}` : base;
}

export function segmentedOptionClass(selected: boolean): string {
  return (
    'inline-flex min-h-11 shrink-0 cursor-pointer items-center justify-center rounded-row px-4 text-secondary text-text-primary transition-[color,background-color] disabled:cursor-not-allowed disabled:opacity-60 ' +
    (selected
      ? 'bg-control-selected font-semibold'
      : 'bg-transparent font-regular hover:opacity-80')
  );
}

export interface SegmentedOption<T extends string = string> {
  value: T;
  label: string;
  disabled?: boolean;
}

/** Index of the option that receives tabIndex=0 in a roving-tabindex radiogroup. */
export function resolveSegmentedTabIndex<T extends string>(
  options: readonly SegmentedOption<T>[],
  value: T,
  groupDisabled = false,
): number {
  if (groupDisabled) return -1;
  const selectedIdx = options.findIndex((option) => option.value === value && !option.disabled);
  if (selectedIdx >= 0) return selectedIdx;
  return options.findIndex((option) => !option.disabled);
}

/** Next enabled option index for radiogroup arrow / Home / End keys, or undefined if unhandled. */
export function nextSegmentedIndex<T extends string>(
  options: readonly SegmentedOption<T>[],
  currentIndex: number,
  key: string,
): number | undefined {
  const len = options.length;
  if (len === 0) return undefined;

  const findFrom = (start: number, step: 1 | -1): number | undefined => {
    for (let i = 0; i < len; i++) {
      const idx = (((start + step * i) % len) + len) % len;
      if (!options[idx]?.disabled) return idx;
    }
    return undefined;
  };

  switch (key) {
    case 'ArrowRight':
    case 'ArrowDown':
      return findFrom(currentIndex + 1, 1);
    case 'ArrowLeft':
    case 'ArrowUp':
      return findFrom(currentIndex - 1, -1);
    case 'Home':
      return findFrom(0, 1);
    case 'End':
      return findFrom(len - 1, -1);
    default:
      return undefined;
  }
}

export interface SegmentedKeyEvent {
  key: string;
  preventDefault(): void;
}

/**
 * Radiogroup keyboard handler for SegmentedControl: moves focus and selection on arrow, Home,
 * and End keys while skipping disabled options. Returns true when the key was handled.
 */
export function handleSegmentedKeyDown<T extends string>(params: {
  options: readonly SegmentedOption<T>[];
  currentIndex: number;
  value: T;
  disabled?: boolean;
  event: SegmentedKeyEvent;
  focusOption: (index: number) => void;
  onChange: (value: T) => void;
}): boolean {
  if (params.disabled) return false;
  const nextIndex = nextSegmentedIndex(params.options, params.currentIndex, params.event.key);
  if (nextIndex === undefined) return false;
  params.event.preventDefault();
  const next = params.options[nextIndex];
  if (!next) return false;
  params.focusOption(nextIndex);
  if (next.value !== params.value) params.onChange(next.value);
  return true;
}

/** Clicks within 500ms after the layout under the pointer shifts are ignored (Today plan 4.4.2). */
export const SETTLE_MS = 500;

export interface SettleOptions {
  windowMs?: number;
  now?: () => number;
}

export interface SettleGuard {
  /** Record that the layout under the pointer just moved; clicks within windowMs are ignored. */
  moved(): void;
  /** True while clicks are currently ignored after a recent layout shift. */
  settling(): boolean;
  /**
   * Wrap an event handler so clicks within windowMs of moved() are ignored.
   * Pass `{ moves: true }` when the handler itself moves the layout under the pointer.
   */
  guard<Args extends unknown[]>(
    handler: ((...args: Args) => void) | undefined,
    options?: { moves?: boolean },
  ): (...args: Args) => void;
}

export function createSettleGuard(options: SettleOptions = {}): SettleGuard {
  const windowMs = options.windowMs ?? SETTLE_MS;
  const now = options.now ?? Date.now;
  let movedAt = -Infinity;

  const moved = () => {
    movedAt = now();
  };

  const settling = () => now() - movedAt < windowMs;

  const guard = <Args extends unknown[]>(
    handler: ((...args: Args) => void) | undefined,
    guardOptions?: { moves?: boolean },
  ) => {
    return (...args: Args) => {
      if (settling()) return;
      if (guardOptions?.moves) moved();
      handler?.(...args);
    };
  };

  return { moved, settling, guard };
}
