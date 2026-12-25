// Settings → Devices (DESIGN 2: devices live in Settings; PRODUCT 6): the remote connections, the
// paired devices, and pairing a new one. Allowing, removing and turning the connection on or off
// are the user's own presses; each is recorded in the audit trail below. Cloudflare's setup form
// stays collapsed until needed so the resting Settings screen stays calm (DESIGN 1.1).
import {
  closePairing,
  decidePairing,
  devicesSetup,
  openPairing,
  removeDevice,
  setConnection,
} from '@quokka/client-core';
import type {
  Connector,
  ConnectorName,
  Device,
  DevicesSetup,
  OpenedPairing,
} from '@quokka/protocol';
import { t, type StringKey } from '@quokka/strings';
import { DeviceMobile, Globe, Monitor } from '@phosphor-icons/react';
import { useEffect, useId, useState } from 'react';
import { LinkButton } from '../components/parts.tsx';
import { QrCode } from '../components/qr-code.tsx';
import {
  Alert,
  Button,
  cardClass,
  ConfirmDialog,
  CopyButton,
  fieldClass,
  MetaLine,
  noteClass,
  Switch,
  WorkingRing,
} from '../components/ui.tsx';
import { desktopBridge, type DesktopInfo } from '../lib/desktop.ts';
import { relativeTime } from '../lib/time.ts';
import { useNow } from '../lib/use-now.ts';

type Result = { ok: true } | { ok: false; status: number; message?: string };
const problem = (result: Result) =>
  result.ok
    ? undefined
    : result.status === 0
      ? t('needsYou.actOffline')
      : (result.message ?? t('settings.failed'));

/** One press that calls the daemon, with its own busy state and error. */
function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const run = <T,>(work: () => Promise<Result & { value?: T }>, done?: (value: T) => void) => {
    setBusy(true);
    setError(undefined);
    void work().then((result) => {
      setBusy(false);
      setError(problem(result));
      if (result.ok && done) done((result as { value: T }).value);
    });
  };
  return { busy, error, run };
}

const TAILSCALE_DOWNLOAD = 'https://tailscale.com/download';
const TAILSCALE_DNS = 'https://login.tailscale.com/admin/dns';

/** Tailscale: what it needs next, in one line and one action (DESIGN 1.5). */
function TailscaleRow({ connector }: { connector: Connector }) {
  const { busy, error, run } = useAction();
  const turn = (on: boolean) => run(() => setConnection(connector.name, on));
  const recheck = () => run(() => devicesSetup());
  const { status } = connector;
  return (
    <div className={`${cardClass} flex flex-col gap-3 px-4 py-4`}>
      <div className="flex flex-wrap items-start gap-3">
        <div className="flex min-w-0 flex-1 basis-48 flex-col gap-1">
          <span className="font-medium">{t('settings.devices.tailscale')}</span>
          <span className={noteClass}>{t(`settings.devices.status.${status}`)}</span>
          {status === 'on' && connector.url && (
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-mono text-secondary break-words [overflow-wrap:anywhere]">
                {connector.url}
              </span>
              <CopyButton
                text={connector.url}
                label={t('settings.devices.copyUrl')}
                copiedLabel={t('settings.devices.copied')}
                className="min-h-11 rounded-button px-2 text-caption text-text-secondary hover:bg-surface-sunken hover:text-text-primary"
              />
            </div>
          )}
        </div>
        {status === 'missing' && (
          <LinkButton href={TAILSCALE_DOWNLOAD} external>
            {t('settings.devices.install')}
          </LinkButton>
        )}
        {status === 'noHttps' && (
          <LinkButton href={TAILSCALE_DNS} external>
            {t('settings.devices.openAdmin')}
          </LinkButton>
        )}
        {(status === 'missing' || status === 'stopped' || status === 'noHttps') && (
          <Button
            variant="secondary"
            loading={busy}
            loadingLabel={t('common.checking')}
            onClick={recheck}
          >
            {t('settings.devices.recheck')}
          </Button>
        )}
        {(status === 'off' || status === 'failed') && (
          <Button
            variant="secondary"
            loading={busy}
            loadingLabel={t('common.enabling')}
            onClick={() => turn(true)}
          >
            {t('settings.devices.turnOn')}
          </Button>
        )}
        {status === 'on' && (
          <Button
            variant="secondary"
            loading={busy}
            loadingLabel={t('common.disabling')}
            onClick={() => turn(false)}
          >
            {t('settings.devices.turnOff')}
          </Button>
        )}
      </div>
      {connector.public && <PublicNote text={t('settings.devices.public')} />}
      {connector.reason && (
        <p className="max-h-36 overflow-y-auto text-caption [overflow-wrap:anywhere] text-text-muted">
          {connector.reason}
        </p>
      )}
      <Alert message={error} />
    </div>
  );
}

