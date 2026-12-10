// One collapsed row in Today / Needs you (DESIGN 3, Today redesign §5.1):
// - Event-source rows carry a needs-you dot, title, single meta line, and exactly one Chip action
//   ("修复这个 CI", "让助手草拟回复", "交给助手", "就用这个时间", or "查看修复进度").
// - Collapsed approval rows carry a needs-you dot, title, runtime · time · effect (confirm-floor
//   irreversible in status.needsYou), and a single accent "查看并决定" link label.
import { Dialog } from '@base-ui/react/dialog';
import { Menu } from '@base-ui/react/menu';
import {
  actOnItem,
  canMarkItemDone,
  dismissItem,
  isGithubThread as isThread,
  markItemDone,
  suggestedAction as suggested,
  updateRoutine,
  type SuggestedAction as Suggested,
} from '@quokka/client-core';
import type { Approval, NeedsYouItem, Routine, Task } from '@quokka/protocol';
import { t } from '@quokka/strings';
import {
  ArrowSquareOut,
  CaretRight,
  ChatCircle,
  Check,
  DotsThreeVertical,
  EyeSlash,
} from '@phosphor-icons/react';
import { useState } from 'react';
import { navigateTo, onLinkClick, PATHS, taskPath } from '../lib/router.ts';
import { useShell } from '../lib/shell-context.ts';
import { relativeTime } from '../lib/time.ts';
import { setAssistantPrefill } from '../pages/chat.tsx';
import { approvalAgeLabel, approvalRuntimeLabel } from './approval-card.tsx';
import { StatusMark } from './task-parts.tsx';
import {
  Alert,
  backdropClass,
  Button,
  Chip,
  chipClass,
  CollapsibleText,
  dialogPopupMotionClass,
  menuItemClass,
  menuPopupClass,
  touchAreaClass,
  WorkingRing,
  type SettleGuard,
} from './ui.tsx';

/** Whether a GitHub thread item specifically calls for drafting a reply (mention/comment). */
export function isReplyPromptItem(item: NeedsYouItem): boolean {
  return isThread(item) && (item.why.includes(t('today.mentionKeyword')) || item.why.includes('@'));
}

/** Hand the item to the assistant, with a draft that names it but carries no internal id. */
function askAssistant(item: NeedsYouItem, customPrompt?: string) {
  setAssistantPrefill(
    customPrompt ??
      t(isReplyPromptItem(item) ? 'needsYou.promptDraftReply' : 'needsYou.promptHandle'),
    {
      kind: 'item',
      id: item.id,
      title: item.title,
    },
  );
  navigateTo(PATHS.chat, 'today');
}

