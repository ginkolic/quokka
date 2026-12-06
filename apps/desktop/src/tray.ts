// System tray: keeps Quokka quietly alive when the window is closed, shows a single Needs you
// indicator dot when waiting on the user (DESIGN 2: One count only), and offers direct actions.
import { Menu, Tray, type MenuItemConstructorOptions } from 'electron';
import { t } from '@quokka/strings';
import type { DesktopConnectionMode } from './daemon-protocol.ts';
import type { DesktopIcons } from './icons.ts';

export interface TrayActions {
  onOpen(): void;
  onOpenNeedsYou(): void;
  onSwitchLocal(): void;
  onQuit(): void;
}

export class DesktopTray {
  private readonly tray: Tray;
  private readonly icons: DesktopIcons;
  private readonly actions: TrayActions;
  private mode: DesktopConnectionMode;
  private remoteHost: string | undefined;
  private needsYouCount = 0;

  constructor(
    icons: DesktopIcons,
    mode: DesktopConnectionMode,
    actions: TrayActions,
    remoteHost?: string,
  ) {
    this.icons = icons;
    this.mode = mode;
    this.remoteHost = remoteHost;
    this.actions = actions;
    this.tray = new Tray(icons.trayIdle);
    this.tray.on('click', () => {
      if (process.platform !== 'darwin') {
        this.actions.onOpen();
      }
    });
    this.tray.on('double-click', () => this.actions.onOpen());
    this.refresh();
  }

  setNeedsYouCount(count: number): void {
    const next = Math.max(0, Math.floor(count));
    if (next === this.needsYouCount) return;
    this.needsYouCount = next;
    this.refresh();
  }

  setConnection(mode: DesktopConnectionMode, remoteHost?: string): void {
    if (mode === this.mode && remoteHost === this.remoteHost) return;
    this.mode = mode;
    this.remoteHost = remoteHost;
    this.refresh();
  }

  destroy(): void {
    this.tray.destroy();
  }

  private refresh(): void {
    this.tray.setImage(this.needsYouCount > 0 ? this.icons.trayNeedsYou : this.icons.trayIdle);
    const tooltip =
      this.needsYouCount > 0
        ? `${t('app.name')} · ${t('desktop.tray.needsYou', { count: this.needsYouCount })}`
        : t('app.name');
    this.tray.setToolTip(tooltip);

    const statusLabel =
      this.mode === 'remote'
        ? t('desktop.tray.statusRemote', { host: this.remoteHost ?? '' })
        : this.mode === 'ssh'
          ? t('desktop.tray.statusSsh', { host: this.remoteHost ?? '' })
          : this.mode === 'managed'
            ? t('desktop.tray.statusManaged')
            : t('desktop.tray.statusAttached');
    const needsYouLabel =
      this.needsYouCount > 0
        ? t('desktop.tray.needsYou', { count: this.needsYouCount })
        : t('desktop.tray.needsYouEmpty');

    const template: MenuItemConstructorOptions[] = [
      { label: t('desktop.tray.open'), click: () => this.actions.onOpen() },
      { label: needsYouLabel, click: () => this.actions.onOpenNeedsYou() },
      { type: 'separator' },
      { label: statusLabel, enabled: false },
      ...(this.mode === 'remote' || this.mode === 'ssh'
        ? [{ label: t('desktop.tray.switchLocal'), click: () => this.actions.onSwitchLocal() }]
        : []),
      { type: 'separator' },
      { label: t('desktop.tray.quit'), click: () => this.actions.onQuit() },
    ];
    this.tray.setContextMenu(Menu.buildFromTemplate(template));
  }
}