/** Reachable from the whole internet, or readable by someone else: never only a color (DESIGN 5). */
function PublicNote({ text }: { text: string }) {
  return (
    <p className="flex items-start gap-2 rounded-button bg-status-needs-you-soft px-3 py-2 text-secondary text-text-primary">
      <Globe aria-hidden size={16} className="mt-1 shrink-0 text-status-needs-you" />
      {text}
    </p>
  );
}

const CLOUDFLARED_DOWNLOAD =
  'https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/';
const CLOUDFLARE_GUIDE =
  'https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/get-started/create-remote-tunnel/';

const CLOUDFLARE_STATUS = {
  missing: 'settings.devices.cloudflare.status.missing',
  off: 'settings.devices.cloudflare.status.off',
  on: 'settings.devices.cloudflare.status.on',
  stopped: 'settings.devices.cloudflare.status.stopped',
  failed: 'settings.devices.cloudflare.status.failed',
} as const;

/**
 * Cloudflare Tunnel (PRODUCT 6): off until the user turns it on, and collapsed while unused so the
 * resting Settings page stays calm. Whenever opened for configuration or turned on, it clearly says
 * that Cloudflare can read what it carries and that the hostname is open to the whole internet.
 */
function CloudflareRow({ connector }: { connector: Connector }) {
  const { busy, error, run } = useAction();
  const [validationError, setValidationError] = useState<string | undefined>();
  const [hostname, setHostname] = useState(connector.hostname ?? '');
  const [token, setToken] = useState('');
  const turnedOn = connector.public;
  const [expanded, setExpanded] = useState(() => turnedOn || connector.status === 'failed');
  const ids = { hostname: useId(), token: useId(), hint: useId() };
  const { status } = connector;
  // Sync hostname when changed from another device.
  useEffect(() => {
    if (connector.hostname !== undefined) setHostname(connector.hostname);
  }, [connector.hostname]);
  // Allow configuring hostname even when local cloudflared is missing (for self-managed/container tunnels).
  const canConfigure =
    status === 'off' || status === 'failed' || (status === 'missing' && !turnedOn);
  const showDetails = turnedOn || expanded;
  const label = t(
    status in CLOUDFLARE_STATUS
      ? CLOUDFLARE_STATUS[status as keyof typeof CLOUDFLARE_STATUS]
      : CLOUDFLARE_STATUS.failed,
  );
  const turnOff = () => run(() => setConnection(connector.name, false));
  const recheck = () => run(() => devicesSetup());
  const clearToken = () =>
    run(() =>
      setConnection(connector.name, true, {
        ...(hostname.trim() ? { hostname: hostname.trim() } : {}),
        token: '',
      }),
    );
  return (
    <div className={`${cardClass} flex flex-col gap-3 px-4 py-4`}>
      <div className="flex flex-wrap items-start gap-3">
        <div className="flex min-w-0 flex-1 basis-48 flex-col gap-1">
          <span className="font-medium">{t('settings.devices.cloudflare')}</span>
          <span className={noteClass}>{label}</span>
          {turnedOn && connector.hostname && (
            <span className="font-mono text-secondary break-words [overflow-wrap:anywhere]">
              {`https://${connector.hostname}`}
            </span>
          )}
        </div>
        {!turnedOn && canConfigure && (
          <Button
            variant="secondary"
            aria-expanded={expanded}
            onClick={() => setExpanded((open) => !open)}
          >
            {expanded
              ? t('settings.devices.cloudflare.collapse')
              : t('settings.devices.cloudflare.configure')}
          </Button>
        )}
        {turnedOn && status === 'stopped' && (
          <Button
            variant="secondary"
            loading={busy}
            loadingLabel={t('common.checking')}
            onClick={recheck}
          >
            {t('settings.devices.recheck')}
          </Button>
        )}
        {turnedOn && (
          <Button
            variant="secondary"
            loading={busy}
            loadingLabel={t('common.disabling')}
            onClick={turnOff}
          >
            {t('settings.devices.turnOff')}
          </Button>
        )}
      </div>

      {showDetails && (
        <>
          <PublicNote text={t('settings.devices.cloudflare.warning')} />
          {status === 'missing' && !turnedOn && (
            <div className="flex flex-wrap items-center gap-3">
              <LinkButton href={CLOUDFLARED_DOWNLOAD} external>
                {t('settings.devices.cloudflare.install')}
              </LinkButton>
              <Button
                variant="secondary"
                loading={busy}
                loadingLabel={t('common.checking')}
                onClick={recheck}
              >
                {t('settings.devices.recheck')}
              </Button>
            </div>
          )}
          {status === 'missing' && !turnedOn && (
            <p className="text-caption break-words text-text-muted">
              {t('settings.devices.cloudflare.selfHostedHint')}
            </p>
          )}
          {connector.reason && (
            <p className="max-h-36 overflow-y-auto text-caption [overflow-wrap:anywhere] text-text-muted">
              {connector.reason}
            </p>
          )}
          {(canConfigure || status === 'stopped') && connector.target && (
            <p className="flex flex-wrap gap-x-2 text-caption text-text-secondary">
              {t('settings.devices.cloudflare.target')}
              <span className="font-mono break-words text-text-primary [overflow-wrap:anywhere]">
                {connector.target}
              </span>
            </p>
          )}
          {canConfigure && (
            <form
              noValidate
              className="flex flex-col gap-3"
              onSubmit={(event) => {
                event.preventDefault();
                if (!hostname.trim()) {
                  setValidationError(
                    t('settings.form.requiredField', {
                      field: t('settings.devices.cloudflare.hostname'),
                    }),
                  );
                  return;
                }
                setValidationError(undefined);
                run(
                  () =>
                    setConnection(connector.name, true, {
                      hostname: hostname.trim(),
                      ...(token.trim() ? { token: token.trim() } : {}),
                    }),
                  () => setToken(''),
                );
              }}
            >
              <div className="flex min-w-0 flex-col gap-1">
                <label htmlFor={ids.hostname} className="text-secondary font-medium">
                  {t('settings.devices.cloudflare.hostname')}
                </label>
                <input
                  id={ids.hostname}
                  required
                  value={hostname}
                  inputMode="url"
                  placeholder={t('settings.devices.cloudflare.hostnamePlaceholder')}
                  spellCheck={false}
                  autoCapitalize="off"
                  autoComplete="off"
                  onChange={(event) => {
                    setHostname(event.target.value);
                    if (validationError) setValidationError(undefined);
                  }}
                  className={`${fieldClass} font-mono`}
                />
              </div>
              <div className="flex min-w-0 flex-col gap-1">
                <label htmlFor={ids.token} className="text-secondary font-medium">
                  {t('settings.devices.cloudflare.token')}
                </label>
                <input
                  id={ids.token}
                  type="password"
                  value={token}
                  aria-describedby={ids.hint}
                  placeholder={
                    connector.hasToken ? t('settings.devices.cloudflare.tokenKept') : undefined
                  }
                  spellCheck={false}
                  autoCapitalize="off"
                  autoComplete="off"
                  onChange={(event) => setToken(event.target.value)}
                  className={`${fieldClass} font-mono`}
                />
                <p id={ids.hint} className="text-caption text-text-muted">
                  {t('settings.devices.cloudflare.tokenHint')}
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-3">
                <Button
                  type="submit"
                  variant="primary"
                  loading={busy}
                  loadingLabel={t('common.enabling')}
                >
                  {t('settings.devices.turnOn')}
                </Button>
                {connector.hasToken && (
                  <Button variant="secondary" disabled={busy} onClick={clearToken}>
                    {t('settings.devices.cloudflare.clearToken')}
                  </Button>
                )}
                <LinkButton href={CLOUDFLARE_GUIDE} external>
                  {t('settings.devices.cloudflare.guide')}
                </LinkButton>
              </div>
            </form>
          )}
        </>
      )}
      <Alert message={validationError ?? error} />
    </div>
  );
}

