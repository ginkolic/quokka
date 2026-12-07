// Tasks list page (DESIGN 2, 4, 13; Today redesign §5.5): title & worker subtitle, SegmentedControl
// status filter + desktop search input, active/ended sections with single-fact rows, and sticky
// bottom composer that hands new task requests to the assistant conversation.
import {
  canAskAssistant,
  ended,
  groupTasks,
  sendMessage,
  type NeedsYouState,
} from '@quokka/client-core';
import type { Task } from '@quokka/protocol';
import { t } from '@quokka/strings';
import { ArrowUp, ListChecks, MagnifyingGlass, Plus, X } from '@phosphor-icons/react';
import { useEffect, useId, useMemo, useState } from 'react';
import { EmptyState, LinkButton, SignedOut, SkeletonRows } from '../components/parts.tsx';
import { TaskRow } from '../components/task-parts.tsx';
import {
  Alert,
  Button,
  OfflineBanner,
  SegmentedControl,
  WorkingRing,
  type SegmentedOption,
} from '../components/ui.tsx';
import { navigateTo, NEW_TASK_PATH, onLinkClick, PATHS } from '../lib/router.ts';
import { useNow } from '../lib/use-now.ts';
import { setAssistantPrefill } from './chat.tsx';

export type TaskFilter = 'all' | 'active' | 'failed';

export function filterTasks(tasks: readonly Task[], filter: TaskFilter, query: string): Task[] {
  const q = query.trim().toLowerCase();
  return tasks.filter((task) => {
    if (filter === 'active' && ended(task)) return false;
    if (filter === 'failed' && task.status !== 'failed' && task.status !== 'stopped') return false;
    if (!q) return true;
    return (
      task.title.toLowerCase().includes(q) ||
      (task.repository?.toLowerCase().includes(q) ?? false) ||
      (task.project?.toLowerCase().includes(q) ?? false) ||
      (task.repositories?.some((r) => r.name.toLowerCase().includes(q)) ?? false) ||
      (task.branch?.toLowerCase().includes(q) ?? false) ||
      (task.summary?.toLowerCase().includes(q) ?? false) ||
      (task.error?.toLowerCase().includes(q) ?? false) ||
      (task.currentStep?.toLowerCase().includes(q) ?? false)
    );
  });
}

const PHONE_MEDIA_QUERY = '(max-width: 639px)';

function useIsPhone(): boolean {
  const [phone, setPhone] = useState(() =>
    typeof window !== 'undefined' ? window.matchMedia(PHONE_MEDIA_QUERY).matches : false,
  );
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const mq = window.matchMedia(PHONE_MEDIA_QUERY);
    const update = () => setPhone(mq.matches);
    update();
    mq.addEventListener('change', update);
    return () => mq.removeEventListener('change', update);
  }, []);
  return phone;
}

