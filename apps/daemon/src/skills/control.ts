// User-facing Skill control for Settings / API: list, inspect, install, toggle, and remove skills.
// Every mutation is a direct user action recorded in the audit trail via `gate.direct()`.
import { t } from '@quokka/strings';
import type { ApprovalGate } from '../approvals/gate.ts';
import type { Ledger } from '../platform/ledger.ts';
import { UserError } from '../shared/errors.ts';
import {
  isScriptPath,
  normalizeSkillRelativePath,
  SkillRegistry,
  type SkillDetail,
  type SkillInstallInput,
  type SkillSummary,
} from './store.ts';

export class SkillError extends Error {
  readonly status: 400 | 404 | 409;
  constructor(status: 400 | 404 | 409, message: string) {
    super(message);
    this.status = status;
  }
}

export interface SkillControlOptions {
  registry: SkillRegistry;
  gate: ApprovalGate;
  ledger?: Ledger;
}

export class SkillControl {
  private readonly registry: SkillRegistry;
  private readonly gate: ApprovalGate;
  private readonly ledger: Ledger | undefined;

  constructor(options: SkillControlOptions) {
    this.registry = options.registry;
    this.gate = options.gate;
    this.ledger = options.ledger;
  }

  list(): SkillSummary[] {
    return this.registry.list();
  }

  get(id: string): SkillDetail {
    const skill = this.registry.get(id);
    if (!skill) throw new SkillError(404, t('skill.notFound', { id }));
    return skill;
  }

  /** Direct user installation (may include helper scripts for sandboxed workers). */
  install(body: unknown): SkillDetail {
    if (!body || typeof body !== 'object') throw new UserError(t('skill.badInput'));
    const raw = body as Record<string, unknown>;
    if (
      typeof raw['id'] !== 'string' ||
      typeof raw['description'] !== 'string' ||
      typeof raw['content'] !== 'string'
    ) {
      throw new UserError(t('skill.badInput'));
    }
    let files: Record<string, string> | undefined;
    const scriptFiles: string[] = [];
    if (raw['files'] !== undefined) {
      if (!raw['files'] || typeof raw['files'] !== 'object' || Array.isArray(raw['files'])) {
        throw new UserError(t('skill.badInput'));
      }
      files = {};
      for (const [k, v] of Object.entries(raw['files'] as Record<string, unknown>)) {
        if (typeof v !== 'string') throw new UserError(t('skill.badInput'));
        const clean = normalizeSkillRelativePath(k);
        if (isScriptPath(clean)) scriptFiles.push(clean);
        files[clean] = v;
      }
    }
    const input: SkillInstallInput = {
      id: raw['id'],
      ...(typeof raw['name'] === 'string' ? { name: raw['name'] } : {}),
      description: raw['description'],
      content: raw['content'],
      ...(typeof raw['sourceUrl'] === 'string' ? { sourceUrl: raw['sourceUrl'] } : {}),
      ...(files ? { files } : {}),
      installedBy: 'user',
      enabled: raw['enabled'] !== false,
    };
    const name = input.name?.trim() || input.id.trim().toLowerCase();
    const previewLines = [
      input.description.trim(),
      ...(input.sourceUrl ? [`${t('skill.sourceLabel')}: ${input.sourceUrl}`] : []),
      ...(scriptFiles.length > 0
        ? [`${t('skill.scriptsWarning', { files: scriptFiles.join(', ') })}`]
        : []),
    ];
    const outcome = this.gate.direct({
      taskId: 'settings',
      runtime: 'quokka',
      actor: 'user',
      tool: 'skill.install',
      effect: 'local-write',
      what: t('skill.op.install', { name }),
      where: input.sourceUrl?.trim() || input.id.trim().toLowerCase(),
      preview: previewLines.join('\n'),
      reversible: true,
      why: t('skill.why.install'),
    });
    if (!outcome.run) throw new SkillError(409, t('routine.blocked'));
    try {
      const installed = this.registry.install(input, { allowScripts: true });
      this.gate.settle(outcome.auditId, 'done');
      this.ledger?.events.append({ type: 'settings.changed' });
      return installed;
    } catch (err) {
      this.gate.settle(outcome.auditId, 'failed', (err as Error).message);
      throw err;
    }
  }

  /** Toggle any managed or discovered external skill on or off. */
  setEnabled(id: string, body: unknown): SkillSummary {
    if (!body || typeof body !== 'object') throw new UserError(t('skill.badInput'));
    const enabled = (body as { enabled?: unknown }).enabled;
    if (typeof enabled !== 'boolean') throw new UserError(t('skill.badInput'));
    const existing = this.registry.get(id);
    if (!existing) throw new SkillError(404, t('skill.notFound', { id }));
    const outcome = this.gate.direct({
      taskId: 'settings',
      runtime: 'quokka',
      actor: 'user',
      tool: enabled ? 'skill.enable' : 'skill.disable',
      effect: 'local-write',
      what: t(enabled ? 'skill.op.enable' : 'skill.op.disable', { name: existing.name }),
      where: existing.id,
      preview: existing.description,
      reversible: true,
      why: t('skill.why.toggle'),
    });
    if (!outcome.run) throw new SkillError(409, t('routine.blocked'));
    try {
      const updated = this.registry.setEnabled(id, enabled);
      this.gate.settle(outcome.auditId, 'done');
      this.ledger?.events.append({ type: 'settings.changed' });
      return updated;
    } catch (err) {
      this.gate.settle(outcome.auditId, 'failed', (err as Error).message);
      throw err;
    }
  }

  /** Delete a managed skill (external skills cannot be removed from disk). */
  remove(id: string): SkillSummary {
    const existing = this.registry.get(id);
    if (!existing) throw new SkillError(404, t('skill.notFound', { id }));
    if (existing.origin !== 'managed') throw new UserError(t('skill.externalReadOnly'));
    const outcome = this.gate.direct({
      taskId: 'settings',
      runtime: 'quokka',
      actor: 'user',
      tool: 'skill.remove',
      effect: 'local-write',
      what: t('skill.op.remove', { name: existing.name }),
      where: existing.id,
      preview: existing.description,
      reversible: false,
      why: t('skill.why.remove'),
    });
    if (!outcome.run) throw new SkillError(409, t('routine.blocked'));
    try {
      const removed = this.registry.remove(id);
      this.gate.settle(outcome.auditId, 'done');
      this.ledger?.events.append({ type: 'settings.changed' });
      return removed;
    } catch (err) {
      this.gate.settle(outcome.auditId, 'failed', (err as Error).message);
      throw err;
    }
  }
}
