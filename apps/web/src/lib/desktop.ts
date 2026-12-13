// Optional bridge injected by @quokka/desktop's sandboxed preload script.
// Always undefined in ordinary web browsers so apps/web stays zero-coupled to Electron.
import { useEffect, useState } from 'react';

export type DesktopTitleBar = 'win-overlay' | 'mac-inset' | 'native';
export type DesktopConnectionMode = 'managed' | 'attached' | 'remote' | 'ssh';
export type DesktopThemeSource = 'system' | 'light' | 'dark';
export type DesktopFontSize = 'small' | 'standard' | 'large';
export type DesktopReadingWidth = 'standard' | 'wide';

export interface DesktopAppearance {
  theme: DesktopThemeSource;
  fontSize: DesktopFontSize;
  readingWidth: DesktopReadingWidth;
}

export interface DesktopAppearanceSnapshot {
  appearance: DesktopAppearance;
  persisted: boolean;
}

export type DesktopUpdateProgress =
  | { phase: 'downloading'; receivedBytes: number; totalBytes?: number; percent?: number }
  | { phase: 'verifying' }
  | { phase: 'launching' };

export type DesktopUpdateInstallResult =
  { ok: true; installerPath: string } | { ok: false; message: string };

export type DesktopUpdateCheckResult =
  | {
      status: 'up-to-date';
      currentVersion: string;
      currentCommit?: string;
      latestVersion: string;
      latestCommit?: string;
    }
  | {
      status: 'available';
      currentVersion: string;
      currentCommit?: string;
      latestVersion: string;
      latestCommit?: string;
      builtAt?: string;
      releaseUrl: string;
      canInstall?: boolean;
    }
  | { status: 'error'; currentVersion: string; currentCommit?: string; message: string };

export type DesktopPairRemoteResult =
  | { ok: true; origin: string; deviceName: string }
  | { ok: false; status: 'denied' | 'expired' | 'cancelled' | 'error'; message?: string };

export type DesktopPickDirectoryResult = { canceled: true } | { canceled: false; path: string };

export interface DesktopConnectSshInput {
  host: string;
  sshPort?: number;
  remotePort?: number;
  deviceName?: string;
}

export type DesktopConnectSshResult =
  | { ok: true; host: string; remotePort: number; deviceName: string }
  | { ok: false; status: 'cancelled' | 'error'; message?: string };

export interface DesktopInfo {
  platform: string;
  version: string;
  commit?: string;
  daemonMode: DesktopConnectionMode;
  url: string;
  remoteOrigin?: string;
  remoteDeviceName?: string;
  sshHost?: string;
  sshPort?: number;
  sshRemotePort?: number;
  defaultDeviceName: string;
  titleBar: DesktopTitleBar;
  autoStart: boolean;
}

export interface DesktopBridge {
  readonly platform: string;
  readonly titleBar: DesktopTitleBar;
  getInfo(): Promise<DesktopInfo>;
  onNavigate(listener: (path: string) => void): () => void;
  setAutoStart(enabled: boolean): Promise<boolean>;
  getAppearance?: () => Promise<DesktopAppearanceSnapshot>;
  setAppearance?: (patch: Partial<DesktopAppearance>) => Promise<DesktopAppearance>;
  setThemeSource(source: DesktopThemeSource): Promise<DesktopThemeSource>;
  checkForUpdates(): Promise<DesktopUpdateCheckResult>;
  installUpdate?: () => Promise<DesktopUpdateInstallResult>;
  onUpdateProgress?: (listener: (progress: DesktopUpdateProgress) => void) => () => void;
  openExternal(url: string): Promise<void>;
  pairRemote(rawUrl: string, deviceName: string): Promise<DesktopPairRemoteResult>;
  cancelRemotePairing(): Promise<void>;
  listSshHosts(): Promise<string[]>;
  connectSsh(input: DesktopConnectSshInput): Promise<DesktopConnectSshResult>;
  cancelSshConnect(): Promise<void>;
  switchToLocal(): Promise<void>;
  pickDirectory?: (options?: {
    title?: string;
    defaultPath?: string;
  }) => Promise<DesktopPickDirectoryResult>;
  /** Show a task's own folder in the system's file manager; false when it is not there. */
  openTaskFolder?: (taskId: string) => Promise<boolean>;
  setOverlayActive?: (active: boolean) => void;
}

export function desktopBridge(): DesktopBridge | undefined {
  if (typeof window === 'undefined') return undefined;
  return (window as unknown as { quokkaDesktop?: DesktopBridge }).quokkaDesktop;
}

let cachedInfo: DesktopInfo | undefined;
let cachedBridge: DesktopBridge | undefined;
let inflightInfo: Promise<DesktopInfo> | undefined;

/** Read and cache desktop shell metadata once per page lifecycle so header/settings stay in sync. */
export function useDesktopInfo(): DesktopInfo | undefined {
  const bridge = desktopBridge();
  const [info, setInfo] = useState<DesktopInfo | undefined>(() =>
    bridge && cachedBridge === bridge ? cachedInfo : undefined,
  );

  useEffect(() => {
    if (!bridge) {
      setInfo(undefined);
      return;
    }
    if (cachedBridge !== bridge) {
      cachedBridge = bridge;
      cachedInfo = undefined;
      inflightInfo = undefined;
    }
    if (cachedInfo) {
      setInfo(cachedInfo);
      return;
    }
    let active = true;
    const req = (inflightInfo ??= bridge.getInfo().then((next) => {
      cachedInfo = next;
      return next;
    }));
    void req.then(
      (next) => {
        if (active) setInfo(next);
      },
      () => {
        if (inflightInfo === req) inflightInfo = undefined;
      },
    );
    return () => {
      active = false;
    };
  }, [bridge]);

  return info;
}

export function isLocalDesktopDaemon(info: DesktopInfo | undefined): boolean {
  return info?.daemonMode === 'managed' || info?.daemonMode === 'attached';
}

let activeOverlayCount = 0;

/**
 * Notify the Windows desktop shell when a modal/drawer backdrop is open so the native
 * titleBarOverlay blends with `overlay.scrim` instead of staying bright (#194).
 */
export function useDesktopOverlayScrim(open: boolean): void {
  useEffect(() => {
    if (!open) return;
    const bridge = desktopBridge();
    if (!bridge?.setOverlayActive) return;
    activeOverlayCount += 1;
    if (activeOverlayCount === 1) bridge.setOverlayActive(true);
    return () => {
      activeOverlayCount = Math.max(0, activeOverlayCount - 1);
      if (activeOverlayCount === 0) bridge.setOverlayActive?.(false);
    };
  }, [open]);
}
