// Search overlay (DESIGN 2, 10, Today redesign §5.1 Search): sits over any page behind
// overlay.scrim, closes on backdrop click or Esc, toggles via Cmd+K / Ctrl+K or the rail button.
// Shows the latest item of each category (tasks, chat, reports, routines) when empty and filters
// across real daemon data when typing.
import { Dialog } from '@base-ui/react/dialog';
import { memoryView } from '@quokka/client-core';
import type { ChatMessage, MemoryNode, Routine, Task } from '@quokka/protocol';
import { t } from '@quokka/strings';
import { MagnifyingGlass } from '@phosphor-icons/react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useDesktopOverlayScrim } from '../lib/desktop.ts';
import { PATHS, type Place } from '../lib/router.ts';
import { buildSearchGroups, openSearchItem, type SearchItem } from '../lib/search.ts';
import { isSearchShortcut } from '../lib/shell-nav.ts';
import { SkeletonRows } from './parts.tsx';
import { backdropClass, Button, dialogPopupMotionClass } from './ui.tsx';

export function CommandPalette({
  open,
  onOpenChange,
  tasks,
  routines,
  messages,
  memories,
  now,
  currentPlace,
  loading = false,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  tasks: readonly Task[];
  routines: readonly Routine[];
  messages: readonly ChatMessage[];
  memories?: readonly MemoryNode[];
  now: number;
  currentPlace: Place;
  loading?: boolean;
}) {
  const [query, setQuery] = useState('');
  const [loadedMemories, setLoadedMemories] = useState<MemoryNode[]>([]);
  useDesktopOverlayScrim(open);
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (isSearchShortcut(event)) {
        event.preventDefault();
        onOpenChange(!open);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onOpenChange]);

  useEffect(() => {
    if (open) {
      setQuery('');
      setActive(0);
      requestAnimationFrame(() => inputRef.current?.focus());
    }
  }, [open]);

  useEffect(() => {
    if (!open || memories !== undefined) return;
    let cancelled = false;
    void memoryView().then((res) => {
      if (!cancelled && res.ok) setLoadedMemories(res.value.nodes);
    });
    return () => {
      cancelled = true;
    };
  }, [open, memories]);

  const effectiveMemories = memories ?? loadedMemories;

  const groups = useMemo(
    () =>
      open
        ? buildSearchGroups({ tasks, routines, messages, memories: effectiveMemories, query, now })
        : [],
    [open, tasks, routines, messages, effectiveMemories, query, now],
  );

  const flatItems = useMemo<SearchItem[]>(() => groups.flatMap((group) => group.items), [groups]);

  const select = (item: SearchItem) => {
    onOpenChange(false);
    const samePlace = currentPlace !== 'tasks' && item.targetPath === PATHS[currentPlace];
    openSearchItem(item, samePlace ? undefined : currentPlace);
  };

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Backdrop className={backdropClass} />
        <Dialog.Popup
          aria-label={t('command.open')}
          className={`fixed top-24 left-1/2 z-50 flex max-h-[calc(100dvh-64px)] w-[min(calc(100vw-32px),600px)] -translate-x-1/2 flex-col overflow-hidden rounded-sheet border border-line bg-surface-card text-text-primary shadow-overlay ${dialogPopupMotionClass}`}
        >
          <Dialog.Title className="sr-only">{t('command.open')}</Dialog.Title>
          <div className="flex min-h-15 items-center gap-3 border-b border-line py-2 pr-3 pl-5">
            <MagnifyingGlass aria-hidden size={20} className="shrink-0 text-text-muted" />
            <input
              ref={inputRef}
              value={query}
              placeholder={t('command.placeholder')}
              aria-label={t('command.placeholder')}
              onChange={(event) => {
                setQuery(event.target.value);
                setActive(0);
              }}
              onKeyDown={(event) => {
                if (event.key === 'ArrowDown') {
                  event.preventDefault();
                  setActive((i) => Math.min(Math.max(flatItems.length - 1, 0), i + 1));
                } else if (event.key === 'ArrowUp') {
                  event.preventDefault();
                  setActive((i) => Math.max(0, i - 1));
                } else if (event.key === 'Enter' && flatItems[active]) {
                  event.preventDefault();
                  select(flatItems[active]);
                }
              }}
              className="min-h-11 min-w-0 flex-1 bg-transparent text-heading text-text-primary placeholder:text-text-muted focus:outline-none"
            />
            <Button
              variant="ghost"
              onClick={() => onOpenChange(false)}
              aria-label={t('command.closeSearch')}
              className="rounded-row px-3"
            >
              {t('mobile.common.close')}
            </Button>
          </div>
          <div
            aria-live="polite"
            className="min-h-0 flex-1 max-h-[min(65vh,520px)] overflow-y-auto p-2"
          >
            {loading ? (
              <div aria-busy="true">
                <SkeletonRows count={3} />
              </div>
            ) : groups.length === 0 ? (
              <p className="px-3 py-6 text-secondary text-text-secondary">{t('command.empty')}</p>
            ) : (
              groups.map((group) => (
                <section key={group.kind} className="py-2">
                  <h2 className="px-3 pb-1 text-caption font-medium text-text-muted">
                    {group.label}
                  </h2>
                  {group.items.map((item) => {
                    const idx = flatItems.indexOf(item);
                    const highlighted = idx === active;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        onMouseEnter={() => setActive(idx)}
                        onClick={() => select(item)}
                        className={
                          'flex min-h-14 w-full items-center gap-3 rounded-row px-3 py-2 text-left transition-colors ' +
                          (highlighted
                            ? 'bg-surface-sunken'
                            : 'bg-transparent hover:bg-surface-sunken')
                        }
                      >
                        <span className="flex min-w-0 flex-1 flex-col">
                          <span className="truncate font-semibold text-text-primary">
                            {item.title}
                          </span>
                          {item.detail && (
                            <span className="truncate text-secondary text-text-secondary">
                              {item.detail}
                            </span>
                          )}
                        </span>
                        {item.when && (
                          <span className="shrink-0 text-caption text-text-muted tabular-nums">
                            {item.when}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </section>
              ))
            )}
          </div>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
