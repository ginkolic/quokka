// The approval card (DESIGN 3, Today redesign §5.1): optional needs-you band (task title or
// confirm-floor header + runtime and elapsed time), title with reversible/irreversible mark, one
// line with where and why, worker summary when known, structured git-stat or exact preview, and
// answers guarded by useSettle so rapid clicks never trigger a newly revealed action.
import {
  approvalPreviewMeta,
  approvalReplyToView,
  cardQuestionThread,
  decideApproval,
  duration,
  type ConversationState,
  parsePushRepos,
} from '@quokka/client-core';
import type { Approval, ApprovalAnswer } from '@quokka/protocol';
import { t } from '@quokka/strings';
import {
  ArrowUUpLeft,
  CaretDown,
  Check,
  Clock,
  LockSimple,
  Prohibit,
  Warning,
  X,
  XCircle,
} from '@phosphor-icons/react';
import { useEffect, useId, useState } from 'react';
import { taskPath } from '../lib/router.ts';
import { removeSettledCard } from '../lib/settled-cards.ts';
import { useShell } from '../lib/shell-context.ts';
import { relativeTime } from '../lib/time.ts';
import { useNow } from '../lib/use-now.ts';
import { canAsk, CardQuestion } from './card-question.tsx';
import {
  Alert,
  Button,
  CollapsibleText,
  touchAreaClass,
  useSettle,
  type SettleGuard,
} from './ui.tsx';

export interface ParsedPreviewFile {
  path: string;
  added: number;
  removed: number;
  addPx: number;
  removePx: number;
}

export interface ParsedPreviewStat {
  command: string;
  totalAdded: number;
  totalRemoved: number;
  files: ParsedPreviewFile[];
}

/**
 * Parse a git-push preview that contains a command line followed by `git diff --stat` rows
 * so desktop Today and mobile Decision can render proportional diff bars (Today redesign §5.1).
 */
export function parsePreviewGitStat(preview: string): ParsedPreviewStat | undefined {
  const lines = preview
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length < 3) return undefined;
  const command = lines[0]!;
  const summaryLine = lines.at(-1)!;
  const summaryMatch = summaryLine.match(
    /(\d+)\s+files?\s+changed(?:,\s+(\d+)\s+insertions?\(\+\))?(?:,\s+(\d+)\s+deletions?\(-\))?/,
  );
  if (!summaryMatch) return undefined;

  const rawFiles: { path: string; total: number; plus: number; minus: number }[] = [];
  for (const line of lines.slice(1, -1)) {
    const m = line.match(/^(.+?)\s*\|\s*(\d+)\s*([+-]*)$/);
    if (!m) return undefined;
    const bar = m[3] ?? '';
    rawFiles.push({
      path: m[1]!.trim(),
      total: Number(m[2]),
      plus: (bar.match(/\+/g) ?? []).length,
      minus: (bar.match(/-/g) ?? []).length,
    });
  }
  if (rawFiles.length === 0) return undefined;

  const totalAdded = Number(summaryMatch[2] ?? 0);
  const totalRemoved = Number(summaryMatch[3] ?? 0);
  const maxChanges = Math.max(1, ...rawFiles.map((f) => f.total));

  const files: ParsedPreviewFile[] = rawFiles.map((f) => {
    const marks = f.plus + f.minus;
    const added = marks > 0 ? Math.round((f.total * f.plus) / marks) : f.total;
    const removed = Math.max(0, f.total - added);
    const barTotal = Math.max(12, Math.round((f.total / maxChanges) * 68));
    const addPx =
      added > 0 ? Math.max(6, Math.round((added / Math.max(1, f.total)) * barTotal)) : 0;
    const removePx = removed > 0 ? Math.max(6, barTotal - addPx) : 0;
    return { path: f.path, added, removed, addPx, removePx };
  });

  return { command, totalAdded, totalRemoved, files };
}

export function floorKind(approval: Approval): string {
  if (approval.effect === 'sends-as-user') return t('approval.floor.sendsAsUser');
  if (approval.effect === 'public') return t('approval.floor.public');
  if (approval.effect === 'money') return t('approval.floor.money');
  return t('approval.floor.other');
}

