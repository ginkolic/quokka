// Where a task's newest result arrived, when its card is further up the conversation (DESIGN 4):
// the task, how it ended and its conclusion, unframed. It opens the task; the card keeps the actions.
import { clockTime, taskConversationConclusion } from '@quokka/client-core';
import type { Task } from '@quokka/protocol';
import { t } from '@quokka/strings';
import { CaretRight } from '@phosphor-icons/react';
import { taskPath } from '../lib/router.ts';
import { useShell } from '../lib/shell-context.ts';
import { StatusMark } from './task-parts.tsx';

export function TaskFinishedLine({ task, at }: { task: Task; at: string }) {
  const { openTaskPanel } = useShell();
  const conclusion = taskConversationConclusion(task);
  return (
    <a
      href={taskPath(task.id)}
      onClick={(event) => {
        if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
          return;
        event.preventDefault();
        openTaskPanel(task.id, 'chat');
      }}
      className="-mx-2 flex min-h-11 min-w-0 flex-col justify-center rounded-row px-2 py-2 text-secondary text-text-secondary transition-colors hover:bg-surface-sunken focus-visible:outline-2 focus-visible:outline-accent tablet:min-h-9"
    >
      <span className="flex min-w-0 items-center gap-2">
        <span className="flex size-4 shrink-0 items-center justify-center">
          <StatusMark status={task.status} />
        </span>
        <span className="min-w-0 truncate font-medium text-text-primary">{task.title}</span>
        <span className="shrink-0">{t(`task.status.${task.status}`)}</span>
        <time dateTime={at} className="ml-auto shrink-0 text-caption text-text-muted tabular-nums">
          {clockTime(at)}
        </time>
        <CaretRight aria-hidden size={14} className="shrink-0 text-text-muted" />
      </span>
      {conclusion && (
        <span
          className={
            'ml-6 line-clamp-2 [overflow-wrap:anywhere] ' +
            (task.status === 'failed' ? 'text-status-failed' : '')
          }
        >
          {conclusion}
        </span>
      )}
    </a>
  );
}
