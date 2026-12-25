// Quiet Ink theme bridge (DESIGN 5, 6, 7, 8, 16): every color, size, radius, motion and overlay
// shadow in apps/mobile comes from @quokka/tokens through this module.
import { theme } from '@quokka/tokens';
import { Platform, useColorScheme, type TextStyle, type ViewStyle } from 'react-native';
import type { FontSizePreference } from '../lib/appearance-codec.ts';
import { useAppearance } from '../state/appearance.tsx';

export type ColorMode = 'light' | 'dark';
export type TextLevel = keyof typeof theme.text;
export type FontWeight = keyof typeof theme.weight;

export type TextScaleMap = Record<TextLevel, { readonly size: number; readonly leading: number }>;

export interface MobileTheme {
  mode: ColorMode;
  fontSize: FontSizePreference;
  color: (typeof theme.color)[ColorMode];
  font: typeof theme.font;
  text: TextScaleMap;
  weight: typeof theme.weight;
  space: typeof theme.space;
  radius: typeof theme.radius;
  motion: typeof theme.motion;
  easing: typeof theme.easing;
  size: typeof theme.size;
  overlayShadow: ViewStyle;
}

function textForScale(fontSize: FontSizePreference): TextScaleMap {
  const sizes = theme.textScale[fontSize];
  return {
    caption: { size: sizes.caption, leading: theme.text.caption.leading },
    secondary: { size: sizes.secondary, leading: theme.text.secondary.leading },
    body: { size: sizes.body, leading: theme.text.body.leading },
    reading: { size: sizes.reading, leading: theme.text.reading.leading },
    heading: { size: sizes.heading, leading: theme.text.heading.leading },
    title: { size: sizes.title, leading: theme.text.title.leading },
    display: { size: sizes.display, leading: theme.text.display.leading },
  };
}

export function getTheme(mode: ColorMode, fontSize: FontSizePreference = 'standard'): MobileTheme {
  return {
    mode,
    fontSize,
    color: theme.color[mode],
    font: theme.font,
    text: textForScale(fontSize),
    weight: theme.weight,
    space: theme.space,
    radius: theme.radius,
    motion: theme.motion,
    easing: theme.easing,
    size: theme.size,
    overlayShadow: theme.shadow.overlay[mode],
  };
}

export function useTheme(): MobileTheme {
  const scheme = useColorScheme();
  const { appearance } = useAppearance();
  const mode: ColorMode =
    appearance.theme === 'system' ? (scheme === 'dark' ? 'dark' : 'light') : appearance.theme;
  return getTheme(mode, appearance.fontSize);
}

/** Resolve token fontWeight; Android CJK system faces often collapse 600 to 400 unless 700 is used. */
export function resolveFontWeight(t: MobileTheme, weight: FontWeight): TextStyle['fontWeight'] {
  if (Platform.OS === 'android' && weight === 'semibold') return '700';
  return String(t.weight[weight]) as TextStyle['fontWeight'];
}

const ANDROID_TEXT_TRIM: TextStyle | undefined =
  Platform.OS === 'android' ? { includeFontPadding: false } : undefined;

/** Typography helper ensuring Chinese line-height >= 1.6 and token weights (DESIGN 6). */
export function textStyle(
  t: MobileTheme,
  level: TextLevel = 'body',
  weight: FontWeight = 'regular',
): TextStyle {
  const spec = t.text[level];
  return {
    fontSize: spec.size,
    lineHeight: Math.round(spec.size * spec.leading),
    fontWeight: resolveFontWeight(t, weight),
    ...ANDROID_TEXT_TRIM,
  };
}

/** Body prose style aligned to the token 1.6 Chinese line-height across all text scales (DESIGN 6). */
export function proseStyle(t: MobileTheme, weight: FontWeight = 'regular'): TextStyle {
  return textStyle(t, 'body', weight);
}

/** Monospace style for code, paths and commands using native platform fallback (DESIGN 6). */
export function monoStyle(t: MobileTheme, level: TextLevel = 'secondary'): TextStyle {
  return {
    ...textStyle(t, level, 'regular'),
    fontFamily: Platform.select({
      ios: 'Menlo',
      android: 'monospace',
      default: t.font.mono,
    }),
  };
}

/**
 * Inline monospace style for Markdown codespans (DESIGN 6): keeps token fontSize and native
 * monospace face without overriding the enclosing paragraph's generous reading lineHeight.
 */
export function inlineMonoStyle(t: MobileTheme, level: TextLevel = 'secondary'): TextStyle {
  return {
    fontSize: t.text[level].size,
    fontWeight: resolveFontWeight(t, 'regular'),
    ...ANDROID_TEXT_TRIM,
    fontFamily: Platform.select({
      ios: 'Menlo',
      android: 'monospace',
      default: t.font.mono,
    }),
  };
}
