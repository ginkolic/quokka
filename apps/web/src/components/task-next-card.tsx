// Universal zero-custom TaskNextCard (DESIGN 1, 3, 4, 5, 7, 10, 12, 14):
// Renders data-driven dynamic next actions for any task in `closure.stage === 'pending-next'`
// (or a quiet external-wait strip when `closure.stage === 'watching'`), plus the only two
// built-in universal closure actions (settle and discard).
import { advanceTaskNext, pendingHandover } from '@quokka/client-core';
import type { DynamicNextAction, Task } from '@quokka/protocol';
import { t } from '@quokka/strings';
import { ArrowRight, ArrowSquareOut, Clock, LockSimple, ShieldCheck } from '@phosphor-icons/react';
import { useState } from 'react';
import { Alert, Button, cardClass, WorkingRing, type SettleGuard } from './ui.tsx';

export interface TaskNextCardProps {
  task: Task;
  offline?: boolean | undefined;
  settle?: SettleGuard | undefined;
  /** Optional secondary ready worker runtime offered for 1-click read-only cross-harness review. */
  crossReviewRuntime?: string | undefined;
}

function actionBadgeLabel(action: DynamicNextAction): string | undefined {
  if (action.executor === 'tool' || action.crossesBoundary) {
    return action.capabilityHint
      ? t('task.closure.executorConfirmWithCap', { capability: action.capabilityHint })
      : t('task.closure.executorTool');
  }
  if (action.capabilityHint) {
    return t('task.closure.executorWithCap', { capability: action.capabilityHint });
  }
  return undefined;
}

