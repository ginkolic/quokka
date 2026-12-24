// Durable Deferred Tool Call manager (ARCHITECTURE 10, PRODUCT 3.3 & 5).
// Consumes `approval_resolved` events from `event_inbox`, mechanically re-verifies `stillCurrent`
// preconditions, executes the exact approved (or user-edited) operation, settles the audit trail,
// updates the originating routine run / open loop, and records telemetry in `proactive_ledger`.
import type { ApprovalGate } from '../approvals/gate.ts';
import type { NeedsYouActions } from '../needs-you/actions.ts';
import type { Ledger } from '../platform/ledger.ts';
import type { PluginHost } from '../plugins/host.ts';
import { describeSchedule } from '../routines/schedule.ts';
import { BRIEF_CONFIRM_ID } from '../routines/store.ts';
import type { RoutineKind, RoutineSchedule } from '@quokka/protocol';
import { t } from '@quokka/strings';
import { UserError } from '../shared/errors.ts';
import { redact } from '../shared/redact.ts';
import type { InboxEvent } from './inbox.ts';
import type { DeferredCallRecord, StillCurrentSpec } from './store.ts';

export interface DeferredExecutionContext {
  record: DeferredCallRecord;
  args: Record<string, unknown>;
  /** Confirmed text edited by the user on an editable confirm-floor card; run this verbatim. */
  editedContent?: string;
  approvalId: string;
}

export interface DeferredExecutionResult {
  said: string;
  detail?: string;
  /** Optional signal that the linked open loop's stop condition is now satisfied. */
  settledReason?: string;
}

export type DeferredToolHandler = (
  ctx: DeferredExecutionContext,
) => DeferredExecutionResult | Promise<DeferredExecutionResult>;

export interface DeferredCallManagerOptions {
  ledger: Ledger;
  gate: ApprovalGate;
  plugins?: PluginHost;
  /** Optional custom async verifier for `stillCurrent` preconditions beyond local snapshots. */
  verifyStillCurrent?: (
    spec: StillCurrentSpec,
    record: DeferredCallRecord,
  ) => boolean | Promise<boolean>;
  /** Optional hook invoked after a deferred call settles (for tests or follow-up hooks). */
  onSettled?: (approvalId: string, state: DeferredCallRecord['state']) => void;
  now?: () => number;
}

interface ApprovalResolvedPayload {
  approvalId?: unknown;
  state?: unknown;
  answer?: unknown;
  decidedBy?: unknown;
  auditId?: unknown;
  editedContent?: unknown;
}

/** Build a canonical deferred tool identifier for an enabled plugin write tool. */
export function pluginDeferredToolName(plugin: string, toolName: string): string {
  return `plugin:${plugin}:${toolName}`;
}

/** Parse a `plugin:<pluginId>:<toolName>` identifier, or return undefined for built-in tools. */
export function parsePluginDeferredToolName(
  name: string,
): { plugin: string; toolName: string } | undefined {
  if (!name.startsWith('plugin:')) return undefined;
  const rest = name.slice('plugin:'.length);
  const sep = rest.indexOf(':');
  if (sep <= 0 || sep === rest.length - 1) return undefined;
  return { plugin: rest.slice(0, sep), toolName: rest.slice(sep + 1) };
}

export class DeferredCallManager {
  private readonly options: DeferredCallManagerOptions;
  private readonly handlers = new Map<string, DeferredToolHandler>();

  constructor(options: DeferredCallManagerOptions) {
    this.options = options;
  }

  /** Register a serializable handler for a built-in product tool name. */
  registerHandler(toolName: string, handler: DeferredToolHandler): void {
    this.handlers.set(toolName, handler);
  }

  private now(): number {
    return this.options.now ? this.options.now() : Date.now();
  }

