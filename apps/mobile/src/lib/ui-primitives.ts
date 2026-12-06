// Pure Quiet Ink mobile UI primitives: token resolvers for Button, Chip, Switch,
// SegmentedControl, RowLink, and the pointer-settle guard (DESIGN 4, 5, 7, 8, 10, 14).
// Kept free of React Native runtime imports so node --test verifies light and dark tokens directly.
import type { theme as tokensTheme } from '@quokka/tokens';

export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger' | 'link' | 'chip';

export type ControlSurface = 'page' | 'grouped';

export type MobileColorPalette = (typeof tokensTheme.color)['light' | 'dark'];

export interface MobileTokenSource {
  readonly color: MobileColorPalette;
  readonly space: typeof tokensTheme.space;
  readonly radius: typeof tokensTheme.radius;
  readonly size: typeof tokensTheme.size;
}

export interface ButtonTokenSpec {
  backgroundColor: string;
  color: string;
  borderColor: string;
  borderWidth: number;
  borderRadius: number;
  minHeight: number;
  paddingHorizontal: number;
  paddingVertical: number;
  accessibilityRole: 'button' | 'link';
}

/** Resolve exact Quiet Ink token values for every mobile button kind (full radius on phone). */
export function buttonTokens(
  t: MobileTokenSource,
  variant: ButtonVariant = 'secondary',
): ButtonTokenSpec {
  const base = {
    borderRadius: t.radius.full,
    minHeight: t.size.touch,
    paddingHorizontal: t.space['4'],
    paddingVertical: t.space['2'],
    accessibilityRole: 'button' as const,
  };
  switch (variant) {
    case 'primary':
      return {
        ...base,
        backgroundColor: t.color.accent,
        color: t.color['accent.on'],
        borderColor: 'transparent',
        borderWidth: 0,
      };
    case 'secondary':
      return {
        ...base,
        backgroundColor: t.color['surface.card'],
        color: t.color['text.primary'],
        borderColor: t.color.line,
        borderWidth: 1,
      };
    case 'ghost':
      return {
        ...base,
        backgroundColor: 'transparent',
        color: t.color['text.secondary'],
        borderColor: 'transparent',
        borderWidth: 0,
      };
    case 'danger':
      return {
        ...base,
        backgroundColor: t.color['surface.card'],
        color: t.color['status.failed'],
        borderColor: t.color['status.failed'],
        borderWidth: 1,
      };
    case 'link':
      return {
        ...base,
        backgroundColor: 'transparent',
        color: t.color.accent,
        borderColor: 'transparent',
        borderWidth: 0,
        paddingHorizontal: 0,
        paddingVertical: 0,
        accessibilityRole: 'link',
      };
    case 'chip':
      return {
        ...base,
        backgroundColor: t.color['surface.card'],
        color: t.color['text.primary'],
        borderColor: 'transparent',
        borderWidth: 0,
      };
  }
}

export function chipTokens(
  t: MobileTokenSource,
  surface: ControlSurface = 'grouped',
): ButtonTokenSpec {
  const base = buttonTokens(t, 'chip');
  return surface === 'page' ? { ...base, backgroundColor: t.color['surface.sunken'] } : base;
}

export interface SwitchTokenSpec {
  trackColor: { false: string; true: string };
  thumbColor: { false: string; true: string };
  ios_backgroundColor: string;
  trackWidth: number;
  trackHeight: number;
  trackPadding: number;
  thumbSize: number;
  thumbTravel: number;
  minHeight: number;
}

export function switchTokens(t: MobileTokenSource): SwitchTokenSpec {
  return {
    trackColor: { false: t.color.line, true: t.color.accent },
    thumbColor: { false: t.color['text.muted'], true: t.color['surface.card'] },
    ios_backgroundColor: t.color.line,
    trackWidth: t.size.touch,
    trackHeight: 26,
    trackPadding: t.space['1'],
    thumbSize: 20,
    thumbTravel: 18,
    minHeight: t.size.touch,
  };
}

export interface SegmentedOption<T extends string = string> {
  value: T;
  label: string;
  disabled?: boolean;
}

export function segmentedTrackTokens(t: MobileTokenSource, surface: ControlSurface = 'grouped') {
  return {
    backgroundColor: surface === 'grouped' ? t.color.line : t.color['surface.sunken'],
    padding: t.space['1'],
    gap: t.space['1'],
    borderRadius: t.radius.full,
  };
}

export function segmentedOptionTokens(t: MobileTokenSource, selected: boolean) {
  return {
    backgroundColor: selected ? t.color['control.selected'] : 'transparent',
    color: t.color['text.primary'],
    fontWeight: selected ? ('semibold' as const) : ('regular' as const),
    minHeight: t.size.touch,
    paddingHorizontal: t.space['4'],
    borderRadius: t.radius.full,
  };
}

export function rowLinkTokens(t: MobileTokenSource) {
  return {
    minHeight: t.size.touch,
    paddingHorizontal: t.space['4'],
    paddingVertical: t.space['3'],
    gap: t.space['3'],
    pressedBackgroundColor: t.color['surface.sunken'],
    titleColor: t.color['text.primary'],
    descriptionColor: t.color['text.secondary'],
    trailingColor: t.color.accent,
    chevronColor: t.color['text.muted'],
  };
}

/** Clicks within 500ms after the layout under the pointer shifts are ignored (Today plan 4.4.2). */
export const SETTLE_MS = 500;

export interface SettleOptions {
  windowMs?: number;
  now?: () => number;
}

export interface SettleGuard {
  /** Record that the layout under the pointer just moved; taps within windowMs are ignored. */
  moved(): void;
  /** True while taps are currently ignored after a recent layout shift. */
  settling(): boolean;
  /**
   * Wrap a handler so taps within windowMs of moved() are ignored.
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

/** Modal transition: fade instead of slide when reduced motion is enabled (DESIGN 11, 14; #119). */
export function modalAnimationType(reducedMotion: boolean): 'fade' | 'slide' {
  return reducedMotion ? 'fade' : 'slide';
}

/** Disable animated scrolling when reduced motion is enabled (DESIGN 14; #119). */
export function shouldAnimateScroll(animated: boolean, reducedMotion: boolean): boolean {
  return animated && !reducedMotion;
}

/** Collapse movement animation duration to 0 when reduced motion is enabled (DESIGN 11; #119). */
export function motionDuration(durationMs: number, reducedMotion: boolean): number {
  return reducedMotion ? 0 : durationMs;
}

/**
 * Bottom padding for fixed thumb-zone bars and sheets (DESIGN 7): keeps visual clearance above
 * system navigation bars and home indicators instead of collapsing to 0px under
 * `Math.max(insets.bottom, min)` on Android edge-to-edge and iOS.
 */
export function bottomBarPadding(bottomInset: number, extra = 12, min = 16): number {
  return Math.max(bottomInset + extra, min);
}
