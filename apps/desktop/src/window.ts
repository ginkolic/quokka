// Main Quiet Ink BrowserWindow:
// - Uses @quokka/tokens for background and Windows titleBarOverlay colors (DESIGN 5, 7)
// - Persists and restores window geometry across launches
// - Hides to the system tray on close unless the user chose Quit
// - Runs with full Chromium sandbox and contextIsolation, opening external links in the browser
import { app, BrowserWindow, nativeTheme, screen, shell } from 'electron';
import { t } from '@quokka/strings';
import { theme } from '@quokka/tokens';
import { isAllowedOrigin, isSafeExternalUrl } from './daemon-manager.ts';
import { isStartupOrSessionUrl, navigateHistory, navigateWindow } from './navigation.ts';
export { isStartupOrSessionUrl, navigateHistory, navigateWindow };
import { titleBarKindOf } from './daemon-protocol.ts';
import type { DesktopIcons } from './icons.ts';
import {
  isPersistableBounds,
  loadWindowState,
  reclaimOffscreenBounds,
  saveWindowState,
  type WindowState,
} from './window-state.ts';

export interface MainWindowOptions {
  /** Dynamic getter for the active daemon origin (updates when switching local <-> remote). */
  getAllowedOrigin: () => string;
  initialUrl: string;
  preloadPath: string;
  stateFilePath: string;
  icons: DesktopIcons;
  isQuitting: () => boolean;
  hideOnClose?: boolean;
  show?: boolean;
  onLoadFailed?: (url: string) => void;
}

const TITLE_BAR_HEIGHT = 56;

function paletteOf(dark: boolean) {
  return dark ? theme.color.dark : theme.color.light;
}

const overlayScrimByWindow = new WeakMap<BrowserWindow, boolean>();

function parseHexColor(hex: string): [number, number, number] {
  const clean = hex.replace('#', '');
  return [
    Number.parseInt(clean.slice(0, 2), 16),
    Number.parseInt(clean.slice(2, 4), 16),
    Number.parseInt(clean.slice(4, 6), 16),
  ];
}

function parseRgbaColor(rgba: string): [number, number, number, number] | undefined {
  const m = rgba.match(
    /^rgba?\(\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)(?:\s*,\s*(\d+(?:\.\d+)?))?\s*\)$/i,
  );
  if (!m) return undefined;
  return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])];
}

/** Alpha-composite `scrim` (rgba) over `base` (#rrggbb) for Windows titleBarOverlay (#194). */
export function blendOverlayScrim(baseHex: string, scrimRgba: string): string {
  const parsed = parseRgbaColor(scrimRgba);
  if (!parsed) return baseHex;
  const [br, bg, bb] = parseHexColor(baseHex);
  const [sr, sg, sb, a] = parsed;
  const mix = (s: number, b: number) => Math.round(s * a + b * (1 - a));
  const hex = (n: number) => Math.max(0, Math.min(255, n)).toString(16).padStart(2, '0');
  return `#${hex(mix(sr, br))}${hex(mix(sg, bg))}${hex(mix(sb, bb))}`;
}

function titleBarOverlayOf(dark: boolean, scrim = false) {
  const palette = paletteOf(dark);
  const base = palette['surface.page'];
  return {
    color: scrim ? blendOverlayScrim(base, palette['overlay.scrim']) : base,
    symbolColor: palette['text.secondary'],
    height: TITLE_BAR_HEIGHT,
  };
}

export function setWindowOverlayScrim(win: BrowserWindow, active: boolean): void {
  if (win.isDestroyed()) return;
  overlayScrimByWindow.set(win, active);
  if (titleBarKindOf(process.platform) === 'win-overlay') {
    win.setTitleBarOverlay(titleBarOverlayOf(nativeTheme.shouldUseDarkColors, active));
  }
}

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/** Minimal token-driven startup screen shown while local daemon or SSH tunnel boots (DESIGN 5, 11, 13). */
export function startupPageDataUrl(statusText: string, dark: boolean): string {
  const palette = paletteOf(dark);
  const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<style>
  html, body {
    margin: 0;
    height: 100%;
    background: ${palette['surface.page']};
    color: ${palette['text.secondary']};
    font-family: ${theme.font.sans};
    display: flex;
    align-items: center;
    justify-content: center;
    -webkit-app-region: drag;
    user-select: none;
  }
  .wrap {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 16px;
    padding: 24px;
    text-align: center;
  }
  .ring {
    width: 24px;
    height: 24px;
    border-radius: 9999px;
    border: 2px solid ${palette.accent};
    box-sizing: border-box;
    animation: pulse 2s ease-in-out infinite;
  }
  .label {
    margin: 0;
    font-size: 14px;
    line-height: 1.6;
  }
  @keyframes pulse {
    0%, 100% { opacity: 1; }
    50% { opacity: 0.35; }
  }
  @media (prefers-reduced-motion: reduce) {
    .ring { animation: none; }
  }
</style>
</head>
<body>
  <div class="wrap" role="status" aria-live="polite">
    <span class="ring" aria-hidden="true"></span>
    <p class="label">${escapeHtml(statusText)}</p>
  </div>
</body>
</html>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}

