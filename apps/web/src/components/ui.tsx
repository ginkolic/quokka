// Shared product UI components built on Base UI primitives and our design tokens (DESIGN 1.4, 8,
// 9, 10). Screens compose these instead of duplicating button, field, overlay, or alert styles.
import { AlertDialog } from '@base-ui/react/alert-dialog';
import { Checkbox } from '@base-ui/react/checkbox';
import { Dialog } from '@base-ui/react/dialog';
import { Select } from '@base-ui/react/select';
import { Switch as BaseSwitch } from '@base-ui/react/switch';
import type { ModelChoice } from '@quokka/protocol';
import { t } from '@quokka/strings';
import {
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowsClockwise,
  CaretDown,
  CaretLeft,
  CaretRight,
  Check,
  Copy,
  DownloadSimple,
  FileText,
  ImageBroken,
  WifiSlash,
  X,
} from '@phosphor-icons/react';
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type CSSProperties,
  type MouseEventHandler,
  type ReactNode,
  type RefObject,
} from 'react';
import { formatAttachmentSize } from '../lib/image.ts';
import {
  navigateBack,
  pathMatchesPlace,
  PATHS,
  PLACE_LABEL_KEYS,
  type PagePlace,
} from '../lib/router.ts';
import { RichText } from './rich-text.tsx';
import {
  buttonClass,
  chipClass,
  createSettleGuard,
  handleSegmentedKeyDown,
  resolveSegmentedTabIndex,
  segmentedOptionClass,
  segmentedTrackClass,
  SETTLE_MS,
  switchThumbClass,
  switchTrackClass,
  touchAreaClass,
  type ButtonVariant,
  type ControlSurface,
  type SegmentedOption,
  type SettleGuard,
  type SettleOptions,
} from '../lib/ui-primitives.ts';

export {
  buttonClass,
  chipClass,
  createSettleGuard,
  SETTLE_MS,
  touchAreaClass,
  type ButtonVariant,
  type ControlSurface,
  type SegmentedOption,
  type SettleGuard,
  type SettleOptions,
};

type WorkingRingSize = 'xs' | 'sm' | 'md' | 'lg';

function workingRingSizeClass(size: WorkingRingSize): string {
  switch (size) {
    case 'xs':
      return 'size-2 border-[1.5px]';
    case 'sm':
      return 'size-3 border-2';
    case 'md':
      return 'size-4 border-2';
    case 'lg':
      return 'size-6 border-2';
  }
}

const WORKING_RING_TONES = {
  accent: 'border-accent',
  current: 'border-current',
  needsYou: 'border-status-needs-you',
  muted: 'border-text-muted',
} as const;

/** Quiet Ink looping mark for work in progress (DESIGN 11). */
export function WorkingRing({
  size = 'sm',
  tone = 'accent',
  slow = false,
  className,
}: {
  size?: WorkingRingSize;
  tone?: keyof typeof WORKING_RING_TONES;
  slow?: boolean;
  className?: string;
}) {
  return (
    <span
      aria-hidden
      className={
        `${slow ? 'qk-working-ring-slow' : 'qk-working-ring'} inline-block shrink-0 rounded-full ${workingRingSizeClass(size)} ${WORKING_RING_TONES[tone]}` +
        (className ? ` ${className}` : '')
      }
    />
  );
}

/** Calm pulsing caret shown at the end of live streaming replies (DESIGN 4, 11). */
export function StreamingCaret({ className }: { className?: string }) {
  return (
    <span
      aria-hidden
      className={
        'qk-caret-pulse inline-block h-4.5 w-0.5 rounded-full bg-accent' +
        (className ? ` ${className}` : '')
      }
    />
  );
}

/** Indeterminate horizontal progress track using transform only (DESIGN 11). */
export function IndeterminateProgressBar({
  label,
  className,
}: {
  label?: string | undefined;
  className?: string | undefined;
}) {
  return (
    <div
      role="progressbar"
      aria-label={label}
      className={
        'h-1.5 w-full overflow-hidden rounded-full bg-surface-sunken' +
        (className ? ` ${className}` : '')
      }
    >
      <div className="qk-indeterminate-bar h-full w-2/5 rounded-full bg-accent" />
    </div>
  );
}

/** Delays showing a busy indicator so fast local/LAN calls never flicker (DESIGN 4, 11). */
export function useDelayedBusy(busy: boolean, delayMs = 250): boolean {
  const [shown, setShown] = useState(() => busy && delayMs <= 0);
  useEffect(() => {
    if (!busy) {
      setShown(false);
      return;
    }
    if (delayMs <= 0) {
      setShown(true);
      return;
    }
    const timer = setTimeout(() => setShown(true), delayMs);
    return () => clearTimeout(timer);
  }, [busy, delayMs]);
  return busy && shown;
}

/** Live elapsed seconds counter that stays quiet until a live step exceeds `thresholdSec` (DESIGN 4, 11). */
export function LiveElapsed({
  since,
  thresholdSec = 3,
  prefix = '',
  className = 'shrink-0 font-mono text-text-muted tabular-nums',
}: {
  since: string | number | undefined;
  thresholdSec?: number;
  prefix?: string;
  className?: string;
}) {
  const startMs =
    typeof since === 'number' ? since : typeof since === 'string' ? Date.parse(since) : Number.NaN;
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!Number.isFinite(startMs)) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [startMs]);

  if (!Number.isFinite(startMs)) return null;
  const seconds = Math.max(0, Math.floor((now - startMs) / 1000));
  if (seconds < thresholdSec) return null;
  const formatted =
    seconds < 60
      ? `${seconds}s`
      : `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, '0')}s`;
  return (
    <span className={className}>
      {prefix}
      {formatted}
    </span>
  );
}

export function Button({
  variant = 'secondary',
  loading = false,
  loadingLabel,
  disabled,
  children,
  className,
  type = 'button',
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: ButtonVariant;
  loading?: boolean;
  loadingLabel?: ReactNode;
}) {
  return (
    <button
      type={type}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      className={buttonClass(variant, className)}
      {...props}
    >
      {loading ? (
        <>
          <WorkingRing size="sm" tone="current" />
          <span className="inline-flex items-center gap-2">
            {loadingLabel !== undefined ? loadingLabel : children}
          </span>
        </>
      ) : (
        children
      )}
    </button>
  );
}

export interface ChipProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'type'> {
  type?: 'button' | 'submit' | 'reset';
  /** Surface behind the chip: desktop pages/cards use sunken fill; grouped surfaces use card fill. */
  surface?: ControlSurface;
  loading?: boolean;
  loadingLabel?: ReactNode;
}