function ItemAction({
  item,
  task,
  brief,
  action,
  compact = false,
  offline = false,
  settle,
}: {
  item: NeedsYouItem;
  task: Task | undefined;
  brief: Routine | undefined;
  action: Suggested;
  compact?: boolean;
  offline?: boolean;
  settle?: SettleGuard | undefined;
}) {
  const { openTaskPanel } = useShell();
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [confirmFixCi, setConfirmFixCi] = useState(false);

  if (action === 'view-fix' && task)
    return (
      <a
        href={taskPath(task.id)}
        onClick={(event) => {
          if (
            event.button !== 0 ||
            event.metaKey ||
            event.ctrlKey ||
            event.shiftKey ||
            event.altKey
          )
            return;
          event.preventDefault();
          if (settle?.settling()) return;
          openTaskPanel(task.id, 'today');
        }}
        className={chipClass('page')}
      >
        <StatusMark status={task.status} />
        {t('needsYou.viewFix')}
      </a>
    );

  if (action === 'ask') {
    const label = t(
      isReplyPromptItem(item)
        ? compact
          ? 'today.shortDraftReply'
          : 'needsYou.draftReply'
        : 'needsYou.askAssistant',
    );
    const onAsk = () => askAssistant(item);
    return (
      <Chip surface="page" disabled={offline} onClick={settle ? settle.guard(onAsk) : onAsk}>
        {label}
      </Chip>
    );
  }

  /** Run the call; on success the item leaves through the event stream, on every device. */
  const run = async <T,>(
    call: () => Promise<{ ok: true; value: T } | { ok: false; status: number; message?: string }>,
    then?: (value: T) => void,
  ) => {
    setSending(true);
    setError(undefined);
    const result = await call();
    setSending(false);
    if (result.ok) then?.(result.value);
    else setError(result.status === 0 ? t('needsYou.actOffline') : result.message);
  };

  const onKeepBrief = () => {
    if (!brief) return;
    void run(() => updateRoutine(brief.id, { confirmed: true }));
  };

  const onFixCi = () => {
    setConfirmFixCi(false);
    void run(
      () => actOnItem(item.id),
      (fix) => navigateTo(taskPath(fix.id), 'today'),
    );
  };

  return (
    <div className="flex flex-col items-end gap-1">
      {action === 'keep-brief' && brief ? (
        <Chip
          surface="page"
          loading={sending}
          loadingLabel={t('common.saving')}
          disabled={offline}
          onClick={settle ? settle.guard(onKeepBrief, { moves: true }) : onKeepBrief}
        >
          {t('routines.keepTime')}
        </Chip>
      ) : (
        <>
          <Chip
            surface="page"
            loading={sending}
            loadingLabel={t('needsYou.acting')}
            disabled={offline}
            onClick={
              settle
                ? settle.guard(() => setConfirmFixCi(true), { moves: true })
                : () => setConfirmFixCi(true)
            }
          >
            {t(compact ? 'today.shortFixCi' : 'needsYou.fixCi')}
          </Chip>
          <Dialog.Root open={confirmFixCi} onOpenChange={setConfirmFixCi}>
            <Dialog.Portal>
              <Dialog.Backdrop className={backdropClass} />
              <Dialog.Popup
                className={`fixed top-1/2 left-1/2 z-50 flex w-[min(calc(100vw-32px),440px)] -translate-x-1/2 -translate-y-1/2 flex-col gap-4 rounded-sheet border border-line bg-surface-card p-6 text-text-primary shadow-overlay ${dialogPopupMotionClass}`}
              >
                <div className="flex flex-col gap-2">
                  <Dialog.Title className="text-heading font-semibold text-text-primary">
                    {t('needsYou.fixCiConfirmTitle')}
                  </Dialog.Title>
                  <Dialog.Description className="text-body text-text-secondary">
                    {t('needsYou.fixCiConfirmBody', { repo: item.repository ?? item.title })}
                  </Dialog.Description>
                  <p className="rounded-mark bg-surface-sunken px-3 py-2 text-secondary text-text-primary">
                    {item.title}
                    {item.why ? ` · ${item.why}` : ''}
                  </p>
                </div>
                <div className="flex items-center justify-end gap-2">
                  <Button type="button" variant="ghost" onClick={() => setConfirmFixCi(false)}>
                    {t('common.cancel')}
                  </Button>
                  <Button type="button" variant="primary" onClick={onFixCi}>
                    {t('needsYou.fixCiConfirmStart')}
                  </Button>
                </div>
              </Dialog.Popup>
            </Dialog.Portal>
          </Dialog.Root>
        </>
      )}
      <Alert message={error} />
    </div>
  );
}

