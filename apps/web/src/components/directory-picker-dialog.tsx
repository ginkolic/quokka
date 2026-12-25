// User-only Settings directory picker dialog (DESIGN 1.4, 5, 6, 7, 8, 9, 10, 14):
// browses immediate non-sensitive host subdirectories via GET /settings/fs/browse,
// supports breadcrumbs/up/home/drives, live filtering, pasting a path to jump, and
// tags Git repositories so users never have to type absolute paths by hand.
import { Dialog } from '@base-ui/react/dialog';
import { browseDirectories } from '@quokka/client-core';
import type { DirectoryBrowseResult } from '@quokka/protocol';
import { t } from '@quokka/strings';
import {
  ArrowUp,
  CaretRight,
  Folder,
  GitBranch,
  HardDrives,
  House,
  MagnifyingGlass,
  Warning,
  X,
} from '@phosphor-icons/react';
import { useCallback, useEffect, useId, useMemo, useState } from 'react';
import { useDesktopOverlayScrim } from '../lib/desktop.ts';
import { SkeletonRows } from './parts.tsx';
import {
  Alert,
  backdropClass,
  Button,
  dialogPopupMotionClass,
  fieldClass,
  noteClass,
} from './ui.tsx';

export function DirectoryPickerDialog({
  open,
  initialPath,
  onOpenChange,
  onSelect,
}: {
  open: boolean;
  initialPath?: string | undefined;
  onOpenChange: (open: boolean) => void;
  onSelect: (result: DirectoryBrowseResult) => void;
}) {
  useDesktopOverlayScrim(open);
  const [data, setData] = useState<DirectoryBrowseResult | undefined>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [jumpPath, setJumpPath] = useState('');
  const [filter, setFilter] = useState('');
  const filterId = useId();
  const pathInputId = useId();

  const load = useCallback((targetPath?: string) => {
    setLoading(true);
    setError(undefined);
    void browseDirectories(targetPath).then((res) => {
      setLoading(false);
      if (res.ok) {
        setData(res.value);
        setJumpPath(res.value.path);
        setFilter('');
      } else {
        setError(
          res.status === 0 ? t('needsYou.actOffline') : (res.message ?? t('settings.loadFailed')),
        );
      }
    });
  }, []);

  useEffect(() => {
    if (!open) return;
    load(initialPath?.trim() ? initialPath.trim() : undefined);
  }, [open, initialPath, load]);

  const filteredEntries = useMemo(() => {
    const entries = data?.entries ?? [];
    const q = filter.trim().toLowerCase();
    if (!q) return entries;
    return entries.filter((entry) => entry.name.toLowerCase().includes(q));
  }, [data?.entries, filter]);

  const showDrivesButton = Boolean(
    data && (data.path === '' || data.parent === '' || /^[a-zA-Z]:[\\/]/.test(data.path)),
  );
  const canSelectCurrent = Boolean(data && data.path && !data.sensitive && !loading);

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Backdrop className={backdropClass} />
        <Dialog.Popup
          aria-label={t('settings.dirPicker.title')}
          className={`fixed top-1/2 left-1/2 z-50 flex max-h-[min(86dvh,640px)] w-[min(calc(100vw-32px),560px)] -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-sheet border border-line bg-surface-card text-text-primary shadow-overlay ${dialogPopupMotionClass}`}
        >
          <div className="flex items-center justify-between gap-3 border-b border-line px-5 py-3">
            <Dialog.Title className="text-heading font-semibold text-text-primary">
              {t('settings.dirPicker.title')}
            </Dialog.Title>
            <button
              type="button"
              aria-label={t('mobile.common.close')}
              title={t('mobile.common.close')}
              onClick={() => onOpenChange(false)}
              className="flex size-11 shrink-0 items-center justify-center rounded-row text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary"
            >
              <X aria-hidden size={20} />
            </button>
          </div>

          <div className="flex flex-col gap-3 border-b border-line px-5 py-3">
            <form
              onSubmit={(event) => {
                event.preventDefault();
                if (!loading && jumpPath.trim()) load(jumpPath.trim());
              }}
              className="flex items-center gap-2"
            >
              <label htmlFor={pathInputId} className="sr-only">
                {t('settings.dirPicker.pathPlaceholder')}
              </label>
              <input
                id={pathInputId}
                type="text"
                value={jumpPath}
                disabled={loading}
                placeholder={t('settings.dirPicker.pathPlaceholder')}
                spellCheck={false}
                autoCapitalize="off"
                autoComplete="off"
                onChange={(event) => setJumpPath(event.target.value)}
                className={`${fieldClass} min-w-0 flex-1 font-mono text-secondary`}
              />
              <Button type="submit" variant="secondary" disabled={loading || !jumpPath.trim()}>
                {t('settings.dirPicker.go')}
              </Button>
            </form>

            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="ghost"
                disabled={loading || data?.parent === undefined}
                onClick={() => {
                  if (data?.parent !== undefined) load(data.parent);
                }}
              >
                <ArrowUp aria-hidden size={16} />
                <span>{t('settings.dirPicker.up')}</span>
              </Button>
              <Button
                type="button"
                variant="ghost"
                disabled={loading || !data?.home || data.path === data.home}
                onClick={() => {
                  if (data?.home) load(data.home);
                }}
              >
                <House aria-hidden size={16} />
                <span>{t('settings.dirPicker.home')}</span>
              </Button>
              {showDrivesButton && (
                <Button
                  type="button"
                  variant="ghost"
                  disabled={loading || data?.path === ''}
                  onClick={() => load('')}
                >
                  <HardDrives aria-hidden size={16} />
                  <span>{t('settings.dirPicker.drives')}</span>
                </Button>
              )}
              {(data?.entries.length ?? 0) >= 6 && (
                <div className="flex min-h-11 min-w-40 flex-1 items-center gap-2 rounded-row border border-line bg-surface-page px-3 focus-within:outline-2 focus-within:-outline-offset-2 focus-within:outline-accent">
                  <MagnifyingGlass aria-hidden size={16} className="shrink-0 text-text-muted" />
                  <label htmlFor={filterId} className="sr-only">
                    {t('settings.dirPicker.filterPlaceholder')}
                  </label>
                  <input
                    id={filterId}
                    type="search"
                    value={filter}
                    onChange={(event) => setFilter(event.target.value)}
                    placeholder={t('settings.dirPicker.filterPlaceholder')}
                    className="min-h-10 min-w-0 flex-1 bg-transparent text-secondary text-text-primary placeholder:text-text-muted focus:outline-none"
                  />
                </div>
              )}
            </div>
          </div>

          <div className="min-h-48 flex-1 overflow-y-auto px-3 py-2">
            {error && (
              <div className="px-2 py-2">
                <Alert message={error} />
              </div>
            )}
            {loading && !data ? (
              <div aria-busy className="px-2">
                <p className="sr-only">{t('settings.dirPicker.loading')}</p>
                <SkeletonRows count={4} />
              </div>
            ) : filteredEntries.length === 0 ? (
              <p className={`px-3 py-6 ${noteClass}`}>
                {filter.trim()
                  ? t('settings.dirPicker.filterEmpty')
                  : t('settings.dirPicker.empty')}
              </p>
            ) : (
              <ul className="flex flex-col gap-0.5">
                {filteredEntries.map((entry) => (
                  <li key={entry.path}>
                    <button
                      type="button"
                      disabled={loading}
                      onClick={() => load(entry.path)}
                      className="flex min-h-11 w-full cursor-pointer items-center gap-3 rounded-row px-3 py-2 text-left text-text-primary transition-colors hover:bg-surface-sunken disabled:opacity-50"
                    >
                      {entry.isGitRepo ? (
                        <GitBranch aria-hidden size={20} className="shrink-0 text-accent" />
                      ) : (
                        <Folder aria-hidden size={20} className="shrink-0 text-text-secondary" />
                      )}
                      <span className="min-w-0 flex-1 truncate font-mono text-body">
                        {entry.name}
                      </span>
                      {entry.isGitRepo && (
                        <span className="shrink-0 rounded-mark bg-surface-sunken px-2 py-0.5 text-caption text-text-secondary">
                          {t('settings.dirPicker.gitTag')}
                        </span>
                      )}
                      <CaretRight aria-hidden size={16} className="shrink-0 text-text-muted" />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div className="flex flex-col gap-3 border-t border-line bg-surface-page px-5 py-3">
            {data?.sensitive ? (
              <p className="flex items-start gap-2 text-caption text-text-secondary">
                <Warning aria-hidden size={16} className="mt-0.5 shrink-0 text-status-needs-you" />
                <span>{t('settings.dirPicker.cannotSelectRoot')}</span>
              </p>
            ) : data?.path ? (
              <div className="flex flex-wrap items-center gap-2 text-caption text-text-secondary">
                <span className="min-w-0 flex-1 truncate font-mono text-text-primary">
                  {data.path}
                </span>
                {data.isGitRepo && (
                  <span className="shrink-0 rounded-mark bg-accent-soft px-2 py-0.5 text-caption font-medium text-accent">
                    {t('settings.dirPicker.gitTag')}
                  </span>
                )}
              </div>
            ) : null}
            <div className="flex flex-wrap items-center justify-end gap-2">
              <Button type="button" variant="secondary" onClick={() => onOpenChange(false)}>
                {t('common.cancel')}
              </Button>
              <Button
                type="button"
                variant="primary"
                disabled={!canSelectCurrent}
                onClick={() => {
                  if (!data || !canSelectCurrent) return;
                  onSelect(data);
                  onOpenChange(false);
                }}
              >
                {t('settings.dirPicker.selectCurrent')}
              </Button>
            </div>
          </div>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