/** Soft pill button for suggested row actions and first-day examples (DESIGN 10). */
export function Chip({
  surface = 'page',
  loading = false,
  loadingLabel,
  disabled,
  children,
  className,
  type = 'button',
  ...props
}: ChipProps) {
  return (
    <button
      type={type}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      className={chipClass(surface, className)}
      {...props}
    >
      {loading ? (
        <>
          <WorkingRing size="sm" tone="current" />
          <span className="inline-flex items-center gap-1.5">
            {loadingLabel !== undefined ? loadingLabel : children}
          </span>
        </>
      ) : (
        children
      )}
    </button>
  );
}

export type SwitchProps = {
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  disabled?: boolean;
  id?: string;
  name?: string;
  className?: string;
  'aria-describedby'?: string;
} & (
  | { 'aria-labelledby': string; 'aria-label'?: string }
  | { 'aria-label': string; 'aria-labelledby'?: string }
);

/**
 * Immediate-effect preference switch (DESIGN 10). Built on Base UI Switch with role="switch",
 * 44x26 track (padding 4), 20px thumb (text.muted off, surface.card and +18px on), accent/line
 * track, and a 44x44 touch hit area.
 */
export function Switch({
  checked,
  onCheckedChange,
  disabled = false,
  id,
  name,
  className,
  'aria-label': ariaLabel,
  'aria-labelledby': ariaLabelledBy,
  'aria-describedby': ariaDescribedBy,
}: SwitchProps) {
  return (
    <BaseSwitch.Root
      id={id}
      name={name}
      checked={checked}
      disabled={disabled}
      onCheckedChange={(next) => onCheckedChange(next)}
      aria-label={ariaLabel}
      aria-labelledby={ariaLabelledBy}
      aria-describedby={ariaDescribedBy}
      className={className ? `${switchTrackClass} ${className}` : switchTrackClass}
    >
      <BaseSwitch.Thumb className={switchThumbClass} />
    </BaseSwitch.Root>
  );
}

export type SegmentedControlProps<T extends string = string> = {
  options: readonly SegmentedOption<T>[];
  value: T;
  onChange: (value: T) => void;
  /** Track sits one step darker than its surface: surface.sunken on page, line on grouped. */
  surface?: ControlSurface;
  disabled?: boolean;
  className?: string;
} & (
  | { 'aria-label': string; 'aria-labelledby'?: string }
  | { 'aria-labelledby': string; 'aria-label'?: string }
);

/**
 * Exclusive filter or view selector with WAI-ARIA radiogroup semantics and arrow-key navigation
 * (DESIGN 10, 14).
 */
const RIGHT_EDGE_FADE_STYLE: CSSProperties = {
  maskImage: 'linear-gradient(to right, currentColor calc(100% - 28px), transparent)',
  WebkitMaskImage: 'linear-gradient(to right, currentColor calc(100% - 28px), transparent)',
};

/**
 * Observe whether a horizontally scrollable container has more content to the right, returning
 * an `onScroll` handler and an optional right-edge alpha fade mask style (DESIGN 5, 8).
 */
export function useHorizontalOverflow(
  ref: RefObject<HTMLElement | null>,
  dep?: unknown,
): { hasRightOverflow: boolean; checkOverflow: () => void; style: CSSProperties | undefined } {
  const [hasRightOverflow, setHasRightOverflow] = useState(false);

  const checkOverflow = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    const next = el.scrollWidth - el.clientWidth - el.scrollLeft > 4;
    setHasRightOverflow((prev) => (prev === next ? prev : next));
  }, [ref]);

  useEffect(() => {
    checkOverflow();
    const el = ref.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(checkOverflow);
    ro.observe(el);
    return () => ro.disconnect();
  }, [checkOverflow, ref, dep]);

  return {
    hasRightOverflow,
    checkOverflow,
    style: hasRightOverflow ? RIGHT_EDGE_FADE_STYLE : undefined,
  };
}

