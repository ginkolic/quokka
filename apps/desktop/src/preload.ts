// Minimal sandboxed preload bridge. Exposes only narrow, typed desktop metadata and actions to
// the web app; never exposes raw ipcRenderer, Node APIs, or daemon/device secrets.
import { contextBridge, ipcRenderer } from 'electron';
import {
  titleBarKindOf,
  type ConnectSshInput,
  type ConnectSshResult,
  type DesktopAppearance,
  type DesktopAppearanceSnapshot,
  type DesktopInfo,
  type DesktopUpdateInstallResult,
  type DesktopUpdateProgress,
  type PairRemoteResult,
  type PickDirectoryResult,
  type ThemeSource,
  type TitleBarKind,
  type UpdateCheckResult,
} from './daemon-protocol.ts';

export interface QuokkaDesktopBridge {
  readonly platform: NodeJS.Platform;
  readonly titleBar: TitleBarKind;
  getInfo(): Promise<DesktopInfo>;
  onNavigate(listener: (path: string) => void): () => void;
  setAutoStart(enabled: boolean): Promise<boolean>;
  getAppearance(): Promise<DesktopAppearanceSnapshot>;
  setAppearance(patch: Partial<DesktopAppearance>): Promise<DesktopAppearance>;
  setThemeSource(source: ThemeSource): Promise<ThemeSource>;
  checkForUpdates(): Promise<UpdateCheckResult>;
  installUpdate(): Promise<DesktopUpdateInstallResult>;
  onUpdateProgress(listener: (progress: DesktopUpdateProgress) => void): () => void;
  openExternal(url: string): Promise<void>;
  pairRemote(rawUrl: string, deviceName: string): Promise<PairRemoteResult>;
  cancelRemotePairing(): Promise<void>;
  listSshHosts(): Promise<string[]>;
  connectSsh(input: ConnectSshInput): Promise<ConnectSshResult>;
  cancelSshConnect(): Promise<void>;
  switchToLocal(): Promise<void>;
  pickDirectory(options?: { title?: string; defaultPath?: string }): Promise<PickDirectoryResult>;
  openTaskFolder(taskId: string): Promise<boolean>;
  setOverlayActive(active: boolean): void;
}

// Buffer navigation events that arrive before React mounts (e.g. cold-launch quokka:// deep links).
const listeners = new Set<(path: string) => void>();
let pendingNavigation: string | undefined;

ipcRenderer.on('desktop:navigate', (_event: Electron.IpcRendererEvent, path: unknown) => {
  if (typeof path !== 'string' || !path.startsWith('/')) return;
  if (listeners.size === 0) {
    pendingNavigation = path;
    return;
  }
  for (const listener of listeners) listener(path);
});

const updateProgressListeners = new Set<(progress: DesktopUpdateProgress) => void>();

ipcRenderer.on(
  'desktop:update-progress',
  (_event: Electron.IpcRendererEvent, progress: unknown) => {
    if (!progress || typeof progress !== 'object') return;
    for (const listener of updateProgressListeners) {
      listener(progress as DesktopUpdateProgress);
    }
  },
);

const bridge: QuokkaDesktopBridge = {
  platform: process.platform,
  titleBar: titleBarKindOf(process.platform),
  getInfo: () => ipcRenderer.invoke('desktop:info') as Promise<DesktopInfo>,
  onNavigate: (listener) => {
    listeners.add(listener);
    if (pendingNavigation !== undefined) {
      const target = pendingNavigation;
      pendingNavigation = undefined;
      queueMicrotask(() => listener(target));
    }
    return () => {
      listeners.delete(listener);
    };
  },
  setAutoStart: (enabled) =>
    ipcRenderer.invoke('desktop:set-auto-start', enabled) as Promise<boolean>,
  getAppearance: () =>
    ipcRenderer.invoke('desktop:get-appearance') as Promise<DesktopAppearanceSnapshot>,
  setAppearance: (patch) =>
    ipcRenderer.invoke('desktop:set-appearance', patch) as Promise<DesktopAppearance>,
  setThemeSource: (source) =>
    ipcRenderer.invoke('desktop:set-theme-source', source) as Promise<ThemeSource>,
  checkForUpdates: () => ipcRenderer.invoke('desktop:check-updates') as Promise<UpdateCheckResult>,
  installUpdate: () =>
    ipcRenderer.invoke('desktop:install-update') as Promise<DesktopUpdateInstallResult>,
  onUpdateProgress: (listener) => {
    updateProgressListeners.add(listener);
    return () => {
      updateProgressListeners.delete(listener);
    };
  },
  openExternal: (url) => ipcRenderer.invoke('desktop:open-external', url) as Promise<void>,
  pairRemote: (rawUrl, deviceName) =>
    ipcRenderer.invoke('desktop:pair-remote', { rawUrl, deviceName }) as Promise<PairRemoteResult>,
  cancelRemotePairing: () => ipcRenderer.invoke('desktop:cancel-remote-pairing') as Promise<void>,
  listSshHosts: () => ipcRenderer.invoke('desktop:list-ssh-hosts') as Promise<string[]>,
  connectSsh: (input) =>
    ipcRenderer.invoke('desktop:connect-ssh', input) as Promise<ConnectSshResult>,
  cancelSshConnect: () => ipcRenderer.invoke('desktop:cancel-ssh-connect') as Promise<void>,
  switchToLocal: () => ipcRenderer.invoke('desktop:switch-local') as Promise<void>,
  pickDirectory: (options) =>
    ipcRenderer.invoke('desktop:pick-directory', options ?? {}) as Promise<PickDirectoryResult>,
  openTaskFolder: (taskId) =>
    ipcRenderer.invoke('desktop:open-task-folder', taskId) as Promise<boolean>,
  setOverlayActive: (active) => ipcRenderer.send('desktop:set-overlay-active', Boolean(active)),
};

contextBridge.exposeInMainWorld('quokkaDesktop', bridge);