export function syncWindowTheme(win: BrowserWindow): void {
  if (win.isDestroyed()) return;
  const isDark = nativeTheme.shouldUseDarkColors;
  const scrim = overlayScrimByWindow.get(win) === true;
  win.setBackgroundColor(paletteOf(isDark)['surface.page']);
  if (titleBarKindOf(process.platform) === 'win-overlay') {
    win.setTitleBarOverlay(titleBarOverlayOf(isDark, scrim));
  }
}

export function createMainWindow(options: MainWindowOptions): BrowserWindow {
  const displays = screen.getAllDisplays().map((d) => d.workArea);
  const initial = loadWindowState(options.stateFilePath, displays);
  const dark = nativeTheme.shouldUseDarkColors;
  const titleBar = titleBarKindOf(process.platform);

  const win = new BrowserWindow({
    width: initial.width,
    height: initial.height,
    ...(initial.x !== undefined && initial.y !== undefined ? { x: initial.x, y: initial.y } : {}),
    minWidth: 400,
    minHeight: 600,
    show: false,
    title: t('app.name'),
    icon: options.icons.windowIcon,
    backgroundColor: paletteOf(dark)['surface.page'],
    autoHideMenuBar: true,
    ...(titleBar === 'win-overlay'
      ? { titleBarStyle: 'hidden' as const, titleBarOverlay: titleBarOverlayOf(dark) }
      : titleBar === 'mac-inset'
        ? { titleBarStyle: 'hiddenInset' as const }
        : {}),
    webPreferences: {
      preload: options.preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });

  if (initial.maximized) {
    win.maximize();
  }

  let saveTimer: ReturnType<typeof setTimeout> | undefined;
  let showFallbackTimer: ReturnType<typeof setTimeout> | undefined;
  const persistBounds = () => {
    if (win.isDestroyed()) return;
    const maximized = win.isMaximized();
    const minimized = win.isMinimized();
    const bounds = maximized || minimized ? win.getNormalBounds() : win.getBounds();
    if (!isPersistableBounds(bounds)) return;
    const state: WindowState = {
      x: bounds.x,
      y: bounds.y,
      width: bounds.width,
      height: bounds.height,
      ...(maximized ? { maximized: true } : {}),
    };
    saveWindowState(options.stateFilePath, state);
  };
  const schedulePersist = () => {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(persistBounds, 300);
    saveTimer.unref();
  };
  win.on('resize', schedulePersist);
  win.on('move', schedulePersist);
  win.on('maximize', schedulePersist);
  win.on('unmaximize', schedulePersist);

  const onThemeUpdated = () => {
    syncWindowTheme(win);
  };
  nativeTheme.on('updated', onThemeUpdated);

  // Close button hides to the system tray so the daemon stays alive (unless quitting).
  win.on('close', (event) => {
    persistBounds();
    if (options.hideOnClose !== false && !options.isQuitting()) {
      event.preventDefault();
      win.hide();
    }
  });

  win.on('closed', () => {
    clearTimeout(saveTimer);
    clearTimeout(showFallbackTimer);
    nativeTheme.off('updated', onThemeUpdated);
  });

  // External links (GitHub PRs, subscription sign-ins, OAuth) always open in the user's browser.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isSafeExternalUrl(url)) {
      void shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  win.webContents.on('will-navigate', (event, targetUrl) => {
    const allowedOrigin = options.getAllowedOrigin();
    if (allowedOrigin && isAllowedOrigin(targetUrl, allowedOrigin)) return;
    event.preventDefault();
    if (isSafeExternalUrl(targetUrl)) {
      void shell.openExternal(targetUrl);
    }
  });

  // Native desktop back/forward navigation: macOS 3-finger swipe, Windows/Linux mouse side buttons,
  // and Alt+Left/Right fallback when the menu bar is auto-hidden.
  win.on('swipe', (_event, direction) => {
    if (direction === 'left') navigateHistory(win, 'back');
    else if (direction === 'right') navigateHistory(win, 'forward');
  });
  win.on('app-command', (_event, cmd) => {
    if (cmd === 'browser-backward') navigateHistory(win, 'back');
    else if (cmd === 'browser-forward') navigateHistory(win, 'forward');
  });
  win.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown' || input.shift || input.isAutoRepeat) return;
    const isMac = process.platform === 'darwin';
    if (isMac && input.meta && !input.control && !input.alt) {
      if (input.key === '[') {
        event.preventDefault();
        navigateHistory(win, 'back');
      } else if (input.key === ']') {
        event.preventDefault();
        navigateHistory(win, 'forward');
      }
      return;
    }
    if (!isMac && input.alt && !input.control && !input.meta) {
      if (input.key === 'ArrowLeft') {
        event.preventDefault();
        navigateHistory(win, 'back');
      } else if (input.key === 'ArrowRight') {
        event.preventDefault();
        navigateHistory(win, 'forward');
      }
    }
  });

  if (options.show !== false) {
    const showIfHidden = () => {
      clearTimeout(showFallbackTimer);
      if (!win.isDestroyed() && !win.isVisible()) win.show();
    };
    win.once('ready-to-show', showIfHidden);
    win.webContents.once('did-finish-load', showIfHidden);
    // Guard against Windows WCO (`titleBarStyle: 'hidden'` + `titleBarOverlay`) missing `ready-to-show`.
    showFallbackTimer = setTimeout(showIfHidden, 1_500);
    showFallbackTimer.unref();
  }

  win.webContents.on('did-fail-load', (_event, errorCode, _desc, validatedURL, isMainFrame) => {
    // Ignore ERR_ABORTED (-3), which occurs during normal redirects such as /api/session -> /.
    if (!isMainFrame || errorCode === -3) return;
    if (options.show !== false && !win.isDestroyed() && !win.isVisible()) {
      win.show();
    }
    options.onLoadFailed?.(validatedURL);
  });

  void win.loadURL(options.initialUrl);
  return win;
}