export function SegmentedControl<T extends string = string>({
  options,
  value,
  onChange,
  surface = 'page',
  disabled = false,
  className,
  'aria-label': ariaLabel,
  'aria-labelledby': ariaLabelledBy,
}: SegmentedControlProps<T>) {
  const optionRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const trackRef = useRef<HTMLDivElement>(null);
  const { checkOverflow, style: overflowFadeStyle } = useHorizontalOverflow(trackRef, options);
  const tabIndexTarget = resolveSegmentedTabIndex(options, value, disabled);

  return (
    <div
      ref={trackRef}
      role="radiogroup"
      aria-label={ariaLabel}
      aria-labelledby={ariaLabelledBy}
      aria-disabled={disabled || undefined}
      onScroll={checkOverflow}
      style={overflowFadeStyle}
      className={segmentedTrackClass(surface, className)}
    >
      {options.map((option, index) => {
        const selected = option.value === value;
        const optionDisabled = disabled || Boolean(option.disabled);
        return (
          <button
            key={option.value}
            ref={(el) => {
              optionRefs.current[index] = el;
            }}
            type="button"
            role="radio"
            aria-checked={selected}
            disabled={optionDisabled}
            tabIndex={index === tabIndexTarget ? 0 : -1}
            onClick={() => {
              if (!optionDisabled && !selected) onChange(option.value);
            }}
            onKeyDown={(event) => {
              handleSegmentedKeyDown({
                options,
                currentIndex: index,
                value,
                disabled,
                event,
                focusOption: (nextIndex) => optionRefs.current[nextIndex]?.focus(),
                onChange,
              });
            }}
            className={segmentedOptionClass(selected)}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}

export interface RowLinkProps {
  title: ReactNode;
  description?: ReactNode;
  leading?: ReactNode;
  /** Trailing chevron by default; pass a string for an accent action label, ReactNode, or null to hide. */
  trailing?: ReactNode;
  href?: string;
  onClick?: MouseEventHandler<HTMLElement>;
  disabled?: boolean;
  className?: string;
  'aria-label'?: string;
}

/** Full-width clickable row (>= 44px tall) for navigation lists and drill-in entries (DESIGN 7, 10). */
export function RowLink({
  title,
  description,
  leading,
  trailing,
  href,
  onClick,
  disabled = false,
  className,
  'aria-label': ariaLabel,
}: RowLinkProps) {
  const rowClass =
    'flex min-h-11 w-full cursor-pointer items-center gap-3 px-4 py-3 text-left transition-colors hover:bg-surface-sunken focus-visible:-outline-offset-2 disabled:cursor-not-allowed disabled:opacity-60' +
    (className ? ` ${className}` : '');

  const trailingNode =
    trailing === undefined ? (
      <CaretRight aria-hidden size={16} className="shrink-0 text-text-muted" />
    ) : typeof trailing === 'string' ? (
      <span className="shrink-0 text-secondary font-medium text-accent">{trailing}</span>
    ) : (
      trailing
    );

  const content = (
    <>
      {leading && <span className="flex shrink-0 items-center justify-center">{leading}</span>}
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="font-semibold [overflow-wrap:anywhere] text-text-primary">{title}</span>
        {description && (
          <span className="line-clamp-2 text-secondary [overflow-wrap:anywhere] text-text-secondary">
            {description}
          </span>
        )}
      </span>
      {trailingNode}
    </>
  );

  if (href !== undefined && !disabled) {
    return (
      <a href={href} onClick={onClick} aria-label={ariaLabel} className={rowClass}>
        {content}
      </a>
    );
  }

  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      aria-label={ariaLabel}
      className={rowClass}
    >
      {content}
    </button>
  );
}

export interface BackLinkProps {
  /** Place this page was opened from; renders nothing when undefined. */
  from?: PagePlace | undefined;
  /** True when `from` came from in-app navigation history so clicking uses history.back(). */
  hasHistory?: boolean;
  onBack?: () => void;
  className?: string;
}

/**
 * Shared origin back link ("‹ <place>", DESIGN 2): shown at the top-left of pages opened from
 * another place and hidden when opened directly from the navigation rail.
 */
export function BackLink({ from, hasHistory = false, onBack, className }: BackLinkProps) {
  if (!from) return null;
  const label = t(PLACE_LABEL_KEYS[from]);
  return (
    <a
      href={PATHS[from]}
      aria-label={t('nav.backTo', { place: label })}
      onClick={(event) => {
        if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
          return;
        event.preventDefault();
        if (onBack) {
          onBack();
        } else {
          navigateBack(from, { matchPrevPath: (prev) => pathMatchesPlace(prev, from) });
        }
      }}
      className={
        '-ml-2 inline-flex min-h-11 min-w-11 items-center gap-1 self-start rounded-row pr-2 pl-1 text-body font-medium text-text-primary transition-colors hover:bg-surface-sunken' +
        (className ? ` ${className}` : '')
      }
    >
      <CaretLeft aria-hidden size={20} className="shrink-0" />
      <span>{label}</span>
    </a>
  );
}

/** Pointer-settle guard: ignores clicks for 500ms after `settle.moved()` is called. */
export function useSettle(options?: SettleOptions): SettleGuard {
  const windowMs = options?.windowMs;
  const now = options?.now;
  const guardRef = useRef<SettleGuard | null>(null);
  const optsRef = useRef({ windowMs, now });
  if (
    guardRef.current === null ||
    optsRef.current.windowMs !== windowMs ||
    optsRef.current.now !== now
  ) {
    optsRef.current = { windowMs, now };
    guardRef.current = createSettleGuard({
      ...(windowMs === undefined ? {} : { windowMs }),
      ...(now === undefined ? {} : { now }),
    });
  }
  return guardRef.current;
}

export const cardClass = 'rounded-card border border-line bg-surface-card';

/**
 * A line that explains a name or a state under it. Muted so the eye reads names and values first
 * (DESIGN 1.5: name it, don't explain it).
 */
export const noteClass = 'text-secondary break-words text-text-muted';

export const fieldClass =
  'min-h-11 w-full min-w-0 rounded-button border border-line bg-surface-card px-3 text-text-primary placeholder:text-text-muted focus:-outline-offset-2 disabled:opacity-60';

export const backdropClass =
  'fixed inset-0 z-40 bg-overlay-scrim transition-opacity duration-[var(--qk-motion-small)] data-[starting-style]:opacity-0 data-[ending-style]:opacity-0';

export const dialogPopupMotionClass =
  'transition-[scale,transform,opacity] duration-[var(--qk-motion-panel)] ease-standard data-[starting-style]:scale-[0.98] data-[starting-style]:opacity-0 data-[ending-style]:scale-[0.98] data-[ending-style]:opacity-0 motion-reduce:transition-opacity motion-reduce:data-[starting-style]:scale-100 motion-reduce:data-[ending-style]:scale-100';

export const popoverPopupMotionClass =
  'origin-[var(--transform-origin)] transition-[scale,transform,opacity] duration-[var(--qk-motion-small)] ease-standard data-[starting-style]:scale-[0.97] data-[starting-style]:opacity-0 data-[ending-style]:scale-[0.97] data-[ending-style]:opacity-0 motion-reduce:transition-opacity motion-reduce:data-[starting-style]:scale-100 motion-reduce:data-[ending-style]:scale-100';

export const menuPopupClass = `z-30 min-w-44 rounded-card border border-line bg-surface-card p-1 text-text-primary shadow-overlay ${popoverPopupMotionClass}`;

export const menuItemClass =
  'flex min-h-11 cursor-default items-center gap-3 rounded-row px-3 text-secondary outline-none data-highlighted:bg-surface-sunken';

/** Copy button with crisp Copy -> Check confirmation feedback (DESIGN 11, 14). */
export function CopyButton({
  text,
  label,
  copiedLabel,
  variant = 'inline',
  iconSize = 16,
  iconOnly = false,
  className,
}: {
  text: string | (() => string);
  label: string;
  copiedLabel: string;
  variant?: 'inline' | 'button';
  iconSize?: number;
  iconOnly?: boolean;
  className?: string;
}) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  const handleCopy = () => {
    const value = typeof text === 'function' ? text() : text;
    if (!value) return;
    void navigator.clipboard?.writeText(value).then(() => {
      setCopied(true);
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => setCopied(false), 1800);
    });
  };

  const baseClass =
    variant === 'button'
      ? buttonClass('secondary', className)
      : iconOnly
        ? `inline-flex shrink-0 cursor-pointer items-center justify-center rounded-row text-text-muted transition-[color,background-color,scale,transform] active:scale-[0.97] hover:bg-surface-sunken hover:text-text-primary motion-reduce:transition-colors motion-reduce:active:scale-100 ${className ?? ''}`
        : `inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-mark text-caption text-text-muted transition-[color,background-color,scale,transform] active:scale-[0.97] hover:text-text-primary motion-reduce:transition-colors motion-reduce:active:scale-100 ${className ?? ''}`;

  const currentLabel = copied ? copiedLabel : label;

  return (
    <>
      <button
        type="button"
        onClick={handleCopy}
        data-copied={copied || undefined}
        aria-label={currentLabel}
        {...(iconOnly ? { title: currentLabel } : {})}
        className={baseClass}
      >
        {copied ? (
          <Check
            key="check"
            aria-hidden
            size={iconSize}
            className="qk-pop shrink-0 text-status-done"
          />
        ) : (
          <Copy key="copy" aria-hidden size={iconSize} className="shrink-0" />
        )}
        {!iconOnly && (
          <span className={copied ? 'text-status-done' : undefined}>{currentLabel}</span>
        )}
      </button>
      {iconOnly && (
        <span role="status" className="sr-only">
          {copied ? copiedLabel : ''}
        </span>
      )}
    </>
  );
}

/** Error feedback consistent across every screen, with a single brief shake on failure (DESIGN 11, 12, 13). */
export function Alert({ message }: { message: string | undefined }) {
  if (!message) return null;
  return (
    <p
      key={message}
      role="alert"
      className="qk-shake min-w-0 max-h-40 overflow-y-auto text-secondary [overflow-wrap:anywhere] text-status-failed"
    >
      {message}
    </p>
  );
}

/** Reconnecting banner shared by all main screens (DESIGN 11, 13). */
export function OfflineBanner({ message }: { message: string }) {
  return (
    <p
      role="status"
      aria-live="polite"
      className="flex items-start gap-2 rounded-card bg-surface-sunken px-4 py-3 text-secondary text-text-secondary"
    >
      <WifiSlash aria-hidden size={16} className="mt-1 shrink-0" />
      <span className="min-w-0 flex-1">{message}</span>
      <WorkingRing size="xs" tone="needsYou" className="mt-1.5" />
    </p>
  );
}

/** Evenly spaced metadata items separated by a quiet middle dot. */
export function MetaLine({
  items,
  className = 'text-caption text-text-muted',
}: {
  items: (ReactNode | false | null | undefined)[];
  className?: string;
}) {
  const visible = items.filter((item): item is ReactNode => Boolean(item));
  if (visible.length === 0) return null;
  return (
    // Each item carries the dot before it, and the dot of the first item on every line is clipped,
    // so a line never starts or ends with one.
    <span className={`inline-flex max-w-full overflow-x-clip ${className}`}>
      <span className="-ml-5 flex min-w-0 flex-wrap items-center gap-y-0.5">
        {visible.map((item, i) => (
          <span key={i} className="relative min-w-0 pl-5 [overflow-wrap:anywhere]">
            <span aria-hidden className="absolute top-1/2 left-2 -translate-y-1/2 text-text-muted">
              ·
            </span>
            {item}
          </span>
        ))}
      </span>
    </span>
  );
}

export interface SelectOption {
  value: string;
  label: string;
}

/** Base UI Select styled to Quiet Ink tokens (DESIGN 10). */
export function SelectField({
  id,
  value,
  onValueChange,
  options,
  disabled = false,
  ariaLabel,
  ariaLabelledBy,
  ariaDescribedBy,
  mono = false,
  className,
}: {
  id?: string;
  value: string;
  onValueChange: (value: string) => void;
  options: SelectOption[];
  disabled?: boolean;
  ariaLabel?: string;
  ariaLabelledBy?: string;
  ariaDescribedBy?: string;
  mono?: boolean;
  className?: string;
}) {
  const selected = options.find((o) => o.value === value);
  return (
    <Select.Root
      value={value}
      disabled={disabled}
      onValueChange={(next) => {
        if (next !== null) onValueChange(next);
      }}
    >
      <Select.Trigger
        id={id}
        aria-label={ariaLabel}
        aria-labelledby={ariaLabelledBy}
        aria-describedby={ariaDescribedBy}
        className={
          'inline-flex min-h-11 items-center justify-between gap-2 rounded-button border border-line bg-surface-card px-3 text-left text-text-primary transition-colors hover:bg-surface-sunken focus-visible:border-accent disabled:opacity-60 ' +
          (mono ? 'font-mono tabular-nums ' : '') +
          (className ?? 'w-full')
        }
      >
        <Select.Value className="min-w-0 truncate">{selected?.label ?? value}</Select.Value>
        <Select.Icon className="shrink-0 text-text-muted">
          <CaretDown aria-hidden size={16} />
        </Select.Icon>
      </Select.Trigger>
      <Select.Portal>
        <Select.Positioner
          sideOffset={4}
          align="start"
          alignItemWithTrigger={false}
          className="z-40"
        >
          <Select.Popup
            className={`max-h-64 min-w-[var(--anchor-width)] max-w-[calc(100vw-24px)] overflow-y-auto rounded-card border border-line bg-surface-card p-1 text-text-primary shadow-overlay ${popoverPopupMotionClass}`}
          >
            <Select.List>
              {options.map((option) => (
                <Select.Item
                  key={option.value}
                  value={option.value}
                  className={
                    'flex min-h-11 cursor-default items-center justify-between gap-3 rounded-row px-3 text-secondary outline-none data-highlighted:bg-surface-sunken ' +
                    (mono ? 'font-mono tabular-nums' : '')
                  }
                >
                  <Select.ItemText className="min-w-0 truncate">{option.label}</Select.ItemText>
                  <Select.ItemIndicator className="shrink-0 text-accent">
                    <Check aria-hidden size={16} />
                  </Select.ItemIndicator>
                </Select.Item>
              ))}
            </Select.List>
          </Select.Popup>
        </Select.Positioner>
      </Select.Portal>
    </Select.Root>
  );
}

/**
 * Searchable model picker that still allows typing any custom model ID (e.g. a newly released
 * model not yet in the provider list).
 */
export function ModelCombobox({
  id,
  value,
  onChange,
  choices,
  required = false,
  placeholder,
}: {
  id: string;
  value: string;
  onChange: (value: string) => void;
  choices: { id: string; name: string; vision?: boolean }[];
  required?: boolean;
  placeholder?: string;
}) {
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const listId = useId();
  const rootRef = useRef<HTMLDivElement>(null);

  const filtered = useMemo(() => {
    const q = value.trim().toLowerCase();
    if (!q) return choices.slice(0, 40);
    return choices
      .filter((c) => c.id.toLowerCase().includes(q) || c.name.toLowerCase().includes(q))
      .slice(0, 40);
  }, [choices, value]);

  const pick = (next: string) => {
    onChange(next);
    setOpen(false);
  };

  return (
    <div
      ref={rootRef}
      className="relative min-w-0"
      onBlur={(event) => {
        if (!rootRef.current?.contains(event.relatedTarget as Node | null)) setOpen(false);
      }}
    >
      <div className="relative flex items-center">
        <input
          id={id}
          role="combobox"
          aria-expanded={open}
          aria-controls={listId}
          aria-autocomplete="list"
          required={required}
          value={value}
          placeholder={placeholder}
          spellCheck={false}
          autoCapitalize="off"
          autoComplete="off"
          onFocus={() => {
            if (choices.length > 0) setOpen(true);
          }}
          onChange={(event) => {
            onChange(event.target.value);
            setActive(0);
            if (choices.length > 0) setOpen(true);
          }}
          onKeyDown={(event) => {
            if (!open && event.key === 'ArrowDown' && choices.length > 0) {
              event.preventDefault();
              setOpen(true);
              setActive(0);
              return;
            }
            if (!open) return;
            if (event.key === 'ArrowDown') {
              event.preventDefault();
              setActive((i) => Math.min(filtered.length - 1, i + 1));
            } else if (event.key === 'ArrowUp') {
              event.preventDefault();
              setActive((i) => Math.max(0, i - 1));
            } else if (event.key === 'Enter' && filtered[active]) {
              event.preventDefault();
              pick(filtered[active].id);
            } else if (event.key === 'Escape') {
              event.preventDefault();
              event.stopPropagation();
              setOpen(false);
            }
          }}
          className={`${fieldClass} pr-10 font-mono text-secondary`}
        />
        {choices.length > 0 && (
          <button
            type="button"
            tabIndex={-1}
            aria-label={t('a11y.toggleModelList')}
            title={t('a11y.toggleModelList')}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => setOpen((o) => !o)}
            className="absolute right-0 flex size-11 items-center justify-center rounded-button text-text-muted hover:text-text-primary"
          >
            <CaretDown
              aria-hidden
              size={16}
              className={
                open
                  ? 'rotate-180 transition-transform motion-reduce:transition-none'
                  : 'transition-transform motion-reduce:transition-none'
              }
            />
          </button>
        )}
      </div>
      {open && choices.length > 0 && (
        <ul
          id={listId}
          role="listbox"
          className="absolute top-full right-0 left-0 z-30 mt-1 max-h-64 overflow-y-auto rounded-card border border-line bg-surface-card p-1 shadow-overlay"
        >
          {filtered.length === 0 ? (
            <li className="px-3 py-2 text-caption text-text-muted">
              {t('settings.assistant.modelEmpty')}
            </li>
          ) : (
            filtered.map((choice, idx) => {
              const selected = choice.id === value.trim();
              const highlighted = idx === active;
              return (
                <li
                  key={choice.id}
                  role="option"
                  aria-selected={selected}
                  onMouseDown={(event) => {
                    event.preventDefault();
                    pick(choice.id);
                  }}
                  onMouseEnter={() => setActive(idx)}
                  className={
                    'flex min-h-11 cursor-default items-center justify-between gap-2 rounded-row px-3 py-2 ' +
                    (highlighted ? 'bg-surface-sunken' : '')
                  }
                >
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="truncate font-mono text-secondary text-text-primary">
                      {choice.id}
                    </span>
                    {choice.name && choice.name !== choice.id && (
                      <span className="truncate text-caption text-text-muted">{choice.name}</span>
                    )}
                  </span>
                  {choice.vision && (
                    <span className="shrink-0 rounded-mark bg-surface-sunken px-2 py-0.5 text-caption text-text-muted">
                      {t('settings.assistant.visionTag')}
                    </span>
                  )}
                  {selected && <Check aria-hidden size={16} className="shrink-0 text-accent" />}
                </li>
              );
            })
          )}
        </ul>
      )}
    </div>
  );
}

/** Base UI Checkbox styled to Quiet Ink tokens, always inside a 44px touch target. */
export function CheckboxField({
  id,
  checked,
  onCheckedChange,
  disabled = false,
  children,
  alignTop = false,
}: {
  id?: string;
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  disabled?: boolean;
  children: ReactNode;
  alignTop?: boolean;
}) {
  return (
    <label
      htmlFor={id}
      className={
        'flex min-h-11 cursor-pointer gap-3 ' +
        (alignTop ? 'items-start' : 'items-center') +
        (disabled ? ' opacity-60' : '')
      }
    >
      <Checkbox.Root
        id={id}
        checked={checked}
        disabled={disabled}
        onCheckedChange={onCheckedChange}
        className={
          'flex size-5 shrink-0 items-center justify-center rounded-mark border border-line bg-surface-card transition-colors data-checked:border-accent data-checked:bg-accent data-checked:text-accent-on ' +
          (alignTop ? 'mt-0.5' : '')
        }
      >
        <Checkbox.Indicator className="flex items-center justify-center">
          <Check aria-hidden size={16} />
        </Checkbox.Indicator>
      </Checkbox.Root>
      {children}
    </label>
  );
}

/** Token-styled radio visual indicator paired with a visually hidden native radio input. */
/**
 * A quiet word mark for a step or audit entry that named a path outside the task's workspace
 * (#205): a word, not a color (DESIGN 5), with a fuller name for screen readers.
 */
export function OutsideWorkspaceTag() {
  return (
    <span
      title={t('task.outsideWorkspaceLabel')}
      className="shrink-0 rounded-mark bg-surface-sunken px-2 py-0.5 text-caption whitespace-nowrap text-text-muted"
    >
      <span aria-hidden>{t('task.outsideWorkspace')}</span>
      <span className="sr-only">{t('task.outsideWorkspaceLabel')}</span>
    </span>
  );
}

export function RadioMark({ checked }: { checked: boolean }) {
  return (
    <span
      aria-hidden
      className={
        'mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full border transition-colors ' +
        (checked ? 'border-accent bg-surface-card' : 'border-line bg-surface-card')
      }
    >
      {checked && <span className="size-2.5 rounded-full bg-accent" />}
    </span>
  );
}

const HOURS: SelectOption[] = Array.from({ length: 24 }, (_, h) => {
  const s = String(h).padStart(2, '0');
  return { value: s, label: s };
});

const BASE_MINUTES = Array.from({ length: 12 }, (_, i) => String(i * 5).padStart(2, '0'));

/** 24-hour HH:MM picker built on Base UI Select so it never falls back to 12-hour AM/PM. */
export function TimePicker24({
  value,
  onChange,
  disabled = false,
}: {
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
}) {
  const [rawH = '09', rawM = '00'] = value.split(':');
  const hour = rawH.padStart(2, '0');
  const minute = rawM.padStart(2, '0');
  const minuteOptions = useMemo<SelectOption[]>(() => {
    const list = BASE_MINUTES.includes(minute) ? BASE_MINUTES : [...BASE_MINUTES, minute].sort();
    return list.map((m) => ({ value: m, label: m }));
  }, [minute]);

  return (
    <div className="inline-flex items-center gap-2">
      <SelectField
        value={hour}
        disabled={disabled}
        ariaLabel={t('routines.hour')}
        options={HOURS}
        mono
        className="w-20"
        onValueChange={(nextH) => onChange(`${nextH}:${minute}`)}
      />
      <span aria-hidden className="font-mono text-text-muted">
        :
      </span>
      <SelectField
        value={minute}
        disabled={disabled}
        ariaLabel={t('routines.minute')}
        options={minuteOptions}
        mono
        className="w-20"
        onValueChange={(nextM) => onChange(`${hour}:${nextM}`)}
      />
    </div>
  );
}

/** Calm confirmation dialog for destructive or high-impact user actions (DESIGN 8, 10, 14). */
export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  body,
  confirmLabel,
  busyLabel,
  destructive = false,
  busy = false,
  onConfirm,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  body: string;
  confirmLabel: string;
  busyLabel?: string;
  destructive?: boolean;
  busy?: boolean;
  onConfirm: () => void;
}) {
  return (
    <AlertDialog.Root open={open} onOpenChange={onOpenChange}>
      <AlertDialog.Portal>
        <AlertDialog.Backdrop className={backdropClass} />
        <AlertDialog.Popup
          className={`fixed top-1/2 left-1/2 z-50 flex max-h-[85vh] w-[min(calc(100vw-32px),420px)] -translate-x-1/2 -translate-y-1/2 flex-col gap-4 rounded-sheet border border-line bg-surface-card p-6 text-text-primary shadow-overlay ${dialogPopupMotionClass}`}
        >
          <div className="flex min-w-0 flex-col gap-2 overflow-y-auto">
            <AlertDialog.Title className="text-heading font-semibold [overflow-wrap:anywhere]">
              {title}
            </AlertDialog.Title>
            <AlertDialog.Description className="text-secondary [overflow-wrap:anywhere] text-text-secondary">
              {body}
            </AlertDialog.Description>
          </div>
          <div className="flex flex-wrap justify-end gap-2">
            <AlertDialog.Close disabled={busy} className={buttonClass('secondary')}>
              {t('common.cancel')}
            </AlertDialog.Close>
            <Button
              variant={destructive ? 'danger' : 'primary'}
              loading={busy}
              loadingLabel={busyLabel}
              onClick={onConfirm}
            >
              {confirmLabel}
            </Button>
          </div>
        </AlertDialog.Popup>
      </AlertDialog.Portal>
    </AlertDialog.Root>
  );
}

