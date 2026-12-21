// Pages that are not needed for the first screen, loaded on their own (`preload` fetches them while
// the app is idle, so opening one rarely waits). Once loaded, a page renders at once: no Suspense
// flash. A page that cannot be fetched, such as when Quokka was updated while the app stayed open
// and the old file is gone, says so and offers a reload instead of taking the whole app down.
import { t } from '@quokka/strings';
import { WarningCircle } from '@phosphor-icons/react';
import { useEffect, useState, type ComponentType } from 'react';
import { EmptyState, SkeletonRows } from '../components/parts.tsx';
import { Button } from '../components/ui.tsx';

export type LazyPage<P> = ComponentType<P> & { preload: () => void };

export function lazyPage<P extends object>(load: () => Promise<ComponentType<P>>): LazyPage<P> {
  let Loaded: ComponentType<P> | undefined;
  let loading: Promise<void> | undefined;

  const start = (): Promise<void> => {
    loading ??= load().then(
      (component) => {
        Loaded = component;
      },
      (err: unknown) => {
        // Forget the failure, so the next visit tries again.
        loading = undefined;
        throw err;
      },
    );
    return loading;
  };

  function Page(props: P) {
    const [, setReady] = useState(false);
    const [failed, setFailed] = useState(false);
    useEffect(() => {
      if (Loaded) return;
      let current = true;
      start().then(
        () => current && setReady(true),
        () => current && setFailed(true),
      );
      return () => {
        current = false;
      };
    }, []);
    if (Loaded) return <Loaded {...props} />;
    if (failed)
      return (
        <div role="alert">
          <EmptyState icon={WarningCircle} title={t('page.loadFailed')}>
            <Button onClick={() => window.location.reload()}>{t('page.reload')}</Button>
          </EmptyState>
        </div>
      );
    return (
      <div aria-busy="true" aria-label={t('page.loading')} role="status">
        <SkeletonRows />
      </div>
    );
  }

  return Object.assign(Page, { preload: () => void start().catch(() => {}) });
}
