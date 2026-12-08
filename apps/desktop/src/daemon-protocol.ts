// IPC message shapes exchanged between the Electron main process, renderer preload, and the
// daemon utilityProcess.
import type {
  DesktopUpdateArtifact,
  DesktopUpdateInstallResult,
  DesktopUpdateProgress,
  UpdateCheckResult,
} from './updater.ts';

export type ParentToDaemonMessage = { type: 'stop' };

export type DaemonToParentMessage =
  | {
      type: 'ready';
      url: string;
      signInUrl: string;
      port: number;
    }
  | {
      type: 'stopped';
    }
  | {
      type: 'error';
      message: string;
    };

export type DaemonMode = 'managed' | 'attached';
export type DesktopConnectionMode = DaemonMode | 'remote' | 'ssh';
export type TitleBarKind = 'win-overlay' | 'mac-inset' | 'native';
export type ThemeSource = 'system' | 'light' | 'dark';
export type FontSizePreference = 'small' | 'standard' | 'large';
export type ReadingWidthPreference = 'standard' | 'wide';

export interface DesktopAppearance {
  theme: ThemeSource;
  fontSize: FontSizePreference;
  readingWidth: ReadingWidthPreference;
}

export interface DesktopAppearanceSnapshot {
  appearance: DesktopAppearance;
  /** True when appearance.json already exists on disk (as opposed to fresh defaults). */
  persisted: boolean;
}

export interface DesktopInfo {
  platform: NodeJS.Platform;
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
  titleBar: TitleBarKind;
  autoStart: boolean;
}

export interface ConnectSshInput {
  host: string;
  sshPort?: number;
  remotePort?: number;
  deviceName?: string;
}

export type ConnectSshResult =
  | { ok: true; host: string; remotePort: number; deviceName: string }
  | { ok: false; status: 'cancelled' | 'error'; message?: string };

export type PairRemoteResult =
  | { ok: true; origin: string; deviceName: string }
  | { ok: false; status: 'denied' | 'expired' | 'cancelled' | 'error'; message?: string };

export type PickDirectoryResult = { canceled: true } | { canceled: false; path: string };

export type {
  DesktopUpdateArtifact,
  DesktopUpdateInstallResult,
  DesktopUpdateProgress,
  UpdateCheckResult,
};

export function titleBarKindOf(platform: NodeJS.Platform = process.platform): TitleBarKind {
  if (platform === 'win32') return 'win-overlay';
  if (platform === 'darwin') return 'mac-inset';
  return 'native';
}