/** Update taskbar overlay (Windows) or Dock/launcher badge (macOS/Linux) for Needs you only. */
export function updateNeedsYouBadge(
  win: BrowserWindow | undefined,
  icons: DesktopIcons,
  count: number,
): void {
  const safe = Math.max(0, Math.floor(count));
  if (process.platform === 'win32') {
    if (win && !win.isDestroyed()) {
      win.setOverlayIcon(
        safe > 0 ? icons.taskbarBadge : null,
        safe > 0 ? t('nav.needsYouCount', { count: safe }) : '',
      );
    }
    return;
  }
  app.setBadgeCount(safe);
}

/**
 * Reliably bring an existing main window onto an active display and into the foreground, including
 * after hiding to the tray, monitor changes, or Windows foreground activation locks.
 */
export function revealMainWindow(win: BrowserWindow): void {
  if (win.isDestroyed()) return;
  win.show();
  if (win.isMinimized()) {
    win.restore();
  }
  if (!win.isMaximized()) {
    const displays = screen.getAllDisplays().map((d) => d.workArea);
    const primary = screen.getPrimaryDisplay().workArea;
    const reclaimed = reclaimOffscreenBounds(win.getBounds(), displays, primary);
    if (reclaimed) {
      win.setBounds(reclaimed);
    }
  }
  if (process.platform === 'darwin') {
    app.focus({ steal: true });
  }
  win.moveTop();
  if (process.platform === 'win32' && !win.isFocused()) {
    const wasAlwaysOnTop = win.isAlwaysOnTop();
    if (!wasAlwaysOnTop) {
      // Briefly toggle always-on-top so Windows' foreground lock cannot keep the window behind
      // maximized apps when activated from second-instance or the system tray.
      win.setAlwaysOnTop(true);
      win.focus();
      win.setAlwaysOnTop(false);
    } else {
      win.focus();
    }
  } else {
    win.focus();
  }
}