function TasksBottomComposer({
  state,
  split,
  isPhone,
}: {
  state: NeedsYouState;
  split: boolean;
  isPhone: boolean;
}) {
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const inputId = useId();
  const trimmed = text.trim();
  const ready = trimmed.length > 0 && !sending;
  const placeholder = t(
    isPhone ? 'tasks.p4.composerPlaceholderPhone' : 'tasks.p4.composerPlaceholder',
  );

  const submit = async () => {
    if (!trimmed || sending) return;
    setError(undefined);
    const live = state.connection === 'live';
    const canSend = live && canAskAssistant(state.assistant) && !state.assistant?.replying;
    if (!canSend) {
      setAssistantPrefill(trimmed);
      setText('');
      navigateTo(PATHS.chat, 'tasks');
      return;
    }
    setSending(true);
    const res = await sendMessage(trimmed);
    setSending(false);
    if (!res.ok) {
      setError(res.status === 0 ? t('assistant.sendFailed') : res.message);
      return;
    }
    setText('');
    navigateTo(PATHS.chat, 'tasks');
  };

  return (
    <div
      className={
        'sticky bottom-0 z-10 mt-auto bg-surface-grouped pt-2 tablet:bg-surface-page ' +
        (split
          ? '-mx-4 -mb-8 px-4 pb-6'
          : '-mx-4 -mb-[calc(env(safe-area-inset-bottom)+72px)] pr-4 pb-[calc(env(safe-area-inset-bottom)+14px)] pl-16 tablet:-mx-8 tablet:-mb-8 tablet:px-8 tablet:pb-6')
      }
    >
      <div className="flex flex-col gap-2">
        <Alert message={error} />
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
          className="flex min-h-13 items-center gap-2 rounded-full bg-surface-card p-1 transition-colors focus-within:outline-2 focus-within:-outline-offset-2 focus-within:outline-accent tablet:min-h-0 tablet:rounded-sheet tablet:border tablet:border-line tablet:p-2"
        >
          <label htmlFor={inputId} className="sr-only">
            {placeholder}
          </label>
          <input
            id={inputId}
            value={text}
            disabled={sending}
            maxLength={8000}
            onChange={(event) => setText(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                event.preventDefault();
                void submit();
              }
            }}
            placeholder={placeholder}
            className="min-h-11 min-w-0 flex-1 bg-transparent px-4 text-body text-text-primary placeholder:text-text-muted focus:outline-none disabled:opacity-60 tablet:px-3"
          />
          <button
            type="submit"
            disabled={!ready}
            aria-busy={sending || undefined}
            aria-label={sending ? t('assistant.sending') : t('task.composerSend')}
            title={sending ? t('assistant.sending') : t('task.composerSend')}
            className={
              'flex size-11 shrink-0 items-center justify-center rounded-full transition-colors ' +
              (ready
                ? 'bg-accent text-accent-on hover:opacity-90'
                : 'bg-surface-sunken text-text-muted')
            }
          >
            {sending ? <WorkingRing size="sm" tone="accent" /> : <ArrowUp aria-hidden size={20} />}
          </button>
        </form>
      </div>
    </div>
  );
}