export function TaskNextCard({
  task,
  offline = false,
  settle,
  crossReviewRuntime,
}: TaskNextCardProps) {
  const closure = task.closure;
  const [busyId, setBusyId] = useState<string | undefined>();
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [error, setError] = useState<string | undefined>();

  if (!closure) return null;

  const busy = busyId !== undefined;
  const canDiscard = task.workspaceState !== 'cleaned';

  const runAction = async (
    key: string,
    call: () => ReturnType<typeof advanceTaskNext>,
    after?: () => void,
  ) => {
    setBusyId(key);
    setError(undefined);
    const res = await call();
    setBusyId(undefined);
    if (res.ok) {
      setConfirmDiscard(false);
      after?.();
      return;
    }
    setError(res.status === 0 ? t('needsYou.actOffline') : res.message || t('needsYou.itemFailed'));
  };

  const guard = (fn: () => void, moves = false) => (settle ? settle.guard(fn, { moves }) : fn);

  // Quiet external wait strip (out of Needs you, no amber border).
  if (closure.stage === 'watching' && closure.watch) {
    const watch = closure.watch;
    return (
      <section
        aria-label={t('task.closure.watchingTitle')}
        className={`${cardClass} flex min-w-0 flex-col overflow-hidden`}
      >
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line bg-surface-sunken px-4 py-2.5 tablet:px-5">
          <span className="inline-flex items-center gap-2 text-secondary font-semibold text-text-primary">
            <Clock aria-hidden size={16} className="shrink-0 text-accent" />
            <span>{t('task.closure.watchingTitle')}</span>
          </span>
          <span className="text-caption text-text-muted">
            {t(
              watch.kind === 'event-source'
                ? 'task.closure.watchingEventSource'
                : 'task.closure.watchingRoutine',
            )}
          </span>
        </div>
        <div className="flex flex-col gap-3 px-4 py-4 tablet:px-5">
          <div className="flex flex-wrap items-start justify-between gap-3 rounded-row bg-surface-sunken px-3.5 py-3">
            <div className="min-w-0 flex-1">
              <p className="text-body font-semibold text-text-primary">{watch.summary}</p>
              {watch.detail && (
                <p className="mt-1 text-secondary text-text-secondary">{watch.detail}</p>
              )}
            </div>
            {watch.url && (
              <a
                href={watch.url}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex min-h-11 shrink-0 items-center gap-1 rounded-button px-2 text-secondary font-medium text-accent transition-opacity hover:opacity-80 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
              >
                <span>{t('needsYou.open')}</span>
                <ArrowSquareOut aria-hidden size={16} />
              </a>
            )}
          </div>
          {error && <Alert message={error} />}
          <div className="flex flex-wrap items-center justify-end gap-2">
            <Button
              type="button"
              variant="ghost"
              disabled={offline || busy}
              loading={busyId === 'settle'}
              loadingLabel={t('task.closure.settling')}
              onClick={guard(
                () => void runAction('settle', () => advanceTaskNext(task.id, { kind: 'settle' })),
                true,
              )}
            >
              {t('task.closure.settle')}
            </Button>
          </div>
        </div>
      </section>
    );
  }

  if (task.status !== 'waiting' || closure.stage !== 'pending-next') return null;
  // Waiting between two agents is one row above the composer, not a choice at the end.
  if (pendingHandover(task)) return null;

  const actions = closure.nextActions ?? [];
  const primaryAction = actions.find((a) => a.primary) ?? actions[0];
  const altActions = primaryAction ? actions.filter((a) => a.id !== primaryAction.id) : [];

  const triggerDynamic = (action: DynamicNextAction) => {
    void runAction(`action:${action.id}`, () =>
      advanceTaskNext(task.id, { kind: 'action', actionId: action.id }),
    );
  };

  return (
    <section
      aria-label={t('task.closure.pendingTitle')}
      className="flex min-w-0 flex-col overflow-hidden rounded-card border border-status-needs-you bg-surface-card"
    >
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line bg-status-needs-you-soft px-4 py-2.5 tablet:px-5">
        <span className="inline-flex items-center gap-2 text-secondary font-semibold text-status-needs-you">
          <span aria-hidden className="size-2.5 shrink-0 rounded-full bg-status-needs-you" />
          <span>{t('task.closure.pendingTitle')}</span>
        </span>
        {closure.reasonLabel && (
          <span className="text-caption text-text-secondary">{closure.reasonLabel}</span>
        )}
      </div>

      {/* Body: factual headline + optional checks + dynamic options */}
      <div className="flex min-w-0 flex-col gap-3 px-4 py-4 tablet:px-5">
        <p className="text-heading font-semibold text-text-primary [overflow-wrap:anywhere]">
          {closure.headline}
        </p>

        {closure.pendingChecks && closure.pendingChecks.length > 0 && (
          <div className="flex flex-col gap-1.5 rounded-row bg-surface-sunken px-3 py-2.5">
            <p className="text-caption font-medium text-text-muted">
              {t('task.closure.pendingChecksTitle')}
            </p>
            <ul className="flex flex-col gap-1">
              {closure.pendingChecks.map((item, idx) => (
                <li
                  key={`${idx}-${item}`}
                  className="flex items-start gap-2 text-secondary text-text-primary"
                >
                  <span
                    aria-hidden
                    className="mt-1.5 size-3 shrink-0 rounded-mark border border-text-muted"
                  />
                  <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{item}</span>
                </li>
              ))}
            </ul>
          </div>
        )}

        {(actions.length > 0 || Boolean(crossReviewRuntime)) && (
          <div className="flex flex-col gap-2">
            {primaryAction &&
              (() => {
                const badge = actionBadgeLabel(primaryAction);
                return (
                  <div className="flex flex-col gap-3 rounded-row bg-surface-sunken p-3 tablet:flex-row tablet:items-center tablet:justify-between tablet:gap-4 tablet:px-3.5">
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5 text-body font-semibold text-text-primary">
                        {primaryAction.crossesBoundary && (
                          <LockSimple
                            aria-hidden
                            size={16}
                            className="shrink-0 text-status-needs-you"
                          />
                        )}
                        <span className="min-w-0 [overflow-wrap:anywhere]">
                          {primaryAction.label}
                        </span>
                      </div>
                      <div className="mt-1 flex flex-wrap items-center gap-1.5 text-caption text-text-secondary">
                        {badge && (
                          <span className="inline-flex items-center rounded-mark border border-line bg-surface-card px-2 py-0.5 text-caption font-medium text-text-secondary">
                            {badge}
                          </span>
                        )}
                        <span className="[overflow-wrap:anywhere]">{primaryAction.summary}</span>
                      </div>
                    </div>
                    <Button
                      type="button"
                      variant="primary"
                      disabled={offline || busy}
                      loading={busyId === `action:${primaryAction.id}`}
                      onClick={guard(() => triggerDynamic(primaryAction), true)}
                      className="w-full shrink-0 tablet:w-auto"
                    >
                      {primaryAction.label}
                    </Button>
                  </div>
                );
              })()}

            {altActions.map((action) => {
              const isBusy = busyId === `action:${action.id}`;
              const badge = actionBadgeLabel(action);
              return (
                <button
                  key={action.id}
                  type="button"
                  disabled={offline || busy}
                  onClick={guard(() => triggerDynamic(action), true)}
                  className="flex min-h-11 w-full cursor-pointer items-center justify-between gap-3 rounded-row border border-line bg-surface-card px-3.5 py-2.5 text-left transition-colors hover:bg-surface-sunken focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:cursor-not-allowed disabled:opacity-60"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5 text-body font-semibold text-text-primary">
                      {action.crossesBoundary && (
                        <LockSimple
                          aria-hidden
                          size={16}
                          className="shrink-0 text-status-needs-you"
                        />
                      )}
                      <span className="min-w-0 [overflow-wrap:anywhere]">{action.label}</span>
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-1.5 text-caption text-text-secondary">
                      {badge && (
                        <span className="inline-flex items-center rounded-mark bg-surface-sunken px-2 py-0.5 text-caption font-medium text-text-secondary">
                          {badge}
                        </span>
                      )}
                      <span className="[overflow-wrap:anywhere]">{action.summary}</span>
                    </div>
                  </div>
                  {isBusy ? (
                    <WorkingRing size="sm" tone="accent" />
                  ) : (
                    <ArrowRight aria-hidden size={16} className="shrink-0 text-text-muted" />
                  )}
                </button>
              );
            })}

            {crossReviewRuntime && (
              <button
                type="button"
                disabled={offline || busy}
                onClick={guard(
                  () =>
                    void runAction('cross-review', () =>
                      advanceTaskNext(task.id, {
                        kind: 'cross-review',
                        runtime: crossReviewRuntime,
                      }),
                    ),
                  true,
                )}
                className="flex min-h-11 w-full cursor-pointer items-center justify-between gap-3 rounded-row border border-line bg-surface-card px-3.5 py-2.5 text-left transition-colors hover:bg-surface-sunken focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:cursor-not-allowed disabled:opacity-60"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5 text-body font-semibold text-text-primary">
                    <ShieldCheck aria-hidden size={16} className="shrink-0 text-text-secondary" />
                    <span className="min-w-0 [overflow-wrap:anywhere]">
                      {t('task.crossReview.button', { runtime: crossReviewRuntime })}
                    </span>
                  </div>
                  <p className="mt-1 text-caption [overflow-wrap:anywhere] text-text-secondary">
                    {t('task.crossReview.summary', { runtime: crossReviewRuntime })}
                  </p>
                </div>
                {busyId === 'cross-review' ? (
                  <WorkingRing size="sm" tone="accent" />
                ) : (
                  <ArrowRight aria-hidden size={16} className="shrink-0 text-text-muted" />
                )}
              </button>
            )}
          </div>
        )}

        {error && <Alert message={error} />}
      </div>

      {/* Universal built-in closure bar: only settle and discard */}
      <div className="flex flex-col gap-2 border-t border-line bg-surface-page px-4 py-2.5 tablet:flex-row tablet:items-center tablet:justify-between tablet:px-5">
        <span className="text-caption text-text-muted">{t('task.closure.footerHint')}</span>
        <div
          className={
            canDiscard && !confirmDiscard
              ? 'grid grid-cols-2 gap-2 tablet:flex tablet:items-center'
              : 'flex flex-wrap items-center gap-2'
          }
        >
          {confirmDiscard ? (
            <>
              <Button
                type="button"
                variant="danger"
                disabled={offline || busy}
                loading={busyId === 'discard'}
                loadingLabel={t('task.closure.discarding')}
                onClick={guard(
                  () =>
                    void runAction('discard', () => advanceTaskNext(task.id, { kind: 'discard' })),
                  true,
                )}
              >
                {t('task.closure.discardConfirm')}
              </Button>
              <Button
                type="button"
                variant="ghost"
                disabled={busy}
                onClick={() => setConfirmDiscard(false)}
              >
                {t('common.cancel')}
              </Button>
            </>
          ) : (
            <>
              <Button
                type="button"
                variant="secondary"
                disabled={offline || busy}
                loading={busyId === 'settle'}
                loadingLabel={t('task.closure.settling')}
                onClick={guard(
                  () =>
                    void runAction('settle', () => advanceTaskNext(task.id, { kind: 'settle' })),
                  true,
                )}
              >
                {t('task.closure.settle')}
              </Button>
              {canDiscard && (
                <Button
                  type="button"
                  variant="ghost"
                  disabled={offline || busy}
                  onClick={() => setConfirmDiscard(true)}
                >
                  {t('task.closure.discard')}
                </Button>
              )}
            </>
          )}
        </div>
      </div>
    </section>
  );
}