  /** Inbox handler for `approval_resolved` events. Idempotent via `markResuming`. */
  async handleApprovalResolved(event: InboxEvent): Promise<void> {
    const payload = event.payload as ApprovalResolvedPayload;
    const approvalId = typeof payload.approvalId === 'string' ? payload.approvalId : undefined;
    if (!approvalId) return;

    const { ledger, gate } = this.options;
    const record = ledger.proactivity.deferred.get(approvalId);
    if (!record) return;

    const now = this.now();
    // Atomic CAS: prevents double-execution across concurrent triggers or retries.
    if (!ledger.proactivity.deferred.markResuming(approvalId, now)) return;

    const approval = ledger.db
      .prepare('SELECT state, what, audit_id, edited_content FROM approval WHERE id = ?')
      .get(approvalId) as
      | {
          state: 'waiting' | 'approved' | 'denied' | 'expired' | 'void';
          what: string;
          audit_id: number | null;
          edited_content: string | null;
        }
      | undefined;

    if (!approval) {
      ledger.proactivity.deferred.setState(approvalId, 'void', now);
      this.options.onSettled?.(approvalId, 'void');
      return;
    }

    if (approval.state === 'denied') {
      this.finishTerminal(
        record,
        'denied',
        t('proactivity.deferred.deniedNote', { what: approval.what }),
        'dismissed',
        now,
      );
      return;
    }

    if (approval.state === 'expired') {
      this.finishTerminal(
        record,
        'expired',
        t('proactivity.deferred.expiredNote', { what: approval.what }),
        'expired',
        now,
      );
      return;
    }

    if (approval.state !== 'approved') {
      this.finishTerminal(
        record,
        'void',
        t('proactivity.deferred.staleNote', { what: approval.what }),
        undefined,
        now,
      );
      return;
    }

    const auditId =
      approval.audit_id ?? (typeof payload.auditId === 'number' ? payload.auditId : 0);
    const editedContent =
      approval.edited_content !== null
        ? approval.edited_content
        : typeof payload.editedContent === 'string'
          ? payload.editedContent
          : undefined;

    // Step 1: Mechanical `stillCurrent` check before running any approved side effect.
    let current = true;
    try {
      current = await this.checkStillCurrent(record);
    } catch (err) {
      console.error(redact(err instanceof Error ? err.message : String(err)));
      current = false;
    }
    if (!current) {
      if (auditId > 0) gate.voidApproved(approvalId, auditId);
      this.finishTerminal(
        record,
        'void',
        t('proactivity.deferred.staleNote', { what: approval.what }),
        'resolved_elsewhere',
        now,
      );
      return;
    }

    // Step 2: Execute the exact approved (or edited) tool.
    try {
      const result = await this.executeTool({
        record,
        args: record.toolArgs,
        ...(editedContent === undefined ? {} : { editedContent }),
        approvalId,
      });
      const doneNow = this.now();
      if (auditId > 0) gate.settle(auditId, 'done');
      ledger.proactivity.deferred.setState(approvalId, 'resumed', doneNow);
      ledger.proactivity.telemetry.setOutcomeByArtifactRef(
        approvalId,
        editedContent === undefined ? 'approved' : 'edited',
        doneNow,
      );
      const note =
        result.said.trim() || t('proactivity.deferred.resumedNote', { what: approval.what });
      this.recordFollowupNote(record, note, doneNow, result.settledReason);
      this.options.onSettled?.(approvalId, 'resumed');
    } catch (err) {
      const doneNow = this.now();
      const reason =
        err instanceof UserError
          ? err.message
          : redact(err instanceof Error ? err.message : String(err)) ||
            t('assistant.notice.unknownError');
      if (!(err instanceof UserError)) console.error(reason);
      if (auditId > 0) gate.settle(auditId, 'failed', reason);
      ledger.proactivity.deferred.setState(approvalId, 'void', doneNow);
      this.recordFollowupNote(
        record,
        t('proactivity.deferred.failedNote', { what: approval.what, reason }),
        doneNow,
      );
      this.options.onSettled?.(approvalId, 'void');
    }
  }

  private async checkStillCurrent(record: DeferredCallRecord): Promise<boolean> {
    const spec = record.stillCurrent;
    if (!spec || spec.kind === 'none') return true;
    if (this.options.verifyStillCurrent) {
      return await this.options.verifyStillCurrent(spec, record);
    }
    if (spec.kind === 'entity_fingerprint') {
      const snap = this.options.ledger.proactivity.snapshots.get(spec.entityUri);
      if (!snap) return false;
      return snap.fingerprint === spec.expected;
    }
    if (spec.kind === 'push_fingerprint') {
      const task = this.options.ledger.tasks.get(spec.taskId);
      if (!task || task.status === 'stopped') return false;
      return true;
    }
    return true;
  }