const VIA_LABELS: Record<string, Extract<StringKey, `settings.devices.via.${string}`>> = {
  tailscale: 'settings.devices.via.tailscale',
  cloudflare: 'settings.devices.via.cloudflare',
  ssh: 'settings.devices.via.ssh',
  local: 'settings.devices.via.local',
  remote: 'settings.devices.via.remote',
};

function DeviceRow({
  device,
  self,
  now,
  onRemoved,
}: {
  device: Device;
  self: boolean;
  now: number;
  onRemoved?: ((name: string) => void) | undefined;
}) {
  const { busy, error, run } = useAction();
  const [confirmOpen, setConfirmOpen] = useState(false);
  const seen = device.lastSeenAt
    ? t('settings.devices.seen', { when: relativeTime(device.lastSeenAt, now) })
    : t('settings.devices.neverSeen');
  const viaKey = device.lastVia ? VIA_LABELS[device.lastVia] : undefined;
  const DeviceIcon =
    device.kind === 'desktop' ? Monitor : device.kind === 'browser' ? Globe : DeviceMobile;
  return (
    <li className="flex min-h-14 flex-wrap items-center gap-x-3 gap-y-2 py-3">
      <DeviceIcon aria-hidden size={20} className="shrink-0 text-text-secondary" />
      <div className="flex min-w-0 flex-1 basis-52 flex-col gap-1">
        <span className="flex flex-wrap items-center gap-2">
          <span className="font-medium break-words">{device.name}</span>
          {self && (
            <span className="rounded-mark bg-surface-sunken px-2 text-caption text-text-secondary">
              {t('settings.devices.thisDevice')}
            </span>
          )}
        </span>
        <MetaLine
          items={[t(`settings.devices.kind.${device.kind}`), viaKey && t(viaKey), seen]}
          className="text-secondary break-words text-text-secondary"
        />
        <Alert message={error} />
      </div>
      <Button
        variant="ghost"
        disabled={busy}
        aria-label={t('settings.devices.removeLabel', { name: device.name })}
        onClick={() => setConfirmOpen(true)}
      >
        {t('settings.devices.remove')}
      </Button>
      <ConfirmDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        title={t('settings.devices.removeConfirmTitle', { name: device.name })}
        body={
          self
            ? t('settings.devices.removeSelfConfirmBody')
            : t('settings.devices.removeConfirmBody')
        }
        confirmLabel={t('settings.devices.remove')}
        destructive
        busy={busy}
        onConfirm={() =>
          run(
            () => removeDevice(device.id),
            () => {
              setConfirmOpen(false);
              onRemoved?.(device.name);
            },
          )
        }
      />
    </li>
  );
}