export function approvalRuntimeLabel(runtime: string): string {
  return runtime === 'assistant' ? t('today.approvalAssistant') : runtime;
}

export function approvalAgeLabel(createdAt: string, now: number): string {
  const ms = Math.max(0, now - Date.parse(createdAt));
  return Number.isFinite(ms) ? duration(ms) : '';
}

/**
 * Compact-by-default preview container for approval cards (DESIGN 3): short text shows in full
 * with zero extra chrome; long text collapses to a clean excerpt with a one-click toggle to
 * inspect the complete exact text without pushing the decision buttons off-screen.
 */
export function ApprovalPreviewContent({
  text,
  tone,
  ariaLabel,
  maxLines,
  maxChars,
  resetKey,
}: {
  text: string;
  tone: 'prose' | 'code' | 'bubble-accent' | 'bubble-sunken';
  ariaLabel?: string | undefined;
  maxLines?: number | undefined;
  maxChars?: number | undefined;
  resetKey?: string | undefined;
}) {
  const [expanded, setExpanded] = useState(false);
  useEffect(() => {
    setExpanded(false);
  }, [resetKey, text]);

  const meta = approvalPreviewMeta(text, {
    ...(maxLines === undefined ? {} : { maxLines }),
    ...(maxChars === undefined ? {} : { maxChars }),
  });
  const shown = meta.collapsible && !expanded ? meta.compact : meta.text;
  const expandLabel =
    meta.lineCount > (maxLines ?? 5)
      ? t('approval.previewExpandLines', { lines: meta.lineCount })
      : t('approval.previewExpand');

  const bodyClass =
    tone === 'bubble-accent'
      ? 'rounded-sheet bg-accent-soft px-4 py-3 text-body text-text-primary whitespace-pre-wrap [overflow-wrap:anywhere]'
      : tone === 'bubble-sunken'
        ? 'rounded-sheet bg-surface-sunken px-4 py-3 text-body text-text-primary whitespace-pre-wrap [overflow-wrap:anywhere]'
        : tone === 'prose'
          ? 'rounded-row bg-surface-sunken px-4 py-3 font-sans text-body text-text-primary whitespace-pre-wrap break-words'
          : 'rounded-row bg-surface-sunken px-4 py-3 font-mono text-secondary text-text-primary whitespace-pre-wrap break-words';

  const scrollClass = expanded ? ' max-h-96 overflow-auto' : ' overflow-x-auto';

  return (
    <div className="flex flex-col gap-1">
      {tone === 'bubble-accent' || tone === 'bubble-sunken' ? (
        <p
          tabIndex={ariaLabel ? 0 : undefined}
          role={ariaLabel ? 'region' : undefined}
          aria-label={ariaLabel}
          className={`${bodyClass}${scrollClass}`}
        >
          {shown}
        </p>
      ) : (
        <pre
          tabIndex={0}
          role="region"
          aria-label={ariaLabel}
          className={`${bodyClass}${scrollClass}`}
        >
          {shown}
        </pre>
      )}
      {meta.collapsible && (
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
          className="inline-flex min-h-11 items-center gap-1 self-start rounded-row px-2 text-secondary font-medium text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary"
        >
          <span>{expanded ? t('approval.previewCollapse') : expandLabel}</span>
          <CaretDown
            aria-hidden
            size={16}
            className={
              expanded
                ? 'rotate-180 transition-transform motion-reduce:transition-none'
                : 'transition-transform motion-reduce:transition-none'
            }
          />
        </button>
      )}
    </div>
  );
}

