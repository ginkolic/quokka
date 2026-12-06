// Launch-at-login helper across Windows, macOS, and Linux.
// Starts silently in the tray (`--hidden`) so autostart never interrupts the user's focus.
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export interface LoginItemAdapter {
  getLoginItemSettings(): { openAtLogin: boolean };
  setLoginItemSettings(settings: {
    openAtLogin: boolean;
    openAsHidden?: boolean;
    args?: string[];
  }): void;
}

export function linuxAutostartFile(home = homedir()): string {
  return join(home, '.config', 'autostart', 'quokka.desktop');
}

export function formatLinuxDesktopEntry(execPath: string): string {
  const quoted = /\s/.test(execPath) ? `"${execPath.replaceAll('"', '\\"')}"` : execPath;
  return [
    '[Desktop Entry]',
    'Type=Application',
    'Name=Quokka',
    `Exec=${quoted} --hidden`,
    'Terminal=false',
    'X-GNOME-Autostart-enabled=true',
    '',
  ].join('\n');
}

export function getAutoStart(
  platform: NodeJS.Platform,
  adapter: LoginItemAdapter,
  home = homedir(),
): boolean {
  if (platform === 'linux') {
    return existsSync(linuxAutostartFile(home));
  }
  return Boolean(adapter.getLoginItemSettings().openAtLogin);
}

export function setAutoStart(
  enabled: boolean,
  platform: NodeJS.Platform,
  adapter: LoginItemAdapter,
  execPath: string,
  home = homedir(),
): boolean {
  if (platform === 'linux') {
    const file = linuxAutostartFile(home);
    if (enabled) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, formatLinuxDesktopEntry(execPath));
    } else {
      rmSync(file, { force: true });
    }
    return enabled;
  }
  adapter.setLoginItemSettings({
    openAtLogin: enabled,
    ...(platform === 'darwin' ? { openAsHidden: true } : {}),
    args: enabled ? ['--hidden'] : [],
  });
  return getAutoStart(platform, adapter, home);
}
