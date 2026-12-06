// Small product components shared by the screens. Colors, sizes and fonts come only from the
// tokens (DESIGN 5, 16); copy only from the string catalog (DESIGN 12).
import { Popover } from '@base-ui/react/popover';
import type { Connection } from '@quokka/client-core';
import { t } from '@quokka/strings';
import { SignIn, type Icon as PhosphorIcon } from '@phosphor-icons/react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { BrandMark } from './brand-mark.tsx';
import { desktopBridge, useDesktopInfo } from '../lib/desktop.ts';
import { Alert, Button, buttonClass, popoverPopupMotionClass, WorkingRing } from './ui.tsx';

/** Shorten "pi · openrouter/deepseek/deepseek-v4.1-flash" to "deepseek-v4.1-flash" without internal runtime names (#198). */
function shortRuntime(runtime: string): string {
  const parts = runtime
    .split(' · ')
    .filter((part, index) => !(index === 0 && part.trim().toLowerCase() === 'pi'));
  return parts
    .map((part) => (part.includes('/') ? (part.split('/').at(-1) ?? part) : part))
    .join(' · ');
}

/**
 * The main column's connection state (DESIGN 2, layout per surface). While connected it is a quiet
 * dot and word; pressing it says what the assistant runs on and whether the connection is local,
 * over SSH or to a paired computer. Anything else shows its own words. Never color alone.
 */