/** Fixed marks and words, never color alone (DESIGN 3, 5, 9). */
function EffectMarks({
  approval,
  showFloorMark = true,
}: {
  approval: Approval;
  showFloorMark?: boolean;
}) {
  return (
    <span className="flex flex-wrap items-center gap-2 text-secondary">
      {showFloorMark && approval.confirmFloor && (
        <span className="inline-flex items-center gap-1 rounded-mark border border-status-needs-you px-2 py-0.5 text-caption font-medium text-status-needs-you">
          <LockSimple aria-hidden size={16} />
          {t('approval.floorMark', { kind: floorKind(approval) })}
        </span>
      )}
      {approval.reversible ? (
        <span className="inline-flex min-h-7.5 items-center gap-1 text-secondary text-text-secondary">
          <ArrowUUpLeft aria-hidden size={16} />
          {t('approval.reversible')}
        </span>
      ) : (
        <span className="inline-flex min-h-7.5 items-center gap-1 text-secondary font-medium text-status-needs-you">
          <Warning aria-hidden size={16} />
          {t('approval.irreversible')}
        </span>
      )}
    </span>
  );
}

/** What came of a settled card, in words that say who acted (DESIGN 12). */
function settledWords(approval: Approval): string {
  if (approval.state === 'approved')
    return approval.answer === 'task'
      ? t('approval.settled.task')
      : approval.answer === 'always'
        ? t('approval.settled.always')
        : t('approval.settled.once');
  if (approval.state === 'denied') return t('approval.settled.denied');
  if (approval.state === 'expired') return t('approval.settled.expired');
  if (approval.decidedBy === 'cancelled') return t('approval.settled.cancelled');
  if (approval.decidedBy === 'restart') return t('approval.settled.restart');
  return t('approval.settled.stale');
}

function SettledMark({ approval }: { approval: Approval }) {
  if (approval.state === 'approved')
    return <Check aria-hidden size={20} className="shrink-0 text-status-done" />;
  if (approval.state === 'denied')
    return <XCircle aria-hidden size={20} className="shrink-0 text-text-muted" />;
  if (approval.state === 'expired')
    return <Clock aria-hidden size={20} className="shrink-0 text-text-muted" />;
  return <Prohibit aria-hidden size={20} className="shrink-0 text-text-muted" />;
}

/**
 * A card that is no longer waiting: what it was, what came of it and when, and nothing to approve
 * (DESIGN 3, states). It stays where the card was until it leaves or the person removes it.
 */
export function SettledCard({ approval }: { approval: Approval }) {
  const now = useNow(30_000);
  const words = settledWords(approval);
  return (
    <li className="qk-enter rounded-card border border-line bg-surface-card">
      <article
        aria-label={t('approval.card', { what: approval.what })}
        className="flex min-h-14 items-center gap-3 py-2 pr-2 pl-6"
      >
        <span className="qk-pop flex shrink-0 items-center justify-center">
          <SettledMark approval={approval} />
        </span>
        <div className="flex min-w-0 flex-1 flex-col py-1">
          <p className="line-clamp-2 font-medium [overflow-wrap:anywhere] text-text-primary">
            {approval.what}
          </p>
          <p role="status" className="text-secondary text-text-secondary">
            {approval.decidedAt
              ? t('approval.settled.when', {
                  what: words,
                  when: relativeTime(approval.decidedAt, now),
                })
              : words}
          </p>
        </div>
        <button
          type="button"
          onClick={() => removeSettledCard(approval.id)}
          aria-label={t('approval.settled.remove')}
          title={t('approval.settled.remove')}
          className="flex size-11 shrink-0 items-center justify-center rounded-button text-text-muted transition-colors hover:bg-surface-sunken hover:text-text-primary"
        >
          <X aria-hidden size={20} />
        </button>
      </article>
    </li>
  );
}