export interface ImagePreviewItem {
  url: string;
  alt?: string | undefined;
  filename?: string | undefined;
}

/** Full-size image preview overlay for conversation and task attachments (DESIGN 8, 10, 14). */
export function ImagePreviewDialog({
  src,
  alt,
  items,
  index,
  onIndexChange,
  onClose,
}: {
  src: string | undefined;
  alt: string;
  items?: readonly ImagePreviewItem[] | undefined;
  index?: number | undefined;
  onIndexChange?: ((nextIndex: number) => void) | undefined;
  onClose: () => void;
}) {
  const [internalIdx, setInternalIdx] = useState(0);
  const [failed, setFailed] = useState(false);
  const [retrySeq, setRetrySeq] = useState(0);

  const list = items && items.length > 0 ? items : src ? [{ url: src, alt }] : [];
  const open = list.length > 0 && src !== undefined;
  const controlled = index !== undefined && onIndexChange !== undefined;
  const rawIdx = controlled ? index : internalIdx;
  const activeIdx = list.length > 0 ? Math.min(Math.max(0, rawIdx), list.length - 1) : 0;
  const active = list[activeIdx];
  const hasMultiple = list.length > 1;

  useEffect(() => {
    if (!controlled && index !== undefined) {
      setInternalIdx(index);
    }
  }, [controlled, index, src]);

  useEffect(() => {
    setFailed(false);
    setRetrySeq(0);
  }, [active?.url]);

  const step = useCallback(
    (delta: -1 | 1) => {
      if (list.length <= 1) return;
      const next = (activeIdx + delta + list.length) % list.length;
      if (controlled) onIndexChange(next);
      else setInternalIdx(next);
    },
    [activeIdx, controlled, list.length, onIndexChange],
  );

  useEffect(() => {
    if (!open || !hasMultiple) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'ArrowLeft') {
        event.preventDefault();
        step(-1);
      } else if (event.key === 'ArrowRight') {
        event.preventDefault();
        step(1);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, hasMultiple, step]);

  const activeAlt = active?.alt || active?.filename || alt;
  const imgSrc =
    active && retrySeq > 0
      ? `${active.url}${active.url.includes('?') ? '&' : '?'}qk_retry=${retrySeq}`
      : active?.url;

  return (
    <Dialog.Root
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose();
      }}
    >
      <Dialog.Portal>
        <Dialog.Backdrop className={backdropClass} />
        <Dialog.Popup
          className={`fixed top-1/2 left-1/2 z-50 flex max-h-[90vh] max-w-[min(calc(100vw-32px),960px)] -translate-x-1/2 -translate-y-1/2 flex-col gap-2 overscroll-contain rounded-sheet border border-line bg-surface-card p-3 text-text-primary shadow-overlay ${dialogPopupMotionClass}`}
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2 pl-2">
              <Dialog.Title className="truncate text-secondary font-medium text-text-secondary">
                {active?.filename || t('assistant.imagePreview')}
              </Dialog.Title>
              {hasMultiple && (
                <span className="shrink-0 text-caption text-text-muted tabular-nums">
                  {t('assistant.imageCounter', { current: activeIdx + 1, total: list.length })}
                </span>
              )}
            </div>
            <div className="flex shrink-0 items-center gap-1">
              {hasMultiple && (
                <>
                  <button
                    type="button"
                    onClick={() => step(-1)}
                    aria-label={t('assistant.imagePrev')}
                    title={t('assistant.imagePrev')}
                    className="flex size-11 shrink-0 cursor-pointer items-center justify-center rounded-button text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary"
                  >
                    <ArrowLeft aria-hidden size={20} />
                  </button>
                  <button
                    type="button"
                    onClick={() => step(1)}
                    aria-label={t('assistant.imageNext')}
                    title={t('assistant.imageNext')}
                    className="flex size-11 shrink-0 cursor-pointer items-center justify-center rounded-button text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary"
                  >
                    <ArrowRight aria-hidden size={20} />
                  </button>
                </>
              )}
              {active?.url && (
                <a
                  href={active.url}
                  download={active.filename ?? true}
                  target="_blank"
                  rel="noreferrer"
                  aria-label={t('assistant.imageDownload')}
                  title={t('assistant.imageDownload')}
                  className="flex size-11 shrink-0 items-center justify-center rounded-button text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary"
                >
                  <DownloadSimple aria-hidden size={20} />
                </a>
              )}
              <Dialog.Close
                aria-label={t('assistant.imageClose')}
                title={t('assistant.imageClose')}
                className="flex size-11 shrink-0 items-center justify-center rounded-button text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary"
              >
                <X aria-hidden size={20} />
              </Dialog.Close>
            </div>
          </div>
          {imgSrc &&
            (failed ? (
              <div className="flex min-h-48 min-w-64 flex-col items-center justify-center gap-3 rounded-card bg-surface-sunken px-6 py-8 text-text-muted">
                <ImageBroken aria-hidden size={24} />
                <span className="text-secondary">{t('assistant.imageLoadFailed')}</span>
                <Button
                  variant="secondary"
                  onClick={() => {
                    setFailed(false);
                    setRetrySeq((n) => n + 1);
                  }}
                >
                  <ArrowsClockwise aria-hidden size={16} />
                  {t('assistant.imageRetry')}
                </Button>
              </div>
            ) : (
              <img
                key={`${active?.url}-${retrySeq}`}
                src={imgSrc}
                alt={activeAlt}
                fetchPriority="high"
                decoding="async"
                referrerPolicy="no-referrer"
                onError={() => setFailed(true)}
                className="max-h-[calc(90vh-88px)] max-w-full rounded-card bg-surface-sunken object-contain"
              />
            ))}
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

