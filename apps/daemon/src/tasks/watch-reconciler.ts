// Phase 2 universal external watch reconciler:
// Keeps tasks in `closure.stage === 'watching'` quietly synchronized with external conditions:
// 1. Event-source watches (e.g. GitHub PRs via RepoProvider.inspectPullRequest):
//    - Merged / closed -> auto-settle (`closure.stage = 'settled'`), releasing workspace cleanup.
//    - CI failure -> pull back into `waiting (pending-next)` + `NeedsYouKind.review` with dynamic fix action.
//    - Open progress updates -> quietly refresh `closure.watch.detail` without disturbing Needs you.
// 2. Routine-check watches (`watch.kind === 'routine-check'` linked by `routineId`):
//    - Invoked when the linked routine finishes: failures or actionable findings pull the task
//      back into `waiting (pending-next)` + `NeedsYouKind.review` so nothing is silently forgotten.
import type { RepoProvider } from '@quokka/plugin-sdk';
import type { Routine, TaskClosure } from '@quokka/protocol';
import { t } from '@quokka/strings';
import type { Ledger } from '../platform/ledger.ts';
import type { RoutineOutcome } from '../routines/scheduler.ts';
import { redact } from '../shared/redact.ts';
import { REVIEW_ITEM_RANK, reviewItemId } from './closure.ts';
import type { TaskRecord } from './store.ts';

const DEFAULT_INTERVAL_MS = 120_000;
const FIRST_DELAY_MS = 15_000;

export interface WatchReconcilerOptions {
  ledger: Ledger;
  repoProvider?: () => RepoProvider | undefined;
  intervalMs?: number;
  firstMs?: number;
}

export class TaskWatchReconciler {
  private readonly options: WatchReconcilerOptions;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private stopped = false;
  private inflight: Promise<void> | undefined;

  constructor(options: WatchReconcilerOptions) {
    this.options = options;
  }

