// Compact task result card in Conversation (Issue #176, DESIGN 1.1, 4, 8, 14):
// shows title, status, runtime + start time, one-sentence structured conclusion, and 1–2 key facts
// (output count or branch/PR). The whole card is a single semantic link via a stretched `<a>`
// (`after:absolute after:inset-0`) with keyboard Enter/Space support and a sibling `z-10`
// "继续指示" button so nested interactive controls never collide.
import {
  advanceTaskNext,
  buildTaskCardSummary,
  canContinueTaskResult,
  formatTaskStartedAt,
  isPendingNextTask,
  pendingHandover,
  taskConversationConclusion,
  taskImageUrl,
  taskRounds,
} from '@quokka/client-core';
import type { DynamicNextAction, Task } from '@quokka/protocol';
import { t } from '@quokka/strings';
import { ArrowBendUpRight, CaretRight } from '@phosphor-icons/react';
import { memo, useMemo, useState } from 'react';
import { taskPath } from '../lib/router.ts';
import { useShell } from '../lib/shell-context.ts';
import { useMarkdownMedia } from './markdown-context.tsx';
import { TaskLineup } from './task-lineup.tsx';
import { StatusMark } from './task-parts.tsx';
import { Alert, AttachmentGallery, Button, cardClass, MetaLine } from './ui.tsx';

export interface TaskResultCardProps {
  task: Task;
  resultKey?: string | undefined;
  now: number;
  offline?: boolean | undefined;
  onContinueTask?: ((task: Task) => void) | undefined;
}

