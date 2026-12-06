// Persists and restores main window geometry safely across launches and monitor changes.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type {
  DesktopAppearance,
  DesktopAppearanceSnapshot,
  FontSizePreference,
  ReadingWidthPreference,
  ThemeSource,
} from './daemon-protocol.ts';

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface WindowState {
  width: number;
  height: number;
  x?: number;
  y?: number;
  maximized?: boolean;
}

export const DEFAULT_WINDOW_STATE: WindowState = {
  width: 1280,
  height: 820,
};

const MIN_WIDTH = 400;
const MIN_HEIGHT = 600;

function intersects(a: Rect, b: Rect): boolean {
  const overlapX = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const overlapY = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return overlapX >= 100 && overlapY >= 100;
}

/** Ensure saved bounds remain visible on at least one active display work area. */
export function clampWindowState(saved: WindowState, displays: readonly Rect[]): WindowState {
  const width = Math.max(MIN_WIDTH, Math.round(saved.width || DEFAULT_WINDOW_STATE.width));
  const height = Math.max(MIN_HEIGHT, Math.round(saved.height || DEFAULT_WINDOW_STATE.height));
  if (
    saved.x === undefined ||
    saved.y === undefined ||
    !Number.isFinite(saved.x) ||
    !Number.isFinite(saved.y) ||
    displays.length === 0
  ) {
    return {
      width,
      height,
      ...(saved.maximized ? { maximized: true } : {}),
    };
  }
  const rect: Rect = { x: Math.round(saved.x), y: Math.round(saved.y), width, height };
  const visible = displays.some((area) => intersects(rect, area));
  if (!visible) {
    return {
      width,
      height,
      ...(saved.maximized ? { maximized: true } : {}),
    };
  }
  return {
    ...rect,
    ...(saved.maximized ? { maximized: true } : {}),
  };
}

/**
 * If an existing window's bounds no longer intersect any active display (e.g. after monitor
 * disconnect or display sleep), return centered bounds on the primary display; otherwise undefined.
 */
export function reclaimOffscreenBounds(
  current: Rect,
  displays: readonly Rect[],
  primary?: Rect,
): Rect | undefined {
  if (displays.length === 0) return undefined;
  const isValid =
    Number.isFinite(current.x) &&
    Number.isFinite(current.y) &&
    Number.isFinite(current.width) &&
    Number.isFinite(current.height) &&
    current.width >= MIN_WIDTH &&
    current.height >= MIN_HEIGHT;
  if (isValid && displays.some((area) => intersects(current, area))) {
    return undefined;
  }
  const target = primary ?? displays[0]!;
  const baseWidth = Math.max(MIN_WIDTH, Math.round(current.width || DEFAULT_WINDOW_STATE.width));
  const baseHeight = Math.max(
    MIN_HEIGHT,
    Math.round(current.height || DEFAULT_WINDOW_STATE.height),
  );
  const width = target.width > 0 ? Math.min(baseWidth, target.width) : baseWidth;
  const height = target.height > 0 ? Math.min(baseHeight, target.height) : baseHeight;
  return {
    x: Math.round(target.x + (target.width - width) / 2),
    y: Math.round(target.y + (target.height - height) / 2),
    width,
    height,
  };
}

/** Reject degenerate bounds such as Windows' (-32000, -32000, 160, 28) minimized rectangle. */
export function isPersistableBounds(bounds: Rect): boolean {
  return (
    Number.isFinite(bounds.x) &&
    Number.isFinite(bounds.y) &&
    Number.isFinite(bounds.width) &&
    Number.isFinite(bounds.height) &&
    bounds.width >= MIN_WIDTH &&
    bounds.height >= MIN_HEIGHT
  );
}

export function loadWindowState(filePath: string, displays: readonly Rect[]): WindowState {
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<WindowState>;
    if (!parsed || typeof parsed !== 'object') return DEFAULT_WINDOW_STATE;
    const candidate: WindowState = {
      width: typeof parsed.width === 'number' ? parsed.width : DEFAULT_WINDOW_STATE.width,
      height: typeof parsed.height === 'number' ? parsed.height : DEFAULT_WINDOW_STATE.height,
      ...(typeof parsed.x === 'number' ? { x: parsed.x } : {}),
      ...(typeof parsed.y === 'number' ? { y: parsed.y } : {}),
      ...(parsed.maximized === true ? { maximized: true } : {}),
    };
    return clampWindowState(candidate, displays);
  } catch {
    return DEFAULT_WINDOW_STATE;
  }
}

export function saveWindowState(filePath: string, state: WindowState): void {
  try {
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(filePath, JSON.stringify(state, null, 2));
  } catch {
    // Non-fatal: window still closes normally if disk is read-only.
  }
}

export const DEFAULT_DESKTOP_APPEARANCE: DesktopAppearance = {
  theme: 'system',
  fontSize: 'standard',
  readingWidth: 'standard',
};

export function isThemeSource(value: unknown): value is ThemeSource {
  return value === 'system' || value === 'light' || value === 'dark';
}

export function isFontSizePreference(value: unknown): value is FontSizePreference {
  return value === 'small' || value === 'standard' || value === 'large';
}

export function isReadingWidthPreference(value: unknown): value is ReadingWidthPreference {
  return value === 'standard' || value === 'wide';
}

export function normalizeDesktopAppearance(
  raw: unknown,
  fallback: DesktopAppearance = DEFAULT_DESKTOP_APPEARANCE,
): DesktopAppearance {
  if (!raw || typeof raw !== 'object') return { ...fallback };
  const record = raw as Record<string, unknown>;
  const rawTheme = record['theme'] ?? record['themeSource'];
  return {
    theme: isThemeSource(rawTheme) ? rawTheme : fallback.theme,
    fontSize: isFontSizePreference(record['fontSize']) ? record['fontSize'] : fallback.fontSize,
    readingWidth: isReadingWidthPreference(record['readingWidth'])
      ? record['readingWidth']
      : fallback.readingWidth,
  };
}

export function loadDesktopAppearance(filePath: string): DesktopAppearanceSnapshot {
  if (!existsSync(filePath)) {
    return { appearance: { ...DEFAULT_DESKTOP_APPEARANCE }, persisted: false };
  }
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as unknown;
    return { appearance: normalizeDesktopAppearance(parsed), persisted: true };
  } catch {
    return { appearance: { ...DEFAULT_DESKTOP_APPEARANCE }, persisted: false };
  }
}

export function saveDesktopAppearance(
  filePath: string,
  patch: Partial<DesktopAppearance>,
): DesktopAppearance {
  const existing = loadDesktopAppearance(filePath).appearance;
  const next = normalizeDesktopAppearance({ ...existing, ...patch }, existing);
  try {
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(filePath, JSON.stringify({ ...next, themeSource: next.theme }, null, 2));
  } catch {
    // Non-fatal: appearance still applies for the current session.
  }
  return next;
}

export function loadThemeSource(filePath: string): ThemeSource {
  return loadDesktopAppearance(filePath).appearance.theme;
}

export function saveThemeSource(filePath: string, themeSource: ThemeSource): void {
  saveDesktopAppearance(filePath, { theme: themeSource });
}