function ItemMenu({
  item,
  showAsk,
  disabled = false,
  onError,
  onDismissed,
}: {
  item: NeedsYouItem;
  /** Offer handing it to the assistant here, when the row does not already show that. */
  showAsk: boolean;
  disabled?: boolean;
  onError: (message: string) => void;
  onDismissed?: ((item: NeedsYouItem) => void) | undefined;
}) {
  const [busy, setBusy] = useState(false);
  const [slowBusy, setSlowBusy] = useState(false);
  const run = (call: (id: string) => ReturnType<typeof dismissItem>, afterOk?: () => void) => {
    if (busy) return;
    setBusy(true);
    setSlowBusy(false);
    const timer = setTimeout(() => setSlowBusy(true), 1200);
    void call(item.id).then((result) => {
      clearTimeout(timer);
      // On success the item leaves through the event stream, on every device at once.
      if (result.ok) {
        afterOk?.();
      } else {
        setBusy(false);
        setSlowBusy(false);
        onError(
          result.status === 0
            ? t('needsYou.actOffline')
            : (result.message ?? t('needsYou.itemFailed')),
        );
      }
    });
  };
  return (
    <Menu.Root>
      <Menu.Trigger
        disabled={disabled || busy}
        aria-busy={busy || undefined}
        aria-label={busy ? t('common.processing') : t('needsYou.more')}
        title={busy ? t('common.processing') : t('needsYou.more')}
        className="flex min-h-11 min-w-11 shrink-0 items-center justify-center gap-1.5 rounded-button px-2 text-text-muted transition-colors hover:bg-surface-sunken hover:text-text-primary disabled:opacity-60"
      >
        {busy ? (
          <>
            <WorkingRing size="sm" tone="muted" />
            {slowBusy && <span className="text-caption">{t('common.processing')}</span>}
          </>
        ) : (
          <DotsThreeVertical aria-hidden size={20} />
        )}
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Positioner align="end" sideOffset={4} className="z-30">
          <Menu.Popup className={menuPopupClass}>
            {showAsk && (
              <Menu.Item onClick={() => askAssistant(item)} className={menuItemClass}>
                <ChatCircle aria-hidden size={20} className="text-text-secondary" />
                {t(isReplyPromptItem(item) ? 'needsYou.draftReply' : 'needsYou.askAssistant')}
              </Menu.Item>
            )}
            {canMarkItemDone(item) && (
              <Menu.Item onClick={() => run(markItemDone)} className={menuItemClass}>
                <Check aria-hidden size={20} className="text-text-secondary" />
                {t('needsYou.done')}
              </Menu.Item>
            )}
            <Menu.Item
              onClick={() => run(dismissItem, () => onDismissed?.(item))}
              className={menuItemClass}
            >
              <EyeSlash aria-hidden size={20} className="text-text-secondary" />
              {t('needsYou.dismiss')}
            </Menu.Item>
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
}

/**
 * Collapsed approval row inside Today's Needs you list (Today redesign §5.1): dot, title, single
 * meta line with confirm-floor irreversible in status.needsYou, and a single "查看并决定" link.
 */
export function CollapsedApprovalRow({
  approval,
  now,
  onOpen,
  settle,
}: {
  approval: Approval;
  now: number;
  onOpen: () => void;
  settle?: SettleGuard | undefined;
}) {
  const runtimeLabel = approvalRuntimeLabel(approval.runtime);
  const age = approvalAgeLabel(approval.createdAt, now);
  const meta = age
    ? t('today.approvalTaskMeta', { runtime: runtimeLabel, time: age })
    : runtimeLabel;
  const effect = approval.reversible ? t('approval.reversible') : t('approval.irreversible');
  const handleClick = settle ? settle.guard(onOpen, { moves: true }) : onOpen;

  return (
    <li>
      <button
        type="button"
        onClick={handleClick}
        aria-label={t('today.viewItemLabel', { title: approval.what, effect })}
        className="flex min-h-17 w-full cursor-pointer items-center gap-3 py-3 pr-3 pl-6 text-left transition-colors hover:bg-surface-sunken focus-visible:-outline-offset-2"
      >
        <span aria-hidden className="size-2 shrink-0 rounded-full bg-status-needs-you" />
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="line-clamp-2 font-semibold [overflow-wrap:anywhere] text-text-primary">
            {approval.what}
          </span>
          <span className="text-secondary text-text-secondary">
            {meta}
            {' · '}
            <span className={approval.reversible ? 'text-text-secondary' : 'text-status-needs-you'}>
              {effect}
            </span>
          </span>
        </span>
        <span className="inline-flex min-h-11 shrink-0 items-center px-3 text-secondary font-medium text-accent">
          {t('today.viewAndDecide')}
        </span>
      </button>
    </li>
  );
}

export function NeedsYouRow({
  item,
  now,
  task,
  brief,
  canAsk = false,
  offline = false,
  showMenu = true,
  compact = false,
  settle,
  onDismissed,
}: {
  item: NeedsYouItem;
  now: number;
  task?: Task | undefined;
  /** For the item asking to confirm the brief's time: the brief. */
  brief?: Routine | undefined;
  /** The assistant has a model set up, so it can take the item. */
  canAsk?: boolean;
  offline?: boolean;
  /** Keep quiet overflow menu available for Done / Dismiss (hidden when compact in narrow views). */
  showMenu?: boolean;
  /** Phone full-list compact layout: no dot, non-wrapping title + short action chip. */
  compact?: boolean;
  settle?: SettleGuard | undefined;
  onDismissed?: ((item: NeedsYouItem) => void) | undefined;
}) {
  const { openTaskPanel } = useShell();
  const github = item.source === 'github';
  const [error, setError] = useState<string | undefined>();
  const action = suggested(item, task, brief, canAsk);
  const openLabel = github ? t('needsYou.openOnGithub') : t('needsYou.open');
  const timeText = relativeTime(item.createdAt, now);
  const triage = item.triage;

  if (item.kind === 'review' && item.taskId) {
    const taskId = item.taskId;
    const altCount = Math.max(0, (task?.closure?.nextActions.length ?? 0) - 1);
    const metaParts = [
      item.suggestion ? t('task.closure.recommendPrefix', { label: item.suggestion }) : undefined,
      altCount > 0 ? t('task.closure.moreOptionsCount', { count: altCount }) : undefined,
      task?.runtime,
      timeText,
    ].filter((part): part is string => Boolean(part));
    const openReviewTask = (event: React.MouseEvent<HTMLAnchorElement>) => {
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
        return;
      }
      event.preventDefault();
      if (settle?.settling()) return;
      openTaskPanel(taskId, 'today');
    };
    return (
      <li
        className={
          compact
            ? 'flex min-h-20 items-center gap-3 py-3 pr-4 pl-5'
            : 'flex min-h-17 flex-wrap items-center gap-x-3 gap-y-2 py-3 pr-4 pl-6'
        }
      >
        {!compact && (
          <span aria-hidden className="size-2 shrink-0 rounded-full bg-status-needs-you" />
        )}
        <div
          className={
            compact ? 'flex min-w-0 flex-1 flex-col' : 'flex min-w-0 basis-48 flex-1 flex-col'
          }
        >
          <a
            href={taskPath(taskId)}
            onClick={openReviewTask}
            className={`max-w-full self-start font-semibold [overflow-wrap:anywhere] text-text-primary hover:underline ${compact ? 'truncate' : 'line-clamp-2'} ${touchAreaClass}`}
          >
            {item.title}
          </a>
          <span className="line-clamp-2 text-secondary [overflow-wrap:anywhere] text-text-secondary">
            {item.why}
          </span>
          {metaParts.length > 0 && (
            <span className="truncate text-caption text-text-muted">{metaParts.join(' · ')}</span>
          )}
        </div>
        <a
          href={taskPath(taskId)}
          onClick={openReviewTask}
          className={`inline-flex min-h-11 shrink-0 items-center gap-1 rounded-button px-2 text-secondary font-medium text-accent transition-opacity hover:opacity-80 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent ${touchAreaClass}`}
        >
          <span>{t('today.reviewAction')}</span>
          <CaretRight aria-hidden size={16} />
        </a>
      </li>
    );
  }

  return (
    <li
      className={
        compact
          ? 'flex min-h-20 items-center gap-3 py-3 pr-4 pl-5'
          : 'flex min-h-17 flex-wrap items-center gap-x-3 gap-y-2 py-3 pr-3 pl-6'
      }
    >
      {!compact && (
        <span aria-hidden className="size-2 shrink-0 rounded-full bg-status-needs-you" />
      )}
      <div
        className={
          compact ? 'flex min-w-0 flex-1 flex-col' : 'flex min-w-0 basis-48 flex-1 flex-col'
        }
      >
        {item.url?.startsWith('/') ? (
          // A place in the app, such as the brief in the conversation.
          <a
            href={item.url}
            onClick={onLinkClick(item.url, 'today')}
            className={`max-w-full self-start font-semibold [overflow-wrap:anywhere] text-text-primary hover:underline ${compact ? 'truncate' : 'line-clamp-2'} ${touchAreaClass}`}
          >
            {item.title}
          </a>
        ) : item.url ? (
          <a
            href={item.url}
            target="_blank"
            rel="noreferrer"
            title={openLabel}
            className={`group inline-flex max-w-full items-center gap-1.5 self-start font-semibold [overflow-wrap:anywhere] text-text-primary hover:underline ${touchAreaClass}`}
          >
            <span
              className={`min-w-0 [overflow-wrap:anywhere] ${compact ? 'truncate' : 'line-clamp-2'}`}
            >
              {item.title}
            </span>
            <ArrowSquareOut aria-hidden size={16} className="shrink-0 text-text-muted" />
            <span className="sr-only">{openLabel}</span>
          </a>
        ) : (
          <span
            className={`max-w-full font-semibold [overflow-wrap:anywhere] text-text-primary ${compact ? 'truncate' : 'line-clamp-2'}`}
          >
            {item.title}
          </span>
        )}
        <span className="line-clamp-2 text-secondary [overflow-wrap:anywhere] text-text-secondary">
          {item.why}
          {' · '}
          <time dateTime={item.createdAt} title={new Date(item.createdAt).toLocaleString('zh-CN')}>
            {timeText}
          </time>
        </span>
        {triage?.status === 'running' && (
          <span className="mt-1 inline-flex items-center gap-1.5 text-caption text-text-muted">
            <WorkingRing size="xs" tone="accent" />
            {t('triage.running')}
          </span>
        )}
        {triage?.status === 'done' && triage.summary && (
          <div className="mt-2 flex min-w-0 flex-col gap-1.5 rounded-row bg-surface-sunken px-3 py-2 text-secondary text-text-secondary">
            {triage.urgency === 'high' && (
              <span className="self-start text-caption font-medium text-status-needs-you">
                {t('triage.urgencyHigh')}
              </span>
            )}
            <CollapsibleText
              text={triage.summary}
              maxChars={180}
              maxLines={3}
              clampClass="line-clamp-3"
              textClassName="text-secondary text-text-secondary"
            />
            <div className="flex flex-wrap items-center gap-2">
              {!compact &&
                canAsk &&
                triage.options?.map((option) => (
                  <Chip
                    key={option.label}
                    surface="page"
                    disabled={offline}
                    onClick={() => askAssistant(item, option.prompt)}
                  >
                    {option.label}
                  </Chip>
                ))}
              {triage.taskId && (
                <a
                  href={taskPath(triage.taskId)}
                  onClick={(event) => {
                    if (
                      event.button !== 0 ||
                      event.metaKey ||
                      event.ctrlKey ||
                      event.shiftKey ||
                      event.altKey
                    ) {
                      return;
                    }
                    event.preventDefault();
                    if (settle?.settling()) return;
                    openTaskPanel(triage.taskId!, 'today');
                  }}
                  className={`self-start text-caption font-medium text-accent hover:underline ${touchAreaClass}`}
                >
                  {t('triage.viewTask')}
                </a>
              )}
            </div>
          </div>
        )}
        <Alert message={error} />
      </div>
      <div className="flex shrink-0 items-center gap-1">
        {action && (
          <ItemAction
            item={item}
            task={task}
            brief={brief}
            action={action}
            compact={compact}
            offline={offline}
            settle={settle}
          />
        )}
        {showMenu && item.source && (
          <ItemMenu
            item={item}
            showAsk={github && canAsk && action !== 'ask'}
            disabled={offline}
            onError={setError}
            onDismissed={onDismissed}
          />
        )}
      </div>
    </li>
  );
}