  private async executeTool(ctx: DeferredExecutionContext): Promise<DeferredExecutionResult> {
    const registered = this.handlers.get(ctx.record.toolName);
    if (registered) return await registered(ctx);

    const pluginSpec = parsePluginDeferredToolName(ctx.record.toolName);
    if (pluginSpec && this.options.plugins) {
      const plugins = this.options.plugins;
      const found = plugins
        .tools()
        .find(
          (entry) => entry.plugin === pluginSpec.plugin && entry.tool.name === pluginSpec.toolName,
        );
      if (!found) {
        throw new UserError(
          t('proactivity.deferred.pluginUnavailable', {
            tool: `${pluginSpec.plugin}.${pluginSpec.toolName}`,
          }),
        );
      }
      const plan = await plugins.guard(pluginSpec.plugin, () => found.tool.plan(ctx.args));
      if ('read' in plan) {
        throw new UserError(
          t('proactivity.deferred.pluginNotWrite', {
            tool: `${pluginSpec.plugin}.${pluginSpec.toolName}`,
          }),
        );
      }
      const done = await plugins.guard(pluginSpec.plugin, () => plan.run(ctx.editedContent));
      return { said: done.said };
    }

    throw new UserError(t('proactivity.deferred.handlerMissing', { tool: ctx.record.toolName }));
  }

  private finishTerminal(
    record: DeferredCallRecord,
    state: DeferredCallRecord['state'],
    note: string,
    outcome: 'dismissed' | 'expired' | 'resolved_elsewhere' | undefined,
    now: number,
  ): void {
    const { ledger } = this.options;
    ledger.proactivity.deferred.setState(record.approvalId, state, now);
    if (outcome) {
      // Apply a 24h decaying suppression window when the user explicitly denies a proactive card.
      const suppressUntil = outcome === 'dismissed' ? now + 24 * 60 * 60_000 : undefined;
      ledger.proactivity.telemetry.setOutcomeByArtifactRef(
        record.approvalId,
        outcome,
        now,
        suppressUntil,
      );
    }
    this.recordFollowupNote(record, note, now);
    this.options.onSettled?.(record.approvalId, state);
  }

  private recordFollowupNote(
    record: DeferredCallRecord,
    note: string,
    now: number,
    settledReason?: string,
  ): void {
    const { ledger } = this.options;
    if (record.routineId && record.runStartedAt !== undefined) {
      ledger.routines.addRunNote(record.routineId, record.runStartedAt, note, now);
    }
    if (record.loopId) {
      const loop = ledger.proactivity.loops.get(record.loopId);
      if (loop) {
        const notes = [...(loop.stateMemory.notes ?? []).slice(-9), note];
        const nextMem = { ...loop.stateMemory, notes };
        delete nextMem.deferredApprovalId;
        if (settledReason) {
          ledger.proactivity.loops.update(
            loop.id,
            {
              status: 'settled',
              stateMemory: nextMem,
              nextEvalAt: null,
              settledAt: now,
              settledReason,
            },
            now,
          );
        } else {
          ledger.proactivity.loops.update(
            loop.id,
            {
              status: loop.status === 'waiting_deferred' ? 'active' : loop.status,
              stateMemory: nextMem,
            },
            now,
          );
        }
      }
    }
  }
}

/**
 * Register serializable deferred executors for built-in product actions so unattended routine
 * checks can defer and resume them cleanly across daemon restarts.
 */
