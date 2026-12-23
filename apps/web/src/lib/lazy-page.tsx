// Pages that are not needed for the first screen, loaded on their own (`preload` fetches them while
// the app is idle or when the user hovers/focuses a link, so opening one rarely waits). Once loaded,
// a page renders at once: no Suspense flash. A page that cannot be fetched says so, resets cleanly
// on route changes, and offers both an in-place retry (keeping unsent drafts) and a full reload.
import { t } from '@quokka/strings';
import { WarningCircle } from '@phosphor-icons/react';
import { useEffect, useState, type ComponentType } from 'react';
import { EmptyState, SkeletonRows } from '../components/parts.tsx';
import { Button } from '../components/ui.tsx';

export type LazyPage<P> = ComponentType<P> & { preload: () => void };

export interface LazyPageOptions {
  /** Padding/width wrapper applied to the loading skeleton and error fallback. */
  fallbackClassName?: string;
}

function resetKeyOf(props: object): string {
  const record = props as Record<string, unknown>;
  return [record.id, record.section, record.routineId, record.runId, record.embedded]
    .map((v) => (v === undefined ? '' : String(v)))
    .join('\0');
}

export function lazyPage<P extends object>(
  load: () => Promise<ComponentType<P>>,
  options?: LazyPageOptions,
): LazyPage<P> {
  let Loaded: ComponentType<P> | undefined;
  let loading: Promise<void> | undefined;

  const start = (): Promise<void> => {
    loading ??= load().then(
      (component) => {
        Loaded = component;
      },
      (err: unknown) => {
        // Forget the failure, so the next visit or retry tries again.
        loading = undefined;
        throw err;
      },
    );
    return loading;
  };

  function Page(props: P) {
    const [, setReady] = useState(false);
    const [failed, setFailed] = useState(false);
    const [attempt, setAttempt] = useState(0);
    const key = resetKeyOf(props);

    useEffect(() => {
      if (Loaded) return;
      let current = true;
      setFailed(false);
      start().then(
        () => current && setReady(true),
        () => current && setFailed(true),
      );
      return () => {
        current = false;
      };
    }, [key, attempt]);

    if (Loaded) return <Loaded {...props} />;
    const wrapperClass = options?.fallbackClassName;
    if (failed) {
      return (
        <div role="alert" className={wrapperClass}>
          <EmptyState icon={WarningCircle} title={t('page.loadFailed')}>
            <div className="flex flex-wrap items-center justify-center gap-2">
              <Button variant="primary" onClick={() => setAttempt((n) => n + 1)}>
                {t('page.retry')}
              </Button>
              <Button variant="secondary" onClick={() => window.location.reload()}>
                {t('page.reload')}
              </Button>
            </div>
          </EmptyState>
        </div>
      );
    }
    return (
      <div aria-busy="true" aria-label={t('page.loading')} role="status" className={wrapperClass}>
        <SkeletonRows />
      </div>
    );
  }

  return Object.assign(Page, { preload: () => void start().catch(() => {}) });
}