export interface AttachmentGalleryItem {
  id?: string | undefined;
  kind: 'image' | 'file';
  url?: string | undefined;
  filename?: string | undefined;
  bytes?: number | undefined;
  width?: number | undefined;
  height?: number | undefined;
  alt?: string | undefined;
}

function AttachmentImageTile({
  item,
  single,
  onPreview,
}: {
  item: AttachmentGalleryItem;
  single: boolean;
  onPreview: () => void;
}) {
  const [failed, setFailed] = useState(false);
  const [retrySeq, setRetrySeq] = useState(0);
  const label = item.alt || item.filename || t('assistant.imageAlt');
  const displayUrl =
    item.url && retrySeq > 0
      ? `${item.url}${item.url.includes('?') ? '&' : '?'}qk_retry=${retrySeq}`
      : item.url;
  const aspectStyle =
    single && item.width && item.height
      ? ({ aspectRatio: `${item.width} / ${item.height}` } as CSSProperties)
      : undefined;

  if (failed || !displayUrl) {
    return (
      <span className="inline-flex min-h-11 items-center gap-2 rounded-card border border-line bg-surface-sunken px-3 py-1.5 text-caption text-text-muted">
        <ImageBroken aria-hidden size={16} className="shrink-0" />
        <span className="max-w-44 truncate">{item.filename ?? t('assistant.imageLoadFailed')}</span>
        {item.url && (
          <button
            type="button"
            onClick={() => {
              setFailed(false);
              setRetrySeq((n) => n + 1);
            }}
            className="inline-flex min-h-8 cursor-pointer items-center gap-1 rounded-mark px-1.5 text-caption font-medium text-text-secondary transition-colors hover:bg-surface-card hover:text-text-primary"
          >
            <ArrowsClockwise aria-hidden size={14} />
            {t('assistant.imageRetry')}
          </button>
        )}
      </span>
    );
  }
  return (
    <button
      type="button"
      onClick={onPreview}
      aria-label={t('assistant.imagePreview')}
      className="cursor-pointer overflow-hidden rounded-card border border-line bg-surface-sunken transition-opacity hover:opacity-90"
    >
      <img
        key={retrySeq}
        src={displayUrl}
        alt={label}
        width={item.width}
        height={item.height}
        style={aspectStyle}
        loading="lazy"
        decoding="async"
        referrerPolicy="no-referrer"
        onError={() => setFailed(true)}
        className={
          single
            ? 'block max-h-72 max-w-full object-contain tablet:max-w-96'
            : 'block size-28 object-cover tablet:size-36'
        }
      />
    </button>
  );
}

