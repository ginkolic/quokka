// What the user does with routines in the app: pause or resume, change the brief's time, keep it as
// it is, delete, run now. Each press is the user's own decision, so it goes through the gate without
// a card (gate.direct) and into the audit trail.
import type { Routine, RoutineRun, RoutineRunPage } from '@quokka/protocol';
import { t } from '@quokka/strings';
import type { ApprovalGate } from '../approvals/gate.ts';
import type { Ledger } from '../platform/ledger.ts';
import { UserError } from '../shared/errors.ts';
import { assertCanResume, parseSchedule } from './schedule.ts';
import { BRIEF_CONFIRM_ID, type Scheduler } from './scheduler.ts';

const RUNS_LIMIT = 20;
const RUNS_MAX = 100;

export class RoutineError extends Error {
  readonly status: 404 | 409;
  constructor(status: 404 | 409, message: string) {
    super(message);
    this.status = status;
  }
}

export class RoutineControl {
  private readonly ledger: Ledger;
  private readonly gate: ApprovalGate;
  private readonly scheduler: Scheduler;

  constructor(options: { ledger: Ledger; gate: ApprovalGate; scheduler: Scheduler }) {
    this.ledger = options.ledger;
    this.gate = options.gate;
    this.scheduler = options.scheduler;
  }

  list(): Routine[] {
    return this.ledger.routines.list();
  }

  update(id: string, body: unknown): Routine {
    const routine = this.find(id);
    const change = (body ?? {}) as Record<string, unknown>;
    const enabled = change['enabled'];
    const quietWhenOk = change['quietWhenOk'];
    const confirmed = change['confirmed'];
    const stopCondition = change['stopCondition'];
    const rawExpiresAt = change['expiresAt'];
    if (
      (enabled !== undefined && typeof enabled !== 'boolean') ||
      (quietWhenOk !== undefined &&
        (typeof quietWhenOk !== 'boolean' || routine.kind !== 'check')) ||
      (confirmed !== undefined && confirmed !== true) ||
      (stopCondition !== undefined &&
        (typeof stopCondition !== 'string' || routine.kind !== 'check')) ||
      (rawExpiresAt !== undefined && (typeof rawExpiresAt !== 'string' || routine.kind !== 'check'))
    )
      throw new UserError(t('api.badBody'));
    let expiresAtMs: number | null | undefined;
    if (rawExpiresAt !== undefined) {
      if (rawExpiresAt.trim() === '') {
        expiresAtMs = null;
      } else {
        const parsed = Date.parse(rawExpiresAt);
        if (!Number.isFinite(parsed)) throw new UserError(t('api.badBody'));
        expiresAtMs = parsed;
      }
    }
    const schedule =
      change['schedule'] === undefined ? undefined : parseSchedule(change['schedule']);
    if (schedule?.type === 'once' && Date.parse(schedule.at) <= Date.now())
      throw new UserError(t('routine.inThePast'));
    if (enabled === true && !schedule) assertCanResume(routine.schedule);
    this.record('routine.update', t('routine.op.update', { title: routine.title }), routine);
    return this.ledger.atomic(() => {
      const updated = this.ledger.routines.update(id, {
        ...(enabled === undefined ? {} : { enabled }),
        ...(quietWhenOk === undefined ? {} : { quietWhenOk }),
        ...(schedule ? { schedule } : {}),
        ...(confirmed === true ? { confirmed: true } : {}),
        ...(stopCondition === undefined ? {} : { stopCondition }),
        ...(expiresAtMs === undefined ? {} : { expiresAt: expiresAtMs }),
      })!;
      if (updated.kind === 'brief' && updated.confirmed)
        this.ledger.needsYou.remove(BRIEF_CONFIRM_ID);
      return updated;
    });
  }

  remove(id: string): void {
    const routine = this.find(id);
    this.record('routine.delete', t('routine.op.delete', { title: routine.title }), routine);
    this.ledger.routines.remove(id);
  }

  /** Start it now; a check runs on in the background. */
  run(id: string): Routine {
    this.find(id);
    void this.scheduler.runNow(id);
    return this.ledger.routines.get(id)!;
  }

  /** Paginated recorded runs for one routine, newest first. */
  runs(id: string, before: string | null = null, limit: string | null = null): RoutineRunPage {
    this.find(id);
    let max = RUNS_LIMIT;
    if (limit !== null) {
      const parsed = Number(limit);
      if (!Number.isInteger(parsed) || parsed < 1) throw new UserError(t('api.badBody'));
      max = Math.min(parsed, RUNS_MAX);
    }
    const cursor = before === null || before === '' ? undefined : before.trim();
    if (cursor !== undefined && cursor.length > 80) throw new UserError(t('api.badBody'));
    const page = this.ledger.routines.listRuns(id, {
      ...(cursor === undefined ? {} : { before: cursor }),
      limit: max,
    });
    if (!page) throw new UserError(t('routine.run.notFound'));
    return page;
  }

  /** Full detail for one recorded run. */
  readRun(id: string, runId: string): RoutineRun {
    this.find(id);
    const found = this.ledger.routines.getRun(id, runId);
    if (!found) throw new RoutineError(404, t('routine.run.notFound'));
    return found;
  }

  /** Mark one recorded run as read across all devices. */
  markRunRead(id: string, runId: string): RoutineRun {
    this.find(id);
    const updated = this.ledger.routines.markRunRead(id, runId);
    if (!updated) throw new RoutineError(404, t('routine.run.notFound'));
    return updated;
  }

  private find(id: string): Routine {
    const routine = this.ledger.routines.get(id);
    if (!routine) throw new RoutineError(404, t('routine.notFound'));
    return routine;
  }

  private record(tool: string, what: string, routine: Routine): void {
    const outcome = this.gate.direct({
      taskId: 'user',
      runtime: 'quokka',
      actor: 'user',
      tool,
      effect: 'local-write',
      what,
      where: routine.title,
      preview: routine.text ? `${routine.when}\n${routine.text}` : routine.when,
      reversible: tool !== 'routine.delete',
    });
    if (!outcome.run) throw new RoutineError(409, t('routine.blocked'));
    this.gate.settle(outcome.auditId, 'done');
  }
}