const pad = (n: number) => String(n).padStart(2, '0');

/** Only ticks every second while an open pairing countdown is actually displayed. */
function Countdown({ expiresAt }: { expiresAt: string }) {
  const now = useNow(1000);
  const left = Math.max(0, Date.parse(expiresAt) - now);
  return (
    <p className="text-caption text-text-muted tabular-nums" aria-live="off">
      {t('settings.devices.expiresIn', {
        time: `${Math.floor(left / 60_000)}:${pad(Math.floor((left % 60_000) / 1000))}`,
      })}
    </p>
  );
}

/**
 * Pairing a new device: a QR code and link that work once for five minutes, then Allow or Deny on
 * the device that asks (PRODUCT 6). Only the device that opened the pairing has its link.
 */
function Pairing({ setup, active }: { setup: DevicesSetup; active: Connector[] }) {
  const [opened, setOpened] = useState<OpenedPairing | undefined>();
  const { busy, error, run } = useAction();
  const pairing = setup.pairing;
  const ready = active.length > 0;
  const start = (via?: ConnectorName) =>
    run(
      () => openPairing(via),
      (value: OpenedPairing) => {
        setOpened(value);
      },
    );

  if (pairing?.status === 'waiting')
    return (
      <div
        role="alert"
        className="flex flex-col gap-3 rounded-card border border-status-needs-you bg-surface-card px-4 py-4"
      >
        <p className="font-medium break-words">
          {t('settings.devices.wantsToJoin', {
            name: pairing.deviceName ?? t('settings.devices.unnamed'),
          })}
        </p>
        <p className="text-secondary text-text-secondary">{t('settings.devices.allowBody')}</p>
        <div className="flex flex-wrap gap-3">
          <Button
            variant="primary"
            disabled={busy}
            onClick={() =>
              run(
                () => decidePairing(true),
                () => setOpened(undefined),
              )
            }
            className="flex-1 tablet:flex-none"
          >
            {t('settings.devices.allow')}
          </Button>
          <Button
            variant="secondary"
            disabled={busy}
            onClick={() =>
              run(
                () => decidePairing(false),
                () => setOpened(undefined),
              )
            }
          >
            {t('settings.devices.deny')}
          </Button>
        </div>
        <Alert message={error} />
      </div>
    );

  if (pairing?.status === 'open' && Date.parse(pairing.expiresAt) > Date.now()) {
    const mine = opened?.id === pairing.id ? opened : undefined;
    return (
      <div className={`${cardClass} flex flex-col gap-4 px-4 py-4`}>
        {mine ? (
          <div className="flex flex-col items-center gap-4 tablet:flex-row tablet:items-start">
            <QrCode value={mine.url} label={t('settings.devices.qrLabel')} />
            <div className="flex min-w-0 flex-1 flex-col gap-2">
              <p className="font-medium">{t('settings.devices.scan')}</p>
              <p className="text-secondary text-text-secondary">
                {t(`settings.devices.scanBody.${mine.via}`)}
              </p>
              <p className="font-mono text-caption break-words text-text-secondary [overflow-wrap:anywhere]">
                {mine.url}
              </p>
              <p className="inline-flex items-center gap-2 text-caption text-text-muted">
                <WorkingRing size="xs" tone="accent" />
                <span>{t('settings.devices.waitingPair')}</span>
                <span aria-hidden>·</span>
                <Countdown expiresAt={pairing.expiresAt} />
              </p>
            </div>
          </div>
        ) : (
          <div className="flex flex-col gap-1">
            <p className="font-medium">{t('settings.devices.pairingElsewhere')}</p>
            <Countdown expiresAt={pairing.expiresAt} />
          </div>
        )}
        <div className="flex flex-wrap gap-3">
          {mine && (
            <CopyButton
              key={mine.url}
              variant="button"
              iconSize={16}
              text={mine.url}
              label={t('settings.devices.copy')}
              copiedLabel={t('settings.devices.copied')}
            />
          )}
          <Button
            variant="secondary"
            disabled={busy}
            onClick={() =>
              run(
                () => closePairing(),
                () => setOpened(undefined),
              )
            }
          >
            {t('settings.devices.cancel')}
          </Button>
        </div>
        <Alert message={error} />
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-3">
        {active.length <= 1 ? (
          <Button variant="secondary" disabled={busy || !ready} onClick={() => start()}>
            {t('settings.devices.pair')}
          </Button>
        ) : (
          active.map((connector) => (
            <Button
              key={connector.name}
              variant="secondary"
              disabled={busy}
              onClick={() => start(connector.name)}
            >
              {t('settings.devices.pairVia', {
                via: connector.name === 'tailscale' ? 'Tailscale' : 'Cloudflare',
              })}
            </Button>
          ))
        )}
        {!ready && <p className={noteClass}>{t('settings.devices.pairNeedsConnection')}</p>}
      </div>
      <Alert message={error} />
    </div>
  );
}

/** Desktop-only card for switching between the local daemon and a paired remote server. */
function DesktopConnectionCard() {
  const desktop = desktopBridge();
  const [info, setInfo] = useState<DesktopInfo | undefined>();
  const [editing, setEditing] = useState(false);
  const [method, setMethod] = useState<'link' | 'ssh'>('link');
  const [rawUrl, setRawUrl] = useState('');
  const [sshHost, setSshHost] = useState('');
  const [sshRemotePort, setSshRemotePort] = useState('4747');
  const [sshPort, setSshPort] = useState('');
  const [sshHosts, setSshHosts] = useState<string[]>([]);
  const [deviceName, setDeviceName] = useState('');
  const [busy, setBusy] = useState(false);
  const [switching, setSwitching] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const ids = {
    url: useId(),
    name: useId(),
    sshHost: useId(),
    sshHostsList: useId(),
    sshRemotePort: useId(),
    sshPort: useId(),
  };

  useEffect(() => {
    if (!desktop) return;
    let active = true;
    void desktop.getInfo().then((next) => {
      if (!active) return;
      setInfo(next);
      setDeviceName(next.defaultDeviceName);
    });
    return () => {
      active = false;
    };
  }, [desktop]);

  useEffect(() => {
    if (!desktop || !editing || method !== 'ssh') return;
    let active = true;
    void desktop.listSshHosts().then(
      (hosts) => {
        if (active) setSshHosts(hosts);
      },
      () => {
        if (active) setSshHosts([]);
      },
    );
    return () => {
      active = false;
    };
  }, [desktop, editing, method]);

  if (!desktop || !info) return null;

  const isRemote = info.daemonMode === 'remote' || info.daemonMode === 'ssh';
  const summary =
    info.daemonMode === 'remote'
      ? t('desktop.connection.remote', { origin: info.remoteOrigin ?? info.url })
      : info.daemonMode === 'ssh'
        ? t('desktop.connection.ssh', {
            host: info.sshHost ?? '',
            port: info.sshRemotePort ?? 4747,
          })
        : info.daemonMode === 'attached'
          ? t('desktop.connection.localAttached')
          : t('desktop.connection.localManaged');

  const cancelConnect = () => {
    if (busy) {
      if (method === 'ssh') void desktop.cancelSshConnect();
      else void desktop.cancelRemotePairing();
    }
    setBusy(false);
    setEditing(false);
    setError(undefined);
  };

  const tabClass = (active: boolean) =>
    `min-h-11 rounded-row px-3 text-secondary font-medium transition-colors ${
      active
        ? 'bg-surface-card text-text-primary border border-line'
        : 'text-text-secondary hover:text-text-primary'
    }`;

  return (
    <div className="flex flex-col gap-3">
      <h3 className="text-secondary font-semibold text-text-secondary">
        {t('settings.devices.connectionSection')}
      </h3>
      <div className={`${cardClass} flex flex-col gap-3 px-4 py-4`}>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <span className="font-medium">{t('desktop.connection.title')}</span>
            <span className={`${noteClass} [overflow-wrap:anywhere]`}>{summary}</span>
          </div>
          {isRemote ? (
            <Button
              variant="secondary"
              loading={switching}
              loadingLabel={t('desktop.connection.switchingLocal')}
              onClick={() => {
                setSwitching(true);
                setError(undefined);
                void desktop.switchToLocal().catch(() => {
                  setSwitching(false);
                  setError(t('desktop.error.daemonFailed'));
                });
              }}
            >
              {t('desktop.connection.switchLocal')}
            </Button>
          ) : !editing ? (
            <Button
              variant="secondary"
              onClick={() => {
                setEditing(true);
                setError(undefined);
              }}
            >
              {t('desktop.connection.connectRemote')}
            </Button>
          ) : null}
        </div>
        {editing && !isRemote && (
          <div className="flex flex-col gap-3 border-t border-line pt-3">
            <div
              role="tablist"
              aria-label={t('desktop.connection.connectRemote')}
              className="inline-flex w-fit max-w-full flex-wrap gap-1 rounded-button bg-surface-sunken p-1"
            >
              <button
                type="button"
                role="tab"
                aria-selected={method === 'link'}
                disabled={busy}
                onClick={() => {
                  setMethod('link');
                  setError(undefined);
                }}
                className={tabClass(method === 'link')}
              >
                {t('desktop.connection.methodLink')}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={method === 'ssh'}
                disabled={busy}
                onClick={() => {
                  setMethod('ssh');
                  setError(undefined);
                }}
                className={tabClass(method === 'ssh')}
              >
                {t('desktop.connection.methodSsh')}
              </button>
            </div>
            {method === 'link' ? (
              <form
                noValidate
                onSubmit={(event) => {
                  event.preventDefault();
                  if (!rawUrl.trim()) {
                    setError(
                      t('settings.form.requiredField', {
                        field: t('desktop.connection.linkLabel'),
                      }),
                    );
                    return;
                  }
                  setBusy(true);
                  setError(undefined);
                  void desktop.pairRemote(rawUrl, deviceName).then((result) => {
                    setBusy(false);
                    if (result.ok) {
                      setEditing(false);
                      return;
                    }
                    if (result.status === 'cancelled') return;
                    if (result.status === 'denied') setError(t('desktop.connection.denied'));
                    else if (result.status === 'expired') setError(t('desktop.connection.expired'));
                    else setError(result.message ?? t('settings.failed'));
                  });
                }}
                className="flex flex-col gap-3"
              >
                <div className="flex flex-col gap-1">
                  <label htmlFor={ids.url} className="text-secondary font-medium">
                    {t('desktop.connection.linkLabel')}
                  </label>
                  <input
                    id={ids.url}
                    value={rawUrl}
                    disabled={busy}
                    required
                    autoComplete="off"
                    placeholder={t('desktop.connection.linkPlaceholder')}
                    onChange={(event) => setRawUrl(event.target.value)}
                    className={fieldClass}
                  />
                </div>
                <div className="flex flex-col gap-1">
                  <label htmlFor={ids.name} className="text-secondary font-medium">
                    {t('desktop.connection.deviceName')}
                  </label>
                  <input
                    id={ids.name}
                    value={deviceName}
                    disabled={busy}
                    maxLength={60}
                    autoComplete="off"
                    onChange={(event) => setDeviceName(event.target.value)}
                    className={fieldClass}
                  />
                </div>
                {busy && (
                  <p
                    role="status"
                    className="inline-flex items-center gap-2 text-secondary text-text-secondary"
                  >
                    <WorkingRing size="sm" tone="accent" />
                    <span>{t('desktop.connection.waiting')}</span>
                  </p>
                )}
                <div className="flex flex-wrap gap-2">
                  <Button
                    type="submit"
                    variant="primary"
                    loading={busy}
                    loadingLabel={t('common.connecting')}
                    disabled={!rawUrl.trim()}
                  >
                    {t('desktop.connection.pair')}
                  </Button>
                  <Button type="button" variant="secondary" onClick={cancelConnect}>
                    {t('desktop.connection.cancel')}
                  </Button>
                </div>
              </form>
            ) : (
              <form
                noValidate
                onSubmit={(event) => {
                  event.preventDefault();
                  if (!sshHost.trim()) {
                    setError(
                      t('settings.form.requiredField', {
                        field: t('desktop.connection.sshHostLabel'),
                      }),
                    );
                    return;
                  }
                  const parsedRemotePort = Number(sshRemotePort.trim() || '4747');
                  const parsedSshPort = sshPort.trim() ? Number(sshPort.trim()) : undefined;
                  if (
                    !Number.isInteger(parsedRemotePort) ||
                    parsedRemotePort < 1 ||
                    parsedRemotePort > 65535 ||
                    (parsedSshPort !== undefined &&
                      (!Number.isInteger(parsedSshPort) ||
                        parsedSshPort < 1 ||
                        parsedSshPort > 65535))
                  ) {
                    setError(t('desktop.connection.sshBadPort'));
                    return;
                  }
                  setBusy(true);
                  setError(undefined);
                  void desktop
                    .connectSsh({
                      host: sshHost.trim(),
                      remotePort: parsedRemotePort,
                      ...(parsedSshPort !== undefined ? { sshPort: parsedSshPort } : {}),
                      deviceName: deviceName.trim() || info.defaultDeviceName,
                    })
                    .then((result) => {
                      setBusy(false);
                      if (result.ok) {
                        setEditing(false);
                        return;
                      }
                      if (result.status === 'cancelled') return;
                      setError(result.message ?? t('settings.failed'));
                    });
                }}
                className="flex flex-col gap-3"
              >
                <div className="flex flex-col gap-1">
                  <label htmlFor={ids.sshHost} className="text-secondary font-medium">
                    {t('desktop.connection.sshHostLabel')}
                  </label>
                  <input
                    id={ids.sshHost}
                    list={sshHosts.length > 0 ? ids.sshHostsList : undefined}
                    value={sshHost}
                    disabled={busy}
                    required
                    autoComplete="off"
                    placeholder={t('desktop.connection.sshHostPlaceholder')}
                    onChange={(event) => setSshHost(event.target.value)}
                    className={`${fieldClass} font-mono`}
                  />
                  {sshHosts.length > 0 && (
                    <datalist id={ids.sshHostsList}>
                      {sshHosts.map((host) => (
                        <option key={host} value={host} />
                      ))}
                    </datalist>
                  )}
                </div>
                <div className="flex flex-col gap-1">
                  <label htmlFor={ids.name} className="text-secondary font-medium">
                    {t('desktop.connection.deviceName')}
                  </label>
                  <input
                    id={ids.name}
                    value={deviceName}
                    disabled={busy}
                    maxLength={60}
                    autoComplete="off"
                    onChange={(event) => setDeviceName(event.target.value)}
                    className={fieldClass}
                  />
                </div>
                <details className="rounded-row border border-line bg-surface-page px-3 py-2">
                  <summary className="cursor-pointer select-none py-1 text-secondary font-medium text-text-secondary">
                    {t('desktop.connection.sshAdvanced')}
                  </summary>
                  <div className="mt-3 flex flex-wrap gap-3">
                    <div className="flex min-w-44 flex-1 flex-col gap-1">
                      <label htmlFor={ids.sshRemotePort} className="text-secondary font-medium">
                        {t('desktop.connection.sshRemotePortLabel')}
                      </label>
                      <input
                        id={ids.sshRemotePort}
                        inputMode="numeric"
                        value={sshRemotePort}
                        disabled={busy}
                        autoComplete="off"
                        onChange={(event) => setSshRemotePort(event.target.value)}
                        className={`${fieldClass} font-mono`}
                      />
                    </div>
                    <div className="flex min-w-44 flex-1 flex-col gap-1">
                      <label htmlFor={ids.sshPort} className="text-secondary font-medium">
                        {t('desktop.connection.sshPortLabel')}
                      </label>
                      <input
                        id={ids.sshPort}
                        inputMode="numeric"
                        value={sshPort}
                        disabled={busy}
                        autoComplete="off"
                        placeholder="22"
                        onChange={(event) => setSshPort(event.target.value)}
                        className={`${fieldClass} font-mono`}
                      />
                    </div>
                  </div>
                </details>
                {busy && (
                  <p
                    role="status"
                    className="inline-flex items-center gap-2 text-secondary text-text-secondary"
                  >
                    <WorkingRing size="sm" tone="accent" />
                    <span>{t('desktop.connection.sshConnecting')}</span>
                  </p>
                )}
                <div className="flex flex-wrap gap-2">
                  <Button
                    type="submit"
                    variant="primary"
                    loading={busy}
                    loadingLabel={t('common.connecting')}
                    disabled={!sshHost.trim()}
                  >
                    {t('desktop.connection.sshConnect')}
                  </Button>
                  <Button type="button" variant="secondary" onClick={cancelConnect}>
                    {t('desktop.connection.cancel')}
                  </Button>
                </div>
              </form>
            )}
          </div>
        )}
        <Alert message={error} />
      </div>
    </div>
  );
}

const NIGHT_HOLD_STORAGE_KEY = 'quokka.devices.holdAtNight';

function readHoldAtNight(): boolean {
  if (typeof window === 'undefined') return true;
  try {
    const raw = window.localStorage.getItem(NIGHT_HOLD_STORAGE_KEY);
    if (raw === '0' || raw === 'false') return false;
    return true;
  } catch {
    return true;
  }
}

function writeHoldAtNight(value: boolean): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(NIGHT_HOLD_STORAGE_KEY, value ? '1' : '0');
  } catch {
    // Non-fatal in private browsing or restricted storage contexts.
  }
}