/** Shared image and file attachment gallery for Conversation and Task messages (DESIGN 4, 8, 10). */
export function AttachmentGallery({
  attachments,
  onPreview,
  align = 'end',
  ariaLabel,
}: {
  attachments: readonly AttachmentGalleryItem[];
  onPreview: (src: string, items?: readonly ImagePreviewItem[], index?: number) => void;
  align?: 'start' | 'end';
  ariaLabel?: string | undefined;
}) {
  if (attachments.length === 0) return null;
  const images = attachments.filter((a) => a.kind === 'image' && a.url);
  const files = attachments.filter((a) => a.kind === 'file');
  if (images.length === 0 && files.length === 0) return null;
  const single = images.length === 1;
  const alignCol = align === 'start' ? 'items-start' : 'items-end';
  const alignRow = align === 'start' ? 'justify-start' : 'justify-end';
  const previewItems: ImagePreviewItem[] = images.map((img) => ({
    url: img.url!,
    ...(img.alt ? { alt: img.alt } : {}),
    ...(img.filename ? { filename: img.filename } : {}),
  }));

  return (
    <div aria-label={ariaLabel} className={`flex max-w-full flex-col gap-2 ${alignCol}`}>
      {images.length > 0 && (
        <div className={`flex max-w-full flex-wrap gap-2 ${alignRow}`}>
          {images.map((img, i) => (
            <AttachmentImageTile
              key={`${img.id ?? img.url}-${i}`}
              item={img}
              single={single}
              onPreview={() => onPreview(img.url!, previewItems, i)}
            />
          ))}
        </div>
      )}
      {files.length > 0 && (
        <div className={`flex max-w-full flex-wrap gap-2 ${alignRow}`}>
          {files.map((file, i) => {
            const label = file.filename ?? file.id ?? t('assistant.attachFileOnly');
            const content = (
              <>
                <FileText aria-hidden size={16} className="shrink-0 text-text-secondary" />
                <span className="min-w-0 max-w-52 flex-1 truncate font-mono text-caption text-text-primary">
                  {label}
                </span>
                {file.bytes !== undefined && (
                  <span className="shrink-0 text-caption text-text-muted">
                    {formatAttachmentSize(file.bytes)}
                  </span>
                )}
              </>
            );
            return file.url ? (
              <a
                key={`${file.id ?? label}-${i}`}
                href={file.url}
                download={file.filename ?? true}
                className="inline-flex min-h-11 max-w-full items-center gap-2 rounded-row border border-line bg-surface-card px-3 py-1.5 transition-colors hover:bg-surface-sunken"
              >
                {content}
              </a>
            ) : (
              <span
                key={`${file.id ?? label}-${i}`}
                className="inline-flex min-h-11 max-w-full items-center gap-2 rounded-row border border-line bg-surface-card px-3 py-1.5"
              >
                {content}
              </span>
            );
          })}
        </div>
      )}
    </div>
  );
}