export function TasksPage({
  state,
  selectedTaskId,
  split = false,
  newSessionActive = false,
  onSelectTask,
  onNewSession,
}: {
  state: NeedsYouState;
  selectedTaskId?: string | undefined;
  split?: boolean;
  newSessionActive?: boolean;
  onSelectTask?: ((task: Task) => void) | undefined;
  onNewSession?: (() => void) | undefined;
}) {
  const now = useNow(30_000);
  const isPhone = useIsPhone();
  const [filter, setFilter] = useState<TaskFilter>('all');
  const [finding, setFinding] = useState(false);
  const [query, setQuery] = useState('');
  const searchId = useId();

  const filterOptions = useMemo<readonly SegmentedOption<TaskFilter>[]>(
    () => [
      { value: 'all', label: t('tasks.filterAll') },
      { value: 'active', label: t('tasks.filterActive') },
      { value: 'failed', label: t('tasks.filterFailed') },
    ],
    [],
  );

  const activeQuery = isPhone && !finding ? '' : query;
  const filtered = useMemo(
    () => filterTasks(state.tasks, filter, activeQuery),
    [state.tasks, filter, activeQuery],
  );
  const { active, ended: done } = useMemo(() => groupTasks(filtered), [filtered]);

  if (state.connection === 'signedOut') return <SignedOut />;
  const loading = state.items === undefined;
  const hasTasks = state.tasks.length > 0;

  return (
    <div
      className={
        'flex min-h-0 min-w-0 flex-1 flex-col ' +
        (split
          ? 'gap-4'
          : '-mx-4 -mt-4 -mb-[calc(env(safe-area-inset-bottom)+72px)] gap-6 bg-surface-grouped px-4 pt-3 pb-[calc(env(safe-area-inset-bottom)+72px)] tablet:mx-0 tablet:mt-0 tablet:mb-0 tablet:gap-8 tablet:bg-transparent tablet:p-0')
      }
    >
      <div className={'flex min-w-0 flex-1 flex-col ' + (split ? 'gap-4' : 'gap-6 tablet:gap-8')}>
        {state.connection === 'reconnecting' && <OfflineBanner message={t('tasks.offline')} />}

        <header className="flex flex-col gap-2">
          <div className="flex items-center gap-3 px-1 tablet:px-0">
            {split ? (
              <>
                <h1 className="flex-1 text-title font-semibold text-text-primary">
                  {t('nav.tasks')}
                </h1>
                <button
                  type="button"
                  onClick={() => {
                    if (onNewSession) onNewSession();
                    else navigateTo(NEW_TASK_PATH);
                  }}
                  aria-current={newSessionActive ? 'page' : undefined}
                  className={
                    'inline-flex min-h-9 shrink-0 cursor-pointer items-center gap-1.5 rounded-full px-3 text-caption font-semibold transition-colors ' +
                    (newSessionActive
                      ? 'bg-accent text-accent-on'
                      : 'border border-line bg-surface-card text-text-primary hover:bg-surface-sunken')
                  }
                >
                  <Plus aria-hidden size={14} weight="bold" />
                  <span>{t('tasks.newSession')}</span>
                </button>
              </>
            ) : (
              <>
                <a
                  href={PATHS.today}
                  onClick={onLinkClick('today')}
                  className="flex min-h-11 items-center text-display font-semibold text-text-muted transition-colors hover:text-text-primary tablet:hidden"
                >
                  {t('nav.today')}
                </a>
                <h1 className="flex-1 text-display font-semibold text-text-primary">
                  {t('nav.tasks')}
                </h1>
                <a
                  href={NEW_TASK_PATH}
                  onClick={onLinkClick(NEW_TASK_PATH, 'tasks')}
                  className="inline-flex min-h-10 shrink-0 items-center gap-1.5 rounded-full bg-accent px-3.5 text-secondary font-semibold text-accent-on transition-opacity hover:opacity-90"
                >
                  <Plus aria-hidden size={16} weight="bold" />
                  <span>{t('tasks.newSession')}</span>
                </a>
                {hasTasks && (
                  <button
                    type="button"
                    onClick={() => {
                      setFinding((prev) => {
                        if (prev) setQuery('');
                        return !prev;
                      });
                    }}
                    aria-label={t('tasks.p4.searchToggle')}
                    title={t('tasks.p4.searchToggle')}
                    aria-expanded={finding}
                    className={
                      'flex size-11 shrink-0 items-center justify-center rounded-full text-text-primary transition-colors tablet:hidden ' +
                      (finding ? 'bg-surface-card' : 'bg-transparent hover:bg-surface-card')
                    }
                  >
                    <MagnifyingGlass aria-hidden size={24} />
                  </button>
                )}
              </>
            )}
          </div>
        </header>

        {hasTasks && (
          <div className="flex flex-col gap-2 tablet:flex-row tablet:flex-wrap tablet:items-center tablet:gap-x-4 tablet:gap-y-2">
            {isPhone && finding && (
              <div className="flex min-h-13 items-center gap-2 rounded-full bg-surface-card pr-2 pl-5 focus-within:outline-2 focus-within:-outline-offset-2 focus-within:outline-accent tablet:hidden">
                <label htmlFor={searchId} className="sr-only">
                  {t('tasks.p4.searchLabel')}
                </label>
                <input
                  id={searchId}
                  autoFocus
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  placeholder={t('tasks.p4.searchPlaceholder')}
                  className="min-h-11 min-w-0 flex-1 bg-transparent text-body text-text-primary placeholder:text-text-muted focus:outline-none"
                />
                {query && (
                  <button
                    type="button"
                    onClick={() => setQuery('')}
                    aria-label={t('a11y.clearSearch')}
                    title={t('a11y.clearSearch')}
                    className="flex size-11 shrink-0 items-center justify-center rounded-full text-text-muted transition-colors hover:bg-surface-sunken hover:text-text-primary"
                  >
                    <X aria-hidden size={16} />
                  </button>
                )}
              </div>
            )}
            <SegmentedControl
              aria-label={t('tasks.p4.filterLabel')}
              surface={isPhone ? 'grouped' : 'page'}
              {...(isPhone ? { className: 'rounded-full [&_button]:rounded-full' } : {})}
              options={filterOptions}
              value={filter}
              onChange={setFilter}
            />
            {!split && <span className="hidden flex-1 tablet:block" />}
            {!isPhone && (
              <div
                className={
                  'hidden min-h-11 items-center gap-2 rounded-row border border-line bg-surface-card px-3 transition-colors focus-within:outline-2 focus-within:-outline-offset-2 focus-within:outline-accent tablet:flex ' +
                  (split ? 'w-full' : 'w-60 min-w-40')
                }
              >
                <label htmlFor={searchId} className="sr-only">
                  {t('tasks.p4.searchLabel')}
                </label>
                <input
                  id={searchId}
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  placeholder={t('tasks.p4.searchPlaceholder')}
                  className="min-h-11 min-w-0 flex-1 bg-transparent text-secondary text-text-primary placeholder:text-text-muted focus:outline-none"
                />
                {query && (
                  <button
                    type="button"
                    onClick={() => setQuery('')}
                    aria-label={t('a11y.clearSearch')}
                    title={t('a11y.clearSearch')}
                    className="-mr-2 flex size-11 shrink-0 items-center justify-center rounded-row text-text-muted transition-colors hover:bg-surface-sunken hover:text-text-primary"
                  >
                    <X aria-hidden size={16} />
                  </button>
                )}
              </div>
            )}
          </div>
        )}

        {loading ? (
          <section
            aria-label={t('tasks.list')}
            aria-busy
            className="overflow-hidden rounded-card bg-surface-card tablet:border tablet:border-line"
          >
            <SkeletonRows />
          </section>
        ) : !hasTasks ? (
          <section
            aria-label={t('tasks.list')}
            className="overflow-hidden rounded-card bg-surface-card tablet:border tablet:border-line"
          >
            <EmptyState icon={ListChecks} title={t('tasks.emptyTitle')}>
              <p className="max-w-100 text-secondary text-text-secondary">{t('tasks.emptyBody')}</p>
              <div className="flex flex-wrap items-center justify-center gap-2">
                <LinkButton
                  href={NEW_TASK_PATH}
                  onClick={onLinkClick(NEW_TASK_PATH, 'tasks')}
                  primary
                >
                  {t('tasks.newSession')}
                </LinkButton>
                <LinkButton href={PATHS.chat} onClick={onLinkClick('chat', 'tasks')}>
                  {t('tasks.emptyAction')}
                </LinkButton>
              </div>
            </EmptyState>
          </section>
        ) : filtered.length === 0 ? (
          <div className="flex flex-col items-start gap-3 px-1 tablet:px-0">
            <p className="text-body text-text-secondary">{t('tasks.searchEmpty')}</p>
            <div className="flex flex-wrap items-center gap-3">
              <Button
                type="button"
                variant="secondary"
                onClick={() => {
                  setFilter('all');
                  setQuery('');
                }}
              >
                {t('tasks.clearFilter')}
              </Button>
              <a
                href={PATHS.chat}
                onClick={onLinkClick(PATHS.chat, 'tasks')}
                className="inline-flex min-h-11 items-center text-secondary font-medium text-accent hover:underline"
              >
                {t('tasks.goToChat')}
              </a>
            </div>
          </div>
        ) : (
          <div className="flex flex-col gap-6 tablet:gap-8">
            {active.length > 0 && (
              <section aria-label={t('tasks.groupActive')} className="flex flex-col gap-3">
                <h2 className="px-1 text-heading font-semibold text-text-primary tablet:px-0 tablet:text-secondary">
                  {t('tasks.groupActive')}
                </h2>
                <ul className="overflow-hidden rounded-card bg-surface-card tablet:divide-y tablet:divide-line tablet:border tablet:border-line">
                  {active.map((task) => (
                    <TaskRow
                      key={task.id}
                      task={task}
                      now={now}
                      from="tasks"
                      selected={split && selectedTaskId === task.id}
                      hideChevron={split}
                      compact={split}
                      onSelect={split ? onSelectTask : undefined}
                    />
                  ))}
                </ul>
              </section>
            )}
            {done.length > 0 && (
              <section aria-label={t('tasks.groupEnded')} className="flex flex-col gap-3">
                <h2 className="px-1 text-heading font-semibold text-text-primary tablet:px-0 tablet:text-secondary">
                  {t('tasks.groupEnded')}
                </h2>
                <ul className="overflow-hidden rounded-card bg-surface-card tablet:divide-y tablet:divide-line tablet:border tablet:border-line">
                  {done.map((task) => (
                    <TaskRow
                      key={task.id}
                      task={task}
                      now={now}
                      from="tasks"
                      selected={split && selectedTaskId === task.id}
                      hideChevron={split}
                      compact={split}
                      onSelect={split ? onSelectTask : undefined}
                    />
                  ))}
                </ul>
              </section>
            )}
          </div>
        )}
      </div>

      {!split && <TasksBottomComposer state={state} split={split} isPhone={isPhone} />}
    </div>
  );
}
