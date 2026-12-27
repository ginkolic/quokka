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
import { fingerprintObservation, type ToolDiffObserver } from '../proactivity/observer.ts';
import { boundStateJson } from '../proactivity/state-diff.ts';
import type { RoutineOutcome } from '../routines/scheduler.ts';
import { redact } from '../shared/redact.ts';
import { REVIEW_ITEM_RANK, reviewItemId } from './closure.ts';
import type { TaskRecord } from './store.ts';

const DEFAULT_INTERVAL_MS = 120_000;
const FIRST_DELAY_MS = 15_000;

export interface WatchReconcilerOptions {
  ledger: Ledger;
  repoProvider?: () => RepoProvider | undefined;
  /** Optional ToolDiffObserver so non-terminal PR progress deltas flow into EventInbox & ProactiveDecisionEngine. */
  observer?: ToolDiffObserver;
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
              id: 'worker-continue',
              label: t('task.closure.watchRoutineCheckLabel'),
              summary: t('task.closure.watchRoutineCheckSummary'),
              executor: 'worker',
              instruction: `${headline}。请结合当前任务上下文检查原因并继续处理。`,
              primary: true,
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
            id: 'worker-continue',
            label: t('task.closure.watchRoutineCheckLabel'),
            summary: t('task.closure.watchRoutineCheckSummary'),
            executor: 'worker',
            instruction: `${headline}。请据此在当前工作区继续跟进处理。`,
            primary: true,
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

      const entityUri = `pr:${task.repoName}:${watch.url}`;
      const observedPayload = {
        state: status.state,
        checks: status.checks ?? null,
        detail: status.detail ?? null,
      };
      const existingLoop = ledger.proactivity.loops.getByTaskId(task.id);
      const taskLoop =
        existingLoop ??
        ledger.proactivity.loops.create({
          provenance: 'explicit',
          status: 'active',
          title: task.title,
          intent: watch.summary,
          autonomyCeiling: 'D1',
          taskId: task.id,
          activationCues: [{ entityUri, kind: 'event' }],
          stopCondition: { kind: 'natural_language', summary: 'PR merged or closed' },
          now,
        });

      const handledByClosureFlow =
        status.state === 'merged' || status.state === 'closed' || status.checks === 'failed';
      if (this.options.observer && !handledByClosureFlow) {
        // Non-terminal, non-failing open PR updates (e.g. pending -> passed or review changes)
        // flow through ToolDiffObserver -> EventInbox -> ProactiveDecisionEngine without
        // duplicating review:<taskId> cards.
        this.options.observer.recordObservation({
          entityUri,
          observerKind: 'plugin_source',
          rawResult: observedPayload,
          loopId: taskLoop.id,
          plugin: 'github',
          now,
        });
      } else {
        const { normalizedJson, fingerprint } = fingerprintObservation(observedPayload);
        const prevSnap = ledger.proactivity.snapshots.get(entityUri);
        if (!prevSnap || prevSnap.fingerprint !== fingerprint) {
          ledger.proactivity.snapshots.upsert({
            entityUri,
            observerKind: 'plugin_source',
            fingerprint,
            stateJson: boundStateJson(normalizedJson, 4096),
            observedAt: now,
            changedAt: now,
          });
        } else {
          ledger.proactivity.snapshots.touchObserved(entityUri, now);
        }
      }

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
          ledger.proactivity.loops.settle(taskLoop.id, headline, now);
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
          ],
          reviewItemId: reviewItemId(task.id),
          updatedAt: nowIso,
        };
        this.pullBackToPendingNext(task, closure, now);
        ledger.proactivity.loops.mergeStateMemory(taskLoop.id, { lastStateSummary: headline }, now);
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
        ledger.proactivity.loops.mergeStateMemory(
          taskLoop.id,
          { lastStateSummary: nextDetail },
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