export function ConnectionState({
  connection,
  runtime,
  placement = 'inline',
}: {
  connection: Connection;
  runtime?: string | undefined;
  placement?: 'rail' | 'inline';
}) {
  const desktopInfo = useDesktopInfo();
  const [open, setOpen] = useState(false);
  const live = connection === 'live';
  const reconnecting = connection === 'reconnecting';
  const signedOut = connection === 'signedOut';
  const label = live ? t('connection.connected') : t(`connection.${connection}`);
  const where =
    desktopInfo?.daemonMode === 'ssh'
      ? desktopInfo.sshHost
        ? t('connection.liveSsh', { host: desktopInfo.sshHost })
        : t('connection.liveSshBare')
      : desktopInfo?.daemonMode === 'remote' || !onThisComputer()
        ? t('connection.liveRemote')
        : t('connection.live');
  const mark = live ? (
    <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-status-done" />
  ) : signedOut ? (
    <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-status-failed" />
  ) : reconnecting ? (
    <WorkingRing size="xs" tone="needsYou" />
  ) : (
    <WorkingRing size="xs" tone="muted" />
  );
  const state = (
    <span className="flex min-w-0 items-center gap-2" role="status" aria-live="polite">
      {mark}
      <span className="min-w-0 truncate">{label}</span>
    </span>
  );
  const toneClass = signedOut
    ? 'text-status-failed'
    : reconnecting
      ? 'text-status-needs-you'
      : 'text-text-muted';
  const triggerClass =
    placement === 'rail'
      ? `flex min-h-11 min-w-18 items-center justify-center rounded-row px-1 text-caption transition-colors enabled:hover:bg-surface-sunken enabled:hover:text-text-primary ${toneClass}`
      : `-mr-2 flex min-h-11 min-w-0 items-center rounded-row px-2 text-caption transition-colors enabled:hover:bg-surface-sunken enabled:hover:text-text-primary ${toneClass}`;
  return (
    // The details only hold while connected, so they close when the connection drops.
    <Popover.Root open={open && live} onOpenChange={setOpen}>
      {/* One element in every state, so a screen reader hears the change. */}
      <Popover.Trigger
        disabled={!live}
        aria-label={live ? t('connection.statusAria', { status: label }) : label}
        title={live ? t('connection.details') : undefined}
        className={triggerClass}
      >
        {state}
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner
          side={placement === 'rail' ? 'top' : 'bottom'}
          align={placement === 'rail' ? 'start' : 'end'}
          sideOffset={placement === 'rail' ? 8 : 4}
          collisionPadding={12}
          className="z-50"
        >
          <Popover.Popup
            aria-label={t('connection.details')}
            className={`max-w-[min(calc(100vw-32px),360px)] rounded-card border border-line bg-surface-card p-4 text-text-primary shadow-overlay outline-none ${popoverPopupMotionClass}`}
          >
            <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-secondary">
              {runtime && (
                <>
                  <dt className="text-text-muted">{t('settings.assistant.title')}</dt>
                  <dd className="min-w-0 [overflow-wrap:anywhere]">{shortRuntime(runtime)}</dd>
                </>
              )}
              <dt className="text-text-muted">{t('connection.where')}</dt>
              <dd className="min-w-0 [overflow-wrap:anywhere]">{where}</dd>
            </dl>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}

/** The one count the product shows (DESIGN 2: one count only, DESIGN 11: quiet bump on increase). */
export function NeedsYouCount({ count }: { count: number }) {
  const prevRef = useRef(count);
  const [bumpKey, setBumpKey] = useState(0);

  useEffect(() => {
    if (count > prevRef.current) setBumpKey((k) => k + 1);
    prevRef.current = count;
  }, [count]);

  if (count === 0) return null;
  return (
    <span
      key={bumpKey}
      aria-hidden
      className={
        'inline-flex h-4.5 min-w-4.5 items-center justify-center rounded-full bg-status-needs-you px-1 text-center text-caption leading-none font-semibold text-accent-on tabular-nums ' +
        (bumpKey > 0 ? 'qk-badge-bump' : '')
      }
    >
      {count > 99 ? '99+' : count}
    </span>
  );
}

export function EmptyState({
  icon: Icon,
  title,
  children,
}: {
  icon: PhosphorIcon;
  title: string;
  children?: ReactNode;
}) {
  return (
    <div className="flex flex-col items-center gap-3 px-6 py-12 text-center">
      <Icon aria-hidden size={24} className="text-text-muted" />
      <h2 className="text-heading font-semibold">{title}</h2>
      {children}
    </div>
  );
}

/** The first thing a new person sees: the brand mark, one line and one way to start. */
export function Welcome({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-4 px-6 pt-12 pb-24 text-center">
      <BrandMark size={48} outlined />
      <h2 className="text-display font-semibold">{title}</h2>
      {children}
    </div>
  );
}

/** A plain button-shaped link: verb label, at least 44px tall (DESIGN 7, 12). */
export function LinkButton({
  href,
  onClick,
  children,
  external = false,
  primary = false,
}: {
  href: string;
  onClick?: (event: React.MouseEvent<HTMLAnchorElement>) => void;
  children: ReactNode;
  external?: boolean;
  primary?: boolean;
}) {
  return (
    <a
      href={href}
      onClick={onClick}
      {...(external ? { target: '_blank', rel: 'noreferrer' } : {})}
      className={buttonClass(primary ? 'primary' : 'secondary')}
    >
      {children}
    </a>
  );
}

/** Rows with the shape of what is loading; gently breathing, no spinner walls (DESIGN 11, 13). */
export function SkeletonRows({ count = 3 }: { count?: number }) {
  return (
    <ul aria-hidden className="divide-y divide-line">
      {Array.from({ length: count }, (_, i) => (
        <li key={i} className="flex gap-3 px-4 py-4">
          <span className="qk-skeleton-breath mt-2 size-2 rounded-full bg-surface-sunken" />
          <div className="flex flex-1 flex-col gap-2">
            <span className="qk-skeleton-breath h-4 w-2/3 rounded-mark bg-surface-sunken" />
            <span className="qk-skeleton-breath h-3 w-1/2 rounded-mark bg-surface-sunken" />
          </div>
        </li>
      ))}
    </ul>
  );
}

/** Whether this page was opened on the computer Quokka runs on, not through a connection. */
export const onThisComputer = () =>
  typeof window !== 'undefined' && ['127.0.0.1', 'localhost'].includes(window.location.hostname);

/**
 * The daemon does not know this client. On the computer itself a sign-in link lets it in; anywhere
 * else the device pairs from Settings on a device that is already in, or was removed.
 */
export function SignedOut() {
  const desktop = desktopBridge();
  const desktopInfo = useDesktopInfo();
  const [switching, setSwitching] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const desktopRemote =
    !onThisComputer() || desktopInfo?.daemonMode === 'remote' || desktopInfo?.daemonMode === 'ssh';

  if (!onThisComputer() || (desktop && desktopRemote)) {
    if (desktop) {
      return (
        <EmptyState icon={SignIn} title={t('desktop.connection.revokedTitle')}>
          <p className="text-secondary text-text-secondary">
            {t('desktop.connection.revokedBody')}
          </p>
          <Button
            variant="primary"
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
          <Alert message={error} />
        </EmptyState>
      );
    }
    return (
      <EmptyState icon={SignIn} title={t('signedOut.deviceTitle')}>
        <p className="text-secondary text-text-secondary">{t('signedOut.deviceBody')}</p>
      </EmptyState>
    );
  }
  return (
    <EmptyState icon={SignIn} title={t('signedOut.title')}>
      <p className="text-secondary text-text-secondary">{t('signedOut.body')}</p>
      <code className="rounded-mark bg-surface-sunken px-2 py-1 font-mono text-secondary">
        {t('signedOut.command')}
      </code>
    </EmptyState>
  );
}