const COLLAPSED_MARKDOWN_MASK = 'linear-gradient(to bottom, currentColor 72%, transparent)';

function exceedsTextThreshold(text: string, maxChars: number, maxLines: number): boolean {
  if (text.length > maxChars) return true;
  let lines = 1;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) {
      lines++;
      if (lines > maxLines) return true;
    }
  }
  return false;
}

export interface CollapsibleTextProps {
  text: string;
  maxChars?: number;
  maxLines?: number;
  clampClass?: string;
  className?: string;
  textClassName?: string;
  buttonClassName?: string;
  showMoreLabel?: string;
  showLessLabel?: string;
}

/**
 * Plain-text disclosure for long non-confirm-floor descriptions, summaries, and bubbles (DESIGN 13).
 * Renders normally when short; clamps with a quiet ghost toggle button when exceeding threshold.
 */
export function CollapsibleText({
  text,
  maxChars = 200,
  maxLines = 4,
  clampClass = 'line-clamp-3',
  className,
  textClassName,
  buttonClassName,
  showMoreLabel,
  showLessLabel,
}: CollapsibleTextProps) {
  const [expanded, setExpanded] = useState(false);
  const long = exceedsTextThreshold(text, maxChars, maxLines);

  if (!long) {
    return (
      <p
        className={`min-w-0 max-w-full [overflow-wrap:anywhere]${textClassName ? ` ${textClassName}` : ''}`}
      >
        {text}
      </p>
    );
  }

  return (
    <div className={className ?? 'flex min-w-0 max-w-full flex-col items-start gap-1'}>
      <p
        className={`min-w-0 max-w-full [overflow-wrap:anywhere]${expanded ? '' : ` ${clampClass}`}${textClassName ? ` ${textClassName}` : ''}`}
      >
        {text}
      </p>
      <Button
        type="button"
        variant="ghost"
        aria-expanded={expanded}
        onClick={(event) => {
          event.stopPropagation();
          setExpanded((v) => !v);
        }}
        className={buttonClassName ?? '-ml-3 px-3'}
      >
        {expanded
          ? (showLessLabel ?? t('common.showLess'))
          : (showMoreLabel ?? t('common.showMore'))}
      </Button>
    </div>
  );
}

