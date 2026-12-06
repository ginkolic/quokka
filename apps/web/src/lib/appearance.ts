// Per-device appearance preferences (DESIGN 2, 5, 6, 7): theme mode, 3-step text scale and
// desktop/wide-web reading width. Stored locally in localStorage so each device keeps its own
// comfort settings, works offline, and applies immediately on boot without waiting on the daemon.
import { useSyncExternalStore } from 'react';
import { desktopBridge } from './desktop.ts';

export type ThemePreference = 'system' | 'light' | 'dark';
export type FontSizePreference = 'small' | 'standard' | 'large';
export type ReadingWidthPreference = 'standard' | 'wide';

export interface AppearancePreferences {
  theme: ThemePreference;
  fontSize: FontSizePreference;
  readingWidth: ReadingWidthPreference;
}

export const APPEARANCE_STORAGE_KEY = 'quokka.appearance.v1';

export const DEFAULT_APPEARANCE: AppearancePreferences = {
  theme: 'system',
  fontSize: 'standard',
  readingWidth: 'standard',
};

const isTheme = (value: unknown): value is ThemePreference =>
  value === 'system' || value === 'light' || value === 'dark';

const isFontSize = (value: unknown): value is FontSizePreference =>
  value === 'small' || value === 'standard' || value === 'large';

const isReadingWidth = (value: unknown): value is ReadingWidthPreference =>
  value === 'standard' || value === 'wide';

export function parseAppearance(raw: string | null | undefined): AppearancePreferences {
  if (!raw) return { ...DEFAULT_APPEARANCE };
  try {
    const parsed = JSON.parse(raw) as Partial<Record<keyof AppearancePreferences, unknown>>;
    if (!parsed || typeof parsed !== 'object') return { ...DEFAULT_APPEARANCE };
    return {
      theme: isTheme(parsed.theme) ? parsed.theme : DEFAULT_APPEARANCE.theme,
      fontSize: isFontSize(parsed.fontSize) ? parsed.fontSize : DEFAULT_APPEARANCE.fontSize,
      readingWidth: isReadingWidth(parsed.readingWidth)
        ? parsed.readingWidth
        : DEFAULT_APPEARANCE.readingWidth,
    };
  } catch {
    return { ...DEFAULT_APPEARANCE };
  }
}

function readStoredAppearance(): { prefs: AppearancePreferences; stored: boolean } {
  if (typeof window === 'undefined') return { prefs: { ...DEFAULT_APPEARANCE }, stored: false };
  try {
    const raw = window.localStorage.getItem(APPEARANCE_STORAGE_KEY);
    return { prefs: parseAppearance(raw), stored: raw !== null };
  } catch {
    return { prefs: { ...DEFAULT_APPEARANCE }, stored: false };
  }
}

export function loadAppearance(): AppearancePreferences {
  return readStoredAppearance().prefs;
}

function saveAppearance(prefs: AppearancePreferences): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(APPEARANCE_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // Non-fatal in private browsing or full storage.
  }
}

function sameAppearance(a: AppearancePreferences, b: AppearancePreferences): boolean {
  return a.theme === b.theme && a.fontSize === b.fontSize && a.readingWidth === b.readingWidth;
}

export function applyAppearanceDom(prefs: AppearancePreferences): void {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  if (prefs.theme === 'system') root.removeAttribute('data-theme');
  else root.setAttribute('data-theme', prefs.theme);

  const colorScheme = document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]');
  if (colorScheme) {
    colorScheme.content = prefs.theme === 'system' ? 'light dark' : prefs.theme;
  }

  if (prefs.fontSize === 'standard') root.removeAttribute('data-font-size');
  else root.setAttribute('data-font-size', prefs.fontSize);

  if (prefs.readingWidth === 'standard') root.removeAttribute('data-reading-width');
  else root.setAttribute('data-reading-width', prefs.readingWidth);
}

function syncDesktopAppearance(prefs: AppearancePreferences): void {
  const bridge = desktopBridge();
  if (!bridge) return;
  if (typeof bridge.setAppearance === 'function') {
    void bridge.setAppearance(prefs).catch(() => {});
  } else if (typeof bridge.setThemeSource === 'function') {
    void bridge.setThemeSource(prefs.theme).catch(() => {});
  }
}

export function applyAppearance(prefs: AppearancePreferences): void {
  applyAppearanceDom(prefs);
  syncDesktopAppearance(prefs);
}

let current: AppearancePreferences = loadAppearance();
let initialized = false;
let revision = 0;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

export function initAppearance(): AppearancePreferences {
  const { prefs, stored } = readStoredAppearance();
  current = prefs;
  // Apply locally stored preferences immediately without overwriting the Electron main process,
  // because SSH tunnels and remote origins have separate localStorage buckets.
  applyAppearanceDom(current);
  const bridge = desktopBridge();
  if (bridge && typeof bridge.getAppearance === 'function') {
    const startRev = revision;
    void bridge
      .getAppearance()
      .then((snapshot) => {
        if (revision !== startRev) return;
        if (snapshot.persisted) {
          const next = parseAppearance(JSON.stringify(snapshot.appearance));
          if (!sameAppearance(next, current)) {
            current = next;
            saveAppearance(next);
            applyAppearanceDom(next);
            notify();
          } else if (!stored) {
            saveAppearance(next);
          }
        } else if (stored && !sameAppearance(current, DEFAULT_APPEARANCE)) {
          // One-time migration for existing desktop users who customized localStorage before
          // appearance.json stored fontSize and readingWidth.
          syncDesktopAppearance(current);
        }
      })
      .catch(() => {});
  }
  if (!initialized && typeof window !== 'undefined') {
    initialized = true;
    window.addEventListener('storage', (event) => {
      if (event.key !== null && event.key !== APPEARANCE_STORAGE_KEY) return;
      revision++;
      current = parseAppearance(event.newValue);
      applyAppearanceDom(current);
      notify();
    });
  }
  return current;
}

export function updateAppearance(patch: Partial<AppearancePreferences>): AppearancePreferences {
  const next: AppearancePreferences = {
    theme: patch.theme ?? current.theme,
    fontSize: patch.fontSize ?? current.fontSize,
    readingWidth: patch.readingWidth ?? current.readingWidth,
  };
  if (sameAppearance(next, current)) {
    return current;
  }
  revision++;
  current = next;
  saveAppearance(next);
  applyAppearance(next);
  notify();
  return next;
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

export function useAppearance(): AppearancePreferences {
  return useSyncExternalStore(
    subscribe,
    () => current,
    () => DEFAULT_APPEARANCE,
  );
}
