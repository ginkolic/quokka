// Electron main process for Quokka desktop (M0–M2).
// - Enforces single instance + quokka:// deep links
// - Supports both local daemon (managed utilityProcess or attached external daemon) and paired
//   remote Quokka servers (credentials encrypted via Electron safeStorage, injected as Bearer
//   headers only for the paired origin so tokens never reach renderer JS)
// - Runs tray, main-process SSE Calm notifications, Needs you badges, launch-at-login, GitHub
//   Releases version check, and native OS notifications.
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  nativeTheme,
  net,
  Notification,
  powerMonitor,
  safeStorage,
  session,
  shell,
  utilityProcess,
  type MenuItemConstructorOptions,
} from 'electron';
import { createWriteStream, existsSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultStateDir } from '@quokka/daemon/state';
import { t } from '@quokka/strings';
import {
  DEFAULT_DAEMON_PORT,
  isAllowedOrigin,
  isSafeExternalUrl,
  startDesktopDaemon,
  type ManagedDaemon,
} from './daemon-manager.ts';
import {
  titleBarKindOf,
  type ConnectSshInput,
  type ConnectSshResult,
  type DesktopAppearance,
  type DesktopAppearanceSnapshot,
  type DesktopConnectionMode,
  type DesktopInfo,
  type PairRemoteResult,
  type PickDirectoryResult,
  type ThemeSource,
} from './daemon-protocol.ts';
import { findDeepLinkArg, parseDeepLink } from './deep-link.ts';
import { loadDesktopIcons, type DesktopIcons } from './icons.ts';
import { getAutoStart, setAutoStart } from './login-item.ts';
import {
  buildElectronNotificationOptions,
  DaemonEventWatcher,
  shouldSuppressDesktopNotification,
  type DesktopNotificationPayload,
} from './notifications.ts';
import { ProfileStore, type ConnectionProfile, type SecretCrypto } from './profile-store.ts';
import { pairWithRemoteServer } from './remote-pairing.ts';
import { resolveDaemonEnv } from './shell-path.ts';
import { listSshConfigHosts, validatePort, validateSshHost } from './ssh-config.ts';
import {
  DEFAULT_REMOTE_DAEMON_PORT,
  issueRemoteSshCredential,
  openSshTunnel,
  startSshSession,
  type ManagedSshSession,
  type SshTunnel,
} from './ssh-tunnel.ts';
import { taskFolder } from './task-folder.ts';
import { DesktopTray } from './tray.ts';
import {
  checkLatestRelease,
  downloadDesktopUpdate,
  isMacAppBundleUpdatable,
  launchMacAppUpdater,
  launchWindowsNsisInstaller,
  readAssetWithGh,
  readDesktopBuildInfo,
  resolveMacAppBundlePath,
  stageMacAppUpdate,
  streamDownloadWithGh,
  type DesktopBuildInfo,
  type DesktopUpdateInstallResult,
  type DesktopUpdateProgress,
  type FetchResponseLike,
  type UpdateCheckResult,
} from './updater.ts';
import {
  createMainWindow,
  navigateHistory,
  navigateWindow,
  revealMainWindow,
  setWindowOverlayScrim,
  startupPageDataUrl,
  syncWindowTheme,
  updateNeedsYouBadge,
} from './window.ts';
import {
  DEFAULT_DESKTOP_APPEARANCE,
  isThemeSource,
  loadDesktopAppearance,
  loadThemeSource,
  normalizeDesktopAppearance,
  saveDesktopAppearance,
  saveThemeSource,
} from './window-state.ts';

const distDir = dirname(fileURLToPath(import.meta.url));
const desktopRoot = dirname(distDir);
const repoRoot = dirname(dirname(desktopRoot));