/** How often an open Devices section reads the list again; last seen is written once a minute. */
export const DEVICES_REFRESH_MS = 60_000;

type DevicesRead = () => Promise<{ ok: true; value: DevicesSetup } | { ok: false }>;

/**
 * Read the devices now and every `everyMs` until stopped, handing each good read to `onRead`.
 * Returns the stop function; a read that lands after stop is dropped.
 */
export function watchDevices(
  read: DevicesRead,
  onRead: (value: DevicesSetup) => void,
  everyMs = DEVICES_REFRESH_MS,
): () => void {
  let live = true;
  const load = () =>
    void read().then((result) => {
      if (live && result.ok) onRead(result.value);
    });
  load();
  const timer = setInterval(load, everyMs);
  return () => {
    live = false;
    clearInterval(timer);
  };
}

/** What a read gave, as long as no newer snapshot has arrived since it started. */
export const pickDevices = (
  snapshot: DevicesSetup,
  fresh: { base: DevicesSetup; value: DevicesSetup } | undefined,
): DevicesSetup => (fresh?.base === snapshot ? fresh.value : snapshot);

/**
 * The devices as they are now (#211). The settings snapshot is read when the app connects and again
 * only when settings change; a device connecting writes its last seen without changing settings,
 * so the snapshot can still show the moment it was paired. The section reads the list again when it
 * opens and every minute while it stays open. A newer snapshot (after a press here or on another
 * device) replaces what was read, until the next read.
 */