  start(): void {
    this.stopped = false;
    this.schedule(this.options.firstMs ?? FIRST_DELAY_MS);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.timer);
    await this.inflight;
  }

  private schedule(ms: number): void {
    if (this.stopped) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      void this.reconcileNow().finally(() => {
        if (!this.stopped) this.schedule(this.options.intervalMs ?? DEFAULT_INTERVAL_MS);
      });
    }, ms);
    this.timer.unref?.();
  }

  /** Poll all `event-source` watched tasks once; safe to call directly from tests or triggers. */
  reconcileNow(now = Date.now()): Promise<void> {
    if (this.inflight) return this.inflight;
    const run = this.reconcileEventWatches(now).finally(() => {
      if (this.inflight === run) this.inflight = undefined;
    });
    this.inflight = run;
    return run;
  }

  /** Reconcile tasks watching a `routine-check` when that routine finishes a run. */
  onRoutineRan(routine: Routine, outcome: Exclude<RoutineOutcome, 'busy'>, now = Date.now()): void {
    const { ledger } = this.options;
    const watching = ledger.tasks
      .list()
      .filter(
        (task) =>
          task.status === 'done' &&
          task.closure?.stage === 'watching' &&
          task.closure.watch?.kind === 'routine-check' &&
          task.closure.watch.routineId === routine.id,
      );
    if (watching.length === 0) return;

    const nowIso = new Date(now).toISOString();
    for (const task of watching) {
      if (outcome.status === 'failed') {
        const reason = (outcome.error || outcome.result || t('routines.failed'))
          .trim()
          .slice(0, 140);
        const headline = t('task.closure.watchRoutineFailedHeadline', { reason });
        const closure: TaskClosure = {
          stage: 'pending-next',
          reasonLabel: t('task.closure.watchRoutineFailedReason'),
          headline,
          nextActions: [
            {
              id: 'assistant-check',
              label: t('task.closure.fallbackReviewLabel'),
              summary: t('task.closure.fallbackReviewSummary'),
              executor: 'assistant',
              instruction: `${headline}。请结合任务「${task.title}」检查原因并协助处理下一步。`,
              primary: true,
            },
            {
              id: 'worker-continue',
              label: t('task.closure.fallbackContinueLabel'),
              summary: t('task.closure.fallbackContinueSummary'),
              executor: 'worker',
              instruction: t('task.closure.fallbackContinueInstruction'),
            },
          ],
          reviewItemId: reviewItemId(task.id),
          updatedAt: nowIso,
        };
        this.pullBackToPendingNext(task, closure, now);
        continue;
      }

      const summary = outcome.result.trim().slice(0, 140);
      const isOnce = routine.schedule.type === 'once';
      if (!summary && !isOnce) continue;

      const headline = t('task.closure.watchRoutineTriggeredHeadline', {
        summary: summary || routine.title,
      });
      const closure: TaskClosure = {
        stage: 'pending-next',
        reasonLabel: t('task.closure.watchRoutineTriggeredReason'),
        headline,
        nextActions: [
          {
            id: 'assistant-followup',
            label: t('task.closure.fallbackReviewLabel'),
            summary: t('task.closure.fallbackReviewSummary'),
            executor: 'assistant',
            instruction: `${headline}。请结合任务「${task.title}」的上下文推进下一步或确认闭环。`,
            primary: true,
          },
          {
            id: 'worker-continue',
            label: t('task.closure.fallbackContinueLabel'),
            summary: t('task.closure.fallbackContinueSummary'),
            executor: 'worker',
            instruction: `${headline}。请据此在当前工作区继续跟进处理。`,
          },
        ],
        reviewItemId: reviewItemId(task.id),
        updatedAt: nowIso,
      };
      this.pullBackToPendingNext(task, closure, now);
    }
  }

  private async reconcileEventWatches(now: number): Promise<void> {
    const provider = this.options.repoProvider?.();
    if (!provider?.inspectPullRequest) return;
    const { ledger } = this.options;
    const watched = ledger.tasks
      .list()
      .filter(
        (task) =>
          task.status === 'done' &&
          task.closure?.stage === 'watching' &&
          task.closure.watch?.kind === 'event-source' &&
          Boolean(task.closure.watch.url) &&
          Boolean(task.repoName),
      );
    if (watched.length === 0) return;

    const nowIso = new Date(now).toISOString();
    for (const task of watched) {
      if (this.stopped) return;
      const watch = task.closure?.watch;
      if (!watch?.url || !task.repoName) continue;
      let status: Awaited<ReturnType<NonNullable<RepoProvider['inspectPullRequest']>>>;
      try {
        status = await provider.inspectPullRequest({
          repository: task.repoName,
          url: watch.url,
        });
      } catch (err) {
        console.error(redact(err instanceof Error ? err.message : String(err)));
        continue;
      }
      if (!status) continue;

      if (status.state === 'merged' || status.state === 'closed') {
        const headline = t(
          status.state === 'merged' ? 'task.closure.watchPrMerged' : 'task.closure.watchPrClosed',
        );
        ledger.atomic(() => {
          const fresh = ledger.tasks.get(task.id);
          if (!fresh || fresh.status !== 'done' || fresh.closure?.stage !== 'watching') return;
          const auditId = ledger.audit.record(
            {
              taskId: task.id,
              actor: 'quokka',
              tool: 'task.watch.settled',
              effect: 'local-write',
              what: t('task.closure.watchAuditSettled', { title: task.title }),
              target: task.repoName ?? task.title,
              decision: 'allowed',
              decidedBy: 'rule',
            },
            now,
          );
          ledger.audit.settle(auditId, 'done', undefined, now);
          ledger.needsYou.remove(reviewItemId(task.id), now);
          ledger.tasks.update(
            task.id,
            {
              status: 'done',
              currentStep: null,
              closure: {
                stage: 'settled',
                headline,
                nextActions: [],
                updatedAt: nowIso,
              },
            },
            now,
          );
        });
        continue;
      }

      if (status.checks === 'failed') {
        const detail = status.detail?.trim();
        const headline = detail
          ? t('task.closure.watchPrCiFailedHeadline', { detail })
          : t('task.closure.watchPrCiFailedHeadlinePlain');
        const closure: TaskClosure = {
          stage: 'pending-next',
          reasonLabel: t('task.closure.watchPrCiFailedReason'),
          headline,
          nextActions: [
            {
              id: 'fix-pr-ci',
              label: t('task.closure.watchFixCiLabel'),
              summary: t('task.closure.watchFixCiSummary'),
              executor: 'worker',
              instruction: t('task.closure.watchFixCiInstruction', {
                detail: detail ?? 'CI',
              }),
              primary: true,
            },
            {
              id: 'assistant-ci',
              label: t('task.closure.fallbackReviewLabel'),
              summary: t('task.closure.fallbackReviewSummary'),
              executor: 'assistant',
              instruction: `${headline}。请协助检查 PR（${watch.url}）并决定下一步处理。`,
            },
          ],
          reviewItemId: reviewItemId(task.id),
          updatedAt: nowIso,
        };
        this.pullBackToPendingNext(task, closure, now);
        continue;
      }

      const nextDetail =
        status.checks === 'passed'
          ? t('task.closure.watchPrChecksPassed')
          : status.checks === 'pending'
            ? t('task.closure.watchPrChecksPending')
            : watch.detail;
      if (nextDetail && nextDetail !== watch.detail) {
        ledger.tasks.update(
          task.id,
          {
            closure: {
              ...task.closure!,
              watch: {
                ...watch,
                detail: nextDetail,
                updatedAt: nowIso,
              },
              updatedAt: nowIso,
            },
          },
          now,
        );
      }
    }
  }

  private pullBackToPendingNext(task: TaskRecord, closure: TaskClosure, now: number): void {
    const { ledger } = this.options;
    const primary = closure.nextActions.find((a) => a.primary) ?? closure.nextActions[0];
    ledger.atomic(() => {
      const fresh = ledger.tasks.get(task.id);
      if (!fresh || fresh.status !== 'done' || fresh.closure?.stage !== 'watching') return;
      ledger.tasks.update(
        task.id,
        {
          status: 'waiting',
          currentStep: null,
          closure,
        },
        now,
      );
      ledger.needsYou.put(
        {
          id: reviewItemId(task.id),
          kind: 'review',
          rank: REVIEW_ITEM_RANK,
          title: task.title,
          why: closure.headline,
          createdAt: closure.updatedAt,
          taskId: task.id,
          ...(primary ? { suggestion: primary.label } : {}),
          ...(task.repoName ? { repository: task.repoName } : {}),
        },
        now,
      );
    });
  }
}