function parseArg(prefix: string): string | undefined {
  const hit = process.argv.find((arg) => arg.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : undefined;
}

function resolveResources(): {
  daemonScript: string;
  preloadPath: string;
  webRoot: string;
  catalogPath: string;
  assetsDir: string;
} {
  if (app.isPackaged) {
    const res = process.resourcesPath;
    return {
      daemonScript: join(res, 'daemon', 'daemon.mjs'),
      preloadPath: join(distDir, 'preload.cjs'),
      webRoot: join(res, 'web'),
      catalogPath: join(res, 'daemon', 'catalog', 'official.json'),
      assetsDir: join(distDir, 'assets'),
    };
  }
  const bundledCatalog = join(distDir, 'daemon', 'catalog', 'official.json');
  return {
    daemonScript: join(distDir, 'daemon', 'daemon.mjs'),
    preloadPath: join(distDir, 'preload.cjs'),
    webRoot: join(repoRoot, 'apps', 'web', 'dist'),
    catalogPath: existsSync(bundledCatalog)
      ? bundledCatalog
      : join(repoRoot, 'apps', 'daemon', 'catalog', 'official.json'),
    assetsDir: join(distDir, 'assets'),
  };
}

function defaultDesktopName(): string {
  const host = hostname().trim();
  const osLabel =
    process.platform === 'win32' ? 'Windows' : process.platform === 'darwin' ? 'Mac' : 'Linux';
  return host ? `${host} · ${osLabel}` : `Quokka · ${osLabel}`;
}

const electronCrypto: SecretCrypto = {
  isAvailable: () => safeStorage.isEncryptionAvailable(),
  encrypt: (plain) => safeStorage.encryptString(plain).toString('base64'),
  decrypt: (encoded) => safeStorage.decryptString(Buffer.from(encoded, 'base64')),
};

interface ActiveConnection {
  mode: DesktopConnectionMode;
  url: string;
  entryUrl: string;
  token: string | undefined;
  remoteOrigin?: string;
  remoteDeviceName?: string;
  sshHost?: string;
  sshPort?: number;
  sshRemotePort?: number;
}

let activeDaemon: ManagedDaemon | undefined;
let activeSshSession: ManagedSshSession | undefined;
let activeConnection: ActiveConnection | undefined;
let mainWindow: BrowserWindow | undefined;
let desktopTray: DesktopTray | undefined;
let eventWatcher: DaemonEventWatcher | undefined;
let desktopIcons: DesktopIcons | undefined;
let profileStore: ProfileStore | undefined;
let pairingAbort: AbortController | undefined;
let sshConnectAbort: AbortController | undefined;
let updateAbort: AbortController | undefined;
let lastAvailableUpdate: Extract<UpdateCheckResult, { status: 'available' }> | undefined;
let cachedBuildInfo: DesktopBuildInfo | undefined;
let pendingDeepLink = findDeepLinkArg(process.argv);
let pendingShowOnReady = false;
let quitting = false;
let restartingDaemon = false;
let recentDaemonCrashes: number[] = [];
let handlingLoadFailure = false;

const MAX_AUTO_RESTARTS = 3;
const RESTART_WINDOW_MS = 60_000;

function installApplicationMenu(): void {
  const isMac = process.platform === 'darwin';
  const template: MenuItemConstructorOptions[] = [
    ...(isMac
      ? [
          {
            label: t('app.name'),
            submenu: [
              { label: t('desktop.menu.hide'), role: 'hide' as const },
              { label: t('desktop.menu.hideOthers'), role: 'hideOthers' as const },
              { label: t('desktop.menu.unhide'), role: 'unhide' as const },
              { type: 'separator' as const },
              {
                label: t('desktop.menu.quit'),
                accelerator: 'Command+Q',
                click: () => {
                  quitting = true;
                  app.quit();
                },
              },
            ],
          },
        ]
      : []),
    {
      label: t('desktop.menu.edit'),
      submenu: [
        { label: t('desktop.menu.undo'), role: 'undo' },
        { label: t('desktop.menu.redo'), role: 'redo' },
        { type: 'separator' },
        { label: t('desktop.menu.cut'), role: 'cut' },
        { label: t('desktop.menu.copy'), role: 'copy' },
        { label: t('desktop.menu.paste'), role: 'paste' },
        { label: t('desktop.menu.selectAll'), role: 'selectAll' },
      ],
    },
    {
      label: t('desktop.menu.view'),
      submenu: [
        {
          label: t('desktop.menu.back'),
          accelerator: isMac ? 'Command+[' : 'Alt+Left',
          click: () => {
            if (mainWindow && !mainWindow.isDestroyed()) navigateHistory(mainWindow, 'back');
          },
        },
        {
          label: t('desktop.menu.forward'),
          accelerator: isMac ? 'Command+]' : 'Alt+Right',
          click: () => {
            if (mainWindow && !mainWindow.isDestroyed()) navigateHistory(mainWindow, 'forward');
          },
        },
        { type: 'separator' },
        { label: t('desktop.menu.reload'), role: 'reload' },
        ...(app.isPackaged
          ? []
          : [{ label: t('desktop.menu.devtools'), role: 'toggleDevTools' as const }]),
      ],
    },
    {
      label: t('desktop.menu.window'),
      submenu: [
        { label: t('desktop.menu.minimize'), role: 'minimize' },
        { label: t('desktop.menu.close'), role: 'close' },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

const smokeOutput = parseArg('--smoke-test=');
const captureDir = parseArg('--capture-dir=');
const stateDirOverride = parseArg('--state-dir=');
const portOverrideRaw = parseArg('--port=');
const portOverride =
  portOverrideRaw !== undefined && /^\d+$/.test(portOverrideRaw)
    ? Number(portOverrideRaw)
    : undefined;

if (process.platform === 'win32') {
  app.setAppUserModelId('com.quokka.desktop');
}

function assertAuthorizedSender(senderUrl: string | undefined): void {
  if (!activeConnection || !senderUrl || !isAllowedOrigin(senderUrl, activeConnection.url)) {
    throw new Error('Unauthorized IPC origin');
  }
}

function applyRemoteAuthInterceptor(remote: { origin: string; token: string } | undefined): void {
  const webRequest = session.defaultSession.webRequest;
  webRequest.onBeforeSendHeaders(null);
  webRequest.onCompleted(null);
  if (!remote) return;

  const filter = { urls: [`${remote.origin}/*`] };
  webRequest.onBeforeSendHeaders(filter, (details, callback) => {
    const requestHeaders = {
      ...details.requestHeaders,
      Authorization: `Bearer ${remote.token}`,
    };
    callback({ requestHeaders });
  });
  webRequest.onCompleted({ urls: [`${remote.origin}/api/*`] }, (details) => {
    if (details.statusCode === 401 && activeConnection?.mode === 'remote') {
      // Remote device credential was revoked: drop stored secret so next launch won't loop on 401.
      profileStore?.resetToLocal();
      eventWatcher?.stop();
    }
  });
}

function startEventWatcher(url: string, token: string | undefined): void {
  eventWatcher?.stop();
  eventWatcher = undefined;
  if (!token || !desktopIcons) return;
  const icons = desktopIcons;
  eventWatcher = new DaemonEventWatcher({
    baseUrl: url,
    token,
    callbacks: {
      onNeedsYouCount: (count) => {
        desktopTray?.setNeedsYouCount(count);
        updateNeedsYouBadge(mainWindow, icons, count);
      },
      onNotify: (payload) => showDesktopNotification(payload),
    },
  });
  eventWatcher.start();
}

function syncTrayConnection(): void {
  if (!activeConnection) return;
  const host =
    activeConnection.mode === 'ssh'
      ? activeConnection.sshHost
      : activeConnection.remoteOrigin
        ? new URL(activeConnection.remoteOrigin).host
        : undefined;
  desktopTray?.setConnection(activeConnection.mode, host);
}

async function teardownActiveConnection(): Promise<void> {
  eventWatcher?.stop();
  eventWatcher = undefined;
  applyRemoteAuthInterceptor(undefined);
  if (desktopIcons) {
    desktopTray?.setNeedsYouCount(0);
    updateNeedsYouBadge(mainWindow, desktopIcons, 0);
  }
  if (activeSshSession) {
    const ssh = activeSshSession;
    activeSshSession = undefined;
    await ssh.stop();
  }
  if (activeDaemon) {
    const daemon = activeDaemon;
    activeDaemon = undefined;
    await daemon.stop();
  }
}

const MAX_DAEMON_LOG_BYTES = 2 * 1024 * 1024;

function openDaemonLogStream(stateDir: string) {
  try {
    const logsDir = join(stateDir, 'logs');
    mkdirSync(logsDir, { recursive: true });
    const logPath = join(logsDir, 'desktop-daemon.log');
    const flags = existsSync(logPath) && statSync(logPath).size > MAX_DAEMON_LOG_BYTES ? 'w' : 'a';
    const stream = createWriteStream(logPath, { flags });
    stream.write(`\n--- Quokka daemon start ${new Date().toISOString()} ---\n`);
    return stream;
  } catch {
    return undefined;
  }
}

async function activateLocal(): Promise<ActiveConnection> {
  await teardownActiveConnection();
  const resources = resolveResources();
  const effectiveStateDir = stateDirOverride ?? defaultStateDir();
  const daemon = await startDesktopDaemon({
    daemonScript: resources.daemonScript,
    webRoot: resources.webRoot,
    catalogPath: resources.catalogPath,
    ...(stateDirOverride ? { stateDir: stateDirOverride } : {}),
    port: portOverride ?? DEFAULT_DAEMON_PORT,
    env: resolveDaemonEnv(process.env),
    forkUtility: (scriptPath, env) => {
      const logStream = openDaemonLogStream(effectiveStateDir);
      const mirrorToConsole = !app.isPackaged || Boolean(smokeOutput);
      const child = utilityProcess.fork(scriptPath, [], {
        env,
        stdio: 'pipe',
        serviceName: 'Quokka Daemon',
      });
      child.stdout?.on('data', (chunk: Buffer) => {
        logStream?.write(chunk);
        if (mirrorToConsole) process.stdout.write(chunk);
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        logStream?.write(chunk);
        if (mirrorToConsole) process.stderr.write(chunk);
      });
      child.once('exit', () => {
        logStream?.end();
      });
      return child;
    },
    onUnexpectedExit: (code) => {
      console.error(`[desktop] managed daemon exited unexpectedly (code ${code})`);
      if (quitting || smokeOutput || restartingDaemon || activeConnection?.mode !== 'managed') {
        return;
      }
      const now = Date.now();
      recentDaemonCrashes = recentDaemonCrashes.filter((ts) => now - ts < RESTART_WINDOW_MS);
      recentDaemonCrashes.push(now);
      if (recentDaemonCrashes.length > MAX_AUTO_RESTARTS) {
        void dialog
          .showMessageBox({
            type: 'error',
            title: t('desktop.error.title'),
            message: t('desktop.error.daemonFailed'),
            buttons: [t('desktop.error.retry'), t('desktop.error.quit')],
            defaultId: 0,
            cancelId: 1,
          })
          .then(({ response }) => {
            if (response === 0) {
              recentDaemonCrashes = [];
              void recoverManagedDaemon();
            } else {
              quitting = true;
              app.quit();
            }
          });
        return;
      }
      void recoverManagedDaemon();
    },
  });
  activeDaemon = daemon;
  activeConnection = {
    mode: daemon.mode,
    url: daemon.url,
    entryUrl: daemon.signInUrl,
    token: daemon.apiToken,
  };
  startEventWatcher(daemon.url, daemon.apiToken);
  syncTrayConnection();
  return activeConnection;
}

async function activateRemote(
  profile: Extract<ConnectionProfile, { mode: 'remote' }>,
): Promise<ActiveConnection> {
  await teardownActiveConnection();
  applyRemoteAuthInterceptor({ origin: profile.origin, token: profile.token });
  activeConnection = {
    mode: 'remote',
    url: profile.origin,
    entryUrl: `${profile.origin}/`,
    token: profile.token,
    remoteOrigin: profile.origin,
    remoteDeviceName: profile.deviceName,
  };
  startEventWatcher(profile.origin, profile.token);
  syncTrayConnection();
  return activeConnection;
}

async function activateSsh(
  profile: Extract<ConnectionProfile, { mode: 'ssh' }>,
  initialTunnel?: SshTunnel,
): Promise<ActiveConnection> {
  await teardownActiveConnection();
  const session = await startSshSession(
    {
      host: profile.host,
      ...(profile.sshPort !== undefined ? { sshPort: profile.sshPort } : {}),
      remotePort: profile.remotePort,
      token: profile.token,
      env: resolveDaemonEnv(process.env),
      onUnauthorized: () => {
        if (activeConnection?.mode === 'ssh') {
          profileStore?.resetToLocal();
          eventWatcher?.stop();
        }
      },
      onReconnectExhausted: () => {
        if (!quitting && activeConnection?.mode === 'ssh') {
          void handleMainLoadFailed(activeConnection.entryUrl);
        }
      },
    },
    initialTunnel,
  );
  activeSshSession = session;
  activeConnection = {
    mode: 'ssh',
    url: session.url,
    entryUrl: `${session.url}/`,
    token: profile.token,
    remoteDeviceName: profile.deviceName,
    sshHost: profile.host,
    ...(profile.sshPort !== undefined ? { sshPort: profile.sshPort } : {}),
    sshRemotePort: profile.remotePort,
  };
  startEventWatcher(session.url, profile.token);
  syncTrayConnection();
  return activeConnection;
}

async function recoverManagedDaemon(): Promise<void> {
  if (restartingDaemon || quitting) return;
  restartingDaemon = true;
  try {
    await new Promise((r) => setTimeout(r, 800));
    if (quitting) return;
    const conn = await activateLocal();
    if (mainWindow && !mainWindow.isDestroyed()) {
      await mainWindow.loadURL(conn.entryUrl);
    }
  } catch (err) {
    console.error('[desktop] failed to recover managed daemon:', err);
  } finally {
    restartingDaemon = false;
  }
}

async function handleMainLoadFailed(failedUrl: string): Promise<void> {
  if (smokeOutput || quitting || handlingLoadFailure) return;
  if (activeConnection?.mode !== 'remote' && activeConnection?.mode !== 'ssh') return;
  const isSsh = activeConnection.mode === 'ssh';
  const origin = activeConnection.remoteOrigin ?? activeConnection.url;
  const sshHost = activeConnection.sshHost ?? '';
  handlingLoadFailure = true;
  try {
    const { response } = await dialog.showMessageBox({
      type: 'error',
      title: isSsh ? t('desktop.error.sshFailedTitle') : t('desktop.error.remoteFailedTitle'),
      message: isSsh
        ? t('desktop.error.sshFailedBody', { host: sshHost })
        : t('desktop.error.remoteFailedBody', { origin }),
      buttons: [
        t('desktop.error.retry'),
        t('desktop.connection.switchLocal'),
        t('desktop.error.quit'),
      ],
      defaultId: 0,
      cancelId: 2,
    });
    if (response === 0) {
      if (isSsh && activeSshSession) {
        await activeSshSession.ensureConnected();
      }
      if (mainWindow && !mainWindow.isDestroyed() && activeConnection) {
        void mainWindow.loadURL(failedUrl || activeConnection.entryUrl);
      }
    } else if (response === 1) {
      await switchConnectionToLocal();
    } else {
      quitting = true;
      app.quit();
    }
  } finally {
    handlingLoadFailure = false;
  }
}

async function switchConnectionToLocal(): Promise<void> {
  pairingAbort?.abort();
  sshConnectAbort?.abort();
  profileStore?.resetToLocal();
  const conn = await activateLocal();
  if (mainWindow && !mainWindow.isDestroyed()) {
    await mainWindow.loadURL(conn.entryUrl);
  }
}

function showAndFocusWindow(route?: string): void {
  if (!mainWindow || mainWindow.isDestroyed()) {
    if (!activeConnection || !desktopIcons) {
      pendingShowOnReady = true;
      if (route) pendingDeepLink = route;
      return;
    }
    const resources = resolveResources();
    mainWindow = createMainWindow({
      getAllowedOrigin: () => activeConnection?.url ?? '',
      initialUrl: activeConnection.entryUrl,
      preloadPath: resources.preloadPath,
      stateFilePath: join(app.getPath('userData'), 'window-state.json'),
      icons: desktopIcons,
      isQuitting: () => quitting,
      hideOnClose: !smokeOutput,
      onLoadFailed: (url) => void handleMainLoadFailed(url),
    });
    if (eventWatcher) {
      updateNeedsYouBadge(mainWindow, desktopIcons, eventWatcher.needsYouCount);
    }
  }
  pendingShowOnReady = false;
  revealMainWindow(mainWindow);
  if (route) {
    navigateWindow(mainWindow, route);
  }
}

function shouldSuppressNotification(route: string): boolean {
  const visibleAndFocused = Boolean(
    mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible() && mainWindow.isFocused(),
  );
  if (!visibleAndFocused || !mainWindow) return false;
  return shouldSuppressDesktopNotification(mainWindow.webContents.getURL(), route, true);
}

function showDesktopNotification(payload: DesktopNotificationPayload): void {
  if (smokeOutput || !Notification.isSupported()) return;
  if (shouldSuppressNotification(payload.route)) return;
  const options = buildElectronNotificationOptions(payload, process.platform);
  const notification = new Notification({
    ...options,
    ...(desktopIcons && !desktopIcons.windowIcon.isEmpty()
      ? { icon: desktopIcons.windowIcon }
      : {}),
  });
  const openTarget = () => {
    showAndFocusWindow(payload.route);
  };
  // Notifications only open the app at the target item; never perform approve/deny here.
  notification.on('click', openTarget);
  notification.on('action', openTarget);
  notification.show();
}

function registerProtocolClient(): void {
  if (smokeOutput) return;
  if (process.defaultApp && process.argv.length >= 2) {
    app.setAsDefaultProtocolClient('quokka', process.execPath, [resolve(process.argv[1]!)]);
  } else {
    app.setAsDefaultProtocolClient('quokka');
  }
}

const gotLock = smokeOutput ? true : app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', (_event, argv) => {
    const route = findDeepLinkArg(argv);
    showAndFocusWindow(route);
  });

  app.on('open-url', (event, rawUrl) => {
    event.preventDefault();
    const route = parseDeepLink(rawUrl);
    if (!route) return;
    if (mainWindow) {
      showAndFocusWindow(route);
    } else {
      pendingDeepLink = route;
    }
  });

  function getBuildInfo(): DesktopBuildInfo {
    cachedBuildInfo ??= readDesktopBuildInfo(distDir, app.getVersion());
    return cachedBuildInfo;
  }

  function sendUpdateProgress(progress: DesktopUpdateProgress): void {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('desktop:update-progress', progress);
    }
  }

  ipcMain.handle('desktop:info', (event): DesktopInfo => {
    assertAuthorizedSender(event.senderFrame?.url);
    const conn = activeConnection!;
    const buildInfo = getBuildInfo();
    return {
      platform: process.platform,
      version: buildInfo.version,
      ...(buildInfo.commit ? { commit: buildInfo.commit } : {}),
      daemonMode: conn.mode,
      url: conn.url,
      ...(conn.remoteOrigin ? { remoteOrigin: conn.remoteOrigin } : {}),
      ...(conn.remoteDeviceName ? { remoteDeviceName: conn.remoteDeviceName } : {}),
      ...(conn.sshHost ? { sshHost: conn.sshHost } : {}),
      ...(conn.sshPort !== undefined ? { sshPort: conn.sshPort } : {}),
      ...(conn.sshRemotePort !== undefined ? { sshRemotePort: conn.sshRemotePort } : {}),
      defaultDeviceName: defaultDesktopName(),
      titleBar: titleBarKindOf(process.platform),
      autoStart: getAutoStart(process.platform, app),
    };
  });

  ipcMain.handle('desktop:set-auto-start', (event, enabled: unknown): boolean => {
    assertAuthorizedSender(event.senderFrame?.url);
    if (typeof enabled !== 'boolean') throw new Error('Invalid autoStart value');
    return setAutoStart(enabled, process.platform, app, process.execPath);
  });

  ipcMain.handle('desktop:check-updates', async (event): Promise<UpdateCheckResult> => {
    assertAuthorizedSender(event.senderFrame?.url);
    const buildInfo = getBuildInfo();
    const result = await checkLatestRelease(buildInfo.version, {
      ...(buildInfo.commit ? { currentCommit: buildInfo.commit } : {}),
      ...(buildInfo.builtAt ? { currentBuiltAt: buildInfo.builtAt } : {}),
      platform: process.platform,
      arch: process.arch,
      isPackaged: app.isPackaged,
      isPortable: Boolean(process.env['PORTABLE_EXECUTABLE_FILE']),
      execPath: process.execPath,
      fetch: (url, init) => net.fetch(url, init) as Promise<FetchResponseLike>,
      ghReadAsset: readAssetWithGh,
    });
    lastAvailableUpdate = result.status === 'available' ? result : undefined;
    return result;
  });

  ipcMain.handle('desktop:install-update', async (event): Promise<DesktopUpdateInstallResult> => {
    assertAuthorizedSender(event.senderFrame?.url);
    if (updateAbort) {
      return { ok: false, message: t('desktop.settings.updateDownloadFailed') };
    }
    const pending = lastAvailableUpdate;
    if (!pending || !pending.canInstall || !pending.artifact) {
      return { ok: false, message: t('desktop.settings.updateNotReady') };
    }
    const buildInfo = getBuildInfo();
    const abort = new AbortController();
    updateAbort = abort;
    try {
      const { installerPath } = await downloadDesktopUpdate(pending.artifact, {
        downloadDir: join(app.getPath('temp'), 'quokka-updates'),
        currentVersion: buildInfo.version,
        fetch: (url, init) => net.fetch(url, init) as Promise<FetchResponseLike>,
        ghDownloadStream: streamDownloadWithGh,
        signal: abort.signal,
        onProgress: (progress) => sendUpdateProgress(progress),
      });
      sendUpdateProgress({ phase: 'launching' });
      if (process.platform === 'darwin') {
        const targetAppPath = resolveMacAppBundlePath(process.execPath);
        if (!targetAppPath || !isMacAppBundleUpdatable(process.execPath)) {
          throw new Error(t('desktop.settings.updateLaunchFailed'));
        }
        const { stagedAppPath, stagingRoot } = await stageMacAppUpdate(
          installerPath,
          targetAppPath,
          { stagingBaseDir: join(app.getPath('temp'), 'quokka-updates-staging') },
        );
        if (abort.signal.aborted) {
          rmSync(stagingRoot, { recursive: true, force: true });
          throw new Error(t('desktop.settings.updateDownloadFailed'));
        }
        launchMacAppUpdater({
          pid: process.pid,
          targetAppPath,
          stagedAppPath,
          stagingRoot,
        });
      } else {
        launchWindowsNsisInstaller(installerPath);
      }
      setTimeout(() => {
        quitting = true;
        app.quit();
      }, 150).unref();
      return { ok: true, installerPath };
    } catch (err) {
      console.error('[desktop] update install failed:', err);
      const msg =
        err instanceof Error &&
        (err.message === t('desktop.settings.updateChecksumMismatch') ||
          err.message === t('desktop.settings.updateLaunchFailed') ||
          err.message === t('desktop.settings.updateDownloadFailed'))
          ? err.message
          : t('desktop.settings.updateDownloadFailed');
      return { ok: false, message: msg };
    } finally {
      if (updateAbort === abort) {
        updateAbort = undefined;
      }
    }
  });

  ipcMain.handle('desktop:open-external', async (event, rawUrl: unknown): Promise<void> => {
    assertAuthorizedSender(event.senderFrame?.url);
    if (typeof rawUrl !== 'string' || !isSafeExternalUrl(rawUrl)) {
      throw new Error('Disallowed external URL');
    }
    await shell.openExternal(rawUrl);
  });

  ipcMain.handle(
    'desktop:pair-remote',
    async (event, payload: unknown): Promise<PairRemoteResult> => {
      assertAuthorizedSender(event.senderFrame?.url);
      const { rawUrl, deviceName } = (payload ?? {}) as { rawUrl?: unknown; deviceName?: unknown };
      if (typeof rawUrl !== 'string') {
        return { ok: false, status: 'error', message: t('desktop.connection.badLink') };
      }
      if (!electronCrypto.isAvailable()) {
        return { ok: false, status: 'error', message: t('desktop.connection.cryptoUnavailable') };
      }
      pairingAbort?.abort();
      const abort = new AbortController();
      pairingAbort = abort;

      const outcome = await pairWithRemoteServer({
        rawUrl,
        deviceName:
          typeof deviceName === 'string' && deviceName.trim() ? deviceName : defaultDesktopName(),
        allowHttp: process.env['QUOKKA_DEV_LOCAL_PAIRING'] === '1',
        signal: abort.signal,
        fetch: (url, init) => net.fetch(url, init),
      });
      if (pairingAbort === abort) pairingAbort = undefined;

      if (outcome.status !== 'allowed') {
        return {
          ok: false,
          status: outcome.status,
          ...(outcome.status === 'error' ? { message: outcome.message } : {}),
        };
      }

      const remoteProfile: Extract<ConnectionProfile, { mode: 'remote' }> = {
        mode: 'remote',
        origin: outcome.origin,
        deviceName: outcome.deviceName,
        ...(outcome.deviceId ? { deviceId: outcome.deviceId } : {}),
        token: outcome.token,
      };
      profileStore?.save(remoteProfile);
      const conn = await activateRemote(remoteProfile);
      if (mainWindow && !mainWindow.isDestroyed()) {
        await mainWindow.loadURL(conn.entryUrl);
      }
      return { ok: true, origin: outcome.origin, deviceName: outcome.deviceName };
    },
  );

  ipcMain.handle('desktop:cancel-remote-pairing', (event): void => {
    assertAuthorizedSender(event.senderFrame?.url);
    pairingAbort?.abort();
    pairingAbort = undefined;
  });

  ipcMain.handle('desktop:list-ssh-hosts', (event): string[] => {
    assertAuthorizedSender(event.senderFrame?.url);
    return listSshConfigHosts();
  });

  ipcMain.handle(
    'desktop:connect-ssh',
    async (event, payload: unknown): Promise<ConnectSshResult> => {
      assertAuthorizedSender(event.senderFrame?.url);
      const raw = (payload ?? {}) as Partial<ConnectSshInput>;
      const host = validateSshHost(raw.host);
      if (!host) {
        return { ok: false, status: 'error', message: t('desktop.connection.sshBadHost') };
      }
      const remotePort =
        raw.remotePort === undefined ? DEFAULT_REMOTE_DAEMON_PORT : validatePort(raw.remotePort);
      const sshPort = raw.sshPort === undefined ? undefined : validatePort(raw.sshPort);
      if (!remotePort || (raw.sshPort !== undefined && !sshPort)) {
        return { ok: false, status: 'error', message: t('desktop.connection.sshBadPort') };
      }
      if (!electronCrypto.isAvailable()) {
        return { ok: false, status: 'error', message: t('desktop.connection.cryptoUnavailable') };
      }

      sshConnectAbort?.abort();
      const abort = new AbortController();
      sshConnectAbort = abort;

      const deviceName =
        typeof raw.deviceName === 'string' && raw.deviceName.trim()
          ? raw.deviceName.trim().slice(0, 60)
          : defaultDesktopName();
      const env = resolveDaemonEnv(process.env);

      // Step 1: open the SSH tunnel and verify /api/health on the remote daemon port first.
      const tunnelResult = await openSshTunnel({
        host,
        ...(sshPort !== undefined ? { sshPort } : {}),
        remotePort,
        env,
        signal: abort.signal,
      });
      if (!tunnelResult.ok) {
        if (sshConnectAbort === abort) sshConnectAbort = undefined;
        return tunnelResult.code === 'cancelled'
          ? { ok: false, status: 'cancelled' }
          : { ok: false, status: 'error', message: tunnelResult.message };
      }

      // Step 2: issue a dedicated audited `qkd_` device credential on the remote host.
      const issued = await issueRemoteSshCredential({
        host,
        ...(sshPort !== undefined ? { sshPort } : {}),
        remotePort,
        deviceName,
        env,
        signal: abort.signal,
      });
      if (sshConnectAbort === abort) sshConnectAbort = undefined;
      if (!issued.ok) {
        await tunnelResult.tunnel.stop();
        return issued.code === 'cancelled'
          ? { ok: false, status: 'cancelled' }
          : { ok: false, status: 'error', message: issued.message };
      }

      const sshProfile: Extract<ConnectionProfile, { mode: 'ssh' }> = {
        mode: 'ssh',
        host,
        ...(sshPort !== undefined ? { sshPort } : {}),
        remotePort,
        deviceName: issued.deviceName,
        deviceId: issued.deviceId,
        token: issued.token,
      };
      try {
        profileStore?.save(sshProfile);
        const conn = await activateSsh(sshProfile, tunnelResult.tunnel);
        if (mainWindow && !mainWindow.isDestroyed()) {
          await mainWindow.loadURL(conn.entryUrl);
        }
        return { ok: true, host, remotePort, deviceName: issued.deviceName };
      } catch (err) {
        await tunnelResult.tunnel.stop();
        return {
          ok: false,
          status: 'error',
          message: err instanceof Error ? err.message : t('desktop.connection.sshFailed', { host }),
        };
      }
    },
  );

  ipcMain.handle('desktop:cancel-ssh-connect', (event): void => {
    assertAuthorizedSender(event.senderFrame?.url);
    sshConnectAbort?.abort();
    sshConnectAbort = undefined;
  });

  ipcMain.handle('desktop:switch-local', async (event): Promise<void> => {
    assertAuthorizedSender(event.senderFrame?.url);
    await switchConnectionToLocal();
  });

  ipcMain.handle(
    'desktop:pick-directory',
    async (event, rawOptions: unknown): Promise<PickDirectoryResult> => {
      assertAuthorizedSender(event.senderFrame?.url);
      if (
        !activeConnection ||
        (activeConnection.mode !== 'managed' && activeConnection.mode !== 'attached')
      ) {
        return { canceled: true };
      }
      const opts =
        rawOptions && typeof rawOptions === 'object'
          ? (rawOptions as { title?: unknown; defaultPath?: unknown })
          : {};
      const dialogOptions: Electron.OpenDialogOptions = {
        properties: ['openDirectory'],
        ...(typeof opts.title === 'string' && opts.title.trim()
          ? { title: opts.title.trim().slice(0, 120) }
          : {}),
        ...(typeof opts.defaultPath === 'string' &&
        opts.defaultPath.trim() &&
        existsSync(opts.defaultPath.trim())
          ? { defaultPath: opts.defaultPath.trim() }
          : {}),
      };
      const result =
        mainWindow && !mainWindow.isDestroyed()
          ? await dialog.showOpenDialog(mainWindow, dialogOptions)
          : await dialog.showOpenDialog(dialogOptions);
      if (result.canceled || result.filePaths.length === 0) return { canceled: true };
      return { canceled: false, path: result.filePaths[0]! };
    },
  );

  // The page names a task, never a path, so it can only ever open a folder Quokka made.
  ipcMain.handle('desktop:open-task-folder', async (event, taskId: unknown): Promise<boolean> => {
    assertAuthorizedSender(event.senderFrame?.url);
    if (activeConnection?.mode !== 'managed' && activeConnection?.mode !== 'attached') return false;
    const folder = taskFolder(stateDirOverride ?? defaultStateDir(), taskId);
    return folder !== undefined && (await shell.openPath(folder)) === '';
  });

  let smokeAppearance: DesktopAppearance = { ...DEFAULT_DESKTOP_APPEARANCE };
  let smokeAppearancePersisted = false;

  ipcMain.handle('desktop:get-appearance', (event): DesktopAppearanceSnapshot => {
    assertAuthorizedSender(event.senderFrame?.url);
    if (smokeOutput) {
      return { appearance: { ...smokeAppearance }, persisted: smokeAppearancePersisted };
    }
    return loadDesktopAppearance(join(app.getPath('userData'), 'appearance.json'));
  });

  ipcMain.handle('desktop:set-appearance', (event, rawPatch: unknown): DesktopAppearance => {
    assertAuthorizedSender(event.senderFrame?.url);
    const patch =
      rawPatch && typeof rawPatch === 'object' ? (rawPatch as Partial<DesktopAppearance>) : {};
    let next: DesktopAppearance;
    if (smokeOutput) {
      next = normalizeDesktopAppearance({ ...smokeAppearance, ...patch }, smokeAppearance);
      smokeAppearance = next;
      smokeAppearancePersisted = true;
    } else {
      next = saveDesktopAppearance(join(app.getPath('userData'), 'appearance.json'), patch);
    }
    nativeTheme.themeSource = next.theme;
    if (mainWindow) syncWindowTheme(mainWindow);
    return next;
  });

  ipcMain.handle('desktop:set-theme-source', (event, rawSource: unknown): ThemeSource => {
    assertAuthorizedSender(event.senderFrame?.url);
    const source: ThemeSource = isThemeSource(rawSource) ? rawSource : 'system';
    nativeTheme.themeSource = source;
    if (smokeOutput) {
      smokeAppearance = { ...smokeAppearance, theme: source };
      smokeAppearancePersisted = true;
    } else {
      saveThemeSource(join(app.getPath('userData'), 'appearance.json'), source);
    }
    if (mainWindow) syncWindowTheme(mainWindow);
    return source;
  });

  ipcMain.on('desktop:set-overlay-active', (event, active: unknown): void => {
    assertAuthorizedSender(event.senderFrame?.url);
    if (mainWindow) setWindowOverlayScrim(mainWindow, active === true);
  });

  const boot = async (): Promise<void> => {
    installApplicationMenu();
    if (!smokeOutput) {
      nativeTheme.themeSource = loadThemeSource(join(app.getPath('userData'), 'appearance.json'));
    }
    const resources = resolveResources();
    desktopIcons = loadDesktopIcons(resources.assetsDir);
    profileStore = new ProfileStore(join(app.getPath('userData'), 'profile.json'), electronCrypto);
    registerProtocolClient();

    const saved = smokeOutput ? ({ mode: 'local' } as const) : profileStore.load();
    const startHidden = process.argv.includes('--hidden');
    const shouldShowEarly = !smokeOutput && (!startHidden || pendingShowOnReady);
    const startupLabel =
      saved.mode === 'ssh'
        ? t('desktop.startup.ssh', { host: saved.host })
        : saved.mode === 'remote'
          ? t('desktop.startup.remote')
          : t('desktop.startup.local');

    if (shouldShowEarly) {
      pendingShowOnReady = false;
      mainWindow = createMainWindow({
        getAllowedOrigin: () => activeConnection?.url ?? '',
        initialUrl: startupPageDataUrl(startupLabel, nativeTheme.shouldUseDarkColors),
        preloadPath: resources.preloadPath,
        stateFilePath: join(app.getPath('userData'), 'window-state.json'),
        icons: desktopIcons,
        isQuitting: () => quitting,
        hideOnClose: true,
        show: true,
        onLoadFailed: (url) => void handleMainLoadFailed(url),
      });
    }

    let conn: ActiveConnection;
    if (saved.mode === 'remote') {
      conn = await activateRemote(saved);
    } else if (saved.mode === 'ssh') {
      try {
        conn = await activateSsh(saved);
      } catch (err) {
        console.error('[desktop] failed to connect saved SSH profile on boot:', err);
        const { response } = await dialog.showMessageBox({
          type: 'error',
          title: t('desktop.error.sshFailedTitle'),
          message: t('desktop.error.sshFailedBody', { host: saved.host }),
          buttons: [
            t('desktop.error.retry'),
            t('desktop.connection.switchLocal'),
            t('desktop.error.quit'),
          ],
          defaultId: 0,
          cancelId: 2,
        });
        if (response === 0) {
          throw err;
        }
        if (response === 1) {
          profileStore.resetToLocal();
          if (mainWindow && !mainWindow.isDestroyed()) {
            void mainWindow.loadURL(
              startupPageDataUrl(t('desktop.startup.local'), nativeTheme.shouldUseDarkColors),
            );
          }
          conn = await activateLocal();
        } else {
          quitting = true;
          app.quit();
          return;
        }
      }
    } else {
      conn = await activateLocal();
    }

    if (mainWindow && !mainWindow.isDestroyed()) {
      void mainWindow.loadURL(conn.entryUrl);
    } else {
      const shouldShow = !smokeOutput && (!startHidden || pendingShowOnReady);
      pendingShowOnReady = false;
      mainWindow = createMainWindow({
        getAllowedOrigin: () => activeConnection?.url ?? '',
        initialUrl: conn.entryUrl,
        preloadPath: resources.preloadPath,
        stateFilePath: join(app.getPath('userData'), 'window-state.json'),
        icons: desktopIcons,
        isQuitting: () => quitting,
        hideOnClose: !smokeOutput,
        show: shouldShow,
        onLoadFailed: (url) => void handleMainLoadFailed(url),
      });
    }

    if (!smokeOutput) {
      const host =
        conn.mode === 'ssh'
          ? conn.sshHost
          : conn.remoteOrigin
            ? new URL(conn.remoteOrigin).host
            : undefined;
      desktopTray = new DesktopTray(
        desktopIcons,
        conn.mode,
        {
          onOpen: () => showAndFocusWindow(),
          onOpenNeedsYou: () => showAndFocusWindow('/today'),
          onSwitchLocal: () => void switchConnectionToLocal(),
          onQuit: () => {
            quitting = true;
            app.quit();
          },
        },
        host,
      );
    }

    if (pendingDeepLink && !smokeOutput) {
      const target = pendingDeepLink;
      pendingDeepLink = undefined;
      navigateWindow(mainWindow, target);
    }

    if (smokeOutput && activeConnection) {
      const targetConn = activeConnection;
      const win = mainWindow;
      const onFinish = async () => {
        const currentUrl = win.webContents.getURL();
        if (!currentUrl.startsWith(targetConn.url) || currentUrl.includes('/api/session')) return;
        win.webContents.off('did-finish-load', onFinish);
        try {
          if (captureDir) {
            mkdirSync(captureDir, { recursive: true });
            const snap = async (
              name: string,
              route: string,
              themeSource: 'light' | 'dark',
              width: number,
              height: number,
            ) => {
              nativeTheme.themeSource = themeSource;
              win.setContentSize(width, height);
              navigateWindow(win, route);
              await new Promise((r) => setTimeout(r, 450));
              const image = await win.webContents.capturePage();
              writeFileSync(join(captureDir, `${name}.png`), image.toPNG());
            };
            await snap('desktop-settings-light', '/settings', 'light', 1280, 820);
            await snap('desktop-settings-dark', '/settings', 'dark', 1280, 820);
            await snap('narrow-assistant-light', '/assistant', 'light', 420, 760);
            await snap('narrow-assistant-dark', '/assistant', 'dark', 420, 760);
            nativeTheme.themeSource = 'system';
            win.setContentSize(1280, 820);
          }
          navigateWindow(win, '/settings');
          await new Promise((r) => setTimeout(r, 250));
          const check = (await win.webContents.executeJavaScript(`(async () => {
            const hasBridge = typeof window.quokkaDesktop === 'object' && window.quokkaDesktop !== null;
            const info = hasBridge ? await window.quokkaDesktop.getInfo() : null;
            const res = await fetch('/api/settings');
            const settings = res.ok ? await res.json() : null;
            const modelsRes = await fetch('/api/settings/models?provider=deepseek');
            const models = modelsRes.ok ? await modelsRes.json() : null;
            const pollSignIn = async (provider, pred) => {
              for (let i = 0; i < 60; i++) {
                const r = await fetch('/api/settings');
                const j = r.ok ? await r.json() : null;
                const s = j?.assistant?.signIn;
                if (s?.provider === provider && pred(s)) return s;
                await new Promise((res) => setTimeout(res, 50));
              }
              return null;
            };
            let openaiSignIn = null;
            try {
              const start = await fetch('/api/settings/assistant/signin', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ provider: 'openai' }),
              });
              if (start.ok) {
                openaiSignIn = await pollSignIn('openai', (s) => s.step !== 'starting');
              }
            } finally {
              await fetch('/api/settings/assistant/signin', { method: 'DELETE' }).catch(() => {});
            }
            const openaiSignInOk =
              openaiSignIn?.step === 'link'
                ? typeof openaiSignIn.url === 'string' && openaiSignIn.url.startsWith('https://auth.openai.com/')
                : openaiSignIn?.step === 'failed' &&
                  typeof openaiSignIn.detail === 'string' &&
                  /Port 1455 is in use/.test(openaiSignIn.detail) &&
                  !/Cannot find module|ERR_MODULE_NOT_FOUND/.test(openaiSignIn.detail);
            return {
              title: document.title,
              pathname: window.location.pathname,
              hasBridge,
              titleBar: hasBridge ? window.quokkaDesktop.titleBar : null,
              info,
              settingsStatus: res.status,
              modelsStatus: modelsRes.status,
              modelsCount: Array.isArray(models) ? models.length : 0,
              openaiSignInStep: openaiSignIn?.step ?? null,
              openaiSignInOk,
            };
          })()`)) as Record<string, unknown>;
          writeFileSync(
            smokeOutput,
            JSON.stringify(
              {
                ok:
                  check['hasBridge'] === true &&
                  check['settingsStatus'] === 200 &&
                  check['modelsStatus'] === 200 &&
                  Number(check['modelsCount']) > 0 &&
                  check['openaiSignInOk'] === true &&
                  check['pathname'] === '/settings',
                electron: process.versions.electron,
                node: process.versions.node,
                daemonMode: targetConn.mode,
                url: targetConn.url,
                watcherStarted: Boolean(eventWatcher),
                ...check,
              },
              null,
              2,
            ),
          );
          quitting = true;
          app.quit();
        } catch (err) {
          writeFileSync(
            smokeOutput,
            JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }),
          );
          app.exit(1);
        }
      };
      win.webContents.on('did-finish-load', onFinish);
    }
  };

  app.whenReady().then(async () => {
    powerMonitor.on('resume', () => {
      if (!quitting && activeConnection?.mode === 'ssh' && activeSshSession) {
        void activeSshSession.ensureConnected();
      }
    });
    while (true) {
      try {
        await boot();
        return;
      } catch (err) {
        if (quitting) return;
        const detail = err instanceof Error ? err.message : String(err);
        console.error('[desktop] boot failed:', err);
        if (smokeOutput) {
          writeFileSync(smokeOutput, JSON.stringify({ ok: false, error: detail }, null, 2));
          app.exit(1);
          return;
        }
        // When an SSH boot retry was requested from the SSH dialog above, retry directly without
        // showing the generic local-daemon failure dialog.
        if (profileStore?.load().mode === 'ssh') {
          continue;
        }
        const { response } = await dialog.showMessageBox({
          type: 'error',
          title: t('desktop.error.title'),
          message: t('desktop.error.daemonFailed'),
          buttons: [t('desktop.error.retry'), t('desktop.error.quit')],
          defaultId: 0,
          cancelId: 1,
        });
        if (response !== 0) {
          quitting = true;
          app.quit();
          return;
        }
      }
    }
  });

  app.on('activate', () => {
    showAndFocusWindow();
  });

  app.on('window-all-closed', () => {
    if (quitting && process.platform !== 'darwin') {
      app.quit();
    }
  });

  app.on('before-quit', (event) => {
    const hasAsyncCleanup = Boolean(activeDaemon || activeSshSession);
    if (quitting && !hasAsyncCleanup) return;
    quitting = true;
    pairingAbort?.abort();
    sshConnectAbort?.abort();
    updateAbort?.abort();
    desktopTray?.destroy();
    desktopTray = undefined;
    if (!hasAsyncCleanup) {
      eventWatcher?.stop();
      return;
    }
    event.preventDefault();
    void teardownActiveConnection().finally(() => {
      app.quit();
    });
  });
}
