// API-facing control for Settings -> Memory: list nodes & dream runs, inline edit / promote /
// archive / delete memory nodes, toggle automatic Dreaming, and trigger manual Dreaming.
// Every user mutation goes through `gate.direct` into the audit trail and refreshes the frozen
// L0 Memory Index immediately.
import type { DreamRun, MemoryNode, MemoryView } from '@quokka/protocol';
import { t } from '@quokka/strings';
import type { ApprovalGate } from '../approvals/gate.ts';
import type { Ledger } from '../platform/ledger.ts';
import { UserError } from '../shared/errors.ts';
import { Dreamer, MemoryError, publicDreamRun } from './dream.ts';
import { ABSTRACT_MAX, OVERVIEW_MAX, parseMemoryUri } from './store.ts';

export interface MemoryControlOptions {
  ledger: Ledger;
  gate: ApprovalGate;
  dreamer: Dreamer;
}

export class MemoryControl {
  private readonly ledger: Ledger;
  private readonly gate: ApprovalGate;
  private readonly dreamer: Dreamer;

  constructor(options: MemoryControlOptions) {
    this.ledger = options.ledger;
    this.gate = options.gate;
    this.dreamer = options.dreamer;
  }

  view(): MemoryView {
    const current = this.ledger.memory.list({ statuses: ['active', 'candidate'] });
    const archived = this.ledger.memory
      .list({ statuses: ['archived'] })
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, 30);
    const superseded = this.ledger.memory
      .list({ statuses: ['superseded'] })
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, 20);
    return {
      dreamEnabled: this.ledger.memory.isDreamEnabled(),
      dreaming: this.dreamer.isRunning(),
      indexVersion: this.ledger.memory.indexVersion(),
      nodes: [...current, ...archived, ...superseded],
      runs: this.ledger.memory.dreamRuns(20).map(publicDreamRun),
    };
  }

  /** Create or replace an active memory node directly from Settings. */
  create(body: unknown): MemoryNode {
    if (!body || typeof body !== 'object') throw new UserError(t('memory.badContent'));
    const input = body as { uri?: unknown; abstract?: unknown; overview?: unknown };
    if (
      typeof input.uri !== 'string' ||
      typeof input.abstract !== 'string' ||
      typeof input.overview !== 'string'
    ) {
      throw new UserError(t('memory.badContent'));
    }
    const parsed = parseMemoryUri(input.uri);
    if (!parsed) throw new UserError(t('memory.badUri'));
    const abstract = input.abstract.replace(/\s+/g, ' ').trim();
    const overview = input.overview.trim();
    if (
      !abstract ||
      abstract.length > ABSTRACT_MAX ||
      !overview ||
      overview.length > OVERVIEW_MAX
    ) {
      throw new UserError(t('memory.badContent'));
    }
    const outcome = this.gate.direct({
      taskId: 'settings',
      runtime: 'quokka',
      actor: 'user',
      tool: 'memory.create',
      effect: 'local-write',
      what: t('memory.op.save', { uri: parsed.uri }),
      where: parsed.uri,
      preview: overview,
      reversible: true,
      why: t('memory.why.save'),
    });
    if (!outcome.run) throw new MemoryError(409, t('routine.blocked'));
    try {
      const { node } = this.ledger.memory.upsert({
        uri: parsed.uri,
        abstract,
        overview,
        status: 'active',
        origin: 'explicit',
      });
      this.ledger.memory.refreshFrozenIndex();
      this.gate.settle(outcome.auditId, 'done');
      this.ledger.events.append({ type: 'settings.changed' });
      return node;
    } catch (err) {
      this.gate.settle(outcome.auditId, 'failed', err instanceof Error ? err.message : String(err));
      throw err;
    }
  }

  /** Inline edit of abstract/overview, manual candidate promotion, or archiving. */
  update(id: string, body: unknown): MemoryNode {
    if (!body || typeof body !== 'object') throw new UserError(t('memory.badContent'));
    const input = body as { abstract?: unknown; overview?: unknown; status?: unknown };
    const existing = this.ledger.memory.get(id);
    if (!existing) throw new MemoryError(404, t('memory.notFound'));

    const change: { abstract?: string; overview?: string; status?: 'active' | 'archived' } = {};
    if (input.abstract !== undefined) {
      if (typeof input.abstract !== 'string') throw new UserError(t('memory.badContent'));
      change.abstract = input.abstract;
    }
    if (input.overview !== undefined) {
      if (typeof input.overview !== 'string') throw new UserError(t('memory.badContent'));
      change.overview = input.overview;
    }
    if (input.status !== undefined) {
      if (input.status !== 'active' && input.status !== 'archived')
        throw new UserError(t('memory.badContent'));
      change.status = input.status;
    }

    const isPromote = existing.status === 'candidate' && change.status === 'active';
    const outcome = this.gate.direct({
      taskId: 'settings',
      runtime: 'quokka',
      actor: 'user',
      tool: isPromote ? 'memory.promote' : 'memory.edit',
      effect: 'local-write',
      what: t(isPromote ? 'memory.op.promote' : 'memory.op.edit', { uri: existing.uri }),
      where: existing.uri,
      preview: change.overview ?? change.abstract ?? change.status ?? existing.uri,
      reversible: true,
      why: t('memory.why.save'),
    });
    if (!outcome.run) throw new MemoryError(409, t('routine.blocked'));
    try {
      const updated = this.ledger.memory.update(id, change);
      this.ledger.memory.refreshFrozenIndex();
      this.gate.settle(outcome.auditId, 'done');
      this.ledger.events.append({ type: 'settings.changed' });
      return updated;
    } catch (err) {
      this.gate.settle(outcome.auditId, 'failed', err instanceof Error ? err.message : String(err));
      throw err;
    }
  }

  /** Permanently remove one memory node from Settings and purge its superseded history. */
  remove(id: string): void {
    const existing = this.ledger.memory.get(id);
    if (!existing) throw new MemoryError(404, t('memory.notFound'));
    const outcome = this.gate.direct({
      taskId: 'settings',
      runtime: 'quokka',
      actor: 'user',
      tool: 'memory.delete',
      effect: 'local-write',
      what: t('memory.op.delete', { uri: existing.uri }),
      where: existing.uri,
      preview: existing.abstract,
      reversible: false,
      why: t('memory.why.forget'),
    });
    if (!outcome.run) throw new MemoryError(409, t('routine.blocked'));
    try {
      this.ledger.memory.remove(id);
      if (existing.status !== 'superseded') {
        this.ledger.memory.purgeHistory(existing.uri);
      }
      this.ledger.memory.refreshFrozenIndex();
      this.gate.settle(outcome.auditId, 'done');
      this.ledger.events.append({ type: 'settings.changed' });
    } catch (err) {
      this.gate.settle(outcome.auditId, 'failed', err instanceof Error ? err.message : String(err));
      throw err;
    }
  }

  setDreamConfig(body: unknown): MemoryView {
    if (
      !body ||
      typeof body !== 'object' ||
      typeof (body as { enabled?: unknown }).enabled !== 'boolean'
    ) {
      throw new UserError(t('api.badBody'));
    }
    const enabled = (body as { enabled: boolean }).enabled;
    const outcome = this.gate.direct({
      taskId: 'settings',
      runtime: 'quokka',
      actor: 'user',
      tool: 'memory.dream_config',
      effect: 'local-write',
      what: t('memory.op.dreamConfig'),
      where: 'memory',
      preview: enabled ? 'enabled' : 'disabled',
      reversible: true,
      why: t('memory.why.save'),
    });
    if (!outcome.run) throw new MemoryError(409, t('routine.blocked'));
    this.ledger.memory.setDreamEnabled(enabled);
    this.gate.settle(outcome.auditId, 'done');
    this.ledger.events.append({ type: 'settings.changed' });
    return this.view();
  }

  async dreamNow(): Promise<DreamRun> {
    const outcome = this.gate.direct({
      taskId: 'settings',
      runtime: 'quokka',
      actor: 'user',
      tool: 'memory.dream',
      effect: 'local-write',
      what: t('memory.op.dreamNow'),
      where: 'memory',
      preview: 'manual',
      reversible: true,
      why: t('memory.why.save'),
    });
    if (!outcome.run) throw new MemoryError(409, t('routine.blocked'));
    try {
      const run = await this.dreamer.run('manual');
      this.gate.settle(outcome.auditId, run.status === 'failed' ? 'failed' : 'done', run.summary);
      this.ledger.events.append({ type: 'settings.changed' });
      return publicDreamRun(run);
    } catch (err) {
      this.gate.settle(outcome.auditId, 'failed', err instanceof Error ? err.message : String(err));
      throw err;
    }
  }
}
