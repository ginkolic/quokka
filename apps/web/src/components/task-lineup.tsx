// Several agents on one task (DESIGN 4): the lineup in a metadata line, one agent's part of the
// stream, and the row that waits for the person to hand the task over.
import { lineupLabel, taskLineup, type AssignmentGroup } from '@quokka/client-core';
import type { Task } from '@quokka/protocol';
import { t } from '@quokka/strings';
import { CaretRight, Check } from '@phosphor-icons/react';
import {
  Fragment,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react';
import { FoldableRegion } from './task-detail-parts.tsx';
import { Button } from './ui.tsx';

/** `claude › codex`, or the one agent of any other task. */
export function TaskLineup({ task }: { task: Pick<Task, 'runtime' | 'assignments'> }) {
  const lineup = taskLineup(task);
  if (!lineup) return <>{task.runtime}</>;
  return (
    <span>
      <span className="sr-only">{lineupLabel(lineup)}</span>
      <span aria-hidden>
        {lineup.map((item) => (
          <Fragment key={item.key}>
            {item.separator && <span className="text-text-muted">{item.separator}</span>}
            <span
              className={
                item.state === 'current' ? 'font-semibold text-text-primary' : 'text-text-muted'
              }
            >
              {item.runtime}
            </span>
          </Fragment>
        ))}
      </span>
    </span>
  );
}

/**
 * One agent's part of the stream. Once a later agent has started it folds into one row, but never
 * under the reader: a part that is on screen at that moment folds only after it has scrolled away,
 * and what the reader is looking at stays where it is.
 */
export function AssignmentSection<T>({
  group,
  divided,
  scrollRef,
  children,
}: {
  group: AssignmentGroup<T>;
  /** Set apart from the part before it. */
  divided: boolean;
  scrollRef: RefObject<HTMLElement | null>;
  children: ReactNode;
}) {
  const finished = group.finished !== undefined;
  const [open, setOpen] = useState(!finished);
  const [touched, setTouched] = useState(false);
  const sectionRef = useRef<HTMLElement>(null);
  const bottomBefore = useRef<number | undefined>(undefined);

  // This part was open when the next agent started: fold it once nobody can be reading it.
  useEffect(() => {
    const section = sectionRef.current;
    if (!finished || !open || touched || !section || typeof IntersectionObserver === 'undefined')
      return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (!entry || entry.isIntersecting) return;
        bottomBefore.current = section.getBoundingClientRect().bottom;
        setOpen(false);
      },
      { root: scrollRef.current },
    );
    observer.observe(section);
    return () => observer.disconnect();
  }, [finished, open, touched, scrollRef]);

  useLayoutEffect(() => {
    const before = bottomBefore.current;
    const scroller = scrollRef.current;
    const section = sectionRef.current;
    bottomBefore.current = undefined;
    if (open || before === undefined || !scroller || !section) return;
    const moved = section.getBoundingClientRect().bottom - before;
    // Only what was above the reader moves them; the browser has not corrected for it yet.
    if (moved !== 0 && before <= scroller.getBoundingClientRect().top) scroller.scrollTop += moved;
  }, [open, scrollRef]);

  const toggle = (next: boolean) => {
    setTouched(true);
    setOpen(next);
  };

  return (
    <section
      ref={sectionRef}
      aria-label={group.caption}
      className={
        'flex min-w-0 flex-col ' +
        (finished && !open ? '' : 'gap-3.5 ') +
        (divided ? 'border-t border-line pt-5' : '')
      }
    >
      {finished ? (
        <button
          type="button"
          aria-expanded={open}
          onClick={() => toggle(!open)}
          className="flex min-h-11 w-full min-w-0 cursor-pointer items-center gap-2 rounded-row text-left text-secondary text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
        >
          {group.completed && (
            <>
              <Check aria-hidden size={16} weight="bold" className="shrink-0 text-status-done" />
              <span className="sr-only">{t('task.status.done')}</span>
            </>
          )}
          <span className="min-w-0 flex-1 truncate tabular-nums">{group.finished}</span>
          <CaretRight
            aria-hidden
            size={16}
            className={
              'shrink-0 text-text-muted transition-transform motion-reduce:transition-none ' +
              (open ? 'rotate-90' : '')
            }
          />
        </button>
      ) : (
        // A task with one agent has no caption. It keeps the same frame, so the page does not start
        // over under the reader when another agent is added.
        group.caption && (
          <h2 className="text-caption font-medium text-text-muted tabular-nums">{group.caption}</h2>
        )
      )}
      <FoldableRegion hidden={finished && !open} onReveal={() => toggle(true)}>
        <div className="flex min-w-0 flex-col gap-5 tablet:gap-6">{children}</div>
      </FoldableRegion>
    </section>
  );
}

/** One fact and one button: the person saw one agent's result and passes the task on. */
export function HandoverRow({
  headline,
  runtime,
  withNote,
  busy,
  disabled,
  onHandOver,
}: {
  headline: string;
  runtime: string;
  /** The composer holds a draft, which goes along. */
  withNote: boolean;
  busy: boolean;
  disabled: boolean;
  onHandOver: () => void;
}) {
  return (
    <section
      aria-label={t('task.status.waiting')}
      className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2 rounded-card border border-status-needs-you bg-surface-card py-2 pr-2 pl-4"
    >
      <span className="flex min-w-0 flex-1 basis-48 items-center gap-2 py-1">
        <span aria-hidden className="size-2 shrink-0 rounded-full bg-status-needs-you" />
        <span className="min-w-0 [overflow-wrap:anywhere] text-text-primary">{headline}</span>
      </span>
      <Button
        type="button"
        variant="primary"
        loading={busy}
        disabled={disabled}
        onClick={onHandOver}
        className="grow tablet:grow-0"
      >
        {t(withNote ? 'task.handover.giveWithNote' : 'task.handover.give', { runtime })}
      </Button>
    </section>
  );
}
