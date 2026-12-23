// The page a phone opens from the pairing QR code (PRODUCT 6). The secret comes after `#`, so it
// never reaches a server log; it is taken off the address at once. The phone names itself, then
// waits until the user allows it on the computer; it then has its own cookie and goes to Needs you.
import { claimPairing, redeemPairing } from '@quokka/client-core';
import { t } from '@quokka/strings';
import { XCircle } from '@phosphor-icons/react';
import { useEffect, useId, useState } from 'react';
import { BrandLockup } from '../components/brand-mark.tsx';
import { EmptyState } from '../components/parts.tsx';
import { Alert, Button, fieldClass, WorkingRing } from '../components/ui.tsx';

const POLL_MS = 2000;

/** "iPhone · Safari": what the phone is, from its own user agent. */
export function guessName(agent: string): string {
  const device = /iPad/.test(agent)
    ? 'iPad'
    : /iPhone/.test(agent)
      ? 'iPhone'
      : /Android/.test(agent)
        ? 'Android'
        : /Macintosh/.test(agent)
          ? 'Mac'
          : /Windows/.test(agent)
            ? 'Windows'
            : /Linux/.test(agent)
              ? 'Linux'
              : '';
  const browser = /EdgA?\//.test(agent)
    ? 'Edge'
    : /Firefox|FxiOS/.test(agent)
      ? 'Firefox'
      : /Chrome|CriOS/.test(agent)
        ? 'Chrome'
        : /Safari/.test(agent)
          ? 'Safari'
          : '';
  return [device, browser].filter(Boolean).join(' · ');
}

type Step =
  { step: 'name' } | { step: 'waiting'; claim: string } | { step: 'denied' | 'expired' | 'noLink' };

export const PAIR_PATH = '/pair';
const CLAIM_KEY = 'quokka_pair_claim';

function savedClaim(): string | undefined {
  try {
    return window.sessionStorage.getItem(CLAIM_KEY) || undefined;
  } catch {
    return undefined;
  }
}

function saveClaim(claim: string | undefined): void {
  try {
    if (claim) window.sessionStorage.setItem(CLAIM_KEY, claim);
    else window.sessionStorage.removeItem(CLAIM_KEY);
  } catch {
    // Private browsing or disabled storage.
  }
}

/** Read once, as the page loads: the secret leaves the address bar and history at once. */
const linkSecret = (() => {
  if (window.location.pathname !== PAIR_PATH) return undefined;
  const secret = window.location.hash.slice(1);
  if (window.location.hash) window.history.replaceState(null, '', PAIR_PATH);
  return secret || undefined;
})();

export function PairPage() {
  const secret = linkSecret;
  const [state, setState] = useState<Step>(() => {
    if (secret) return { step: 'name' };
    const pending = savedClaim();
    return pending ? { step: 'waiting', claim: pending } : { step: 'noLink' };
  });
  const [name, setName] = useState(() => guessName(navigator.userAgent));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const nameId = useId();

  useEffect(() => {
    document.title = `${t('pair.title')} · ${t('app.name')}`;
  }, []);

  // Ask every few seconds whether the computer allowed it.
  useEffect(() => {
    if (state.step !== 'waiting') return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const ask = () =>
      void claimPairing(state.claim).then((result) => {
        if (stopped) return;
        if (!result.ok) {
          setError(result.status === 0 ? t('pair.offline') : result.message);
        } else if (result.value.status === 'allowed') {
          saveClaim(undefined);
          // Its cookie is set; the app starts over at Conversation home (DESIGN 2).
          window.location.replace('/');
          return;
        } else if (result.value.status !== 'waiting') {
          saveClaim(undefined);
          setState({ step: result.value.status });
          return;
        } else setError(undefined);
        timer = setTimeout(ask, POLL_MS);
      });
    ask();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [state]);

  return (
    <div className="h-dvh overflow-y-auto bg-surface-page px-4 pt-[max(env(safe-area-inset-top),48px)] pb-8 text-text-primary">
      <main className="mx-auto flex max-w-120 flex-col gap-6">
        {state.step === 'name' && (
          <form
            onSubmit={(event) => {
              event.preventDefault();
              setBusy(true);
              setError(undefined);
              void redeemPairing(secret!, name, 'browser').then((result) => {
                setBusy(false);
                if (result.ok) {
                  saveClaim(result.value.claim);
                  setState({ step: 'waiting', claim: result.value.claim });
                } else setError(result.status === 0 ? t('pair.offline') : result.message);
              });
            }}
            className="flex flex-col gap-4"
          >
            <BrandLockup />
            <h1 className="text-title font-semibold">{t('pair.title')}</h1>
            <p className="text-secondary text-text-secondary">{t('pair.body')}</p>
            <div className="flex flex-col gap-1">
              <label htmlFor={nameId} className="text-secondary font-medium">
                {t('pair.name')}
              </label>
              <input
                id={nameId}
                value={name}
                disabled={busy}
                maxLength={60}
                autoComplete="off"
                placeholder={t('pair.namePlaceholder')}
                onChange={(event) => setName(event.target.value)}
                className={fieldClass}
              />
            </div>
            <Button type="submit" variant="primary" loading={busy} loadingLabel={t('pair.joining')}>
              {t('pair.join')}
            </Button>
            <Alert message={error} />
          </form>
        )}
        {state.step === 'waiting' && (
          <div className="flex flex-col items-center gap-3 px-6 py-12 text-center">
            <WorkingRing size="lg" tone="accent" />
            <h2 className="text-heading font-semibold">{t('pair.waitingTitle')}</h2>
            <p role="status" className="text-secondary text-text-secondary">
              {t('pair.waitingBody')}
            </p>
            <Alert message={error} />
          </div>
        )}
        {state.step === 'denied' && (
          <EmptyState icon={XCircle} title={t('pair.deniedTitle')}>
            <p className="text-secondary text-text-secondary">{t('pair.deniedBody')}</p>
          </EmptyState>
        )}
        {state.step === 'expired' && (
          <EmptyState icon={XCircle} title={t('pair.expiredTitle')}>
            <p className="text-secondary text-text-secondary">{t('pair.again')}</p>
          </EmptyState>
        )}
        {state.step === 'noLink' && (
          <EmptyState icon={XCircle} title={t('pair.noLinkTitle')}>
            <p className="text-secondary text-text-secondary">{t('pair.again')}</p>
          </EmptyState>
        )}
      </main>
    </div>
  );
}