export interface ApprovalCardProps {
  approval: Approval;
  /** The conversation, for asking the assistant about the card on the card itself. */
  conversation?: ConversationState | undefined;
  /** The asking task's title, when the page knows it. */
  taskTitle?: string | undefined;
  /** One-line summary from the worker explaining what it did before asking. */
  workerSummary?: string | undefined;
  /** When true, renders its own card frame (confirm-floor outlined in needs-you color). */
  standalone?: boolean;
  /** Shown on the asking task's own page, where naming and linking that task says nothing new. */
  onTaskPage?: boolean;
  /** Show the Today top band with task/confirm-floor title and runtime/elapsed meta. */
  showBand?: boolean;
  /** When offline, keep the preview readable and replace answers with a quiet lock note. */
  offline?: boolean;
  /** Optional shared settle guard from the parent screen to protect against layout-shift clicks. */
  settle?: SettleGuard | undefined;
  /** Optional reference clock in ms for elapsed duration display. */
  now?: number | undefined;
  /** Called right after a decision succeeds, before the SSE removal settles. */
  onDecided?: ((choice: ApprovalAnswer, approval: Approval) => void) | undefined;
}

export function ApprovalCard({
  approval,
  taskTitle,
  workerSummary,
  standalone = true,
  onTaskPage = false,
  showBand = standalone && !onTaskPage,
  offline = false,
  settle: externalSettle,
  now: externalNow,
  conversation,
  onDecided,
}: ApprovalCardProps) {
  const { openTaskPanel } = useShell();
  const internalSettle = useSettle();
  const settle = externalSettle ?? internalSettle;
  const internalNow = useNow(30_000);
  const now = externalNow ?? internalNow;
  const [sending, setSending] = useState<ApprovalAnswer | undefined>();
  const [error, setError] = useState<string | undefined>();
  const [more, setMore] = useState(false);
  const [asking, setAsking] = useState(false);
  // An editable confirm-floor card: the text being changed, or undefined while not editing.
  const [draft, setDraft] = useState<string | undefined>();
  const [draftEmpty, setDraftEmpty] = useState(false);
  const moreId = useId();
  const editId = useId();

  const answer = async (choice: ApprovalAnswer) => {
    if (choice === 'once' && draft !== undefined && !draft.trim()) {
      setDraftEmpty(true);
      return;
    }
    setSending(choice);
    setError(undefined);
    const changed = choice === 'once' && draft !== undefined && draft.trim() !== approval.preview;
    const result = await decideApproval(
      approval.id,
      choice,
      changed ? { content: draft.trim() } : {},
    );
    // On success the card leaves Needs you through the event stream, on every device at once.
    if (!result.ok) {
      setSending(undefined);
      setError(result.status === 0 ? t('approval.offline') : result.message);
      return;
    }
    onDecided?.(choice, approval);
  };

  const triggerAnswer = (choice: ApprovalAnswer) =>
    settle.guard(
      () => {
        void answer(choice);
      },
      { moves: true },
    );

  const toggleEdit = () => {
    if (draft === undefined) {
      setDraft(approval.preview);
      setDraftEmpty(false);
      return;
    }
    if (!draft.trim()) {
      setDraftEmpty(true);
      return;
    }
    setDraft(undefined);
    setDraftEmpty(false);
  };

  const offers = (choice: ApprovalAnswer) => approval.answers.includes(choice);
  const busy = sending !== undefined;
  const hasMoreWays = offers('task') || offers('always');
  const canEdit = approval.editable && approval.confirmFloor;
  const runtimeLabel = approvalRuntimeLabel(approval.runtime);
  const age = approvalAgeLabel(approval.createdAt, now);
  const bandMeta = age
    ? t('today.approvalTaskMeta', { runtime: runtimeLabel, time: age })
    : runtimeLabel;
  const gitStat = !approval.editable ? parsePreviewGitStat(approval.preview) : undefined;
  const pushRepos = approval.editable ? [] : parsePushRepos(approval.preview);
  const replyTo = approvalReplyToView(approval);

  return (
    <li
      className={
        standalone
          ? 'overflow-hidden rounded-card border bg-surface-card ' +
            (approval.confirmFloor ? 'border-status-needs-you' : 'border-line')
          : undefined
      }
    >
      <article aria-label={t('approval.card', { what: approval.what })} aria-busy={busy}>
        {showBand && (
          <div className="flex min-h-11 flex-wrap items-center gap-x-3 gap-y-1 bg-status-needs-you-soft px-6 py-2 text-secondary">
            {approval.confirmFloor ? (
              <>
                <LockSimple aria-hidden size={16} className="shrink-0 text-status-needs-you" />
                <span className="min-w-0 flex-1 line-clamp-1 font-semibold [overflow-wrap:anywhere] text-status-needs-you">
                  {t('approval.floorMark', { kind: floorKind(approval) })}
                </span>
              </>
            ) : (
              <>
                <span aria-hidden className="size-2 shrink-0 rounded-full bg-status-needs-you" />
                {approval.taskId === 'assistant' ? (
                  <span
                    title={taskTitle}
                    className="min-w-0 flex-1 line-clamp-1 font-semibold [overflow-wrap:anywhere] text-text-primary"
                  >
                    {taskTitle ?? t('assistant.cardFrom')}
                  </span>
                ) : (
                  <a
                    href={taskPath(approval.taskId)}
                    title={taskTitle}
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
                      openTaskPanel(approval.taskId, 'today');
                    }}
                    className={`min-w-0 flex-1 line-clamp-1 font-semibold [overflow-wrap:anywhere] text-text-primary hover:underline ${touchAreaClass}`}
                  >
                    {taskTitle ?? approval.taskId.slice(0, 8)}
                  </a>
                )}
              </>
            )}
            <span className="text-text-secondary">{bandMeta}</span>
          </div>
        )}

        <div className={showBand ? 'flex flex-col gap-5 p-6' : 'flex flex-col gap-4 p-4'}>
          <div className="flex flex-col gap-4">
            <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
              <div className="flex min-w-0 flex-1 flex-col gap-1">
                <h2 className="text-title font-semibold break-words text-text-primary">
                  {approval.what}
                </h2>
                <div className="overflow-x-clip text-secondary text-text-secondary">
                  <dl className="-ml-5 flex flex-wrap">
                    <div className="min-w-0 pl-5">
                      <dt className="sr-only">{t('approval.whereLabel')}</dt>
                      <dd className="font-mono [overflow-wrap:anywhere]">{approval.where}</dd>
                    </div>
                    <div className="relative min-w-0 pl-5">
                      <dt className="sr-only">{t('approval.whyLabel')}</dt>
                      <dd className="break-words text-text-secondary">
                        <span aria-hidden className="absolute left-2 text-text-muted">
                          ·
                        </span>
                        {approval.why}
                      </dd>
                    </div>
                  </dl>
                </div>
              </div>
              <EffectMarks approval={approval} showFloorMark={!showBand} />
            </div>

            {workerSummary && (
              <CollapsibleText
                text={t('today.workerSays', { runtime: runtimeLabel, summary: workerSummary })}
                maxChars={180}
                maxLines={3}
                clampClass="line-clamp-3"
                textClassName="text-body text-text-primary"
              />
            )}

            {replyTo && (
              /* External original comment: always plain text, never Markdown or HTML (#124). */
              <div
                role="region"
                aria-label={t('approval.replyToLabel')}
                className="flex max-w-[85%] flex-col items-start gap-1 self-start"
              >
                <span className="pl-1 text-caption text-text-secondary">{replyTo.author}</span>
                <ApprovalPreviewContent
                  text={replyTo.text}
                  tone="bubble-sunken"
                  maxLines={4}
                  maxChars={200}
                  resetKey={approval.id}
                />
              </div>
            )}

            {draft !== undefined ? (
              <div className="flex flex-col gap-2">
                <label htmlFor={editId} className="text-secondary text-text-secondary">
                  {t('approval.editLabel')}
                </label>
                {/* What is confirmed here is exactly what runs. */}
                <textarea
                  id={editId}
                  autoFocus
                  value={draft}
                  disabled={busy}
                  rows={3}
                  onChange={(event) => {
                    setDraft(event.target.value);
                    setDraftEmpty(false);
                  }}
                  className="min-h-28 w-full resize-y rounded-row border border-text-muted bg-surface-card px-4 py-3 text-body text-text-primary focus:-outline-offset-2 disabled:opacity-60"
                />
                {draftEmpty && <Alert message={t('approval.editEmpty')} />}
              </div>
            ) : gitStat ? (
              <div
                tabIndex={0}
                role="region"
                aria-label={t('approval.previewLabel')}
                className="flex flex-col gap-2 rounded-row bg-surface-sunken px-4 py-3 font-mono text-secondary"
              >
                <div className="flex flex-wrap justify-between gap-x-4 gap-y-1 border-b border-line pb-2">
                  <span className="break-all text-text-primary">{gitStat.command}</span>
                  <span className="shrink-0 tabular-nums">
                    <span className="text-diff-added">+{gitStat.totalAdded}</span>{' '}
                    <span className="text-diff-removed">−{gitStat.totalRemoved}</span>
                  </span>
                </div>
                <div
                  tabIndex={gitStat.files.length > 6 ? 0 : undefined}
                  className="flex max-h-64 flex-col gap-2 overflow-y-auto"
                >
                  {gitStat.files.map((file) => (
                    <div
                      key={file.path}
                      className="flex items-center gap-4 text-caption text-text-secondary"
                    >
                      <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{file.path}</span>
                      <span
                        role="img"
                        aria-label={t('today.diffBarAria', {
                          added: file.added,
                          removed: file.removed,
                        })}
                        className="flex h-2 w-18 shrink-0 justify-end gap-1"
                      >
                        {file.addPx > 0 && (
                          <span
                            style={{ width: `${file.addPx}px` }}
                            className="rounded-full bg-diff-added"
                          />
                        )}
                        {file.removePx > 0 && (
                          <span
                            style={{ width: `${file.removePx}px` }}
                            className="rounded-full bg-diff-removed"
                          />
                        )}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            ) : replyTo && approval.confirmFloor ? (
              <div className="flex max-w-[92%] flex-col items-end gap-1 self-end">
                <span className="pr-1 text-caption text-text-secondary">
                  {t('today.approvalPreviewTarget')}
                </span>
                <ApprovalPreviewContent
                  text={approval.preview}
                  tone="bubble-accent"
                  ariaLabel={t('approval.previewLabel')}
                  resetKey={approval.id}
                />
              </div>
            ) : pushRepos.length > 1 ? (
              <div className="flex flex-col gap-2">
                <ul
                  aria-label={t('approval.pushReposLabel')}
                  className="flex flex-col divide-y divide-line rounded-row bg-surface-sunken font-mono text-secondary"
                >
                  {pushRepos.map((repo) => (
                    <li key={repo.name} className="flex flex-col gap-1 px-4 py-2">
                      <span className="font-medium [overflow-wrap:anywhere] text-text-primary">
                        {repo.name}
                      </span>
                      <span className="break-all text-text-secondary">{repo.command}</span>
                      {repo.summary && (
                        <span className="text-caption text-text-muted">{repo.summary}</span>
                      )}
                    </li>
                  ))}
                </ul>
                <p className="text-caption text-text-muted">{t('approval.pushReposEach')}</p>
                <ApprovalPreviewContent
                  text={approval.preview}
                  tone="code"
                  ariaLabel={t('approval.previewLabel')}
                  resetKey={approval.id}
                />
              </div>
            ) : (
              /* Compact by default when long; one click expands the complete exact content.
                 Editable content reads as prose (body face); the rest reads as code. */
              <ApprovalPreviewContent
                text={approval.preview}
                tone={approval.editable ? 'prose' : 'code'}
                ariaLabel={t('approval.previewLabel')}
                resetKey={approval.id}
              />
            )}

            {!showBand && (
              <p className="text-caption break-words text-text-muted [overflow-wrap:anywhere]">
                {t('approval.fromLabel')}{' '}
                {onTaskPage ? (
                  runtimeLabel
                ) : approval.taskId === 'assistant' ? (
                  t('approval.from', {
                    runtime: runtimeLabel,
                    task: taskTitle ?? approval.taskId.slice(0, 8),
                  })
                ) : (
                  <>
                    {runtimeLabel}
                    {' · '}
                    <a
                      href={taskPath(approval.taskId)}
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
                        openTaskPanel(approval.taskId, 'today');
                      }}
                      className={`text-accent hover:underline ${touchAreaClass}`}
                    >
                      {taskTitle ?? approval.taskId.slice(0, 8)}
                    </a>
                  </>
                )}
              </p>
            )}
          </div>

          <div className="flex flex-col gap-2">
            {offline ? (
              <div
                role="note"
                className="flex min-h-11 items-center gap-2 text-secondary text-text-secondary"
              >
                <LockSimple aria-hidden size={16} className="shrink-0" />
                <span>{t('today.offlineLockNote')}</span>
              </div>
            ) : (
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  variant="primary"
                  loading={sending === 'once'}
                  loadingLabel={t('approval.submitting')}
                  disabled={busy || (draft !== undefined && !draft.trim())}
                  onClick={triggerAnswer('once')}
                  className={
                    (canEdit ? 'w-full tablet:w-auto' : 'flex-2 tablet:flex-none') +
                    ' tablet:min-w-36'
                  }
                >
                  {approval.confirmFloor ? t('approval.confirm') : t('approval.approveOnce')}
                </Button>
                {canEdit && (
                  <Button
                    variant="secondary"
                    disabled={busy}
                    aria-pressed={draft !== undefined}
                    onClick={toggleEdit}
                    className="flex-1 tablet:min-w-24 tablet:flex-none"
                  >
                    {draft === undefined ? t('approval.edit') : t('today.approvalEditDone')}
                  </Button>
                )}
                <Button
                  variant="secondary"
                  loading={sending === 'deny'}
                  loadingLabel={t('approval.submitting')}
                  disabled={busy}
                  onClick={triggerAnswer('deny')}
                  className="flex-1 tablet:min-w-24 tablet:flex-none"
                >
                  {t('approval.deny')}
                </Button>
                {(hasMoreWays || canAsk(conversation)) && (
                  <>
                    <span aria-hidden className="hidden flex-1 tablet:inline" />
                    <div className="flex flex-wrap items-center gap-1">
                      {hasMoreWays && (
                        <Button
                          variant="ghost"
                          disabled={busy}
                          aria-expanded={more}
                          aria-controls={moreId}
                          onClick={() => setMore(!more)}
                          className="px-3"
                        >
                          {t('approval.moreWays')}
                          <CaretDown
                            aria-hidden
                            size={16}
                            className={
                              more
                                ? 'rotate-180 transition-transform motion-reduce:transition-none'
                                : 'transition-transform motion-reduce:transition-none'
                            }
                          />
                        </Button>
                      )}
                      {canAsk(conversation) && (
                        <Button
                          variant="ghost"
                          disabled={busy}
                          aria-expanded={asking}
                          onClick={() => setAsking(!asking)}
                          className="px-3"
                        >
                          {t('approval.askQuestion')}
                        </Button>
                      )}
                    </div>
                  </>
                )}
              </div>
            )}

            {!offline && hasMoreWays && more && (
              <div id={moreId} className="qk-enter flex flex-wrap gap-2">
                {offers('task') && (
                  <Button
                    variant="secondary"
                    loading={sending === 'task'}
                    loadingLabel={t('approval.submitting')}
                    disabled={busy}
                    onClick={triggerAnswer('task')}
                  >
                    {t('approval.allowTask')}
                  </Button>
                )}
                {offers('always') && (
                  <Button
                    variant="secondary"
                    loading={sending === 'always'}
                    loadingLabel={t('approval.submitting')}
                    disabled={busy}
                    onClick={triggerAnswer('always')}
                  >
                    {t('approval.allowAlways')}
                  </Button>
                )}
              </div>
            )}

            <Alert message={error} />
            {(asking || Boolean(cardQuestionThread(conversation, approval.id))) && (
              <CardQuestion
                approval={approval}
                conversation={conversation}
                open={asking}
                onClose={() => setAsking(false)}
              />
            )}
          </div>
        </div>
      </article>
    </li>
  );
}