function useFreshDevices(snapshot: DevicesSetup): DevicesSetup {
  const [fresh, setFresh] = useState<{ base: DevicesSetup; value: DevicesSetup }>();
  useEffect(
    () => watchDevices(devicesSetup, (value) => setFresh({ base: snapshot, value })),
    [snapshot],
  );
  return pickDevices(snapshot, fresh);
}

export function DevicesSection({ setup: snapshot }: { setup: DevicesSetup }) {
  const setup = useFreshDevices(snapshot);
  const now = useNow(30_000);
  const active = setup.connections.filter((c) => c.status === 'on');
  const [holdAtNight, setHoldAtNight] = useState<boolean>(readHoldAtNight);
  const nightTitleId = useId();
  const [removedDeviceName, setRemovedDeviceName] = useState<string | undefined>();
  return (
    <div className="flex flex-col gap-6">
      <DesktopConnectionCard />
      <div className="flex flex-col gap-3">
        <h3 className="text-secondary font-semibold text-text-secondary">
          {t('settings.devices.remote')}
        </h3>
        <div className="flex flex-col gap-3">
          {setup.connections.map((connector) =>
            connector.name === 'cloudflare' ? (
              <CloudflareRow key={connector.name} connector={connector} />
            ) : (
              <TailscaleRow key={connector.name} connector={connector} />
            ),
          )}
        </div>
      </div>
      <div className="flex flex-col gap-3">
        <h3 className="text-secondary font-semibold text-text-secondary">
          {t('settings.devices.paired')}
        </h3>
        {removedDeviceName && (
          <p
            role="status"
            className="rounded-card border border-line bg-surface-card px-4 py-3 text-secondary text-text-secondary"
          >
            {t('settings.devices.removedFeedback', { name: removedDeviceName })}
          </p>
        )}
        <ul className={`${cardClass} divide-y divide-line overflow-hidden px-4 py-1 tablet:px-6`}>
          {setup.devices.length === 0 ? (
            <li className="py-3 text-secondary text-text-secondary">
              {t('settings.devices.empty')}
            </li>
          ) : (
            setup.devices.map((device) => (
              <DeviceRow
                key={device.id}
                device={device}
                self={device.id === setup.thisDevice}
                now={now}
                onRemoved={setRemovedDeviceName}
              />
            ))
          )}
        </ul>
        <Pairing setup={setup} active={active} />
      </div>
      <div className="flex flex-col gap-3">
        <h3 className="text-secondary font-semibold text-text-secondary">
          {t('settings.devices.notificationsTitle')}
        </h3>
        <div className={`${cardClass} flex min-h-14 items-center gap-3 px-4 py-3 tablet:px-6`}>
          <span id={nightTitleId} className="flex min-w-0 flex-1 flex-col">
            <span className="font-medium text-text-primary">
              {t('settings.devices.holdAtNight')}
            </span>
            <span className="text-secondary text-text-secondary">
              {t('settings.devices.holdAtNightBody')}
            </span>
          </span>
          <Switch
            checked={holdAtNight}
            aria-labelledby={nightTitleId}
            onCheckedChange={(checked) => {
              setHoldAtNight(checked);
              writeHoldAtNight(checked);
            }}
          />
        </div>
        <p className="text-secondary text-text-secondary">{t('settings.devices.pushNote')}</p>
      </div>
    </div>
  );
}
