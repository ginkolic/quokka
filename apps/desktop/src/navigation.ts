// Pure Electron main-window navigation helpers (testable in Node without Electron runtime):
// - Coalesces and defers `desktop:navigate` while the window is on the `data:` splash or `/api/session`.
// - Guards desktop Back/Forward history navigation so users never step back into splash/session URLs.

export interface NavigationHistoryLike {
  canGoBack(): boolean;
  canGoForward(): boolean;
  getActiveIndex(): number;
  getEntryAtIndex(index: number): { url: string } | undefined;
  goBack(): void;
  goForward(): void;
}

export interface NavigableWindowLike {
  isDestroyed(): boolean;
  webContents: {
    getURL(): string;
    send(channel: string, ...args: unknown[]): void;
    on(event: 'did-finish-load', listener: () => void): unknown;
    off(event: 'did-finish-load', listener: () => void): unknown;
    navigationHistory: NavigationHistoryLike;
  };
}

/** True while the window is still on the startup splash, blank page, or `/api/session` handoff. */
export function isStartupOrSessionUrl(url: string): boolean {
  return !url || url === 'about:blank' || url.startsWith('data:') || url.includes('/api/session');
}

const pendingNavigations = new WeakMap<
  NavigableWindowLike,
  { path: string; listener: () => void }
>();

/** Navigate desktop webContents history while refusing to step back into startup/session pages. */
export function navigateHistory(win: NavigableWindowLike, direction: 'back' | 'forward'): boolean {
  if (win.isDestroyed()) return false;
  const history = win.webContents.navigationHistory;
  const delta = direction === 'back' ? -1 : 1;
  if (direction === 'back' ? !history.canGoBack() : !history.canGoForward()) return false;
  const targetIndex = history.getActiveIndex() + delta;
  const targetEntry = history.getEntryAtIndex(targetIndex);
  if (!targetEntry || isStartupOrSessionUrl(targetEntry.url)) return false;
  if (direction === 'back') history.goBack();
  else history.goForward();
  return true;
}

/** Smoothly navigate the SPA inside the window without reloading the whole page. */
export function navigateWindow(win: NavigableWindowLike, path: string): void {
  if (win.isDestroyed()) return;
  const currentUrl = win.webContents.getURL();
  if (isStartupOrSessionUrl(currentUrl)) {
    const existing = pendingNavigations.get(win);
    if (existing) {
      existing.path = path;
      return;
    }
    const entry = {
      path,
      listener: () => {
        if (win.isDestroyed()) {
          pendingNavigations.delete(win);
          return;
        }
        const nextUrl = win.webContents.getURL();
        if (isStartupOrSessionUrl(nextUrl)) return;
        win.webContents.off('did-finish-load', entry.listener);
        pendingNavigations.delete(win);
        win.webContents.send('desktop:navigate', entry.path);
      },
    };
    pendingNavigations.set(win, entry);
    win.webContents.on('did-finish-load', entry.listener);
    return;
  }
  win.webContents.send('desktop:navigate', path);
}