export const TaskResultCard = memo(function TaskResultCard({
  task,
  resultKey,
  now,
  offline = false,
  onContinueTask,
}: TaskResultCardProps) {
  const { openTaskPanel } = useShell();
  const { onPreviewImage } = useMarkdownMedia();
  const [busyKey, setBusyKey] = useState<string | undefined>();
  const [actionError, setActionError] = useState<string | undefined>();
  const outputAttachments = useMemo(
    () =>
      (task.outputImages ?? []).map((img) => ({
        id: img.path,
        kind: 'image' as const,
        url: taskImageUrl(task.id, img.path),
        filename: img.path.split('/').pop() || img.path,
        bytes: img.bytes,
        width: img.width,
        height: img.height,
      })),
    [task.id, task.outputImages],
  );
  const pendingNext = isPendingNextTask(task);
  const closure = pendingNext ? task.closure : undefined;
  // The result cannot be read here, so handing the task over happens on its page (DESIGN 4).
  const handover = pendingHandover(task) !== undefined;
  const summaryView = buildTaskCardSummary(task);
  const canContinue = !offline && Boolean(onContinueTask) && canContinueTaskResult(task);
  const turnCount = taskRounds(task);
  const startedAt = task.createdAt || task.startedAt;
  const startedLabel = formatTaskStartedAt(startedAt);
  const keyHighlights: string[] = [];
  if (summaryView.outputText) keyHighlights.push(summaryView.outputText);
  if (summaryView.prLabel && keyHighlights.length < 2) {
    keyHighlights.push(summaryView.prLabel);
  } else if (summaryView.branch && keyHighlights.length < 2) {
    keyHighlights.push(t('task.result.branch', { branch: summaryView.branch }));
  }

  const metaItems = [
    summaryView.statusLabel,
    <TaskLineup key="lineup" task={task} />,
    startedLabel && (
      <time key="started" dateTime={startedAt} className="tabular-nums">
        {startedLabel}
      </time>
    ),
    ...keyHighlights,
    ...(turnCount > 1 ? [t('tasks.turnsCount', { count: turnCount })] : []),
    summaryView.durationText,
  ];

  const compactStopped =
    task.status === 'stopped' && !summaryView.conclusion && keyHighlights.length === 0;
  const openAria = t('task.card.openAria', { title: task.title });

  const handleOpenTask = (event: React.MouseEvent<HTMLAnchorElement>) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
      return;
    event.preventDefault();
    openTaskPanel(task.id, 'chat');
  };

  const handleOpenKeyDown = (event: React.KeyboardEvent<HTMLAnchorElement>) => {
    if (event.key !== ' ') return;
    event.preventDefault();
    openTaskPanel(task.id, 'chat');
  };

  const stretchedLinkClass =
    'min-w-0 truncate font-semibold text-text-primary focus-visible:outline-none ' +
    'after:absolute after:inset-0 after:rounded-card after:content-[""] ' +
    'focus-visible:after:outline-2 focus-visible:after:-outline-offset-2 focus-visible:after:outline-accent';

  if (compactStopped) {
    return (
      <article
        data-task-result-key={resultKey}
        className={
          'relative flex min-w-0 rounded-card bg-surface-sunken px-4 py-3 transition-[background-color,opacity] hover:bg-line active:opacity-90 ' +
          (canContinue
            ? 'flex-col gap-2 tablet:flex-row tablet:items-center tablet:justify-between tablet:gap-4'
            : 'items-center justify-between gap-3')
        }
      >
        <div className="flex min-w-0 flex-1 items-start gap-3">
          <span className="mt-1 flex size-4 shrink-0 items-center justify-center">
            <StatusMark status={task.status} />
          </span>
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <a
              href={taskPath(task.id)}
              aria-label={openAria}
              onClick={handleOpenTask}
              onKeyDown={handleOpenKeyDown}
              className={stretchedLinkClass}
            >
              {task.title}
            </a>
            <MetaLine items={metaItems} />
          </div>
        </div>
        <div
          className={
            canContinue
              ? '-mx-2 -mb-1 flex shrink-0 items-center justify-between gap-1 tablet:mx-0 tablet:-my-1 tablet:-mr-1 tablet:justify-end'
              : 'flex shrink-0 items-center'
          }
        >
          {canContinue && onContinueTask && (
            <Button
              type="button"
              variant="ghost"
              onClick={() => onContinueTask(task)}
              className="relative z-10 inline-flex items-center gap-2 px-3 hover:bg-surface-card"
            >
              <ArrowBendUpRight aria-hidden size={16} />
              <span>{t('assistant.taskCard.continueTask')}</span>
            </Button>
          )}
          <CaretRight aria-hidden size={16} className="shrink-0 text-text-muted" />
        </div>
      </article>
    );
  }

  const runNextAction = async (key: string, action?: DynamicNextAction) => {
    setBusyKey(key);
    setActionError(undefined);
    const res = action
      ? await advanceTaskNext(task.id, { kind: 'action', actionId: action.id })
      : await advanceTaskNext(task.id, { kind: 'settle' });
    setBusyKey(undefined);
    if (res.ok) return;
    setActionError(
      res.status === 0 ? t('needsYou.actOffline') : res.message || t('needsYou.itemFailed'),
    );
  };

  const quickActions = closure?.nextActions.slice(0, 2) ?? [];
  const cardConclusion = taskConversationConclusion(task);

  return (
    <article
      data-task-result-key={resultKey}
      className={
        `${cardClass} relative flex min-w-0 flex-col overflow-hidden transition-[background-color,opacity] hover:bg-surface-sunken active:opacity-90` +
        (pendingNext ? ' border-status-needs-you' : '')
      }
    >
      <div
        className={`flex items-start gap-3 px-4 pt-3 ${cardConclusion || summaryView.earlier.length > 0 ? 'pb-2' : 'pb-3'}`}
      >
        <span className="mt-1 flex size-4 shrink-0 items-center justify-center">
          <StatusMark status={task.status} />
        </span>
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex min-w-0 items-center justify-between gap-2">
            <a
              href={taskPath(task.id)}
              aria-label={openAria}
              onClick={handleOpenTask}
              onKeyDown={handleOpenKeyDown}
              className={stretchedLinkClass}
            >
              {task.title}
            </a>
            {pendingNext && !handover ? (
              <span className="shrink-0 rounded-mark bg-status-needs-you-soft px-2 py-0.5 text-caption font-medium text-status-needs-you">
                {closure?.reasonLabel
                  ? t('task.closure.pendingBadgeWithReason', { reason: closure.reasonLabel })
                  : t('task.closure.pendingBadge')}
              </span>
            ) : (
              <CaretRight aria-hidden size={16} className="shrink-0 text-text-muted" />
            )}
          </span>
          <MetaLine items={metaItems} />
        </div>
      </div>

      {(cardConclusion || summaryView.earlier.length > 0) && (
        <div className="flex flex-col gap-1 px-4 pb-3">
          {summaryView.earlier.map((line) => (
            <p
              key={line}
              className="line-clamp-2 text-secondary [overflow-wrap:anywhere] text-text-muted"
            >
              {line}
            </p>
          ))}
          <p
            className={
              'line-clamp-2 text-secondary [overflow-wrap:anywhere] ' +
              (task.status === 'failed' ? 'text-status-failed' : 'text-text-secondary')
            }
          >
            {cardConclusion && summaryView.earlier.length > 0
              ? t('task.result.earlierRound', { round: turnCount, text: cardConclusion })
              : cardConclusion}
          </p>
        </div>
      )}

      {outputAttachments.length > 0 && onPreviewImage && (
        <div className="relative z-10 px-4 pb-3">
          <AttachmentGallery
            align="start"
            ariaLabel={t('task.outputImages')}
            attachments={outputAttachments}
            onPreview={(src, items, index) =>
              onPreviewImage(src, undefined, items ? { items, index: index ?? 0 } : undefined)
            }
          />
        </div>
      )}

      {actionError && (
        <div className="px-4 pb-2">
          <Alert message={actionError} />
        </div>
      )}

      {handover ? null : pendingNext ? (
        <div className="relative z-10 flex flex-wrap items-center justify-between gap-2 border-t border-line px-3 py-2">
          <div className="flex flex-wrap items-center gap-2">
            {quickActions.map((act, idx) => (
              <Button
                key={act.id}
                type="button"
                variant={idx === 0 ? 'primary' : 'secondary'}
                disabled={offline || busyKey !== undefined}
                loading={busyKey === act.id}
                onClick={() => void runNextAction(act.id, act)}
              >
                {act.label}
              </Button>
            ))}
            <Button
              type="button"
              variant="ghost"
              disabled={offline || busyKey !== undefined}
              loading={busyKey === 'settle'}
              loadingLabel={t('task.closure.settling')}
              onClick={() => void runNextAction('settle')}
            >
              {t('task.closure.settle')}
            </Button>
          </div>
          <a
            href={taskPath(task.id)}
            onClick={handleOpenTask}
            className="inline-flex min-h-11 shrink-0 items-center gap-1 rounded-button px-2 text-secondary font-medium text-accent transition-opacity hover:opacity-80"
          >
            <span>{t('task.closure.viewAllOptions')}</span>
            <CaretRight aria-hidden size={16} />
          </a>
        </div>
      ) : (
        canContinue &&
        onContinueTask && (
          <div className="flex flex-wrap items-center gap-2 border-t border-line px-2 py-1">
            <Button
              type="button"
              variant="ghost"
              onClick={() => onContinueTask(task)}
              className="relative z-10 inline-flex items-center gap-2 px-3"
            >
              <ArrowBendUpRight aria-hidden size={16} />
              <span>{t('assistant.taskCard.continueTask')}</span>
            </Button>
          </div>
        )
      )}
    </article>
  );
});