export interface CollapsibleMarkdownProps {
  children: string;
  collapsible?: boolean;
  maxChars?: number;
  maxLines?: number;
  maxHeightClass?: string;
  reading?: boolean;
  streaming?: boolean;
  showMoreLabel?: string;
  showLessLabel?: string;
  buttonClassName?: string;
}

/**
 * Collapsible RichText wrapper using a deterministic height cap + bottom fade mask (DESIGN 10, 13).
 * Avoids `line-clamp-*` over flex-column `<Streamdown>` containers where CSS line-clamp fails.
 */
export function CollapsibleMarkdown({
  children,
  collapsible,
  maxChars = 280,
  maxLines = 6,
  maxHeightClass = 'max-h-48',
  reading = false,
  streaming = false,
  showMoreLabel,
  showLessLabel,
  buttonClassName,
}: CollapsibleMarkdownProps) {
  const [expanded, setExpanded] = useState(false);
  const canCollapse =
    !streaming && (collapsible ?? exceedsTextThreshold(children, maxChars, maxLines));
  const collapsed = canCollapse && !expanded;

  return (
    <div className="flex min-w-0 max-w-full flex-col items-start gap-1">
      <div
        className={`w-full min-w-0 max-w-full${collapsed ? ` ${maxHeightClass} overflow-hidden` : ''}`}
        style={collapsed ? { maskImage: COLLAPSED_MARKDOWN_MASK } : undefined}
      >
        <RichText reading={reading} streaming={streaming}>
          {children}
        </RichText>
      </div>
      {canCollapse && (
        <Button
          type="button"
          variant="ghost"
          aria-expanded={expanded}
          onClick={(event) => {
            event.stopPropagation();
            setExpanded((v) => !v);
          }}
          className={buttonClassName ?? '-ml-3 px-3'}
        >
          {expanded
            ? (showLessLabel ?? t('common.showLess'))
            : (showMoreLabel ?? t('common.showMore'))}
        </Button>
      )}
    </div>
  );
}

const SCROLL_AWAY_THRESHOLD = 80;

/**
 * Tracks whether a scrollable container is scrolled more than `threshold` px above its bottom,
 * returning `{ away, scrollToBottom }` for surfaces pairing a scrollport with a bottom composer.
 */
export function useScrollAway(
  scrollRef: RefObject<HTMLElement | null>,
  options?: {
    enabled?: boolean;
    threshold?: number;
    resetKey?: string | number;
    contentKey?: unknown;
  },
): { away: boolean; scrollToBottom: () => void } {
  const enabled = options?.enabled ?? true;
  const threshold = options?.threshold ?? SCROLL_AWAY_THRESHOLD;
  const resetKey = options?.resetKey;
  const contentKey = options?.contentKey;
  const [away, setAway] = useState(false);

  const check = useCallback(() => {
    if (!enabled) {
      setAway(false);
      return;
    }
    const el = scrollRef.current;
    if (!el) {
      setAway(false);
      return;
    }
    const dist = el.scrollHeight - el.clientHeight - el.scrollTop;
    setAway(dist > threshold);
  }, [scrollRef, enabled, threshold]);

  useEffect(() => {
    if (!enabled) {
      setAway(false);
      return;
    }
    const el = scrollRef.current;
    if (!el) {
      setAway(false);
      return;
    }
    check();
    el.addEventListener('scroll', check, { passive: true });
    let ro: ResizeObserver | undefined;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(check);
      ro.observe(el);
      if (el.firstElementChild) ro.observe(el.firstElementChild);
    }
    return () => {
      el.removeEventListener('scroll', check);
      ro?.disconnect();
    };
  }, [scrollRef, enabled, resetKey, check]);

  useEffect(() => {
    check();
  }, [contentKey, check]);

  const scrollToBottom = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const reduced =
      typeof window !== 'undefined' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    el.scrollTo({
      top: el.scrollHeight,
      behavior: reduced ? 'auto' : 'smooth',
    });
  }, [scrollRef]);

  return { away, scrollToBottom };
}

/**
 * Floating "scroll to bottom" circular button centered above a composer (DESIGN 8, 9, 10, 14).
 * Render inside a `relative` container around the composer dock so it floats cleanly above the
 * input (and any queued/status rows) without shifting layout or clipping content.
 */
export function ScrollToBottomButton({
  visible,
  onClick,
  floating = true,
  className = '',
}: {
  visible: boolean;
  onClick: () => void;
  floating?: boolean;
  className?: string;
}) {
  if (!visible) return null;
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={t('chat.scroll.toBottom')}
      title={t('chat.scroll.toBottom')}
      className={
        'pointer-events-auto flex size-11 cursor-pointer items-center justify-center rounded-full border border-line bg-surface-card text-text-primary shadow-overlay transition-colors hover:bg-surface-sunken ' +
        (floating ? 'absolute bottom-[calc(100%+12px)] left-1/2 z-20 -translate-x-1/2 ' : '') +
        className
      }
    >
      <ArrowDown aria-hidden size={20} />
    </button>
  );
}