export function registerBuiltinDeferredHandlers(
  manager: DeferredCallManager,
  deps: { ledger: Ledger; actions: NeedsYouActions },
): void {
  const { ledger, actions } = deps;

  manager.registerHandler('mark_done', async ({ args }) => {
    const id = String(args['itemId'] ?? '');
    const title = String(args['title'] ?? id);
    await actions.markDone(id);
    return { said: t('assistant.notice.done', { title }) };
  });

  manager.registerHandler('dismiss_item', ({ args }) => {
    const id = String(args['itemId'] ?? '');
    const title = String(args['title'] ?? id);
    actions.dismiss(id);
    return { said: t('assistant.notice.dismissed', { title }) };
  });

  manager.registerHandler('create_routine', ({ args }) => {
    const title = String(args['title'] ?? '');
    const kind = args['kind'] as RoutineKind;
    const schedule = args['schedule'] as RoutineSchedule;
    const text = String(args['text'] ?? '');
    const quietWhenOk = args['quietWhenOk'] === true;
    const stopCondition =
      typeof args['stopCondition'] === 'string' && args['stopCondition'].trim()
        ? args['stopCondition'].trim()
        : undefined;
    const expiresAt =
      typeof args['expiresAt'] === 'number' && Number.isFinite(args['expiresAt'])
        ? args['expiresAt']
        : undefined;
    const created = ledger.routines.create({
      title,
      kind,
      schedule,
      text,
      ...(quietWhenOk ? { quietWhenOk: true } : {}),
    });
    if (kind === 'check' && (stopCondition || expiresAt !== undefined)) {
      const existing = ledger.proactivity.loops.getByRoutineId(created.id);
      if (existing) {
        ledger.proactivity.loops.update(existing.id, {
          ...(stopCondition
            ? { stopCondition: { kind: 'natural_language', summary: stopCondition } }
            : {}),
          ...(expiresAt !== undefined ? { expiresAt } : {}),
        });
      } else {
        ledger.proactivity.loops.create({
          provenance: 'explicit',
          status: 'active',
          title,
          intent: text,
          autonomyCeiling: 'D1',
          legacyRoutineId: created.id,
          ...(stopCondition
            ? { stopCondition: { kind: 'natural_language', summary: stopCondition } }
            : {}),
          ...(expiresAt !== undefined ? { expiresAt } : {}),
          ...(created.nextRunAt ? { nextEvalAt: Date.parse(created.nextRunAt) } : {}),
        });
      }
    }
    return { said: t('routine.notice.created', { title, when: describeSchedule(schedule) }) };
  });

  manager.registerHandler('update_routine', ({ args }) => {
    const id = String(args['id'] ?? '');
    const updated = ledger.atomic(() => {
      const next = ledger.routines.update(id, {
        ...(args['enabled'] === undefined ? {} : { enabled: Boolean(args['enabled']) }),
        ...(args['quietWhenOk'] === undefined ? {} : { quietWhenOk: Boolean(args['quietWhenOk']) }),
        ...(args['schedule'] ? { schedule: args['schedule'] as RoutineSchedule } : {}),
        ...(typeof args['title'] === 'string' ? { title: args['title'] } : {}),
        ...(typeof args['text'] === 'string' ? { text: args['text'] } : {}),
      });
      if (next?.kind === 'brief' && next.confirmed) ledger.needsYou.remove(BRIEF_CONFIRM_ID);
      return next;
    });
    if (!updated) throw new UserError(t('routine.notFound'));
    return { said: t('routine.notice.updated', { title: updated.title }) };
  });

  manager.registerHandler('delete_routine', ({ args }) => {
    const id = String(args['id'] ?? '');
    const title = String(args['title'] ?? id);
    ledger.routines.remove(id);
    return { said: t('routine.notice.deleted', { title }) };
  });

  manager.registerHandler('save_memory', ({ args }) => {
    const uri = String(args['uri'] ?? '');
    const abstract = String(args['abstract'] ?? '');
    const overview = String(args['overview'] ?? '');
    const forgets = args['forgets'] === true;
    ledger.memory.upsert({
      uri,
      abstract,
      overview,
      status: 'active',
      origin: 'explicit',
      sourceRefs: [],
    });
    if (forgets) ledger.memory.purgeHistory(uri);
    ledger.events.append({ type: 'settings.changed' });
    return { said: t('memory.said.saved', { uri }) };
  });

  manager.registerHandler('forget_memory', ({ args }) => {
    const id = typeof args['id'] === 'string' ? args['id'] : undefined;
    const uri = typeof args['uri'] === 'string' ? args['uri'] : undefined;
    const targetLabel = String(args['targetLabel'] ?? uri ?? id ?? '');
    if (id) {
      const found = ledger.memory.get(id);
      if (found) {
        ledger.memory.archive(found.id);
        ledger.memory.purgeHistory(found.uri);
      }
    } else if (uri) {
      ledger.memory.archiveByUri(uri);
      ledger.memory.purgeHistory(uri);
    }
    ledger.events.append({ type: 'settings.changed' });
    return { said: t('memory.said.forgotten', { target: targetLabel }) };
  });
}
